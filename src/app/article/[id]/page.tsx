import React from 'react';
import { marked } from 'marked';
import { notFound } from 'next/navigation';
import { getAdjacentArticles, getArticleById, getAllPostIds } from '@/server/queries';
import ArticleInteractive from './ArticleInteractive';

/**
 * 文章页 —— Server Component + ISR。
 *
 * - generateStaticParams 预渲染全部文章（量小）；revalidate = 300 后台刷新。
 *   无 DB 环境（本地/CI 构建）时 getAllPostIds 返回 []，Next 全部走按需 ISR。
 * - 正文服务端 marked.parse() 渲染进 HTML，浏览器零等待；点赞/评论/浏览量上报/
 *   阅读进度等个性化与交互部分由 ArticleInteractive（客户端）处理。
 * - 新文章/更新通过 /api/db/posts POST/PATCH 里的 revalidatePath('/article/<id>') 立即失效。
 */

export const revalidate = 300;

// 配置 marked：breaks 让单个换行渲染为 <br>（很多文章靠单换行分段），与客户端旧行为一致
marked.setOptions({
  async: false,
  gfm: true,
  breaks: true
});

interface ArticlePageProps {
  params: Promise<{ id: string }>;
}

// 预渲染全部已有文章
export async function generateStaticParams(): Promise<{ id: string }[]> {
  return getAllPostIds();
}

// 404 复用 Next 默认页
export async function generateMetadata({ params }: ArticlePageProps) {
  const { id } = await params;
  const article = await getArticleById(id);
  if (!article) return { title: '文章不存在' };
  return {
    title: article.title,
    description: article.content.slice(0, 120)
  };
}

export default async function ArticlePage({ params }: ArticlePageProps) {
  const { id } = await params;
  const article = await getArticleById(id);
  if (!article) {
    notFound();
  }

  const adjacent = await getAdjacentArticles(id, article.created_at);
  const { prevArticle, nextArticle } = { prevArticle: adjacent.prev, nextArticle: adjacent.next };

  // 服务端渲染 markdown 为 HTML（marked 可在服务端安全运行）。
  // sanitize 策略：内容全部来自站长本人可控后台，服务端不做 sanitize（避免引入
  // isomorphic-dompurify / sanitize-html 新依赖）；客户端 ArticleInteractive 在
  // useEffect 里用 DOMPurify 做防御性二次清洗作为兜底。
  const contentHtml = marked.parse(article.content) as string;

  return (
    <ArticleInteractive
      article={article}
      contentHtml={contentHtml}
      prevArticle={prevArticle}
      nextArticle={nextArticle}
    />
  );
}
