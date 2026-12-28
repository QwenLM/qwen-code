# Legacy Daemon 与 Managed Agent 共用 Channel 代码架构设计

[English](2026-12-18-shared-managed-channel-architecture.md) | [简体中文](2026-12-18-shared-managed-channel-architecture.zh-CN.md)

状态：已实现（第一阶段——通用账本存储、通用 Managed 通道驱动、WeCom/DingTalk 共享协议层抽离及统一 `qwen channel managed <name>` CLI 分发入口；第二阶段——`ManagedGithubAdapter` 与 `ManagedEmailAdapter` 迁移至 `ManagedChannelDriver`、驱动默认参数收敛及 `github-protocol.ts` 共享协议层抽离；第三阶段切片 1——`feishu` 作为首个原生基于三层共用基座的新增平台完成接入，通过 `feishu-protocol.ts`、`ManagedLedgerStore`、`ManagedChannelDriver` 与统一 CLI 分发器接入，无需独立分平台命令文件；第三阶段切片 2——`weixin` 零新增依赖接入同一三层共用基座，通过 `weixin-protocol.ts`、单次无重试 `getUpdatesOnce`/`sendMessageOnce`、`ManagedWeixinStateStore`、`ManagedWeixinAdapter` 与统一 CLI 分发器完成交付；第三阶段切片 3——`qq`（`packages/channels/qqbot`）以零新增外部依赖的方式原生接入同一套三层共用基座，通过 `qq-protocol.ts`、`ManagedLedgerStore`、`ManagedChannelDriver` 与统一 CLI 分发器接入；第三阶段切片 4——扩展插件通道通过 `ChannelPlugin.createManagedAdapter` 与统一分发器的动态扩展适配器解析完成接入；第三阶段切片 5——`dws`（DingTalk Workspace）以零新增外部依赖的方式接入同一套三层共用基座，通过 `dws-protocol.ts`、`DwsClient`、`ManagedLedgerStore`、`ManagedChannelDriver` 与统一 CLI 分发器接入；第三阶段切片 6——`gitlab` 基于同一零新增依赖的三层共用基座完成接入，通过 `gitlab-protocol.ts`、`ManagedLedgerStore`、`acquireManagedChannelLock`、`ManagedChannelDriver` 与统一 CLI 分发器接入；第三阶段切片 7——`telegram` 原生基于三层共用基座完成接入，通过 `telegram-protocol.ts`、`ManagedLedgerStore`、`ManagedChannelDriver` 与统一 CLI 分发器接入）；第四阶段——单机本地模式 `qwen serve --managed --channel <name | all>` 复用 `qwen channel managed <name>` 运行时与本地 Java 控制面的持久化独立内部回环监听端口完成通道监督）。

## 问题

Qwen Code 在 `packages/channels/` 下维护着 13 个真实平台通道包（`aone`、`dingtalk`、`dws`、`email`、`feishu`、`generic-webhook`、`github`、`gitlab`、`msteams`、`qqbot`、`telegram`、`wecom`、`weixin`）。在本次改动前，仅有 4 个（`email`、`dingtalk`、`github`、`wecom`）接入了 Managed Agent H5 通道运行时，但这 4 个适配器的非测试 TypeScript 代码量已达到约 8,800 行，根源在于两层独立的重复：

1. **Managed 可靠性状态机与账本存储在每个平台包里被逐份拷贝。** 4 个 Managed 适配器重复实现了 `wx` + `fsync` + `rename` 原子账本持久化、按 entry 与 registration 分层定键、遗留 `managed-state.json` 归档、`ensureRegistered`、带 `INSTANCE_SCOPED_REFUSALS` 停摆与恢复的 `pending` 重驱、`pullOutbox` 发前落账、回执结算、孤儿回执重放以及轮询循环控制。
2. **平台协议与编解码代码耦合在 `ChannelBase` 子类内部。** 平台常量、Markdown 分块、URL/凭据校验、入站帧解码与重型 `ChannelBase` 子类揉在一起，迫使 Managed 适配器要么重写一遍，要么反向 import Legacy 的 `ChannelBase` 子类（把整棵 `ChannelBase` 依赖树拖进 Managed 路径）。

如果沿用该模式接入剩余 9 个平台，会膨胀出 2 万行以上平行且极易漂移的代码。

## 为什么生产 Managed 通道不能直接复用 `ChannelBase`

Legacy Daemon 路径（`ChannelBase`）与生产 Managed Agent H5 路径的编排语义本质相反：

- **Legacy（`ChannelBase`）** 通过 `ChannelAgentBridge` 直接驱动模型，在进程内存和本地文件中持有会话路由表、队列、流式卡片状态、配对存储、斜杠命令、定时 loop 与 channel memory。
- **Managed（H5）** 绝不驱动模型：它在提交 `/internal/managed-channels/v1` 之前先将入站平台事件持久化落盘，并在拉取已认领出站交付时严格执行「发前落账 + `accepted` / `rejected` / `unknown` 显式回执」，确保重启既不重复准入也不重复发送。

写一个 `ManagedChannelBridge implements ChannelAgentBridge` 只能作为可选的 best-effort 兼容层（例如单机本地 `qwen serve --managed`），不能替代 H5 的持久化台账契约。

## 架构方案：三层共用模型

```text
                ┌──────────────────────────────────────────────┐
                │  Layer 1: 平台协议与编解码层（双端共用）      │
                │  - 凭据/URL 校验与平台常量                    │
                │  - Markdown 分块与出站发送原语                │
                │  - 原始帧身份/文本解码                        │
                │  （对 ChannelBase 零依赖）                    │
                └──────────────┬────────────────┬──────────────┘
                               │                │
         ┌─────────────────────▼────┐      ┌────▼──────────────────────────┐
         │ Layer 2a: Daemon 适配器  │      │ Layer 2b: ManagedChannelDriver │
         │ 继承 ChannelBase         │      │ + ManagedLedgerStore           │
         │ （流式、配对、命令、     │      │ （沉淀在 channel-base，        │
         │   loop、channel memory） │      │   供全部 Managed 适配器共用）  │
         └──────────────────────────┘      └───────────────────────────────┘
```

### Layer 1：零 `ChannelBase` 依赖的平台共享协议模块

每个通道包将平台常量、URL/配置校验、Markdown 分块/发送原语与入站帧解码抽到轻量的 `<platform>-protocol.ts`，严禁 import `ChannelBase`：

- `packages/channels/wecom/src/wecom-protocol.ts`——由 `WeComChannel`（Daemon）、`managed-wecom-deps.ts` 与 `ManagedWecomAdapter` 三方共同导入（包含 `WECOM_AUTHENTICATION_TIMEOUT_MS`、`WECOM_MARKDOWN_CHUNK_BYTES`、`WECOM_MARKDOWN_MAX_CHUNK_BYTES`、`isSecureWeComWsUrl`、`createWeComSdkLogger`、`splitWeComMarkdown`、`sendWeComMarkdownChunks`、`extractWeComInboundIdentity`、`extractWeComTextFrameContent`）。
- `packages/channels/dingtalk/src/dingtalk-protocol.ts`——由 `DingtalkChannel`（Daemon，并继续 re-export 常量以保持向后兼容）、`managed-dingtalk-deps.ts` 与 `ManagedDingtalkAdapter` 共用（包含 `TOKEN_API`、`ROBOT_MESSAGE_HOSTS`、`PERMANENT_TOKEN_ERROR_CODES`、`extractDingtalkString`、`extractDingtalkTextContent`）。`managed-dingtalk-deps.ts` 不再导入 `DingtalkAdapter.ts`。
- `packages/channels/github/src/github-protocol.ts`——由 `GithubChannel`（Daemon）、`managed-github-deps.ts` 与 `ManagedGithubAdapter` 共用（包含 `MAX_TIMER_DELAY_MS`、`SECONDARY_RATE_LIMIT_MESSAGE`、`REPOSITORY_FULL_NAME_RE`、`GithubRequestError`、`parseRateLimitCount`、`rateLimitRemaining`、`isRateLimitAnswer`、`rateLimitWaitHintMs`、`isWatchPassAbortError`）。
- `packages/channels/feishu/src/feishu-protocol.ts`——由 `FeishuChannel`（Daemon）、`managed-feishu-deps.ts` 与 `ManagedFeishuAdapter` 共用（包含 `FEISHU_API_BASE_URL`、`FEISHU_ID_RE`、`FEISHU_API_TIMEOUT_MS`、`FeishuMessageEvent`、`extractFeishuSenderId`、`extractFeishuTextContent`、`isDefinitiveFeishuHttpStatus`、`FEISHU_INVALID_TOKEN_CODES`、`FEISHU_RATE_LIMIT_CODES`、`FEISHU_PERMANENT_AUTH_CODES`），并与既有的 `markdown.ts` 分块/卡片原语复用。
- `packages/channels/weixin/src/weixin-protocol.ts`——由 `monitor.ts` / `api.ts`（Daemon）、`managed-weixin-deps.ts` 与 `ManagedWeixinAdapter` 共用（包含 `WEIXIN_ILINK_PROTOCOL_VERSION`、`WEIXIN_GET_UPDATES_PATH`、`WEIXIN_SEND_MESSAGE_PATH`、`WEIXIN_TEXT_CHUNK_LIMIT`、`WEIXIN_API_TIMEOUT_MS`、`WEIXIN_SESSION_EXPIRED_ERRCODE`、`WEIXIN_POLL_TIMED_OUT`、`WEIXIN_TRANSIENT_ERRCODES`、`buildWeixinBaseInfo`、`parseWeixinJsonObject`、`isWeixinSessionExpiredResponse`、`extractWeixinInboundText`、`splitWeixinText`、`deriveWeixinAccountId`、`isValidWeixinBaseUrl`、`isDefinitiveWeixinSendFailure`），并复用零 `ChannelBase` 依赖的 `api.ts` 单次无重试原语（`getUpdatesOnce`、`sendMessageOnce`）、`accounts.ts` 与 `send.ts`（`markdownToPlainText`）。
- `packages/channels/qqbot/src/qq-protocol.ts`——由 `QQChannel`（Daemon）、`api.ts`、`managed-qq-deps.ts` 与 `ManagedQqAdapter` 共用（包含 `QQ_TOKEN_URL`、`QQ_API_HOST`、`QQ_SANDBOX_HOST`、`QQ_API_TIMEOUT_MS`、`QQ_OPENID_RE`、`QQ_MESSAGE_CHUNK_LIMIT`、`QQ_GROUP_AND_C2C_INTENT`、`QQ_INVALID_TOKEN_CODES`、`QQ_RATE_LIMIT_CODES`、`QQ_TRANSIENT_ERROR_CODES`、`extractQQPrivateTextEvent`、`splitQQText`、`parseQQErrorCode`、`isDefinitiveQQHttpFailure`、`redactQQSecret`）。
- `packages/channels/aone/src/aone-protocol.ts`——由 `AoneChannel`（Daemon）、`managed-aone-deps.ts` 与 `ManagedAoneAdapter` 共用（包含 `AONE_PAGE_SIZE`、`AONE_MAX_PAGES`、`AONE_DISPATCH_BUDGET`、`AONE_EVENTS_WINDOW_DAYS`、`DEFAULT_AONE_PROMPT_TEMPLATE`、`REPO_PATH_RE`、`normalizeRepos`、`validateAoneConfig`、`localAoneDate`、`renderAonePromptMetadata`、`formatAoneInboundText`），并复用零依赖的 `a1-client.ts` 与 `trigger.ts`。
- `packages/channels/msteams/src/msteams-protocol.ts`——由 `TeamsChannel`（Daemon）、`managed-msteams-deps.ts` 与 `ManagedTeamsAdapter` 共用（包含 `TEAMS_MAX_REPLY_BYTES`、`TEAMS_CHUNK_BYTES`、`TEAMS_MAX_WEBHOOK_BYTES`、`TeamsDeliveryError`、`splitTeamsText`、`teamsInboundToManagedEvent`、`validateTeamsTargetSnapshot`），复用 `activity.ts` 与 `ingress.ts` 且不导入 `ChannelBase`。
- `packages/channels/dws/src/dws-protocol.ts`——由 `DwsChannel`（Daemon）、`managed-dws-deps.ts` 与 `ManagedDwsAdapter` 共用（包含 `DWS_MAX_IM_DELIVERY_CONTENT_CHARS`、`DWS_EVENT_RESTART_DELAY_MS`、`DWS_EVENT_RESTART_MAX_DELAY_MS`、`isDwsDirectEventType`、`validateDwsProfile`、`deriveDwsAccountId`、`splitDwsImText`、`deriveDwsChunkIdempotencyKey`、`isDefinitiveDwsSendFailure`），并与既有零 `ChannelBase` 依赖的 `dws-client.ts`、`dws-environment.ts` 与 `dws-event-stream.ts` 协同复用。
- `packages/channels/gitlab/src/gitlab-protocol.ts`——由 `GitlabChannel`（Daemon）、`managed-gitlab-deps.ts` 与 `ManagedGitlabAdapter` 共用（包含 `GITLAB_DEFAULT_BASE_URL`、`GITLAB_API_TIMEOUT_MS`、`GITLAB_THREAD_ID_RE`、`GITLAB_DEFAULT_ACTION_PROMPT_TEMPLATES`、`GITLAB_DEFINITIVE_NOTE_HTTP_STATUSES`、`parseGitlabThreadId`、`resolveGitlabTodoTemplate`、`renderGitlabTodoMetadata`、`extractGitlabNoteIdFromUrl`、`normalizeGitlabBaseUrl`、`normalizeGitlabProjectPath`、`isValidGitlabProjectPath`、`isDefinitiveGitlabHttpStatus`），并与既有的 `mention.ts` @mention 辅助函数复用。
- `packages/channels/telegram/src/telegram-protocol.ts`——由 `TelegramChannel`（Daemon）、`managed-telegram-deps.ts` 与 `ManagedTelegramAdapter` 共用（包含 `TELEGRAM_API_BASE_URL`、`TELEGRAM_API_TIMEOUT_MS`、`TELEGRAM_MESSAGE_LIMIT`、`TELEGRAM_CHAT_ID_RE`、`TELEGRAM_UPDATE_CURSOR_TTL_MS`、`TELEGRAM_PENDING_UPDATE_RETENTION_MS`、`extractTelegramBotIdFromToken`、`deriveTelegramBotIdentityKey`、`redactTelegramToken`、`isTelegramHtmlParseError`、`isDefinitiveTelegramError`、`escapeTelegramHtml`、`extractTelegramHtmlVisibleText`、`stripTelegramHtmlToPlainText`、`filterNonEmptyTelegramChunks`、`splitAttributedTelegramHtml`、`splitTelegramHtmlAtLimit`、`splitAttributedTelegramText` 以及 Telegram `getUpdates`/`Message` 线协议类型）。

### Layer 2b：`@qwen-code/channel-base` 通用 Managed 基础设施

- **`ManagedLedgerStore<TState>`**（`packages/channels/base/src/managed-ledger-store.ts`）：
  - 统一生成 entry 级锁目录（`managedChannelEntryDir`）与注册身份隔离账本路径（`managedChannelLedgerFile`），并提供 `acquireManagedChannelLock`，使新增平台共用同一份 `proper-lockfile` 依赖而无需逐包复制加锁代码。
  - 统一实现原子 `wx` + `fsync` + `rename` 持久化、区分 I/O / JSON / Schema 且保留 `cause` 的 fail-closed `load()`、`readStrandedLegacy()`、`archiveStrandedLegacy()`、`scanSiblingLedgers()`、`countUnsettledManagedOutbound()` 与 `isManagedLegacyLedgerShape()`。
  - 已由全部 12 个已启用 Managed 状态存储（`wecom`、`dingtalk`、`email`、`github`、`feishu`、`weixin`、`qq`、`dws`、`gitlab`、`aone`、`msteams`、`telegram`）共同采用。
- **`ManagedChannelDriver`**（`packages/channels/base/src/managed-channel-driver.ts`）：
  - 集中管理共享常量（`MANAGED_CLAIM_BATCH`、`MANAGED_PENDING_LIMIT`、`MANAGED_RECENT_LIMIT`、轮询间隔上下界、`MANAGED_INSTANCE_SCOPED_REFUSALS`）、校验/分类原语（`isValidManagedCredential`、`resolveManagedPollInterval`、`resolveManagedPrivatePolicy`、`isManagedSenderAllowed`、`isManagedRegistrationRefusal`、`isManagedDeterministicInboundRefusal`、`isManagedDeterministicReceiptRefusal`）以及完整控制面状态机（`ensureRegistered`、`resubmitPending`、`submitPending`、`pullOutbox`、`reportOrphanedOutbound`、`runPollLoop`）。
  - 通过窄出站钩子（`canClaim`、`canSendSegment`、`onClaimRegistrationRefusal`、`resolveTarget`、`onDeliveryRejected`、带回滚闭包的 `prepareSegment`、`sendSegment`、`onSegmentOutcome`、`onSegmentReported`）、入站扩展钩子（`itemNoun`、`isPendingAllowed`、`policyDropReason`、带回滚闭包的 `recordSettledEvent`、`onRegisterError`）以及 `reportOrphanedOutbound` 上的 `onOrphanSettled` 回调，承接钉钉卡片进度与 webhook 逐出、GitHub 仓库白名单与 `dispatchedComments` 游标、GitLab 项目白名单与 `dispatchedTodos` 游标、QQ 有界每回复 `msg_seq` 预占与回滚、Email SMTP 就绪检查与路由 `Message-ID` 回滚等平台差异，无需再复制状态机。
  - 行为开关默认值已收敛到 DingTalk 与 GitHub 共用的磁盘韧性策略（`formatPersistErrorWithCause`、`rollbackOnSettlePersistFailure`、`containRefusalPersistFailure` 默认 `true`；`logFreshStallReset`、`latchRegistrationErrors`、`containTransientOrphanRefusal` 默认 `false`），使 DingTalk 与 GitHub 无需再传行为开关，仅 WeCom 保留显式覆写。
  - 包 barrel 只 re-export 各平台包真实消费的符号；内部批量上限、回执分类器与结构化记录类型保持模块内可见。
  - 已覆盖全部 12 个已启用 Managed 适配器：`ManagedWecomAdapter`、`ManagedDingtalkAdapter`、`ManagedGithubAdapter`、`ManagedFeishuAdapter`、`ManagedWeixinAdapter`（沿用收敛后的磁盘韧性默认策略并叠加 `containTransientOrphanRefusal: true`、`latchRegistrationErrors: true` 与 `claimBatchSize: 1`，每次仅领取并发送一条投递，发送中途遇 `-14` 会话过期绝不遗留已领取未发送的投递；在自有账本中原子持久化 `get_updates_buf` 游标与有界 `contextTokens` 映射且绝不触碰 Legacy `cursor.txt` 或模块级 Map，同样无需新建分平台 CLI 命令文件）、`ManagedGitlabAdapter`、`ManagedQqAdapter` 与 `ManagedDwsAdapter`（三者均沿用收敛后的磁盘韧性默认策略并叠加 `containTransientOrphanRefusal: true` 与 `latchRegistrationErrors: true`，无需新建分平台 CLI 命令文件）、`ManagedTelegramAdapter`（沿用相同收敛默认值，另实现 `pending` 与 `lastUpdateId` 原子落盘及写盘失败回滚、服务端时间锚定游标过期、非敏感 bot 身份定键，同样无需新建分平台 CLI 命令文件）、`ManagedEmailAdapter`（注册、停摆重臂、出站拉取/发送、孤儿回执重放与共享拒绝/策略分类器；Email 保留基于 IMAP 重建事件的 `submit`/`resubmitPending` 与 `uidValidity` epoch 循环）、`ManagedAoneAdapter`（a1 评论轮询、逐 repo 基线/游标持久化、提示词模板元数据、write-once 评论创建与 Legacy `groupPolicy`/`groups` 发送人规则）以及 `ManagedTeamsAdapter`（SDK 认证 webhook 入站仅在落盘后 ACK、`ConversationReference` 回复快照、私聊/群策略分离与经 Microsoft SDK 的分块回复）。

### Layer 3：统一 CLI 分发入口与单机本地监督

- `packages/cli/src/commands/channel/managed-channel-command.ts` 将 `adapterType` 放宽为 `string` 并新增 `createManagedChannelDispatcherCommand`。
- `packages/cli/src/commands/channel/managed.ts` 暴露 `qwen channel managed <name>`，根据已配置通道的 `channel.config.type` 动态路由至对应适配器规格。
- 既有分平台命令（`managed-email`、`managed-dingtalk`、`managed-github`、`managed-wecom`）保持完全兼容，并与统一入口共享同一份 spec 对象。
- 扩展插件通道路由通过 `ChannelPlugin` 上可选的 `createManagedAdapter(context)` 方法暴露（`ManagedChannelAdapterContext` / `ManagedChannelRuntime` 定义在 `@qwen-code/channel-base`）。统一分发器先按解析出的工作区加载已启用的扩展通道插件（`loadChannelsFromExtensions(cwd)`），对内置 spec 未覆盖的通道类型回退调用已加载插件的 `createManagedAdapter`，传入通道名、解析后的工作区 `cwd`、解析后的 `config`、`rawConfig`、平台无关的 `ManagedChannelControlPlane` 与解析后的出口 `proxy`。`aone` 与 `msteams` 已加入 Managed 适配器门控，并在各自扩展包内通过 `createManagedAdapter` 提供 Managed 适配器；扩展适配器继续复用 `@qwen-code/channel-base` 的 `ManagedLedgerStore`、`ManagedChannelDriver` 与 `acquireManagedChannelLock`，无需新增 CLI 包依赖或内置命令文件。
- 单机本地模式 `qwen serve --managed --channel <name | all>`（同时支持默认 `--managed` 与 `--managed --managed-only`）直接监督每个选中通道对应的 `qwen channel managed <name>` 子进程，而不再退回 best-effort `ChannelBase` 桥接：
  - 在拉起 Java/Harness 之前 fail-fast 预检通道配置与 Managed 支持（已启用内置适配器或提供 `createManagedAdapter` 的已加载扩展），对未知或不支持类型（如纯出站 `generic-webhook`）直接报错拒绝。
  - 按需在 `state.json` 中持久化独立回环 `internalPort`（`requireInternalPort: true`，向后兼容既有 `state.json`），确保 `qwen.managed-agent.channels.enabled=true` 与 `qwen.managed-agent.internal-server.port` 跨重启保持稳定（维持 `HttpManagedChannelControlPlane.destinationKey` 与持久化通道账本不漂移），并将全部 `/internal/**` 消费方（Session Store、Hosted Harness、Runtime Broker、本地运维状态探针与 Managed 通道）统一路由至 `http://127.0.0.1:${internalPort}`，同时在公开入口阻断 `/internal/managed-channels`。
  - 通过 `/api/agent/web-shell/v1/workspaces/create`（`localPath`）将每个通道的规范目录绑定至对应的 Managed Workspace，仅缓存成功导入的规范目录：显式配置通道 `cwd` 或 `--workspace` 时不可导入即 fail-closed 报错；仅在两者均未显式提供（或 `--managed-only` 且通道未配 `cwd`）时为该通道回退至默认 Managed Workspace，回退结果不会泄漏给指向同一目录的其他通道。
  - 绝不向传统 Local Daemon 透传 `channelSelection`（单所有权不变量）；对通道子进程环境剥离数据库与控制面凭据同时保留用户 `QWEN_HOME`；当配置的通道名不符合 Managed 通道 ID 规则（`[A-Za-z0-9._:@+-]{1,128}`）时，为子进程传入由通道名确定性派生的 `--channel-id`，同时保留原通道名用于配置查找与就绪输出；启动期等待每个通道子进程的就绪标记，就绪后崩溃按有界退避重启；关停时先于 Harness 与 Java 终止通道子进程，确保每个适配器优雅调用 `/disconnect`。

## 约束与不变量

- 全部既有状态目录路径、账本文件名、错误文案以及与 Java 控制面的 wire 契约保持完全不变（Java 侧零改动）。
- 每次平台发送前必须先完成出站台账持久化并在写盘失败时回滚放弃发送。
- 重新领取 `partial` 投递时会先查询出站台账：已有台账记录的段只补报已有回执（无回执记录时按 `unknown` 结算），绝不再次发送已尝试过的消息段。
- 锁所有权丢失（`ownershipLost`）与企微软踢（`displaced`）继续禁止后续写盘与注销共享通道行。

## 验证计划与验收标准

- `@qwen-code/channel-base` 新增针对 `ManagedLedgerStore` 与 `ManagedChannelDriver` 的直接单元测试。
- `@qwen-code/channel-wecom`、`@qwen-code/channel-dingtalk`、`@qwen-code/channel-email`、`@qwen-code/channel-github`、`@qwen-code/channel-feishu`、`@qwen-code/channel-weixin`、`@qwen-code/channel-qqbot`、`@qwen-code/channel-dws`、`@qwen-code/channel-gitlab`、`@qwen-code/channel-aone`、`@qwen-code/channel-msteams`、`@qwen-code/channel-telegram` 及 `@qwen-code/qwen-code` 通道 CLI 全套单元测试零回归通过。
- `npm run build`、`npm run typecheck`、`npm run lint` 全部通过。

## 后续工作

1. 已无待接入的平台包：`gitlab` 与 `telegram` 是最后两个，全部已启用适配器现均运行在 `ManagedChannelDriver` 之上并由 `qwen channel managed <name>` 分发；`generic-webhook` 为纯出站通道，应留在双向 Managed 运行时之外。
2. （已在第四阶段实现）单机本地模式 `qwen serve --managed --channel <name | all>` 现直接监督 `qwen channel managed <name>` 子进程对接本地 Java 控制面独立内部回环监听端口，完整保留持久化台账 H5 契约而无需退回 best-effort `ChannelBase` 桥接。
