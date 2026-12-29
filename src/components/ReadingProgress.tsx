'use client';

import { useEffect, useRef, useState } from 'react';

/**
 * 长文阅读辅助：顶部阅读进度条（直接写 transform，无逐帧 React 重渲染）
 * + 当前章节提示 + 回到顶部按钮。
 */
export default function ReadingProgress() {
  const barRef = useRef<HTMLDivElement>(null);
  const [showTop, setShowTop] = useState(false);
  const [section, setSection] = useState('');

  useEffect(() => {
    let frame = 0;

    const update = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        const max = document.documentElement.scrollHeight - window.innerHeight;
        const ratio = max > 0 ? Math.min(1, Math.max(0, window.scrollY / max)) : 0;
        if (barRef.current) {
          barRef.current.style.transform = `scaleX(${ratio})`;
        }
        setShowTop(window.scrollY > 600);

        const headings = document.querySelectorAll<HTMLElement>(
          '.markdownBody h2, .markdownBody h3'
        );
        let current = '';
        for (const el of headings) {
          if (el.getBoundingClientRect().top <= 120) {
            current = el.textContent?.trim() || '';
          } else {
            break;
          }
        }
        setSection(current);
        frame = 0;
      });
    };

    window.addEventListener('scroll', update, { passive: true });
    window.addEventListener('resize', update, { passive: true });
    update();
    return () => {
      window.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
      if (frame) cancelAnimationFrame(frame);
    };
  }, []);

  return (
    <>
      <div className="reading-progress" ref={barRef} aria-hidden="true" />
      {showTop && (
        <div className="fixed bottom-5 right-5 z-40 flex items-center gap-2">
          {section && (
            <span className="hidden md:inline-block max-w-[260px] truncate rounded-full border border-gray-200/80 dark:border-gray-700/80 bg-white/90 dark:bg-gray-900/90 px-3.5 py-2 text-xs text-gray-500 dark:text-gray-400 backdrop-blur shadow-sm">
              {section}
            </span>
          )}
          <button
            type="button"
            onClick={() => window.scrollTo({ top: 0, behavior: 'smooth' })}
            aria-label="回到顶部"
            title="回到顶部"
            className="inline-flex h-10 w-10 items-center justify-center rounded-full border border-gray-200/80 dark:border-gray-700/80 bg-white/90 dark:bg-gray-900/90 text-gray-600 dark:text-gray-300 hover:border-blue-400 dark:hover:border-blue-500 hover:text-blue-600 dark:hover:text-blue-400 active:scale-95 backdrop-blur shadow-sm transition-all duration-200"
          >
            <svg className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 19.5v-15m0 0l-6 6m6-6l6 6" />
            </svg>
          </button>
        </div>
      )}
    </>
  );
}
