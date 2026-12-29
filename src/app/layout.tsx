import ConditionalFooter from '@/components/ConditionalFooter';
import ResourcePreloader from '@/components/ResourcePreloader';
import RouteVisibility from '@/components/RouteVisibility';
import ServiceWorkerRegistration from '@/components/ServiceWorkerRegistration';
import { AuthProvider } from '@/utils/auth-context';
import { ThemeProvider } from '@/components/ThemeProvider';
import SpotlightEffect from '@/components/SpotlightEffect';
import type { Metadata, Viewport } from 'next';
import dynamic from 'next/dynamic';
import { Inter } from 'next/font/google';
import './globals.css';

// 优化字体加载 - 配置Inter字体，提升加载性能
const inter = Inter({
  subsets: ['latin'], // 字体子集，只加载拉丁字符
  display: 'swap', // 字体显示策略，在字体加载时使用系统字体
  preload: true, // 预加载字体文件
  fallback: ['system-ui', 'arial'], // 字体加载失败时的回退字体
  variable: '--font-inter', // CSS变量名
  adjustFontFallback: false, // 禁用字体回退调整
});

// 动态导入组件以优化加载 - 使用代码分割减少初始包大小
const Header = dynamic(() => import('@/components/Header'), {
  ssr: true, // 启用服务端渲染
  loading: () => <div className="h-16 bg-white dark:bg-gray-800 animate-pulse" /> // 加载时显示的占位符
});

// Footer现在通过ConditionalFooter组件按需加载

// 使用客户端组件包装StatusMessages，避免在Server Component中使用ssr: false
const StatusMessages = dynamic(() => import('@/components/ClientStatusMessages'), {
  ssr: true, // 在Server Component中启用SSR
  loading: () => null // 加载时不显示任何内容
});

// SEO元数据配置 - 定义网站的基本信息用于搜索引擎优化
export const metadata: Metadata = {
  title: {
    default: '鱼鱼的博客',
    template: '%s | 鱼鱼的博客',
  },
  description: '分享技术见解、记录生活感悟、探索创意思考的个人博客。提供诗词知识图谱、开奖查询、小说聚合搜索等实用工具。',
  keywords: ['博客', '技术', '编程', '生活', '诗词', '工具'],
  authors: [{ name: '鱼鱼' }],
  creator: '鱼鱼',
  publisher: '鱼鱼的博客',
  metadataBase: new URL('https://slwen.cn'),
  alternates: {
    canonical: '/',
    types: {
      'application/rss+xml': '/rss.xml',
    },
  },
  openGraph: {
    type: 'website',
    locale: 'zh_CN',
    siteName: '鱼鱼的博客',
    url: 'https://slwen.cn',
  },
  formatDetection: {
    email: false,
    address: false,
    telephone: false,
  },
};

// 视口配置 - 控制页面在移动设备上的显示方式
export const viewport: Viewport = {
  width: 'device-width', // 宽度适配设备宽度
  initialScale: 1, // 初始缩放比例
  maximumScale: 5, // 最大缩放比例
  userScalable: true, // 允许用户缩放
  colorScheme: 'light dark', // 支持浅色和深色主题
  viewportFit: 'cover' // 视口适配方式
};

// 根布局组件 - 定义整个应用的基础HTML结构
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN" className="scroll-smooth" suppressHydrationWarning>
      <head>
        {/* PWA清单文件 - 定义渐进式Web应用的配置 */}
        <link rel="manifest" href="/manifest.json" />

        {/* 网站图标配置 - 为不同设备和场景提供合适的图标 */}
        <link rel="icon" type="image/x-icon" href="/favicon.ico" />
        <link rel="apple-touch-icon" href="/apple-touch-icon.png" />
        <link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png" />

        {/* iOS PWA元标签 - 配置iOS设备上的PWA行为 */}
        <meta name="apple-mobile-web-app-capable" content="yes" />
        <meta name="apple-mobile-web-app-status-bar-style" content="default" />
        <meta name="apple-mobile-web-app-title" content="鱼鱼博客" />
        <meta name="mobile-web-app-capable" content="yes" />

        {/* PWA主题颜色配置 - 定义应用的主题色 */}
        <meta name="theme-color" content="#24292e" />
        <meta name="msapplication-navbutton-color" content="#24292e" />
        <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />

        {/* PWA显示模式 - 设置应用的显示方式 */}
        <meta name="display-mode" content="standalone" />

        {/* iOS启动画面配置 - 为不同iOS设备提供启动画面 */}
        <link rel="apple-touch-startup-image" href="/pwa-512x512.png" />

        {/* 移动设备优化元标签 - 禁用自动格式检测和优化移动体验 */}
        <meta name="format-detection" content="telephone=no" />
        <meta name="format-detection" content="email=no" />
        <meta name="format-detection" content="address=no" />

        {/* 移动设备兼容性配置 */}
        <meta name="HandheldFriendly" content="true" />
        <meta name="MobileOptimized" content="320" />
        <meta name="mobile-web-app-capable" content="yes" />
        <meta name="mobile-web-app-status-bar-style" content="black-translucent" />

        {/* Android设备触摸图标 */}
        <link rel="icon" sizes="192x192" href="/pwa-192x192.png" />
        <link rel="icon" sizes="512x512" href="/pwa-512x512.png" />

        {/* 预连接关键域名：文章、评论、浏览量都从 Supabase（新加坡）直读，
            提前建好连接，页面水合后的第一个请求不用再等 DNS + TCP + TLS */}
        <link rel="preconnect" href={process.env.NEXT_PUBLIC_SUPABASE_URL || 'https://tdiknrktmgbetvcyhdav.supabase.co'} />

        {/* DNS预取 */}

        {/* Google AdSense 账户配置 */}
        <meta name="google-adsense-account" content="ca-pub-1720681484068261" />

        {/* 主题防闪烁：在首屏绘制前同步应用已保存主题，未保存时跟随系统 */}
        <script
          dangerouslySetInnerHTML={{
            __html: `(function(){try{var s=localStorage.getItem('blog-theme');var d=s?s==='aurora':(window.matchMedia&&window.matchMedia('(prefers-color-scheme: dark)').matches);var r=document.documentElement;r.dataset.theme=d?'aurora':'editorial';r.classList.toggle('dark',d);}catch(e){}})();`
          }}
        />
      </head>
      <body className={`${inter.className} antialiased`}>
        {/* 认证提供者 - 为整个应用提供用户认证上下文 */}
        <ThemeProvider>
        <AuthProvider>
          <div className="min-h-screen flex flex-col bg-gray-50 dark:bg-gray-950">
            {/* 页面头部导航 - 在 /topdown 隐藏 */}
            <RouteVisibility hideOn={["/topdown"]}>
              <Header />
            </RouteVisibility>

            {/* 主要内容区域 - 页面内容将在这里渲染 */}
            <main className="flex-1 w-full max-w-none mx-auto h-full my-auto mobile-content">
              {children}
            </main>

            {/* 页面底部 - 在 /topdown 隐藏（并且全屏模式下也会隐藏）*/}
            <RouteVisibility hideOn={["/topdown"]}>
              <ConditionalFooter />
            </RouteVisibility>

            {/* 状态消息组件 - 显示全局状态和通知 */}
            <StatusMessages />
          </div>
        </AuthProvider>
        </ThemeProvider>

        {/* 卡片游标微光（事件委托，rAF 节流） */}
        <SpotlightEffect />

        {/* Service Worker注册 - 启用离线功能和缓存 */}
        <ServiceWorkerRegistration />

        {/* 资源预加载器 - 预加载重要资源以提升性能 */}
        <ResourcePreloader />
      </body>
    </html>
  );
}
