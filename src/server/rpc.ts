import type { PoolClient } from 'pg';
import { DbError } from './db';
import type { AuthContextUser } from './db';

/**
 * 13 个 RPC 白名单与参数名→位置参数映射。
 *
 * 参数顺序全部从仓库 SQL 与线上备份 functions.sql 核实：
 * 1. advance_task_progress(p_user_id uuid, p_action_type text, p_increment integer DEFAULT 1, p_absolute boolean DEFAULT false)
 *    —— sql/010_task_system_fix.sql:230、sql/004_new_project_rpc.sql:353
 * 2. claim_task_reward(p_usertask_id integer) —— sql/004_new_project_rpc.sql:245
 * 3. complete_user_login(p_user_id uuid) —— sql/011_task_perf.sql:114
 * 4. create_poll_with_options(p_title text, p_description text, p_options text[], p_max_choices integer,
 *    p_expires_at timestamptz, p_creator_user_id uuid, p_creator_device_id text) —— supabase_schema.sql:542
 * 5. get_user_tasks_bootstrap(p_user_id uuid) —— sql/011_task_perf.sql:56
 * 6. has_created_poll_today(p_creator_user_id uuid, p_creator_device_id text) —— supabase_schema.sql:665
 *    （线上备份 functions.sql:450 为 p_user, p_device，按位置兼容）
 * 7. has_voted_on_poll(p_poll_id uuid, p_voter_user_id uuid, p_voter_device_id text) —— supabase_schema.sql:688
 *    （线上备份 functions.sql:465 为 p_poll integer, p_user, p_device，按位置兼容）
 * 8. increment_post_views(p_post_id uuid) —— sql/004_new_project_rpc.sql:72
 * 9. increment_site_views() —— sql/004_new_project_rpc.sql:39
 * 10. init_user_tasks(p_user_id uuid) —— sql/010_task_system_fix.sql:322
 * 11. toggle_comment_reaction(p_comment_id uuid, p_user_id uuid, p_type text) —— sql/004_new_project_rpc.sql:164
 * 12. toggle_post_reaction(p_post_id uuid, p_user_id uuid, p_type text) —— sql/004_new_project_rpc.sql:98
 * 13. vote_on_poll(p_poll_id uuid, p_option_ids uuid[], p_voter_user_id uuid, p_voter_device_id text)
 *    —— supabase_schema.sql:597
 *
 * 注：poll 相关函数在线上备份中仅存在 has_created_poll_today / has_voted_on_poll，
 * create_poll_with_options 与 vote_on_poll 需在目标库部署 supabase_schema.sql 中的定义。
 */

interface RpcSpec {
  /** 与前端调用一致的规范参数名，按 SQL 位置顺序排列。 */
  readonly params: readonly string[];
  /** 线上备份等变体参数名 → 规范参数名。 */
  readonly aliases?: Readonly<Record<string, string>>;
}

export const RPC_SPECS: Readonly<Record<string, RpcSpec>> = Object.freeze({
  advance_task_progress: {
    params: ['p_user_id', 'p_action_type', 'p_increment', 'p_absolute']
  },
  claim_task_reward: {
    params: ['p_usertask_id']
  },
  complete_user_login: {
    params: ['p_user_id']
  },
  create_poll_with_options: {
    params: [
      'p_title',
      'p_description',
      'p_options',
      'p_max_choices',
      'p_expires_at',
      'p_creator_user_id',
      'p_creator_device_id'
    ]
  },
  get_user_tasks_bootstrap: {
    params: ['p_user_id']
  },
  has_created_poll_today: {
    params: ['p_creator_user_id', 'p_creator_device_id'],
    aliases: { p_user: 'p_creator_user_id', p_device: 'p_creator_device_id' }
  },
  has_voted_on_poll: {
    params: ['p_poll_id', 'p_voter_user_id', 'p_voter_device_id'],
    aliases: { p_poll: 'p_poll_id', p_user: 'p_voter_user_id', p_device: 'p_voter_device_id' }
  },
  increment_post_views: {
    params: ['p_post_id']
  },
  increment_site_views: {
    params: []
  },
  init_user_tasks: {
    params: ['p_user_id']
  },
  toggle_comment_reaction: {
    params: ['p_comment_id', 'p_user_id', 'p_type']
  },
  toggle_post_reaction: {
    params: ['p_post_id', 'p_user_id', 'p_type']
  },
  vote_on_poll: {
    params: ['p_poll_id', 'p_option_ids', 'p_voter_user_id', 'p_voter_device_id']
  }
});

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isRpcAllowed(name: string): boolean {
  return Object.prototype.hasOwnProperty.call(RPC_SPECS, name);
}

/**
 * 根据白名单将命名参数映射为位置参数并执行 select * from public.<fn>(...)。
 * 身份校验完全由数据库函数内部的 auth.uid() 与 RLS 完成。
 */
export async function callRpc(
  name: string,
  body: unknown,
  _user: AuthContextUser | null,
  client: PoolClient
): Promise<unknown> {
  const spec = RPC_SPECS[name];
  if (!spec) {
    throw new DbError('PGRST202', `Could not find the function public.${name}`, undefined, undefined, 404);
  }

  const input: Record<string, unknown> = body === undefined || body === null ? {} : isPlainObject(body)
    ? body
    : (() => {
        throw new DbError('PGRST100', 'RPC 请求体必须是 JSON 对象', undefined, undefined, 400);
      })();

  const byIndex = new Map<number, unknown>();
  let lastIndex = -1;
  for (const [key, value] of Object.entries(input)) {
    const canonical = spec.aliases?.[key] ?? key;
    const index = spec.params.indexOf(canonical);
    if (index < 0) {
      throw new DbError(
        'PGRST202',
        `Unknown parameter '${key}' for function public.${name}`,
        undefined,
        `可用参数: ${spec.params.join(', ') || '(无)'}`,
        400
      );
    }
    byIndex.set(index, value);
    if (index > lastIndex) lastIndex = index;
  }

  const values: unknown[] = [];
  const placeholders: string[] = [];
  for (let i = 0; i <= lastIndex; i += 1) {
    values.push(byIndex.has(i) ? byIndex.get(i) : null);
    placeholders.push(`$${i + 1}`);
  }

  const sql = `select * from public.${name}(${placeholders.join(', ')})`;
  let result;
  try {
    result = await client.query<Record<string, unknown>>(sql, values);
  } catch (err) {
    const pgError = err as { code?: unknown; message?: unknown };
    if (pgError?.code === '42883' || pgError?.code === '42P01') {
      throw new DbError('PGRST202', `Could not find the function public.${name}`, undefined, undefined, 404);
    }
    throw err;
  }

  const rows = result.rows;
  if (rows.length === 0) return null;
  if (rows.length === 1) {
    const keys = Object.keys(rows[0]);
    // 标量与 jsonb/json 返回函数（单列单行）解包为 PostgREST 风格的值；
    // returns table(...) 的多列函数（如 toggle_post_reaction）返回行数组。
    if (keys.length === 1) return rows[0][keys[0]];
  }
  return rows;
}
