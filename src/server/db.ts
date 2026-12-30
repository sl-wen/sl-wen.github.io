import { Pool, type PoolClient } from 'pg';
import { NextResponse } from 'next/server';

/**
 * 自建后端数据库层（替代 Supabase PostgREST + Auth 的运行时上下文）。
 *
 * 会话隔离策略：
 * - 每次请求在一个事务内 SET LOCAL ROLE authenticated/anon，
 *   并通过 set_config(..., true) 注入 request.jwt.claim.sub / role，
 *   让数据库内现有的 auth.uid() 与全部 RLS 策略原样生效。
 * - SET LOCAL 仅在该事务内有效，commit/rollback 后自动恢复，可安全复用连接池。
 */

export interface PostgrestError {
  code: string;
  message: string;
  details?: string;
  hint?: string;
}

/** 与 auth.ts 的 SessionUser 结构兼容，避免循环依赖。 */
export interface AuthContextUser {
  id: string;
  email: string;
  role: 'authenticated';
}

interface PgErrorLike {
  code?: unknown;
  message?: unknown;
  detail?: unknown;
  hint?: unknown;
}

export class DbError extends Error implements PostgrestError {
  readonly code: string;
  readonly details?: string;
  readonly hint?: string;
  readonly status: number;

  constructor(code: string, message: string, details?: string, hint?: string, status?: number) {
    super(message);
    this.name = 'DbError';
    this.code = code;
    this.details = details;
    this.hint = hint;
    this.status = status ?? statusForCode(code);
  }

  toPostgrestError(): PostgrestError {
    const error: PostgrestError = { code: this.code, message: this.message };
    if (this.details) error.details = this.details;
    if (this.hint) error.hint = this.hint;
    return error;
  }
}

export function statusForCode(code: string): number {
  switch (code) {
    case '42501':
      return 401;
    case '23505':
      return 409;
    case '22P02':
    case '23503':
    case '23514':
    case '22023':
    case '42703':
    case '42804':
    case '22001':
    case 'PGRST100':
    case 'P0001':
      return 400;
    case '42P01':
    case '42883':
    case 'PGRST202':
      return 404;
    case 'PGRST116':
      return 406;
    case '23502':
      return 400;
    default:
      return 500;
  }
}

export function toPostgrestError(err: unknown): PostgrestError {
  if (err instanceof DbError) return err.toPostgrestError();
  const e = err as PgErrorLike | null;
  const code = typeof e?.code === 'string' ? e.code : 'P0001';
  const message = typeof e?.message === 'string' ? e.message : '数据库请求失败';
  const details = typeof e?.detail === 'string' ? e.detail : undefined;
  const hint = typeof e?.hint === 'string' ? e.hint : undefined;
  const result: PostgrestError = { code, message };
  if (details) result.details = details;
  if (hint) result.hint = hint;
  return result;
}

export function normalizeError(err: unknown): DbError {
  if (err instanceof DbError) return err;
  const pgError = toPostgrestError(err);
  return new DbError(pgError.code, pgError.message, pgError.details, pgError.hint);
}

export function errorResponse(err: unknown): NextResponse {
  const dbError = normalizeError(err);
  return NextResponse.json({ error: dbError.toPostgrestError() }, { status: dbError.status });
}

interface GlobalWithPools {
  __blogPgPool?: Pool;
  __blogPgAdminPool?: Pool;
}

const globalForPg = globalThis as unknown as GlobalWithPools;

/** 常规请求连接池（blog_app，受 RLS 约束）。 */
export function getPool(): Pool {
  if (!globalForPg.__blogPgPool) {
    const connectionString = process.env.BLOG_DATABASE_URL;
    if (!connectionString) {
      throw new DbError('P0001', 'BLOG_DATABASE_URL 未配置', undefined, '请在服务器 .env 中设置数据库连接串');
    }
    globalForPg.__blogPgPool = new Pool({
      connectionString,
      max: 10,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000
    });
  }
  return globalForPg.__blogPgPool;
}

/**
 * 认证专用连接池（访问 auth.users / auth.webauthn_*）。
 * 默认复用 BLOG_DATABASE_URL；若 blog_app 未被授予 auth 表权限，
 * 可额外配置 BLOG_ADMIN_DATABASE_URL 指向具备 auth 架构权限的角色。
 */
export function getAdminPool(): Pool {
  if (!globalForPg.__blogPgAdminPool) {
    const connectionString = process.env.BLOG_ADMIN_DATABASE_URL || process.env.BLOG_DATABASE_URL;
    if (!connectionString) {
      throw new DbError('P0001', 'BLOG_DATABASE_URL 未配置', undefined, '请在服务器 .env 中设置数据库连接串');
    }
    globalForPg.__blogPgAdminPool = new Pool({
      connectionString,
      max: 5,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000
    });
  }
  return globalForPg.__blogPgAdminPool;
}

/** 在事务内执行 fn，自动 commit / rollback / release，不切换角色。 */
export async function withAdminClient<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await getAdminPool().connect();
  let committed = false;
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    committed = true;
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackErr) {
      console.error('[db] ROLLBACK failed:', rollbackErr);
    }
    throw normalizeError(err);
  } finally {
    if (!committed) {
      // ROLLBACK 已在 catch 中执行；若 COMMIT 自身失败也尝试回滚一次
      try {
        await client.query('ROLLBACK');
      } catch {
        // 忽略：连接随后被释放
      }
    }
    client.release();
  }
}

/**
 * 在受 RLS 约束的事务内执行 fn。
 * 出错时抛出 DbError（携带 PostgREST 风格 {code, message, details, hint}），
 * 由 Route Handler 统一转为 { error: {...} } JSON 响应。
 */
export async function withDbContext<T>(
  user: AuthContextUser | null,
  fn: (client: PoolClient) => Promise<T>
): Promise<T> {
  const client = await getPool().connect();
  let committed = false;
  try {
    await client.query('BEGIN');

    if (user && user.role === 'authenticated') {
      await client.query('SET LOCAL ROLE authenticated');
      await client.query("SELECT set_config('request.jwt.claim.sub', $1, true)", [user.id]);
      await client.query("SELECT set_config('request.jwt.claim.role', 'authenticated', true)");
    } else {
      await client.query('SET LOCAL ROLE anon');
      await client.query("SELECT set_config('request.jwt.claim.sub', '', true)");
      await client.query("SELECT set_config('request.jwt.claim.role', 'anon', true)");
    }

    const result = await fn(client);
    await client.query('COMMIT');
    committed = true;
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackErr) {
      console.error('[db] ROLLBACK failed:', rollbackErr);
    }
    throw normalizeError(err);
  } finally {
    if (!committed) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // 忽略：连接随后被释放
      }
    }
    client.release();
  }
}

/** 与 withDbContext 等价，但以 {data, error} 形式返回结果。 */
export async function withDbContextSafe<T>(
  user: AuthContextUser | null,
  fn: (client: PoolClient) => Promise<T>
): Promise<{ data: T | null; error: PostgrestError | null }> {
  try {
    return { data: await withDbContext(user, fn), error: null };
  } catch (err) {
    return { data: null, error: toPostgrestError(err) };
  }
}
