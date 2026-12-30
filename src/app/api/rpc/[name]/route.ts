import { NextResponse } from 'next/server';
import { DbError, errorResponse, withDbContext } from '@/server/db';
import { getSessionUser } from '@/server/auth';
import { callRpc } from '@/server/rpc';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface RouteContext {
  params: Promise<{ name: string }>;
}

export async function POST(request: Request, context: RouteContext): Promise<NextResponse> {
  try {
    const { name } = await context.params;
    const user = await getSessionUser();
    const text = await request.text();
    let body: unknown = {};
    if (text.trim()) {
      try {
        body = JSON.parse(text) as unknown;
      } catch {
        throw new DbError('PGRST100', 'RPC 请求体不是合法 JSON', undefined, undefined, 400);
      }
    }
    const data = await withDbContext(user, (client) => callRpc(name, body, user, client));
    return NextResponse.json({ data });
  } catch (err) {
    return errorResponse(err);
  }
}
