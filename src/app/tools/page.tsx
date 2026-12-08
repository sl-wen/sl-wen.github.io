'use client';
/**
 * 工具集合页（/tools）
 *
 * 职责：渲染所有内置工具的卡片入口，并提供推荐/新品/即将上线等标记，
 *      以网格形式展示，点击卡片或按钮跳转至具体工具页面。
 *
 * 技术要点：
 * - 纯客户端组件，使用 React 19 + TailwindCSS 3
 * - 数据来源为静态数组 `tools`，便于后续扩展或改造为服务端配置
 * - 无复杂业务逻辑，尽量将视图与数据分离，便于维护
 */

import React from 'react';

/**
 * 单个工具卡片的数据结构
 * - id: 唯一标识，用作 React key
 * - title/description/icon/link: 展示与跳转信息
 * - isComingSoon: 是否即将上线（禁用交互，置灰样式）
 * - isFeatured: 是否推荐（高亮描边）
 * - isNew: 是否新品（绿色角标）
 */
interface Tool {
  id: string;
  title: string;
  description: string;
  icon: string;
  link: string;
  isComingSoon?: boolean;
  isFeatured?: boolean;
  isNew?: boolean;
}

export default function ToolsPage() {
  // 工具清单：新增工具时，按需补充以下字段。link 支持站内路由与外链（外链直接跳转）。
  const tools: Tool[] = [
    {
      id: 'img',
      title: '图片处理 (img)',
      description:
        '裁剪、分辨率/尺寸调整、压缩、格式转换、人物背景去/加、水印去除',
      icon: '🖼️',
      link: '/tools/img',
      isFeatured: true,
      isNew: true
    },
    {
      id: 'novel',
      title: '小说搜索器',
      description: '小说聚合搜索与下载',
      icon: '📝',
      link: '/tools/novel',
      isFeatured: true
    },
    {
      id: 'code-formatter',
      title: '代码格式化',
      description: '支持多种编程语言的代码格式化和美化工具',
      icon: '🎨',
      link: '/tools/formatter',
      isNew: true
    },
    {
      id: 'json-parser',
      title: 'JSON 解析器',
      description: '解析、验证和格式化 JSON 数据的在线工具',
      icon: '🔧',
      link: '/tools/json'
    },
    {
      id: 'img2json',
      title: '图集转JSON (img2json)',
      description: '拖拽图集、框选子素材并导出 JSON（含聚合）',
      icon: '🧩',
      link: '/tools/img2json',
      isFeatured: true
    },
    {
      id: 'img2text',
      title: '图片转文字 (OCR)',
      description: '提取图片中的中文、英文或数字文本',
      icon: '🈶',
      link: '/tools/img2text',
      isNew: true
    },
    {
      id: 'color-picker',
      title: '颜色选择器',
      description: '专业的颜色选择工具，支持多种颜色格式转换',
      icon: '🎨',
      link: '/tools/color'
    },
    {
      id: 'base64-converter',
      title: 'Base64 转换',
      description: '文本和文件的 Base64 编码解码工具',
      icon: '🔄',
      link: '/tools/base64'
    },
    {
      id: 'qr-generator',
      title: '二维码生成器',
      description: '生成各种样式的二维码，支持 Logo 嵌入',
      icon: '📱',
      link: '/tools/qr',
      isNew: true
    },
    {
      id: 'password-generator',
      title: '密码生成器',
      description: '生成安全可靠的密码，支持自定义规则',
      icon: '🔐',
      link: '/tools/password'
    },
    {
      id: 'hash-calculator',
      title: 'Hash 计算器',
      description: '计算文本和文件的 MD5、SHA1、SHA256 等哈希值',
      icon: '🔒',
      link: '/tools/hash'
    },
    {
      id: 'timestamp-converter',
      title: '时间戳转换',
      description: '时间戳与日期时间格式的双向转换工具',
      icon: '⏰',
      link: '/tools/timestamp'
    },
    {
      id: 'exchange-rates',
      title: '实时汇率',
      description: '多币种实时汇率换算，支持筛选和金额换算',
      icon: '💱',
      link: '/tools/rates',
      isNew: true
    },
    {
      id: 'crypto-prices',
      title: '实时加密价格',
      description: '主流加密货币实时行情，法币切换与筛选',
      icon: '🪙',
      link: '/tools/crypto',
      isNew: true
    },
    {
      id: 'unit-converter',
      title: '单位换算',
      description: '长度、质量、温度、面积、体积等常用单位转换',
      icon: '🧮',
      link: '/tools/convert',
      isNew: true
    },
    {
      id: 'mortgage-calc',
      title: '房贷计算',
      description: '等额本息每月还款、总利息与总还款额计算',
      icon: '🏠',
      link: '/tools/mortgage',
      isNew: true
    },
    {
      id: 'savings-calc',
      title: '存款利率计算',
      description: '支持单利/复利与频率设置，计算本息合计',
      icon: '💰',
      link: '/tools/savings',
      isNew: true
    },
    {
      id: 'diff-checker',
      title: '文本对比',
      description: '比较两个文本的差异，高亮显示变更内容',
      icon: '📊',
      link: '/tools/diff',
      isNew: true
    },
    {
      id: 'api-tester',
      title: 'API 测试',
      description: '构造请求、查看响应头与响应体，支持多种 HTTP 方法',
      icon: '🧪',
      link: '/tools/api',
      isNew: true
    },
    {
      id: 'shici',
      title: '诗词知识图谱',
      description: '47万首中国古典诗词检索，覆盖先秦至近现代及外国翻译诗，支持多维检索+知识图谱',
      icon: '📚',
      link: '/shici',
      isFeatured: true,
      isNew: true
    },
    {
      id: 'lottery',
      title: '彩票开奖查询',
      description: '全国7种彩种开奖数据API，双色球/大乐透/七星彩等，支持历史查询+期号搜索',
      icon: '🎯',
      link: '/caipiao',
      isNew: true
    },
    {
      id: 'poll',
      title: '投票器',
      description: '发起并分享自定义投票，游客与登录用户均可参与',
      icon: '📊',
      link: '/tools/poll',
      isNew: true
    },
    {
      id: 'starwire',
      title: 'StarWire 星讯',
      description: '明星通告聚合 + 艺人档案，档案页任意歌名点击即可看歌词（网易云 / QQ音乐双平台回源）',
      icon: '📡',
      link: 'https://slwen.cn/starwire/',
      isFeatured: true,
      isNew: true
    },
    {
      id: 'wool',
      title: '羊毛星球',
      description: '每日羊毛线报聚合：优惠券、红包、好价爆料，分类浏览与群众投票验真',
      icon: '🐑',
      link: 'https://slwen.cn/wool/',
      isNew: true
    }
  ];

  /**
   * 处理卡片点击
   * 当前仅用于演示（控制台输出），实际跳转通过下方 <a href> 实现。
   * 若未来希望整卡点击即可跳转，可在此接入 router.push(tool.link)。
   */
  const handleToolClick = (tool: Tool) => {
    if (tool.isComingSoon) {
      return;
    }
    // 这里可以添加路由跳转或打开工具的逻辑
    console.log(`Opening tool: ${tool.title}`);
  };

  /**
   * 根据工具属性拼接卡片样式
   * - 即将上线：降低不透明度并禁用 hover
   * - 推荐：蓝色描边提升权重
   */
  const getCardClasses = (tool: Tool) => {
    let baseClasses =
      'group relative bg-white dark:bg-gray-800 rounded-xl transition-colors duration-200 p-3.5 sm:p-5 cursor-pointer border border-gray-200 dark:border-gray-700';

    if (tool.isComingSoon) {
      baseClasses += ' opacity-60 cursor-not-allowed';
    } else {
      baseClasses += ' hover:border-blue-300 dark:hover:border-blue-600';
    }

    if (tool.isFeatured) {
      baseClasses += ' border-blue-300 dark:border-blue-700';
    }

    return baseClasses;
  };

  return (
    <div className="min-h-screen bg-gray-50 dark:bg-gray-900 py-8">
      <div className="container mx-auto px-4 max-w-7xl">
        {/* 页面标题 */}
        <div className="text-center mb-10">
          <h1 className="text-2xl md:text-3xl font-semibold text-gray-900 dark:text-white mb-2">
            实用工具集
          </h1>
          <p className="text-gray-500 dark:text-gray-400">精选开发者工具，提升工作效率</p>
        </div>

        {/* 工具网格：移动端双列，桌面自适应 */}
        <div className="grid grid-cols-2 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3 sm:gap-6">
          {tools.map((tool) => (
            <div
              key={tool.id}
              className={getCardClasses(tool)}
              onClick={() => handleToolClick(tool)}
            >
              {/* 工具图标 */}
              <div className="text-2xl sm:text-3xl mb-2.5 sm:mb-4">{tool.icon}</div>

              {/* 标签：推荐 / 新品 / 即将上线 角标 */}
              <div className="absolute top-3 right-3 sm:top-4 sm:right-4 flex flex-col gap-1.5 sm:gap-2">
                {tool.isFeatured && (
                  <span className="bg-blue-600 text-white text-[10px] sm:text-xs px-1.5 sm:px-2 py-0.5 rounded-full">
                    推荐
                  </span>
                )}
                {tool.isNew && (
                  <span className="bg-green-600 text-white text-[10px] sm:text-xs px-1.5 sm:px-2 py-0.5 rounded-full">
                    新品
                  </span>
                )}
                {tool.isComingSoon && (
                  <span className="bg-gray-400 text-white text-[10px] sm:text-xs px-1.5 sm:px-2 py-0.5 rounded-full">
                    即将上线
                  </span>
                )}
              </div>

              {/* 工具标题：hover 时高亮 */}
              <h3 className="text-sm sm:text-base font-semibold text-gray-900 dark:text-white mb-1 sm:mb-2 group-hover:text-blue-600 dark:group-hover:text-blue-400 transition-colors leading-snug">
                {tool.title}
              </h3>

              {/* 工具描述：固定两行截断，保证卡片等高对齐 */}
              <p className="text-gray-500 dark:text-gray-400 text-xs sm:text-sm leading-relaxed mb-3 sm:mb-4 flex-grow line-clamp-2">
                {tool.description}
              </p>

              {/* 工具链接：若为即将推出则禁用点击 */}
              <div className="mt-auto">
                <a
                  href={tool.link}
                  className={`inline-flex items-center gap-1.5 sm:gap-2 px-3 sm:px-4 py-1.5 sm:py-2 rounded-lg font-medium text-xs sm:text-sm transition-colors ${tool.isComingSoon
                    ? 'bg-gray-100 dark:bg-gray-700 text-gray-500 dark:text-gray-400 cursor-not-allowed'
                    : 'bg-blue-600 hover:bg-blue-700 text-white group-hover:bg-blue-700'
                    }`}
                  onClick={(e) => {
                    if (tool.isComingSoon) {
                      e.preventDefault();
                    }
                  }}
                  aria-disabled={tool.isComingSoon}
                >
                  {tool.isComingSoon ? '即将推出' : '使用工具'}
                  <span
                    className={`transition-transform ${tool.isComingSoon ? '' : 'group-hover:translate-x-1'
                      }`}
                  >
                    →
                  </span>
                </a>
              </div>
            </div>
          ))}
        </div>

        {/* 底部说明：引导反馈与开源地址 */}
        <div className="text-center mt-12 p-8 bg-white dark:bg-gray-800 rounded-xl border border-gray-200 dark:border-gray-700">
          <h2 className="text-lg font-semibold text-gray-900 dark:text-white mb-3">
            更多工具正在开发中
          </h2>
          <p className="text-gray-500 dark:text-gray-400 text-sm mb-6">
            我们持续开发新的工具来帮助开发者提高效率。如果您有任何建议或需求，欢迎联系我们！
          </p>
          <div className="flex justify-center gap-4">
            <a
              href="mailto:sl-wen@outlook.com"
              className="inline-flex items-center gap-2 px-5 py-2.5 bg-blue-600 hover:bg-blue-700 dark:bg-blue-500 dark:hover:bg-blue-600 text-white rounded-lg text-sm font-medium transition-colors"
            >
              联系我们
            </a>
            <a
              href="https://github.com/sl-wen/sl-wen.github.io"
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-2 px-5 py-2.5 bg-white dark:bg-gray-800 border border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-700 text-gray-700 dark:text-gray-200 rounded-lg text-sm font-medium transition-colors"
            >
              GitHub
            </a>
          </div>
        </div>
      </div>
    </div>
  );
}
