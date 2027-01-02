# 为 managed-local 内置打包 Worker Gateway

[English](bundled-worker-gateway.md) | [简体中文](bundled-worker-gateway.zh-CN.md)

## 问题与现状

已发布的 `@qwen-code/qwen-code` 包内置了 managed-local 控制宿主、同源 `/v1/personal-workers` 管理代理、Web Shell Personal Worker 界面以及 `qwen worker` 客户端 CLI，但**没有**携带 `worker-gateway` 服务端入口。

在 npm 或 standalone 安装环境中，有两处断层导致 `QWEN_MANAGED_LOCAL_WORKER_GATEWAY=true` 无法开箱即用：

1. **缺少服务端产物且信任锚点落在包外**：`esbuild.config.js`、`scripts/prepare-package.js` 和 `scripts/create-standalone-package.js` 未打包或收录 `packages/worker-gateway`。同时，`resolveManagedLocalWorkerGatewayConfig` 在 spawn 模式下要求显式提供 `QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY`，而 `isManagedWorkerGatewayEntry` 对非工作区运行将官方信任锚点硬编码为 `path.resolve(bundleDir, '../packages/worker-gateway/dist/cli.js')`——在已安装布局下该路径落在安装包目录**外部**（例如 `/usr/lib/node_modules/@qwen-code/packages/...`）。
2. **回环同源管理仍需手动配置管理令牌**：即使指定了官方入口，不设 `QWEN_MANAGED_LOCAL_WORKER_GATEWAY_MANAGEMENT_TOKEN` 会使 `config.managementToken` 为空。`managed-local-serve.ts` 里的 `managedSpawn` 要求存在管理令牌才会注入 Java 运维凭据并启用同源 `/v1/personal-workers` 代理，且网关在回环地址未设令牌时会跳过管理头鉴权。

## 目标与范围边界

**目标**：

- 默认启动的内置网关在数据目录锁内为未指定的 public、provider 和 proxy 端口分配回环空闲端口，避开前门、内部服务和显式端口。每个目录在 `state.json` 中保存分配结果，重启时优先复用，被占用时重新分配。探测和子进程实际绑定之间仍存在竞争窗口；需要固定地址时显式指定端口。显式 `QWEN_MANAGED_LOCAL_WORKER_GATEWAY=true` 保持原有 8780–8782 默认值。

- 在 npm 包与 standalone 压缩包中随包交付自包含的 `dist/worker-gateway/cli.js`，不增加外部运行时 npm 依赖。
- 允许 `QWEN_MANAGED_LOCAL_WORKER_GATEWAY=true` 默认解析并信任当前安装包内的 `worker-gateway/cli.js`，无需手动指定 `ENTRY`。
- 当在回环 `publicHost` 上启动受信任的官方入口且未显式配置管理令牌时，自动生成临时随机 `wg_mgmt_<hex>` 管理令牌，使同源 Worker 管理与 Java 外部工作区注册开箱即用，同时保护回环管理端点。

**非目标 / 范围边界**：

- 保留显式关闭能力：`QWEN_MANAGED_LOCAL_WORKER_GATEWAY=false` 可关闭内置网关。普通 `qwen serve --managed` 启动时默认开启；`trusted-local` 和 `--team` 仍不支持 Worker Gateway，指定自定义入口路径或网关绑定主机（`PUBLIC_HOST` / `PROVIDER_HOST` / `PROXY_HOST`）时仍须显式设置 `QWEN_MANAGED_LOCAL_WORKER_GATEWAY=true`。
- 不修改 Java 控制面契约、Worker Gateway 协议或独立 `qwen worker` CLI 行为。
- 不放宽非回环安全校验：非回环 `publicHost` 仍必须显式提供 `QWEN_MANAGED_LOCAL_WORKER_GATEWAY_MANAGEMENT_TOKEN`。
- 不为自定义启动入口、`command`/`args` 覆盖或 external 外部网关自动生成管理令牌或注入 Java 运维凭据。

## 变更方案

| 层级 / 组件                                                                      | 变更内容                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 构建（`esbuild.config.js`）                                                      | 新增 `workerGatewayBuild`，将 `packages/worker-gateway/src/cli.ts` 打包为 `dist/worker-gateway/cli.js`（ESM、目标 Node 22，内联 `ws` 并附加 `createRequire` banner，`node:sqlite` 走内置模块）。                                                                                                                                                                                                                                                                                                                                                                      |
| 打包分发（`scripts/prepare-package.js`、`scripts/create-standalone-package.js`） | 在 `verifyBundleArtifacts` 与 `DIST_REQUIRED_PATHS` 中要求存在 `worker-gateway/cli.js`；将 `worker-gateway` 加入发布版 `package.json` 的 `files`、`DIST_ALLOWED_ENTRIES` 以及 Bun AOT 独立 worker 根扫描列表。                                                                                                                                                                                                                                                                                                                                                        |
| 网关配置与信任校验（`packages/serve/src/managed-local-worker-gateway.ts`）       | 将官方入口候选严格锚定到 `resolveBundleDir(import.meta.url)`：已打包/安装布局仅接受 `<bundleDir>/worker-gateway/cli.js`；仅当运行于 `<repo>/packages/serve/(src\|dist)` 时接受 `<repo>/packages/worker-gateway/dist/cli.js`（或 `<repo>/dist/worker-gateway/cli.js`）。当 `entryPath`、`command`、`args` 与 `QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY` 均未提供时，默认解析首个存在的普通非符号链接官方候选。**仅当**在回环 `publicHost` 上启动受信任官方入口且未提供管理令牌时，自动生成 192-bit `wg_mgmt_<48 hex>` 管理令牌（且 `managementTokenExplicit: false`）。 |
| 测试与文档                                                                       | 同步更新打包资产与独立包测试、`managed-local-worker-gateway` 与 `daemon-managed` 测试、`managed-local-serve.frontdoor.test.ts` 以及 `docs/design/managed-gateway-options.{md,zh-CN.md}`。                                                                                                                                                                                                                                                                                                                                                                             |

## 关键设计决策与理由

1. **已打包布局的信任锚点严格限定在包内**：接受 `path.join(bundleDir, 'worker-gateway', 'cli.js')`（并移除非工作区布局下逃逸到 `../packages` 的路径），使信任锚点完全留在安装包目录内，与 `mem0` 和 `generated-ui` 保持一致。依然拒绝符号链接（`realpathSync(candidate) === candidate` 且 `statSync(candidate).isFile()`）。
2. **工作区回退严格限定于 `packages/serve/(src|dist)`**：源码和工作区编译运行（`tsx`、vitest、`packages/serve/dist`）仍解析 `packages/worker-gateway/dist/cli.js`（`npm run build` 后即存在，无需根 bundle）或回退到 `dist/worker-gateway/cli.js`。残缺的安装包绝不会向上遍历祖先目录。
3. **仅回环官方入口自动生成管理令牌**：在 `resolveManagedLocalWorkerGatewayConfig` 中生成 `wg_mgmt_<hex>` 与现有 `wg_prov_<hex>` provider token 机制一致，仅在当次启动进程内存中有效（不会序列化写回 daemon 重启环境），并自动纳入 `managed-local-serve` 的 `redactedSecrets` 脱敏集合，同时消除回环管理端点无密钥裸奔的风险。非回环主机无显式令牌时继续 fail-closed；自定义入口与外部网关绝不获得自动生成的令牌或 Java 运维凭据。
4. **缺失内置入口时保留原有错误语义**：在未构建的源码树等无任何候选文件存在的环境中开启 spawn 模式且未传 `entryPath`/`command`/`args` 时，继续抛出包含 `Spawn mode requires entryPath, command/args, or QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY` 的错误。
5. **重启时恢复本机配对**。启动器将内置网关实际使用的来源地址与自动分配的首选端口分开记录，切换到固定端口时保留原自动端口。启动器在实例锁内先保存新旧地址，再原子替换匹配的 Worker 配置。只有更新成功或确认 Worker 未配对此网关后才清除旧地址。即使端口再次变化，重试时也能在自动恢复前完成中断的迁移。如果配对地址未出现在实例的网关历史记录中，启动器必须先确认内置网关已登记该节点，才能迁移配对。仅凭回环端口不同无法判断配对归属。

## 约束与风险

- 打包 `worker-gateway` 与 `ws` 使 `dist/` 约增加 311 KiB，无原生插件依赖。
- 官方网关要求启用 SQLite 的 Node.js 22.13 及以上版本。启动和重启预检使用选定的子进程解释器从 `node:sqlite` 导入 `DatabaseSync`，不继承父进程的启动参数。显式设置 `QWEN_MANAGED_LOCAL_WORKER_GATEWAY=true` 且导入失败时，启动快速报错、重启流程保留正在运行的守护进程；隐式内置默认下缺少 `node:sqlite`（或缺失内置入口）则降级为 `disabled` 并输出 stderr 提示，使启动与重启继续进行而不把守护进程困住。禁用网关、使用自定义入口或外部网关时跳过此检查。
- **独立包与 npm 打包清单同步**：新增必选 `dist/` 产物需同步更新 `prepare-package.js`、`create-standalone-package.js` 及其测试夹具（`package-assets.test.js`、`prepare-package-web-shell-compression.test.js`、`install-script.test.js`）。
- **既有测试预期变更**：`daemon-managed.worker-gateway.test.ts` 与 `managed-local-serve.frontdoor.test.ts` 中原先假设“不传 `ENTRY` 必报错”或“官方回环不传令牌就禁用管理”的用例需更新，同时覆盖新的默认路径与真正的失败/自定义入口边界。

## 验证计划与验收标准

1. `npm run build && npm run typecheck && npm run bundle` 通过并产出独立的 `dist/worker-gateway/cli.js`。
2. 直接运行 `node dist/worker-gateway/cli.js` 可正常启动、响应 `/healthz`、强制校验 `X-Qwen-Management-Token` 并在 `SIGTERM` 时优雅退出。
3. 打包测试（`package-assets.test.js`、`prepare-package-web-shell-compression.test.js`、`install-script.test.js`）以及 `packages/serve` 的 worker-gateway、frontdoor、daemon-managed 单元测试全部通过。
4. 基于 `node dist/cli.js` 的端到端验证确认：
   - 在 Node 22.12.0 上，显式设置 `QWEN_MANAGED_LOCAL_WORKER_GATEWAY=true` 时预检会在停服前提示 SQLite 运行要求；隐式内置默认则降级为 `disabled` 并输出 stderr 提示，启动与重启仍可成功。在 Node 22.13.0 上，内置网关可正常启动。
   - 将 `dist/worker-gateway/cli.js` 移至无 `node_modules` 的隔离目录仍可独立运行。
   - 在打包布局下 `resolveManagedLocalWorkerGatewayConfig({ enabled: true })` 默认解析到 `dist/worker-gateway/cli.js`、通过 `isManagedWorkerGatewayEntry`、并在回环下自动生成 `wg_mgmt_*`；非回环无显式令牌仍报错，自定义入口不自动生成令牌。
   - `prepare-package.js` 在 `dist/package.json` 的 `files` 中包含 `worker-gateway`，且删掉 `dist/worker-gateway/cli.js` 时打包校验失败。
5. 启动失败后重试，或在自动端口和固定端口之间切换后重启。已配对的本机 Worker 跟随内置网关。关闭内置网关后，与它配对的 Worker 暂停自动启动，保留配对信息。内置网关运行时，已配对独立网关的 Worker 保持原地址，仍可自动启动。验证范围包括不同回环端口、同端口的其他回环主机和外部 HTTPS 网关。daemon 启动和重启时均先报告数据目录错误，再检查默认网关数据库路径。

## 遗留问题

无。
