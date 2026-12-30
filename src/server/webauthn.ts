import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse
} from '@simplewebauthn/server';
import type {
  AuthenticationResponseJSON,
  RegistrationResponseJSON,
  AuthenticatorTransportFuture
} from '@simplewebauthn/server';
import { DbError, withAdminClient } from './db';
import { getAuthUserById, type SessionUser } from './auth';

/**
 * WebAuthn / Passkey 服务端实现。
 *
 * 版本假设：@simplewebauthn/server ^13.x（与 v14 核心签名一致）：
 * - generateRegistrationOptions 为 async，userID 必须是 Uint8Array（不接受字符串）
 * - verifyRegistrationResponse 返回 registrationInfo.credential = {id, publicKey, counter, transports}
 * - verifyAuthenticationResponse 使用 credential（非旧版 authenticator）字段，
 *   并返回 authenticationInfo.newCounter
 * - expectedOrigin / expectedRPID 均接受数组
 *
 * 数据库列来自 Supabase 备份：
 * - auth.webauthn_credentials: credential_id bytea, public_key bytea, transports text(JSON), sign_count bigint
 * - auth.webauthn_challenges: user_id uuid, challenge_type text, session_data jsonb, expires_at timestamptz
 */

type RegistrationOptions = Awaited<ReturnType<typeof generateRegistrationOptions>>;
type AuthenticationOptions = Awaited<ReturnType<typeof generateAuthenticationOptions>>;

interface CredentialRow {
  id: string;
  user_id: string;
  credential_id: Buffer;
  public_key: Buffer;
  attestation_type: string | null;
  aaguid: string | null;
  sign_count: number;
  transports: unknown;
  backup_eligible: boolean | null;
  backed_up: boolean | null;
  friendly_name: string | null;
  created_at: Date;
  updated_at: Date;
  last_used_at: Date | null;
}

interface ChallengeSessionData {
  challenge?: string;
  rpId?: string;
  userVerification?: string;
}

interface ChallengeRow {
  id: string;
  user_id: string | null;
  challenge_type: string;
  session_data: ChallengeSessionData;
  created_at: Date;
  expires_at: Date;
}

export interface StoredCredentialSummary {
  id: string;
  friendly_name: string | null;
  created_at: Date;
  last_used_at: Date | null;
}

const VALID_TRANSPORTS = new Set([
  'ble', 'cable', 'hybrid', 'internal', 'nfc', 'smart-card', 'usb'
]);

function getRpConfig(): { rpID: string; rpName: string; origins: string[] } {
  const rpID = process.env.BLOG_WEBAUTHN_RP_ID || 'slwen.cn';
  const origins = [
    process.env.BLOG_WEBAUTHN_ORIGIN_1,
    process.env.BLOG_WEBAUTHN_ORIGIN_2
  ].filter((value): value is string => typeof value === 'string' && value.length > 0);
  return {
    rpID,
    rpName: 'SL-WEN 博客',
    origins: origins.length > 0 ? origins : ['https://slwen.cn', 'https://www.slwen.cn']
  };
}

function base64urlToBuffer(value: string): Buffer {
  return Buffer.from(value, 'base64url');
}

function bufferToBase64url(value: Buffer | Uint8Array): string {
  return Buffer.from(value).toString('base64url');
}

/** pg 返回 bytea 为 Buffer；显式拷贝为 Uint8Array 供 simplewebauthn 使用。 */
function toUint8Array(value: Buffer): Uint8Array<ArrayBuffer> {
  return new Uint8Array(value);
}

function parseTransports(value: unknown): AuthenticatorTransportFuture[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const result = value.filter(
    (item): item is AuthenticatorTransportFuture =>
      typeof item === 'string' && VALID_TRANSPORTS.has(item)
  );
  return result.length > 0 ? result : undefined;
}

/** simplewebauthn v13 的 aaguid 为 16 字节 base64url，转为 PostgreSQL uuid 文本。 */
function aaguidToUuid(value: string | undefined): string | null {
  if (!value) return null;
  const bytes = base64urlToBuffer(value);
  if (bytes.length !== 16) return null;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

async function saveChallenge(
  client: PoolClient,
  challengeType: 'registration' | 'authentication',
  userId: string | null,
  challenge: string,
  rpId: string
): Promise<void> {
  await client.query(
    `INSERT INTO auth.webauthn_challenges
       (id, user_id, challenge_type, session_data, created_at, expires_at)
     VALUES ($1, $2, $3, $4::jsonb, now(), now() + interval '5 minutes')`,
    [
      randomUUID(),
      userId,
      challengeType,
      JSON.stringify({ challenge, rpId, userVerification: 'preferred' } satisfies ChallengeSessionData)
    ]
  );
}

async function loadChallenge(
  client: PoolClient,
  challengeType: 'registration' | 'authentication',
  userId: string | null
): Promise<ChallengeRow> {
  const result = await client.query<ChallengeRow>(
    `SELECT * FROM auth.webauthn_challenges
      WHERE challenge_type = $1
        AND ($2::uuid IS NULL OR user_id = $2)
        AND expires_at > now()
      ORDER BY created_at DESC
      LIMIT 1`,
    [challengeType, userId]
  );
  const row = result.rows[0];
  if (!row || !row.session_data?.challenge) {
    throw new DbError('22023', '通行密钥挑战不存在或已过期，请重新操作', undefined, undefined, 400);
  }
  return row;
}

async function deleteChallenge(client: PoolClient, challengeId: string): Promise<void> {
  await client.query('DELETE FROM auth.webauthn_challenges WHERE id = $1', [challengeId]);
}

async function listUserCredentials(client: PoolClient, userId: string): Promise<CredentialRow[]> {
  const result = await client.query<CredentialRow>(
    'SELECT * FROM auth.webauthn_credentials WHERE user_id = $1 ORDER BY created_at DESC',
    [userId]
  );
  return result.rows;
}

/** 第一步：为已登录用户生成注册选项，并把 challenge 存入 auth.webauthn_challenges。 */
export async function createRegistrationOptions(user: SessionUser): Promise<RegistrationOptions> {
  const { rpID, rpName, origins } = getRpConfig();
  return withAdminClient(async (client) => {
    const existing = await listUserCredentials(client, user.id);
    const options = await generateRegistrationOptions({
      rpName,
      rpID,
      userName: user.email,
      userDisplayName: user.email,
      userID: Buffer.from(user.id, 'utf8'),
      attestationType: 'none',
      excludeCredentials: existing.map((cred) => ({
        id: bufferToBase64url(cred.credential_id),
        transports: parseTransports(cred.transports)
      })),
      authenticatorSelection: {
        residentKey: 'preferred',
        userVerification: 'preferred'
      },
      supportedAlgorithmIDs: [-7, -257]
    });
    await saveChallenge(client, 'registration', user.id, options.challenge, rpID);
    // origins 仅用于 verify 阶段校验，避免未使用变量告警
    void origins;
    return options;
  });
}

/** 第二步：校验注册响应并写入 auth.webauthn_credentials。 */
export async function verifyRegistration(
  user: SessionUser,
  response: unknown,
  friendlyName?: string
): Promise<{ id: string; friendly_name: string }> {
  const { rpID, origins } = getRpConfig();
  return withAdminClient(async (client) => {
    const challenge = await loadChallenge(client, 'registration', user.id);
    let verification: Awaited<ReturnType<typeof verifyRegistrationResponse>>;
    try {
      verification = await verifyRegistrationResponse({
        response: response as RegistrationResponseJSON,
        expectedChallenge: challenge.session_data.challenge as string,
        expectedOrigin: origins,
        expectedRPID: rpID,
        requireUserVerification: false
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : '通行密钥注册验证失败';
      throw new DbError('22023', message, undefined, undefined, 400);
    }

    if (!verification.verified || !verification.registrationInfo) {
      throw new DbError('22023', '通行密钥注册验证失败', undefined, undefined, 400);
    }

    const info = verification.registrationInfo;
    const credential = info.credential;
    const name = (friendlyName && friendlyName.trim()) || 'Passkey';
    const transports = parseTransports(credential.transports) ?? [];

    try {
      const inserted = await client.query<{ id: string; friendly_name: string }>(
        `INSERT INTO auth.webauthn_credentials (
           id, user_id, credential_id, public_key, attestation_type, aaguid,
           sign_count, transports, backup_eligible, backed_up,
           friendly_name, created_at, updated_at, last_used_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6,
           $7, $8::jsonb, $9, $10,
           $11, now(), now(), now()
         )
         RETURNING id, friendly_name`,
        [
          randomUUID(),
          user.id,
          base64urlToBuffer(credential.id),
          Buffer.from(credential.publicKey),
          info.fmt ?? 'none',
          aaguidToUuid(info.aaguid),
          credential.counter,
          JSON.stringify(transports),
          info.credentialBackedUp,
          info.credentialBackedUp,
          name
        ]
      );
      await deleteChallenge(client, challenge.id);
      return inserted.rows[0];
    } catch (err) {
      const pgError = err as { code?: unknown };
      if (pgError?.code === '23505') {
        throw new DbError('23505', '该通行密钥已绑定', undefined, undefined, 409);
      }
      throw err;
    }
  });
}

/** 第一步：生成无用户名的可发现凭据认证选项（登录页无需输入邮箱）。 */
export async function createAuthenticationOptions(): Promise<AuthenticationOptions> {
  const { rpID } = getRpConfig();
  return withAdminClient(async (client) => {
    const options = await generateAuthenticationOptions({
      rpID,
      userVerification: 'preferred',
      timeout: 60_000
    });
    await saveChallenge(client, 'authentication', null, options.challenge, rpID);
    return options;
  });
}

/** 第二步：按 response.id 定位凭据与用户，校验断言并更新 sign_count。 */
export async function verifyAuthentication(response: unknown): Promise<{ id: string; email: string }> {
  const { rpID, origins } = getRpConfig();
  const responseId =
    typeof response === 'object' && response !== null && 'id' in response
      ? (response as { id?: unknown }).id
      : undefined;
  if (typeof responseId !== 'string' || !responseId) {
    throw new DbError('22023', '缺少凭据 ID', undefined, undefined, 400);
  }

  const credentialId = base64urlToBuffer(responseId);
  return withAdminClient(async (client) => {
    const challenge = await loadChallenge(client, 'authentication', null);
    const found = await client.query<CredentialRow>(
      'SELECT * FROM auth.webauthn_credentials WHERE credential_id = $1 LIMIT 1',
      [credentialId]
    );
    const cred = found.rows[0];
    if (!cred) {
      throw new DbError('22023', '未找到该通行密钥，请重新绑定', undefined, undefined, 400);
    }

    const user = await getAuthUserById(cred.user_id);
    if (!user) {
      throw new DbError('42501', '通行密钥关联用户不存在', undefined, undefined, 401);
    }

    let verification: Awaited<ReturnType<typeof verifyAuthenticationResponse>>;
    try {
      verification = await verifyAuthenticationResponse({
        response: response as AuthenticationResponseJSON,
        expectedChallenge: challenge.session_data.challenge as string,
        expectedOrigin: origins,
        expectedRPID: rpID,
        credential: {
          id: bufferToBase64url(cred.credential_id),
          publicKey: toUint8Array(cred.public_key),
          counter: cred.sign_count,
          transports: parseTransports(cred.transports)
        },
        requireUserVerification: false
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : '通行密钥验证失败';
      throw new DbError('42501', message, undefined, undefined, 401);
    }

    if (!verification.verified) {
      throw new DbError('42501', '通行密钥验证失败', undefined, undefined, 401);
    }

    await client.query(
      `UPDATE auth.webauthn_credentials
          SET sign_count = $2, last_used_at = now(), updated_at = now()
        WHERE id = $1`,
      [cred.id, verification.authenticationInfo.newCounter]
    );
    await client.query('UPDATE auth.users SET last_sign_in_at = now() WHERE id = $1', [user.id]);
    await deleteChallenge(client, challenge.id);

    return { id: user.id, email: user.email };
  });
}

export async function listCredentials(userId: string): Promise<StoredCredentialSummary[]> {
  return withAdminClient(async (client) => {
    const rows = await listUserCredentials(client, userId);
    return rows.map((row) => ({
      id: row.id,
      friendly_name: row.friendly_name,
      created_at: row.created_at,
      last_used_at: row.last_used_at
    }));
  });
}

export async function updateCredentialName(
  userId: string,
  passkeyId: string,
  friendlyName: string
): Promise<void> {
  const name = friendlyName.trim();
  if (!name) {
    throw new DbError('22023', '名称不能为空', undefined, undefined, 400);
  }
  await withAdminClient(async (client) => {
    const result = await client.query(
      `UPDATE auth.webauthn_credentials
          SET friendly_name = $3, updated_at = now()
        WHERE id = $1 AND user_id = $2`,
      [passkeyId, userId, name]
    );
    if (result.rowCount === 0) {
      throw new DbError('PGRST116', '通行密钥不存在', undefined, undefined, 404);
    }
  });
}

export async function deleteCredential(userId: string, passkeyId: string): Promise<void> {
  await withAdminClient(async (client) => {
    const result = await client.query(
      'DELETE FROM auth.webauthn_credentials WHERE id = $1 AND user_id = $2',
      [passkeyId, userId]
    );
    if (result.rowCount === 0) {
      throw new DbError('PGRST116', '通行密钥不存在', undefined, undefined, 404);
    }
  });
}
