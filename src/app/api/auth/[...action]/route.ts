import { NextResponse } from 'next/server';
import { DbError, errorResponse, withDbContext } from '@/server/db';
import {
  clearSessionCookie,
  confirmEmailToken,
  getSessionUser,
  loginWithPassword,
  requestPasswordReset,
  requireUser,
  resetPasswordWithToken,
  setSessionCookie,
  signupWithPassword
} from '@/server/auth';
import {
  createAuthenticationOptions,
  createRegistrationOptions,
  deleteCredential,
  listCredentials,
  updateCredentialName,
  verifyAuthentication,
  verifyRegistration
} from '@/server/webauthn';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface RouteContext {
  params: Promise<{ action: string[] }>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readBody(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (!text.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isPlainObject(parsed)) {
      throw new DbError('PGRST100', '请求体必须是 JSON 对象', undefined, undefined, 400);
    }
    return parsed;
  } catch (err) {
    if (err instanceof DbError) throw err;
    throw new DbError('PGRST100', '请求体不是合法 JSON', undefined, undefined, 400);
  }
}

function requireString(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  if (typeof value !== 'string' || !value.trim()) {
    throw new DbError('22023', `缺少必填参数: ${key}`, undefined, undefined, 400);
  }
  return value.trim();
}

function publicUser(user: { id: string; email: string }): Record<string, unknown> {
  return { id: user.id, email: user.email, role: 'authenticated', aud: 'authenticated' };
}

/**
 * 兼容扁平化与嵌套命名：
 * - passkey/register-options（若路径被编码为单个 segment）
 * - passkey-register-options / passkey.register-options（扁平写法）
 * - passkey + body.op 或 ?op=register-options
 */
function normalizeAction(raw: string, body: Record<string, unknown>, url: URL): string {
  const action = decodeURIComponent(raw).trim().toLowerCase();
  if (action === 'passkey') {
    const op =
      (typeof body.op === 'string' ? body.op : url.searchParams.get('op')) || '';
    return `passkey/${op.trim().toLowerCase()}`;
  }
  if (action.startsWith('passkey/')) return action;
  return action.replace(/^passkey[._-]+/, 'passkey/');
}

export async function POST(request: Request, context: RouteContext): Promise<NextResponse> {
  try {
    const { action: segments } = await context.params;
    const rawAction = segments.join('/');
    const body = await readBody(request);
    const url = new URL(request.url);
    const action = normalizeAction(rawAction, body, url);

    switch (action) {
      case 'login': {
        const email = requireString(body, 'email');
        const password = requireString(body, 'password');
        const user = await loginWithPassword(email, password);
        const profile = await withDbContext({ ...user, role: 'authenticated' }, async (client) => {
          const result = await client.query<Record<string, unknown>>(
            'SELECT * FROM public.profiles WHERE user_id = $1 LIMIT 1',
            [user.id]
          );
          return result.rows[0] ?? null;
        });
        const response = NextResponse.json({ ok: true, user, profile });
        setSessionCookie(response, user);
        return response;
      }

      case 'signup': {
        const email = requireString(body, 'email');
        const password = requireString(body, 'password');
        if (password.length < 8) {
          throw new DbError('22023', '密码至少需要 8 位', undefined, undefined, 400);
        }
        const data = isPlainObject(body.data) ? body.data : undefined;
        const result = await signupWithPassword(email, password, data);
        return NextResponse.json({ ok: true, user: result.user, needs_confirmation: true });
      }

      case 'confirm': {
        const token = requireString(body, 'token');
        await confirmEmailToken(token);
        return NextResponse.json({ ok: true });
      }

      case 'logout': {
        const response = NextResponse.json({ ok: true });
        clearSessionCookie(response);
        return response;
      }

      case 'session': {
        const user = await getSessionUser();
        return NextResponse.json({
          user: user ? publicUser(user) : null,
          session: user ? { user: publicUser(user) } : null
        });
      }

      case 'user': {
        const user = await getSessionUser();
        return NextResponse.json({ user: user ? publicUser(user) : null });
      }

      case 'reset_password': {
        const email = requireString(body, 'email');
        await requestPasswordReset(email);
        return NextResponse.json({ ok: true });
      }

      case 'reset_password_confirm': {
        const token = requireString(body, 'token');
        const newPassword = requireString(body, 'newPassword');
        if (newPassword.length < 8) {
          throw new DbError('22023', '密码至少需要 8 位', undefined, undefined, 400);
        }
        const kinds = [/[a-z]/, /[A-Z]/, /[0-9]/].filter((re) => re.test(newPassword)).length;
        if (kinds < 2) {
          throw new DbError('22023', '密码需包含大小写字母或数字其中 2 种', undefined, undefined, 400);
        }
        await resetPasswordWithToken(token, newPassword);
        return NextResponse.json({ ok: true });
      }

      case 'passkey/register-options': {
        const user = await requireUser();
        return NextResponse.json({ options: await createRegistrationOptions(user) });
      }

      case 'passkey/register-verify': {
        const user = await requireUser();
        if (!('response' in body)) {
          throw new DbError('22023', '缺少 WebAuthn response', undefined, undefined, 400);
        }
        const friendlyName = typeof body.friendlyName === 'string' ? body.friendlyName : undefined;
        const credential = await verifyRegistration(user, body.response, friendlyName);
        return NextResponse.json({ ok: true, credential });
      }

      case 'passkey/auth-options': {
        return NextResponse.json({ options: await createAuthenticationOptions() });
      }

      case 'passkey/auth-verify': {
        if (!('response' in body)) {
          throw new DbError('22023', '缺少 WebAuthn response', undefined, undefined, 400);
        }
        const user = await verifyAuthentication(body.response);
        const response = NextResponse.json({ ok: true, user });
        setSessionCookie(response, user);
        return response;
      }

      case 'passkey/list': {
        const user = await requireUser();
        return NextResponse.json({ credentials: await listCredentials(user.id) });
      }

      case 'passkey/update': {
        const user = await requireUser();
        const passkeyId = requireString(body, 'passkeyId');
        const friendlyName = requireString(body, 'friendlyName');
        await updateCredentialName(user.id, passkeyId, friendlyName);
        return NextResponse.json({ ok: true });
      }

      case 'passkey/delete': {
        const user = await requireUser();
        const passkeyId = requireString(body, 'passkeyId');
        await deleteCredential(user.id, passkeyId);
        return NextResponse.json({ ok: true });
      }

      default:
        throw new DbError('PGRST202', `Unknown auth action: ${rawAction}`, undefined, undefined, 404);
    }
  } catch (err) {
    return errorResponse(err);
  }
}

/**
 * GET /api/auth/confirm?token=... —— 邮件里的确认链接点击直达。
 * 成功 302 到登录页（带 confirmed=1 提示参数）；失败返回错误页面。
 */
export async function GET(request: Request, context: RouteContext): Promise<NextResponse> {
  const { action: segments } = await context.params;
  const action = segments.join('/');
  if (action !== 'confirm') {
    return errorResponse(new DbError('PGRST202', `Unknown auth action: ${action}`, undefined, undefined, 404));
  }
  const token = new URL(request.url).searchParams.get('token') || '';
  const page = (title: string, message: string, ok: boolean): NextResponse => {
    const html = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>邮箱确认</title></head>
<body style="font-family:-apple-system,'PingFang SC','Microsoft YaHei',sans-serif;background:#f4f5f7;padding:48px;">
<div style="max-width:480px;margin:0 auto;background:#fff;border-radius:12px;padding:32px;text-align:center;">
<h2 style="color:${ok ? '#16a34a' : '#dc2626'};">${title}</h2>
<p style="color:#374151;">${message}</p>
<a href="/login" style="display:inline-block;margin-top:16px;padding:10px 24px;background:#2563eb;color:#fff;border-radius:8px;text-decoration:none;">前往登录</a>
</div></body></html>`;
    return new NextResponse(html, { status: ok ? 200 : 400, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  };

  try {
    if (!token.trim()) {
      throw new DbError('22023', '缺少确认令牌', undefined, undefined, 400);
    }
    await confirmEmailToken(token);
    // 不能用 request.url —— nginx 反代下它是 http://localhost:3000/...，302 会把用户带到内网地址。
    // 从用户请求的 Host 头重建外部 URL。
    const host = request.headers.get('host') || 'slwen.cn';
    const proto = request.headers.get('x-forwarded-proto') || 'https';
    return NextResponse.redirect(`${proto}://${host}/login?confirmed=1`, 302);
  } catch (err) {
    if (err instanceof DbError) {
      return page('确认失败', err.message, false);
    }
    return page('确认失败', '链接无效或已过期，请重新注册', false);
  }
}
