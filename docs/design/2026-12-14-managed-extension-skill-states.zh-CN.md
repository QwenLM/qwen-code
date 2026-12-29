# Managed Agent 扩展 `skillStates` 默认值

[English](2026-12-14-managed-extension-skill-states.md) | [简体中文](2026-12-14-managed-extension-skill-states.zh-CN.md)

状态：已按 Issue #19277 实施（已通过 `npm run build`、`npm run typecheck`、ESLint/Oxlint/Prettier 及 Core/CLI 定向单元测试验证）。

## 问题与基线行为

原生 Qwen 扩展清单（`qwen-extension.json`）支持可选的 `skillStates: Record<string, boolean>` 字段，用于声明扩展内置 Skill 的默认开关状态（见 `docs/design/extension-resource-state.md`）。本地 Qwen Code daemon 通过 `parseSkillStates` 解析该字段（键经 `trim().toLowerCase()` 归一化、`validateSkillName` 校验，值严格为布尔值，读写使用安全的自有属性检查），按 `SKILL.md` 中的原始名称匹配默认值；在没有覆盖的情况下，默认关闭的 Skill 对模型调用与用户直接调用均不可用。

当前 Managed Agent 的现状：

1. `compileManagedExtensionPackage`（`packages/core/src/extension/managed-package.ts`）既不校验也不应用 `config['skillStates']`，会将所有编译出的 Skill 全部写入 `contributions.skills`。
2. `extensionSkillCatalog`（`packages/cli/src/serve/hosted-harness-session/configuration-routes.ts`）将 `contributions.skills` 全量载入 `HostedSkillCatalog`，导致默认关闭的 Skill 全部暴露在模型 `<available_skills>` 提示、`skill` 工具 `enum`、用户直接 `/name` 调用以及 `validationError` 校验中。
3. 控制面只读模型（`ManagedSessionResourcesService`、`ManagedSkillCatalogService`、`ManagedSkillGrantAuthorizer`）直接消费 `contributions.skills` / `inspection.skills`，导致默认关闭的 Skill 也会泄露到 WebShell `/` 自动补全、会话资源诊断和 `allowedTools` 权限声明提取中。

## 目标与范围边界

### 本期范围

- **抽离共享 `skillStates` 解析与判定逻辑（`packages/core/src/extension/skill-states.ts`）**：
  - 将 `parseSkillStates` 从 `extensionManager.ts` 抽离为共享辅助函数，并新增 `resolveSkillDefaultEnabled`，确保本地 daemon 与 Managed 包编译器在格式校验、名称归一化（`trim().toLowerCase()`）、`validateSkillName` 校验、严格布尔值校验以及自有属性查找（`Object.hasOwn`，安全支持 `__proto__`、`constructor` 等合法 Skill 名）上保持完全一致。
- **限定原生清单范围并在编译期过滤（`packages/core/src/extension/managed-package.ts`）**：
  - `skillStates` 仅作用于原生 `qwen-extension.json`（在 `gemini-extension.json`、`.claude-plugin/plugin.json`、`.qoder-plugin/plugin.json`、`plugin.json` 等非原生清单转换路径中忽略该字段，与 daemon 行为一致）。
  - 声明了 `skillStates` 时进行严格校验，非法结构、非法名称或非布尔值抛出 `ManagedPackageCompatibilityError`。
  - 允许 `skillStates` 中存在未匹配到当前 `SKILL.md` 的合法键名（与 daemon 行为一致）。
  - 对发现的每个 `SKILL.md` 先执行 `parseManagedSkillContent` 解析，在全部已发现 Skill 上执行重名校验与 256 上限校验，再在 `qualifySkillName` 之前按原始 `skill.name` 匹配 `skillStates`。
  - 解析结果为 `false` 的 Skill 不写入 `contributions.skills`；结果为 `true` 或省略条目的 Skill 保留原有启用行为；未声明 `skillStates` 或声明 `{}` 的旧清单输出保持字节一致。
  - `manifest.components` 是否包含 `'skills'` 依据已发现 Skill 总数（`discoveredSkillNames.size > 0`）而非过滤后的启用数量（`contributions.skills.length`）决定。这样既保证已发布的全默认关闭扩展包在 `managed-context-worker.ts` 与 `ManagedExtensionPackageService.inspection` 的 `publishedManifest` 强等校验下完全兼容，也避免 WebShell 将含 MCP 且全部 Skill 默认关闭的扩展误判为可覆盖编辑的纯 MCP 包。
- **下游全链路自动生效、零协议变更**：
  - 由于 `contributions.skills` 仅包含默认启用的 Skill，`HostedSkillCatalog`（模型提示、`skill` 工具声明、`/name` 调用解析、`validationError` 防线）、会话冷重载（`session-open.ts`）、扩展子代理会话、包预览与检视（`managed-package-import.ts`）、`ManagedSessionResourcesService`、`ManagedSkillCatalogService` 和 `ManagedSkillGrantAuthorizer` 均自动排除默认关闭的 Skill，无需修改 Java、OpenAPI、数据库或 WebShell 协议。
  - `prepareManagedExtensionPackage` 打包的 `package.tar.gz` 完整保留原始 `qwen-extension.json`（含 `skillStates`）及所有 `skills/*/SKILL.md` 文件，不阻碍后续工作区级或会话级覆盖功能在不重新发布包的前提下基于原归档重编译。

### 非本期范围

- 工作区级或会话级 `skillStates` 覆盖及其管理接口/UI（单独跟踪）。
- 追溯改写本次变更前已提交到活跃会话的旧 `managed-extension-contributions` 快照（重新应用扩展配置后即可生效）。
- 在 OpenAPI 或 WebShell 预览/诊断界面中新增默认关闭 Skill 的独立展示字段。
- 新增 `HarnessFeature` 能力协商门禁（默认关闭 `skillStates` 仅收窄可用 Skill 集合，不引入新线协议或权限授予）。

## 设计决策、约束与风险

- **编译期过滤 vs. 在 `contributions.skills` 中携带 `defaultEnabled`**：在 `compileManagedExtensionPackage` 中过滤可以让 `contributions.skills` 在 TypeScript 与 Java 两侧保持单一真相来源，避免跨端滚动发布时的版本漂移，也不会把未启用的 Skill 正文写入每会话持久化资源（单包上限 2 MiB）。同时将 `manifest.components` 锚定到 `discoveredSkillNames.size > 0`，消除已发布全关闭老包的兼容性风险。
- **Worker 滚动升级期间的在途 `prepare` 恢复**：若旧版 Runtime Worker 已将含 `skillStates: { ...: false }` 的 `prepare` 产物落盘，升级到新版后重放同一 `operationId`，`ManagedExtensionRuntime.prepare` 会检测到 `contributions` 变化并以 `Prepared extension package drifted.` fail-closed，行为与此前 `allowedTools`、`maxTurns` 的编译器升级一致。
- **归档内静态文件保留**：与本地 daemon 一致，`skillStates: false` 仅禁用 Skill 发现与调用，不会从 `package.tar.gz` 删除 `skills/<dir>/SKILL.md` 文件。

## 验证计划与验收标准

1. **Core 编译与导入单元测试**（`packages/core/src/extension/managed-package.test.ts`、`packages/core/src/extension/managed-package-import.test.ts`）：
   - 声明 `available: true`、`opt-in: false` 及省略条目的 `implicit` Skill 时，仅 `available` 与 `implicit` 进入 `contributions.skills` 和 `inspection.skills`。
   - 省略 `skillStates` 或声明 `{}` 时保持现有默认启用行为。
   - 大小写与空白归一化（`" Opt-In ": false`）、含冒号的原始名（`ns:opt-in`）、原型特殊名（`__proto__`、`constructor`）以及 `prepareManagedExtensionPackage` 打包后再解压重编译的往返行为与 daemon 一致。
   - 所有 Skill 均声明 `false` 时，`contributions.skills` 为空数组，同时 `manifest.components` 仍保留 `'skills'`。
   - 非法 `skillStates`（`null`、数组、非布尔值、非法 Skill 名）抛出 `ManagedPackageCompatibilityError`；未匹配到 Skill 的合法键名被忽略；默认关闭 Skill 中的重名或不支持的 frontmatter 仍被拒绝。
   - 默认关闭 Skill 上的 `allowedTools` 不会出现在 `inspection.skills` 中。
2. **Hosted Session 应用与重载测试**（`packages/cli/src/serve/hosted-harness-session.skill-states.test.ts`）：
   - 将包含 `available: true`、`opt-in: false` 及省略条目的 `implicit` 的扩展应用到 Managed Session 后，验证 `available` 与 `implicit` 可被发现与调用，而 `opt-in` 从模型工具声明、`<available_skills>` 指令、模型 `skill` 工具执行及用户直接 `/name` 调用中均不可用。
   - 从持久化存储重载会话后，模型与用户直接调用的可用性与拒绝行为保持完全一致。
3. **验证门禁**：
   - 执行 `npm run build`、`npm run typecheck`、`npm run lint` 以及 `packages/core` 与 `packages/cli` 的定向单元测试。
