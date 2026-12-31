#!/usr/bin/env node
/**
 * postbuild：把 Next.js 构建产物里的 BUILD_ID 写入 public/sw.js 的 __DEPLOY_ID__。
 * 每次构建 BUILD_ID 唯一 → SW 版本变化 → activate 清空旧缓存 → 浏览器自动加载新版本。
 * 本地开发时 __DEPLOY_ID__ 保持占位符（dev 不注册 SW，无影响）。
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const SW_PATH = 'public/sw.js';
const BUILD_ID_PATH = '.next/BUILD_ID';

try {
  if (!existsSync(BUILD_ID_PATH)) {
    console.warn('[postbuild-sw] .next/BUILD_ID not found, skip');
    process.exit(0);
  }
  const buildId = readFileSync(BUILD_ID_PATH, 'utf8').trim();
  let sw = readFileSync(SW_PATH, 'utf8');
  if (sw.includes('__DEPLOY_ID__')) {
    sw = sw.replace('__DEPLOY_ID__', `v-${buildId}`);
    writeFileSync(SW_PATH, sw);
    console.log(`[postbuild-sw] sw.js version -> v-${buildId}`);
  } else if (!sw.includes(`v-${buildId}`)) {
    // 构建过但 sw.js 是旧版本号（重复构建或上一次的注入被提交）：重新替换
    sw = sw.replace(/const VERSION = '[^']*';/, `const VERSION = 'v-${buildId}';`);
    writeFileSync(SW_PATH, sw);
    console.log(`[postbuild-sw] sw.js version reset -> v-${buildId}`);
  }
} catch (err) {
  console.error('[postbuild-sw] failed:', err.message);
  process.exit(0); // 不阻塞构建
}
