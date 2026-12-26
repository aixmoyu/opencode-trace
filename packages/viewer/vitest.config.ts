import { defineConfig } from 'vitest/config';
import vue from '@vitejs/plugin-vue';

export default defineConfig({
  plugins: [vue()],
  resolve: {
    // Some legacy generated .js files sit next to their TypeScript source.
    extensions: [".ts", ".mts", ".mjs", ".js", ".jsx", ".tsx", ".json"],
  },
  test: {
    include: ['src/**/*.test.ts'],
    globals: true,
    environment: 'jsdom'
  }
});