/* 鱼鱼博客 Service Worker — 全站 shell 缓存
 * 策略：
 * - 导航请求（页面）：network-first，失败回退缓存的 shell（离线也能打开）
 * - 静态资源（_next/static、图标）：cache-first（immutable，永久缓存）
 * - API / proxy.slwen.cn：永不缓存，直接透传（行情/交易数据不能陈旧）
 *
 * 版本号 DEPLOY_ID 在每次部署时由 deploy 脚本写入构建哈希，
 * 版本变化 → activate 清空旧缓存 → skipWaiting 立即接管。
 */
const VERSION = 'v-VQqtirbMdKiVCwlEYnFVz';
const SHELL_CACHE = `shell-${VERSION}`;
const STATIC_CACHE = `static-${VERSION}`;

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
  if (url.pathname.startsWith('/_next/static/') || /\.(png|jpg|jpeg|svg|ico|webp|woff2?)$/.test(url.pathname)) {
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
