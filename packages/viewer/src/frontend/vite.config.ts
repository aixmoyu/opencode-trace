import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
import { resolve } from "node:path";

export default defineConfig({
  plugins: [vue()],
  root: resolve(__dirname),
  build: {
    outDir: resolve(__dirname, "..", "..", "dist", "public"),
    emptyOutDir: true,
  },
  resolve: {
    // Some legacy generated .js files sit next to their TypeScript source.
    extensions: [".ts", ".mts", ".mjs", ".js", ".jsx", ".tsx", ".json"],
    alias: {
      "@": resolve(__dirname, "src"),
    },
  },
});
