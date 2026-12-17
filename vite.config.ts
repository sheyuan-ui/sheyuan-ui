import react from '@vitejs/plugin-react'
import { fileURLToPath, URL } from 'node:url'
import { defineConfig } from 'vitest/config'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  server: {
    host: '0.0.0.0',
    port: 5174,
    strictPort: false,
    // 管理服务默认监听 127.0.0.1:8080；同源请求由这里转发，避免开发时跨域
    proxy: {
      '/api': { target: 'http://127.0.0.1:8080', changeOrigin: true },
      // 配对页用 /healthz 探测现场管理服务是否可达，必须同样转发
      '/healthz': { target: 'http://127.0.0.1:8080', changeOrigin: true },
      '/ws': { target: 'ws://127.0.0.1:8080', ws: true },
    },
    watch: {
      // Windows 下被占用的临时/构建产物会让 watcher 抛 EBUSY 并把 dev server 带走
      ignored: [
        '**/*.tmp',
        '**/~$*',
        '**/.tmp_verify/**',
        '**/release/**',
        '**/dist/**',
      ],
    },
  },
  test: {
    // server/ 下是 node:test 用例，不归 vitest 管，避免被误当成本地测试文件
    include: ['src/**/*.test.{ts,tsx}'],
  },
})
