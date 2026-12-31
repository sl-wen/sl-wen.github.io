import { createHmac, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import { cookies } from 'next/headers';
import type { NextResponse } from 'next/server';
import type { PoolClient } from 'pg';
import { DbError, withAdminClient, withDbContext } from './db';
import { sendConfirmEmail, sendResetEmail } from './mailer';

/**
 * 自建认证层：Node crypto HS256 JWT + scrypt 密码哈希。
 *
 * 复用现有 auth.users 表：
 * - confirmation_token / confirmation_sent_at 存邮箱确认令牌
 * - recovery_token / recovery_sent_at 存密码重置令牌
 * 无需新增表；确认/重置的邮件发送待 SMTP 配置，当前记录服务端日志。
 *
 * 历史用户密码为 Supabase bcrypt($2a$10$...)，不引入 bcrypt 依赖，
 * 通过 PostgreSQL pgcrypto 的 crypt() 校验并在首次登录时自动升级为 scrypt。
 */

export const SESSION_COOKIE = 'blog_session';
export const SESSION_MAX_AGE = 7 * 24 * 60 * 60; // 7 天

export interface SessionUser {
  id: string;
  email: string;
  role: 'authenticated';
  exp: number;
}

interface JwtClaims {
  sub: string;
  email: string;
  role: 'authenticated';
  iat: number;
  exp: number;
}

export interface AuthUserRow {
  id: string;
  email: string;
  encrypted_password: string | null;
  email_confirmed_at: Date | null;
  confirmed_at: Date | null;
  confirmation_token: string | null;
  confirmation_sent_at: Date | null;
  recovery_token: string | null;
  recovery_sent_at: Date | null;
  raw_app_meta_data: unknown;
  raw_user_meta_data: unknown;
  last_sign_in_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEY_LEN = 64;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;

function b64urlEncode(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

function b64urlDecode(input: string): Buffer {
  return Buffer.from(input, 'base64url');
}

function getJwtSecret(): Buffer {
  const secret = process.env.BLOG_JWT_SECRET;
  if (!secret) {
    throw new DbError('P0001', 'BLOG_JWT_SECRET 未配置', undefined, '请在服务器 .env 中设置至少 32 字节的密钥');
  }
  return /^[0-9a-f]{64}$/i.test(secret) ? Buffer.from(secret, 'hex') : Buffer.from(secret, 'utf8');
}

/** 签发 HS256 JWT，payload 与协议一致：{sub, email, role, iat, exp}。 */
export function signSessionToken(user: { id: string; email: string }, ttlSeconds = SESSION_MAX_AGE): string {
  const now = Math.floor(Date.now() / 1000);
  const claims: JwtClaims = {
    sub: user.id,
    email: user.email,
    role: 'authenticated',
    iat: now,
    exp: now + ttlSeconds
  };
  const header = b64urlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64urlEncode(JSON.stringify(claims));
  const signingInput = `${header}.${payload}`;
  const signature = createHmac('sha256', getJwtSecret()).update(signingInput).digest('base64url');
  return `${signingInput}.${signature}`;
}

/** 验签并检查 exp / 必需字段；失败返回 null。 */
export function verifySessionToken(token: string | undefined | null): SessionUser | null {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [headerPart, payloadPart, signaturePart] = parts;
  try {
    const header = JSON.parse(b64urlDecode(headerPart).toString('utf8')) as { alg?: unknown; typ?: unknown };
    if (header.alg !== 'HS256' || (header.typ !== undefined && header.typ !== 'JWT')) return null;

    const expected = createHmac('sha256', getJwtSecret())
      .update(`${headerPart}.${payloadPart}`)
      .digest();
    const actual = b64urlDecode(signaturePart);
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;

    const claims = JSON.parse(b64urlDecode(payloadPart).toString('utf8')) as Partial<JwtClaims>;
    if (typeof claims.sub !== 'string' || !UUID_RE.test(claims.sub)) return null;
    if (typeof claims.email !== 'string' || claims.role !== 'authenticated') return null;
    if (typeof claims.exp !== 'number' || claims.exp <= Math.floor(Date.now() / 1000)) return null;

    return { id: claims.sub, email: claims.email, role: 'authenticated', exp: claims.exp };
  } catch {
    return null;
  }
}

/** 从 HttpOnly Cookie blog_session 读取当前会话用户。 */
export async function getSessionUser(): Promise<SessionUser | null> {
  try {
    const store = await cookies();
    return verifySessionToken(store.get(SESSION_COOKIE)?.value);
  } catch {
    return null;
  }
}

/** 要求已登录；否则抛出 PostgREST 风格 42501 错误。 */
export async function requireUser(): Promise<SessionUser> {
  const user = await getSessionUser();
  if (!user) {
    throw new DbError('42501', 'AUTH_REQUIRED: 请先登录', undefined, '缺少有效的 blog_session Cookie', 401);
  }
  return user;
}

export function setSessionCookie(response: NextResponse, user: { id: string; email: string }): void {
  const token = signSessionToken(user);
  response.cookies.set(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: true,
    path: '/',
    maxAge: SESSION_MAX_AGE
  });
}

export function clearSessionCookie(response: NextResponse): void {
  response.cookies.set(SESSION_COOKIE, '', {
    httpOnly: true,
    sameSite: 'lax',
    secure: true,
    path: '/',
    maxAge: 0,
    expires: new Date(0)
  });
}

/** scrypt 密码哈希，格式：scrypt$<N>$<r>$<p>$<saltHex>$<hashHex>。 */
export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const key = scryptSync(password, salt, SCRYPT_KEY_LEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('hex')}$${key.toString('hex')}`;
}

function verifyScryptHash(password: string, stored: string): boolean {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const n = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (!Number.isInteger(n) || !Number.isInteger(r) || !Number.isInteger(p)) return false;
  const salt = Buffer.from(parts[4], 'hex');
  const expected = Buffer.from(parts[5], 'hex');
  if (!salt.length || !expected.length) return false;
  const actual = scryptSync(password, salt, expected.length, {
    N: n,
    r,
    p,
    maxmem: Math.max(SCRYPT_MAXMEM, n * r * 128 * 2)
  });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export interface PasswordVerification {
  valid: boolean;
  /** 旧版 bcrypt 哈希校验通过，需升级为 scrypt。 */
  needsUpgrade: boolean;
}

export async function verifyPassword(password: string, storedHash: string | null): Promise<PasswordVerification> {
  if (!storedHash) return { valid: false, needsUpgrade: false };
  if (storedHash.startsWith('scrypt$')) {
    return { valid: verifyScryptHash(password, storedHash), needsUpgrade: false };
  }
  if (/^\$2[aby]\$/.test(storedHash)) {
    // 兼容 Supabase 迁移前的 bcrypt 哈希：pgcrypto 的 bf 算法与 $2a$ 兼容
    const pgHash = storedHash.replace(/^\$2[by]\$/, '$2a$');
    let rows: Array<{ ok: boolean }>;
    try {
      rows = await withAdminClient(async (client) => {
        const result = await client.query<{ ok: boolean }>('SELECT crypt($1, $2) = $2 AS ok', [
          password,
          pgHash
        ]);
        return result.rows;
      });
    } catch (err) {
      const pgError = err as { code?: unknown };
      if (pgError?.code === '42883' || pgError?.code === '42501') {
        throw new DbError(
          'P0001',
          '旧版 bcrypt 密码校验需要 pgcrypto 扩展',
          undefined,
          '请执行 CREATE EXTENSION IF NOT EXISTS pgcrypto，或使用 recovery_token 重置密码',
          500
        );
      }
      throw err;
    }
    const ok = rows[0]?.ok === true;
    return { valid: ok, needsUpgrade: ok };
  }
  return { valid: false, needsUpgrade: false };
}

/** 确认认证相关表与列存在（基于备份 schema，无需新建表）。 */
export async function ensureAuthInfrastructure(): Promise<void> {
  await withAdminClient(async (client) => {
    const check = await client.query<{ table_name: string; column_name: string }>(
      `SELECT table_name, column_name
         FROM information_schema.columns
        WHERE table_schema = 'auth'
          AND table_name IN ('users', 'webauthn_credentials', 'webauthn_challenges')`
    );
    const existing = new Set(check.rows.map((r) => `${r.table_name}.${r.column_name}`));
    const required = [
      'users.id',
      'users.email',
      'users.encrypted_password',
      'users.confirmation_token',
      'users.recovery_token',
      'webauthn_credentials.credential_id',
      'webauthn_credentials.public_key',
      'webauthn_challenges.challenge_type',
      'webauthn_challenges.session_data'
    ];
    const missing = required.filter((key) => !existing.has(key));
    if (missing.length > 0) {
      throw new DbError(
        '42P01',
        `auth 架构缺少必要列: ${missing.join(', ')}`,
        undefined,
        '请先在 001_schema.sql 中完成 Supabase auth 表迁移'
      );
    }
  });
}

export async function getAuthUserByEmail(email: string): Promise<AuthUserRow | null> {
  return withAdminClient(async (client) => {
    const result = await client.query<AuthUserRow>(
      'SELECT * FROM auth.users WHERE lower(email) = lower($1) LIMIT 1',
      [email]
    );
    return result.rows[0] ?? null;
  });
}

export async function getAuthUserById(id: string): Promise<AuthUserRow | null> {
  return withAdminClient(async (client) => {
    const result = await client.query<AuthUserRow>('SELECT * FROM auth.users WHERE id = $1 LIMIT 1', [id]);
    return result.rows[0] ?? null;
  });
}

export interface LoginResult {
  id: string;
  email: string;
}

export async function loginWithPassword(email: string, password: string): Promise<LoginResult> {
  await ensureAuthInfrastructure();
  const user = await getAuthUserByEmail(email);
  if (!user) {
    throw new DbError('P0001', '邮箱或密码错误', undefined, undefined, 400);
  }
  const verification = await verifyPassword(password, user.encrypted_password);
  if (!verification.valid) {
    throw new DbError('P0001', '邮箱或密码错误', undefined, undefined, 400);
  }
  if (!user.email_confirmed_at && !user.confirmed_at) {
    throw new DbError('P0001', '邮箱尚未确认，请先完成邮箱验证', undefined, undefined, 400);
  }

  await withAdminClient(async (client: PoolClient) => {
    const updates: string[] = ['last_sign_in_at = now()', 'updated_at = now()'];
    const values: unknown[] = [user.id];
    if (verification.needsUpgrade) {
      updates.push(`encrypted_password = $${values.length + 1}`);
      values.push(hashPassword(password));
    }
    await client.query(`UPDATE auth.users SET ${updates.join(', ')} WHERE id = $1`, values);
  });

  return { id: user.id, email: user.email };
}

export interface SignupResult {
  user: LoginResult;
  confirmationToken: string;
}

export async function signupWithPassword(
  email: string,
  password: string,
  userData?: Record<string, unknown>
): Promise<SignupResult> {
  await ensureAuthInfrastructure();
  const normalizedEmail = email.trim().toLowerCase();
  const id = randomUUID();
  const confirmationToken = randomBytes(32).toString('base64url');
  const passwordHash = hashPassword(password);
  const username = typeof userData?.username === 'string' && userData.username.trim()
    ? userData.username.trim()
    : normalizedEmail.split('@')[0];

  try {
    await withAdminClient(async (client) => {
      await client.query(
        `INSERT INTO auth.users (
           instance_id, id, aud, role, email, encrypted_password,
           confirmation_token, confirmation_sent_at,
           raw_app_meta_data, raw_user_meta_data,
           created_at, updated_at
         ) VALUES (
           '00000000-0000-0000-0000-000000000000', $1, 'authenticated', 'authenticated', $2, $3,
           $4, now(),
           $5::jsonb, $6::jsonb,
           now(), now()
         )`,
        [
          id,
          normalizedEmail,
          passwordHash,
          confirmationToken,
          JSON.stringify({ provider: 'email', providers: ['email'] }),
          JSON.stringify({ sub: id, email: normalizedEmail, ...userData })
        ]
      );

    });

    // profiles 有 RLS，需以新用户的 JWT 上下文插入（而不是无 JWT 的 admin 连接）
    await withDbContext({ id, email: normalizedEmail, role: 'authenticated' }, async (client) => {
      await client.query(
        `INSERT INTO public.profiles (user_id, username, email)
         VALUES ($1, $2, $3)
         ON CONFLICT (user_id) DO NOTHING`,
        [id, username, normalizedEmail]
      );
    });
  } catch (err) {
    const pgError = err as { code?: unknown };
    if (pgError?.code === '23505') {
      throw new DbError('23505', '该邮箱已注册', undefined, undefined, 409);
    }
    throw err;
  }

  // 发送确认邮件（SMTP 未配置时仅记录日志，认证流程照常可用）
  const mail = await sendConfirmEmail(normalizedEmail, confirmationToken);
  if (!mail.sent) {
    console.info(`[auth] signup confirmation token for ${normalizedEmail}: ${confirmationToken} (mail not sent: ${mail.reason})`);
  }
  return { user: { id, email: normalizedEmail }, confirmationToken };
}

export async function confirmEmailToken(token: string): Promise<LoginResult> {
  await ensureAuthInfrastructure();
  return withAdminClient(async (client) => {
    const found = await client.query<AuthUserRow>(
      `SELECT * FROM auth.users
        WHERE confirmation_token = $1
          AND confirmation_token <> ''
          AND confirmation_sent_at > now() - interval '24 hours'
        LIMIT 1`,
      [token]
    );
    const user = found.rows[0];
    if (!user) {
      throw new DbError('22023', '确认令牌无效或已过期', undefined, undefined, 400);
    }
    await client.query(
      `UPDATE auth.users
          SET email_confirmed_at = now(),
              confirmed_at = now(),
              confirmation_token = '',
              updated_at = now()
        WHERE id = $1`,
      [user.id]
    );
    return { id: user.id, email: user.email };
  });
}

/**
 * 用 recovery_token 设置新密码（邮件链接最后一公里）。
 * 校验 24h 有效期（与 confirmEmailToken 一致），成功后清空令牌并更新 scrypt 哈希。
 *
 * 会话说明：会话为无状态 HS256 JWT，无法服务端吊销；重置密码后旧会话在
 * 自然过期（最长 7 天）前仍然有效。如需立即失效，可轮换 BLOG_JWT_SECRET
 * 或后续引入服务端会话版本号。
 */
export async function resetPasswordWithToken(token: string, newPassword: string): Promise<{ email: string }> {
  await ensureAuthInfrastructure();
  const passwordHash = hashPassword(newPassword);
  return withAdminClient(async (client) => {
    const found = await client.query<AuthUserRow>(
      `SELECT * FROM auth.users
        WHERE recovery_token = $1
          AND recovery_token <> ''
          AND recovery_sent_at > now() - interval '24 hours'
        LIMIT 1`,
      [token]
    );
    const user = found.rows[0];
    if (!user) {
      throw new DbError('22023', '重置链接无效或已过期', undefined, '链接 24 小时内有效，请重新申请密码重置', 400);
    }
    await client.query(
      `UPDATE auth.users
          SET encrypted_password = $2,
              recovery_token = '',
              recovery_sent_at = null,
              updated_at = now()
        WHERE id = $1`,
      [user.id, passwordHash]
    );
    return { email: user.email };
  });
}

export async function requestPasswordReset(email: string): Promise<void> {
  await ensureAuthInfrastructure();
  const user = await getAuthUserByEmail(email);
  if (!user) return; // 不暴露邮箱是否已注册

  const recoveryToken = randomBytes(32).toString('base64url');
  await withAdminClient(async (client) => {
    await client.query(
      `UPDATE auth.users
          SET recovery_token = $2,
              recovery_sent_at = now(),
              updated_at = now()
        WHERE id = $1`,
      [user.id, recoveryToken]
    );
  });
  // 发送重置邮件（SMTP 未配置时仅记录日志）
  const mail = await sendResetEmail(user.email, recoveryToken);
  if (!mail.sent) {
    console.info(`[auth] password reset token for ${user.email}: ${recoveryToken} (mail not sent: ${mail.reason})`);
  }
}
