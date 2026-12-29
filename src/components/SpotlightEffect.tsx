'use client';

import { useEffect } from 'react';

/**
 * 卡片游标微光：事件委托挂在 document，rAF 节流，只写 CSS 变量（--mx/--my），
 * 不触发布局重排；移动端与 prefers-reduced-motion 下自动跳过。
 */
export default function SpotlightEffect() {
  useEffect(() => {
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduced) return;

    let frame = 0;
    let pending: { target: HTMLElement; x: number; y: number } | null = null;

    const onMove = (e: PointerEvent) => {
      if (e.pointerType !== 'mouse') return;
      const el = e.target as Element | null;
      const card = el?.closest?.('.card') as HTMLElement | null;
      if (!card) return;

      pending = { target: card, x: e.clientX, y: e.clientY };
      if (frame) return;
      frame = requestAnimationFrame(() => {
        if (pending) {
          const { target, x, y } = pending;
          const rect = target.getBoundingClientRect();
          target.style.setProperty('--mx', `${x - rect.left}px`);
          target.style.setProperty('--my', `${y - rect.top}px`);
        }
        frame = 0;
        pending = null;
      });
    };

    document.addEventListener('pointermove', onMove, { passive: true });
    return () => {
      document.removeEventListener('pointermove', onMove);
      if (frame) cancelAnimationFrame(frame);
    };
  }, []);

  return null;
}
