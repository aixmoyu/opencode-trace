# Changesets

Monorepo 版本管理。每次发版前用 `npx changeset` 声明本次改动，CI 会自动计算版本号并发布。

## 流程

1. 改完代码后，运行 `npx changeset`，按提示：
   - 选受影响的包（空格多选）
   - 选版本类型（major / minor / patch）
   - 写 changelog 描述
2. 这会生成 `.changeset/<random-name>.md`，**连同代码改动一起提交 PR**
3. CI 检查到 `.changeset/*.md` 后会自动开（或更新）一个 `Version Packages` PR
4. 合并 `Version Packages` PR → 自动 publish 到 npm + 创建 GitHub Release

## 不需要写 changeset 的情况

- 内部重构（不暴露给用户的纯内部 API 调整）
- 测试 / 构建 / CI 配置变更
- 文档更新

此时运行 `npx changeset --empty` 生成空 changeset 占位（仅对 PR 检查有用，可选）。

## 命令

```bash
npx changeset              # 交互式添加 changeset
npx changeset status       # 查看当前未发布的 changeset 摘要
npm run version            # 同步版本、变更日志和 package-lock.json
npm run release            # 手动构建和发布，需要 npm 维护者登录
```

## 自动发布配置

- GitHub 仓库的 Settings → Actions → General 需要开启 `Allow GitHub Actions to create and approve pull requests`。默认工作流权限可保持只读。Changesets 创建或更新版本 PR，由维护者检查后合并。
- 每个 npm 包分别配置 [Trusted Publishing](https://docs.npmjs.com/trusted-publishers/)。选择 GitHub Actions，指定仓库 `aixmoyu/opencode-trace`、工作流文件名 `changesets.yml` 和发布权限。增加新包或更名工作流时也要同步更新对应配置。
- 发布任务只在 `main` 上运行，使用 GitHub OIDC 获取短期发布凭据。若构建成功但 npm 拒绝发布，先检查对应包的可信发布配置和工作流的 `id-token: write` 权限。修复后可在 Actions 的 Changesets 页面选择 `main` 重新运行，已发布版本会自动跳过。

## 内部依赖如何处理

`config.json` 中 `updateInternalDependencies: "patch"` — 当 `core` 升版时，依赖 `core` 的 `cli` / `plugin` / `viewer` 的 `@opencode-trace/core` 引用会自动 bump 到新版本号，无需手动改。

## 与本仓库相关的包

- `@opencode-trace/core` — 基础库，cli/plugin/viewer 都依赖它
- `@opencode-trace/cli` — CLI 工具
- `@opencode-trace/plugin` — OpenCode 插件
- `@opencode-trace/viewer` — Web viewer
