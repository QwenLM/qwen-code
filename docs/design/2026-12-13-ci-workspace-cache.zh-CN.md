# 独立工作区的 CI 与构建缓存兼容性

[English](2026-12-13-ci-workspace-cache.md) | [简体中文](2026-12-13-ci-workspace-cache.zh-CN.md)

## 现有证据

[一次构建](https://github.com/QwenLM/qwen-code/actions/runs/49009442205/job/150746623521)恢复缓存耗时 262 秒，随后重建了全部 39 个工作区。[另一次](https://github.com/QwenLM/qwen-code/actions/runs/49009507293/job/150746933757)同类恢复耗时 293 秒。共享构建输入变化会让所有工作区失效，下载任意近期产物可能浪费数分钟。

## 选择和执行

使用可信基线代码比较事件指定的基线和头提交。只有改动全部位于同一个已核查工作区（AOne、Microsoft Teams、Chrome 扩展或 VS Code 扩展）的源码目录内才可缩小范围。重命名的两端都必须在该目录内。检查所有工作区清单中的消费关系，包括开发、可选和对等依赖。根目录的工作区列表与 pnpm 保持同步，已有一致性测试。仅凭依赖图上的叶子节点无法判定独立性，CLI 会直接打包 external-context，Web Shell 也会使用桌面中继。

VS Code 扩展依赖 CLI 和 Web Shell，两者都不依赖扩展。仅修改扩展源码时仍会构建扩展及其依赖（包括 CLI），并运行扩展测试。改动扩展清单、设置架构或构建脚本时运行完整流程。

已核查的 `packages/web-shell/client/` 改动（可同时包含经 `classify-profile.mjs` 判定为纯文档且不在 `TEST_READ_MARKDOWN` 内的 Markdown 文件）同样走缩小范围的测试路径，同时保留增量完整构建和 `web-shell E2E Smoke`。修改 `packages/web-shell/client/styles/globals.css`、`pwa-registration.ts`、`sw.js`、构建配置或包清单时保持完整 CI，因为分诊工作流测试或构建脚本会直接读取它们。可信基线清单必须确认只有根目录 `package.json`、`packages/web-templates` 和 `packages/vscode-ide-companion` 消费 `@qwen-code/web-shell`，只有根目录 `package.json` 和 `packages/cli` 消费 `@qwen-code/web-templates`，且无工作区消费 `qwen-code-vscode-ide-companion`；一旦出现新消费方即默认回退完整 CI。两个 Linux 单测分片运行 `packages/web-shell`、`packages/vscode-ide-companion`、七项已核查的 CLI 测试、一项 core 测试及六项已核查的 `scripts/tests/` Web Shell/模板契约测试。清单级审计看不到通过相对路径读取客户端源码的测试，因此车道列表显式点名当前的源码级读取方：CLI 导出/清单契约测试，加上一致性测试 `workspace-settings-i18n.test.ts`（语言表）、`workspace-settings.test.ts`（面板键集合与 `settings.ts` 别名）、`weixin-auth.test.ts`（通道常量）、`autofix-pr-watches.test.ts`（轮询节奏）与 `session-scope-parity.test.ts`（通道编辑器作用域），以及 core 的 `managed-event-envelope.test.ts`——其全仓消费方扫描覆盖客户端目录树。`scripts/tests/managed-web-upgrade.test.mjs` 同样读取 `ManagedUpgrade.tsx`，但运行它的路径触发工作流 `Managed Agent Reference Distribution` 不在本次缩小范围内。`packages/web-shell` 之外新增的读取方必须加入这份枚举列表，该列表由 `scripts/tests/ci-isolated-workspace.test.js` 钉住。`Integration Tests (no-AK)` 在分片 1 运行 `typecheck:integration` 及两项引用 Web Shell 的集成测试（`chat-transcript-contract.test.ts` 与 `cli/qwen-serve-session-scheduled-tasks.test.ts`），跳过分片 2。纯文档改动伴随其他已核查独立叶子工作区时同样保持对应的缩小路径。

PR 分支尚未包含事件指定的基线、缺失分类器、API 异常、空结果、可能截断的结果、跨包修改、共享输入、核心或配置变更都沿用常规流程。主线推送和合并队列不启用缩小范围的路径。选中的工作区和传递依赖一起构建，两个 Linux 分片保留原有错误处理并运行该工作区测试。该范围没有 CLI 打包、设置架构、CLI 集成或 Web Shell 冒烟测试的消费方。静态检查和必需任务名称保持不变。

## 缓存与验收

完整构建先尝试基线键，再仅匹配全局输入相同的构建树。独立工作区的精确缓存键覆盖自身及传递依赖的源码和测试输入。VS Code 扩展在构建时会对测试做类型和静态检查，修改测试必须使该键失效。归档仅收录选中目录下的产物。Core、CLI 和 Web Shell 各自按精确键恢复产物目录。Core 和 CLI 仅在各自的分割键中加入构建时编译的测试文件。虽然 TypeScript 排除了 Web Shell 的测试文件，Tailwind 仍会扫描它们。Web Shell 将这些测试文件纳入共享哈希，因此修改测试也会使 web-templates 导出的会话记录 CSS 缓存失效。修改 Core 会改变依赖它的包的键。即使构建树缓存缺失或恢复中断，仍可复用独立命中的产物。CI 仅在恢复步骤成功且返回命中键时读取共享或独立工作区的归档。本地构建仍可复用手动准备的缓存。只有报告命中且目录已恢复才算有效。PR 构建在检查恢复目录后分别报告三个包是否命中。主线推送只查询缓存，不恢复产物，从头构建。新版本缓存键初次运行会冷启动。

全量构建将 ACP Bridge、Audio Capture、Serve、Settings 和 Harness 下的 CLI、Core、Resource 工作区的 `src` 测试源码纳入缓存键。TypeScript 构建会读取这些文件，因此改动会使本工作区及其依赖方的缓存失效。GitHub 通道会编译 `__tests__` 中的辅助文件，但排除 `*.test.ts`。Harness 以外的 Core 和 CLI 继续使用独立产物键。

较小的回退归档排除这三份产物以及每次都会重新构建的 CLI 包。分片仍按原有产物名获取[测试归档](2026-11-06-ci-pr-critical-path.zh-CN.md)。仅此归档省去 CLI 和 core 测试的编译副本以及 TypeScript 增量编译状态。VS Code 开发包继续构建校验，测试不使用，因此两种归档均不包含该目录。设置架构只在工作流检查差异前生成一次。完整构建和 Chrome 扩展独立构建均由第一个 Linux 分片打包生产版扩展，并扫描扩展文件、esbuild 元数据和 zip 归档。工作目录缺少预期产物时重新构建扩展。完整构建还会扫描可选的 CLI 包。扩展的协议测试直接读取同一份检出目录中的 Browser Use 和 CLI 源码。

验证冷构建、热恢复、输入变更、反向依赖和跨包重命名。上线后对比实际传输时间、重建工作区数和完整路径的必需检查耗时。若发现未登记的消费方，可从可信列表中移除对应工作区。缓存键方案可独立回退。
