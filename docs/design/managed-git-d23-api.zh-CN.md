# D23：托管 Git HTTP 准入

[English](managed-git-d23-api.md) | [简体中文](managed-git-d23-api.zh-CN.md)

## 状态与范围

D23 增加 HTTP 准入。父版提供 `read`（含 `capabilities`）与 G6 `inspect`，均不授予写权限。不改执行、授权、Worker 接线、存储结构或界面。

创建工作区和重放回执时，显示名称最多允许 128 个 Unicode 码点，包括 `cloneStart` 提供的名称。写入操作日志时，`stage` 和 `unstage` 的文件路径与 HTTP 层一样，最多允许 1,024 个 Unicode 码点。原有 Git 读取协议仍以 1,024 个 UTF-16 代码单元为上限。

## 请求与响应边界

保持 `ManagedWorkspaceGitController.read` 不变，包括其原有 Spring `@RequestBody` 绑定（严格解析只用于 inspect、mutate 和 clone）。inspect、mutate 和 clone 要求可信调用者，响应禁止缓存。请求体用严格 UTF-8 解码（`CodingErrorAction.REPORT`），把 UTF-16/UTF-32 编码和畸形字节按 400 拒绝，至多忽略一个前导 UTF-8 BOM。映射不设 `consumes`：文档请求仍用 `application/json`，不设 `consumes` 既保留 G6 的 vendor JSON 客户端，也避免在检查调用者之前先返回未声明的 415。拒绝超过 2 MiB 的请求体、重复键、尾随 JSON、未知字段、混合定位和路由不匹配的操作。只回显校验通过的请求 ID。

- `changes` 和 `patch` 只交给 `WorkspaceGitInspector`，仅针对 READY LOCAL Session 工作树。仅 patch 另带 `snapshot`；服务端派生 `baseCommit` 和 `scopeVersion`。保留旧快照冲突、完整序列化响应 2 MiB 上限，不回退父仓。
- `preview`、`refs` 接受 Session 或 Workspace 加规范相对目录（长度上限 1,024 个 Unicode 码点，交由 `WorkspaceFileStore.Locator` 统一校验）。写请求要求同样的定位、请求 ID、目标、预期 HEAD，以及预览 ID（stage/unstage 要求文件版本，commit 要求身份和消息）或引用版本（分支和远端操作）。文件路径拒绝 U+FFFD 并遵循索引引擎的路径规则，身份姓名遵循其首尾字符规则。所有 `maxLength` 长度上限（`cwdRelative`、名称、消息、文件路径）按 Unicode 码点计，与 JSON Schema 一致。
- 克隆启动接受单段目录名（不能为 `.`、`..`、`.git`，不含 `/` 或 `\`，首尾无空白或点）和符合共享正则的匿名 GitHub HTTPS URL；契约描述引用 Worker 的 `gitClone` 操作信号而非未发布的 `workspaceGitClone` 名称。状态、取消、重试要求作业 ID。除状态外均要求请求 ID。不接受客户端指定凭据或调用者。结果将状态和取消绑定到请求作业 ID，`ahead`/`behind` 上限为 JS 安全整数。`refs` 的远端读名按引用引擎输出接受最长 254 字符的点号名（不含 `..`），远端写操作仍用严格名。`refs` 如实列出通过安全过滤的全部 git 分支名，即使某些名称超出较保守的 `createBranch`/`switchBranch` 写语法；`WORKSPACE_GIT_CLONE` 归入 `MANAGED_ONLY_NOT_A_GAP`，避免把 `git_workspace_clone` 宣称为已提供，`WORKSPACE_GIT_MUTATE` 则归入 `MANAGED_ONLY_REPORTED`。

没有授权实现时，所有新操作返回 409 `workspace_git_unsupported`，不派发。后续处理器须独立检查授权及各操作能力，不从发现结果推断权限。处理器须从 HTTP 请求投影出引擎字段（引擎会拒绝 `sessionId`、`requestId` 等 HTTP 专有字段），并在 `preview`/`refs` 结果 data 中补上 HTTP 绑定摘要 `target`（原始 worker 不输出 `target`）。

## 契约与验收

`mutate` 和 `clone` 标为 `partial`（仍有实现工作）而非 `implemented`；Web Shell 生成器只剔除 `planned`，因此标为 `partial` 而非 `implemented` 不会把这些路由从生成的客户端类型中剔除。`inspect` 因 `changes`/`patch` 已有实现而保持 `implemented`，其描述明确写明未部署命令支持时 `preview`/`refs` 返回 409 `workspace_git_unsupported`。OpenAPI、`SurfaceRegistry`、准入探针、托管路由摘要、`capability-parity.ts` 和 Web Shell 生成类型须一起交付。在 [D27 布局](managed-openapi-layout.zh-CN.md) 上从 `1.184.1` 升至 `1.184.3`。UTF-8 字节数须小于 1,048,576。拒绝重复键，将整篇契约与父版加预期 Git 增量比较。不改共享响应及原有读取结构。分支写 `name`、`cloneStart` 的 `url` 与 `name` 在 schema 与 Java 中共享同一正则；规范 `cwdRelative`（每个 `cwdRelative` 描述均已写明）与非空白 commit 消息仍由服务端拒绝 400 兜底。`identity.name` 与 commit `message` 的描述写明其服务端兜底规则，`identity.name`、`message`、`files[].path` 与 `cloneStart.name` 的描述均明确长度上限按 Unicode 码点计（与已发布的 worker zod 4.6.6 `.max` 一致——后者按 `codePointLength` 计码点而非 UTF-16 单元）。`refs` 的分支名与 upstream 在结果校验中拒绝控制/双向格式字符（`UNSAFE`，命中整包返回 503 而不静默剔除）并在 schema 中拒绝纯空白，但不收窄普通 git 分支字符集。

序列化前校验操作、版本及封闭的结果字段。状态和取消必须匹配请求的作业，重试可返回后继作业。仅成功时可披露 Workspace ID。结果不合法时返回 503，不转发原始内容。

用合法探针区分缺少调用者（401）、不可见 Session（404）及不支持的命令（409）。测试非法输入（400）、未派发、ID 回显、转义后响应边界、读取发现、路由对齐和生成类型无漂移。在堆叠基线上本地验证 Java 套件、Checkstyle 与 SpotBugs，并用回环 Tomcat 真实 HTTP、签名认证、H2 和真实 Git 工作树验证。
