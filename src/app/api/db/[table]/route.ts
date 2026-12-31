import { NextResponse } from 'next/server';
import { revalidatePath } from 'next/cache';
import { DbError, errorResponse, withDbContext } from '@/server/db';
import { getSessionUser } from '@/server/auth';
import { dbDelete, dbInsert, dbSelect, dbUpdate } from '@/server/dbapi';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 写操作成功后失效 ISR 缓存：
 * - 任何表写入都刷新首页（首页文章列表/统计 revalidate=60）。
 * - posts 写入额外刷新该文章详情页与文章列表相关页。
 * 注意：revalidatePath 只能在 Route Handler / Server Action 中调用，此处即为服务端入口。
 */
function revalidateFor(table: string, result: unknown): void {
  revalidatePath('/');
  if (table === 'posts') {
    // 从 insert/update 返回结果中尽量提取 post_id，精确失效对应文章页
    const data = (result as { data?: unknown })?.data;
    const record = Array.isArray(data) ? data[0] : data;
    const postId =
      record && typeof record === 'object' && 'post_id' in record
        ? String((record as Record<string, unknown>).post_id)
        : null;
    if (postId) {
      revalidatePath(`/article/${postId}`);
    }
    revalidatePath('/article/[id]', 'page'); // 兜底：全量文章页标签失效
    revalidatePath('/category');
    revalidatePath('/search');
  }
}

interface RouteContext {
  params: Promise<{ table: string }>;
}

async function readJsonBody(request: Request): Promise<unknown> {
  const text = await request.text();
  if (!text.trim()) {
    throw new DbError('PGRST100', '请求体不能为空', undefined, undefined, 400);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new DbError('PGRST100', '请求体不是合法 JSON', undefined, undefined, 400);
  }
}

export async function GET(request: Request, context: RouteContext): Promise<NextResponse> {
  try {
    const { table } = await context.params;
    const user = await getSessionUser();
    const result = await withDbContext(user, (client) => dbSelect(table, request, user, client));
    return NextResponse.json(result);
  } catch (err) {
    return errorResponse(err);
  }
}

export async function POST(request: Request, context: RouteContext): Promise<NextResponse> {
  try {
    const { table } = await context.params;
    const user = await getSessionUser();
    const body = await readJsonBody(request);
    const result = await withDbContext(user, (client) => dbInsert(table, body, request, user, client));
    revalidateFor(table, result);
    return NextResponse.json(result);
  } catch (err) {
    return errorResponse(err);
  }
}

export async function PATCH(request: Request, context: RouteContext): Promise<NextResponse> {
  try {
    const { table } = await context.params;
    const user = await getSessionUser();
    const body = await readJsonBody(request);
    const result = await withDbContext(user, (client) => dbUpdate(table, body, request, user, client));
    revalidateFor(table, result);
    return NextResponse.json(result);
  } catch (err) {
    return errorResponse(err);
  }
}

export async function DELETE(request: Request, context: RouteContext): Promise<NextResponse> {
  try {
    const { table } = await context.params;
    const user = await getSessionUser();
    const result = await withDbContext(user, (client) => dbDelete(table, request, user, client));
    return NextResponse.json(result);
  } catch (err) {
    return errorResponse(err);
  }
}
