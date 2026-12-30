import { NextResponse } from 'next/server';
import { DbError, errorResponse, withDbContext } from '@/server/db';
import { getSessionUser } from '@/server/auth';
import { dbDelete, dbInsert, dbSelect, dbUpdate } from '@/server/dbapi';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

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
