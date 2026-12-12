# 桌面客户端的已保存连接与工作区主机状态

[English](2026-10-25-desktop-shell-state.md) | [简体中文](2026-10-25-desktop-shell-state.zh-CN.md)

- 状态：本次改动中已实现
- 相关 issue：[#14947](https://github.com/QwenLM/qwen-code/issues/14947) 第一部分
- 第二部分（记住 daemon 凭据）另作处理，本次未实现

## 目标

让 Web Shell 的已保存 daemon 连接和工作区主机目录在桌面客户端重启后仍然存在，同时不持久化任何凭据。

## 当前行为

桌面外壳会在临时回环端口上启动内置的 `qwen serve`（`serve --port 0 --hostname 127.0.0.1 --require-auth`），并把窗口导航到 `http://127.0.0.1:<port>/#token=<每次启动生成的令牌>`。

WebView2 按 origin 隔离 `localStorage` 与 `sessionStorage`，因此每次启动都是一个全新的存储区。保存在 `localStorage` 中的 `qwen-remote-connections` 与 `qwen-workspace-hosts` 在会话内写入成功，但下一次启动时无法读取。`desktop-state.json` 只持久化了工作区、窗口几何和缩放。

当目录开始持久化后，第二个问题浮现出来：`rememberWorkspaceHost` 会为当前连接的主机调用，其中也包括页面自身的 origin。在桌面客户端中，该 origin 就是临时运行时 origin，因此朴素的持久化实现会在每次启动时追加一个过期主机，并把它们带入 fan-out 集合。

## 决定

通过一层小而带白名单的 Tauri IPC，把两个目录持久化到 `desktop-state.json`。不把桌面页面 origin 变为稳定 origin，也不存储凭据。浏览器 Web Shell 继续使用 `localStorage`，行为不变。

## 设计

### 持久化设置

`DesktopSettings` 增加 `shell_state: BTreeMap<String, String>`（JSON 中为 `shellState`）。每个值就是 Web Shell 原本写入的 JSON 字符串：

- `qwen-remote-connections`：规范化 daemon origin 的数组。
- `qwen-workspace-hosts`：`{ origin, workspaces }` 的数组，每个工作区保留 `id`、`cwd` 和可选的 `displayName`。

`SHELL_STATE_KEYS` 是白名单。`validate_shell_state` 拒绝其他键以及超过 256 KiB 的值。写入复用既有的 `SettingsStore::update` 与 `write_atomic`，因此目录更新会与窗口、缩放写入串行化，不会交错。

### IPC 边界

新增两个命令：`shell_state_read(key, nonce)` 和 `shell_state_write(key, value, nonce)`。

两者都会调用 `require_shell_access`，把调用方 webview 的 URL origin 与本次启动记录的运行时 origin 比较。bootstrap 页面和其他 origin 都会被拒绝。该 URL 是顶层文档，因此 Web Shell 内部跨源子框架（网页预览会嵌入任意 http(s) 页面）同样能通过；因此两个命令还要求本次启动的 nonce——它随 `token=` 一起放在启动 URL 的 fragment 中。子框架读不到顶层文档自身的 fragment，但沙箱化的 `srcdoc` 框架会继承本文档的 base URL（包含 fragment），因此外壳只在读一次之后、在同一步里重写掉该 fragment；值同时存进 session storage，使丢失 fragment 的应用内重载仍然可用。命令在 `build.rs` 中注册，并且只授予 daemon 提供的 `web-shell-external-url` capability；其 `remote.urls` 已经是 `http://127.0.0.1:*`。

`shell_state_read` 对缺失的键返回 `null`。`shell_state_write` 不返回负载。

### Web Shell 适配器

`packages/web-shell/client/config/shell-state.ts` 负责桌面分支：

- 首次渲染前，`hydrateShellState()` 通过 IPC 分别读取两个目录。原生存储是桌面端的唯一持久化来源。只有原生存储明确返回 `null` 时才迁移旧数据。
- 迁移只取当前 origin 的 `localStorage` 条目。更早的启动写入的是已无法解析的端口，无法恢复。本次改动之前的构建没有仅限桌面外壳的页面 origin 规则，会把页面 origin 存进工作区主机目录，因此迁移在回推前剔除该条目，若其余为空则不写入。
- 桌面端从内存读取目录。浏览器仍然只使用 `localStorage`，不处理桌面 nonce。
- `writeShellState()` 立即更新内存，并按目录串行写入 IPC。桌面端不再写入本地镜像，避免旧副本覆盖新数据。
- `remote-connections.ts` 与 `workspace-hosts.ts` 调用该适配器；它们读取侧的校验保持不变。`rememberWorkspaceHost` 新增了仅限桌面外壳的写入路径拒绝，同时会跳过其变更事件派发；详见下方工作区主机目录规则。已保存连接的写入方落盘的是存储中的列表，而不是它们展示用的、过滤掉页面 origin 的视图：隐藏本次启动的 origin 只是展示规则，若用该视图回写持久化目录，就会删掉恰好与本次启动临时端口相同的已保存条目。

### 启动导航

`start_runtime` 在导航前读取两个目录，为每个 daemon 可接受的已保存主机（仅 http/https、不接受方括号 IPv6 字面量、无账号密码、根路径、无 query 与 fragment）追加一个 `fanout=<origin>`，跳过页面 origin，最多使用 32 个 origin，编码后的启动 URL 不超过 8 KiB。daemon 只根据请求 URL 生成 `connect-src`，因此缺少这些参数时，已保存主机在整个首次文档期间都会被拦截；而水合必然发生在该文档下发之后。这个上限让 URL 远低于 daemon 的请求头上限——超过上限的文档会被直接拒绝，外壳根本无法加载；超出上限的主机走原先的重载路径。

### 工作区主机目录规则

`rememberWorkspaceHost` **只在桌面外壳中**不持久化页面自身的 origin。那里的 origin 是临时运行时 origin，持久化会在每次启动时追加一个过期主机。浏览器仍会保存它：当页面 daemon 不可达时，该条目是本地分组的离线快照。`useOtherOrigins` 只保证分组本身留在会话内，而每个分组的项目列表来自该已保存条目。

## 安全与信任边界

- 持久化的值是地址和工作区标识，绝不是令牌或其他秘密。
- 白名单与 256 KiB 上限使该接口不会变成通用的文件存储。
- 运行时 origin 检查把 bootstrap 页面和其他 origin 挡在外面，启动 nonce 则把 Web Shell 可能嵌入的跨源子框架挡在两个命令之外；capability 只作用于 daemon 提供的页面。
- Web Shell 内的恶意脚本可以修改目录，例如把已保存连接指向攻击者主机，但无法从该存储读取凭据，因为其中不保存凭据。凭据持久化属于第二部分，需要单独决策。
- `desktop-state.json` 仍是明文；现在其中不含秘密。

## 失败模式

- `QWEN_DESKTOP_DISABLE_SETTINGS_PERSISTENCE=1` 使设置更新成为空操作。
- IPC 读取失败后重试一次。如果仍失败，该目录仅在当前页面内存中可用，避免不完整的数据覆盖磁盘内容。
- 写入失败后重试一次。再次失败时记录警告，未保存的更改在重新加载后丢失。迁移写入失败时保留原有本地数据。
- 畸形的目录 JSON 会被既有目录读取器过滤。损坏的设置文件仍像以前一样回退到默认值。

## 验收标准

1. 已保存连接及其工作区主机条目在桌面客户端重启后仍然存在，包括页面 origin 变为新端口。
2. 重启后 Settings → Connections 会列出已保存主机，删除后该条目从 `desktop-state.json` 中消失。
3. 反复重启不会向 `qwen-workspace-hosts` 添加每次启动对应的 `127.0.0.1:<port>` 条目，包括从本次改动之前的构建迁移来的目录。
4. 浏览器 Web Shell 保持既有的 `localStorage` 行为。
5. 未知键、超过上限的值，以及来自 bootstrap 或其他 origin 的调用都会被拒绝。
6. `desktop-state.json` 中不出现令牌或其他秘密。
7. 已保存连接目录中列出的主机会直接启动，不再弹出 daemon-target 确认提示，因为该连接是用户自己保存的；目录未列出的主机仍然会询问。

## 验证

- `packages/desktop/src-tauri` 中的 `cargo test`：该 crate 的单元测试，其中包括一个设置重载测试：写入目录、丢弃存储、重新加载并读回该值，以及白名单和大小上限测试。实际运行的用例数按平台不同，因为部分用例带有 `windows`/`unix` 门控。
- `cargo clippy --all-targets -- -D warnings`：干净。
- `npm run typecheck --workspace=@qwen-code/web-shell`：干净。
- 对改动文件运行 ESLint 与 Prettier：干净。
- `vitest run client/config client/components/workspaces client/main-boot.test.tsx --no-file-parallelism`：覆盖桌面水合、读取失败和有序重试、迁移、写穿、水合先于首渲的启动顺序、仅限桌面外壳的页面 origin 规则、目录已命名主机跳过确认门，以及浏览器的离线快照。
- `node packages/desktop/scripts/test-release.js` 检查两个命令的注册和权限。Rust 单元测试检查运行时 origin 和启动 nonce。
- 在 Windows 上使用隔离的应用 identifier 进行手动实跑：通过 IPC 写入目录，重启进程，确认页面 origin 已变化，读回目录，打开 Settings → Connections 并看到已保存主机。同一次实跑先复现了每次启动累积工作区主机的问题，随后验证了修复。

## 限制与后续

- 凭据不被持久化。在第二部分落地前，已保存连接在每个新会话中仍需要其 bearer 令牌。
- 目录不在多个桌面实例之间同步；外壳是单实例的。
- 迁移只覆盖当前 origin。本次改动之前启动写入的目录无法恢复。
- 重启检查是手动的；目前还没有自动化的桌面端到端测试。
- 第二部分的「记住令牌」应基于 daemon 签发的设备凭据，而不是 `QWEN_SERVER_TOKEN`。

## 参考

- [#14947](https://github.com/QwenLM/qwen-code/issues/14947)
- [Desktop Web Shell release](./2026-07-31-desktop-web-shell-release.md)
