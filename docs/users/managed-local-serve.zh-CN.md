# 本地运行 Managed Session

[English](managed-local-serve.md) | [简体中文](managed-local-serve.zh-CN.md)

加密快照和灾难恢复见[离线备份 Managed H2](./backup-recovery.zh-CN.md#离线备份-managed-h2)。

Managed 本地模式默认使用持久化嵌入式 H2 数据库，同时也支持通过显式配置连接
已有的本机或远端 MySQL 8+ 数据库。本机安装 Java 21 后，首次 Managed
启动会自动下载匹配的 Java 服务 JAR。复用运行本地 Qwen 的 Node、
Hosted Harness、原生 worker 入口和生产 WebShell。默认情况下用户无需安装 MySQL、Docker、
Maven 或 systemd。可选的预装完整 runtime 包含 Java；默认下载和轻量版要求本机
Java 21。

此模式处于实验阶段，实现支持 arm64、x64 的原生 macOS 和 Linux。各平台分别
记录验收结果；存在打包目标不代表该平台已通过 E2E。Managed runtime archive
需要按下文显式构建；普通 CLI 包不含 Java payload。可选的完整 Managed
standalone archive 则包含所有组件。

## 启动与停止

先使用包含 Managed 本地支持的 Qwen 版本。旧版本需要升级 CLI，仅安装 runtime
不能补上启动器。安装 Java 21，将 `JAVA_HOME` 指向其 home，或将可执行文件放在
PATH 上，然后运行：

```sh
qwen serve --managed --open
```

创建应用数据或启动服务前，Qwen 检查 Java 21，再从官方阿里云 OSS 发行镜像下载
`qwen-managed-agent-server-<runtime-version>.jar` 及其校验文件，失败时回退相同 GitHub
Release。校验后将完整 runtime 原子安装到
`<Qwen home>/managed-runtime/<runtime-version>/<platform>-<arch>/`；运行时版本来自
发布固定的 manifest（默认为 CLI 版本，也可在多个 CLI 发布间复用）。后续启动直接
使用缓存，无需联网。普通 Qwen 命令不会触发下载。只下载服务 JAR，不安装 Java，
也不运行 Maven。匹配版本尚未发布或下载失败时，不创建应用数据或服务子进程。
可以稍后重试，或预装匹配的 runtime。

需要离线使用或附带 Java 时，向发行构建者取得匹配的
`qwen-code-managed-runtime-<platform>-<arch>.tar.gz` 及其 `.sha256` 文件，启动前
校验并解压：

```sh
shasum -a 256 -c qwen-code-managed-runtime-darwin-arm64.tar.gz.sha256
mkdir -p "${QWEN_HOME:-$HOME/.qwen}"
tar -xzf qwen-code-managed-runtime-darwin-arm64.tar.gz -C "${QWEN_HOME:-$HOME/.qwen}"
qwen serve --managed --open
```

archive 安装在 `<Qwen home>/managed-runtime/<runtime-version>/<platform>-<arch>/`。
Qwen 自动查找匹配其固定运行时版本和平台的目录。runtime 不再附带另一份 Node、CLI、
Harness、worker 或 WebShell 安装。

需要更小的离线 payload 时，选择 `qwen-code-managed-runtime-lite-<platform>-<arch>.tar.gz`，
按相同方式校验和解压，只包含服务 JAR 和 manifest。请在新的版本/平台目录中
安装其中一种版本，不要把轻量版和带 Java 版叠加解压。轻量启动器在 JAVA_HOME
非空时使用 `JAVA_HOME/bin/java`，否则选择 PATH 中第一个可执行的 `java`。要求
版本恰为 Java 21，在创建应用状态前检查实际可执行文件。JAVA_HOME 配置错误时
直接报错，即使 PATH 中有另一份可用 Java。例如：

```sh
JAVA_HOME=/absolute/java-21-home qwen serve --managed --open
```

macOS 的 JAVA_HOME 通常以 `Contents/Home` 结尾。Java 缺失或版本不兼容时，在下载
JAR 前提示安装/配置错误，Qwen 不会下载 Java。带 Java 版始终使用自己的 Java，payload
损坏时不会回退本机 Java。

也可使用完整 `qwen-code-managed-local-<target>.tar.gz` 压缩包（仅原生
macOS/Linux），解压后运行 `./qwen-code/bin/qwen serve --managed --open`。

前门 daemon 默认监听 `127.0.0.1:4170`。可以用 `--port 0` 选择空闲端口，或指定固定端口。
保持终端打开；Ctrl+C 会关闭普通 daemon、Java 服务和 Harness。运维部署可以自行使用
systemd，此命令不依赖它。
公开端口被占用时沿用普通 daemon 在相邻端口上的有界重试，请使用启动器实际打印的
浏览器地址。

### 前门 Daemon 参数对齐（远程监听、HTTPS、鉴权、多工作区与调优）

现有 `qwen serve` 启动命令可直接加上 `--managed` 无缝切换，无需在外层另搭反向代理。例如：

```sh
QWEN_SERVER_TOKEN=your-frontdoor-token \
qwen serve --managed \
  --hostname 0.0.0.0 \
  --port 4170 \
  --tls-cert /path/to/cert.pem \
  --tls-key /path/to/key.pem \
  --allow-origin https://app.example \
  --workspace /path/to/primary-repo \
  --workspace /path/to/secondary-repo \
  --max-sessions 64 \
  --memory-budget-mb 8192 \
  --managed-approval-mode auto-edit
```

- **网络与 TLS**：`--hostname`（支持 `0.0.0.0`、局域网 IP、`::` 等非 loopback 地址）、
  `--tls-cert`、`--tls-key` 与 `--allow-origin` **仅作用于**融合前门监听器；
  Java 控制面、Hosted Harness 与内嵌 Runtime Broker 始终锁定在 `127.0.0.1` loopback。
- **鉴权**：前门公开 bearer token 优先级为 `--token` > 非空 `QWEN_SERVER_TOKEN` >
  `state.json` 中持久化的 `publicToken`，覆盖前门 token 不会改写 `state.json`。
  无论 loopback 还是非 loopback，融合前门始终强制 `requireAuth: true`（`--no-require-auth`
  会被拒绝）；Java 签名密钥和内部凭据绝不出前门。
- **多工作区**：`--workspace`（可重复传多个，首个为主工作区，未传默认 `process.cwd()`）
  仅透传给融合前门的 Local Daemon 侧。Managed 侧默认不会自动导入 `--workspace`，如需在
  Managed 中使用本机目录请在界面显式注册，或通过 `--channel` 为所选通道按需绑定目录。
- **前门 Daemon 调优参数**：`--event-ring-size`、`--event-ring-max-bytes`、
  `--compacted-replay-max-bytes`、`--max-journal-events`、`--max-journal-bytes`、
  `--max-sessions`、`--max-total-sessions`、`--max-sessions-per-child`、
  `--max-pending-prompts-per-session`、`--max-connections`、`--max-sse-connections`、
  `--load-admission` / `--no-load-admission`、`--memory-budget-mb`、
  `--memory-pressure-mode`、`--child-heap-mode`、`--initialize-timeout-ms`、
  `--session-restore-timeout-ms`、`--session-reap-interval-ms`、
  `--session-idle-timeout-ms`、`--session-prompt-settled-close-grace-ms`、
  `--writer-idle-timeout-ms`、`--channel-idle-timeout-ms`、`--prompt-deadline-ms`、
  `--permission-response-timeout-ms`、`--openai-logging-dir`、`--conversations-dir`、`--scratch-root`、
  `--mcp-client-budget`、`--mcp-budget-mode`、`--rate-limit*` 以及
  `--token-qr` / `--no-token-qr` 均透传给前门 Daemon。调优参数边界、hostname 语法
  以及 TLS 证书/私钥可读性会在锁定状态目录或启动私有服务前完成校验。
- **托管通道（`--channel`）**：`--channel <name>`（可重复）与 `--channel all` 在双轨
  `--managed` 及 `--managed --managed-only` 下均支持托管 `settings.json` 中已配置的通道。
  每个通道以独立的 `qwen channel managed <name>` 子进程运行并连接私有 loopback 内部端口，
  按需将规范目录绑定至 Managed Workspace（显式配置通道 `cwd` 或 `--workspace` 不可导入时
  fail-closed；未显式指定时回退默认 Managed Workspace），且绝不透传给旧 Local Daemon 前门。
- **Managed 本地审批模式**：`--managed-approval-mode` 配置 Managed Hosted 会话的部署级
  默认审批模式（`default` 或 `auto-edit`，默认 `default`）。由于 Managed 本地模式启用了
  Hosted Workspace Shell，部署级默认值不支持 `yolo`；需要时可在 WebShell 中按会话选择
  Full Access（`yolo`）。
- **冲突模式拒绝**：`--profile`、`--no-web`、`--no-require-auth`、`--no-http-bridge`、
  `--managed-web-config`、`--oauth-config`、`--experimental-paired-engines`、
  `--managed-runtime-broker-*`、`--local-control`、`--join`、`--agent-host-*`
  与 `--enable-session-shell` 无法与 `--managed` 组合使用。

### 纯 Managed 本地模式（`--managed-only`）

如果希望用 Managed 本地模式彻底替代旧 Node Daemon、不再并行运行双轨，可在
`--managed` 基础上加上 `--managed-only`：

```sh
qwen serve --managed --managed-only --open
```

- **路径选择**：`--workspace` 拒绝首尾含空白的路径，也拒绝跨符号链接折叠 `..` 后会指向其他目录的路径。路径中间可以有空格，例如 `--workspace "/projects/my repo"`。
- **原地更新**：启动器会在停止当前服务前重新检查所有显式目录。若目录已移动，可恢复原路径后重试更新，或用新路径手动启动。
- **复用范围**：使用同一本地数据目录时，重复传入规范路径相同的 `--workspace` 会复用 CLI 注册的工作区。Web Shell 单独创建的工作区即使指向同一目录，也可以有独立的 ID。
- **适用场景**：适合希望获得单轨纯 Managed WebShell、降低内存占用，且不需要启动旧
  `WorkspaceRegistry`、旧 ACP bridge 或扫描 `~/.qwen/projects` JSONL 历史的用户。
- **与双轨 `--managed` 的差异**：
  - 使用轻量纯 Managed 本地网关替代完整 Node Local Daemon（启动输出标明
    `Mode: managed-only (no legacy local daemon)`）。
  - WebShell 展示纯 Managed 侧栏界面，并在侧栏提供克制的“本地服务状态”图标按钮，
    用于查看 Java 就绪、Hosted Harness 健康、H2/MySQL 存储、持久 Worker、租约接管与脱敏日志
    （外部独立网关 `--managed-web-config` 仍绝不暴露本地诊断路由或按钮）。
  - 保持与 `qwen daemon` 发现记录及健康/状态探活的兼容（`/health`、`/daemon/status`，
    并在发现记录中写入 `managedLocal.managedOnly: true`）。
- **已有项目**：`qwen serve --managed --managed-only --workspace /repo/a --workspace /repo/b` 在保留默认工作区的同时，逐个注册或复用已有目录（绝对路径）。可重复指定同一路径，不可嵌套或指定符号链接。准入失败会中止启动，此前注册的目录可能保留。省略 `--workspace` 不会导入启动目录，也不迁移会话历史。未配置 `cwd` 的通道仍使用默认工作区。后台可用 `qwen daemon start --managed --managed-only --workspace /repo/a --workspace /repo/b`，进程保留调用者的工作目录。`qwen daemon restart` 只回放记录中的显式目录，不导入旧记录中的内部存储根。停服前的最后一次预检若发现目录缺失或路径重定向，旧服务会继续运行。预检不会锁定目录，请在重启完成前保持目录不变。
- **支持的参数范围**：`--managed`、`--managed-only`、`--workspace`、`--managed-data-dir`、
  `--managed-approval-mode`、`--managed-db-url`、`--managed-db-username`、
  `--managed-db-password`、`--managed-db-password-file`、`--channel`、`--port`、`--hostname`、
  `--tls-cert`、`--tls-key`、
  `--allow-origin`、`--token`、`--require-auth`、`--web`、`--open`、`--no-open`、
  `--open-with-auth`、`--no-open-with-auth`、`--token-qr`、`--no-token-qr`。
  单独传 `--managed-only`（不带 `--managed`）会立即报错；所有仅属于旧 Local Daemon 的
  参数（`--conversations-dir`、`--scratch-root`、`--openai-logging-dir`、`--max-sessions`、
  `--event-ring-*`、`--memory-budget-mb`、`--rate-limit*` 等）均 fail-closed 拒绝。

相比之下，`qwen serve --managed` 同时启动普通 daemon 与 Managed Agent。同一个 WebShell 使用已有的
统一的工作区导航同时显示普通与托管工作区及其会话，托管工作区带有标识，不再提供执行方式 tab。“新建会话”跟随所选工作区或当前会话。Local 会话使用配置的 `--workspace` 目录（未传时使用命令启动目录），Managed 会话使用应用创建的
Workspace 或显式导入的本机项目。两者共享一个需要认证的浏览器 origin，无需再启动 daemon 命令或打开
第二个页面。

在“添加工作区”中，提交前可选择“本地（daemon）”或“托管（Managed Agent）”，
默认跟随当前会话所属服务。工作区行与“新建会话”显示该服务，新会话继承所选
工作区。daemon 已有的 SSH 工作区支持仍然可用；Managed SSH 登记尚未接入此
统一弹窗。

终端会打印带 token fragment 的浏览器地址，请把它当作前门密码。浏览器为每次
API 请求携带 token，Java 签名密钥和内部凭据不会传给浏览器。远程绑定
（`--hostname 0.0.0.0`）时建议搭配 `--tls-cert` 与 `--tls-key` 开启 HTTPS / WSS，
以加密传输凭据并满足浏览器安全上下文要求。无图形界面时省略 `--open` 手动打开打印的地址
（或传入 `--open-with-auth` 输出带 fragment 的 URL）。

完整界面的 Mobile access / Local Control 配对监听器（`--local-control`）尚未接入
Managed boot，在 `--managed` 下仍会被拒绝。跨设备访问统一页面请直接通过 `--hostname`
与 `--tls-cert`/`--tls-key` 绑定主前门；普通 daemon 继续保留既有 Local Control 行为。

Harness 使用正常的 Qwen 模型配置与 provider 凭据。第一次发送 prompt 前，按
普通 Qwen CLI 流程配置模型。文件和 Shell 默认使用 `default` 审批模式（可通过
`--managed-approval-mode auto-edit` 设为 `auto-edit`），需要审批的操作会在
Managed UI 中等待批准。

支持 Shell 的 Managed 会话还会提供“终端”。浏览器先获取一次性票，再通过
同一个需要认证的本地前门建立连接。这是人用 shell，不是模型工具：获授权的
操作者可以不经逐命令模型审批、以服务器 OS 账户执行任意命令。本地 worker
没有容器隔离，因此此启动器仅供你信任其拥有该账户权限的操作者使用。本地
启动器始终启用终端，无法选择关闭；剩下的本地控制点是谁能访问打印的页面
及其 bearer token，而不是是否启用终端。模型操作的 Shell 审批不等于终端授权。

重启后继续已有 Session 时，可能需要等待原 SQL writer 租约到期（默认 60 秒）。
保留原数据目录，等待后重试；重启进程不会清除所有权。

### 跨工作区委派（默认关闭）

开启前，在默认工作区和每个导入的工作区中分别打开会话，确认各会话的实际工作目录符合预期，并能读取对应项目中的已知文件。如果导入的工作区实际使用了默认根目录，请保持关闭。所有服务端和 Hosted Harness 也必须支持 `cross-workspace-delegation/1`。

仅检查普通会话无法验证委派创建。正式启用前，请在隔离环境中验证服务端：向导入的工作区委派，确认**新建**目标会话从所选项目而非其父目录启动。重放和跟进保留已有目录。

`qwen serve --managed` 会忽略独立服务端的 `QWEN_MANAGED_AGENT_CROSS_WORKSPACE_DELEGATION_ENABLED` 设置。请在启动 Shell 中设置下方的本地托管变量。写入 `.env` 或 `settings.env` 的值不会生效。

```sh
QWEN_MANAGED_LOCAL_CROSS_WORKSPACE_DELEGATION_ENABLED=true qwen serve --managed --managed-only
```

同一前缀也适用于 `qwen serve --managed`、`qwen daemon start --managed` 和 `qwen daemon restart --port <port>`。仅启动环境中的精确值 `true` 生效。要关闭，设为 `false` 或取消设置后重启。已有目标轮次的工作仍可完成。服务端会拒绝新委派和跟进，包括仍在等待目标轮次的重试请求。

符合条件的 LOCAL 工作区公开 Shell 根会话可用 `create_sub_session` 指定另一工作区的 `workspace` ID 和 `prompt`；加上 `sessionId` 可向已有会话发送新一轮请求。EXTERNAL 前台 Shell 不能发起委派。权限和审批检查照常生效，能读取来源会话的人都能看到结果。

### 在同一 LOCAL 工作区中新建工作树委派

默认关闭。服务端与 Hosted Harness 均支持 `same-workspace-worktree-delegation/1` 后，由操作者在 Shell 中显式开启：

```sh
QWEN_MANAGED_LOCAL_SAME_WORKSPACE_WORKTREE_DELEGATION_ENABLED=true qwen serve --managed --managed-only
```

同一前缀也适用于 `qwen serve --managed`、`qwen daemon start --managed` 和 `qwen daemon restart --port <port>`。仅精确的 `true` 生效，不能通过工作区设置、`.env` 或 `settings.env` 开启。取消设置后重启即可关闭。原地更新和回滚沿用最初的决定。此开关不改变跨工作区委派、外部 Shell 或终端权限。

在非 Windows 主机上使用已注册 LOCAL 工作区中符合条件的公开 Shell 根会话。Git 仓库必须位于存储根目录下，不能是根目录本身。以 `{"isolation":"worktree","prompt":"运行测试"}` 调用 `create_sub_session`，发送后即返回。新工作树从已提交的 HEAD 开始，不含未提交更改。不支持从已有私有检出发起、递归委派、续接、堆叠或降级到共享目录。

### 在 Web Shell 中一键更新

在受支持的托管 npm 或标准 standalone CLI 安装形态下，双轨（`qwen serve --managed`）
与纯本地（`qwen serve --managed --managed-only`）均支持直接在 Web Shell 界面检查、
准备并一键原地重启更新（双轨使用侧栏更新按钮与「服务状态」弹窗中的更新行；`--managed-only`
使用纯 Managed 侧栏底部的更新按钮与「本地服务状态」弹窗中的更新行）：

- 点击侧栏**更新**按钮后，启动器会依次优雅停止前门、托管通道、Hosted Harness 与 Java
  控制面，释放数据目录锁，随后通过 `execve` 原地替换为新版本进程（保留 PID、监听端口、
  Bearer Token、可选的 `--save-token` 持久化令牌文件与 MySQL 凭据，并自动剥离
  `--open`、`--reset-local-storage` 等一次性启动参数）。
- 新版本拉起后会自动按 `managed-runtime-manifest.json` 解析/下载匹配的 Java Server JAR；
  仅未固定服务端校验和的构建会在新版尚未发布或离线时回退复用兼容本地缓存（仍需本机
  可用的 Java 21），已固定校验和的发布直接失败。随后执行 H2 升级前备份与 Flyway 迁移，前门重新就绪后
  Web Shell 自动刷新到新版本。
- 支持的 Managed 完整包和内置 Java 的安装无需系统 Java 即可准备更新。若发布清单没有完整包，Qwen 会复制现有的 Java 21，并在激活前校验匹配的服务端 JAR。
- 对符合条件的 `QWEN_MANAGED_LOCAL_RUNTIME_DIR`，可在更新菜单中确认授权，让 Qwen 为该路径使用按版本管理的缓存，不覆盖原目录。重启仍需单独确认。固定版本启动器和不支持的路径仍需手动更新。
- 外部部署网关 `--managed-web-config` 绝不暴露本地更新接口或按钮。

### 使用 `qwen daemon` 管理后台生命周期

如果不想长期占用前台终端，可以直接通过 `qwen daemon` 在后台启动、查看、重启与停止本地
Managed Agent 实例：

```sh
# 后台启动并等待就绪（loopback 默认复用 state.json 中的持久 token）
qwen daemon start --managed --wait

# 指定独立数据目录、部署级默认审批模式以及外接 MySQL 配置
qwen daemon start --managed \
  --managed-data-dir /absolute/private/data \
  --managed-approval-mode auto-edit \
  --managed-db-url 'jdbc:mysql://127.0.0.1:3306/qwen_managed_agent?useSSL=false&allowPublicKeyRetrieval=true' \
  --managed-db-username qwen_managed \
  --managed-db-password-file /absolute/path/mysql.pw \
  --port 4170 \
  --wait

# 查看运行状态（表格标注 [managed-local] / [managed-local:only]，--detail 显示 db=h2|mysql(...)，--json 输出完整非敏感元数据）
qwen daemon status
qwen daemon status --detail
qwen daemon status --json

# 查看或持续跟踪前门、Java 控制面、Hosted Harness 日志
qwen daemon logs --port 4170 --source daemon --follow
qwen daemon logs --port 4170 --source server --lines 100
qwen daemon logs --port 4170 --source harness --follow

# 优雅停止（为前门 + 顺序停止 Harness 与 Java 提供 75 秒优雅停机窗口）
qwen daemon stop --port 4170

# 原地重启（自动回放端口、监听地址、数据目录、审批模式与启动工作区；
# MySQL 实例需通过 --managed-db-*、QWEN_MANAGED_LOCAL_DB_* 或 managed.database 提供与绑定目标一致的配置）
qwen daemon restart --port 4170
```

- **鉴权规则**：在 loopback（`127.0.0.1`、`::1`、`localhost`）下，`qwen daemon start --managed`
  与 `qwen daemon restart` 允许省略 `--token` / `QWEN_SERVER_TOKEN`，自动沿用 `state.json`
  中持久化的 `publicToken`；非 loopback 监听（如 `--hostname 0.0.0.0`）仍强制要求提供
  `--token` 或 `QWEN_SERVER_TOKEN`。启用 `--save-token` 时始终要求提供显式 token。
- **数据库配置与凭据卫生**：`qwen daemon start --managed` 与 `qwen daemon restart` 均支持
  `--managed-db-url`、`--managed-db-username`、`--managed-db-password` 与
  `--managed-db-password-file`（相对路径密码文件按调用方工作目录提前解析；CLI 传入的
  `--managed-db-password` 会通过子进程环境变量 `QWEN_MANAGED_LOCAL_DB_PASSWORD` 传递而不会落入后台子进程命令行，同时在 stderr 给出进程列表可见性警告）。settings 中相对的
  `managed.database.passwordFile` 按后台实例工作目录解析（双轨为主 `--workspace`，`--managed-only` 为调用目录），建议使用绝对路径。宿主环境中的
  `QWEN_MANAGED_LOCAL_DB_*` 继续保留传递给后台子进程，同时剥离父会话与私有归属环境变量。
- **安全守卫**：发现记录仅保存非敏感的 `databaseEngine`、脱敏 `databaseTarget` 与是否设置过密码的非敏感布尔标志，绝不写入
  token、signingKey 或数据库凭据；`daemon start --managed` 在启动子进程前预校验 MySQL 配置，并提前拒绝与已存活实例共用同一规范化数据目录的启动请求；`daemon restart` 在停机前校验
  MySQL 配置、目标一致性、密码保护状态以及只读存储元数据/目录兼容性（缺少配置、目标不匹配、用空密码替换受密码保护的实例、升级前记录仅从磁盘推断出 MySQL 却遗漏密码且未显式选择空密码、记录的数据目录为软链接或非目录、解析出的密码含 NUL 字节、记录元数据损坏或属于 H2 时绝不先停掉健康运行中的实例），同时保持 HTTPS
  拒绝与 `hostedBy` 防自杀重启守卫，且不回放 `--allow-origin` 或 `--channel`（`daemon start`
  暂不支持 `--channel`）；`daemon logs --source server|harness` 严格校验目录归属并拒绝软链接。

## Workspace 与持久数据

私有数据目录默认是 `<Qwen home>/managed-local`，通常为
`~/.qwen/managed-local`。可以覆盖：

```sh
qwen serve --managed --managed-data-dir /absolute/private/data --open
```

目录必须位于所有项目 Git 工作树外（`--managed-data-dir` 支持展开开头的
`~/`），不能是主目录或 Qwen 主目录本身，不能位于 `.git` 元数据目录内，且不得
包含平台路径列表分隔符（POSIX 为 `:`，Windows 为 `;`）。如果主目录本身
（`~/.git`）或非软链接的 `~/.qwen`（`~/.qwen/.git`）存在 Git 元数据（例如
dotfiles 仓库），其下未被 Git 跟踪的数据目录会被放行，并自动写入私有
`.gitignore`（`*`）且通过 `GIT_CEILING_DIRECTORIES` 阻断子目录向上发现仓库；
索引、`HEAD`、任何分支/标签/远程 ref、可达历史或伪 ref 中仍被跟踪的数据
目录（例如 `git reset --hard` 可能恢复的路径）及项目仓库仍会拒绝。仅解除
当前跟踪不会删除可达历史；如果该路径曾被提交过，需要重写历史或更换数据
目录。每次只允许一个启动器
使用，Java 还会持有独占数据库文件锁。私有服务端口和凭据跨重启保持稳定。
私有端口被其他应用占用时会拒绝启动；应使用新的数据目录或停止冲突服务，
不要直接修改持久事实。

启动通过现有幂等 Workspace API 创建应用管理的默认 Workspace 和 OWNER 授权。
使用已有本机项目时，打开“工作区 → 选择已有目录”，浏览或输入绝对路径后添加
文件夹。服务自动授予 OWNER 权限，已有文件保留原处，新任务从所选项目启动。新导入是共享外部目录：独立本机实例可以导入同一项目，无需移交父目录，也不替换已有全局存储标记。父目录继续作为各实例内共享的导航及 worktree 布局边界。也可创建空 Workspace。

双轨模式下，启动目录（以及命令行传入的 `--workspace` 目录）默认仅供 Local 会话使用，不会自动导入
Managed 存储（除非通过 `--channel` 为通道按需绑定该目录）；其他情况下如需在 Managed 侧使用本机项目，请从界面显式选择目录。新导入的实例私有元数据位于 `runtime/imported-projects/<storage ID>/.qwen-managed-storage.json`，应与整个 Managed 数据目录一起保留。已有导入及应用自有存储保留此前的标记契约，不要编辑、删除、stash 或提交这些标记。导入项目的文件位于私有 Managed 数据目录之外，需要单独备份。

共享项目会承担与多个独立终端相同的编辑冲突，需要隔离编辑时使用独立 worktree。新共享导入不支持整存储迁移、物理恢复和独占文件历史 rewind；本实例自身 Runtime 进程的恢复仍可用。不自动转换早期导入。参见[共享项目设计](../design/2026-10-28-managed-local-shared-projects.zh-CN.md)。

Local 会话历史继续使用普通 Qwen 存储，与 Managed 数据目录独立，仅备份 Managed
目录不会包含 Local 会话历史。

请整体保存数据目录，包括 `state.json`、`database/`（H2 模式）、`runtime/`、`worker-home/`
和 `workspaces/`。文件系统备份前先完成或取消活动工作、关闭相关 Session，再
停止应用。原持久 worker 可以在控制面退出后继续存在，需要确认所有 Workspace
写入者已停止。执行结果未知时，离线备份前应先完成现有原所有者恢复流程。
凭据、数据库、worker 历史和 Workspace 身份属于同一次安装，仅恢复部分数据可能
导致恢复接入关闭。启动不会
重建丢失标记或替换损坏凭据，服务诊断日志位于 `logs/`。

## 使用本机或远端 MySQL 数据库（可选）

默认情况下，`qwen serve --managed` 将控制面数据保存在 `<dataDir>/database/managed.mv.db`
的嵌入式 H2 文件库中。如果希望改用已有的本机、Docker、局域网或云上 MySQL 8+
实例，请先准备一个专属空库与账号：

```sql
CREATE DATABASE qwen_managed_agent
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_0900_ai_ci;
CREATE USER 'qwen_managed'@'%' IDENTIFIED BY 'replace-with-strong-password';
GRANT ALL PRIVILEGES ON qwen_managed_agent.* TO 'qwen_managed'@'%';
GRANT SELECT ON performance_schema.user_variables_by_thread TO 'qwen_managed'@'%';
FLUSH PRIVILEGES;
```

然后使用**独立的 `--managed-data-dir`** 启动 `qwen serve --managed`（不要复用此前
用于 H2 或其他 MySQL 库的数据目录）。本机与远端 `jdbc:mysql://`、`jdbc:mysql+srv://`
地址均受支持；Java 控制面依然保持仅监听 `127.0.0.1`、`signed` 认证与私有本地
worker 边界，并自动为连接池应用 `STRICT_TRANS_TABLES`、`READ COMMITTED`、有界
超时与 Connector/J statement cache。

### 配置入口与优先级

优先级为：**CLI 参数 > 专用环境变量 > `~/.qwen/settings.json`（`managed.database`） > 默认嵌入式 H2**。
宿主机上的 `SPRING_DATASOURCE_*` 环境变量继续被启动器清洗，避免其他 Spring 项目的
配置误改本地模式数据库连接。

1. **CLI 参数 + 环境变量（推荐用于临时或脚本启动）**：

   ```sh
   QWEN_MANAGED_LOCAL_DB_PASSWORD='replace-with-strong-password' \
   qwen serve --managed \
     --managed-data-dir ~/.qwen/managed-local-mysql \
     --managed-db-url 'jdbc:mysql://127.0.0.1:3306/qwen_managed_agent?useSSL=false&allowPublicKeyRetrieval=true' \
     --managed-db-username qwen_managed \
     --open
   ```

   也可以通过 `--managed-db-password-file /path/to/mysql.pw`（或环境变量
   `QWEN_MANAGED_LOCAL_DB_PASSWORD_FILE`）从仅属主可读（`chmod 600`）的私有文件
   读取密码。虽然也支持 `--managed-db-password`，但会输出 stderr 警告提示命令行
   参数在进程列表中可见。

2. **专用环境变量**：
   - `QWEN_MANAGED_LOCAL_DB_URL`
   - `QWEN_MANAGED_LOCAL_DB_USERNAME`
   - `QWEN_MANAGED_LOCAL_DB_PASSWORD`（与 `*_FILE` 互斥）
   - `QWEN_MANAGED_LOCAL_DB_PASSWORD_FILE`

3. **用户/系统配置（`~/.qwen/settings.json`）**：

   ```json
   {
     "managed": {
       "database": {
         "url": "jdbc:mysql://127.0.0.1:3306/qwen_managed_agent",
         "username": "qwen_managed",
         "passwordEnv": "MY_MYSQL_PASSWORD"
       }
     }
   }
   ```

   `managed.database` 支持 `url`、`username` 以及三选一互斥的密码字段（`passwordEnv`、
   `passwordFile` 或 `password`）。与 `managed.javaHome` 一样，`managed.database` 仅在
   User/System 作用域生效，写在代码仓库 `.qwen/settings.json` 中的值会被剥离并忽略。

### MySQL 模式边界与备份说明

- **禁止在 JDBC URL 中内嵌凭据**：`userinfo@host` 以及 `user=`/`password=` 查询参数
  会被拒绝，请改用独立的用户名与密码配置项。
- **禁止同一数据目录跨库混用**：`storage-meta.json` 会记录绑定的数据库引擎与脱敏
  目标（`mysql://host:port/database`）。对已用于 H2 的目录切入 MySQL、对已绑定
  MySQL 的目录回退 H2，或在同一 `--managed-data-dir` 下切换不同 MySQL 库都会被
  fail-closed 拒绝，以保证工作区、`state.json` 与持久化 worker 状态一致。
- **备份与 Schema 升级**：Flyway 会在启动时自动初始化空库并执行增量升级（只有当
  所有更新的迁移都标记为兼容时才能降级启动）。MySQL 模式下跳过 H2 升级前文件快照；
  请配合 `mysqldump` 备份 MySQL 库以及对应的 Managed 数据目录。
- **不含 H2 → MySQL 自动迁移**：原有 H2 数据仍保留在各自数据目录中不受影响；
  MySQL 模式从专属空库与独立数据目录起步。

macOS 支持原生 worker 和同一次系统启动内的持久接管。本地启动器仍禁用可信
整机重启恢复。未知工具结果沿用原所有者恢复规则，不会盲目重放。此模式不增加
登录时自动启动或阻止笔记本睡眠的功能。

## 构建发行包

以下命令面向发行构建者，最终用户不需要执行。使用 Node 22+、Java 21、Maven
3.8.9+ 从同一份源码构建 CLI 和 Java 服务：

```sh
corepack pnpm install --frozen-lockfile
npm run build
npm run typecheck
npm run bundle
npm run prepare:package
mvn -f packages/sdk-java/qwencode/pom.xml -DskipTests -Dgpg.skip=true install
mvn -f packages/managed-agent-server/pom.xml verify
npm run package:managed-runtime -- \
  --target darwin-arm64 \
  --server-jar packages/managed-agent-server/server-local/target/qwen-managed-agent-server-local-0.1.0-alpha-exec.jar \
  --jre-home /verified/java-21-home \
  --out-dir /output/managed-runtime
```

runtime 构建器只要求匹配的服务 JAR、Java runtime 和本 checkout 中的 CLI 版本，
不依赖编译好的 CLI 资源或 Node archive。默认输出到
`packages/managed-agent-server/server/target/managed-runtime`，位于 CLI 的 `dist/` 资源树
之外。输出 runtime archive 及单独的 `.sha256`
文件。普通 CLI 独立构建和发行。

构建轻量 runtime 时，使用相同的服务 JAR，以 `--without-jre` 替代 `--jre-home`：

```sh
npm run package:managed-runtime -- \
  --target darwin-arm64 \
  --server-jar packages/managed-agent-server/server-local/target/qwen-managed-agent-server-local-0.1.0-alpha-exec.jar \
  --without-jre \
  --out-dir /output/managed-runtime
```

输出 `qwen-code-managed-runtime-lite-darwin-arm64.tar.gz` 及其校验和，轻量构建器不
需要 Java 输入。也可构建可选的完整发行包：

```sh
npm run package:standalone -- \
  --target darwin-arm64 \
  --node-archive /verified/node-v22-darwin-arm64.tar.gz \
  --managed-server-jar packages/managed-agent-server/server-local/target/qwen-managed-agent-server-local-0.1.0-alpha-exec.jar \
  --managed-jre-home /verified/java-21-home \
  --out-dir /output/managed-local
```

传入完整解压的 runtime home，包含 `bin/java`、`lib/modules`、`release` 和
`legal/`。macOS JRE 可能将它放在 `Contents/Home`。构建器检查 Java 主版本、
操作系统与架构，保留许可证，在 payload manifest 记录服务 SHA-256、CLI 版本和
固定的运行时版本。完整 standalone 使用 `lib/managed-runtime/` 并输出 `SHA256SUMS`。
构建前应校验 runtime 输入的发行方校验和。拒绝 Windows 和 Bun Managed 执行，
启动器要求 Node 22+。

需要显式选择 runtime 位置时，可设置
`QWEN_MANAGED_LOCAL_RUNTIME_DIR=/absolute/managed-runtime`，让本地 CLI 使用
直接包含 `manifest.json`、`server.jar`（带 Java 版还有 `jre/`）的目录。它优先于相邻 payload 和
Qwen home 下的版本化安装。存在相邻 payload 时，它优先于 Qwen home 安装。
选中的 payload 无效或不完整时不会改用另一份。显式选中的 payload 缺失，或运行时
目标版本、平台、Java 主版本、服务校验和不匹配时，都会在启动子进程前失败；
但已授权的显式路径在原运维目录不可用时仍可从其绑定的版本缓存冷启动。仅默认
缓存缺失会触发 JAR 安装；已有损坏 payload 不会被替换。应用启动时绝不执行 Maven。

## 发布首次使用的 JAR

`Release Managed server runtime` workflow 从已公开的 CLI release tag 构建，使用
相同源码修订的 SDK 和服务。手动运行必须从 `main` 发起，默认是 dry-run。它验证
CLI 和 Java 模块，构建 `central-release` profile，并将 JAR 与校验文件保留为
workflow artifact，不修改公开仓库。workflow 优先选择 `-exec.jar` 构建产物，
对旧 tag 回退到主 JAR；公开的版本化 JAR 名称保持不变。

验证 dry-run 后，发行运维可通过受保护的 `production-release` environment，用
相同 tag 和 `dry_run=false` 运行。workflow 将服务制品版本设为 CLI 版本，
将验证后的可执行 JAR 及其 `.sha256` 分发到该 GitHub Release 和现有的版本化 OSS
镜像，再将两个公开下载渠道的制品与暂存字节核对。已有产物逐字节比较，绝不
用不同内容替换。公开的 CLI release 事件也会自动运行该 workflow。

runtime 分发需要现有 OSS 上传凭据和 GitHub release 权限，无需 Central 发布凭据或
GPG 私钥，不探测服务坐标在 Central 上是否存在，不向 Central 发布或等待其完成。
Maven 仍负责构建和完整验证 SDK 与服务，正常依赖解析保持不变。
需要签名发布 Maven 制品时，可独立使用现有 `central-release`
profile；该操作不阻塞 runtime 交付。

CLI 从 OSS/GitHub 下载，不从 Maven Central 下载，也不要求用户单独解析 SDK：
可执行服务 JAR 包含其 Java 依赖。发布固定的运行时版本对应产物必须已存在，首次下载
才能成功；后续 CLI release 可以复用该版本及其已发布产物。本 PR 的本地验证不会
发布这些产物，也不会绕过生产发行环境。

所有权边界和验收条件见双语[设计文档](../design/2026-10-20-managed-local-serve.zh-CN.md)、[纯 Managed 本地模式设计文档](../design/2026-12-18-managed-local-managed-only.zh-CN.md)与[Web Shell 一键更新设计文档](../design/2026-12-22-managed-local-web-update.zh-CN.md)，
面向运维的 MySQL 部署见 [Java 服务参考](../../packages/managed-agent-server/README.md)。
