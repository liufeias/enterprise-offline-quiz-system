/**
 * ============================================================================
 * 文件路径：vite.config.ts
 * 模块职责：Vite 企业级双形态构建配置中心
 * ----------------------------------------------------------------------------
 * 本配置通过 Node 环境变量 BUILD_TARGET 精准区分两种生产交付产物：
 * 1. 默认服务器多文件部署模式（BUILD_TARGET !== 'offline'）：
 *    - 输出目录：dist/
 *    - 产物形态：标准多文件结构（index.html + 带 8 位内容哈希的 assets/js 与 assets/css），
 *      适用于 Nginx、Apache、Docker、对象存储 CDN 等企业级 Web 服务器部署，
 *      可充分利用浏览器并行请求与长效强缓存机制。
 * 2. 单文件离线分发模式（BUILD_TARGET === 'offline'）：
 *    - 输出目录：dist-offline/
 *    - 产物形态：通过 vite-plugin-singlefile 将所有 JS、CSS 与资源全量内联为单一 HTML，
 *      零外部网络与路径依赖，双击即可在完全断网的电脑/手机浏览器直接打开，
 *      支持导入/合并多个 JSON 题库以及一键二次打包为无导入按钮的纯净离线刷题版。
 * ============================================================================
 */

import process from 'node:process';
import { defineConfig, type PluginOption } from 'vite';
import { viteSingleFile } from 'vite-plugin-singlefile';

export default defineConfig(() => {
  // 读取构建目标环境变量，判定当前是否为单文件全内联离线构建
  const isOfflineSingleFile = process.env.BUILD_TARGET === 'offline';

  // 服务器多文件部署支持通过 VITE_BASE_URL 注入自定义二级路径；默认使用相对路径 './' 以兼容任意子目录托管
  const basePath = isOfflineSingleFile ? './' : (process.env.VITE_BASE_URL || './');

  // 动态组装 Vite 插件链
  const plugins: PluginOption[] = [];

  if (isOfflineSingleFile) {
    // 单文件模式启用 vite-plugin-singlefile，将全部脚本与样式内联进单个 index.html
    plugins.push(
      viteSingleFile({
        removeViteModuleLoader: true,
        useRecommendedBuildConfig: true
      })
    );
  }

  return {
    base: basePath,
    plugins,
    // 编译期向业务代码注入只读构建元信息，用于安全区分服务端形态与离线单文件形态
    define: {
      __APP_VERSION__: JSON.stringify(process.env.npm_package_version || '3.0.0'),
      __BUILD_TARGET__: JSON.stringify(isOfflineSingleFile ? 'offline-singlefile' : 'server-multifile'),
      __BUILD_TIME__: JSON.stringify(new Date().toISOString())
    },
    build: {
      outDir: isOfflineSingleFile ? 'dist-offline' : 'dist',
      emptyOutDir: true,
      target: 'es2020',
      // 离线单文件模式将资源内联阈值调至 100MB 确保全部内联；服务器模式保留 4KB 合理拆分阈值
      assetsInlineLimit: isOfflineSingleFile ? 100000000 : 4096,
      cssCodeSplit: !isOfflineSingleFile,
      sourcemap: false,
      minify: 'esbuild',
      rollupOptions: isOfflineSingleFile
        ? {
            output: {
              // 单文件模式强制合并动态导入，避免产生额外散落 chunk 文件
              inlineDynamicImports: true
            }
          }
        : {
            output: {
              // 服务器部署多文件规范命名：带 8 位内容哈希，变更即自动失效旧缓存
              entryFileNames: 'assets/js/[name]-[hash:8].js',
              chunkFileNames: 'assets/js/[name]-[hash:8].js',
              assetFileNames: (assetInfo) => {
                const primaryName = assetInfo.names?.[0] || '';
                if (primaryName.endsWith('.css')) {
                  return 'assets/css/[name]-[hash:8][extname]';
                }
                return 'assets/media/[name]-[hash:8][extname]';
              },
              // 按架构分层拆分公共 chunk，提升服务器版本迭代时的增量缓存命中率
              manualChunks(moduleId) {
                if (moduleId.includes('/src/services/') || moduleId.includes('/src/utils/')) {
                  return 'infra-core';
                }
                if (moduleId.includes('/src/ui/')) {
                  return 'ui-layer';
                }
                return undefined;
              }
            }
          }
    },
    server: {
      port: 5173,
      strictPort: false
    }
  };
});

