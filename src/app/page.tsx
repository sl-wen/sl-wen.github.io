import React from 'react';
import { getHomeArticles, getSiteStats } from '@/server/queries';
import ArticleList from '@/components/ArticleList';
import type { Article } from '@/utils/articleService';

/**
 * 首页 —— Server Component + ISR。
 *
 * - 文章首页 10 篇 + 站点统计在服务端直查 PostgreSQL（src/server/queries.ts），
 *   浏览器收到完整 HTML，不再发起 5 次 /api/db/* 往返（实测 575ms → 目标 <200ms）。
 * - revalidate = 60：列表与统计每分钟后台刷新；文章发布/更新时由
 *   /api/db/posts 的 POST/PATCH handler 调 revalidatePath('/') 立即失效。
 * - 登录态相关内容（问候语 suppressHydrationWarning、点赞/评论/任务）仍由客户端组件处理，不进缓存。
 */
export const revalidate = 60;

// 首页组件 - 博客网站的主页面，包含欢迎区域和文章列表
export default async function HomePage() {
  // 并行取首页文章与站点统计；无 DB 环境（本地/CI 构建）降级为空值，不影响构建
  const [homeArticles, stats] = await Promise.all([
    getHomeArticles(1, 10),
    getSiteStats()
  ]);
  const initialArticles = homeArticles as unknown as Article[];

  // 根据当前时间生成问候语，不做秒级定时器
  // 注意：ISR 页面 HTML 里的问候语在渲染后就固定了，和浏览器按访问时间算出的
  // 结果经常不同。这种不一致会触发 React 水合错误（#418），登录状态下出错后文章列表会
  // 一直加载不出来，所以下面的 <p> 必须保留 suppressHydrationWarning。
  const getGreeting = () => {
    const hour = new Date().getHours();
    if (hour < 6) return '夜深了，注意休息';
    if (hour < 12) return '早上好，新的一天';
    if (hour < 18) return '下午好，继续加油';
    return '晚上好，辛苦了';
  };

  return (
    <div className="min-h-screen">
      {/* 英雄区块 - 2027-01-01 纸感版：去光晕/网格，阅读页而非落地页 */}
      <section className="relative border-b border-[var(--line)] bg-[var(--paper)] overflow-hidden">
        <div className="mx-auto max-w-[720px] px-5 pt-12 pb-10 md:pt-16 md:pb-12">
          <div className="space-y-4">
            {/* 问候语 - 纯文本小字 */}
            <p className="animate-rise-in text-sm tracking-wide text-[var(--ink-3)]" style={{ animationDelay: '0ms' }} suppressHydrationWarning>
              {getGreeting()}
            </p>

            {/* 主标题 - 32px/600，阅读尺度 */}
            <h1 className="animate-rise-in hero-title text-[28px] md:text-[32px] font-semibold tracking-tight leading-[1.2] text-[var(--ink)]" style={{ animationDelay: '60ms' }}>
              鱼鱼的博客
              <span className="block mt-2 text-base md:text-lg font-normal text-[var(--ink-3)]">
                分享知识，记录成长
              </span>
            </h1>

            {/* 介绍 - 一句就够，强调色只出现这一次 */}
            <p className="animate-rise-in text-[15px] md:text-base text-[var(--ink-2)] leading-relaxed max-w-[65ch]" style={{ animationDelay: '120ms' }}>
              在这里分享技术见解、生活感悟和创意思考，
              <span className="text-[var(--accent)]">探索知识的边界</span>。
            </p>

            {/* 行动按钮 - 一个主 CTA + 一个次级，收紧尺寸 */}
            <div className="animate-rise-in flex flex-col sm:flex-row gap-2.5 pt-1" style={{ animationDelay: '180ms' }}>
              <a
                href="#articles"
                className="btn-primary inline-flex items-center justify-center gap-2 px-5 py-2.5 text-sm font-medium active:translate-y-px"
              >
                开始阅读
                <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M13 7l5 5m0 0l-5 5m5-5H6" />
                </svg>
              </a>
              <a
                href="/about"
                className="btn-secondary inline-flex items-center justify-center px-5 py-2.5 text-sm font-medium active:translate-y-px"
              >
                了解更多
              </a>
            </div>

            {/* 统计 - 服务端取值随 HTML 输出，随 revalidate=60 自然刷新 */}
            <div className="animate-rise-in flex items-center gap-5 pt-3 text-[13px] text-[var(--ink-3)]" style={{ animationDelay: '240ms' }}>
              <span>
                <span className="text-lg md:text-xl font-semibold text-[var(--ink)] tabular-nums align-middle">
                  {stats.articlesCount}
                </span>
                <span className="ml-1.5">篇文章</span>
              </span>
              <span className="w-px h-4 bg-[var(--line)]" aria-hidden="true"></span>
              <span>
                <span className="text-lg md:text-xl font-semibold text-[var(--ink)] tabular-nums align-middle">
                  {stats.totalViews}
                </span>
                <span className="ml-1.5">次阅读</span>
              </span>
            </div>
          </div>
        </div>
      </section>

      {/* 最新文章区域 - 首页 10 篇由服务端渲染，分页「加载更多」仍走客户端 API */}
      <section id="articles" className="py-10 bg-[var(--paper-sunk)]">
        <div className="mx-auto max-w-[720px] px-5">
          {/* 区域标题 - 左对齐 + 细分割线 */}
          <div className="flex items-center gap-4 mb-5">
            <h2 className="text-lg md:text-xl font-semibold tracking-tight text-[var(--ink)] whitespace-nowrap">最新文章</h2>
            <div className="flex-1 h-px bg-[var(--line)]"></div>
          </div>
          <ArticleList initialArticles={initialArticles} />
        </div>
      </section>
    </div>
  );
}
