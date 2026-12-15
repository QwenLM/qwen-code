# 子会话栈式工作树基点与只读依赖声明

[English](2026-12-13-sub-session-stack-base.md) | [简体中文](2026-12-13-sub-session-stack-base.zh-CN.md)

## 问题与范围

`create_sub_session` 的 `isolation: "worktree"` 只能从父会话已提交的 HEAD 切出新工作树。做 Stack PR 时，下游子会话必须基于上游子会话的分支，否则每个 PR 都包含别人的提交。会话列表也没有任何字段说明一个子会话建立在哪些会话之上。

本设计给 `create_sub_session` 增加三个可选参数，并让依赖关系在 daemon 重启后仍然可见。不改界面，不改权限策略，不改单层嵌套上限，不引入调度器。

## 现状

- `packages/cli/src/serve/create-sub-session.ts` 用 `resolveBranchWorktreeBaseCheckout` 解析调用方自己的检出，写入 `worktreeBase` 与 `originalBranch`。
- `WorktreeSession`（`.worktree.json` sidecar）已有完整的生命周期：创建、归档移动、冲突归并、删除清理、恢复、列表 enrich、目录扫描 mask 位。
- `DaemonSessionSummary` 有 `parentSessionId`，没有兄弟或上游依赖字段。
- `assertMayDelegate` 把嵌套限制在一层。同父子会话完全平权。

## 设计

### 参数

| 参数                  | 含义                                                            |
| --------------------- | --------------------------------------------------------------- |
| `baseSessionId`       | 基于同工作区另一个会话已提交的 HEAD 及其分支创建工作树。        |
| `baseRef`             | 基于本仓库已存在的 Git ref（分支、tag、commit SHA）创建工作树。 |
| `dependsOnSessionIds` | 只读依赖会话 ID 列表，供会话列表展示。                          |

三个参数都要求 `isolation: "worktree"`。`baseSessionId` 与 `baseRef` 互斥。沿用既有隔离约束：不可与 `workspace`、`daemon`、`sessionId` 或定时任务运行组合。

`dependsOnSessionIds` 接受 1 到 16 个条目。每个条目按 `sessionId` 的规则校验：非空、不超过 256 字符、不含控制字符。daemon 去重、合入 `baseSessionId`、剔除新建会话自身的 ID。合并后超过 16 条直接拒绝，不截断。

校验在三层各自独立执行：core 工具、ACP 桥接边界、daemon。子进程是独立进程，每一跳都是信任边界。

### 基点解析

新模块 `packages/cli/src/serve/sub-session-worktree-base.ts` 提供两个解析器，都返回 `BranchWorktreeBaseCheckout` 或 `null`。

`baseSessionId`：先读 live bridge 的执行快照。会话不活跃时（被空闲回收或本次运行未打开），读它的 `.worktree.json` sidecar 合成快照。归档会话的 sidecar 已移出活跃目录，读取落空即拒绝。普通会话在两种状态下都不写 worktree sidecar，因此 sidecar 缺失时改从转录旁的持久化 `.cwd.json` 标记解析：记录器在首条记录写入时创建该标记，并在每次 `/cd` 迁移时刷新，所以迁移后没有后续回合就被回收的会话仍带有新 cwd。标记必须可读、写明绝对路径，并指向存在的路径；仓库包含关系由下方的检出校验针对仓库根判定。因此工作区子目录或同一仓库内的兄弟目录解析结果与 live 快照一致，不同检出或嵌套仓库则拒绝。标记不依赖转录尾窗。没有标记的历史普通会话在冷路径上直接拒绝，不信任其创建记录。worktree sidecar 丢失的工作树会话同样拒绝：其标记指向工作树检出，缺少绑定时过不了仓库归属校验。fork 会复制该标记；归档与取消归档随转录改名移动它；跨项目迁移丢弃源标记并把目标项目根写入目标转录目录；冲突归并与删除清理移除它。记录器按配置的当前项目根写入标记，因此 `/cd` 前排队、`/cd` 后才落盘的旧记录不会恢复旧 cwd。读取与移动不跟随符号链接或非普通文件；写入会替换预置的符号链接而不是跟随它；超过 16 KiB 的标记会被拒绝。两条路径都交给 `resolveBranchWorktreeBaseCheckout` 校验仓库归属、工作树根包含关系与归属标记。只读已提交的 HEAD，不恢复、不移动、不修改基点会话。

`baseRef`：先用 `isValidSubSessionBaseRef` 拒绝前导 `-`、空白、控制字符、`..`、`@{`、反斜杠、结尾 `.` 与 `.lock`。再在工作区仓库执行 `git rev-parse --verify --end-of-options <ref>^{commit}`。`--end-of-options` 终止旗标解析，`^{commit}` 把 tag 剥到 commit。只有 `refs/heads/` 与 `refs/remotes/` 记录规范化后的 `baseBranch`；tag 与裸 SHA 记录空串。远端跟踪 ref 记录分支尾：按 ref 布局结构化剪掉第一段路径（即远端名），因为栈消费方只剥 `origin/`，fork 的 `upstream/feat/a` 否则永远匹配不上上游会话的 `feat/a`。未配置为远端的跟踪 ref 同样覆盖；本地分支合法地包含斜杠，保持原样。

远端 HEAD ref 同样把 `baseBranch` 记为空串。上游检出处于分离 HEAD 时，`baseBranch` 记空串而不是字面量 `HEAD`。`HEAD..HEAD` 会把 Change Overview 的窗口清空，隐藏本层自己的工作。

任一解析失败都 fail-closed 报错，绝不回退到父会话 HEAD。静默回退会把新工作放到错误的基点上，让 Change Overview 显示别人的提交。

### 持久化与透出

依赖列表写入既有 `WorktreeSession.dependsOnSessionIds`，随 worktree sidecar 一起落盘。`BridgeSessionSummary` 与 `DaemonSessionSummary` 增加顶层 `dependsOnSessionIds?: readonly string[]`，由列表层从 worktree 绑定 lifted 出来。

- live 路径：bridge 的 `toSessionSummary` 从 entry 的 worktree meta 投影。
- 持久化路径：`enrichWorktreeSidecars` 从 sidecar 读取，sidecar 是权威来源。
- 合并路径：`mergeLiveSessionSummary` 优先持久化值，缺失时回退 live 值。
- 恢复路径：`session-restore.ts` 从 sidecar 重建 worktree meta 时带上依赖。

sidecar 缺失或非法时，worktree 与依赖字段一起剥离，不留陈旧链接。

## 设计决策

**为什么用 worktree sidecar，而不是 transcript 元数据。** `parentSessionId` 走 transcript 的 `parent_session` 记录。沿这条路要改 `chatRecordingService.ts`、`sessionService.ts`、`Session.ts` 与 `session-control-plane.ts`。实测这四个文件距 TS 体积棘轮上限分别只剩 1、2、0、26 行，而棘轮上限只许降不许升。新建独立 sidecar 同样要接入归档移动与删除清理，约需 `sessionService.ts` 增加 11 行。worktree sidecar 是唯一零棘轮成本且生命周期完整的载体。

**为什么 `dependsOnSessionIds` 也要求 worktree 隔离。** 依赖列表只在 worktree sidecar 上持久化。接受非 worktree 会话的依赖声明会产生一个重启即丢失的字段。与其静默降级，不如在边界 fail-closed。Stack PR 场景本来就带 worktree。

**为什么不做调度。** `dependsOnSessionIds` 纯属只读元数据。执行先后由父会话自己编排，不在会话层另造阻塞排队或定时器。

**为什么合并后超限拒绝而不截断。** 被静默丢弃的依赖是一条错误的栈。宁可拒绝，让调用方看到明确错误。

## 约束

- 不修改 `assertMayDelegate` 的单层嵌套上限。
- 不修改 `packages/web-shell/**`。
- 不修改 PR 绑定相关的服务与类型（属另一档 owner）。
- 不抬升任何 TS 体积棘轮上限。
- 新增可选字段只在设置时透传，旧调用方行为不变。
- `dependsOnSessionIds` 不触发任何 daemon 侧排队、阻塞或调度。
- 已知限制：依赖列表随 worktree 绑定存放。`exit_worktree` 交接、worktree 重置等会重写 sidecar 的相邻特性按各自的基点语义重建绑定，不传播该字段；这些路径不在本次范围内。会话本身的 `parentSessionId` 存于 transcript，不受影响。

## 风险

- 基点会话的工作树目录被删除或归属标记被改写：解析器 fail-closed，不创建孤儿工作树。
- 跨工作区注入 `baseSessionId`：执行快照的 `workspaceCwd` 与绑定工作区不符即拒绝。
- 危险 `baseRef` 旗标注入：字符拒绝规则加 `--end-of-options` 双重拦截，且 `execFile` 不经 shell。
- 依赖列表在重启后丢失：sidecar 与 worktree 绑定同生命周期，归档移动与删除清理已覆盖。
- 目录契约漂移：`SessionCatalogListSummary` 与 `SessionSummary` 两处 OpenAPI schema、两处穷举字段集合同步更新，契约测试钉住。

## 验证

- core 工具单测 84 个用例：参数互斥、隔离要求、格式校验、上限、去重、透传与分类器输入。
- ACP 桥接单测 194 个用例：边界校验、合并 `baseSessionId`、超限拒绝、旧请求不变。
- daemon 真实 Git 集成测试 19 个新用例：上游独立提交与分支、脏文件不跨边界、冷 sidecar 解析、分离 HEAD、未知会话、跨工作区、目录缺失、分支/tag/SHA/远程跟踪 ref、非法 ref、去重与自环、失败回滚不留孤儿。
- 请求序列化 3 个用例、既有 worktree 套件 6 个、子会话主套件 191 个、目录契约 3 个、live 指纹 4 个、恢复 12 个、会话列表 125 个，全部通过。
- `baseRef` 对抗探针 22 项：`$(touch PWNED)`、反引号、`;`、`|`、换行、`--upload-pack=` 等全部拒绝，且无 shell 副作用。
- 真实环境 E2E 33/33：真实 Git 仓库 + 打包 `dist/cli.js serve` + 真实 ACP 子进程 + 本地 OpenAI 兼容 SSE 桩。覆盖栈式基点、脏文件隔离、Change Overview 窗口、`baseRef`、10 条拒绝臂、单层嵌套上限、会话列表透出与 daemon 重启恢复。
- `npm run build`、`npm run typecheck`、`npm run bundle`、TS 体积棘轮、改动文件 prettier 与 eslint 全部通过。
- 会话列表套件中两个 Rust helper 用例在本机高负载下会 15s 超时；用纯净基线 `20ef5141a0` 的源文件与测试文件可复现同样超时，单跑均通过，定性为本机负载假红而非本次引入。

## 验收

- 下游工作树的 HEAD 严格等于上游已提交的 HEAD，不含上游未提交修改。
- sidecar 的 `worktreeBase` 记上游 commit，`originalBranch` 记上游分支。
- `git diff <baseBranch>..HEAD` 只含本层增量改动。
- 非法 ref、未知会话、跨工作区会话一律拒绝，且不留下工作树。
- `dependsOnSessionIds` 在会话列表返回，daemon 重启后仍可恢复。
- 单层嵌套上限不变。

## 待决问题

无。
