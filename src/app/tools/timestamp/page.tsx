'use client';
/**
 * 时间戳转换页（/tools/timestamp）
 *
 * 功能：
 * - 显示当前时间（毫秒/秒/格式化）并每秒自动更新
 * - 在“秒(s)”与“毫秒(ms)”两种模式下进行时间戳与日期的双向转换
 *
 * 说明：
 * - `msMode` 为 true 表示内部时间戳以毫秒为单位，否则以秒为单位
 * - 输入的日期字符串通过替换 '-' 为 '/' 以兼容 Safari 的 Date 解析
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import Button from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';

// 将时间戳格式化为 YYYY-MM-DD HH:mm:ss 字符串
function formatDate(ts: number) {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export default function TimestampConverterPage() {
  // 当前时间（毫秒）与显示
  const [now, setNow] = useState<number>(Date.now());
  // 输入：时间戳与日期字符串
  const [inputTs, setInputTs] = useState<string>(String(Math.floor(Date.now() / 1000)));
  const [inputDate, setInputDate] = useState<string>(formatDate(Date.now()));
  // 模式：是否使用毫秒
  const [msMode, setMsMode] = useState<boolean>(false);

  // 每秒 tick 更新当前时间
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  // 衍生：当前秒级时间戳
  const nowSeconds = useMemo(() => Math.floor(now / 1000), [now]);

  // 时间戳 → 日期
  const tsToDate = useCallback(() => {
    const n = Number(inputTs);
    if (!Number.isFinite(n)) return;
    const ts = msMode ? n : n * 1000;
    setInputDate(formatDate(ts));
  }, [inputTs, msMode]);

  // 日期 → 时间戳
  const dateToTs = useCallback(() => {
    const d = new Date(inputDate.replace(/-/g, '/'));
    const ts = d.getTime();
    setInputTs(String(msMode ? ts : Math.floor(ts / 1000)));
  }, [inputDate, msMode]);

  return (
    <div className="min-h-screen bg-gray-50 dark:bg-gray-900 py-8">
      <div className="container mx-auto px-4 max-w-3xl">
        <div className="mb-6">
          <h1 className="text-3xl font-bold text-gray-900 dark:text-white">时间戳转换</h1>
          {/* suppressHydrationWarning：时间戳在构建时固定，必然与浏览器端不同 */}
          <div className="mt-2 text-sm text-gray-600 dark:text-gray-300" suppressHydrationWarning>当前：{now} ms ｜ {nowSeconds} s ｜ {formatDate(now)}</div>
        </div>

        <div className="bg-white dark:bg-gray-800 rounded-xl shadow p-4 flex flex-col gap-4">
          <div className="flex items-center justify-between">
            <div className="text-sm text-gray-700 dark:text-gray-300">模式：{msMode ? '毫秒(ms)' : '秒(s)'}</div>
            <label className="inline-flex items-center gap-2">
              <input type="checkbox" checked={msMode} onChange={(e: React.ChangeEvent<HTMLInputElement>) => setMsMode(e.target.checked)} />
              <span>使用毫秒</span>
            </label>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <Input label="时间戳" value={inputTs} onChange={(e: React.ChangeEvent<HTMLInputElement>) => setInputTs(e.target.value)} />
              <Button className="mt-2" onClick={tsToDate}>转为日期</Button>
            </div>
            <div>
              <Input label="日期时间 (YYYY-MM-DD HH:mm:ss)" value={inputDate} onChange={(e: React.ChangeEvent<HTMLInputElement>) => setInputDate(e.target.value)} />
              <Button className="mt-2" variant="secondary" onClick={dateToTs}>转为时间戳</Button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

