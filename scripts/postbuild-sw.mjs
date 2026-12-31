#!/usr/bin/env node
/**
 * postbuild：把 Next.js 构建产物里的 BUILD_ID 写入 public/sw.js 的 __DEPLOY_ID__。
 * 每次构建 BUILD_ID 唯一 → SW 版本变化 → activate 清空旧缓存 → 浏览器自动加载新版本。
 * 本地开发时 __DEPLOY_ID__ 保持占位符（dev 不注册 SW，无影响）。
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';

const SW_PATH = 'public/sw.js';
const BUILD_ID_PATH = '.next/BUILD_ID';

try {
  if (!existsSync(BUILD_ID_PATH)) {
    console.warn('[postbuild-sw] .next/BUILD_ID not found, skip');
    process.exit(0);
  }
  if (!existsSync(SW_PATH)) {
    console.warn('[postbuild-sw] public/sw.js template not found (removed from git), restoring');
  }
  const buildId = readFileSync(BUILD_ID_PATH, 'utf8').trim();
  mkdirSync('public', { recursive: true });
  const sw = `/* 鱼鱼博客 Service Worker — 全站 shell 缓存
 * 版本号由 postbuild 注入构建哈希：版本变化 → activate 清空旧缓存 → skipWaiting 立即接管
 */
const VERSION = 'v-${buildId}';
const SHELL_CACHE = \`shell-\${VERSION}\`;
const STATIC_CACHE = \`static-\${VERSION}\`;

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(SHELL_CACHE).then((c) => c.addAll(['/', '/tools/trading/', '/manifest.json'])).catch(() => {}),
  );
  self.skipWaiting();
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== SHELL_CACHE && k !== STATIC_CACHE).map((k) => caches.delete(k))),
    ),
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);

  // 只处理同源 GET；API/proxy 永不缓存
  if (request.method !== 'GET') return;
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/novel/') || url.pathname.startsWith('/shici/') || url.pathname.startsWith('/caipiao/')) return;

  // sw.js 本身：永不缓存，保证每次都能拿到最新版本号
  if (url.pathname === '/sw.js') return;

  // 静态资源：cache-first
  if (url.pathname.startsWith('/_next/static/') || /\\.(png|jpg|jpeg|svg|ico|webp|woff2?)$/.test(url.pathname)) {
    event.respondWith(
      caches.match(request).then((hit) =>
        hit ||
        fetch(request).then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(STATIC_CACHE).then((c) => c.put(request, copy));
          }
          return res;
        }),
      ),
    );
    return;
  }

  // 页面导航：network-first，离线回退缓存
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(SHELL_CACHE).then((c) => c.put(request, copy));
          }
          return res;
        })
        .catch(() => caches.match(request).then((hit) => hit || caches.match('/'))),
    );
  }
});
`;
  writeFileSync(SW_PATH, sw);
  console.log(`[postbuild-sw] sw.js generated -> v-${buildId}`);
} catch (err) {
  console.error('[postbuild-sw] failed:', err.message);
  process.exit(0); // 不阻塞构建
}
