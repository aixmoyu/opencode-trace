import eslint from "@eslint/js";
import tseslint from "typescript-eslint";
import pluginVue from "eslint-plugin-vue";
import { defineConfigWithVueTs, vueTsConfigs } from "@vue/eslint-config-typescript";

export default defineConfigWithVueTs(
  {
    name: "opencode-trace/ignores",
    ignores: [
      "**/dist/**",
      "**/node_modules/**",
      "**/coverage/**",
      "**/.opencode/**",
      "docs/**",
      "packages/viewer/src/frontend/public/**",
    ],
  },
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  pluginVue.configs["flat/recommended"],
  ...vueTsConfigs.recommended,
  {
    name: "opencode-trace/rules",
    rules: {
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          args: "all",
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrors: "all",
          caughtErrorsIgnorePattern: "^_",
        },
      ],
      // `any` is widespread in the plugin (fetch bodies are opaque); flag it, do not block on it.
      "@typescript-eslint/no-explicit-any": "warn",
      "vue/no-v-html": "warn",
      // Template formatting is owned by Prettier (see .prettierrc), not ESLint.
      "vue/max-attributes-per-line": "off",
      "vue/html-closing-bracket-newline": "off",
      "vue/html-indent": "off",
      "vue/html-self-closing": "off",
      "vue/singleline-html-element-content-newline": "off",
      "vue/multiline-html-element-content-newline": "off",
      "vue/attributes-order": "off",
      // Single-word names (Breadcrumb, Splitter) are intentional for these generic widgets.
      "vue/multi-word-component-names": ["error", { ignores: ["Breadcrumb", "Splitter"] }],
      // Deliberate dependency tracking: reading `revision.value` inside a computed.
    },
  },
  {
    name: "opencode-trace/vue-dependency-tracking",
    // Splitter reads `revision.value` inside computed() purely to register a dependency.
    files: ["**/frontend/src/components/Splitter.vue"],
    rules: {
      "@typescript-eslint/no-unused-expressions": "off",
    },
  },
  {
    name: "opencode-trace/node-system-tests",
    // The installed-package tests run under `node --test`; they use Node globals.
    files: ["tests/system/**/*.mjs"],
    languageOptions: {
      globals: {
        process: "readonly",
        Buffer: "readonly",
        URL: "readonly",
        fetch: "readonly",
        Headers: "readonly",
        Request: "readonly",
        AbortSignal: "readonly",
      },
    },
  },
  {
    name: "opencode-trace/vue-tests",
    files: ["**/*.test.ts"],
    rules: {
      // Component tests mount inline defineComponent() harnesses.
      "vue/one-component-per-file": "off",
    },
  },
  {
    name: "opencode-trace/script-globals",
    files: [
      "scripts/**/*.mjs",
      "eslint.config.mjs",
      "vitest.config.ts",
      "packages/*/vitest.config.ts",
    ],
    languageOptions: {
      globals: {
        process: "readonly",
        console: "readonly",
        URL: "readonly",
        Buffer: "readonly",
      },
    },
  },
);
