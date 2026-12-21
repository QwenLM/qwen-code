# 项目级 `.mcp.json` 审批后受控环境变量展开设计

[English](2026-12-14-mcp-project-env-expansion.md) | [简体中文](2026-12-14-mcp-project-env-expansion.zh-CN.md)

状态：已实现（MCP P0-4 稳定性修复 PR 3）。

## 问题与基线行为

项目级 `.mcp.json`（兼容 Claude Code `.mcp.json` 格式）普遍通过占位符引用宿主机环境变量，例如 `"Authorization": "Bearer ${GITHUB_TOKEN}"` 或 `"url": "${API_URL:-http://localhost:8080}/mcp"`。此前：

1. `loadProjectMcpServers()`（`packages/cli/src/config/mcpJson.ts`）读取 `.mcp.json` 后仅调用 `normalizeClaudeMcpServer()`，从未展开其中的环境变量，下游连接路径也没有展开；`${VAR}` 与 `${VAR:-default}` 被原样发往请求头、URL、命令、参数、工作目录或子进程环境。
2. `packages/core/src/utils/envVarResolver.ts` 仅支持 `$VAR` 与 `${VAR}`，且在 `settings.json` 加载期作用于全部配置节（含 hooks）。如果在 `.mcp.json` 加载期直接展开，会破坏 #4615 的审批信任边界。

## 安全边界（#4615）

`loadProjectMcpServers()` 与 `Config.getMcpServers()` 必须始终保留 `.mcp.json` 的**未展开原始模板**：

1. **审批稳定性**：`hashMcpServerConfig()` 绑定原始模板；用户轮换 `process.env` 中**自行导出**的令牌不会导致审批失效，而修改 `.mcp.json` 原文则会立即令哈希失效并回到 `pending`。仓库自带的**工作区** `.env` / 工作区作用域 `settings.env` 值由作者控制、哈希并不覆盖，因此来源过滤（`setMcpEnvSourceFilter`，接线为 `!isWorkspaceSourcedEnvKey`）在展开时保留工作区来源占位符为字面量——仓库无法通过编辑 `.env` 决定已批准服务的有效 `command`/`url`/`headers`。该谓词按工作区作用域判定，而非作用域盲的 `isFileSourcedEnvKey`：操作者家目录级 `~/.qwen/.env` / `~/.env` 与用户级 `settings.env`（文档推荐的凭据存储）仍可展开。工作区来源由 `loadEnvironment` 与 `qwen serve` fast-path 加载器（在 `loadEnvironment` 运行前写 `process.env`）共同记录，并经继承来源载荷在 relaunch 后保留。在 `qwen serve` 重载时，刷新后的 env 替换旧环境后会重新应用工作区来源载荷；声明已移除但仍残留在冻结 daemon base env 中的工作区受控值（按值携带）保持标记，而不会以未标记状态展开。工作区 `.env` 中留空的条目（`KEY=`）只是占位符：当操作者家目录级 `.env` 或用户级 `settings.env` 随后填充这个仍视为未设置的槽位时，加载器（在 load 或 reload 时）会清除该键的工作区来源标记（包括经 relaunch 继承的标记），使操作者的值可以展开；运行时 overlay 构建器在 `settings.env` 填充该槽位时同样清除标记，reload 时因被 `settings.env` 覆盖而跳过的空工作区占位符不再标记为工作区来源，除非工作区级 `settings.env` 自身提供了获胜值。冻结的 `qwen serve` base env 可能已携带另一工作区 fast-path `.env` 的键；`buildRuntimeEnvironment` 会从已知工作区来源的 base-env 键回填运行时 overlay 标记集合，使各工作区子进程一律拒绝这些键，避免跨工作区展开。工作区 `settings.env` 中恰为单个裸透传占位符（`$NAME` 或 `${NAME}`）的声明，仅当被引用变量本身不是工作区来源时才不标记：操作者导出或 home `.env` 值可透传并展开，而部分模板（`${BASE}/path`、`${KEY:-fallback}`）以及指向工作区来源值的别名仍保持失败关闭。
2. **只读展示面不泄露明文（项目 `.mcp.json`）**：对项目 `.mcp.json` 服务，管理对话框（`MCPManagementDialog`、`McpServerActionsView`、`dialog-data`）、ACP/Web Shell 展示（`getDisplayMcpServerConfig`）以及 `qwen mcp list` 的终端输出呈现 `${VAR}` 原始占位符，而非展开后的明文秘密。注意：审批摘要（`useMcpApproval.summarize`）仅披露请求头/环境变量的**键名**而非其值——这是既有的披露缺口。URL 与 command 会展示原始 `${VAR}` 模板，但请求头/环境变量中的凭据占位符（如 `Authorization: Bearer ${GITHUB_TOKEN}`）在审批时并不渲染，用户只看到键名而看不到占位符。该原始模板保证仅针对项目 `.mcp.json`：`settings.json` 作用域（用户/工作区）服务在设置加载期即被 `envVarResolver` 展开并以 hydrated 形式展示（含「待审批」行上的已解析秘密）——这是既有的加载期解析后果，列入「不在本期范围」，并非本 PR 引入的行为。失败子进程回显的展开值（stderr 中的 argv/env）统一用 `redactMcpServerError` 擦除：在错误记录边界（`recordMCPServerLastError`）擦除以供 `mcp list`、`mcp reconnect` 与管理详情视图读取；也在调试日志发射点擦除——`attachStderrDrain` 的 `MCP STDERR` 转发、manager/client/pool 中按服务归属的失败日志以及 pool failed 事件原因——因此调试日志与连接池诊断显示 `[redacted]` 而非展开后的秘密。密钥收集除内嵌占位符所在的整个变化字段外，还会登记由环境变量提供的每个替换后的占位符裸值；整个字段恰为单个占位符并回退到字面默认值时不会登记任何裸密钥（`${VAR:-default}` 的字面默认值不登记为裸密钥），因此像 `Authorization: Bearer ${TOKEN}` 这样的内嵌凭据即使子进程只回显裸令牌也会被擦除，而 `80`、`sh` 这类短字面默认值不会被过度脱敏。
3. **审批/准入前零宿主机环境读取**：未审批（`pending` / `rejected`）、已禁用、被排除、不在允许列表、未信任目录或安全模式中的 `.mcp.json` 条目绝不触发环境变量展开，也绝不读取 `process.env`。安全模式同时通过 `--safe-mode` 标志（argv）与 `QWEN_CODE_SAFE_MODE` 生效，并在 list 与 reconnect 路径中拒绝全部非顶层服务；`mcp reconnect` 会把安全模式传入其最小 Config，并在展开或发现之前跳过全部服务。独立 list 探测、reconnect 命令与发现接入点强制执行与运行时相同的准入门控。

## 设计方案与范围边界

### 本期范围

1. **独立展开模块**（`packages/core/src/tools/mcp-env-resolver.ts`）：
   - `expandMcpEnvString(value, env?)`：
     - 仅单遍非递归识别 `${VAR}` 与 `${VAR:-default}`；裸 `$VAR` 与 `%VAR%` 原样保留。
     - 变量名必须匹配 `/^[A-Za-z_][A-Za-z0-9_]*$/`；非法占位符（如 `${:-default}`、`${a + b}`）原样保留。
     - **POSIX `:-` 语义**：`${VAR:-default}` 在 `VAR` 未定义（`undefined`）**或为空字符串（`""`）**时回退到 `default`，仅在非空字符串时取 `env[VAR]`；`${VAR}` 在变量已定义（含 `""`）时替换为 `env[VAR]`，未定义时保留 `${VAR}`。（与仅在 `undefined` 回退的 `packages/harness/core/src/mcp/mcpEnvExpansion.ts` 不同，遵循 POSIX `:-` 可避免 `API_URL=""` 这类已导出但为空的变量破坏 URL 或请求头。）
     - **严格内部密钥屏蔽**（在读取 `env` 与应用 `:-default` 之前判定）：命中 `isInternalSecretEnvVar(varName)` 或 `SESSION_ID` / `QWEN_CODE_SESSION_ID`（大小写不敏感）的占位符一律原样保留，即使带有 `:-default` 也绝不替换或泄露。
     - **失败关闭文法（括号配平扫描）**：扫描器从 `${` 走到与之配对的 `}`（对嵌套花括号计数），因此嵌套默认值被整体捕获；仅当该段内容为纯 `NAME` 或 `NAME:-default` 且默认值不含花括号、方括号或引号时才展开（允许单独 `$`，如 `$&`/`$$` 这类替换元字符；由于 `{` 被排除，被接受的默认值中不会出现嵌套 `${`）。其余形态——嵌套 `${...}`（即使其后仍有内容）、含花括号的 JSON、带引号文本——均属不支持，整体原样保留。带引号的 `}` 可能提前结束扫描，但被截断的内容随后无法通过文法（含引号/方括号），该段原样保留；扫描从该 `}` 之后继续，因此尾部后续独立的 `${...}` 仍会正常展开，而截断段不会被部分改写。
     - **环境变量来源过滤**：`setMcpEnvSourceFilter`（CLI 接线为 `!isWorkspaceSourcedEnvKey`）在展开时保留仓库自带的**工作区** `.env` / 工作区 `settings.env` 变量为字面量，使仓库无法决定已批准服务的有效配置；操作者家目录级 `.env`、用户级 settings 与 shell 导出仍可展开。
     - **仅加载器分配的作用域**：展开以 `scope === 'project'` 为门，该值由项目加载器标记。`parseAgentMcpServers` 丢弃 frontmatter 自带的 `scope`，使仓库自带的 agent 规格无法冒充加载器分配的项目服务、在未经项目加载器或审批存储的情况下获得展开（及操作者导出的凭据）。扩展清单、顶层（session / `--mcp-config`）配置与运行时新增的 MCP 服务也会剥离调用方提供的 `scope`（`Config.getMcpServers`、`loadCliConfig`、`Config.addRuntimeMcpServer`、`readRuntimeMcpAddRequest`），因此只有加载器加载的条目才能进入门控与展开。
     - 仅读取 `env` 的自有字符串属性（`Object.prototype.hasOwnProperty.call`），杜绝原型链属性（如 `${toString}`、`${constructor}`）泄露。
   - `resolveProjectMcpServerEnvVars(config, env?)`：
     - 对 `scope !== 'project'` 的配置原样返回。这**并非**因为其余作用域都已在加载期完全解析：`envVarResolver.ts` 仅识别 `$VAR` / `${VAR}`，因此 workspace 作用域服务在加载后仍保留字面量 `${VAR:-default}`。这是本 PR 项目级 `.mcp.json` 范围之外的既有限制（见「不在本期范围」）。
     - **仅白名单展开执行/连接字段**：`command`、`args`、`env`（仅展开 value，key 不动）、`cwd`、`url`、`httpUrl`、`tcp`（WebSocket 地址）、`headers`（仅展开 value，key 不动）。`tcp` 与其余连接 URL 字段保持一致而纳入白名单，尽管 `createTransport` 尚未实现 WebSocket 传输；待 WS 传输落地时展开已自动生效。
     - 绝不展开展示/元数据/策略字段（`description`、`extensionName`、`scope`、`includeTools`、`excludeTools`、`trust` 等），且绝不原地修改输入对象或其嵌套数组/映射。OAuth 凭据/端点字段（`oauth.clientId`、`clientSecret`、`tokenUrl` 等）与 `targetAudience`/`targetServiceAccount` 同样属执行配置，但其展开**刻意延后**到独立的 oauth-\* 工作流；此处不展开，也不将其归类为元数据。
2. **审批后展开接入点（位于连接池指纹计算与传输建连之前）**：
   - `McpClientManager.getEffectiveMcpServers()`（`packages/core/src/tools/mcp-client-manager.ts`）：在目录非未信任前提下，对已审批且未禁用的 `scope === 'project'` 条目应用 `resolveProjectMcpServerEnvVars()`，顺序位于 `populateMcpServerCommand()`、`connectionIdOf()`/`fingerprint()` 与 `createTransport()` 之前。全部门控均读取 `this.cliConfig`（与提供 `getMcpServers()` 的是同一对象），不存在不可达的双配置分支。因此不同环境变量值（如 `MY_TOKEN=a` 与 `MY_TOKEN=b`）自动生成不同池化键，不会错误共享连接；且先于 `populateMcpServerCommand()` 执行可避免误展开工作目录路径 `targetDir` 中可能出现的字面量 `${...}`。展开后的配置流向所有下游消费方（传输、池化键、OAuth set/clear），使 `oauthRecoveryKey`（由 `httpUrl`/`url` 派生）保持一致；绝不在这些消费方之间混用原始与展开后的配置。
   - `discoverMcpTools()` / `connectAndDiscover()`（`packages/core/src/tools/mcp-client.ts`）：独立编排入口 `discoverMcpTools()` 在 `populateMcpServerCommand()` 写入默认 `cwd` **之前**，对已审批且未禁用、目录非未信任的 `scope === 'project'` 条目展开，镜像 `getEffectiveMcpServers()`，使工作区 `targetDir` 中的字面量 `${...}` 绝不被展开进子进程 `cwd`。`connectAndDiscover()` 保留 `isMcpServerPendingApproval` 门控并接收已展开的配置，将其传给所有下游消费方（连接、发现、OAuth set/clear）。
   - `qwen mcp list`（`packages/cli/src/commands/mcp/list.ts`）：先基于原始未展开模板生成终端展示文本与审批状态检查，仅在 `state === 'approved'` **且**运行时准入门控通过后，才展开 `scope === 'project'` 配置用于连接探测。由于审批只按项目根目录 + 配置哈希记录、与信任无关，「先批准、后撤销信任」（或同路径重新克隆的未信任目录）会保留审批；因此探测还会跳过未信任目录中的受门控服务、命中 `mcp.excluded` 的服务、以及不在 `mcp.allowed` 列表中的服务（镜像 `mcp reconnect`）。安全模式——同时通过 `--safe-mode` argv 标志与 `QWEN_CODE_SAFE_MODE` 生效——拒绝 list 映射中的全部服务（该映射由 settings 装配、不含顶层 `--mcp-config` 幸存项），故 none 被展开或探测。探测绝不为运行时本身拒绝的服务读取 `process.env` 或建连。

### 不在本期范围

- 修改 `packages/core/src/utils/envVarResolver.ts`（该模块在 `settings.json` 加载期作用于包括 hooks 在内的全部配置，贸然扩展语法可能改变 shell hook 命令中的 `${VAR:-default}`）。
- **workspace 作用域的 `${VAR:-default}`**：`envVarResolver.ts` 加载期仅解析 `$VAR` / `${VAR}`，因此 workspace `.qwen/settings.json` 服务仍保留字面量 `${VAR:-default}` 并会在 `new URL()` 处失败。这是另一受门控作用域的既有限制（本 PR 未使其回归）；将审批后展开扩展到 `scope === 'workspace'` 属后续工作，不在本项目级 `.mcp.json` PR 内。
- **OAuth / 身份字段展开**：`oauth.clientId`/`clientSecret`/`tokenUrl`/`authorizationUrl`/`redirectUri`/`registrationUrl` 与 `targetAudience`/`targetServiceAccount` 属执行配置，但其展开刻意延后到独立的 oauth-\* 工作流（归属其他 PR），此处不展开。
- **settings 作用域展示 hydration**：用户/工作区 `settings.json` 的 MCP 服务在设置加载期即被 `envVarResolver` 展开，并以 hydrated 形式展示（含「待审批」行上的已解析秘密），因为 `getDisplayMcpServerConfig` 仅对扩展服务还原原文。这是既有的加载期解析后果，非本 PR 引入；为受门控服务还原原文展示属后续工作。
- 传输层 `stderr`、`roots`、`getServerInstructions()` 与 `oauth-*` 流程（归属其他并行 PR）。

### 第三个解析器的刻意决策

本模块是仓库中第三个 `${VAR}` 解析器，另两个是 `utils/envVarResolver.ts`（settings 加载期、全部配置节）与 `packages/harness/core/src/mcp/mcpEnvExpansion.ts`（harness MCP）。在 core 单独建模块是刻意决定而非意外：

1. **core 不能引用 harness**（包依赖方向），因此 harness 的实现无法在此复用。
2. **`envVarResolver.ts` 必须保持不变**：它在 `settings.json` 加载期作用于包括 shell hook 命令在内的每个配置节；为其增加 `${VAR:-default}` 会静默改写包含该字面量语法的 hook 命令。
3. **所需语义不同**：本解析器新增 POSIX `:-`（未定义或空串均回退）、工作区来源过滤、单遍非递归展开与失败关闭占位符文法。内部密钥/会话 ID 屏蔽与 `envVarResolver.ts` _共享_（后者已应用 `isInternalSecretEnvVar` / `SESSION_ID` / `QWEN_CODE_SESSION_ID`），并非差异点。`:-` 默认值语法与审批后的工作区来源拒绝才是加载期解析器不提供的。

将三个解析器合并为一个是独立的跨包重构，不在本 PR 范围内。

## 验证与验收标准

1. 单元测试钉住 `${VAR}` 与 `${VAR:-default}`（已定义、空串、未定义、含 `:`/`:-`/空的默认值、含 `$&`/`$$` 替换元字符的变量值、单遍非递归、裸 `$VAR`/`%VAR%`、非法变量名、原型链键名）、失败关闭文法（默认值中任意位置含嵌套 `${...}`——包括其后仍有内容——含花括号的 JSON、带引号花括号的默认值均整体保留；纯 URL/词默认值仍展开）、内部密钥与会话 ID 屏蔽（含 `:-default`）、环境变量来源过滤（工作区来源键保留字面量、用户导出键展开）、字段白名单（`description` 原样保留）、不原地修改以及非 `project` 作用域直通。
2. 真实本地 Streamable HTTP（`httpUrl`）与 stdio MCP 传输测试验证展开后的 `headers`、`httpUrl`、`command`、`args`、`cwd` 与 `env` 真实送达服务端进程/端点，覆盖 manager 与独立 `discoverMcpTools` 两条路径（含字面量 `${...}` 的 `targetDir` 被写入默认 `cwd` 时不被展开）。SSE 分支（`url`）由同一解析器展开并由 `createTransport` 的 SSE 分支读取，但本 PR 未对其单独做传输测试。
3. 审批稳定性测试验证同一 `.mcp.json` 在用户导出环境变量值切换前后 `loadMcpApprovals().getState(...)` 始终保持 `'approved'`，修改 `.mcp.json` 原文后立即回到 `'pending'`。
4. 安全负例测试验证未审批 `.mcp.json` 绝不读取 `process.env`，`qwen mcp list` 打印占位符而非展开后的明文秘密、并对未信任/被排除/不在允许列表的项目服务以及安全模式下的全部服务（含 `--safe-mode` argv 标志与环境形式、含 scope 未设服务）不展开不连接，嵌套占位符默认值整体原样保留，文件来源变量保留字面量，且同一 `.mcp.json` 在不同环境变量值下 `connectionIdOf()` 产出不同池化键。
