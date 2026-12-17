// vitest 配置
//
// 默认仍是 node 环境：既有 200+ 个纯逻辑用例不必为 jsdom 付启动成本，
// 也不会因为全局 environment 改变而受影响。渲染层用例在**文件顶部**加
// `// @vitest-environment jsdom` 单独切换环境（per-file，互不传染）。
import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'node',
    include: ['tests/**/*.{test,spec}.{ts,tsx}'],
    // forks/threads 池在收集阶段偶发丢 runner context（顶层 describe 报 config 未定义）；
    // vmThreads 已抽样覆盖 node / jsdom / real-db 三类用例，固定为全量默认池。
    pool: 'vmThreads',
    // 每轮启动先清扫被杀进程留下的陈旧 pocketai-* 临时目录（afterAll 挂在被杀 worker 上不跑）
    globalSetup: ['tests/global-setup.ts'],
    // §299：jsdom 文件里把 testing-library 的 asyncUtilTimeout 抬到 8s（node 文件自己跳过，见该文件）。
    setupFiles: ['tests/setup-env.ts'],
    /**
     * 全局线保持 Vitest 默认值（5s/10s）。冷加载 react-dom/server、真 KDF 2^17、
     * 真推理、进程树杀这类慢用例在各自文件内用 timeout/hookTimeout 单独标记；
     * 不为少数慢点放宽全局，避免掩盖普通用例的性能回归。
     */
    testTimeout: 5_000,
    hookTimeout: 10_000
  }
})
