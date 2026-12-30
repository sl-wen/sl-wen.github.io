import type { PoolClient } from 'pg';
import { DbError } from './db';
import type { AuthContextUser } from './db';

/**
 * PostgREST 风格查询子集（严格白名单，防 SQL 注入）。
 *
 * 表名与列名必须同时满足：
 * 1) 出现在下列白名单中；2) 匹配 /^[a-z_][a-z0-9_]*$/。
 * 所有值均通过 pg 参数化绑定，绝不拼接进 SQL。
 */

const IDENT_RE = /^[a-z_][a-z0-9_]*$/;

const TABLES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  comment_reactions: ['reaction_id', 'comment_id', 'user_id', 'type'],
  comments: [
    'comment_id', 'post_id', 'user_id', 'parent_id', 'content', 'is_approved',
    'likes_count', 'dislikes_count', 'created_at', 'updated_at'
  ],
  post_reactions: ['reaction_id', 'post_id', 'user_id', 'type'],
  posts: [
    'post_id', 'title', 'content', 'author', 'user_id', 'tags', 'views',
    'likes_count', 'dislikes_count', 'comments_count', 'created_at', 'updated_at'
  ],
  profiles: [
    'user_id', 'username', 'email', 'level', 'avatar_url', 'adress', 'last_login',
    'experience', 'coins', 'consecutive_logins', 'farmdata', 'created_at', 'updated_at'
  ],
  stats: ['stats_id', 'total_views'],
  task_reward_history: [
    'task_reward_history_id', 'user_id', 'task_id', 'experience_gained',
    'coins_gained', 'claimed_at'
  ],
  task_types: ['tasktype_id', 'name', 'description'],
  tasks: [
    'task_id', 'task_name', 'task_description', 'tasktype_id', 'action_type',
    'required_count', 'coins_reward', 'exp_reward', 'min_level', 'max_level',
    'is_active', 'reset_frequency'
  ],
  user_activities: ['activity_id', 'user_id', 'action_type', 'target_id', 'target_type', 'created_at'],
  user_levels: [
    'level', 'required_exp', 'daily_login_coins', 'daily_login_exp',
    'level_up_reward_coins', 'level_name', 'description'
  ],
  user_tasks: [
    'usertask_id', 'user_id', 'task_id', 'current_count', 'is_completed',
    'completed_at', 'is_claimed', 'claimed_at', 'created_at', 'updated_at'
  ],
  user_tasks_view: [
    'usertask_id', 'user_id', 'task_id', 'current_count', 'is_completed',
    'completed_at', 'is_claimed', 'claimed_at', 'created_at', 'updated_at',
    'task_name', 'task_description', 'tasktype_id', 'action_type', 'required_count',
    'coins_reward', 'exp_reward', 'reset_frequency', 'task_type_name', 'task_type_description'
  ],
  profiles_public: ['user_id', 'username', 'avatar_url', 'level']
});

/** upsert 未指定 on_conflict 时的默认冲突目标。 */
const DEFAULT_CONFLICT_TARGETS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  profiles: ['user_id'],
  stats: ['stats_id'],
  post_reactions: ['post_id', 'user_id'],
  comment_reactions: ['comment_id', 'user_id'],
  task_reward_history: ['task_reward_history_id'],
  user_tasks: ['usertask_id']
});

type Operator = 'eq' | 'neq' | 'lte' | 'lt' | 'gte' | 'gt' | 'is' | 'in';

interface Filter {
  column: string;
  operator: Operator;
  value: string;
}

interface Order {
  column: string;
  direction: 'asc' | 'desc';
}

interface ParsedQuery {
  selectColumns: string[]; // 空数组表示 *
  embeddedTasksColumns: string[]; // task_reward_history 的 tasks!inner(...) 嵌套列
  filters: Filter[];
  orders: Order[];
  limit?: number;
  offset?: number;
  single: boolean;
  maybeSingle: boolean;
  head: boolean;
  countExact: boolean;
  onConflict?: string[];
  ignoreDuplicates: boolean;
  mergeDuplicates: boolean;
  returnMinimal: boolean;
}

export interface DbApiResult {
  data: unknown;
  count?: number;
}

function quoteIdent(identifier: string): string {
  if (!IDENT_RE.test(identifier)) {
    throw new DbError('22023', `非法标识符: ${identifier}`, undefined, undefined, 400);
  }
  return `"${identifier}"`;
}

function assertTable(table: string): readonly string[] {
  const columns = TABLES[table];
  if (!columns || !IDENT_RE.test(table)) {
    throw new DbError('42P01', `Relation "public.${table}" does not exist`, undefined, undefined, 404);
  }
  return columns;
}

function assertColumn(table: string, column: string, columns: readonly string[]): string {
  if (!IDENT_RE.test(column) || !columns.includes(column)) {
    throw new DbError('42703', `column "${table}.${column}" does not exist`, undefined, undefined, 400);
  }
  return column;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parsePrefer(request: Request): Set<string> {
  const raw = request.headers.get('prefer') || '';
  return new Set(raw.split(',').map((token) => token.trim().toLowerCase()));
}

function parsePositiveInt(value: string, name: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 10_000) {
    throw new DbError('22023', `Invalid ${name}: ${value}`, undefined, undefined, 400);
  }
  return parsed;
}

function parseQuery(table: string, request: Request, columns: readonly string[]): ParsedQuery {
  const url = new URL(request.url);
  const params = url.searchParams;
  const prefer = parsePrefer(request);

  const embeddedHolder: string[][] = [];
  const parseSelectPure = (raw: string): string[] => {
    const selected: string[] = [];
    const embedded: string[] = [];
    for (const token of raw.split(',')) {
      const part = token.trim();
      if (!part) continue;
      if (part === '*') return [];
      const match = /^tasks!inner\(([^)]*)\)$/.exec(part);
      if (match && table === 'task_reward_history') {
        embedded.push(
          ...match[1]
            .split(',')
            .map((col) => col.trim())
            .filter(Boolean)
            .map((col) => assertColumn('tasks', col, TABLES.tasks))
        );
        continue;
      }
      if (part.includes('!') || part.includes('(') || part.includes(')')) {
        throw new DbError('PGRST100', `不支持的 select 语法: ${part}`, undefined, undefined, 400);
      }
      selected.push(assertColumn(table, part, columns));
    }
    embeddedHolder.push(embedded);
    return selected;
  };

  const parsed: ParsedQuery = {
    selectColumns: params.has('select') ? parseSelectPure(params.get('select') || '*') : [],
    embeddedTasksColumns: [],
    filters: [],
    orders: [],
    single: params.get('single') === 'true',
    maybeSingle: params.get('maybeSingle') === 'true',
    head: params.get('head') === 'true',
    countExact: prefer.has('count=exact'),
    ignoreDuplicates: prefer.has('resolution=ignore-duplicates'),
    mergeDuplicates: prefer.has('resolution=merge-duplicates'),
    returnMinimal: prefer.has('return=minimal')
  };
  parsed.embeddedTasksColumns = embeddedHolder[0] ?? [];

  for (const [key, value] of params.entries()) {
    const dot = key.indexOf('.');
    if (dot > 0) {
      const operator = key.slice(0, dot) as Operator;
      const column = assertColumn(table, key.slice(dot + 1), columns);
      if (!['eq', 'neq', 'lte', 'lt', 'gte', 'gt', 'is', 'in'].includes(operator)) {
        throw new DbError('PGRST100', `不支持的过滤操作符: ${operator}`, undefined, undefined, 400);
      }
      parsed.filters.push({ column, operator, value });
      continue;
    }
    switch (key) {
      case 'select':
      case 'single':
      case 'maybeSingle':
      case 'head':
        break;
      case 'order': {
        for (const item of value.split(',')) {
          const [colRaw, dirRaw] = item.trim().split('.');
          const column = assertColumn(table, colRaw, columns);
          const direction = dirRaw === 'desc' ? 'desc' : dirRaw === 'asc' ? 'asc' : (() => {
            throw new DbError('PGRST100', `Invalid order direction: ${item}`, undefined, undefined, 400);
          })();
          parsed.orders.push({ column, direction });
        }
        break;
      }
      case 'limit':
        parsed.limit = parsePositiveInt(value, 'limit');
        break;
      case 'offset':
        parsed.offset = parsePositiveInt(value, 'offset');
        break;
      case 'on_conflict':
        parsed.onConflict = value
          .split(',')
          .map((col) => col.trim())
          .filter(Boolean)
          .map((col) => assertColumn(table, col, columns));
        break;
      default:
        throw new DbError('PGRST100', `不支持的查询参数: ${key}`, undefined, undefined, 400);
    }
  }
  return parsed;
}

function buildWhere(filters: readonly Filter[], eqOnly = false): { clause: string; values: unknown[] } {
  const parts: string[] = [];
  const values: unknown[] = [];
  for (const filter of filters) {
    if (eqOnly && filter.operator !== 'eq') {
      throw new DbError('PGRST100', `此操作仅允许 eq 过滤，收到 ${filter.operator}`, undefined, undefined, 400);
    }
    const col = quoteIdent(filter.column);
    switch (filter.operator) {
      case 'eq':
        values.push(filter.value);
        parts.push(`${col} = $${values.length}`);
        break;
      case 'neq':
        values.push(filter.value);
        parts.push(`${col} <> $${values.length}`);
        break;
      case 'lte':
        values.push(filter.value);
        parts.push(`${col} <= $${values.length}`);
        break;
      case 'lt':
        values.push(filter.value);
        parts.push(`${col} < $${values.length}`);
        break;
      case 'gte':
        values.push(filter.value);
        parts.push(`${col} >= $${values.length}`);
        break;
      case 'gt':
        values.push(filter.value);
        parts.push(`${col} > $${values.length}`);
        break;
      case 'is':
        if (filter.value === 'null') parts.push(`${col} IS NULL`);
        else if (filter.value === 'true') parts.push(`${col} IS TRUE`);
        else if (filter.value === 'false') parts.push(`${col} IS FALSE`);
        else {
          values.push(filter.value);
          parts.push(`${col} = $${values.length}`);
        }
        break;
      case 'in': {
        let list: string[];
        if (filter.value.startsWith('[')) {
          const decoded: unknown = JSON.parse(filter.value);
          if (!Array.isArray(decoded)) throw new DbError('PGRST100', 'Invalid in filter', undefined, undefined, 400);
          list = decoded.map((item) => String(item));
        } else {
          list = filter.value.split(',').map((item) => item.trim()).filter(Boolean);
        }
        if (list.length === 0) {
          parts.push('FALSE');
        } else {
          const placeholders = list.map((item) => {
            values.push(item);
            return `$${values.length}`;
          });
          parts.push(`${col} IN (${placeholders.join(', ')})`);
        }
        break;
      }
    }
  }
  return { clause: parts.length > 0 ? ` WHERE ${parts.join(' AND ')}` : '', values };
}

function selectList(columns: readonly string[]): string {
  return columns.length > 0 ? columns.map(quoteIdent).join(', ') : '*';
}

function applySingle<T>(rows: T[], parsed: ParsedQuery): unknown {
  if (parsed.single) {
    if (rows.length !== 1) {
      throw new DbError('PGRST116', 'JSON object requested, multiple (or no) rows returned', undefined, undefined, 406);
    }
    return rows[0];
  }
  if (parsed.maybeSingle) {
    if (rows.length > 1) {
      throw new DbError('PGRST116', 'JSON object requested, multiple (or no) rows returned', undefined, undefined, 406);
    }
    return rows[0] ?? null;
  }
  return rows;
}

/** GET /api/db/<table> */
export async function dbSelect(
  table: string,
  request: Request,
  _user: AuthContextUser | null,
  client: PoolClient
): Promise<DbApiResult> {
  const columns = assertTable(table);
  const parsed = parseQuery(table, request, columns);
  const where = buildWhere(parsed.filters);
  const qTable = quoteIdent(table);
  const returning = selectList(parsed.selectColumns);

  let count: number | undefined;
  if (parsed.countExact || parsed.head) {
    const countResult = await client.query<{ total: string }>(
      `SELECT count(*)::text AS total FROM ${qTable}${where.clause}`,
      where.values
    );
    count = Number(countResult.rows[0]?.total ?? 0);
  }

  let sql = `SELECT ${returning} FROM ${qTable}${where.clause}`;
  const values = [...where.values];
  if (parsed.orders.length > 0) {
    sql += ` ORDER BY ${parsed.orders
      .map((order) => `${quoteIdent(order.column)} ${order.direction}`)
      .join(', ')}`;
  }
  if (parsed.limit !== undefined) {
    values.push(parsed.limit);
    sql += ` LIMIT $${values.length}`;
  }
  if (parsed.offset !== undefined) {
    values.push(parsed.offset);
    sql += ` OFFSET $${values.length}`;
  }

  const result = await client.query<Record<string, unknown>>(sql, values);
  let rows = result.rows;

  // 兼容 task.ts 中 task_reward_history 的 tasks!inner(...) 嵌套选择
  if (parsed.embeddedTasksColumns.length > 0 && rows.length > 0) {
    const taskIds = Array.from(
      new Set(rows.map((row) => row.task_id).filter((id): id is string => typeof id === 'string'))
    );
    if (taskIds.length > 0) {
      const nested = await client.query<Record<string, unknown>>(
        `SELECT ${selectList(parsed.embeddedTasksColumns)} FROM public.tasks WHERE task_id = ANY($1::uuid[])`,
        [taskIds]
      );
      const byId = new Map(nested.rows.map((row) => [String(row.task_id), row]));
      rows = rows.map((row) => ({
        ...row,
        tasks: byId.get(String(row.task_id)) ?? null
      }));
    }
  }

  const finalData = parsed.head ? null : applySingle(rows, parsed);
  return count === undefined ? { data: finalData } : { data: finalData, count };
}

/** POST /api/db/<table>（含 upsert） */
export async function dbInsert(
  table: string,
  body: unknown,
  request: Request,
  _user: AuthContextUser | null,
  client: PoolClient
): Promise<DbApiResult> {
  const columns = assertTable(table);
  const parsed = parseQuery(table, request, columns);
  let rowsInput: unknown[];
  if (Array.isArray(body)) rowsInput = body;
  else if (isPlainObject(body)) rowsInput = [body];
  else throw new DbError('PGRST100', 'POST 请求体必须是对象或对象数组', undefined, undefined, 400);

  if (rowsInput.length === 0) return { data: [] };

  const insertColumns: string[] = [];
  for (const row of rowsInput) {
    if (!isPlainObject(row)) {
      throw new DbError('PGRST100', 'POST 数组元素必须是对象', undefined, undefined, 400);
    }
    for (const key of Object.keys(row)) {
      const col = assertColumn(table, key, columns);
      if (!insertColumns.includes(col)) insertColumns.push(col);
    }
  }
  if (insertColumns.length === 0) {
    throw new DbError('PGRST100', 'INSERT 至少需要一列', undefined, undefined, 400);
  }

  const values: unknown[] = [];
  const tuples = rowsInput.map((row) => {
    const obj = row as Record<string, unknown>;
    return `(${insertColumns
      .map((col) => {
        values.push(obj[col] === undefined ? null : obj[col]);
        return `$${values.length}`;
      })
      .join(', ')})`;
  });

  let sql = `INSERT INTO ${quoteIdent(table)} (${insertColumns.map(quoteIdent).join(', ')}) VALUES ${tuples.join(', ')}`;

  const conflict = parsed.onConflict ?? (parsed.mergeDuplicates ? DEFAULT_CONFLICT_TARGETS[table] : undefined);
  if (conflict && conflict.length > 0) {
    const conflictCols = conflict.map(quoteIdent).join(', ');
    const updateCols = insertColumns.filter((col) => !conflict.includes(col));
    if (parsed.mergeDuplicates && !parsed.ignoreDuplicates && updateCols.length > 0) {
      sql += ` ON CONFLICT (${conflictCols}) DO UPDATE SET ${updateCols
        .map((col) => `${quoteIdent(col)} = excluded.${quoteIdent(col)}`)
        .join(', ')}`;
    } else {
      sql += ` ON CONFLICT (${conflictCols}) DO NOTHING`;
    }
  }

  if (!parsed.returnMinimal) {
    sql += ` RETURNING ${selectList(parsed.selectColumns)}`;
  }

  const result = await client.query<Record<string, unknown>>(sql, values);
  return { data: parsed.returnMinimal ? null : applySingle(result.rows, parsed) };
}

/** PATCH /api/db/<table>（仅 eq 过滤） */
export async function dbUpdate(
  table: string,
  body: unknown,
  request: Request,
  _user: AuthContextUser | null,
  client: PoolClient
): Promise<DbApiResult> {
  const columns = assertTable(table);
  const parsed = parseQuery(table, request, columns);
  if (!isPlainObject(body)) {
    throw new DbError('PGRST100', 'PATCH 请求体必须是对象', undefined, undefined, 400);
  }
  const keys = Object.keys(body).map((key) => assertColumn(table, key, columns));
  if (keys.length === 0) {
    throw new DbError('PGRST100', 'UPDATE 至少需要一列', undefined, undefined, 400);
  }
  const where = buildWhere(parsed.filters, true);
  const values: unknown[] = [];
  const assignments = keys.map((col) => {
    values.push(body[col] === undefined ? null : body[col]);
    return `${quoteIdent(col)} = $${values.length}`;
  });
  const whereValues = where.values.map((value) => {
    values.push(value);
    return `$${values.length}`;
  });

  let sql = `UPDATE ${quoteIdent(table)} SET ${assignments.join(', ')}`;
  if (where.clause) {
    // 重写 WHERE 占位符编号以接续 SET 参数
    let index = 0;
    const rewrittenWhere = where.clause.replace(/\$\d+/g, () => whereValues[index++]);
    sql += rewrittenWhere;
  }
  if (!parsed.returnMinimal) {
    sql += ` RETURNING ${selectList(parsed.selectColumns)}`;
  }

  const result = await client.query<Record<string, unknown>>(sql, values);
  return { data: parsed.returnMinimal ? null : applySingle(result.rows, parsed) };
}

/** DELETE /api/db/<table>（仅 eq 过滤） */
export async function dbDelete(
  table: string,
  request: Request,
  _user: AuthContextUser | null,
  client: PoolClient
): Promise<DbApiResult> {
  const columns = assertTable(table);
  const parsed = parseQuery(table, request, columns);
  const where = buildWhere(parsed.filters, true);

  let sql = `DELETE FROM ${quoteIdent(table)}${where.clause}`;
  if (!parsed.returnMinimal) {
    sql += ` RETURNING ${selectList(parsed.selectColumns)}`;
  }
  const result = await client.query<Record<string, unknown>>(sql, where.values);
  return { data: parsed.returnMinimal ? null : applySingle(result.rows, parsed) };
}
