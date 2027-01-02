export type ManagedSurfaceCategory =
  | 'configuration'
  | 'knowledge'
  | 'conversation'
  | 'files'
  | 'runtime';

export interface ManagedSurfaceDecision {
  id: string;
  category: ManagedSurfaceCategory;
  issue: 13396 | 15084 | 16546;
  label: readonly [string, string];
  reason: readonly [string, string];
}

export const MANAGED_SURFACE_CATEGORY_LABELS: Record<
  ManagedSurfaceCategory,
  readonly [string, string, string, string]
> = {
  configuration: [
    'Configuration and workspace identity',
    '配置与工作区身份',
    '設定與工作區身份',
    'Конфигурация и идентичность рабочей области',
  ],
  knowledge: [
    'Knowledge, Skills and extensions',
    '知识、Skills 与扩展',
    '知識、Skills 與擴充',
    'Знания, Skills и расширения',
  ],
  conversation: [
    'Conversation editing',
    '会话编辑',
    '對話編輯',
    'Редактирование диалога',
  ],
  files: [
    'Files, artifacts and sources',
    '文件、产物与来源',
    '檔案、產物與來源',
    'Файлы, артефакты и источники',
  ],
  runtime: [
    'Runtime and tooling',
    '运行时与工具',
    '執行環境與工具',
    'Среда выполнения и инструменты',
  ],
};

export const MANAGED_SURFACE_DECISIONS: readonly ManagedSurfaceDecision[] = [
  {
    id: 'settings',
    category: 'configuration',
    issue: 15084,
    label: ['Settings panel', '设置面板'],
    reason: [
      'Managed has no daemon-style general Settings panel. Eligible Managed Sessions have their own model, approval, Plan and permission-rule controls.',
      'Managed 没有 daemon 风格的通用设置面板。支持相应能力的 Managed 会话分别提供模型、审批模式、Plan 模式和权限规则控件。',
    ],
  },
  {
    id: 'providers',
    category: 'configuration',
    issue: 15084,
    label: ['Provider listing', 'Provider 列表'],
    reason: [
      'Managed has no provider-listing surface.',
      'Managed 没有 Provider 列表界面。',
    ],
  },
  {
    id: 'workspace-preflight',
    category: 'configuration',
    issue: 15084,
    label: [
      'Workspace env, preflight and init',
      '工作区 env、preflight 与 init',
    ],
    reason: [
      'SSH registration can check directory and runtime prerequisites. The daemon workspace environment editing and initialization surfaces have no Managed equivalents.',
      'SSH 注册支持目录和运行时前置检查。daemon 工作区环境编辑和初始化界面没有 Managed 对应功能。',
    ],
  },
  {
    id: 'tool-toggle',
    category: 'configuration',
    issue: 15084,
    label: ['Per-workspace tool toggle', '按工作区开关工具'],
    reason: [
      'The AgentDefinition fixes the execution profile; Managed has no per-workspace tool toggle.',
      '执行 profile 由 AgentDefinition 固定，Managed 没有按工作区开关工具的入口。',
    ],
  },
  {
    id: 'language-sync',
    category: 'configuration',
    issue: 15084,
    label: ['Language synchronization', '语言同步'],
    reason: [
      'The browser language is local to the UI. Managed has no Session or user language-synchronization route.',
      '浏览器语言仅属于当前 UI。Managed 没有会话或用户语言同步路由。',
    ],
  },
  {
    id: 'workspace-identity',
    category: 'configuration',
    issue: 15084,
    label: [
      'Workspace directories, clone source and identity',
      '工作区目录、克隆来源与身份',
    ],
    reason: [
      'Managed creates named empty Workspaces and can bind an existing authorized directory with a display name used in navigation. Each Workspace exposes one registered root. Extra-directory lists, Git clone sources and custom ordering are unavailable.',
      'Managed 可创建命名的空 Workspace，也可选择授权 root 下的已有目录，并提供用于导航的显示名。每个 Workspace 暴露一个注册 root。额外目录列表、Git clone 来源和自定义排序不可用。',
    ],
  },
  {
    id: 'github',
    category: 'configuration',
    issue: 15084,
    label: ['GitHub setup and PR write actions', 'GitHub 设置与 PR 写操作'],
    reason: [
      'Managed supports Session PR bindings, status refresh and read-only Workspace PR list/files via the shared GitHub engine. GitHub Actions setup, PR merge/update-branch write actions and autofix watches remain daemon-only.',
      'Managed 已通过共用 GitHub 引擎支持会话 PR 绑定、状态刷新与工作区 PR 只读列表/文件。GitHub Actions 初始化、PR 合并/更新分支等写操作以及 autofix 监视仍仅在 daemon 提供。',
    ],
  },
  {
    id: 'workspace-permissions',
    category: 'configuration',
    issue: 15084,
    label: ['Workspace-level permissions', '工作区级权限'],
    reason: [
      'Managed has no Workspace-level permissions configuration. Session approval allow/ask/deny rules remain separately editable.',
      'Managed 没有工作区级权限配置。会话审批的 allow／ask／deny 规则仍可单独编辑。',
    ],
  },
  {
    id: 'memory',
    category: 'knowledge',
    issue: 13396,
    label: ['Memory panel and memory files', 'Memory 面板与记忆文件'],
    reason: [
      'Managed binds personal MemoryStores explicitly per Session; it has no Workspace memory-file API or daemon memory panel.',
      'Managed 按会话显式绑定个人 MemoryStore，没有工作区记忆文件 API 或 daemon Memory 面板。',
    ],
  },
  {
    id: 'agents',
    category: 'knowledge',
    issue: 16546,
    label: [
      'Agents manager, generation and Session listing',
      'Agents 管理、生成与会话列表',
    ],
    reason: [
      'Agent definitions are tenant resources. Managed has no Workspace agent files, generation UI or Session agent listing.',
      'Agent 定义属于租户资源。Managed 没有工作区 Agent 文件、生成界面或会话 Agent 列表。',
    ],
  },
  {
    id: 'skill-management',
    category: 'knowledge',
    issue: 15084,
    label: ['Skill settings and installation', 'Skill 设置与安装'],
    reason: [
      'Managed provides read-only Session Skills, reviewed archive installation through v1 preparation, runtime import and default Workspace pins at creation. Per-Skill enable/disable, batch toggles and daemon-style activation management are unavailable.',
      'Managed 提供只读会话 Skills、经 v1 preparation 流程审查并安装归档、运行时导入和创建时的默认工作区固定。逐 Skill 启停、批量开关和 daemon 风格的激活管理不可用。',
    ],
  },
  {
    id: 'extension-management',
    category: 'knowledge',
    issue: 16546,
    label: ['Daemon extension management v2', 'daemon 扩展管理 v2'],
    reason: [
      'Managed has a separate Session-pinned package lifecycle, not the daemon extension list, state, credential, local-install and batch-activation contract.',
      'Managed 使用另一套按会话固定的包生命周期，不是 daemon 的扩展列表、状态、凭据、本地安装与批量激活合同。',
    ],
  },
  {
    id: 'hooks',
    category: 'knowledge',
    issue: 16546,
    label: ['Hooks panel', 'Hooks 面板'],
    reason: [
      'Managed provides a read-only Session Hooks catalog in Session actions. Editing and management are unavailable.',
      'Managed 在会话操作中提供只读 Hooks 目录，不支持编辑和管理。',
    ],
  },
  {
    id: 'channels',
    category: 'knowledge',
    issue: 16546,
    label: ['Channel controls and observed contacts', '渠道控制与已观察联系人'],
    reason: [
      'Managed exposes channel list and delivery reads, but not control, reload, deletion or observed-contact surfaces.',
      'Managed 提供渠道列表与投递读取，但没有控制、重载、删除或已观察联系人界面。',
    ],
  },
  {
    id: 'scheduled-tasks',
    category: 'knowledge',
    issue: 16546,
    label: ['Scheduled tasks panel', '定时任务面板'],
    reason: [
      'Managed provides backend automation but no scheduled-task sidebar panel.',
      'Managed 提供后端自动化能力，但没有定时任务侧栏面板。',
    ],
  },
  {
    id: 'message-deletion',
    category: 'conversation',
    issue: 15084,
    label: ['Message deletion', '消息删除'],
    reason: [
      'Managed cannot delete committed transcript messages. Queued and recovery-blocked user inputs can be withdrawn, and queued inputs can also be edited.',
      'Managed 不能删除已提交的对话历史消息。排队和 recovery_blocked 用户输入可以撤回，排队输入还可以编辑。',
    ],
  },
  {
    id: 'rewind',
    category: 'conversation',
    issue: 15084,
    label: ['Rewind', '回退'],
    reason: [
      'Managed has no conversation rewind operation.',
      'Managed 没有会话回退操作。',
    ],
  },
  {
    id: 'session-branches',
    category: 'conversation',
    issue: 15084,
    label: ['Conversation branches', '会话分支'],
    reason: [
      'Managed has no branch-session action, branch picker or branch indicator.',
      'Managed 没有创建会话分支、分支选择器或分支指示。',
    ],
  },
  {
    id: 'worktree-operations',
    category: 'conversation',
    issue: 15084,
    label: [
      'Worktree reset, branch and handoff',
      '工作树 reset、建分支与 handoff',
    ],
    reason: [
      'Managed creates and inspects Session-owned worktrees with an initial branch and supports cleanup. Ownership-transfer reset, post-create branch creation and work-carrying handoff are unavailable.',
      'Managed 可创建并检查带初始分支的会话工作树，也支持清理。所有权转移 reset、创建后建分支和携带工作的 handoff 不可用。',
    ],
  },
  {
    id: 'session-organization',
    category: 'conversation',
    issue: 15084,
    label: ['Session organization and metadata', '会话组织与元数据'],
    reason: [
      'Managed supports renaming and, where capability permits, archiving/unarchiving with an archived-list view. It has no general metadata bag or daemon-style Session organization.',
      'Managed 支持重命名，并在能力允许时归档/取消归档及查看归档列表。没有通用元数据袋或 daemon 风格的会话组织功能。',
    ],
  },
  {
    id: 'workspace-artifacts',
    category: 'files',
    issue: 15084,
    label: ['Workspace artifact library and stream', '工作区产物库与渐进流'],
    reason: [
      'Managed provides a cross-session artifact library with cursor pages, preview, download and refresh. Progressive streaming, live Session-summary updates and batch removal are unavailable.',
      'Managed 提供支持游标分页、预览、下载和刷新的跨会话产物库。渐进流、会话摘要实时更新和批量删除不可用。',
    ],
  },
  {
    id: 'file-mutations',
    category: 'files',
    issue: 15084,
    label: ['File and directory mutation', '文件与目录变更'],
    reason: [
      'Managed supports query, read and upload, but not file deletion, directory creation or directory deletion.',
      'Managed 支持查询、读取和上传，但不支持删除文件、创建目录或删除目录。',
    ],
  },
  {
    id: 'raw-file-reads',
    category: 'files',
    issue: 15084,
    label: ['Raw bytes and byte cursors', '原始字节与字节游标'],
    reason: [
      'Managed reads file snapshots; raw-byte reads and byte-cursor paging are unavailable.',
      'Managed 读取文件快照，不支持原始字节读取和字节游标分页。',
    ],
  },
  {
    id: 'attachments',
    category: 'files',
    issue: 15084,
    label: ['Daemon attachment surfaces', 'daemon 附件界面'],
    reason: [
      'Eligible Managed Sessions support inline text/images and Workspace upload. Daemon attachment references, chunked upload and attachment listing are unavailable.',
      '符合条件的 Managed 会话支持内联文本／图片和工作区上传。daemon 附件引用、分片上传和附件列表不可用。',
    ],
  },
  {
    id: 'generated-ui-state',
    category: 'files',
    issue: 15084,
    label: ['Generated UI view state', 'Generated UI 视图状态'],
    reason: [
      'Managed has no Generated UI view-state store or routes for persisting card state.',
      'Managed 没有用于保存卡片状态的 Generated UI 视图状态存储或路由。',
    ],
  },
  {
    id: 'session-sources',
    category: 'files',
    issue: 15084,
    label: ['Session sources and metadata', '会话来源与元数据'],
    reason: [
      'Managed has no Session source list or source-metadata surface.',
      'Managed 没有会话来源列表或来源元数据界面。',
    ],
  },
  {
    id: 'right-panels',
    category: 'files',
    issue: 15084,
    label: [
      'Review, change overview, web preview and side task',
      '评审、变更概览、网页预览与侧任务',
    ],
    reason: [
      'Managed provides Outputs, Tasks, Diagnostics and a conversation Changes action for read-only workspace Git diffs. Per-turn review, daemon change-overview, web-preview and side-task panels have no Managed equivalent.',
      'Managed 提供输出、任务、诊断面板以及会话内的工作区只读 Git 变更入口。按轮次评审、daemon 变更概览、网页预览和侧任务面板没有对应功能。',
    ],
  },
  {
    id: 'voice',
    category: 'runtime',
    issue: 15084,
    label: ['Voice and transcription', '语音与转写'],
    reason: [
      'Managed has no voice, live-voice or transcription surface.',
      'Managed 没有语音、实时语音或转写界面。',
    ],
  },
  {
    id: 'browser-automation',
    category: 'runtime',
    issue: 15084,
    label: [
      'Browser automation, CDP and client MCP',
      '浏览器自动化、CDP 与客户端 MCP',
    ],
    reason: [
      'Managed has no browser-automation MCP, CDP tunnel or client-hosted MCP-over-WebSocket surface.',
      'Managed 没有浏览器自动化 MCP、CDP 隧道或客户端托管 MCP-over-WebSocket 界面。',
    ],
  },
  {
    id: 'mcp-pool',
    category: 'runtime',
    issue: 15084,
    label: ['MCP pool and guardrails', 'MCP 池与护栏'],
    reason: [
      'Managed provides Session-scoped MCP catalog and management. Workspace pools, pool restart, client guardrails and guardrail events are unavailable.',
      'Managed 提供会话级 MCP 目录与管理。工作区池、池重启、客户端护栏和护栏事件不可用。',
    ],
  },
  {
    id: 'lsp',
    category: 'runtime',
    issue: 15084,
    label: ['LSP', 'LSP'],
    reason: [
      'LSP is not part of the Managed execution profile.',
      'LSP 不在 Managed 执行 profile 中。',
    ],
  },
  {
    id: 'sub-session-send',
    category: 'runtime',
    issue: 15084,
    label: ['Sub-session send', '向子会话发送'],
    reason: [
      'Managed provides readable child Sessions and diagnostics, but no composer or /send action for submitting prompts to a child Session.',
      'Managed 提供可读的子会话和诊断，但没有用于向子会话提交提示的编辑器或 /send 操作。',
    ],
  },
  {
    id: 'mid-turn-send-now',
    category: 'runtime',
    issue: 15084,
    label: ['Mid-turn send now', '轮内立即发送'],
    reason: [
      'Managed supports Send now / Send all now to interrupt an in-flight model stream and deliver queued guidance immediately. Moving foreground shells to the background, cutting off announced tool calls and Managed ACP mid-turn submission remain unavailable.',
      'Managed 已支持「立即发送 / 全部发送」，可中断正在流式输出的模型回复并立即投递排队引导。将前台 shell 移到后台、截断已宣告工具调用以及 Managed ACP 轮内提交暂不可用。',
    ],
  },
  {
    id: 'live-state',
    category: 'runtime',
    issue: 15084,
    label: [
      'Live state and background-work indicator',
      '实时状态与后台工作指示',
    ],
    reason: [
      'Managed polls unselected running Sessions and shows running indicators in the sidebar. Daemon aggregate live-state snapshots and its particular background-task indicator are unavailable.',
      'Managed 会轮询未选中的运行中会话，并在侧栏显示运行中指示。daemon 的聚合实时状态快照及其特定后台任务指示不可用。',
    ],
  },
  {
    id: 'session-probes',
    category: 'runtime',
    issue: 15084,
    label: [
      'Session refresh, status, commands and context',
      '会话刷新、状态、命令与上下文',
    ],
    reason: [
      'Managed reads Sessions and Turns through list/get and supports context-usage queries and idle-only context compression. Daemon refresh, status probes, supported-commands and the daemon session-context route are unavailable.',
      'Managed 通过 list/get 读取会话和轮次，并支持上下文用量查询和仅供空闲 Session 的上下文压缩。daemon 的会话刷新、状态探针、支持命令列表和 session-context 路由不可用。',
    ],
  },
];
