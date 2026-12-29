'use client';

import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';

export type Theme = 'editorial' | 'aurora';

interface ThemeContextValue {
  theme: Theme;
  toggleTheme: () => void;
  setTheme: (theme: Theme) => void;
}

const STORAGE_KEY = 'blog-theme';

const ThemeContext = createContext<ThemeContextValue>({
  theme: 'editorial',
  toggleTheme: () => {},
  setTheme: () => {},
});

function applyTheme(next: Theme, persist: boolean): void {
  const root = document.documentElement;
  root.dataset.theme = next;
  root.classList.toggle('dark', next === 'aurora');
  if (persist) {
    try {
      localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // 隐私模式下 localStorage 不可用，忽略即可
    }
  }
}

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const [theme, setThemeState] = useState<Theme>('editorial');

  useEffect(() => {
    const current: Theme = document.documentElement.dataset.theme === 'aurora' ? 'aurora' : 'editorial';
    setThemeState(current);

    // 未手动选择时跟随系统偏好变化
    let saved: string | null = null;
    try {
      saved = localStorage.getItem(STORAGE_KEY);
    } catch {
      saved = null;
    }
    if (saved) return;

    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (e: MediaQueryListEvent) => {
      const next: Theme = e.matches ? 'aurora' : 'editorial';
      applyTheme(next, false);
      setThemeState(next);
    };
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const setTheme = useCallback((next: Theme) => {
    applyTheme(next, true);
    setThemeState(next);
  }, []);

  const toggleTheme = useCallback(() => {
    setTheme(theme === 'aurora' ? 'editorial' : 'aurora');
  }, [theme, setTheme]);

  return (
    <ThemeContext.Provider value={{ theme, toggleTheme, setTheme }}>
      {children}
    </ThemeContext.Provider>
  );
}

export const useTheme = () => useContext(ThemeContext);
