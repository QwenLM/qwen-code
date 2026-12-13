# 项目级 `.mcp.json` 审批后受控环境变量展开设计

[English](2026-12-14-mcp-project-env-expansion.md) | [简体中文](2026-12-14-mcp-project-env-expansion.zh-CN.md)

状态：已实现（MCP P0-4 稳定性修复 PR 3）。

## 问题与基线行为

项目级 `.mcp.json`（兼容 Claude Code `.mcp.json` 格式）普遍通过占位符引用宿主机环境变量，例如 `"Authorization": "Bearer ${GITHUB_TOKEN}"` 或 `"url": "${API_URL:-http://localhost:8080}/mcp"`。此前：

1. `loadProjectMcpServers()`（`packages/cli/src/config/mcpJson.ts`）读取 `.mcp.json` 后仅调用 `normalizeClaudeMcpServer()`，从未展开其中的环境变量，下游连接路径也没有展开；`${VAR}` 与 `${VAR:-default}` 被原样发往请求头、URL、命令、参数、工作目录或子进程环境。
2. `packages/core/src/utils/envVarResolver.ts` 仅支持 `$VAR` 与 `${VAR}`，且在 `settings.json` 加载期作用于全部配置节（含 hooks）。如果在 `.mcp.json` 加载期直接展开，会破坏 #4615 的审批信任边界。

## 安全边界（#4615）

`loadProjectMcpServers()` 与 `Config.getMcpServers()` 必须始终保留 `.mcp.json` 的**未展开原始模板**：

1. **审批稳定性**：`hashMcpServerConfig()` 绑定原始模板；用户轮换 `process.env` 中的令牌不会导致审批失效，而修改 `.mcp.json` 原文则会立即令哈希失效并回到 `pending`。
2. **只读展示面不泄露明文**：审批弹窗（`useMcpApproval`）、管理对话框（`MCPManagementDialog`、`McpServerActionsView`、`dialog-data`）、ACP/Web Shell 展示（`getDisplayMcpServerConfig`）以及 `qwen mcp list` 的终端输出全部呈现 `${VAR}` 原始占位符，而非展开后的明文秘密。
3. **审批前零宿主机环境读取**：未审批（`pending` / `rejected`）、已禁用或未信任目录中的 `.mcp.json` 条目绝不触发环境变量展开，也绝不读取 `process.env`。

## 设计方案与范围边界

### 本期范围

1. **独立展开模块**（`packages/core/src/tools/mcp-env-resolver.ts`）：
   - `expandMcpEnvString(value, env?)`：
     - 仅单遍非递归识别 `${VAR}` 与 `${VAR:-default}`；裸 `$VAR` 与 `%VAR%` 原样保留。
     - 变量名必须匹配 `/^[A-Za-z_][A-Za-z0-9_]*$/`；非法占位符（如 `${:-default}`、`${a + b}`）原样保留。
     - **POSIX `:-` 语义**：`${VAR:-default}` 在 `VAR` 未定义（`undefined`）**或为空字符串（`""`）**时回退到 `default`，仅在非空字符串时取 `env[VAR]`；`${VAR}` 在变量已定义（含 `""`）时替换为 `env[VAR]`，未定义时保留 `${VAR}`。（与仅在 `undefined` 回退的 `packages/harness/core/src/mcp/mcpEnvExpansion.ts` 不同，遵循 POSIX `:-` 可避免 `API_URL=""` 这类已导出但为空的变量破坏 URL 或请求头。）
     - **严格内部密钥屏蔽**（在读取 `env` 与应用 `:-default` 之前判定）：命中 `isInternalSecretEnvVar(varName)` 或 `SESSION_ID` / `QWEN_CODE_SESSION_ID`（大小写不敏感）的占位符一律原样保留，即使带有 `:-default` 也绝不替换或泄露。
     - 仅读取 `env` 的自有字符串属性（`Object.prototype.hasOwnProperty.call`），杜绝原型链属性（如 `${toString}`、`${constructor}`）泄露。
   - `resolveProjectMcpServerEnvVars(config, env?)`：
     - 对 `scope !== 'project'` 的配置原样返回（`settings.json` 各作用域已在加载期处理，避免二次展开）。
     - **仅白名单展开执行/连接字段**：`command`、`args`、`env`（仅展开 value，key 不动）、`cwd`、`url`、`httpUrl`、`headers`（仅展开 value，key 不动）。
     - 绝不展开展示/元数据/策略字段（`description`、`extensionName`、`scope`、`includeTools`、`excludeTools`、`oauth`、`trust` 等），且绝不原地修改输入对象或其嵌套数组/映射。
2. **审批后展开接入点（位于连接池指纹计算与传输建连之前）**：
   - `McpClientManager.getEffectiveMcpServers()`（`packages/core/src/tools/mcp-client-manager.ts`）：在目录非未信任前提下，对已审批且未禁用的 `scope === 'project'` 条目应用 `resolveProjectMcpServerEnvVars()`，顺序位于 `populateMcpServerCommand()`、`connectionIdOf()`/`fingerprint()` 与 `createTransport()` 之前。因此不同环境变量值（如 `MY_TOKEN=a` 与 `MY_TOKEN=b`）自动生成不同池化键，不会错误共享连接；且先于 `populateMcpServerCommand()` 执行可避免误展开工作目录路径 `targetDir` 中可能出现的字面量 `${...}`。
   - `connectAndDiscover()`（`packages/core/src/tools/mcp-client.ts`）：在入口先执行 `cliConfig.isMcpServerPendingApproval?.(mcpServerName)` 门控（未审批直接返回），再对目录非未信任的 `scope === 'project'` 条目展开环境变量，随后传给 `connectToMcpServer()`。
   - `qwen mcp list`（`packages/cli/src/commands/mcp/list.ts`）：先基于原始未展开模板生成终端展示文本与审批状态检查，仅在 `state === 'approved'` 之后展开 `scope === 'project'` 配置用于连接探测。

### 不在本期范围

- 修改 `packages/core/src/utils/envVarResolver.ts`（该模块在 `settings.json` 加载期作用于包括 hooks 在内的全部配置，贸然扩展语法可能改变 shell hook 命令中的 `${VAR:-default}`）。
- 传输层 `stderr`、`roots`、`getServerInstructions()` 与 `oauth-*` 流程（归属其他并行 PR）。

## 验证与验收标准

1. 单元测试钉住 `${VAR}` 与 `${VAR:-default}`（已定义、空串、未定义、含 `:`/`:-`/空的默认值、含 `$&`/`$$` 替换元字符的变量值、单遍非递归、裸 `$VAR`/`%VAR%`、非法变量名、原型链键名）、内部密钥与会话 ID 屏蔽（含 `:-default`）、字段白名单（`description` 原样保留）、不原地修改以及非 `project` 作用域直通。
2. 真实本地 HTTP 与 stdio MCP 传输测试验证展开后的 `headers`、`httpUrl`/`url`、`command`、`args`、`cwd` 与 `env` 真实送达服务端进程/端点。
3. 审批稳定性测试验证同一 `.mcp.json` 在环境变量值切换前后 `getMcpApprovalState()` 始终保持 `'approved'`，修改 `.mcp.json` 原文后立即回到 `'pending'`。
4. 安全负例测试验证未审批 `.mcp.json` 绝不读取 `process.env`，`qwen mcp list` 打印占位符而非展开后的明文秘密，且同一 `.mcp.json` 在不同环境变量值下 `connectionIdOf()` 产出不同池化键。
