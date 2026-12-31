import type { PoolClient } from 'pg';
import { getPool } from './db';

/**
 * 公开只读查询（Server Component / ISR 专用）。
 *
 * 设计要点：
 * - 直接复用 src/server/db.ts 的连接池查库，绕过 HTTP 层（首页 5 个 API 往返 → 0）。
 * - 只查公开内容（posts 公开列、stats.total_views、已计入 posts.comments_count 的评论数），
 *   不触碰 profiles / user_tasks 等个性化数据，无越权风险。
 * - 优雅降级：BLOG_DATABASE_URL 未配置或连接失败时返回空值并 console.warn，
 *   保证本地 / CI 无 DB 也能完成 `next build`（页面退化为空列表，运行时 ISR 按需重试）。
 */

// 与 src/utils/articleService.ts 的 Article 结构保持一致（列表项 content 为空串）
export interface PublicArticle {
  post_id: string;
  title: string;
  content: string;
  /** 列表查询不返回正文本体时，用 DB 字数填充（阅读时长/摘要计算用）；详情查询与 content 一致 */
  content_length: number;
  author: string;
  user_id: string;
  tags: string[];
  views: number;
  likes_count: number;
  dislikes_count: number;
  comments_count: number;
  created_at: string;
  updated_at: string;
}

export interface SiteStats {
  articlesCount: number;
  totalViews: number;
}

function toIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  return typeof value === 'string' ? value : '';
}

function mapRow(row: Record<string, unknown>, withContent: boolean): PublicArticle {
  const content = withContent ? String(row.content ?? '') : '';
  return {
    post_id: String(row.post_id),
    title: String(row.title ?? ''),
    content,
    content_length: withContent ? content.length : Number(row.content_length ?? 0),
    author: String(row.author ?? ''),
    user_id: String(row.user_id ?? ''),
    tags: Array.isArray(row.tags) ? (row.tags as string[]) : [],
    views: Number(row.views ?? 0),
    likes_count: Number(row.likes_count ?? 0),
    dislikes_count: Number(row.dislikes_count ?? 0),
    comments_count: Number(row.comments_count ?? 0),
    created_at: toIso(row.created_at),
    updated_at: toIso(row.updated_at)
  };
}

/** 统一降级：查库失败（含构建期无 DB）时返回 fallback 并告警。 */
async function safeQuery<T>(label: string, fallback: T, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  try {
    const client = await getPool().connect();
    try {
      return await fn(client);
    } finally {
      client.release();
    }
  } catch (err) {
    console.warn(`[queries] ${label} 失败（无 DB 环境下属预期，构建期优雅降级）:`, (err as Error)?.message ?? err);
    return fallback;
  }
}

/** 首页文章列表（按创建时间倒序分页）。含 content 字数供阅读时长计算，不含正文本体（省带宽）。 */
export async function getHomeArticles(page = 1, limit = 10): Promise<PublicArticle[]> {
  return safeQuery(
    'getHomeArticles',
    [],
    async (client) => {
      const result = await client.query(
        `SELECT post_id, title, author, user_id, tags, views, likes_count,
                dislikes_count, comments_count, created_at, updated_at,
                length(content) AS content_length
         FROM posts
         ORDER BY created_at DESC
         LIMIT $1 OFFSET $2`,
        [limit, (page - 1) * limit]
      );
      return result.rows.map((row) => mapRow(row as Record<string, unknown>, false));
    }
  );
}

/** 单篇文章（含正文）。 */
export async function getArticleById(post_id: string): Promise<PublicArticle | null> {
  return safeQuery(
    'getArticleById',
    null,
    async (client) => {
      const result = await client.query(
        `SELECT post_id, title, content, author, user_id, tags, views, likes_count,
                dislikes_count, comments_count, created_at, updated_at
         FROM posts WHERE post_id = $1 LIMIT 1`,
        [post_id]
      );
      if (result.rows.length === 0) return null;
      return mapRow(result.rows[0] as Record<string, unknown>, true);
    }
  );
}

/** 相邻文章导航（按 created_at 时间序）。 */
export async function getAdjacentArticles(
  post_id: string,
  createdAt: string
): Promise<{ prev: PublicArticle | null; next: PublicArticle | null }> {
  const empty = { prev: null, next: null } as { prev: PublicArticle | null; next: PublicArticle | null };
  return safeQuery('getAdjacentArticles', empty, async (client) => {
    const listColumns = `post_id, title, author, user_id, tags, views, likes_count,
                dislikes_count, comments_count, created_at, updated_at`;
    const prevResult = await client.query(
      `SELECT ${listColumns} FROM posts WHERE created_at < $1 ORDER BY created_at DESC LIMIT 1`,
      [createdAt]
    );
    const nextResult = await client.query(
      `SELECT ${listColumns} FROM posts WHERE created_at > $1 ORDER BY created_at ASC LIMIT 1`,
      [createdAt]
    );
    return {
      prev: prevResult.rows.length ? mapRow(prevResult.rows[0] as Record<string, unknown>, false) : null,
      next: nextResult.rows.length ? mapRow(nextResult.rows[0] as Record<string, unknown>, false) : null
    };
  });
}

/** 站点统计：文章总数 + 累计阅读量。 */
export async function getSiteStats(): Promise<SiteStats> {
  return safeQuery(
    'getSiteStats',
    { articlesCount: 0, totalViews: 0 },
    async (client) => {
      const postsResult = await client.query(
        `SELECT (SELECT COUNT(*)::int FROM posts) AS articles_count,
                (SELECT COALESCE(total_views, 0)::int FROM stats ORDER BY stats_id LIMIT 1) AS total_views`
      );
      const row = postsResult.rows[0] as Record<string, unknown> | undefined;
      return {
        articlesCount: Number(row?.articles_count ?? 0),
        totalViews: Number(row?.total_views ?? 0)
      };
    }
  );
}

/** 全部文章 id（供文章页 generateStaticParams 预渲染；无 DB 时返回 []，走按需 ISR）。 */
export async function getAllPostIds(): Promise<{ id: string }[]> {
  return safeQuery(
    'getAllPostIds',
    [],
    async (client) => {
      const result = await client.query(`SELECT post_id FROM posts`);
      return result.rows.map((row) => ({ id: String((row as Record<string, unknown>).post_id) }));
    }
  );
}
