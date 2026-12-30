/**
 * 自建后端 API 兼容层（替代 @supabase/supabase-js 客户端）
 *
 * 认证与生态说明：
 * - 保留 Supabase 风格的 auth / from / rpc 调用形状，使既有 19 个业务文件零改动；
 * - 会话改由服务端 HttpOnly Cookie（blog_session，JWT HS256）承载，数据库权限由
 *   anon / authenticated 角色 + RLS + auth.uid() 保证，因此无需任何
 *   NEXT_PUBLIC_SUPABASE_* 环境变量，也不再使用 supabase-js 的本地锁与自动刷新；
 * - 所有请求同源 fetch('/api/...', { credentials: 'include' })，协议见
 *   .workbuddy/tmp/pg-api-protocol.md。
 */

// ---------------------------------------------------------------------------
// 通用错误与请求工具
// ---------------------------------------------------------------------------

export interface ApiErrorPayload {
  code?: string;
  message?: string;
  details?: string;
  hint?: string;
}

export class ApiError extends Error {
  readonly code: string;
  readonly details?: string;
  readonly hint?: string;
  readonly status?: number;

  constructor(
    message: string,
    options: {
      code?: string;
      details?: string;
      hint?: string;
      status?: number;
      name?: string;
    } = {}
  ) {
    super(message);
    this.name = options.name ?? 'ApiError';
    this.code = options.code ?? 'PGRST000';
    this.details = options.details;
    this.hint = options.hint;
    this.status = options.status;
  }
}

// 与未传入 Database 泛型时的 Supabase 客户端一致：业务侧按动态行读取字段。
// 借 JSON.parse 的返回类型表达「动态 JSON 值」，避免在适配层显式写出 any。
type DynamicJson = ReturnType<typeof JSON.parse>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const asApiError = (error: unknown): ApiError => {
  if (error instanceof ApiError) return error;
  return new ApiError(error instanceof Error ? error.message : '请求失败，请稍后重试', {
    code: 'PGRST000'
  });
};

const extractErrorRecord = (payload: unknown): ApiErrorPayload | null => {
  if (!isRecord(payload)) return null;
  if (isRecord(payload.error)) return payload.error as unknown as ApiErrorPayload;
  return payload as unknown as ApiErrorPayload;
};

const toApiError = (
  payload: unknown,
  status: number,
  fallbackMessage: string,
  codeOverride?: string
): ApiError => {
  const record = extractErrorRecord(payload);
  const code = codeOverride ?? (record?.code || `HTTP_${status}`);
  const message = record?.message || fallbackMessage;
  return new ApiError(message, {
    code,
    details: record?.details,
    hint: record?.hint,
    status
  });
};

const requestJson = async <T>(path: string, init: RequestInit = {}): Promise<T> => {
  const headers = new Headers(init.headers);
  headers.set('apikey', 'blog-web');
  headers.set('x-client-info', 'blog-app@1.0.1');
  if (init.body !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const response = await fetch(path, { ...init, headers, credentials: 'include' });
  const text = await response.text();
  let payload: unknown = null;
  if (text) {
    try {
      payload = JSON.parse(text) as unknown;
    } catch {
      payload = null;
    }
  }

  if (!response.ok) {
    throw toApiError(payload, response.status, `请求失败 (${response.status})`);
  }
  if (isRecord(payload) && isRecord(payload.error)) {
    throw toApiError(payload, response.status, '后端返回错误');
  }
  return payload as T;
};

const authPost = (action: string, body: Record<string, unknown> = {}): Promise<unknown> =>
  requestJson<unknown>(`/api/auth/${action}`, {
    method: 'POST',
    body: JSON.stringify(body)
  });

// ---------------------------------------------------------------------------
// Auth：类型与会话状态
// ---------------------------------------------------------------------------

/** 与 @supabase/supabase-js 的 User 形状保持一致，便于业务文件零改动。 */
export interface AuthUser {
  id: string;
  app_metadata: Record<string, unknown>;
  user_metadata: Record<string, unknown>;
  aud: string;
  email?: string;
  phone?: string;
  role?: string;
  created_at: string;
  email_confirmed_at?: string;
  last_sign_in_at?: string;
  updated_at?: string;
}

/** 与 @supabase/supabase-js 的 Session 形状保持一致；凭证实际在 HttpOnly Cookie 中。 */
export interface AuthSession {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  expires_at: number;
  token_type: 'bearer';
  user: AuthUser;
}

export type AuthChangeEvent = 'INITIAL_SESSION' | 'SIGNED_IN' | 'SIGNED_OUT' | 'TOKEN_REFRESHED' | 'USER_UPDATED';

type AuthChangeCallback = (event: AuthChangeEvent, session: AuthSession | null) => void;

interface PasskeyCredential {
  id: string;
  friendly_name?: string;
  created_at: string;
  last_used_at?: string;
}

interface AuthResult {
  data: { user: AuthUser | null; session: AuthSession | null };
  error: ApiError | null;
}

const authListeners = new Set<AuthChangeCallback>();
let cachedSession: AuthSession | null = null;
let sessionCacheValid = false;
let lastKnownUserId: string | null = null;
let lastAuthSyncValue: string | null = null;

const normalizeUser = (raw: unknown): AuthUser | null => {
  if (!isRecord(raw) || typeof raw.id !== 'string' || !raw.id) return null;
  return {
    id: raw.id,
    email: typeof raw.email === 'string' ? raw.email : undefined,
    phone: typeof raw.phone === 'string' ? raw.phone : undefined,
    aud: typeof raw.aud === 'string' ? raw.aud : 'authenticated',
    role: typeof raw.role === 'string' ? raw.role : 'authenticated',
    app_metadata: isRecord(raw.app_metadata)
      ? raw.app_metadata
      : { provider: 'email', providers: ['email'] },
    user_metadata: isRecord(raw.user_metadata) ? raw.user_metadata : {},
    created_at: typeof raw.created_at === 'string' ? raw.created_at : new Date(0).toISOString(),
    ...(typeof raw.email_confirmed_at === 'string'
      ? { email_confirmed_at: raw.email_confirmed_at }
      : {}),
    ...(typeof raw.last_sign_in_at === 'string' ? { last_sign_in_at: raw.last_sign_in_at } : {}),
    ...(typeof raw.updated_at === 'string' ? { updated_at: raw.updated_at } : {})
  };
};

const extractUser = (payload: unknown): AuthUser | null => {
  if (!isRecord(payload)) return null;
  if (isRecord(payload.user)) return normalizeUser(payload.user);
  if (isRecord(payload.session) && isRecord(payload.session.user)) {
    return normalizeUser(payload.session.user);
  }
  if (isRecord(payload.data)) return extractUser(payload.data);
  return null;
};

const makeSession = (user: AuthUser): AuthSession => {
  const expiresAt = Math.floor(Date.now() / 1000) + 3600;
  return {
    access_token: '',
    refresh_token: '',
    expires_in: 3600,
    expires_at: expiresAt,
    token_type: 'bearer',
    user
  };
};

const notifyAuthChange = (event: AuthChangeEvent, session: AuthSession | null): void => {
  for (const callback of Array.from(authListeners)) {
    try {
      // 回调必须同步返回；auth-context 自身会把数据库查询推入 setTimeout，不存在锁竞争
      callback(event, session);
    } catch (error) {
      console.error('[supabase-config] auth 状态回调异常:', error);
    }
  }
};

const writeAuthSyncMarker = (userId: string | null): void => {
  if (typeof window === 'undefined') return;
  try {
    const value = JSON.stringify({ userId, at: Date.now() });
    lastAuthSyncValue = value;
    window.localStorage.setItem('blog_auth_sync', value);
  } catch {
    // localStorage 不可用时仅依赖 visibilitychange 同步
  }
};

const commitAuthState = (session: AuthSession | null, event: 'SIGNED_IN' | 'SIGNED_OUT'): void => {
  cachedSession = session;
  sessionCacheValid = true;
  lastKnownUserId = session?.user.id ?? null;
  writeAuthSyncMarker(lastKnownUserId);
  // 延后触发，避免与 React 同一次事件循环中的状态更新冲突；不持任何锁
  if (typeof window !== 'undefined') {
    window.setTimeout(() => notifyAuthChange(event, session), 0);
  } else {
    notifyAuthChange(event, session);
  }
};

const scheduleCrossTabSync = (): void => {
  if (typeof window === 'undefined') return;
  window.setTimeout(() => {
    void (async () => {
      try {
        const payload = await authPost('session');
        const user = extractUser(payload);
        const nextUserId = user?.id ?? null;
        if (nextUserId === lastKnownUserId) return;
        const session = user ? makeSession(user) : null;
        cachedSession = session;
        sessionCacheValid = true;
        lastKnownUserId = nextUserId;
        notifyAuthChange(nextUserId ? 'SIGNED_IN' : 'SIGNED_OUT', session);
      } catch {
        // 网络抖动时忽略，下次可见性变化会重新同步
      }
    })();
  }, 0);
};

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key === 'blog_auth_sync' && event.newValue !== lastAuthSyncValue) {
      lastAuthSyncValue = event.newValue;
      sessionCacheValid = false;
      scheduleCrossTabSync();
    }
  });
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        sessionCacheValid = false;
        scheduleCrossTabSync();
      }
    });
  }
}

// ---------------------------------------------------------------------------
// WebAuthn：服务端 options（base64url 字符串） ↔ 原生 BufferSource
// ---------------------------------------------------------------------------

interface WebAuthnJsonDescriptor {
  id?: unknown;
  type?: string;
  transports?: string[];
  [key: string]: unknown;
}

interface WebAuthnJsonUser {
  id?: unknown;
  name?: string;
  displayName?: string;
  [key: string]: unknown;
}

interface WebAuthnJsonOptions {
  challenge?: unknown;
  user?: WebAuthnJsonUser;
  excludeCredentials?: WebAuthnJsonDescriptor[];
  allowCredentials?: WebAuthnJsonDescriptor[];
  [key: string]: unknown;
}

interface NativeCredentialLike {
  id: string;
  rawId: unknown;
  type: string;
  response: unknown;
  getClientExtensionResults?: () => Record<string, unknown>;
}

interface RegistrationResponseJson {
  id: string;
  rawId: string;
  type: string;
  clientExtensionResults: Record<string, unknown>;
  response: {
    clientDataJSON: string;
    attestationObject: string;
    authenticatorData?: string;
    publicKey?: string;
    publicKeyAlgorithm?: number;
    transports?: string[];
  };
}

interface AuthenticationResponseJson {
  id: string;
  rawId: string;
  type: string;
  clientExtensionResults: Record<string, unknown>;
  response: {
    clientDataJSON: string;
    authenticatorData: string;
    signature: string;
    userHandle?: string;
  };
}

const bytesToBase64Url = (bytes: Uint8Array): string => {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  const base64 =
    typeof btoa === 'function' ? btoa(binary) : Buffer.from(bytes).toString('base64');
  return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

const base64UrlToBytes = (value: string): Uint8Array => {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const binary =
    typeof atob === 'function'
      ? atob(padded)
      : Buffer.from(padded, 'base64').toString('binary');
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
};

// @simplewebauthn/server 返回的 options 经 JSON 序列化后 challenge / user.id /
// allowCredentials[].id / excludeCredentials[].id 多为 base64url 字符串（也兼容旧的
// number[]、JSON Buffer 或 ArrayBuffer 形态）；原生 navigator.credentials API 必须收到
// BufferSource，故在此统一转成 Uint8Array。
const toBytes = (value: unknown): Uint8Array => {
  if (typeof value === 'string') return base64UrlToBytes(value);
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (Array.isArray(value) && value.every((item): item is number => typeof item === 'number')) {
    return Uint8Array.from(value);
  }
  if (isRecord(value) && Array.isArray(value.data)) {
    return toBytes(value.data);
  }
  throw new ApiError('WebAuthn 选项格式无效：无法解析二进制字段', {
    code: 'invalid_webauthn_options'
  });
};

const toCreationOptions = (
  json: WebAuthnJsonOptions
): PublicKeyCredentialCreationOptions => {
  const options: Record<string, unknown> = { ...json, challenge: toBytes(json.challenge) };
  if (json.user) {
    options.user = { ...json.user, id: toBytes(json.user.id) };
  }
  if (Array.isArray(json.excludeCredentials)) {
    options.excludeCredentials = json.excludeCredentials.map((cred) => ({
      ...cred,
      id: toBytes(cred.id)
    }));
  }
  return options as unknown as PublicKeyCredentialCreationOptions;
};

const toRequestOptions = (json: WebAuthnJsonOptions): PublicKeyCredentialRequestOptions => {
  const options: Record<string, unknown> = { ...json, challenge: toBytes(json.challenge) };
  if (Array.isArray(json.allowCredentials)) {
    options.allowCredentials = json.allowCredentials.map((cred) => ({
      ...cred,
      id: toBytes(cred.id)
    }));
  }
  return options as unknown as PublicKeyCredentialRequestOptions;
};

const serializeRegistrationCredential = (
  credential: NativeCredentialLike
): RegistrationResponseJson => {
  const response = isRecord(credential.response)
    ? (credential.response as Record<string, unknown>)
    : {};
  const result: RegistrationResponseJson = {
    id: credential.id,
    rawId: bytesToBase64Url(toBytes(credential.rawId)),
    type: credential.type,
    clientExtensionResults: credential.getClientExtensionResults?.() ?? {},
    response: {
      clientDataJSON: bytesToBase64Url(toBytes(response.clientDataJSON)),
      attestationObject: bytesToBase64Url(toBytes(response.attestationObject))
    }
  };
  if (typeof response.getTransports === 'function') {
    result.response.transports = (response.getTransports as () => string[])();
  }
  if (response.authenticatorData !== undefined && response.authenticatorData !== null) {
    result.response.authenticatorData = bytesToBase64Url(toBytes(response.authenticatorData));
  }
  if (response.publicKey !== undefined && response.publicKey !== null) {
    result.response.publicKey = bytesToBase64Url(toBytes(response.publicKey));
  }
  if (typeof response.publicKeyAlgorithm === 'number') {
    result.response.publicKeyAlgorithm = response.publicKeyAlgorithm;
  }
  return result;
};

const serializeAuthenticationCredential = (
  credential: NativeCredentialLike
): AuthenticationResponseJson => {
  const response = isRecord(credential.response)
    ? (credential.response as Record<string, unknown>)
    : {};
  const result: AuthenticationResponseJson = {
    id: credential.id,
    rawId: bytesToBase64Url(toBytes(credential.rawId)),
    type: credential.type,
    clientExtensionResults: credential.getClientExtensionResults?.() ?? {},
    response: {
      clientDataJSON: bytesToBase64Url(toBytes(response.clientDataJSON)),
      authenticatorData: bytesToBase64Url(toBytes(response.authenticatorData)),
      signature: bytesToBase64Url(toBytes(response.signature))
    }
  };
  if (response.userHandle !== undefined && response.userHandle !== null) {
    result.response.userHandle = bytesToBase64Url(toBytes(response.userHandle));
  }
  return result;
};

const asCredentialError = (error: unknown): ApiError => {
  if (error instanceof ApiError) return error;
  const name = isRecord(error) && typeof error.name === 'string' ? error.name : '';
  const message = error instanceof Error ? error.message : '通行密钥操作失败';
  if (name === 'NotAllowedError' || name === 'AbortError') {
    return new ApiError(message, {
      code: 'NotAllowedError',
      name: 'NotAllowedError'
    });
  }
  return new ApiError(message, { code: name || 'webauthn_failed', name: name || 'ApiError' });
};

// 服务端尚未部署 passkey 路由（404/501）或显式返回 passkey_disabled 时，保持原有错误码语义
const ensurePasskeyEnabled = (error: unknown): ApiError => {
  const apiError = asCredentialError(error);
  if (
    apiError.code === 'passkey_disabled' ||
    apiError.status === 404 ||
    apiError.status === 501
  ) {
    return new ApiError('通行密钥尚未在服务端启用', {
      code: 'passkey_disabled',
      status: apiError.status
    });
  }
  return apiError;
};

const extractWebAuthnOptions = (payload: unknown): WebAuthnJsonOptions | null => {
  if (isRecord(payload) && isRecord(payload.options)) {
    return payload.options as unknown as WebAuthnJsonOptions;
  }
  if (isRecord(payload) && isRecord(payload.data) && isRecord(payload.data.options)) {
    return payload.data.options as unknown as WebAuthnJsonOptions;
  }
  return null;
};

const normalizePasskey = (raw: unknown): PasskeyCredential => {
  if (!isRecord(raw)) {
    return { id: '', created_at: new Date(0).toISOString() };
  }
  return {
    id: typeof raw.id === 'string' ? raw.id : '',
    friendly_name:
      typeof raw.friendly_name === 'string' ? raw.friendly_name : undefined,
    created_at: typeof raw.created_at === 'string' ? raw.created_at : new Date(0).toISOString(),
    last_used_at: typeof raw.last_used_at === 'string' ? raw.last_used_at : undefined
  };
};

const passkeyApi = {
  list: async (): Promise<{ data: PasskeyCredential[] | null; error: ApiError | null }> => {
    try {
      const payload = await authPost('passkey/list');
      const credentials =
        isRecord(payload) && Array.isArray(payload.credentials) ? payload.credentials : [];
      return { data: credentials.map(normalizePasskey), error: null };
    } catch (error) {
      return { data: null, error: ensurePasskeyEnabled(error) };
    }
  },
  update: async (params: {
    passkeyId: string;
    friendlyName: string;
  }): Promise<{ data: { ok: boolean } | null; error: ApiError | null }> => {
    try {
      const data = await requestJson<{ ok: boolean }>('/api/auth/passkey/update', {
        method: 'POST',
        body: JSON.stringify(params)
      });
      return { data, error: null };
    } catch (error) {
      return { data: null, error: ensurePasskeyEnabled(error) };
    }
  },
  delete: async (params: {
    passkeyId: string;
  }): Promise<{ data: { ok: boolean } | null; error: ApiError | null }> => {
    try {
      const data = await requestJson<{ ok: boolean }>('/api/auth/passkey/delete', {
        method: 'POST',
        body: JSON.stringify(params)
      });
      return { data, error: null };
    } catch (error) {
      return { data: null, error: ensurePasskeyEnabled(error) };
    }
  }
};

const authApi = {
  getSession: async (): Promise<{ data: { session: AuthSession | null }; error: ApiError | null }> => {
    if (sessionCacheValid) return { data: { session: cachedSession }, error: null };
    try {
      const payload = await authPost('session');
      const user = extractUser(payload);
      const session = user ? makeSession(user) : null;
      cachedSession = session;
      sessionCacheValid = true;
      lastKnownUserId = user?.id ?? null;
      return { data: { session }, error: null };
    } catch (error) {
      return { data: { session: null }, error: asApiError(error) };
    }
  },

  getUser: async (): Promise<{ data: { user: AuthUser | null }; error: ApiError | null }> => {
    try {
      const payload = await authPost('user');
      return { data: { user: extractUser(payload) }, error: null };
    } catch (error) {
      return { data: { user: null }, error: asApiError(error) };
    }
  },

  signInWithPassword: async (credentials: {
    email: string;
    password: string;
  }): Promise<AuthResult> => {
    try {
      const payload = await authPost('login', {
        email: credentials.email,
        password: credentials.password
      });
      const user = extractUser(payload);
      if (!user) {
        return {
          data: { user: null, session: null },
          error: new ApiError('登录失败：未返回用户信息', { code: 'login_failed' })
        };
      }
      const session = makeSession(user);
      commitAuthState(session, 'SIGNED_IN');
      return { data: { user, session }, error: null };
    } catch (error) {
      return { data: { user: null, session: null }, error: asApiError(error) };
    }
  },

  signUp: async (credentials: {
    email: string;
    password: string;
    options?: { data?: Record<string, unknown>; emailRedirectTo?: string };
  }): Promise<AuthResult> => {
    try {
      const payload = await authPost('signup', {
        email: credentials.email,
        password: credentials.password,
        ...(credentials.options?.data ? { data: credentials.options.data } : {})
      });
      const user = extractUser(payload);
      if (!user) {
        return {
          data: { user: null, session: null },
          error: new ApiError('注册失败：未返回用户信息', { code: 'signup_failed' })
        };
      }
      // 服务端需邮箱确认，不自动登录，不发出 SIGNED_IN
      return { data: { user, session: null }, error: null };
    } catch (error) {
      return { data: { user: null, session: null }, error: asApiError(error) };
    }
  },

  signOut: async (): Promise<{ error: ApiError | null }> => {
    let error: ApiError | null = null;
    try {
      await authPost('logout');
    } catch (caught) {
      error = asApiError(caught);
    }
    commitAuthState(null, 'SIGNED_OUT');
    return { error };
  },

  resetPasswordForEmail: async (
    email: string
  ): Promise<{ data: Record<string, unknown>; error: ApiError | null }> => {
    try {
      const data = await requestJson<Record<string, unknown>>('/api/auth/reset_password', {
        method: 'POST',
        body: JSON.stringify({ email })
      });
      return { data, error: null };
    } catch (error) {
      return { data: {}, error: asApiError(error) };
    }
  },

  onAuthStateChange: (
    callback: AuthChangeCallback
  ): {
    data: { subscription: { unsubscribe: () => void } };
    error: null;
  } => {
    authListeners.add(callback);
    const subscription = {
      unsubscribe: () => {
        authListeners.delete(callback);
      }
    };
    return { data: { subscription }, error: null };
  },

  signInWithPasskey: async (): Promise<{
    data: { user: AuthUser; session: AuthSession } | null;
    error: ApiError | null;
  }> => {
    try {
      if (typeof navigator === 'undefined' || typeof navigator.credentials?.get !== 'function') {
        return {
          data: null,
          error: new ApiError('当前浏览器不支持通行密钥', { code: 'passkey_unsupported' })
        };
      }
      let optionsPayload: unknown;
      try {
        optionsPayload = await authPost('passkey/auth-options');
      } catch (error) {
        return { data: null, error: ensurePasskeyEnabled(error) };
      }
      const options = extractWebAuthnOptions(optionsPayload);
      if (!options) {
        return {
          data: null,
          error: new ApiError('通行密钥尚未在服务端启用', { code: 'passkey_disabled' })
        };
      }

      let credential: NativeCredentialLike | null;
      try {
        credential = (await navigator.credentials.get({
          publicKey: toRequestOptions(options)
        })) as unknown as NativeCredentialLike | null;
      } catch (error) {
        return { data: null, error: asCredentialError(error) };
      }
      if (!credential) {
        return {
          data: null,
          error: new ApiError('已取消验证或验证超时', {
            code: 'NotAllowedError',
            name: 'NotAllowedError'
          })
        };
      }

      let verifyPayload: unknown;
      try {
        verifyPayload = await authPost('passkey/auth-verify', {
          response: serializeAuthenticationCredential(credential)
        });
      } catch (error) {
        return { data: null, error: ensurePasskeyEnabled(error) };
      }
      const user = extractUser(verifyPayload);
      if (!user) {
        return {
          data: null,
          error: new ApiError('通行密钥验证成功但未返回用户信息', {
            code: 'passkey_verify_failed'
          })
        };
      }
      const session = makeSession(user);
      commitAuthState(session, 'SIGNED_IN');
      return { data: { user, session }, error: null };
    } catch (error) {
      return { data: null, error: asCredentialError(error) };
    }
  },

  registerPasskey: async (): Promise<{
    data: { ok: boolean; credential?: { id: string; friendly_name?: string } } | null;
    error: ApiError | null;
  }> => {
    try {
      if (typeof navigator === 'undefined' || typeof navigator.credentials?.create !== 'function') {
        return {
          data: null,
          error: new ApiError('当前浏览器不支持通行密钥', { code: 'passkey_unsupported' })
        };
      }
      let optionsPayload: unknown;
      try {
        optionsPayload = await authPost('passkey/register-options');
      } catch (error) {
        return { data: null, error: ensurePasskeyEnabled(error) };
      }
      const options = extractWebAuthnOptions(optionsPayload);
      if (!options) {
        return {
          data: null,
          error: new ApiError('通行密钥尚未在服务端启用', { code: 'passkey_disabled' })
        };
      }

      let credential: NativeCredentialLike | null;
      try {
        credential = (await navigator.credentials.create({
          publicKey: toCreationOptions(options)
        })) as unknown as NativeCredentialLike | null;
      } catch (error) {
        return { data: null, error: asCredentialError(error) };
      }
      if (!credential) {
        return {
          data: null,
          error: new ApiError('已取消绑定或验证超时', {
            code: 'NotAllowedError',
            name: 'NotAllowedError'
          })
        };
      }

      try {
        const data = await requestJson<{
          ok: boolean;
          credential?: { id: string; friendly_name?: string };
        }>('/api/auth/passkey/register-verify', {
          method: 'POST',
          body: JSON.stringify({ response: serializeRegistrationCredential(credential) })
        });
        return { data, error: null };
      } catch (error) {
        return { data: null, error: ensurePasskeyEnabled(error) };
      }
    } catch (error) {
      return { data: null, error: asCredentialError(error) };
    }
  },

  passkey: passkeyApi
};

// ---------------------------------------------------------------------------
// from(table)：PostgREST 风格链式构造器（thenable）
// ---------------------------------------------------------------------------

// 默认按动态行数组推断，与未指定 Database 泛型时的 supabase-js 一致：
// .select() 链返回行数组，.single()/.maybeSingle() 收窄为单行动态对象。
export interface QueryResult<TData = DynamicJson[]> {
  data: TData | null;
  error: ApiError | null;
  count: number | null;
  status?: number;
  statusText?: string;
}

export interface SelectOptions {
  count?: 'exact' | 'planned' | 'estimated';
  head?: boolean;
}

export interface UpsertOptions {
  onConflict?: string;
  ignoreDuplicates?: boolean;
  count?: 'exact' | 'planned' | 'estimated';
}

export interface OrderOptions {
  ascending?: boolean;
  nullsFirst?: boolean;
}

type HttpMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE';

const encodeFilterValue = (value: unknown): string => {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (Array.isArray(value)) return `(${value.map((item) => encodeFilterValue(item)).join(',')})`;
  return String(value);
};

const encodeIsValue = (value: unknown): string => {
  const text = String(value).trim().toLowerCase();
  return text === 'not.null' ? 'not.null' : text;
};

const parseEmbeddedTasks = (columns: string): string[] | null => {
  const match = /tasks!inner\(([^)]*)\)/.exec(columns);
  if (!match) return null;
  const cols = match[1].split(',').map((item) => item.trim()).filter(Boolean);
  return cols.length > 0 ? cols : null;
};

/** 服务端未将 tasks!inner(...) 展平为嵌套对象时，客户端按 task_id 补齐 tasks 字段。 */
const attachEmbeddedTasks = async (
  rows: unknown[],
  embeddedColumns: readonly string[]
): Promise<unknown[]> => {
  const pending = rows.filter(
    (row): row is Record<string, unknown> =>
      isRecord(row) && !('tasks' in row) && typeof row.task_id === 'string'
  );
  if (pending.length === 0) return rows;
  const taskIds = Array.from(new Set(pending.map((row) => String(row.task_id))));
  const selectCols = embeddedColumns.includes('task_id')
    ? embeddedColumns
    : ['task_id', ...embeddedColumns];
  const url =
    `/api/db/tasks?select=${encodeURIComponent(selectCols.join(','))}` +
    `&in.task_id=${encodeURIComponent(JSON.stringify(taskIds))}`;
  const payload = await requestJson<{ data?: unknown }>(url);
  const tasks =
    isRecord(payload) && Array.isArray(payload.data)
      ? payload.data.filter(isRecord)
      : [];
  const byId = new Map<string, Record<string, unknown>>();
  for (const task of tasks) {
    if (typeof task.task_id !== 'string') continue;
    const nested: Record<string, unknown> = {};
    for (const col of embeddedColumns) nested[col] = task[col];
    byId.set(task.task_id, nested);
  }
  return rows.map((row) =>
    isRecord(row) && !('tasks' in row) && typeof row.task_id === 'string'
      ? { ...row, tasks: byId.get(row.task_id) ?? null }
      : row
  );
};

class PostgrestQueryBuilder<TData = DynamicJson[]> {
  private readonly table: string;
  private method: HttpMethod = 'GET';
  private body: unknown;
  private readonly params: Array<[string, string]> = [];
  private readonly prefer: string[] = [];
  private columns = '*';
  private head = false;
  private selectRequested = false;
  private countRequested = false;
  private singleMode = false;
  private maybeSingleMode = false;
  private rangeHeader: string | null = null;
  private resultPromise: Promise<QueryResult<TData>> | null = null;

  constructor(table: string) {
    this.table = table;
  }

  private mutated(): this {
    this.resultPromise = null;
    return this;
  }

  select(columns: string = '*', options?: SelectOptions): this {
    this.mutated();
    // 折叠多行模板字符串中的空白，便于服务端按逗号解析列名
    this.columns = columns.replace(/\s+/g, ' ').replace(/\s*,\s*/g, ',').trim() || '*';
    this.selectRequested = true;
    if (options?.head === true) {
      this.head = true;
      this.countRequested = true;
    }
    if (options?.count) {
      this.countRequested = true;
      if (!this.prefer.includes(`count=${options.count}`)) {
        this.prefer.push(`count=${options.count}`);
      }
    }
    return this;
  }

  insert<TRow extends object>(rows: TRow | TRow[]): this {
    this.mutated();
    this.method = 'POST';
    this.body = rows;
    return this;
  }

  upsert<TRow extends object>(rows: TRow | TRow[], options?: UpsertOptions): this {
    this.mutated();
    this.method = 'POST';
    this.body = rows;
    const resolution = options?.ignoreDuplicates
      ? 'resolution=ignore-duplicates'
      : 'resolution=merge-duplicates';
    if (!this.prefer.includes(resolution)) this.prefer.push(resolution);
    if (options?.onConflict) this.params.push(['on_conflict', options.onConflict]);
    if (options?.count) {
      this.countRequested = true;
      if (!this.prefer.includes(`count=${options.count}`)) {
        this.prefer.push(`count=${options.count}`);
      }
    }
    return this;
  }

  update<TRow extends object>(values: TRow): this {
    this.mutated();
    this.method = 'PATCH';
    this.body = values;
    return this;
  }

  delete(): this {
    this.mutated();
    this.method = 'DELETE';
    this.body = undefined;
    return this;
  }

  eq(column: string, value: unknown): this {
    this.mutated();
    this.params.push([`eq.${column}`, encodeFilterValue(value)]);
    return this;
  }

  lte(column: string, value: unknown): this {
    this.mutated();
    this.params.push([`lte.${column}`, encodeFilterValue(value)]);
    return this;
  }

  lt(column: string, value: unknown): this {
    this.mutated();
    this.params.push([`lt.${column}`, encodeFilterValue(value)]);
    return this;
  }

  gt(column: string, value: unknown): this {
    this.mutated();
    this.params.push([`gt.${column}`, encodeFilterValue(value)]);
    return this;
  }

  gte(column: string, value: unknown): this {
    this.mutated();
    this.params.push([`gte.${column}`, encodeFilterValue(value)]);
    return this;
  }

  in(column: string, values: readonly unknown[]): this {
    this.mutated();
    // 服务端 buildWhere 支持 JSON 数组字符串形式的 in 过滤
    this.params.push([`in.${column}`, JSON.stringify(values)]);
    return this;
  }

  is(column: string, value: unknown): this {
    this.mutated();
    const encoded = encodeIsValue(value);
    // 服务端 IS 仅支持 null / true / false；'not null' 无对应语法，
    // 现有调用仅用于 views（NOT NULL 列），省略该过滤即等价且避免误配成等值比较
    if (encoded === 'not.null' || encoded === 'not null') return this;
    this.params.push([`is.${column}`, encoded]);
    return this;
  }

  filter(column: string, operator: string, value: unknown): this {
    this.mutated();
    const op = operator.trim();
    if (op === 'eq' || op === 'neq' || op === 'gt' || op === 'gte' || op === 'lt' || op === 'lte') {
      this.params.push([`${op}.${column}`, encodeFilterValue(value)]);
    } else if (op === 'in') {
      return this.in(column, Array.isArray(value) ? value : [value]);
    } else if (op === 'is') {
      return this.is(column, value);
    } else {
      this.params.push([`${op}.${column}`, encodeFilterValue(value)]);
    }
    return this;
  }

  order(column: string, options?: OrderOptions | boolean): this {
    this.mutated();
    const opts: OrderOptions =
      typeof options === 'boolean' ? { ascending: options } : (options ?? {});
    const ascending = opts.ascending !== undefined ? opts.ascending : true;
    // 服务端仅解析 <column>.asc|desc；nullsFirst 由 PostgreSQL 默认排序行为决定
    this.params.push(['order', `${column}.${ascending ? 'asc' : 'desc'}`]);
    return this;
  }

  range(from: number, to: number): this {
    this.mutated();
    this.params.push(['offset', String(from)]);
    this.params.push(['limit', String(Math.max(0, to - from + 1))]);
    this.rangeHeader = `items=${from}-${to}`;
    return this;
  }

  limit(count: number): this {
    this.mutated();
    this.params.push(['limit', String(count)]);
    return this;
  }

  single(): PostgrestQueryBuilder<DynamicJson> {
    this.mutated();
    this.singleMode = true;
    this.maybeSingleMode = false;
    this.params.push(['single', 'true']);
    return this as unknown as PostgrestQueryBuilder<DynamicJson>;
  }

  maybeSingle(): PostgrestQueryBuilder<DynamicJson> {
    this.mutated();
    this.maybeSingleMode = true;
    this.singleMode = false;
    this.params.push(['maybeSingle', 'true']);
    return this as unknown as PostgrestQueryBuilder<DynamicJson>;
  }

  private buildUrl(): string {
    const search = new URLSearchParams();
    const embedded = parseEmbeddedTasks(this.columns);
    const plainColumns = embedded
      ? this.columns.replace(/,?\s*tasks!inner\([^)]*\)/g, '').replace(/^,+|,+$/g, '').trim() || '*'
      : this.columns;
    if (!this.head) search.set('select', plainColumns);
    for (const [key, value] of this.params) {
      search.append(key, value);
    }
    if (this.head) search.set('head', 'true');
    const query = search.toString();
    return `/api/db/${encodeURIComponent(this.table)}${query ? `?${query}` : ''}`;
  }

  private buildHeaders(): Headers {
    const headers = new Headers();
    if (this.body !== undefined) headers.set('Content-Type', 'application/json');
    const prefer = [...this.prefer];
    // 写入类操作链式 .select() / .single() / .maybeSingle() 时要求返回 representation
    if (
      this.method !== 'GET' &&
      (this.selectRequested || this.singleMode || this.maybeSingleMode) &&
      !prefer.includes('return=representation')
    ) {
      prefer.push('return=representation');
    }
    if (prefer.length > 0) headers.set('Prefer', prefer.join(','));
    if (this.singleMode) headers.set('Accept', 'application/vnd.pgrst.object+json');
    if (this.rangeHeader) headers.set('Range', this.rangeHeader);
    return headers;
  }

  execute(): Promise<QueryResult<TData>> {
    if (this.resultPromise) return this.resultPromise;
    this.resultPromise = this.run();
    return this.resultPromise;
  }

  private async run(): Promise<QueryResult<TData>> {
    const method = this.head ? 'GET' : this.method;
    const init: RequestInit = {
      method,
      headers: this.buildHeaders(),
      credentials: 'include'
    };
    if (this.body !== undefined && !this.head) {
      init.body = JSON.stringify(this.body);
    }

    try {
      const response = await fetch(this.buildUrl(), init);
      const text = await response.text();
      let payload: unknown = null;
      if (text) {
        try {
          payload = JSON.parse(text) as unknown;
        } catch {
          payload = null;
        }
      }
      if (!response.ok || (isRecord(payload) && isRecord(payload.error))) {
        throw toApiError(payload, response.status, `数据库请求失败 (${response.status})`);
      }

      let data: unknown =
        isRecord(payload) && 'data' in payload ? payload.data : payload;

      if (this.head) {
        data = null;
      } else {
        const embeddedColumns = parseEmbeddedTasks(this.columns);
        if (embeddedColumns && Array.isArray(data) && data.length > 0) {
          try {
            data = await attachEmbeddedTasks(data, embeddedColumns);
          } catch (joinError) {
            console.warn('[supabase-config] 补齐 tasks!inner 嵌套字段失败:', joinError);
          }
        }
        if (this.singleMode || this.maybeSingleMode) {
          if (Array.isArray(data)) data = data.length > 0 ? data[0] : null;
          if (data === undefined) data = null;
          if (this.singleMode && data === null) {
            throw new ApiError('JSON object requested, multiple (or no) rows returned', {
              code: 'PGRST116',
              status: response.status
            });
          }
        }
      }

      let count: number | null = null;
      if (isRecord(payload) && typeof payload.count === 'number') {
        count = payload.count;
      } else if (this.countRequested) {
        count = Array.isArray(data)
          ? data.length
          : data === null || data === undefined
            ? 0
            : 1;
      }

      return {
        data: data as TData | null,
        error: null,
        count,
        status: response.status,
        statusText: response.statusText
      };
    } catch (error) {
      const apiError = asApiError(error);
      return { data: null, error: apiError, count: null };
    }
  }

  then<TResult1 = QueryResult<TData>, TResult2 = never>(
    onfulfilled?:
      | ((value: QueryResult<TData>) => TResult1 | PromiseLike<TResult1>)
      | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
  ): Promise<TResult1 | TResult2> {
    return this.execute().then(onfulfilled, onrejected);
  }
}

// ---------------------------------------------------------------------------
// 统一导出的 supabase 兼容对象
// ---------------------------------------------------------------------------

export const supabase = {
  auth: authApi,
  from: <TData = DynamicJson[]>(table: string): PostgrestQueryBuilder<TData> =>
    new PostgrestQueryBuilder<TData>(table),
  rpc: async <TResult = DynamicJson>(
    name: string,
    params: Record<string, unknown> = {}
  ): Promise<{ data: TResult | null; error: ApiError | null }> => {
    try {
      const payload = await requestJson<{ data?: TResult }>(
        `/api/rpc/${encodeURIComponent(name)}`,
        {
          method: 'POST',
          body: JSON.stringify(params)
        }
      );
      // 服务端返回 { data: <jsonb> }，此处解包以对齐 supabase.rpc 的结果形状
      const data =
        isRecord(payload) && 'data' in payload
          ? (payload.data as TResult | null)
          : (payload as unknown as TResult);
      return { data, error: null };
    } catch (error) {
      const apiError = asApiError(error);
      // 兼容服务端 404 / 42883 形式的「函数不存在」，对齐 PostgREST 的 PGRST202
      if (apiError.status === 404 && apiError.code.startsWith('HTTP_')) {
        return {
          data: null,
          error: new ApiError(`Could not find the function public.${name}`, {
            code: 'PGRST202',
            status: apiError.status
          })
        };
      }
      return { data: null, error: apiError };
    }
  }
};

export const getCurrentUser = async () => {
  try {
    const {
      data: { user },
      error
    } = await supabase.auth.getUser();
    if (error) throw error;
    return user;
  } catch (error) {
    console.error('获取当前用户失败:', error);
    return null;
  }
};

export const getUserProfile = async (user_id: string) => {
  try {
    const { data, error } = await supabase
      .from('profiles')
      .select('*')
      .eq('user_id', user_id)
      .single();

    if (error) throw error;
    return data;
  } catch (error) {
    console.error('获取用户资料失败:', error);
    return null;
  }
};
