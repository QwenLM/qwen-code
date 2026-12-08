# Changelog

All notable changes to [Qwen Code](https://github.com/QwenLM/qwen-code) are
documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and the project follows
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). Only stable releases
are listed; nightly and preview pre-releases are intentionally omitted.

> **This file is generated automatically** from
> [GitHub Releases](https://github.com/QwenLM/qwen-code/releases). Do not edit it
> by hand — run `npm run changelog` to regenerate.

## [0.29.6](https://github.com/QwenLM/qwen-code/releases/tag/v0.29.6) - 2026-12-07

### Highlights

- Extension subagents can declare a compile-time-validated maxTurns limit enforced as a per-Turn model-round cap. ([#19280](https://github.com/QwenLM/qwen-code/pull/19280))
- Hosted Harness reliability: dead session holders close queued prompts immediately, late replies are rejected, and recovered Turns count toward limits. ([#19302](https://github.com/QwenLM/qwen-code/pull/19302), [#19385](https://github.com/QwenLM/qwen-code/pull/19385), [#19313](https://github.com/QwenLM/qwen-code/pull/19313))
- Hosted streaming and journal performance: assistant text batches into fewer journal commits and redundant JSON re-validation and store reads are cut. ([#19314](https://github.com/QwenLM/qwen-code/pull/19314), [#19305](https://github.com/QwenLM/qwen-code/pull/19305), [#19316](https://github.com/QwenLM/qwen-code/pull/19316), [#19328](https://github.com/QwenLM/qwen-code/pull/19328))
- Session catalog and restore fixes: scanning extends past 64 KiB up to 1 MiB, and cold restore reuses the transcript index cache with real telemetry. ([#19319](https://github.com/QwenLM/qwen-code/pull/19319), [#19323](https://github.com/QwenLM/qwen-code/pull/19323))
- VS Code companion fixes: Linux runs the bundled CLI under system Node, blob URLs render artifact previews, and long model names wrap in the picker. ([#19293](https://github.com/QwenLM/qwen-code/pull/19293), [#19359](https://github.com/QwenLM/qwen-code/pull/19359), [#19300](https://github.com/QwenLM/qwen-code/pull/19300))
- Desktop RPM packages now declare resolvable dependencies, so the published RPM installs with dnf or rpm. ([#19301](https://github.com/QwenLM/qwen-code/pull/19301))

### Breaking Changes

No known breaking changes.

### Subagent and session limits

New controls and fixes for how subagents, turns, and session limits are enforced.

- Extension subagents can now declare a maxTurns limit that is validated at compile time and enforced as a per-Turn model-round cap when their sessions run. ([#19280](https://github.com/QwenLM/qwen-code/pull/19280))
- Default Hosted delivery returns to id order for faster polls, and recovered Turns awaiting a driver now count against the Turn limit. ([#19313](https://github.com/QwenLM/qwen-code/pull/19313))
- Queued Hosted prompts are no longer renewed once their Session holder is dead; the prompt closes immediately and the Turn moves to a new Harness. ([#19302](https://github.com/QwenLM/qwen-code/pull/19302))
- Waiting Hosted Harness callers now close open requests within half a second once the original holder loses ownership, rejecting late replies. ([#19385](https://github.com/QwenLM/qwen-code/pull/19385))
- Java callers waiting on a delivered Hosted Harness request now wait only until the stored deadline instead of adding another full timeout. ([#19355](https://github.com/QwenLM/qwen-code/pull/19355))
- agents: keep A2A tasks recoverable after transcript read errors ([#19224](https://github.com/QwenLM/qwen-code/pull/19224))

### Hosted Harness performance

Faster Hosted prompt delivery, journal commits, and event ingest.

- managed-agent: deliver Hosted prompts only into free Harness Turn slots ([#19289](https://github.com/QwenLM/qwen-code/pull/19289))
- Hosted journal commits now skip redundant JSON re-validation, checking only size and depth limits, making each append cheaper on the Harness event loop. ([#19305](https://github.com/QwenLM/qwen-code/pull/19305))
- The Harness now reads a persisted Hosted definition once per model round instead of twice, cutting redundant store reads and parsing before commits. ([#19316](https://github.com/QwenLM/qwen-code/pull/19316))
- Streamed Hosted assistant text is now committed in fewer journal transactions, batching later text about every 200 ms or 3 KiB while committing first text immediately. ([#19314](https://github.com/QwenLM/qwen-code/pull/19314))
- Hosted Harness event ingest pushes now read each Turn once instead of three times, reducing per-push work. ([#19328](https://github.com/QwenLM/qwen-code/pull/19328))
- A Hosted Harness receiving a new placement-only claim alongside a re-offer now polls again immediately instead of pausing one second. ([#19367](https://github.com/QwenLM/qwen-code/pull/19367))

### Session indexing and restore

Faster and more reliable session catalog scanning, transcript indexing, and cold restore.

- Session catalog scanning now continues past the initial 64 KiB head window up to a bounded 1 MiB cap, so sessions with large early snapshots are indexed correctly. ([#19319](https://github.com/QwenLM/qwen-code/pull/19319))
- Cold session restore now reuses the shared in-memory transcript index cache when the transcript is unchanged, and reports real hit, pending, or miss outcomes in restore telemetry. ([#19323](https://github.com/QwenLM/qwen-code/pull/19323))
- Rust transcript pruning now computes SHA-256 in the same single disk-read pass, and large incremental prefix verification runs in parallel for faster index builds. ([#19325](https://github.com/QwenLM/qwen-code/pull/19325))
- Guards large JavaScript-fallback delta hashing to avoid double-hashing on the main thread and pathological full-prefix re-reads, aligning JS prefix-reader hardening. ([#19352](https://github.com/QwenLM/qwen-code/pull/19352))
- Cold session-load ledger reads are now capped at 1 MiB with bounded chunked reads, and unsafe synchronous ledger readers are no longer exported. ([#19344](https://github.com/QwenLM/qwen-code/pull/19344))
- Adds a native Rust helper subcommand that speeds up cold session artifact library scanning across core session services and daemon artifact-library routes. ([#19318](https://github.com/QwenLM/qwen-code/pull/19318))
- core: persist bounded cross-process transcript index cache ([#19350](https://github.com/QwenLM/qwen-code/pull/19350))
- Adds a Rust fast path for usage dashboard loading, speeding up session transcript replay and monthly token ledger aggregation with automatic fallback to JavaScript. ([#19321](https://github.com/QwenLM/qwen-code/pull/19321))
- Optimizes the Rust token ledger aggregation hot path with zero-clone lookups, cutting median aggregation runtime by 7.9% on 1 thread and 4.7% on 8 threads. ([#19368](https://github.com/QwenLM/qwen-code/pull/19368))
- Daemon session serving now uses asynchronous filesystem checks instead of synchronous main-thread I/O, keeping large workspaces responsive to concurrent lightweight requests. ([#19326](https://github.com/QwenLM/qwen-code/pull/19326))
- On macOS the daemon's persisted session catalog cache now skips OS directory watching by default, relying on stat-based fingerprinting; other platforms are unchanged. ([#19295](https://github.com/QwenLM/qwen-code/pull/19295))

### Session Store efficiency

Reduced overhead in Java Session Store reads and journal commits.

- Reading inline Session resources in the Java Session Store no longer takes a read lease or updates verification time, while credential, writer, scope and digest checks remain. ([#19320](https://github.com/QwenLM/qwen-code/pull/19320))
- Journal commits in the Java Session Store now run fewer SQL statements and parse records once, reducing commit overhead. ([#19324](https://github.com/QwenLM/qwen-code/pull/19324))

### VS Code companion fixes

Localization, rendering, and stability improvements for the VS Code companion.

- The VS Code companion manifest now localizes its display name, description, and eleven command titles in English, zh-CN, and zh-TW. ([#19371](https://github.com/QwenLM/qwen-code/pull/19371))
- The companion webview CSP now permits blob URLs, so embedded artifact previews for images and PDFs render instead of being blocked. ([#19359](https://github.com/QwenLM/qwen-code/pull/19359))
- Long model names now wrap in the VS Code compact model picker, so dated snapshots of the same family are distinguishable. ([#19300](https://github.com/QwenLM/qwen-code/pull/19300))
- On Linux, the VS Code companion now runs the bundled CLI under a system Node, preventing image-related agent crashes. ([#19293](https://github.com/QwenLM/qwen-code/pull/19293))
- Manual tool expand/collapse toggles now persist across lock flips, and opening a directory or deleted file from VS Code no longer proceeds. ([#19370](https://github.com/QwenLM/qwen-code/pull/19370))

### Agent behavior and safety

Fixes to plan mode, Auto Mode, ACP sessions, and prompt handling.

- Plan mode now keeps the selected approval policy for Shell and Monitor commands while still blocking state-modifying commands. ([#19052](https://github.com/QwenLM/qwen-code/pull/19052))
- In Auto Mode, calls to MCP servers configured with trust: true now go through the Auto Mode classifier like any other server. ([#19379](https://github.com/QwenLM/qwen-code/pull/19379))
- With restoreAskUserQuestion enabled, ACP now preserves unanswered question batches across lifecycle interruption or orderly session disposal. ([#19107](https://github.com/QwenLM/qwen-code/pull/19107))
- core: fit the subscription thinking budget under max_tokens on qwen4 ([#19382](https://github.com/QwenLM/qwen-code/pull/19382))
- Moves ACP session prompt helpers into a separate module to keep Session.ts under the TypeScript file-size ratchet without changing behavior or public APIs. ([#19362](https://github.com/QwenLM/qwen-code/pull/19362))

### CLI, packaging, and platform

Installability, Node resolution, and native package support.

- The desktop RPM packages now declare resolvable dependency names, so the published RPM can be installed with dnf or rpm. ([#19301](https://github.com/QwenLM/qwen-code/pull/19301))
- CLI Node resolution now caps the whole PATH sweep at a 6s budget, with fallback paths always probed, limiting worst-case blocking to 12s. ([#19358](https://github.com/QwenLM/qwen-code/pull/19358))
- Adds a statically linked linux-riscv64 session-scan native package and refreshes all prebuilt session-scan helpers. ([#19284](https://github.com/QwenLM/qwen-code/pull/19284))
- Upgrades vulnerable production dependencies so the daily CVE audit passes with zero high or critical findings. ([#19298](https://github.com/QwenLM/qwen-code/pull/19298))

### Tooling and prompt efficiency

Smaller prompts, deferred tools, and leaner shell output.

- The Jupyter notebook editor is now deferred by default in direct-mode sessions, cutting about 1,128 bytes from the initial request tool list. ([#19387](https://github.com/QwenLM/qwen-code/pull/19387))
- Direct-mode system prompt, startup reminders, and six tool descriptions are shortened, trimming first-turn prompt size. ([#19388](https://github.com/QwenLM/qwen-code/pull/19388))
- Direct and ACP shell results now omit the Command header when the command is already in the tool call, reducing duplicate output. ([#19383](https://github.com/QwenLM/qwen-code/pull/19383))
- The compact Autofix action in session detail popovers now runs /autofix-pr in that specific conversation in place instead of opening a new session. ([#19296](https://github.com/QwenLM/qwen-code/pull/19296))
- New GitHub and GitLab channels created in the Web Shell now default to group access Disabled, requiring operators to choose Open, Allowlist, or Pairing explicitly. ([#19374](https://github.com/QwenLM/qwen-code/pull/19374))

### Other Changes

- Adds a cached standalone PR clone helper with shallow bare object caching and lock recovery, wired into local container verification. ([#19136](https://github.com/QwenLM/qwen-code/pull/19136))
- Both mobile composer design guides now include a state-by-state index linking all fifteen light and dark screenshots. ([#19122](https://github.com/QwenLM/qwen-code/pull/19122))
- Web search documentation now covers SerpApi's extract tool for reading pages, mapping URLs, and crawling, alongside search. ([#18647](https://github.com/QwenLM/qwen-code/pull/18647))
- Restores the hosted tool turn file-size limit by ending the child-agent wait via the polling cleanup handler on both success and failure. ([#19306](https://github.com/QwenLM/qwen-code/pull/19306))
- Prettier caching now uses a runner-local persistent cache instead of GitHub Actions cache, reducing formatting check time after the prior regression. ([#19294](https://github.com/QwenLM/qwen-code/pull/19294))
- The English and Chinese Rust transcript indexing design docs now mark the design as implemented and scope the sub-millisecond continuation claim to typical sub-KiB appends. ([#19342](https://github.com/QwenLM/qwen-code/pull/19342))
- Multi-workspace runtime-directory cleanup now retries on ENOTEMPTY races during teardown, preventing flaky test-suite failures without changing test behavior. ([#19332](https://github.com/QwenLM/qwen-code/pull/19332))
- Hardens the PR verification clone helper with fail-closed auto-deepen checks, PID-aware staging cleanup, and cache depth tracking. ([#19357](https://github.com/QwenLM/qwen-code/pull/19357))
- Adds regression tests pinning bounded catalog head scan fast-path behavior, including single-open reads, read-offset sequences, and 64–128 KiB buffer handling. ([#19339](https://github.com/QwenLM/qwen-code/pull/19339))
- Clarifies in docs that legacy autofix-pr watches restart with default settings, and adds regression tests for owner-identity matching. ([#19347](https://github.com/QwenLM/qwen-code/pull/19347))
- Subagent tool-step tests now run through the shared agent loop, covering the legacy loop, shared loop, and kernel before the legacy path is removed. ([#19373](https://github.com/QwenLM/qwen-code/pull/19373))
- Headless sessions now always use the shared agent loop; the legacy loop and its headless-only switch setting are removed. ([#19354](https://github.com/QwenLM/qwen-code/pull/19354))
- Web-shell PR visual previews now publish to the shared GitHub assets repository instead of Aliyun OSS, removing static AccessKey secrets. ([#19384](https://github.com/QwenLM/qwen-code/pull/19384))
- serve: let create_sub_session run on a linked daemon ([#19361](https://github.com/QwenLM/qwen-code/pull/19361))
- Release Aliyun OSS sync workflows now authenticate via GitHub Actions OIDC with short-lived STS credentials instead of long-lived AccessKey secrets. ([#19376](https://github.com/QwenLM/qwen-code/pull/19376))
- Adds MySQL 8.4 acceptance tests for Hosted cleanup retention replay and schema rollback, with retention still disabled by default. ([#19397](https://github.com/QwenLM/qwen-code/pull/19397))
- Web-shell browser E2E smoke tests now run only when a trusted path filter detects relevant changes, instead of on every full-profile pull request. ([#19351](https://github.com/QwenLM/qwen-code/pull/19351))
- Re-anchors the TypeScript file-size ratchet to current main line counts, granting no extra headroom so further growth still fails CI. ([#19404](https://github.com/QwenLM/qwen-code/pull/19404))
- Updates the bilingual Rust dual-track usage scanner design docs to Implemented status and links the follow-up tracking issue. ([#19365](https://github.com/QwenLM/qwen-code/pull/19365))
- Shares a named 128 KiB catalog head buffer constant, adds a fast-fail size check, and reuses the managed session header subtype constant in core. ([#19400](https://github.com/QwenLM/qwen-code/pull/19400))

### 中文摘要

#### 亮点

- 扩展子代理可声明 maxTurns 限制，编译时校验，并在每个 Turn 作为模型轮次上限执行。 ([#19280](https://github.com/QwenLM/qwen-code/pull/19280))
- Hosted Harness 可靠性提升：失效 Session 持有者立即关闭排队 prompt，拒绝迟到回复，恢复的 Turn 计入上限。 ([#19302](https://github.com/QwenLM/qwen-code/pull/19302), [#19385](https://github.com/QwenLM/qwen-code/pull/19385), [#19313](https://github.com/QwenLM/qwen-code/pull/19313))
- Hosted 流式与 journal 性能提升：助手文本批量提交减少事务，并削减冗余 JSON 校验和存储读取。 ([#19314](https://github.com/QwenLM/qwen-code/pull/19314), [#19305](https://github.com/QwenLM/qwen-code/pull/19305), [#19316](https://github.com/QwenLM/qwen-code/pull/19316), [#19328](https://github.com/QwenLM/qwen-code/pull/19328))
- 会话目录与恢复修复：扫描从 64 KiB 扩展至 1 MiB，冷恢复复用转录索引缓存并报告真实遥测。 ([#19319](https://github.com/QwenLM/qwen-code/pull/19319), [#19323](https://github.com/QwenLM/qwen-code/pull/19323))
- VS Code 配套修复：Linux 用系统 Node 运行内置 CLI，blob URL 可预览制品，长模型名在选择器中换行。 ([#19293](https://github.com/QwenLM/qwen-code/pull/19293), [#19359](https://github.com/QwenLM/qwen-code/pull/19359), [#19300](https://github.com/QwenLM/qwen-code/pull/19300))
- 桌面 RPM 包现在声明可解析的依赖，发布的 RPM 可通过 dnf 或 rpm 安装。 ([#19301](https://github.com/QwenLM/qwen-code/pull/19301))

#### 子代理与会话限制

新增子代理、Turn 和会话限制的执行控制与修复。

- 扩展子代理现在可声明 maxTurns 限制，编译时校验，并在其会话运行时作为每 Turn 的模型轮次上限执行。 ([#19280](https://github.com/QwenLM/qwen-code/pull/19280))
- 默认 Hosted 投递恢复按 id 顺序以加快轮询，等待驱动的已恢复 Turn 现在计入 Turn 上限。 ([#19313](https://github.com/QwenLM/qwen-code/pull/19313))
- 当 Session 持有者已失效时，排队中的 Hosted prompt 不再续期，而是立即关闭，Turn 会转移到新的 Harness。 ([#19302](https://github.com/QwenLM/qwen-code/pull/19302))
- 当原持有者失去所有权后，等待中的 Hosted Harness 调用方会在半秒内关闭未完成请求，并拒绝迟到的回复。 ([#19385](https://github.com/QwenLM/qwen-code/pull/19385))
- Java 调用方等待已投递的 Hosted Harness 请求时，现在只等到数据库中存储的截止时间，不再额外等待一个完整超时。 ([#19355](https://github.com/QwenLM/qwen-code/pull/19355))
- agents: keep A2A tasks recoverable after transcript read errors ([#19224](https://github.com/QwenLM/qwen-code/pull/19224))

#### Hosted Harness 性能

加快 Hosted prompt 投递、journal 提交和事件摄取。

- managed-agent: deliver Hosted prompts only into free Harness Turn slots ([#19289](https://github.com/QwenLM/qwen-code/pull/19289))
- Hosted journal 提交现在跳过冗余的 JSON 重复校验，仅检查大小和深度限制，使 Harness 事件循环上的每次追加更高效。 ([#19305](https://github.com/QwenLM/qwen-code/pull/19305))
- Harness 现在每个模型轮次只读取一次持久化的 Hosted 定义而非两次，减少了提交前冗余的存储读取和解析。 ([#19316](https://github.com/QwenLM/qwen-code/pull/19316))
- 流式 Hosted 助手文本现在以更少的 journal 事务提交，后续文本约每 200 毫秒或 3 KiB 批量提交，首段文本仍立即提交。 ([#19314](https://github.com/QwenLM/qwen-code/pull/19314))
- Hosted Harness 事件摄取推送现在每次只读取 Turn 一次而非三次，减少每次推送的开销。 ([#19328](https://github.com/QwenLM/qwen-code/pull/19328))
- Hosted Harness 在收到新的仅放置声明及重复提供时，现在立即再次轮询，不再先暂停一秒。 ([#19367](https://github.com/QwenLM/qwen-code/pull/19367))

#### 会话索引与恢复

更快更可靠的会话目录扫描、转录索引和冷恢复。

- 会话目录扫描现在会越过最初的 64 KiB 头部窗口，最多扩展到 1 MiB 上限，从而正确索引早期快照较大的会话。 ([#19319](https://github.com/QwenLM/qwen-code/pull/19319))
- 冷会话恢复在转录未变化时复用共享的内存转录索引缓存，并在恢复遥测中报告真实的 hit、pending 或 miss 结果。 ([#19323](https://github.com/QwenLM/qwen-code/pull/19323))
- Rust 转录修剪现在在同一次磁盘读取中计算 SHA-256，大型增量前缀校验改为并行执行，加快索引构建。 ([#19325](https://github.com/QwenLM/qwen-code/pull/19325))
- 为大型 JavaScript 回退增量哈希增加保护，避免主线程重复哈希和病态全前缀重读，并统一 JS 前缀读取器的加固。 ([#19352](https://github.com/QwenLM/qwen-code/pull/19352))
- 冷会话加载的账本读取现限制在 1 MiB 以内并采用有界分块读取，同时不再导出不安全的同步账本读取器。 ([#19344](https://github.com/QwenLM/qwen-code/pull/19344))
- 新增原生 Rust 辅助子命令，加速核心会话服务与守护进程制品库路由中的冷会话制品库扫描。 ([#19318](https://github.com/QwenLM/qwen-code/pull/19318))
- core: persist bounded cross-process transcript index cache ([#19350](https://github.com/QwenLM/qwen-code/pull/19350))
- 为用量仪表盘加载新增 Rust 快速路径，加速会话记录回放和月度 token 账本聚合，并可自动回退到 JavaScript。 ([#19321](https://github.com/QwenLM/qwen-code/pull/19321))
- 通过零克隆查找优化 Rust 令牌账本聚合热路径，单线程聚合中位运行时间降低 7.9%，8 线程降低 4.7%。 ([#19368](https://github.com/QwenLM/qwen-code/pull/19368))
- 守护进程会话服务改用异步文件系统检查替代主线程同步 I/O，使大型工作区在并发轻量请求下保持响应。 ([#19326](https://github.com/QwenLM/qwen-code/pull/19326))
- 在 macOS 上，守护进程的持久化会话目录缓存默认跳过操作系统目录监视，改用基于 stat 的指纹；其他平台保持不变。 ([#19295](https://github.com/QwenLM/qwen-code/pull/19295))

#### Session Store 效率

降低 Java Session Store 读取和日志提交的开销。

- 在 Java Session Store 中读取内联 Session 资源不再获取读租约或更新验证时间，但凭证、写入者、作用域和摘要检查仍然保留。 ([#19320](https://github.com/QwenLM/qwen-code/pull/19320))
- Java Session Store 的日志提交现在执行更少的 SQL 语句并只解析一次记录，降低提交开销。 ([#19324](https://github.com/QwenLM/qwen-code/pull/19324))

#### VS Code 配套扩展修复

VS Code 配套扩展的本地化、渲染和稳定性改进。

- VS Code 配套扩展的 manifest 现已本地化显示名称、描述和十一个命令标题，支持 English、zh-CN 和 zh-TW。 ([#19371](https://github.com/QwenLM/qwen-code/pull/19371))
- 配套 webview 的 CSP 现允许 blob URL，嵌入的图片和 PDF 制品预览可正常显示而不再被拦截。 ([#19359](https://github.com/QwenLM/qwen-code/pull/19359))
- VS Code 紧凑模型选择器中的长模型名现在会换行，同系列的日期快照版本可区分。 ([#19300](https://github.com/QwenLM/qwen-code/pull/19300))
- 在 Linux 上，VS Code 配套扩展改用系统 Node 运行内置 CLI，避免涉及图片的 agent 崩溃。 ([#19293](https://github.com/QwenLM/qwen-code/pull/19293))
- 手动展开或折叠工具的状态现在在锁状态变化后仍保留，从 VS Code 打开目录或已删除文件时不再继续。 ([#19370](https://github.com/QwenLM/qwen-code/pull/19370))

#### Agent 行为与安全

修复 Plan 模式、Auto Mode、ACP 会话和提示处理。

- Plan 模式现在为 Shell 和 Monitor 命令保留所选审批策略，同时仍阻止修改状态的命令。 ([#19052](https://github.com/QwenLM/qwen-code/pull/19052))
- 在 Auto Mode 下，对配置了 trust: true 的 MCP 服务器的调用现在与其他服务器一样经过 Auto Mode 分类器审查。 ([#19379](https://github.com/QwenLM/qwen-code/pull/19379))
- 启用 restoreAskUserQuestion 后，ACP 在生命周期中断或正常会话释放时保留未回答的问题批次。 ([#19107](https://github.com/QwenLM/qwen-code/pull/19107))
- core: fit the subscription thinking budget under max_tokens on qwen4 ([#19382](https://github.com/QwenLM/qwen-code/pull/19382))
- 将 ACP 会话提示辅助函数移至独立模块，使 Session.ts 保持在 TypeScript 文件大小限制内，且不改变行为或公共 API。 ([#19362](https://github.com/QwenLM/qwen-code/pull/19362))

#### CLI、打包与平台

可安装性、Node 解析和原生包支持。

- 桌面 RPM 包现在声明可解析的依赖名称，因此发布的 RPM 可通过 dnf 或 rpm 安装。 ([#19301](https://github.com/QwenLM/qwen-code/pull/19301))
- CLI 的 Node 解析现在将整个 PATH 扫描限制在 6 秒预算内，回退路径始终探测，最坏阻塞时间降至 12 秒。 ([#19358](https://github.com/QwenLM/qwen-code/pull/19358))
- 新增静态链接的 linux-riscv64 session-scan 原生包，并更新所有预构建的 session-scan 辅助程序。 ([#19284](https://github.com/QwenLM/qwen-code/pull/19284))
- 升级存在漏洞的生产依赖，使每日 CVE 审计通过，高危和严重问题清零。 ([#19298](https://github.com/QwenLM/qwen-code/pull/19298))

#### 工具与提示效率

精简提示、延迟加载工具并减少 shell 输出。

- 直接模式会话中 Jupyter notebook 编辑器现默认延迟加载，初始请求工具列表减少约 1,128 字节。 ([#19387](https://github.com/QwenLM/qwen-code/pull/19387))
- Direct 模式系统提示、启动提醒和六个工具描述已精简，减少了首轮提示的体积。 ([#19388](https://github.com/QwenLM/qwen-code/pull/19388))
- 当命令已在工具调用中时，Direct 和 ACP shell 结果现在省略 Command 头，减少重复输出。 ([#19383](https://github.com/QwenLM/qwen-code/pull/19383))
- 会话详情弹窗中的紧凑 Autofix 操作现在会在该对话中就地运行 /autofix-pr，而不再打开新会话。 ([#19296](https://github.com/QwenLM/qwen-code/pull/19296))
- 在 Web Shell 中新建的 GitHub 和 GitLab 频道现在默认关闭群组访问，需操作者显式选择 Open、Allowlist 或 Pairing。 ([#19374](https://github.com/QwenLM/qwen-code/pull/19374))

#### 其他变更

- 新增带缓存的独立 PR 克隆辅助工具，支持浅克隆对象缓存与锁恢复，并接入本地容器验证流程。 ([#19136](https://github.com/QwenLM/qwen-code/pull/19136))
- 两份移动端输入框设计指南现包含逐状态索引，链接全部十五张浅色和深色截图。 ([#19122](https://github.com/QwenLM/qwen-code/pull/19122))
- Web 搜索文档现涵盖 SerpApi 的 extract 工具，可用于读取页面、映射 URL 和抓取，与 search 并列。 ([#18647](https://github.com/QwenLM/qwen-code/pull/18647))
- 通过轮询清理处理器在成功和失败时结束子代理等待，恢复托管工具 Turn 的文件大小限制。 ([#19306](https://github.com/QwenLM/qwen-code/pull/19306))
- Prettier 缓存改用运行器本地持久缓存而非 GitHub Actions 缓存，减少此前回归后的格式检查耗时。 ([#19294](https://github.com/QwenLM/qwen-code/pull/19294))
- 英文和中文 Rust 转录索引设计文档现已标记为已实现，并将亚毫秒续接说明限定为典型的亚 KiB 追加场景。 ([#19342](https://github.com/QwenLM/qwen-code/pull/19342))
- 多工作区运行时目录清理现在会在拆除时对 ENOTEMPTY 竞争进行重试，避免测试套件不稳定失败，且不改变测试行为。 ([#19332](https://github.com/QwenLM/qwen-code/pull/19332))
- 加固 PR 验证克隆助手：自动加深检查失败即报错、按 PID 清理暂存目录，并跟踪缓存深度。 ([#19357](https://github.com/QwenLM/qwen-code/pull/19357))
- 新增回归测试，固定有界目录头部扫描的快速路径行为，包括单次打开读取、读取偏移序列及 64–128 KiB 缓冲区处理。 ([#19339](https://github.com/QwenLM/qwen-code/pull/19339))
- 文档说明旧版 autofix-pr 监视会以默认设置重启，并新增针对所有者身份匹配的回归测试。 ([#19347](https://github.com/QwenLM/qwen-code/pull/19347))
- 子代理工具步骤测试改为通过共享 agent loop 运行，覆盖 legacy loop、共享 loop 和 kernel，为移除旧路径做准备。 ([#19373](https://github.com/QwenLM/qwen-code/pull/19373))
- Headless 会话现在始终使用共享 agent loop，旧版循环及其 headless 专用开关设置已被移除。 ([#19354](https://github.com/QwenLM/qwen-code/pull/19354))
- Web-shell PR 可视化预览现在发布到共享的 GitHub assets 仓库而非阿里云 OSS，移除了静态 AccessKey 密钥。 ([#19384](https://github.com/QwenLM/qwen-code/pull/19384))
- serve: let create_sub_session run on a linked daemon ([#19361](https://github.com/QwenLM/qwen-code/pull/19361))
- 发布流程的阿里云 OSS 同步改用 GitHub Actions OIDC 和短期 STS 凭证认证，不再使用长期 AccessKey 密钥。 ([#19376](https://github.com/QwenLM/qwen-code/pull/19376))
- 新增 MySQL 8.4 验收测试，覆盖 Hosted 清理保留重放与 schema 回滚，保留功能仍默认关闭。 ([#19397](https://github.com/QwenLM/qwen-code/pull/19397))
- web-shell 浏览器 E2E 冒烟测试现在仅在可信路径过滤检测到相关改动时运行，不再对每个完整配置 PR 都执行。 ([#19351](https://github.com/QwenLM/qwen-code/pull/19351))
- 将 TypeScript 文件大小棘轮重新锚定到当前 main 的行数，不增加余量，后续增长仍会导致 CI 失败。 ([#19404](https://github.com/QwenLM/qwen-code/pull/19404))
- 将 Rust 双轨用量扫描器设计文档（中英文）更新为已实现状态，并关联后续跟踪 issue。 ([#19365](https://github.com/QwenLM/qwen-code/pull/19365))
- 在 core 中共享 128 KiB catalog 头部缓冲区常量，新增快速失败的大小校验，并复用 managed 会话头部子类型常量。 ([#19400](https://github.com/QwenLM/qwen-code/pull/19400))

### Complete Change List (64 pull requests)

#### Features

- managed-agent: enforce maxTurns for extension subagents ([#19280](https://github.com/QwenLM/qwen-code/pull/19280)) by @doudouOUC
- release: add linux-riscv64 native package for session-scan ([#19284](https://github.com/QwenLM/qwen-code/pull/19284)) by @wenshao
- core: add Rust dual-track usage replay and token ledger aggregation ([#19321](https://github.com/QwenLM/qwen-code/pull/19321)) by @wenshao
- core: accelerate cold session artifact library scanning with Rust helper ([#19318](https://github.com/QwenLM/qwen-code/pull/19318)) by @wenshao
- vscode: localize the companion manifest entry points ([#19371](https://github.com/QwenLM/qwen-code/pull/19371)) by @yiliang114
- serve: let create_sub_session run on a linked daemon ([#19361](https://github.com/QwenLM/qwen-code/pull/19361)) by @qqqys

#### Bug Fixes

- cli: restore the hosted tool turn file-size limit ([#19306](https://github.com/QwenLM/qwen-code/pull/19306)) by @yiliang114
- managed-agent: stop renewing a queued Hosted prompt once its holder is dead ([#19302](https://github.com/QwenLM/qwen-code/pull/19302)) by @doudouOUC
- web-shell: run session hover tooltip autofix in that session, in place ([#19296](https://github.com/QwenLM/qwen-code/pull/19296)) by @wenshao
- managed-agent: keep default Hosted delivery in id order and count undriven recovered Turns ([#19313](https://github.com/QwenLM/qwen-code/pull/19313)) by @doudouOUC
- serve: skip fs.watch in macOS persisted session catalog cache ([#19295](https://github.com/QwenLM/qwen-code/pull/19295)) by @wenshao
- core: continue bounded catalog head scan past large early snapshots ([#19319](https://github.com/QwenLM/qwen-code/pull/19319)) by @wenshao
- core: reuse cached transcript index during cold session restore ([#19323](https://github.com/QwenLM/qwen-code/pull/19323)) by @wenshao
- desktop: make the rpm dependency metadata resolvable ([#19301](https://github.com/QwenLM/qwen-code/pull/19301)) by @yiliang114
- cli: retry multi-workspace runtime-dir cleanup ([#19332](https://github.com/QwenLM/qwen-code/pull/19332)) by @yiliang114
- deps: clear high and critical production CVE audit findings ([#19298](https://github.com/QwenLM/qwen-code/pull/19298)) by @yiliang114
- vscode: wrap long model names in the compact picker ([#19300](https://github.com/QwenLM/qwen-code/pull/19300)) by @yiliang114
- vscode: run the bundled CLI under a system Node on Linux ([#19293](https://github.com/QwenLM/qwen-code/pull/19293)) by @yiliang114
- acp: preserve unanswered questions on lifecycle interruption ([#19107](https://github.com/QwenLM/qwen-code/pull/19107)) by @liuxuely0626
- preserve selected approval policy in Plan mode ([#19052](https://github.com/QwenLM/qwen-code/pull/19052)) by @liuxuely0626
- verify-pr: harden auto-deepen checks, PID-aware staging reaper, and cache depth tracking ([#19357](https://github.com/QwenLM/qwen-code/pull/19357)) by @wenshao
- agents: keep A2A tasks recoverable after transcript read errors ([#19224](https://github.com/QwenLM/qwen-code/pull/19224)) by @water-in-stone
- cli: extract Session prompt helpers to restore TS file-size ratchet ([#19362](https://github.com/QwenLM/qwen-code/pull/19362)) by @qqqys
- core: guard large JS-fallback delta hashing and align JS prefix-reader hardening ([#19352](https://github.com/QwenLM/qwen-code/pull/19352)) by @wenshao
- managed-agent: end a delivered Hosted request at its stored deadline ([#19355](https://github.com/QwenLM/qwen-code/pull/19355)) by @doudouOUC
- vscode: allow blob-backed artifact previews in the companion CSP ([#19359](https://github.com/QwenLM/qwen-code/pull/19359)) by @yiliang114
- vscode: bound the Node resolver sweep with one probe budget ([#19358](https://github.com/QwenLM/qwen-code/pull/19358)) by @yiliang114
- cli: poll again at once after a new placement-only Hosted claim ([#19367](https://github.com/QwenLM/qwen-code/pull/19367)) by @doudouOUC
- channels: create GitHub and GitLab channels with group access disabled ([#19374](https://github.com/QwenLM/qwen-code/pull/19374)) by @qqqys
- managed-agent: close open Hosted requests once their holder loses ownership ([#19385](https://github.com/QwenLM/qwen-code/pull/19385)) by @doudouOUC
- web-shell: keep manual tool toggles and guard host file opens ([#19370](https://github.com/QwenLM/qwen-code/pull/19370)) by @yiliang114
- core: fit the subscription thinking budget under max_tokens on qwen4 ([#19382](https://github.com/QwenLM/qwen-code/pull/19382)) by @qqqys
- core: review calls to trusted MCP servers in AUTO mode ([#19379](https://github.com/QwenLM/qwen-code/pull/19379)) by @qqqys
- chore(repo): re-anchor TS file-size ratchet to main 6ebca69bd ([#19404](https://github.com/QwenLM/qwen-code/pull/19404)) by @yiliang114

#### Performance

- managed-agent: deliver Hosted prompts only into free Harness Turn slots ([#19289](https://github.com/QwenLM/qwen-code/pull/19289)) by @doudouOUC
- verify-pr: add cached standalone PR clone helper ([#19136](https://github.com/QwenLM/qwen-code/pull/19136)) by @wenshao
- ci: persist Prettier cache under runner-local XDG_CACHE_HOME ([#19294](https://github.com/QwenLM/qwen-code/pull/19294)) by @yiliang114
- core: describe a Hosted journal commit without re-validating its copy ([#19305](https://github.com/QwenLM/qwen-code/pull/19305)) by @doudouOUC
- core: read a persisted Hosted definition once for the commits that close over it ([#19316](https://github.com/QwenLM/qwen-code/pull/19316)) by @doudouOUC
- cli: coalesce streamed Hosted text into fewer journal commits ([#19314](https://github.com/QwenLM/qwen-code/pull/19314)) by @doudouOUC
- managed-agent: read inline Session resources without a read lease ([#19320](https://github.com/QwenLM/qwen-code/pull/19320)) by @doudouOUC
- serve: eliminate main-thread sync I/O in catalog cache, sidecar enrichment, and restart recovery ([#19326](https://github.com/QwenLM/qwen-code/pull/19326)) by @wenshao
- core: single-pass SHA-256 in Rust transcript pruner and parallel incremental prefix verification ([#19325](https://github.com/QwenLM/qwen-code/pull/19325)) by @wenshao
- managed-agent: commit a journal transaction with fewer statements ([#19324](https://github.com/QwenLM/qwen-code/pull/19324)) by @doudouOUC
- managed-agent: read the Turn once per Hosted event ingest push ([#19328](https://github.com/QwenLM/qwen-code/pull/19328)) by @doudouOUC
- chore(serve): bound reconcile ledger reads, remove unused sync reader, and deduplicate async helpers ([#19344](https://github.com/QwenLM/qwen-code/pull/19344)) by @wenshao
- core: optimize ledger hot path and pin afterMs recheck ok-witness (#19364) ([#19368](https://github.com/QwenLM/qwen-code/pull/19368)) by @wenshao
- core: defer notebook editing by default ([#19387](https://github.com/QwenLM/qwen-code/pull/19387)) by @DragonnZhang
- core: trim first-turn prompt and tool descriptions ([#19388](https://github.com/QwenLM/qwen-code/pull/19388)) by @DragonnZhang
- core: omit duplicate shell commands from direct results ([#19383](https://github.com/QwenLM/qwen-code/pull/19383)) by @DragonnZhang
- ci: path-filter web-shell E2E smoke via trusted PR classifier ([#19351](https://github.com/QwenLM/qwen-code/pull/19351)) by @yiliang114
- core: persist bounded cross-process transcript index cache ([#19350](https://github.com/QwenLM/qwen-code/pull/19350)) by @wenshao

#### Documentation

- web-shell: link mobile composer screenshots from both designs ([#19122](https://github.com/QwenLM/qwen-code/pull/19122)) by @Barzabel
- design: mark rust transcript index design as implemented ([#19342](https://github.com/QwenLM/qwen-code/pull/19342)) by @wenshao
- design: mark Rust dual-track usage scanner design implemented (#19321) ([#19365](https://github.com/QwenLM/qwen-code/pull/19365)) by @wenshao

#### Internal Changes

- Add extract tool to SerpApi in web search ([#18647](https://github.com/QwenLM/qwen-code/pull/18647)) by @pulkitchowdry
- test(core,docs): harden bounded catalog head scan coverage and simplify helper ([#19339](https://github.com/QwenLM/qwen-code/pull/19339)) by @wenshao
- test(web-shell): harden session autofix owner-identity coverage and document legacy ended-watch restart ([#19347](https://github.com/QwenLM/qwen-code/pull/19347)) by @wenshao
- test(core): run subagent tool-step tests through the agent loop ([#19373](https://github.com/QwenLM/qwen-code/pull/19373)) by @qqqys
- refactor(cli): remove headless's legacy agent loop ([#19354](https://github.com/QwenLM/qwen-code/pull/19354)) by @qqqys
- ci(web-shell): host PR visual previews in GitHub assets repo instead of OSS ([#19384](https://github.com/QwenLM/qwen-code/pull/19384)) by @yiliang114
- ci(release): authenticate Aliyun OSS release syncs via OIDC ([#19376](https://github.com/QwenLM/qwen-code/pull/19376)) by @yiliang114
- test(managed-agent): add MySQL 8.4 Hosted cleanup retention replay and schema rollback acceptance ([#19397](https://github.com/QwenLM/qwen-code/pull/19397)) by @doudouOUC
- chore(core): share catalog head buffer constant and reuse managed header subtype ([#19400](https://github.com/QwenLM/qwen-code/pull/19400)) by @wenshao

**Full Changelog**: https://github.com/QwenLM/qwen-code/compare/v0.29.5...v0.29.6

## [0.29.5](https://github.com/QwenLM/qwen-code/releases/tag/v0.29.5) - 2026-12-06

### Highlights

- Session-scoped JavaScript REPL Tool Mode shares one QuickJS runtime across calls in the same live session. ([#18997](https://github.com/QwenLM/qwen-code/pull/18997))
- Opt-in confined Shell profile for Hosted Agent Sessions isolates commands with read-only images, private temp storage, and no networking. ([#18155](https://github.com/QwenLM/qwen-code/pull/18155))
- Managed Agent extension packages can declare per-server MCP trust, gated by a fail-closed operator policy; MCP definitions accept description and discoveryTimeoutMs. ([#19173](https://github.com/QwenLM/qwen-code/pull/19173), [#19178](https://github.com/QwenLM/qwen-code/pull/19178))
- Extension subagents can declare an approvalMode frontmatter field, and extension-published Skill tool allowlists are supported via control-plane policy. ([#19176](https://github.com/QwenLM/qwen-code/pull/19176), [#19169](https://github.com/QwenLM/qwen-code/pull/19169))
- Large session transcripts index faster via a multi-threaded Rust pruner and background prefix hashing, and cross-session search gains a Rust fast path. ([#19163](https://github.com/QwenLM/qwen-code/pull/19163), [#19167](https://github.com/QwenLM/qwen-code/pull/19167))
- Fixes Hosted Harness reliability: skill grants in writable transactions, lost 202 replies adopted on next push, and lease renewal stopped on work-poll stall. ([#19242](https://github.com/QwenLM/qwen-code/pull/19242), [#19233](https://github.com/QwenLM/qwen-code/pull/19233), [#19139](https://github.com/QwenLM/qwen-code/pull/19139))

### Breaking Changes

No known breaking changes.

### Hosted Agent reliability

Fixes and hardening for Hosted Harness sessions, leases, and recovery.

- managed-agent: stop activation lease renewal on Hosted Harness work-poll stall ([#19139](https://github.com/QwenLM/qwen-code/pull/19139))
- A Session warming while another binding is DRAINING now gets a retryable refusal and waits for the drain instead of a hard 409, while unresolved outcomes still block replacement. ([#19124](https://github.com/QwenLM/qwen-code/pull/19124))
- Hardens draining-placement retryability by evaluating all overlapping blocking bindings and only returning a retryable conflict when every one is a requested drain. ([#19144](https://github.com/QwenLM/qwen-code/pull/19144))
- Fixes Hosted and EventTransport recovery failures in Java runs, including wake worker claims, event-push routing, and coordinator restart handling during DRAINING. ([#19170](https://github.com/QwenLM/qwen-code/pull/19170))
- Skill grants now run in a writable transaction, fixing HTTP 500 errors when Hosted Harness requests skills in a new Session. ([#19242](https://github.com/QwenLM/qwen-code/pull/19242))
- Turns whose 202 reply was lost are now adopted on the next event push, so settled Turns no longer stay stuck in ACCEPTED. ([#19233](https://github.com/QwenLM/qwen-code/pull/19233))
- Ingest-settled prompts are now retired without a status probe, removing an extra work-poll round trip for later Turns on the same Session. ([#19250](https://github.com/QwenLM/qwen-code/pull/19250))
- The Harness reply deadline now starts at delivery rather than queue time, so time spent queued no longer counts against the holder's answer window. ([#19270](https://github.com/QwenLM/qwen-code/pull/19270))
- Hosted Harness now skips expired Session requests and uses exponential backoff for event ingest, reducing wasted work and load. ([#19251](https://github.com/QwenLM/qwen-code/pull/19251))
- Hosted Harness now skips instance counter computation while accepting work, reducing event-loop load; counters are still computed when draining. ([#19191](https://github.com/QwenLM/qwen-code/pull/19191))
- Hosted Harness work polls now stay open while claims are loading, and the Harness pauses only after replies containing nothing but re-offers. ([#19194](https://github.com/QwenLM/qwen-code/pull/19194))
- managed-agent: serialize work-poll claims and bound lifecycle claim guards ([#19202](https://github.com/QwenLM/qwen-code/pull/19202))

### Managed Agent extensions & MCP

New controls for extension packages, MCP servers, skills, and subagents.

- Managed Agent extension packages can now declare per-server MCP trust, gated by a fail-closed operator policy. ([#19173](https://github.com/QwenLM/qwen-code/pull/19173))
- Extension MCP server definitions now accept optional description and discoveryTimeoutMs options across stdio, SSE, and streamable HTTP, with invalid values rejected. ([#19178](https://github.com/QwenLM/qwen-code/pull/19178))
- Extension-published Skill tool allowlists are now supported in Managed Agent via a control-plane permission policy and durable session-scoped activation records. ([#19169](https://github.com/QwenLM/qwen-code/pull/19169))
- Extension subagents can now declare an approvalMode frontmatter field, with valid modes preserved at compile time and malformed values rejected. ([#19176](https://github.com/QwenLM/qwen-code/pull/19176))
- managed-agent-server: preserve extension package upload 413/5xx status ([#19112](https://github.com/QwenLM/qwen-code/pull/19112))
- Adds a caller deadline to extension source import so stalled preparation stops in time and returns a retryable HTTP 504 error. ([#19168](https://github.com/QwenLM/qwen-code/pull/19168))

### Sandboxed execution

Opt-in isolation profiles for agent commands and PR verification.

- Adds an opt-in confined Shell profile for Hosted Agent Sessions that isolates commands with read-only images, private temp storage, and no networking. ([#18155](https://github.com/QwenLM/qwen-code/pull/18155))
- Adds an opt-in bwrap sandbox backend for /verify-pr rounds classified as trusted-shared-kernel on Linux hosts. ([#18858](https://github.com/QwenLM/qwen-code/pull/18858))

### Web Shell & session UI

Interface improvements for PR indicators, session viewing, and channel setup.

- Web Shell PR attention indicators now use distinct semantic icons and a fast rich legend tooltip, with overlapping hover cards suppressed for clarity. ([#19158](https://github.com/QwenLM/qwen-code/pull/19158))
- Adds a read-only Open session drawer to live Qwen Agent Host run cards, showing recent messages while leaving the source chat and daemon connection intact. ([#19119](https://github.com/QwenLM/qwen-code/pull/19119))
- Lets embedding hosts restrict which channel setup types WebShell offers, such as limiting DingTalk to Webhook only, while existing connections keep their editors. ([#19143](https://github.com/QwenLM/qwen-code/pull/19143))
- Malformed session PR snapshots no longer lose PR bindings, and Web Shell's /pr command can now recover unreadable sidecars. ([#19197](https://github.com/QwenLM/qwen-code/pull/19197))
- web-shell: keep the collapsed-composer stop FAB quiet on touch ([#19288](https://github.com/QwenLM/qwen-code/pull/19288))

### Search & indexing performance

Faster transcript indexing, cross-session search, and workspace watching.

- Large session transcripts now index faster via a multi-threaded Rust pruner and background prefix hashing, speeding cold and incremental indexing. ([#19163](https://github.com/QwenLM/qwen-code/pull/19163))
- Cross-session content search now uses a Rust-accelerated fast path while keeping ownership checks and fallback behavior in TypeScript. ([#19167](https://github.com/QwenLM/qwen-code/pull/19167))
- Adds a batch watch-listing route for daemon workspaces and speeds up Web Shell watch polling with batching, background tab pausing, and adaptive refresh. ([#19155](https://github.com/QwenLM/qwen-code/pull/19155))
- serve: prune ignored subtrees at glob walk time and batch resolution ([#19203](https://github.com/QwenLM/qwen-code/pull/19203))

### Hosted model & storage efficiency

Reduces overhead in model request commits and database access paths.

- Hosted model requests are now committed without re-parsing the snapshot, cutting CPU and memory use on every model round. ([#19274](https://github.com/QwenLM/qwen-code/pull/19274))
- Hosted model request commits now reuse the stored snapshot declaration instead of fetching and re-parsing it, reducing overhead. ([#19287](https://github.com/QwenLM/qwen-code/pull/19287))
- Consolidates database lock-clause detection, removes duplicate connection checkouts in session admission, and adds regression tests for lease and tool-result claiming paths. ([#19140](https://github.com/QwenLM/qwen-code/pull/19140))
- Fixes a MySQL storage lock-order integration test regression and removes over-defensive lock checks, brittle unit tests, and unnecessary exclusive locks on read-only verification. ([#19147](https://github.com/QwenLM/qwen-code/pull/19147))

### Tools & runtime options

New tool modes, provider presets, and packaging changes.

- Adds a session-scoped JavaScript REPL Tool Mode option that shares one QuickJS runtime across calls in the same live session. ([#18997](https://github.com/QwenLM/qwen-code/pull/18997))
- providers: add MiniMax-M4 to the MiniMax preset ([#19152](https://github.com/QwenLM/qwen-code/pull/19152))
- Vendored native binaries are split into five per-platform optional npm packages, shrinking the main package download. ([#19268](https://github.com/QwenLM/qwen-code/pull/19268))
- Adopts the TypeScript 7.0.2 native compiler for tsc commands while keeping TypeScript 5.8.3 for tooling, and fixes ES2024 fetch type errors. ([#19101](https://github.com/QwenLM/qwen-code/pull/19101))
- Stops shipping the Rust source for the session-scan helper in the published npm package while still including all three platform binaries. ([#19206](https://github.com/QwenLM/qwen-code/pull/19206))

### CLI & build fixes

Fixes for CLI retries, runner updates, and packaging budgets.

- cli: back off worktree retention retries after capture failures ([#19215](https://github.com/QwenLM/qwen-code/pull/19215))
- The ECS runner update workflow now waits until the new package tarball is actually downloadable, preventing failed updates that left pools on the old CLI. ([#19153](https://github.com/QwenLM/qwen-code/pull/19153))
- The npm package unpacked-size budget is raised from 160 MiB to 161 MiB, fixing the failing nightly TUI parity run. ([#19240](https://github.com/QwenLM/qwen-code/pull/19240))
- Compound heredoc commands now parse at most once during permission checks, preventing event-loop freezes and daemon liveness terminations. ([#18869](https://github.com/QwenLM/qwen-code/pull/18869))
- Restores read metadata for normalized empty results so zero-byte file reads keep their structured fields and full line range. ([#19148](https://github.com/QwenLM/qwen-code/pull/19148))
- Sub-agent transcript files are now created with owner-only permissions on POSIX systems and fail closed on unsafe paths. ([#19239](https://github.com/QwenLM/qwen-code/pull/19239))

### Other Changes

- Marks the Rust session scanner design docs as implemented, recording the merged PR, squash commit, and follow-up hardening issue. ([#19117](https://github.com/QwenLM/qwen-code/pull/19117))
- Adds PR-scoped cancel-in-progress to five specialized workflows and narrows path filters on four PR workflows so docs and unrelated tests skip heavy lanes. ([#19091](https://github.com/QwenLM/qwen-code/pull/19091))
- Documents a shared remote-session access design that keeps the source conversation open while a separate panel works on a validated target session. ([#19004](https://github.com/QwenLM/qwen-code/pull/19004))
- Restores PR lifecycle automation by routing events through Qwen Triage so approval gates, review, and labeling workflows run again. ([#19154](https://github.com/QwenLM/qwen-code/pull/19154))
- The build no longer generates an unused version and commit-hash module in the core package; it is now written only for the CLI package that imports it. ([#18084](https://github.com/QwenLM/qwen-code/pull/18084))
- Removes the legacy conditional Git workflow prompt and its repository detection from the core prompt builder, along with obsolete Git-only tests. ([#19187](https://github.com/QwenLM/qwen-code/pull/19187))
- design: record PR #19167 merge commit and tracking issue #19200 ([#19201](https://github.com/QwenLM/qwen-code/pull/19201))
- The Helm chart gains an optional harness.maxSessions value to cap resident Sessions per Harness Pod, with validation and updated docs. ([#19196](https://github.com/QwenLM/qwen-code/pull/19196))
- Headless prompts may now ask questions, and workflow and subagent guidance is simplified by removing redundant or overly broad rules. ([#19195](https://github.com/QwenLM/qwen-code/pull/19195))
- core: list deferred tool names by default ([#19193](https://github.com/QwenLM/qwen-code/pull/19193))
- Removes the bundled new-app skill and legacy prompt rules, including the blanket ban on reverting the agent's own changes and mandatory shell-command explanations. ([#19190](https://github.com/QwenLM/qwen-code/pull/19190))
- Registers HarnessRules in three verification test contexts so affected Managed Agent tests no longer fail during setup; no production behavior changes. ([#19204](https://github.com/QwenLM/qwen-code/pull/19204))
- Moves the Hosted Shell Unicode acceptance guide from the repository root into the E2E documentation directory and updates relative links. ([#19189](https://github.com/QwenLM/qwen-code/pull/19189))
- Stabilizes parked handoff and journal restore test fixtures by synchronizing approval release timing and allowing independent reads of committed transactions. ([#19212](https://github.com/QwenLM/qwen-code/pull/19212))
- test(managed-agent): wait for release in all parked handoff fixtures ([#19219](https://github.com/QwenLM/qwen-code/pull/19219))
- test(ci): cover incremental oxlint lane orchestration and fix AGENTS.md lint comment ([#19213](https://github.com/QwenLM/qwen-code/pull/19213))
- ci: parallelize the shellcheck lane with bounded xargs -P ([#19214](https://github.com/QwenLM/qwen-code/pull/19214))
- test(qqbot): check retained text counts on cron retry exits ([#19210](https://github.com/QwenLM/qwen-code/pull/19210))
- test(managed-agent): isolate MySQL user message queue fixtures ([#19228](https://github.com/QwenLM/qwen-code/pull/19228))
- Arabic overload diagnostics now isolate comparison thresholds so they read correctly in right-to-left text, along with other review fixes. ([#19134](https://github.com/QwenLM/qwen-code/pull/19134))
- GitHub helper tests now run four files in parallel and full Prettier scans are cached, speeding up the Lint & Static CI job. ([#19241](https://github.com/QwenLM/qwen-code/pull/19241))

### 中文摘要

#### 亮点

- 会话级 JavaScript REPL 工具模式在同一会话内共享一个 QuickJS 运行时。 ([#18997](https://github.com/QwenLM/qwen-code/pull/18997))
- 托管代理会话新增可选受限 Shell 配置，命令使用只读镜像、私有临时存储且无网络访问。 ([#18155](https://github.com/QwenLM/qwen-code/pull/18155))
- Managed Agent 扩展包可声明每个 MCP 服务器的 trust，由默认拒绝的运维策略控制；MCP 定义支持 description 和 discoveryTimeoutMs。 ([#19173](https://github.com/QwenLM/qwen-code/pull/19173), [#19178](https://github.com/QwenLM/qwen-code/pull/19178))
- 扩展子代理可声明 approvalMode，扩展发布的 Skill 工具允许列表通过控制面策略支持。 ([#19176](https://github.com/QwenLM/qwen-code/pull/19176), [#19169](https://github.com/QwenLM/qwen-code/pull/19169))
- 大型会话记录通过多线程 Rust 裁剪器和后台前缀哈希加快索引，跨会话搜索新增 Rust 快速路径。 ([#19163](https://github.com/QwenLM/qwen-code/pull/19163), [#19167](https://github.com/QwenLM/qwen-code/pull/19167))
- 修复 Hosted Harness 可靠性：Skill grants 使用可写事务、丢失的 202 回复在下次推送时采纳、工作轮询停顿时停止租约续期。 ([#19242](https://github.com/QwenLM/qwen-code/pull/19242), [#19233](https://github.com/QwenLM/qwen-code/pull/19233), [#19139](https://github.com/QwenLM/qwen-code/pull/19139))

#### 托管代理可靠性

修复并加固 Hosted Harness 会话、租约与恢复流程。

- 当 Hosted Harness work-poll 看门狗检测到停顿时停止 writer 和 activation 租约续期，会话查找改为不区分大小写，并对迟到的在途请求立即停止续期。 ([#19139](https://github.com/QwenLM/qwen-code/pull/19139))
- 当另一绑定处于 DRAINING 时，预热会话现在收到可重试拒绝并等待排空完成，而非硬性 409；未解决的结果状态仍会阻止替换。 ([#19124](https://github.com/QwenLM/qwen-code/pull/19124))
- 通过评估所有重叠的阻塞绑定来加固排空放置的可重试性，仅当全部为请求的排空时才返回可重试冲突。 ([#19144](https://github.com/QwenLM/qwen-code/pull/19144))
- 修复 Java 运行中 Hosted 与 EventTransport 的恢复失败，包括唤醒任务认领、事件推送路由及 DRAINING 期间协调器重启处理。 ([#19170](https://github.com/QwenLM/qwen-code/pull/19170))
- Skill grants 现在在可写事务中运行，修复了 Hosted Harness 在新 Session 中请求技能时的 HTTP 500 错误。 ([#19242](https://github.com/QwenLM/qwen-code/pull/19242))
- 202 回复丢失的 Turn 现在会在下次事件推送时被采纳，已完成的 Turn 不再卡在 ACCEPTED 状态。 ([#19233](https://github.com/QwenLM/qwen-code/pull/19233))
- 由事件摄取完成的提示现在无需状态探测即可退役，消除了同一 Session 后续 Turn 的额外工作轮询往返。 ([#19250](https://github.com/QwenLM/qwen-code/pull/19250))
- Harness 回复截止时间现在从投递时开始计算而非排队时，排队时间不再占用持有者的应答窗口。 ([#19270](https://github.com/QwenLM/qwen-code/pull/19270))
- Hosted Harness 现在会跳过已过期的 Session 请求，并对事件摄取采用指数退避，减少无效工作和负载。 ([#19251](https://github.com/QwenLM/qwen-code/pull/19251))
- Hosted Harness 在接受工作时跳过实例计数器计算以降低事件循环负载，进入排空时仍照常计算。 ([#19191](https://github.com/QwenLM/qwen-code/pull/19191))
- Hosted Harness 工作轮询在认领加载期间保持打开，且仅在回复只含重新提供时暂停。 ([#19194](https://github.com/QwenLM/qwen-code/pull/19194))
- managed-agent: serialize work-poll claims and bound lifecycle claim guards ([#19202](https://github.com/QwenLM/qwen-code/pull/19202))

#### 托管代理扩展与 MCP

扩展包、MCP 服务器、技能与子代理的新控制能力。

- Managed Agent 扩展包现可声明每个 MCP 服务器的 trust，由默认拒绝的运维策略控制。 ([#19173](https://github.com/QwenLM/qwen-code/pull/19173))
- 扩展 MCP 服务器定义现支持可选的 description 和 discoveryTimeoutMs 选项，覆盖 stdio、SSE 和 streamable HTTP，并拒绝无效值。 ([#19178](https://github.com/QwenLM/qwen-code/pull/19178))
- Managed Agent 现通过控制面权限策略和持久化的会话级激活记录，支持扩展发布的 Skill 工具允许列表。 ([#19169](https://github.com/QwenLM/qwen-code/pull/19169))
- 扩展子代理现可在 frontmatter 中声明 approvalMode，编译时保留有效模式并拒绝无效值。 ([#19176](https://github.com/QwenLM/qwen-code/pull/19176))
- managed-agent-server: preserve extension package upload 413/5xx status ([#19112](https://github.com/QwenLM/qwen-code/pull/19112))
- 扩展源码导入新增调用方截止时间，超时即停止准备并返回可重试的 HTTP 504 错误。 ([#19168](https://github.com/QwenLM/qwen-code/pull/19168))

#### 沙箱执行

为代理命令与 PR 验证提供可选的隔离配置。

- 为托管代理会话新增可选受限 Shell 配置，命令使用只读镜像、私有临时存储且无网络访问。 ([#18155](https://github.com/QwenLM/qwen-code/pull/18155))
- 为 Linux 主机上标记为 trusted-shared-kernel 的 /verify-pr 轮次新增可选的 bwrap 沙箱后端。 ([#18858](https://github.com/QwenLM/qwen-code/pull/18858))

#### Web Shell 与会话界面

PR 指示器、会话查看与渠道设置的界面改进。

- Web Shell 的 PR 关注指示器改用清晰的语义图标和快速富文本图例提示，并抑制重叠的悬浮卡片。 ([#19158](https://github.com/QwenLM/qwen-code/pull/19158))
- 为运行中的 Qwen Agent Host 运行卡片新增只读的 Open session 抽屉，显示最近消息且不影响原聊天和守护进程连接。 ([#19119](https://github.com/QwenLM/qwen-code/pull/19119))
- 嵌入宿主可限制 WebShell 提供的渠道设置类型，例如钉钉仅提供 Webhook，现有连接仍保留原有编辑器。 ([#19143](https://github.com/QwenLM/qwen-code/pull/19143))
- 损坏的会话 PR 快照不再丢失 PR 绑定，Web Shell 的 /pr 命令现在可恢复无法读取的 sidecar。 ([#19197](https://github.com/QwenLM/qwen-code/pull/19197))
- 在触屏设备上，折叠后的移动端输入栏中停止按钮改为中性边框和弱化图标，使展开按钮成为唯一主要点击目标，同时保留停止按钮的尺寸、名称和取消功能。 ([#19288](https://github.com/QwenLM/qwen-code/pull/19288))

#### 搜索与索引性能

更快的会话记录索引、跨会话搜索与工作区监视。

- 大型会话记录现在通过多线程 Rust 裁剪器和后台前缀哈希加快索引，提升冷启动和增量索引速度。 ([#19163](https://github.com/QwenLM/qwen-code/pull/19163))
- 跨会话内容搜索新增 Rust 加速快速路径，所有权校验与回退逻辑仍由 TypeScript 负责。 ([#19167](https://github.com/QwenLM/qwen-code/pull/19167))
- 新增守护进程工作区批量监视路由，并通过批处理、后台标签暂停和自适应刷新加速 Web Shell 轮询。 ([#19155](https://github.com/QwenLM/qwen-code/pull/19155))
- serve: prune ignored subtrees at glob walk time and batch resolution ([#19203](https://github.com/QwenLM/qwen-code/pull/19203))

#### 托管模型与存储效率

降低模型请求提交与数据库访问路径的开销。

- Hosted 模型请求提交时不再重新解析快照，降低每轮模型调用的 CPU 和内存开销。 ([#19274](https://github.com/QwenLM/qwen-code/pull/19274))
- Hosted 模型请求提交现在复用已存储的快照声明，不再重新获取和解析，降低开销。 ([#19287](https://github.com/QwenLM/qwen-code/pull/19287))
- 统一数据库锁子句检测，消除会话准入中的重复连接检出，并为租约和工具结果领取路径增加回归测试。 ([#19140](https://github.com/QwenLM/qwen-code/pull/19140))
- 修复 MySQL 存储锁顺序集成测试回归，移除过度防御的锁检查、脆弱的单元测试以及只读校验中不必要的排他锁。 ([#19147](https://github.com/QwenLM/qwen-code/pull/19147))

#### 工具与运行时选项

新增工具模式、提供商预设与打包变更。

- 新增会话级 JavaScript REPL 工具模式，同一会话内的调用共享一个 QuickJS 运行时。 ([#18997](https://github.com/QwenLM/qwen-code/pull/18997))
- providers: add MiniMax-M4 to the MiniMax preset ([#19152](https://github.com/QwenLM/qwen-code/pull/19152))
- 内置原生二进制拆分为五个按平台划分的可选 npm 包，减小主包下载体积。 ([#19268](https://github.com/QwenLM/qwen-code/pull/19268))
- tsc 命令改用 TypeScript 7.0.2 原生编译器，工具链仍保留 TypeScript 5.8.3，并修复 ES2024 fetch 类型错误。 ([#19101](https://github.com/QwenLM/qwen-code/pull/19101))
- 发布 npm 包不再包含会话扫描辅助程序的 Rust 源码，但仍包含三个平台二进制文件。 ([#19206](https://github.com/QwenLM/qwen-code/pull/19206))

#### CLI 与构建修复

修复 CLI 重试、runner 更新与打包预算问题。

- cli: back off worktree retention retries after capture failures ([#19215](https://github.com/QwenLM/qwen-code/pull/19215))
- ECS runner 更新流程现在会等待新包 tarball 可下载后再继续，避免更新失败导致资源池停留在旧版 CLI。 ([#19153](https://github.com/QwenLM/qwen-code/pull/19153))
- npm 包解压后大小预算从 160 MiB 提高到 161 MiB，修复夜间 TUI 一致性测试失败。 ([#19240](https://github.com/QwenLM/qwen-code/pull/19240))
- 复合 heredoc 命令现在在权限检查中最多解析一次，避免事件循环冻结和守护进程存活终止。 ([#18869](https://github.com/QwenLM/qwen-code/pull/18869))
- 恢复规范化空结果的读取元数据，使零字节文件读取保留结构化字段和完整行范围。 ([#19148](https://github.com/QwenLM/qwen-code/pull/19148))
- 在 POSIX 系统上，子代理转录文件现在仅限所有者访问，遇到不安全路径时会安全失败。 ([#19239](https://github.com/QwenLM/qwen-code/pull/19239))

#### 其他变更

- 将 Rust session scanner 设计文档标记为已实现，并记录合并的 PR、squash commit 及后续加固跟踪 issue。 ([#19117](https://github.com/QwenLM/qwen-code/pull/19117))
- 为五个专用 workflow 增加 PR 级 cancel-in-progress，并收窄四个 PR workflow 的路径过滤，使文档和无关测试不再触发重型任务。 ([#19091](https://github.com/QwenLM/qwen-code/pull/19091))
- 记录共享远程会话访问设计：源对话保持打开，独立面板访问经过验证的目标会话。 ([#19004](https://github.com/QwenLM/qwen-code/pull/19004))
- 通过 Qwen Triage 路由事件恢复 PR 生命周期自动化，使审批门禁、审查和标签工作流重新运行。 ([#19154](https://github.com/QwenLM/qwen-code/pull/19154))
- 构建不再在 core 包中生成未使用的版本与提交哈希模块，仅为其实际使用的 CLI 包生成。 ([#18084](https://github.com/QwenLM/qwen-code/pull/18084))
- 从核心提示构建器中移除旧的条件式 Git 工作流提示及其仓库检测，并删除过时的 Git 专用测试。 ([#19187](https://github.com/QwenLM/qwen-code/pull/19187))
- design: record PR #19167 merge commit and tracking issue #19200 ([#19201](https://github.com/QwenLM/qwen-code/pull/19201))
- Helm chart 新增可选 harness.maxSessions，用于限制每个 Harness Pod 的常驻 Session 数，并附带校验和文档。 ([#19196](https://github.com/QwenLM/qwen-code/pull/19196))
- 无头提示现可提出问题，并通过移除冗余或过宽的规则简化了工作流和子代理指引。 ([#19195](https://github.com/QwenLM/qwen-code/pull/19195))
- core: list deferred tool names by default ([#19193](https://github.com/QwenLM/qwen-code/pull/19193))
- 移除内置 new-app 技能及旧提示规则，包括禁止回退自身更改和强制解释 shell 命令的要求。 ([#19190](https://github.com/QwenLM/qwen-code/pull/19190))
- 在三个验证测试上下文中注册 HarnessRules，修复受影响的 Managed Agent 测试初始化失败；不改变生产行为。 ([#19204](https://github.com/QwenLM/qwen-code/pull/19204))
- 将 Hosted Shell Unicode 验收指南从仓库根目录移至 E2E 文档目录，并更新相对链接。 ([#19189](https://github.com/QwenLM/qwen-code/pull/19189))
- 通过同步审批释放时机并允许独立读取已提交事务，稳定挂起交接与日志恢复测试夹具。 ([#19212](https://github.com/QwenLM/qwen-code/pull/19212))
- test(managed-agent): wait for release in all parked handoff fixtures ([#19219](https://github.com/QwenLM/qwen-code/pull/19219))
- test(ci): cover incremental oxlint lane orchestration and fix AGENTS.md lint comment ([#19213](https://github.com/QwenLM/qwen-code/pull/19213))
- ci: parallelize the shellcheck lane with bounded xargs -P ([#19214](https://github.com/QwenLM/qwen-code/pull/19214))
- test(qqbot): check retained text counts on cron retry exits ([#19210](https://github.com/QwenLM/qwen-code/pull/19210))
- test(managed-agent): isolate MySQL user message queue fixtures ([#19228](https://github.com/QwenLM/qwen-code/pull/19228))
- 阿拉伯语过载诊断现在隔离比较阈值，使其在从右到左文本中正确显示，并包含其他评审修复。 ([#19134](https://github.com/QwenLM/qwen-code/pull/19134))
- GitHub helper 测试现在以四个文件并行运行，完整 Prettier 扫描已缓存，加快 Lint & Static CI 任务。 ([#19241](https://github.com/QwenLM/qwen-code/pull/19241))

### Complete Change List (65 pull requests)

#### Features

- tools: add a session-scoped JavaScript REPL mode ([#18997](https://github.com/QwenLM/qwen-code/pull/18997)) by @DragonnZhang
- web-shell: let embedding hosts filter channel setup choices by type ([#19143](https://github.com/QwenLM/qwen-code/pull/19143)) by @jkxiao
- managed-agent: confine selected Hosted Workspace Shell ([#18155](https://github.com/QwenLM/qwen-code/pull/18155)) by @water-in-stone
- web-shell: clarify PR attention icons with legend tooltips and expanded details ([#19158](https://github.com/QwenLM/qwen-code/pull/19158)) by @wenshao
- managed-agent: support MCP description and discoveryTimeoutMs in extensions ([#19178](https://github.com/QwenLM/qwen-code/pull/19178)) by @doudouOUC
- serve,web-shell: add read-only Host session inspection ([#19119](https://github.com/QwenLM/qwen-code/pull/19119)) by @yiliang114
- managed-agent: support extension Skill allowedTools with permission policy ([#19169](https://github.com/QwenLM/qwen-code/pull/19169)) by @doudouOUC
- core: add Rust dual-track cross-session content search ([#19167](https://github.com/QwenLM/qwen-code/pull/19167)) by @wenshao
- managed-agent: support policy-gated MCP trust in extension packages ([#19173](https://github.com/QwenLM/qwen-code/pull/19173)) by @doudouOUC
- kubernetes: expose the Harness resident Session limit in the chart ([#19196](https://github.com/QwenLM/qwen-code/pull/19196)) by @doudouOUC
- managed-agent: support approvalMode for extension subagents ([#19176](https://github.com/QwenLM/qwen-code/pull/19176)) by @doudouOUC
- providers: add MiniMax-M4 to the MiniMax preset ([#19152](https://github.com/QwenLM/qwen-code/pull/19152)) by @SaladDay
- verify-pr: add host-orchestrated bwrap backend for trusted-shared-kernel rounds ([#18858](https://github.com/QwenLM/qwen-code/pull/18858)) by @wenshao
- release: split vendored native binaries into per-platform optional packages ([#19268](https://github.com/QwenLM/qwen-code/pull/19268)) by @wenshao

#### Bug Fixes

- managed-agent: stop activation lease renewal on Hosted Harness work-poll stall ([#19139](https://github.com/QwenLM/qwen-code/pull/19139)) by @doudouOUC
- managed-agent-server: preserve extension package upload 413/5xx status ([#19112](https://github.com/QwenLM/qwen-code/pull/19112)) by @yiliang114
- managed-agent: let a draining placement wait instead of a hard 409 ([#19124](https://github.com/QwenLM/qwen-code/pull/19124)) by @yiliang114
- managed-agent: fix storage lock order IT and trim over-defensive lock checks ([#19147](https://github.com/QwenLM/qwen-code/pull/19147)) by @doudouOUC
- managed-agent: harden draining placement retryability and warm retries ([#19144](https://github.com/QwenLM/qwen-code/pull/19144)) by @doudouOUC
- core: preserve read metadata for normalized empty results (#19036) ([#19148](https://github.com/QwenLM/qwen-code/pull/19148)) by @yiliang114
- managed-agent: bound extension source import by caller deadline ([#19168](https://github.com/QwenLM/qwen-code/pull/19168)) by @doudouOUC
- ci: gate the ECS runner update on a downloadable tarball ([#19153](https://github.com/QwenLM/qwen-code/pull/19153)) by @yiliang114
- ci: repair Hosted Java and cross-platform main failures ([#19170](https://github.com/QwenLM/qwen-code/pull/19170)) by @yiliang114
- build: keep Rust helper sources out of the published package ([#19206](https://github.com/QwenLM/qwen-code/pull/19206)) by @yiliang114
- managed-agent-server: register HarnessRules in verification test contexts ([#19204](https://github.com/QwenLM/qwen-code/pull/19204)) by @yiliang114
- cli: back off worktree retention retries after capture failures ([#19215](https://github.com/QwenLM/qwen-code/pull/19215)) by @yiliang114
- managed-agent: Use a writable transaction for skill grants ([#19242](https://github.com/QwenLM/qwen-code/pull/19242)) by @doudouOUC
- web-shell: isolate Arabic thresholds, arbitrate the slow-routes table, and pin the untested arms ([#19134](https://github.com/QwenLM/qwen-code/pull/19134)) by @wenshao
- core: prevent repeated full-command WASM parses on compound heredocs ([#18869](https://github.com/QwenLM/qwen-code/pull/18869)) by @wenshao
- core,web-shell: preserve PR bindings on malformed snapshots and allow /pr recovery ([#19197](https://github.com/QwenLM/qwen-code/pull/19197)) by @wenshao
- core: harden sub-agent transcript file permissions ([#19239](https://github.com/QwenLM/qwen-code/pull/19239)) by @yiliang114
- release: raise the npm package unpacked-size budget to 161 MiB ([#19240](https://github.com/QwenLM/qwen-code/pull/19240)) by @yiliang114
- web-shell: keep the collapsed-composer stop FAB quiet on touch ([#19288](https://github.com/QwenLM/qwen-code/pull/19288)) by @wenshao

#### Performance

- managed-agent: harden lock follow-ups and test coverage ([#19140](https://github.com/QwenLM/qwen-code/pull/19140)) by @doudouOUC
- build: adopt TypeScript 7.0.2 native compiler via dual-track alias ([#19101](https://github.com/QwenLM/qwen-code/pull/19101)) by @yiliang114
- cli: skip Hosted Harness instance counters while accepting work ([#19191](https://github.com/QwenLM/qwen-code/pull/19191)) by @doudouOUC
- managed-agent: serialize work-poll claims and bound lifecycle claim guards ([#19202](https://github.com/QwenLM/qwen-code/pull/19202)) by @doudouOUC
- core: list deferred tool names by default ([#19193](https://github.com/QwenLM/qwen-code/pull/19193)) by @DragonnZhang
- managed-agent: keep the Harness work poll open over claims already loading ([#19194](https://github.com/QwenLM/qwen-code/pull/19194)) by @doudouOUC
- serve,web-shell: batch autofix-pr watch polling and deduplicate shared clones ([#19155](https://github.com/QwenLM/qwen-code/pull/19155)) by @wenshao
- serve: prune ignored subtrees at glob walk time and batch resolution ([#19203](https://github.com/QwenLM/qwen-code/pull/19203)) by @wenshao
- ci: parallelize the shellcheck lane with bounded xargs -P ([#19214](https://github.com/QwenLM/qwen-code/pull/19214)) by @yiliang114
- cli: skip expired Hosted Harness requests and back off event ingest ([#19251](https://github.com/QwenLM/qwen-code/pull/19251)) by @doudouOUC
- core: accelerate transcript indexing with multi-threaded Rust pruner and async prefix hashing ([#19163](https://github.com/QwenLM/qwen-code/pull/19163)) by @wenshao
- managed-agent: retire ingest-settled prompts without a status probe ([#19250](https://github.com/QwenLM/qwen-code/pull/19250)) by @doudouOUC
- managed-agent: start the Harness reply deadline at delivery ([#19270](https://github.com/QwenLM/qwen-code/pull/19270)) by @doudouOUC
- core: commit Hosted model requests without re-parsing them ([#19274](https://github.com/QwenLM/qwen-code/pull/19274)) by @doudouOUC
- ci: parallelize helper tests and cache full Prettier scans ([#19241](https://github.com/QwenLM/qwen-code/pull/19241)) by @yiliang114
- core: commit a Hosted model request again without reading it back ([#19287](https://github.com/QwenLM/qwen-code/pull/19287)) by @doudouOUC

#### Documentation

- design: mark Rust session scanner design as implemented ([#19117](https://github.com/QwenLM/qwen-code/pull/19117)) by @wenshao
- design: define remote session access for delegated work ([#19004](https://github.com/QwenLM/qwen-code/pull/19004)) by @yiliang114
- design: record PR #19167 merge commit and tracking issue #19200 ([#19201](https://github.com/QwenLM/qwen-code/pull/19201)) by @wenshao
- e2e: move hosted shell guide out of root ([#19189](https://github.com/QwenLM/qwen-code/pull/19189)) by @yiliang114
- managed-agent: adopt Turn admissions whose 202 reply was lost ([#19233](https://github.com/QwenLM/qwen-code/pull/19233)) by @doudouOUC

#### Internal Changes

- ci: add PR cancel-in-progress and narrow specialized workflow paths ([#19091](https://github.com/QwenLM/qwen-code/pull/19091)) by @yiliang114
- ci: restore PR lifecycle automation under the Actions event policy ([#19154](https://github.com/QwenLM/qwen-code/pull/19154)) by @yiliang114
- chore(scripts): stop generating unused core git-commit.ts ([#18084](https://github.com/QwenLM/qwen-code/pull/18084)) by @zhangbububu
- refactor(core): remove legacy Git workflow instructions ([#19187](https://github.com/QwenLM/qwen-code/pull/19187)) by @DragonnZhang
- refactor(core): simplify workflow and subagent guidance ([#19195](https://github.com/QwenLM/qwen-code/pull/19195)) by @DragonnZhang
- refactor(core): retire new-app and legacy prompt constraints ([#19190](https://github.com/QwenLM/qwen-code/pull/19190)) by @DragonnZhang
- test(managed-agent): stabilize parked handoff and journal restore gates ([#19212](https://github.com/QwenLM/qwen-code/pull/19212)) by @yiliang114
- test(managed-agent): wait for release in all parked handoff fixtures ([#19219](https://github.com/QwenLM/qwen-code/pull/19219)) by @yiliang114
- test(ci): cover incremental oxlint lane orchestration and fix AGENTS.md lint comment ([#19213](https://github.com/QwenLM/qwen-code/pull/19213)) by @yiliang114
- test(qqbot): check retained text counts on cron retry exits ([#19210](https://github.com/QwenLM/qwen-code/pull/19210)) by @bluefateludi
- test(managed-agent): isolate MySQL user message queue fixtures ([#19228](https://github.com/QwenLM/qwen-code/pull/19228)) by @yiliang114

### New Contributors

- @zhangbububu made their first contribution in [#18084](https://github.com/QwenLM/qwen-code/pull/18084)
- @SaladDay made their first contribution in [#19152](https://github.com/QwenLM/qwen-code/pull/19152)

**Full Changelog**: https://github.com/QwenLM/qwen-code/compare/v0.29.4...v0.29.5

## [0.29.4](https://github.com/QwenLM/qwen-code/releases/tag/v0.29.4) - 2026-12-04

### Highlights

- Managed Agent internal listener supports native TLS and optional mutual TLS via named SSL bundles, with in-place certificate rotation and fail-closed validation. ([#19009](https://github.com/QwenLM/qwen-code/pull/19009))
- Web Shell adds opt-in task suggestions above the welcome composer for trusted workspaces, with cached results, host-controlled refresh, and editable prompts. ([#18928](https://github.com/QwenLM/qwen-code/pull/18928))
- Scheduled tasks with a persistent session can deliver one run's final reply to up to 16 Channel targets, recording a result per Channel. ([#18855](https://github.com/QwenLM/qwen-code/pull/18855))
- Command and HTTP hooks can set onFailure to block, turning failures on PreToolUse, UserPromptSubmit, and PermissionRequest into blocking decisions. ([#18975](https://github.com/QwenLM/qwen-code/pull/18975))
- ACP sessions in Zed, VS Code, Web Shell, channels, and the daemon now run on the event-bus kernel by default, with opt-out via settings or environment variable. ([#19012](https://github.com/QwenLM/qwen-code/pull/19012))
- Daemons can issue, list, and revoke link grants with qwen daemon link grant, letting another daemon resolve a workspace and launch streamed sub-sessions. ([#19017](https://github.com/QwenLM/qwen-code/pull/19017))

### Breaking Changes

No known breaking changes.

### Managed Agent TLS and deployment

Native TLS, mutual TLS, and scalable Helm deployments for the Managed Agent listener and control plane.

- Managed Agent's internal listener now supports native TLS and optional mutual TLS via named SSL bundles, with in-place certificate rotation and fail-closed validation. ([#19009](https://github.com/QwenLM/qwen-code/pull/19009))
- Managed Agent Helm chart now deploys separately scalable control-plane and Hosted Harness Deployments over an internal ClusterIP HTTPS Service with rolling updates. ([#19031](https://github.com/QwenLM/qwen-code/pull/19031))
- managed-agent: harden multi-replica Helm chart TLS guards and tests ([#19054](https://github.com/QwenLM/qwen-code/pull/19054))

### Managed Agent scheduling and scaling

Stateless ACP, pull-only scheduling, shared SQL contracts, and multi-replica coordination for Hosted Harness.

- Hosted Harness now uses pull scheduling only; the legacy push scheduling stack, direct HTTP mode, and transitional rollout toggles are removed across servers, templates, and docs. ([#18948](https://github.com/QwenLM/qwen-code/pull/18948))
- Managed Agent ACP v1 now runs statelessly across replicas with no sticky sessions and no hard Redis or RocketMQ LiteTopic dependency. ([#18955](https://github.com/QwenLM/qwen-code/pull/18955))
- Hosted Harness feature contracts are now stored in shared SQL with database-time leases, so all control-plane replicas converge on the same contract. ([#19022](https://github.com/QwenLM/qwen-code/pull/19022))
- Hardens the shared SQL Hosted Harness contract with safer lease margins, retry handling for transient poller failures, and reduced SQL read duplication. ([#19059](https://github.com/QwenLM/qwen-code/pull/19059))
- Side-query cancellation now propagates across replicas and survives restarts via persisted claim reconstruction, without adding any SQL tables or columns. ([#19060](https://github.com/QwenLM/qwen-code/pull/19060))
- Managed Agent cleanup retry scans now share leases and backoff state across replicas via SQL, preventing duplicate work when multiple control-plane replicas run. ([#19062](https://github.com/QwenLM/qwen-code/pull/19062))
- Pull-mode Hosted Harness workers now run without a local TCP listener, dispatching work in-process and failing closed if listener flags are supplied. ([#19063](https://github.com/QwenLM/qwen-code/pull/19063))
- Hosted Harness work polling now waits for local capabilities to load before the first poll and logs machine-readable error codes from the control plane. ([#19064](https://github.com/QwenLM/qwen-code/pull/19064))
- Lets the Hosted Harness event-push endpoint accept unattached control-plane requests without a client identifier and evicts stale attachment cache entries. ([#19076](https://github.com/QwenLM/qwen-code/pull/19076))
- Managed Agent Pull claims now verify each poller's capabilities per Session and harden locking and diagnostics for mixed Harness versions during rolling upgrades. ([#19001](https://github.com/QwenLM/qwen-code/pull/19001))
- Unbound text Sessions no longer trigger Managed Runtime warm-up or environment provisioning events, while Workspace-bound Sessions keep existing behavior. ([#19055](https://github.com/QwenLM/qwen-code/pull/19055))
- Concurrent Managed Agent Session writes now use READ COMMITTED isolation on MySQL with bounded retries for deadlock victims, reducing write failures. ([#19074](https://github.com/QwenLM/qwen-code/pull/19074))
- Reduces redundant SQL locks and Java virtual-thread pinning in the managed agent server, improving concurrency and responsiveness. ([#19102](https://github.com/QwenLM/qwen-code/pull/19102))
- Managed agent server moves object storage I/O and SHA-256 verification outside DB locks, adds composite indexes, and fixes scoped queries to use indexed lookups. ([#19103](https://github.com/QwenLM/qwen-code/pull/19103))
- Managed agent server downgrades verified read-only checks to shared locks on MySQL, defers stream locks, and adds lock-mode overloads to cut contention. ([#19104](https://github.com/QwenLM/qwen-code/pull/19104))

### Web Shell suggestions and navigation

Task and follow-up suggestions, custom sidebar entries, and richer session navigation in Web Shell.

- Web Shell adds opt-in task suggestions above the welcome composer for trusted workspaces, with cached results, host-controlled refresh, and editable prompts. ([#18928](https://github.com/QwenLM/qwen-code/pull/18928))
- Web Shell now shows clickable multi-option follow-up suggestion chips, controlled by the new ui.followupSuggestionCount setting. ([#18856](https://github.com/QwenLM/qwen-code/pull/18856))
- web-shell: reference past sessions with @ ([#18939](https://github.com/QwenLM/qwen-code/pull/18939))
- Web Shell client API now supports custom left-sidebar navigation entries and custom main-area views with active, disabled, and close states. ([#18950](https://github.com/QwenLM/qwen-code/pull/18950))
- Web Shell custom rail items gain panelKey state retention, compact-layout context, and overflow handling, plus Settings promotion and a Home hover preview fix. ([#18969](https://github.com/QwenLM/qwen-code/pull/18969))
- serve: list first-turn create_sub_session launches in the composer chip ([#18974](https://github.com/QwenLM/qwen-code/pull/18974))

### Web Shell session and PR insights

PR status badges, resilient history handling, and Generated UI controls in Web Shell.

- Web Shell GitHub PR badges now show merge conflicts, failing CI checks, review decisions, new comments, and remote head updates in session catalog, overview, picker, and details. ([#18887](https://github.com/QwenLM/qwen-code/pull/18887))
- Web Shell now keeps restored messages visible when a history read fails and shows an inline Retry action instead of auto-refetching. ([#18859](https://github.com/QwenLM/qwen-code/pull/18859))
- Turning Generated UI off in Web Shell now immediately stops running sessions from offering or accepting the tool, releases on-screen cards, and keeps saved card state. ([#18976](https://github.com/QwenLM/qwen-code/pull/18976))
- Activity previews now show a transcript-too-large notice instead of a retry button when the daemon rejects an oversized transcript, while transient failures keep retry. ([#18932](https://github.com/QwenLM/qwen-code/pull/18932))
- Speeds up persisted session catalog listing and project session ID enumeration with a parallel Rust directory scanner and improved catalog caching. ([#19011](https://github.com/QwenLM/qwen-code/pull/19011))

### Hooks and tool result integrity

Blocking hook failures and accurate truncation signals for nested and MCP tool results.

- Command and HTTP hooks can set onFailure to block, turning failures on PreToolUse, UserPromptSubmit, and PermissionRequest into blocking decisions. ([#18975](https://github.com/QwenLM/qwen-code/pull/18975))
- Nested tool results clipped at the 100,000-character limit now set truncated: true, so scripts can detect missing suffixes instead of treating partial output as complete. ([#19045](https://github.com/QwenLM/qwen-code/pull/19045))
- Large MCP responses delivered as persisted previews to JavaScript callers now report truncated: true, with the recovery notice still present in the text output. ([#19046](https://github.com/QwenLM/qwen-code/pull/19046))
- Nested tool results whose images are dropped to fit the transport frame now set truncated: true while keeping text available to the caller. ([#19047](https://github.com/QwenLM/qwen-code/pull/19047))
- FileChanged hooks now receive the first file written into a newly discovered directory even when the write lands before watch registration completes. ([#18885](https://github.com/QwenLM/qwen-code/pull/18885))

### Sessions, daemons, and ACP runtime

Event-bus ACP by default, daemon link grants, legacy session resume, and session rotation clarity.

- ACP sessions in Zed, VS Code, Web Shell, channels, and the daemon now run on the event-bus kernel by default, with opt-out via settings or environment variable. ([#19012](https://github.com/QwenLM/qwen-code/pull/19012))
- On the event-bus kernel, a cancelled ACP prompt now waits for its started tools to stop before the next prompt begins. ([#18977](https://github.com/QwenLM/qwen-code/pull/18977))
- Daemons can now issue, list, and revoke link grants with qwen daemon link grant, enabling another daemon to resolve a workspace and launch streamed sub-sessions. ([#19017](https://github.com/QwenLM/qwen-code/pull/19017))
- Qwen Code 1.0 can now list and resume historical sessions created by the legacy CLI, with no changes to the harness or legacy core packages. ([#18775](https://github.com/QwenLM/qwen-code/pull/18775))
- Session rotation notices now name the limit reached, confirm the message is handled in a new session, and note earlier messages are not carried over. ([#19014](https://github.com/QwenLM/qwen-code/pull/19014))
- Takeover cancellation now stops all pending executions before polling, and settled executions recover their original results instead of being reported as cancelled. ([#18883](https://github.com/QwenLM/qwen-code/pull/18883))
- Hosted sessions now track per-message cursors for resume, close broker fixture listeners, and apply consistent evidence retention on setup and runtime failures. ([#18884](https://github.com/QwenLM/qwen-code/pull/18884))

### Scheduled task delivery

Scheduled tasks can fan out a run's final reply to multiple Channel targets.

- Scheduled tasks with a persistent session can now deliver one run's final reply to up to 16 Channel targets, recording a result per Channel. ([#18855](https://github.com/QwenLM/qwen-code/pull/18855))

### CLI and status-line polish

Terminal layout refinements, status-line theme colors, and collapsible tool summaries.

- Polishes the CLI terminal layout with a bottom-pinned composer, centered dialogs, muted completed activity summaries, and smoother virtual scrolling and selection. ([#17541](https://github.com/QwenLM/qwen-code/pull/17541))
- Status-line items get four semantic theme colors, and the /statusline picker now previews selections live while keeping input and footer visible. ([#16122](https://github.com/QwenLM/qwen-code/pull/16122))
- Expanded tool-call summaries can now be collapsed with a second click, including after moving into committed history. ([#11837](https://github.com/QwenLM/qwen-code/pull/11837))
- Reads at or past end of file now report zero lines instead of impossible ranges, and empty ranges render correctly in live reads and replay. ([#19048](https://github.com/QwenLM/qwen-code/pull/19048))
- Mobile slash and skill menu now uses the vertical space above the keyboard, with compact one-line rows and ellipsized command names for predictable 44px touch targets. ([#19032](https://github.com/QwenLM/qwen-code/pull/19032))

### Other Changes

- CI gates now run SDK session-ID tests through the real CLI and share strict duration checks, while Serve A/B builds each revision only once. ([#18880](https://github.com/QwenLM/qwen-code/pull/18880))
- Provider docs add a Straitly section under OpenAI-compatible providers with base URL, API key setup, and a sample settings.json. ([#18193](https://github.com/QwenLM/qwen-code/pull/18193))
- Test-only change consolidating Feishu inbound-file coverage and verifying that rejected messages alone lose dedup entries without re-dispatching successful ones. ([#15518](https://github.com/QwenLM/qwen-code/pull/15518))
- Re-baselines the document export size budget to the merged tree's actual output, fixing a build failure that blocked all lanes before tests ran. ([#19015](https://github.com/QwenLM/qwen-code/pull/19015))
- Raises the Web Shell visual capture time budget on self-hosted runners from 90 to 120 minutes and updates the related assertion and guidance. ([#18852](https://github.com/QwenLM/qwen-code/pull/18852))
- Managed MySQL CI gate is unblocked by exempting the opt-in SQL performance test from the roster and making quiet-gate and durable-close checks overlap-tolerant. ([#18968](https://github.com/QwenLM/qwen-code/pull/18968))
- core: use the loaded settings path in qc-helper ([#19029](https://github.com/QwenLM/qwen-code/pull/19029))
- core: use the registered edit tool name in the qc-helper skill ([#19021](https://github.com/QwenLM/qwen-code/pull/19021))
- The SDK Java workflow now runs Hosted MySQL coverage in three parallel jobs, each with its own MySQL and cgroup resources and reports. ([#19053](https://github.com/QwenLM/qwen-code/pull/19053))
- Headless CLI unit tests now run on the shared agent loop, keeping structured output, Goal runs, teammate turns, and stream-json coverage on the only remaining path. ([#19061](https://github.com/QwenLM/qwen-code/pull/19061))
- Redundant test coverage was removed and the largest slow suites were split into smaller files, with assertions and CI shard counts unchanged. ([#18992](https://github.com/QwenLM/qwen-code/pull/18992))
- Assigns HostedAcpIT to the Workspace failsafe shard, fixing official CI Linux unit test failures caused by an unassigned Hosted class. ([#19089](https://github.com/QwenLM/qwen-code/pull/19089))
- Restricts official provider docs to vetted Tier 1 providers, excludes non-Tier-1 relays and reseller gateways, and adds a review gate for provider doc changes. ([#19071](https://github.com/QwenLM/qwen-code/pull/19071))
- Adopts a dual-track lint pipeline pairing Oxlint with a reduced concurrent ESLint pass, cutting lint overhead while keeping custom architecture and boundary rules. ([#18991](https://github.com/QwenLM/qwen-code/pull/18991))
- Keys project memory directories by a readable prefix plus a full-path hash so distinct projects, including CJK-named workspaces, no longer share memory storage. ([#18754](https://github.com/QwenLM/qwen-code/pull/18754))
- Removes a stray HTML anchor in CONTRIBUTING.md that broke the contributor-guide merge-gate guard and kept Lint & Static red on main. ([#19092](https://github.com/QwenLM/qwen-code/pull/19092))
- Runs all Java SDK CI on JDK 21, retiring the Java 11 matrix entry and standalone daemon job to save runner time while keeping lint and packaging. ([#19085](https://github.com/QwenLM/qwen-code/pull/19085))
- Fork reviews now use a job-scoped token and a root-owned proxy so model credentials stay isolated from PR-controlled processes. ([#18470](https://github.com/QwenLM/qwen-code/pull/18470))
- Added unit tests pinning the Broker observation window override and the foreground Shell timeout slack so regressions are caught. ([#19081](https://github.com/QwenLM/qwen-code/pull/19081))
- Publish-verify comments now match local /verify-pr --publish layout, with inlined evidence images and a vendored Markdown parser. ([#18912](https://github.com/QwenLM/qwen-code/pull/18912))
- The sidebar overload indicator is now clickable, opening overload diagnostics with load thresholds and slow-route hotspots, and autofix watch scans no longer stall the main thread. ([#18917](https://github.com/QwenLM/qwen-code/pull/18917))
- Sidebar multi-select gains an idle-guarded confirmed Delete action and per-workspace Select all/Deselect all, so running conversations are never force-closed. ([#18922](https://github.com/QwenLM/qwen-code/pull/18922))
- Updates the English and Simplified Chinese Web Shell PR attention signals design docs to mark the feature as implemented and reflect merged behavior. ([#19066](https://github.com/QwenLM/qwen-code/pull/19066))
- core: register autofix_pr tool on demand when bundled autofix-pr skill activates ([#19106](https://github.com/QwenLM/qwen-code/pull/19106))
- Fixes OpenAI Responses defects: tool media now moves to a user turn by default, summary-only reasoning emits a signature, and DashScope proxy dialect is honored. ([#18747](https://github.com/QwenLM/qwen-code/pull/18747))
- Hardens the PR verification lane with stricter environment allowlists, /tmp isolation, and proxy staging to block malicious install and build scripts. ([#18863](https://github.com/QwenLM/qwen-code/pull/18863))
- Removes unused CLI modules and stale ESLint allowlist entries, and adds automated tests to keep the allowlists current. ([#19026](https://github.com/QwenLM/qwen-code/pull/19026))
- core: discover Code Mode tools inside exec ([#19049](https://github.com/QwenLM/qwen-code/pull/19049))
- code-mode: expose composable, typed tool results ([#19023](https://github.com/QwenLM/qwen-code/pull/19023))
- The built-in system prompt now asks Qwen4 Max to use plain, concrete language in answers and progress updates, while allowing metaphors when requested. ([#19084](https://github.com/QwenLM/qwen-code/pull/19084))
- Managed agent docs now clarify that a valid drain receipt alone proves a physical stop, while deletion without one requires both loss and stopped-writer evidence. ([#19120](https://github.com/QwenLM/qwen-code/pull/19120))
- Export docs now verify HTML renderer size by comparing two isolated worktrees, measuring JS, CSS, and template separately with reproducible tests and browser comparison. ([#19125](https://github.com/QwenLM/qwen-code/pull/19125))
- The overload diagnostics design note now records the merge commit of the clickable diagnostics follow-up and links the tracking issue for open review deferrals. ([#19111](https://github.com/QwenLM/qwen-code/pull/19111))
- The triage CI job now fails immediately when a successful run produces no draft files, surfacing the real cause instead of a later job failure. ([#18920](https://github.com/QwenLM/qwen-code/pull/18920))
- Adds a TypeScript and TSX production file-size ratchet that pins 35 oversized files and enforces a 5,000-line threshold to curb further growth. ([#19027](https://github.com/QwenLM/qwen-code/pull/19027))
- Fixes web-shell turn navigation so it configures immediately when requestAnimationFrame is unavailable, restoring the failing journal-recovery E2E test. ([#19073](https://github.com/QwenLM/qwen-code/pull/19073))
- Unblocks main's unit lanes by removing a duplicate HostedAcpIT shard entry and updating a stale Code Mode exposure test expectation. ([#19128](https://github.com/QwenLM/qwen-code/pull/19128))
- Re-baselines seven TypeScript file-size ceilings to current main line counts, unblocking Quality Checks and Release workflows. ([#19138](https://github.com/QwenLM/qwen-code/pull/19138))

### 中文摘要

#### 亮点

- Managed Agent 内部监听器支持通过命名 SSL bundle 启用原生 TLS 和可选双向 TLS，支持证书热轮换，配置无效时启动失败。 ([#19009](https://github.com/QwenLM/qwen-code/pull/19009))
- Web Shell 在受信任工作区的欢迎输入框上方新增可选任务建议，支持缓存、宿主控制刷新，并可插入可编辑提示词。 ([#18928](https://github.com/QwenLM/qwen-code/pull/18928))
- 带持久会话的定时任务可将一次运行的最终回复发送至最多 16 个 Channel 目标，并为每个 Channel 记录结果。 ([#18855](https://github.com/QwenLM/qwen-code/pull/18855))
- 命令和 HTTP hook 可将 onFailure 设为 block，使 PreToolUse、UserPromptSubmit 和 PermissionRequest 上的失败转为阻止决策。 ([#18975](https://github.com/QwenLM/qwen-code/pull/18975))
- Zed、VS Code、Web Shell、channels 和 daemon 中的 ACP 会话现在默认运行在 event-bus kernel 上，可通过设置或环境变量关闭。 ([#19012](https://github.com/QwenLM/qwen-code/pull/19012))
- daemon 可用 qwen daemon link grant 签发、列出和撤销 link grant，使另一个 daemon 能解析工作区并启动流式 sub-session。 ([#19017](https://github.com/QwenLM/qwen-code/pull/19017))

#### Managed Agent TLS 与部署

Managed Agent 监听器与控制平面支持原生 TLS、双向 TLS 及可扩展的 Helm 部署。

- Managed Agent 内部监听器现支持通过命名 SSL bundle 启用原生 TLS 和可选双向 TLS，支持证书热轮换，并在配置无效时启动失败。 ([#19009](https://github.com/QwenLM/qwen-code/pull/19009))
- Managed Agent Helm chart 现通过内部 ClusterIP HTTPS 服务部署可独立扩缩的控制平面和 Hosted Harness Deployment，并支持滚动更新。 ([#19031](https://github.com/QwenLM/qwen-code/pull/19031))
- 多副本 Managed Agent Helm chart 新增 internalTls.enabled 开关（默认 true），并加强对静默 CA 轮换、超大副本输入和模板漂移的防护。 ([#19054](https://github.com/QwenLM/qwen-code/pull/19054))

#### Managed Agent 调度与扩展

Hosted Harness 支持无状态 ACP、纯 pull 调度、共享 SQL 契约与多副本协调。

- Hosted Harness 现仅使用 pull 调度，服务端、模板和文档中的旧 push 调度栈、直接 HTTP 模式及过渡开关均已移除。 ([#18948](https://github.com/QwenLM/qwen-code/pull/18948))
- Managed Agent ACP v1 现可跨副本无状态运行，无需粘性会话，也不强依赖 Redis 或 RocketMQ LiteTopic。 ([#18955](https://github.com/QwenLM/qwen-code/pull/18955))
- Hosted Harness 功能契约现存储于共享 SQL 并使用数据库时间租约，使所有控制面副本收敛到同一契约。 ([#19022](https://github.com/QwenLM/qwen-code/pull/19022))
- 加固共享 SQL Hosted Harness 契约：更安全的租约余量、瞬时轮询失败重试，并减少 SQL 重复读取。 ([#19059](https://github.com/QwenLM/qwen-code/pull/19059))
- side-query 取消现在可通过持久化 claim 重建跨副本传播并在重启后生效，且无需新增任何 SQL 表或列。 ([#19060](https://github.com/QwenLM/qwen-code/pull/19060))
- Managed Agent 清理重试扫描现在通过 SQL 在多个副本间共享租约和退避状态，避免多控制面副本重复执行。 ([#19062](https://github.com/QwenLM/qwen-code/pull/19062))
- Pull 模式的 Hosted Harness worker 不再绑定本地 TCP 端口，改为进程内分发任务，若提供监听参数则启动失败。 ([#19063](https://github.com/QwenLM/qwen-code/pull/19063))
- Hosted Harness 工作轮询现在会等待本地 capabilities 加载后再首次轮询，并记录控制面返回的机器可读错误码。 ([#19064](https://github.com/QwenLM/qwen-code/pull/19064))
- Hosted Harness 事件推送端点支持无 client 标识的未附加控制面请求，并清理过期的附加缓存条目。 ([#19076](https://github.com/QwenLM/qwen-code/pull/19076))
- Managed Agent Pull 认领现按会话校验各 poller 的能力，并加强混合 Harness 版本滚动升级时的锁定和诊断。 ([#19001](https://github.com/QwenLM/qwen-code/pull/19001))
- 未绑定 Workspace 的文本 Session 不再触发 Managed Runtime 预热或环境预配事件，已绑定 Workspace 的 Session 行为保持不变。 ([#19055](https://github.com/QwenLM/qwen-code/pull/19055))
- 并发 Managed Agent Session 写入现在在 MySQL 上使用 READ COMMITTED 隔离级别，并对死锁受害者进行有限重试，减少写入失败。 ([#19074](https://github.com/QwenLM/qwen-code/pull/19074))
- 减少托管代理服务器中冗余的 SQL 锁和 Java 虚拟线程固定，提升并发性和响应速度。 ([#19102](https://github.com/QwenLM/qwen-code/pull/19102))
- 托管代理服务将对象存储 I/O 和 SHA-256 校验移出数据库锁，新增复合索引，并修复作用域查询以使用索引查找。 ([#19103](https://github.com/QwenLM/qwen-code/pull/19103))
- 托管代理服务在 MySQL 上将已验证的只读检查降级为共享锁，延迟流锁，并新增锁模式重载以减少争用。 ([#19104](https://github.com/QwenLM/qwen-code/pull/19104))

#### Web Shell 建议与导航

Web Shell 新增任务与后续建议、自定义侧栏项及更丰富的会话导航。

- Web Shell 在受信任工作区的欢迎输入框上方新增可选任务建议，支持缓存、宿主控制刷新，并可插入可编辑提示词。 ([#18928](https://github.com/QwenLM/qwen-code/pull/18928))
- Web Shell 现显示可点击的多选项后续建议标签，由新增的 ui.followupSuggestionCount 设置控制。 ([#18856](https://github.com/QwenLM/qwen-code/pull/18856))
- web-shell: reference past sessions with @ ([#18939](https://github.com/QwenLM/qwen-code/pull/18939))
- Web Shell 客户端 API 现支持自定义左侧边栏导航项和主区域视图，并支持激活、禁用和关闭状态。 ([#18950](https://github.com/QwenLM/qwen-code/pull/18950))
- Web Shell 自定义侧栏项新增 panelKey 状态保留、紧凑布局上下文和溢出处理，并提升 Settings 入口、修复 Home 悬停预览。 ([#18969](https://github.com/QwenLM/qwen-code/pull/18969))
- serve: list first-turn create_sub_session launches in the composer chip ([#18974](https://github.com/QwenLM/qwen-code/pull/18974))

#### Web Shell 会话与 PR 洞察

Web Shell 提供 PR 状态徽章、更稳健的历史处理及 Generated UI 控制。

- Web Shell 的 GitHub PR 徽章现在在会话目录、概览、选择器和详情中显示合并冲突、CI 失败、评审决定、新评论和远程 head 更新。 ([#18887](https://github.com/QwenLM/qwen-code/pull/18887))
- Web Shell 在历史读取失败时仍保留已恢复的消息，并显示内联 Retry 操作，而不是自动重新请求。 ([#18859](https://github.com/QwenLM/qwen-code/pull/18859))
- 在 Web Shell 中关闭 Generated UI 后，运行中的会话立即停止提供和接受该工具，释放屏幕上的卡片并保留已保存的卡片状态。 ([#18976](https://github.com/QwenLM/qwen-code/pull/18976))
- 当守护进程拒绝过大转录时，活动预览现显示转录过大提示而非重试按钮，临时故障仍可重试。 ([#18932](https://github.com/QwenLM/qwen-code/pull/18932))
- 通过并行 Rust 目录扫描器和改进的目录缓存，加快持久化会话目录列表和项目会话 ID 枚举速度。 ([#19011](https://github.com/QwenLM/qwen-code/pull/19011))

#### Hook 与工具结果完整性

Hook 失败可阻止执行，嵌套与 MCP 工具结果提供准确的截断信号。

- 命令和 HTTP hook 可将 onFailure 设为 block，使 PreToolUse、UserPromptSubmit 和 PermissionRequest 上的失败转为阻止决策。 ([#18975](https://github.com/QwenLM/qwen-code/pull/18975))
- 嵌套工具结果在 100,000 字符上限被截断时现在会设置 truncated: true，脚本可识别缺失的后缀而非把部分输出当作完整结果。 ([#19045](https://github.com/QwenLM/qwen-code/pull/19045))
- 以持久化预览形式传给 JavaScript 调用方的大型 MCP 响应现在会报告 truncated: true，文本输出中仍保留恢复提示。 ([#19046](https://github.com/QwenLM/qwen-code/pull/19046))
- 嵌套工具结果因传输帧限制丢弃图片时现在会设置 truncated: true，同时调用方仍可获得文本。 ([#19047](https://github.com/QwenLM/qwen-code/pull/19047))
- FileChanged 钩子现在能收到新发现目录中写入的第一个文件，即使写入发生在监听注册完成之前。 ([#18885](https://github.com/QwenLM/qwen-code/pull/18885))

#### 会话、daemon 与 ACP 运行时

ACP 默认使用 event-bus，daemon 支持 link grant，可恢复旧版会话并明确会话轮换提示。

- Zed、VS Code、Web Shell、channels 和 daemon 中的 ACP 会话现在默认运行在 event-bus kernel 上，可通过设置或环境变量关闭。 ([#19012](https://github.com/QwenLM/qwen-code/pull/19012))
- 在 event-bus 内核上，被取消的 ACP 提示现会等待其已启动的工具停止后，才开始下一个提示。 ([#18977](https://github.com/QwenLM/qwen-code/pull/18977))
- daemon 现在可用 qwen daemon link grant 签发、列出和撤销 link grant，使另一个 daemon 能解析工作区并启动流式 sub-session。 ([#19017](https://github.com/QwenLM/qwen-code/pull/19017))
- Qwen Code 1.0 现在可以列出并恢复旧版 CLI 创建的历史会话，无需改动 harness 或旧版 core 包。 ([#18775](https://github.com/QwenLM/qwen-code/pull/18775))
- 会话轮换提示现会说明触发的限制、确认消息在新会话中处理，并提示早期消息不会保留。 ([#19014](https://github.com/QwenLM/qwen-code/pull/19014))
- 接管取消现在会先停止所有待执行任务再轮询，已完成的执行会恢复原始结果，而不再被报告为已取消。 ([#18883](https://github.com/QwenLM/qwen-code/pull/18883))
- 托管会话现按消息记录游标以支持恢复，关闭 broker 测试监听器，并在初始化与运行时失败时统一保留证据。 ([#18884](https://github.com/QwenLM/qwen-code/pull/18884))

#### 定时任务投递

定时任务可将一次运行的最终回复分发至多个 Channel 目标。

- 带持久会话的定时任务现可将一次运行的最终回复发送至最多 16 个 Channel 目标，并为每个 Channel 记录结果。 ([#18855](https://github.com/QwenLM/qwen-code/pull/18855))

#### CLI 与状态栏优化

优化终端布局、状态栏主题色及可折叠工具摘要。

- 优化 CLI 终端布局：输入框固定在底部、对话框居中、已完成活动以弱化摘要显示，并改进虚拟滚动与选择体验。 ([#17541](https://github.com/QwenLM/qwen-code/pull/17541))
- 状态栏项目新增四种语义主题色，/statusline 选择器可实时预览并保持输入框和页脚可见。 ([#16122](https://github.com/QwenLM/qwen-code/pull/16122))
- 已展开的工具调用摘要现可再次点击折叠，包括移入已提交历史后。 ([#11837](https://github.com/QwenLM/qwen-code/pull/11837))
- 读取到达或超过文件末尾时现报告零行而非不可能的范围，空范围在实时读取和回放中正确显示。 ([#19048](https://github.com/QwenLM/qwen-code/pull/19048))
- 移动端斜杠和技能菜单现利用键盘上方空间，采用紧凑单行布局和省略命令名，保持可预测的 44px 触控目标。 ([#19032](https://github.com/QwenLM/qwen-code/pull/19032))

#### 其他变更

- CI 门禁现通过真实 CLI 运行 SDK 会话 ID 测试并统一严格时长检查，Serve A/B 每个版本仅构建一次。 ([#18880](https://github.com/QwenLM/qwen-code/pull/18880))
- 提供商文档在 OpenAI 兼容提供商下新增 Straitly 章节，包含 base URL、API key 配置和示例 settings.json。 ([#18193](https://github.com/QwenLM/qwen-code/pull/18193))
- 仅测试变更，整合飞书入站文件覆盖，并验证只有被拒绝的消息丢失去重记录，成功消息不会重复派发。 ([#15518](https://github.com/QwenLM/qwen-code/pull/15518))
- 将文档导出体积预算重新对齐到合并后代码的实际大小，修复导致所有流水线在测试前即失败的构建问题。 ([#19015](https://github.com/QwenLM/qwen-code/pull/19015))
- 将自托管运行器上 Web Shell 视觉截图的时间预算从 90 分钟提高到 120 分钟，并更新相关断言和文档。 ([#18852](https://github.com/QwenLM/qwen-code/pull/18852))
- 通过将可选的 SQL 性能测试从名单中豁免，并让 quiet-gate 和 durable-close 检查容忍重叠，Managed MySQL CI 门禁已恢复。 ([#18968](https://github.com/QwenLM/qwen-code/pull/18968))
- core: use the loaded settings path in qc-helper ([#19029](https://github.com/QwenLM/qwen-code/pull/19029))
- core: use the registered edit tool name in the qc-helper skill ([#19021](https://github.com/QwenLM/qwen-code/pull/19021))
- SDK Java 工作流现在将 Hosted MySQL 覆盖拆分为三个并行任务，各自使用独立的 MySQL 和 cgroup 资源并上传报告。 ([#19053](https://github.com/QwenLM/qwen-code/pull/19053))
- Headless CLI 单元测试现在运行在共享 agent loop 上，使结构化输出、Goal 运行、队友回合和 stream-json 覆盖保留在唯一保留的路径上。 ([#19061](https://github.com/QwenLM/qwen-code/pull/19061))
- 移除了冗余测试覆盖，并将最大的慢速测试套件拆分为更小的文件，断言和 CI 分片数量保持不变。 ([#18992](https://github.com/QwenLM/qwen-code/pull/18992))
- 将 HostedAcpIT 分配到 Workspace failsafe 分片，修复官方 CI Linux 单元测试因 Hosted 类未分配而失败的问题。 ([#19089](https://github.com/QwenLM/qwen-code/pull/19089))
- 官方 provider 文档仅限经过审核的 Tier 1 provider，排除非 Tier 1 中转与转售网关，并为 provider 文档变更增加审核门禁。 ([#19071](https://github.com/QwenLM/qwen-code/pull/19071))
- 采用 Oxlint 与精简并发 ESLint 的双轨 lint 流程，在保留自定义架构与边界规则的同时降低 lint 开销。 ([#18991](https://github.com/QwenLM/qwen-code/pull/18991))
- 项目记忆目录改用可读前缀加完整路径哈希命名，避免不同项目（含中文名工作区）共用同一记忆存储。 ([#18754](https://github.com/QwenLM/qwen-code/pull/18754))
- 移除 CONTRIBUTING.md 中多余的 HTML 锚点，修复贡献者指南合并门禁校验失败及 main 上 Lint & Static 报红的问题。 ([#19092](https://github.com/QwenLM/qwen-code/pull/19092))
- Java SDK CI 全部改用 JDK 21，移除 Java 11 矩阵项和独立 daemon 任务，节省 Runner 时间并保留 lint 与打包步骤。 ([#19085](https://github.com/QwenLM/qwen-code/pull/19085))
- Fork 审查改用作业级 token 和 root 专属代理，使模型凭据与 PR 可控进程隔离。 ([#18470](https://github.com/QwenLM/qwen-code/pull/18470))
- 新增单元测试固定 Broker 观察窗口覆盖值和前台 Shell 超时余量，以便捕获回归。 ([#19081](https://github.com/QwenLM/qwen-code/pull/19081))
- publish-verify 评论现与本地 /verify-pr --publish 布局一致，内联证据图片并引入内置 Markdown 解析器。 ([#18912](https://github.com/QwenLM/qwen-code/pull/18912))
- 侧栏过载提示现可点击，打开含负载阈值和慢路由热点的过载诊断，autofix 监视扫描不再阻塞主线程。 ([#18917](https://github.com/QwenLM/qwen-code/pull/18917))
- 侧栏多选新增空闲保护的确认删除和按工作区全选/取消全选，运行中的会话不会被强制关闭。 ([#18922](https://github.com/QwenLM/qwen-code/pull/18922))
- 更新中英文 Web Shell PR 关注信号设计文档，标记该功能已实现并反映合并后的行为。 ([#19066](https://github.com/QwenLM/qwen-code/pull/19066))
- core: register autofix_pr tool on demand when bundled autofix-pr skill activates ([#19106](https://github.com/QwenLM/qwen-code/pull/19106))
- 修复 OpenAI Responses 缺陷：工具媒体默认移至用户消息，仅摘要推理输出签名，并遵循 DashScope 代理方言。 ([#18747](https://github.com/QwenLM/qwen-code/pull/18747))
- 通过更严格的环境白名单、/tmp 隔离和代理暂存加固 PR 验证流程，阻止恶意安装和构建脚本。 ([#18863](https://github.com/QwenLM/qwen-code/pull/18863))
- 移除未使用的 CLI 模块和过时的 ESLint 白名单条目，并新增自动化测试以保持白名单最新。 ([#19026](https://github.com/QwenLM/qwen-code/pull/19026))
- core: discover Code Mode tools inside exec ([#19049](https://github.com/QwenLM/qwen-code/pull/19049))
- code-mode: expose composable, typed tool results ([#19023](https://github.com/QwenLM/qwen-code/pull/19023))
- 内置系统提示词现在要求 Qwen4 Max 在回答和进度更新中使用具体平实的语言，用户要求时仍可使用比喻。 ([#19084](https://github.com/QwenLM/qwen-code/pull/19084))
- 托管代理文档现说明有效的 drain receipt 本身即可证明物理停止，无 receipt 时删除需同时具备丢失和写入停止证据。 ([#19120](https://github.com/QwenLM/qwen-code/pull/19120))
- 导出文档现通过比较两个隔离工作树验证 HTML 渲染器大小，分别测量 JS、CSS 和模板，并提供可复现测试和浏览器对比。 ([#19125](https://github.com/QwenLM/qwen-code/pull/19125))
- 过载诊断设计说明现记录可点击诊断后续工作的合并提交，并链接未决评审事项的跟踪 issue。 ([#19111](https://github.com/QwenLM/qwen-code/pull/19111))
- 当成功运行未生成任何草稿文件时，triage CI 任务现在会立即失败，直接暴露真正原因，而不是等到后续任务才报错。 ([#18920](https://github.com/QwenLM/qwen-code/pull/18920))
- 新增 TypeScript 和 TSX 生产文件大小棘轮，锁定 35 个超大文件并强制 5,000 行阈值，以遏制进一步增长。 ([#19027](https://github.com/QwenLM/qwen-code/pull/19027))
- 修复 web-shell 轮次导航：当 requestAnimationFrame 不可用时立即配置，恢复失败的 journal-recovery E2E 测试。 ([#19073](https://github.com/QwenLM/qwen-code/pull/19073))
- 通过移除重复的 HostedAcpIT 分片条目并更新过时的 Code Mode 暴露测试预期，解除 main 单元测试通道的阻塞。 ([#19128](https://github.com/QwenLM/qwen-code/pull/19128))
- 将七个 TypeScript 文件大小上限重新对齐到当前 main 的行数，解除 Quality Checks 和 Release 工作流的阻塞。 ([#19138](https://github.com/QwenLM/qwen-code/pull/19138))

### Complete Change List (85 pull requests)

#### Features

- managed-agent: Support native TLS on the internal listener ([#19009](https://github.com/QwenLM/qwen-code/pull/19009)) by @doudouOUC
- web-shell: add workspace welcome task suggestions ([#18928](https://github.com/QwenLM/qwen-code/pull/18928)) by @callmeYe
- scheduled-tasks: support multiple Channel delivery targets ([#18855](https://github.com/QwenLM/qwen-code/pull/18855)) by @jkxiao
- serve: list first-turn create_sub_session launches in the composer chip ([#18974](https://github.com/QwenLM/qwen-code/pull/18974)) by @qqqys
- generated-ui: apply the setting to running sessions ([#18976](https://github.com/QwenLM/qwen-code/pull/18976)) by @qqqys
- managed-agent: Unify Hosted Harness on pull scheduling and remove push mode (P6.1-P6.3) ([#18948](https://github.com/QwenLM/qwen-code/pull/18948)) by @doudouOUC
- hooks: block the action when a hook with onFailure "block" fails ([#18975](https://github.com/QwenLM/qwen-code/pull/18975)) by @qqqys
- web-shell: reference past sessions with @ ([#18939](https://github.com/QwenLM/qwen-code/pull/18939)) by @callmeYe
- managed-agent: Share Hosted Harness feature contract across replicas in SQL ([#19022](https://github.com/QwenLM/qwen-code/pull/19022)) by @doudouOUC
- qwen: add product-layer legacy transcript migration for resume compatibility ([#18775](https://github.com/QwenLM/qwen-code/pull/18775)) by @luoxuanzao
- web-shell: support custom left-sidebar entries and main-area views ([#18950](https://github.com/QwenLM/qwen-code/pull/18950)) by @callmeYe
- managed-agent: separate multi-replica Helm Deployments over internal HTTPS ([#19031](https://github.com/QwenLM/qwen-code/pull/19031)) by @doudouOUC
- web-shell: add clickable multi-option follow-up suggestion chips ([#18856](https://github.com/QwenLM/qwen-code/pull/18856)) by @chiga0
- managed-agent: Make ACP v1 stateless across replicas and harden P0 ([#18955](https://github.com/QwenLM/qwen-code/pull/18955)) by @doudouOUC
- cli: add semantic statusline colors and live footer preview ([#16122](https://github.com/QwenLM/qwen-code/pull/16122)) by @DragonnZhang
- core: run ACP sessions on the event-bus kernel by default ([#19012](https://github.com/QwenLM/qwen-code/pull/19012)) by @qqqys
- serve: let another daemon start sub-sessions with a link grant ([#19017](https://github.com/QwenLM/qwen-code/pull/19017)) by @qqqys
- web-shell: surface GitHub PR attention signals on session badges ([#18887](https://github.com/QwenLM/qwen-code/pull/18887)) by @wenshao
- managed-agent: forward side-query cancel across replicas via persisted claim ([#19060](https://github.com/QwenLM/qwen-code/pull/19060)) by @doudouOUC
- managed-agent: deduplicate cleanup retry and wake proof scans across replicas ([#19062](https://github.com/QwenLM/qwen-code/pull/19062)) by @doudouOUC
- cli: polish terminal layout and streaming interactions ([#17541](https://github.com/QwenLM/qwen-code/pull/17541)) by @DragonnZhang
- managed-agent: run pull-mode Hosted Harness without a TCP listener ([#19063](https://github.com/QwenLM/qwen-code/pull/19063)) by @doudouOUC
- web-shell: extend custom rail (panelKey, controlled state, overflow), promote Settings, and fix Home hover preview ([#18969](https://github.com/QwenLM/qwen-code/pull/18969)) by @dreamWB
- web-shell,serve: add clickable overload diagnostics, slow-route hotspots, and non-blocking autofix watch scans ([#18917](https://github.com/QwenLM/qwen-code/pull/18917)) by @wenshao
- web-shell: add idle-guarded bulk delete and workspace select-all to sidebar multiselect ([#18922](https://github.com/QwenLM/qwen-code/pull/18922)) by @wenshao
- core: add Rust dual-track session directory scanner and watched catalog cache ([#19011](https://github.com/QwenLM/qwen-code/pull/19011)) by @wenshao
- core: register autofix_pr tool on demand when bundled autofix-pr skill activates ([#19106](https://github.com/QwenLM/qwen-code/pull/19106)) by @wenshao
- core: discover Code Mode tools inside exec ([#19049](https://github.com/QwenLM/qwen-code/pull/19049)) by @DragonnZhang
- code-mode: expose composable, typed tool results ([#19023](https://github.com/QwenLM/qwen-code/pull/19023)) by @DragonnZhang
- core: encourage plain language for Qwen4 Max ([#19084](https://github.com/QwenLM/qwen-code/pull/19084)) by @DragonnZhang

#### Bug Fixes

- cli: let a cancelled ACP turn's tools stop before the next prompt on the kernel ([#18977](https://github.com/QwenLM/qwen-code/pull/18977)) by @qqqys
- web-shell: stop offering retry for a too-large transcript preview ([#18932](https://github.com/QwenLM/qwen-code/pull/18932)) by @yiliang114
- build: re-baseline the document export budget to the merged tree ([#19015](https://github.com/QwenLM/qwen-code/pull/19015)) by @yiliang114
- ci: extend visual capture timeout for self-hosted runners ([#18852](https://github.com/QwenLM/qwen-code/pull/18852)) by @wenshao
- ci: unblock the Managed MySQL gate after the unit-test repair ([#18968](https://github.com/QwenLM/qwen-code/pull/18968)) by @yiliang114
- web-shell: keep session history visible and retry failed reads ([#18859](https://github.com/QwenLM/qwen-code/pull/18859)) by @callmeYe
- core: use the loaded settings path in qc-helper ([#19029](https://github.com/QwenLM/qwen-code/pull/19029)) by @qqqys
- managed-agent: Harden Pull claim checks and locking for mixed Harness versions ([#19001](https://github.com/QwenLM/qwen-code/pull/19001)) by @doudouOUC
- managed-agent: skip Runtime warm for unbound text Sessions ([#19055](https://github.com/QwenLM/qwen-code/pull/19055)) by @doudouOUC
- managed-agent: harden shared Harness contract overlap, retry, and logging ([#19059](https://github.com/QwenLM/qwen-code/pull/19059)) by @doudouOUC
- core: use the registered edit tool name in the qc-helper skill ([#19021](https://github.com/QwenLM/qwen-code/pull/19021)) by @qqqys
- channels: say which limit rotated the session and that a reply is coming ([#19014](https://github.com/QwenLM/qwen-code/pull/19014)) by @qqqys
- cli: allow collapsing expanded tool details ([#11837](https://github.com/QwenLM/qwen-code/pull/11837)) by @DragonnZhang
- core: report zero lines when a read reaches EOF ([#19048](https://github.com/QwenLM/qwen-code/pull/19048)) by @DragonnZhang
- core: flag clipped text in nested tool results ([#19045](https://github.com/QwenLM/qwen-code/pull/19045)) by @DragonnZhang
- core: flag persisted MCP previews in nested tool results ([#19046](https://github.com/QwenLM/qwen-code/pull/19046)) by @DragonnZhang
- core: flag images dropped from nested tool results ([#19047](https://github.com/QwenLM/qwen-code/pull/19047)) by @DragonnZhang
- managed-agent: harden multi-replica Helm chart TLS guards and tests ([#19054](https://github.com/QwenLM/qwen-code/pull/19054)) by @doudouOUC
- serve: Wait for local capabilities before starting Hosted Harness work polls ([#19064](https://github.com/QwenLM/qwen-code/pull/19064)) by @doudouOUC
- core: recover files created during directory watch registration ([#18885](https://github.com/QwenLM/qwen-code/pull/18885)) by @yiliang114
- serve: preserve parked results and stop the full takeover batch ([#18883](https://github.com/QwenLM/qwen-code/pull/18883)) by @yiliang114
- managed-agent: Run remaining concurrent Session writes at READ COMMITTED and retry deadlock victims ([#19074](https://github.com/QwenLM/qwen-code/pull/19074)) by @doudouOUC
- ci: assign HostedAcpIT to the Workspace failsafe shard ([#19089](https://github.com/QwenLM/qwen-code/pull/19089)) by @qqqys
- core: key project memory by an injective path hash ([#18754](https://github.com/QwenLM/qwen-code/pull/18754)) by @yiliang114
- managed-agent: support unattached holder event push and evict stale attachment cache ([#19076](https://github.com/QwenLM/qwen-code/pull/19076)) by @doudouOUC
- ci: isolate fork review model credentials ([#18470](https://github.com/QwenLM/qwen-code/pull/18470)) by @yiliang114
- serve: address hosted observation and verification follow-ups ([#18884](https://github.com/QwenLM/qwen-code/pull/18884)) by @yiliang114
- web-shell: reclaim keyboard-room for the mobile slash menu ([#19032](https://github.com/QwenLM/qwen-code/pull/19032)) by @wenshao
- core: default Responses tool media to user-turn and honor DashScope proxy dialect ([#18747](https://github.com/QwenLM/qwen-code/pull/18747)) by @yiliang114
- ci: harden verify lane env allowlists, /tmp isolation, and proxy staging ([#18863](https://github.com/QwenLM/qwen-code/pull/18863)) by @wenshao
- web-shell: configure turn navigation when requestAnimationFrame is missing ([#19073](https://github.com/QwenLM/qwen-code/pull/19073)) by @qqqys
- unblock main's unit lanes (duplicate Hosted shard entry, stale Code Mode exposure test) ([#19128](https://github.com/QwenLM/qwen-code/pull/19128)) by @yiliang114

#### Performance

- lint: adopt Oxlint dual-track with ESLint concurrency ([#18991](https://github.com/QwenLM/qwen-code/pull/18991)) by @yiliang114
- managed-agent: reduce redundant SQL locks and Java pinning (batch 1) ([#19102](https://github.com/QwenLM/qwen-code/pull/19102)) by @doudouOUC
- managed-agent: move OSS I/O off DB locks and cut publication/GC contention (batch 2) ([#19103](https://github.com/QwenLM/qwen-code/pull/19103)) by @doudouOUC
- managed-agent: downgrade read locks to FOR SHARE, defer stream locks, and convert CAS paths (batch 3) ([#19104](https://github.com/QwenLM/qwen-code/pull/19104)) by @doudouOUC

#### Documentation

- providers: document Straitly under OpenAI-compatible providers ([#18193](https://github.com/QwenLM/qwen-code/pull/18193)) by @HashimSyedUBC
- governance: restrict official provider docs to vetted providers and remove non-Tier-1 relays ([#19071](https://github.com/QwenLM/qwen-code/pull/19071)) by @yiliang114
- drop the unused provider anchor that broke the contributor-guide guard ([#19092](https://github.com/QwenLM/qwen-code/pull/19092)) by @yiliang114
- design: mark Web Shell PR attention signals as implemented ([#19066](https://github.com/QwenLM/qwen-code/pull/19066)) by @wenshao
- managed-agent: clarify proof required to retire a binding ([#19120](https://github.com/QwenLM/qwen-code/pull/19120)) by @Barzabel
- export: make HTML renderer size verification reproducible ([#19125](https://github.com/QwenLM/qwen-code/pull/19125)) by @Barzabel
- design: record the overload diagnostics merge commit and its tracking issue ([#19111](https://github.com/QwenLM/qwen-code/pull/19111)) by @wenshao

#### Internal Changes

- ci: align SDK and export gates and avoid duplicate Serve A/B builds ([#18880](https://github.com/QwenLM/qwen-code/pull/18880)) by @yiliang114
- test(feishu): consolidate inbound-file coverage and pin scoped rollback ([#15518](https://github.com/QwenLM/qwen-code/pull/15518)) by @jabrailkhalil
- ci: Parallelize Managed Agent Java validation ([#19053](https://github.com/QwenLM/qwen-code/pull/19053)) by @doudouOUC
- test(cli): run headless unit tests on the shared agent loop ([#19061](https://github.com/QwenLM/qwen-code/pull/19061)) by @qqqys
- test: prune redundant coverage and partition slow suites ([#18992](https://github.com/QwenLM/qwen-code/pull/18992)) by @yiliang114
- ci(sdk-java): Run Java CI on JDK 21 only ([#19085](https://github.com/QwenLM/qwen-code/pull/19085)) by @doudouOUC
- test(serve): Pin Broker observation window and foreground Shell timeout slack ([#19081](https://github.com/QwenLM/qwen-code/pull/19081)) by @iterationjia
- ci(verify): align publish-verify comment layout with local /verify-pr --publish ([#18912](https://github.com/QwenLM/qwen-code/pull/18912)) by @wenshao
- chore(cli): remove dead files and enforce eslint allowlist freshness ([#19026](https://github.com/QwenLM/qwen-code/pull/19026)) by @wenshao
- ci(triage): fail the triage job when a successful run leaves no drafts ([#18920](https://github.com/QwenLM/qwen-code/pull/18920)) by @wenshao
- chore(repo): add TypeScript production file-size ratchet ([#19027](https://github.com/QwenLM/qwen-code/pull/19027)) by @wenshao
- chore(repo): refresh TS file-size ratchet baseline to main 56ec5c0928ed ([#19138](https://github.com/QwenLM/qwen-code/pull/19138)) by @wenshao

### New Contributors

- @HashimSyedUBC made their first contribution in [#18193](https://github.com/QwenLM/qwen-code/pull/18193)
- @iterationjia made their first contribution in [#19081](https://github.com/QwenLM/qwen-code/pull/19081)

**Full Changelog**: https://github.com/QwenLM/qwen-code/compare/v0.29.3...v0.29.4

## [0.29.3](https://github.com/QwenLM/qwen-code/releases/tag/v0.29.3) - 2026-12-03

### Highlights

- Web Shell streaming status line adds an estimate tooltip, clickable stop button, clearer Esc cancel hints, and localized elapsed time in all four locales. ([#18703](https://github.com/QwenLM/qwen-code/pull/18703))
- Web Shell fills Chinese localization gaps across panels, composer, and protocol values, replacing hardcoded English strings. ([#18709](https://github.com/QwenLM/qwen-code/pull/18709))
- Web Shell shows exec tool source as a syntax-highlighted JavaScript code block with real newlines instead of an escaped JSON string. ([#18616](https://github.com/QwenLM/qwen-code/pull/18616))
- Web Shell composer chip lists managed Host agent runs, flags runs needing approval, and jumps to the run card to submit decisions from long conversations. ([#18786](https://github.com/QwenLM/qwen-code/pull/18786))
- Pull-only Harness pools can prepare, inspect, and preview managed extension packages via object storage instead of failing with 503. ([#18930](https://github.com/QwenLM/qwen-code/pull/18930))
- Intel desktop builds running under Rosetta 2 on Apple Silicon are detected and shown a clear explanation with a Download Apple Silicon version button. ([#18415](https://github.com/QwenLM/qwen-code/pull/18415))

### Breaking Changes

No known breaking changes.

### Web Shell UX and Localization

Improvements to the Web Shell streaming status, composer, localization, and code display.

- Web Shell streaming status line now shows an estimate tooltip, a clickable stop button, clearer Esc cancel hints, and localized elapsed time in all four locales. ([#18703](https://github.com/QwenLM/qwen-code/pull/18703))
- Fills Chinese localization gaps in Web Shell, translating missing entries and replacing hardcoded English strings across panels, composer, and protocol values. ([#18709](https://github.com/QwenLM/qwen-code/pull/18709))
- Web Shell now displays exec tool source as a syntax-highlighted JavaScript code block with real newlines instead of an escaped JSON string. ([#18616](https://github.com/QwenLM/qwen-code/pull/18616))
- Keeps Web Shell composer attachment remove buttons square by resetting minimum dimensions and box sizing locally. ([#18879](https://github.com/QwenLM/qwen-code/pull/18879))
- The Web Shell composer chip now lists managed Host agent runs, flags runs needing approval, and jumps to the run card so users can submit decisions from long conversations. ([#18786](https://github.com/QwenLM/qwen-code/pull/18786))
- Preset session colors now appear as real sections in non-primary workspace sidebars, and the group picker handles slow catalogs without closing prematurely. ([#18713](https://github.com/QwenLM/qwen-code/pull/18713))

### Pull-Only Harness and Sessions

Pull-only mode routing, claim deadlines, extension packages, and Hosted Harness configuration.

- In pull-only mode, side queries and client-files registrations now route through the Session's pull holder with derived credentials, storing no tokens in the queue. ([#18870](https://github.com/QwenLM/qwen-code/pull/18870))
- Switches the reference Helm chart's Hosted Harnesses to pull-only mode, claiming Sessions via work poll instead of static pool membership. ([#18886](https://github.com/QwenLM/qwen-code/pull/18886))
- Pull-only claims now enforce the claim deadline while a Turn waits on runtime preparation, and the remaining P5.6 launch-gate scenarios pass. ([#18915](https://github.com/QwenLM/qwen-code/pull/18915))
- Pull-only Harness pools can now prepare, inspect, and preview managed extension packages via object storage instead of failing with 503. ([#18930](https://github.com/QwenLM/qwen-code/pull/18930))
- Adds an opt-in flag letting a pull-mode Hosted Harness poll a non-loopback HTTP work origin and accept Session Store descriptors over HTTP for that validated origin. ([#19002](https://github.com/QwenLM/qwen-code/pull/19002))
- Shortens recovery time after a pull holder stalls or drains, reducing Turn retries and claim reservation delays without changing stall rules or writer fencing. ([#18839](https://github.com/QwenLM/qwen-code/pull/18839))

### Managed Agent Reliability

Fixes for command relay, SSE workers, dispatch leases, and memory use in Managed Agent.

- Managed Agent command relay now reconciles settled relay rows so recovered commands no longer leave deliveries stuck in the relaying state. ([#18898](https://github.com/QwenLM/qwen-code/pull/18898))
- Managed-agent SSE workers now handle completion after servlet shutdown without throwing, while live requests still receive the original producer error. ([#18897](https://github.com/QwenLM/qwen-code/pull/18897))
- Managed Agent Turn dispatch leases and retry deadlines now use database time, so all instances sharing a catalog agree on when claims lapse and retries are due. ([#18953](https://github.com/QwenLM/qwen-code/pull/18953))
- Reduces per-session resident memory in Managed Session authority by sharing repeated object references, capping the prompt cache at 128, and evicting settled turn deltas. ([#18979](https://github.com/QwenLM/qwen-code/pull/18979))
- managed-agent: Batch Hosted Harness message reads ([#18934](https://github.com/QwenLM/qwen-code/pull/18934))

### Session and Runtime Lifecycle

Fixes for session creation, deletion, external Runtime placement, and lifecycle handling.

- Unbound Session creation now recovers from InnoDB deadlocks by replaying a committed receipt or retrying in a fresh transaction. ([#18924](https://github.com/QwenLM/qwen-code/pull/18924))
- Deleting a Hosted Session now waits for running async Hooks to settle, following cancellation on the original Runtime until a durable result. ([#18926](https://github.com/QwenLM/qwen-code/pull/18926))
- Releases retained external Runtime placement slots when their bindings retire, instead of holding them in memory until the Broker restarts. ([#18972](https://github.com/QwenLM/qwen-code/pull/18972))
- Allows follow-up turns on the same binding and generation to use the external foreground Shell, while earlier turns can still acknowledge results without taking over. ([#18872](https://github.com/QwenLM/qwen-code/pull/18872))
- Allows lifecycle v2 close and delete to settle as never-initialized for warmed dedicated bindings with zero Runtime activity, matching shared binding checks. ([#18994](https://github.com/QwenLM/qwen-code/pull/18994))
- Cross-replica cold adoption now covers all admitted external Runtime placements, not just external-files bindings, fixing multi-replica external Runtime behavior. ([#18981](https://github.com/QwenLM/qwen-code/pull/18981))
- Creating an empty Workspace-bound Session no longer pre-warms its Runtime worker, and the session-create-warm setting has been removed. ([#18942](https://github.com/QwenLM/qwen-code/pull/18942))

### Model Provider and API Fixes

Fixes and features for Gemini, Qwen, and workspace generation APIs.

- Fixes Gemini side-query baseUrl normalization to avoid doubled API version suffixes and wraps bare functionResponse parts so tool media is promoted correctly. ([#18748](https://github.com/QwenLM/qwen-code/pull/18748))
- Fixes 0.28 tool-name checks in settings so hook matchers are evaluated as unanchored regexes, matching how the kernel matches them. ([#18971](https://github.com/QwenLM/qwen-code/pull/18971))
- qwen: Authenticate from OPENAI_* alone and reject 0.28 tool names in settings ([#18960](https://github.com/QwenLM/qwen-code/pull/18960))
- qwen: Send an undeclared -m id as is in headless runs ([#18951](https://github.com/QwenLM/qwen-code/pull/18951))
- POST /workspace/generate now accepts optional workspace selection, a strict fast-model policy, and request-scoped reasoning control including "none". ([#18827](https://github.com/QwenLM/qwen-code/pull/18827))
- ci: preserve Runtime identity in long-answer failover ([#18679](https://github.com/QwenLM/qwen-code/pull/18679))

### Desktop and CLI Fixes

Rosetta detection, CLI streaming splitter, and tool ledger key handling.

- Detects Intel desktop builds running under Rosetta 2 on Apple Silicon and shows a clear explanation with a Download Apple Silicon version button. ([#18415](https://github.com/QwenLM/qwen-code/pull/18415))
- Fixes the CLI streaming splitter so content ending inside an unclosed code fence starting at offset 0 stays whole instead of returning a zero split point. ([#18996](https://github.com/QwenLM/qwen-code/pull/18996))
- The tool execution ledger now accepts full composite runtimeSessionId:toolCallId keys up to 257 characters, fixing rejected reservations. ([#18900](https://github.com/QwenLM/qwen-code/pull/18900))

### Review and Verification Tooling

Linux bwrap fallback, database verification recipe, and /verify-pr budget changes.

- Added a Linux bwrap fallback backend for /review trusted executions and hardened shared-kernel dependency installs with a two-phase offline flow. ([#18866](https://github.com/QwenLM/qwen-code/pull/18866))
- Adds a generic database verification recipe to the /verify-pr skill, updated to MySQL 8.4, with safety checks and CI registration. ([#18681](https://github.com/QwenLM/qwen-code/pull/18681))
- Raises the /verify-pr agent budget to 260 minutes under a 405-minute job cap and bounds preparation and resolver install time. ([#18719](https://github.com/QwenLM/qwen-code/pull/18719))

### Documentation Updates

New and updated docs covering providers, troubleshooting, and design notes.

- providers: document Morse under OpenAI-compatible providers ([#18790](https://github.com/QwenLM/qwen-code/pull/18790))
- Documents why streaming output can flicker in Windows Terminal and tmux, and explains Ink synchronized updates and environment override scope. ([#16669](https://github.com/QwenLM/qwen-code/pull/16669))
- Adds a troubleshooting entry for TUI flicker in web-based terminals, recommending ui.useTerminalBuffer: false and optionally ui.mouseTracking: false. ([#8867](https://github.com/QwenLM/qwen-code/pull/8867))
- Documents SpecStream as a supported MCP web search service, including its tools, pricing, API key setup, and CLI and settings.json configuration. ([#17333](https://github.com/QwenLM/qwen-code/pull/17333))
- design: create_sub_session across qwen serve daemons ([#18964](https://github.com/QwenLM/qwen-code/pull/18964))
- Added a README at the harness packages root noting that external contributions to these packages are paused, with no reopening timeline given. ([#18933](https://github.com/QwenLM/qwen-code/pull/18933))

### Other Changes

- Closing or merging a PR now reliably cancels its in-flight verify runs and closes orphaned running receipts without affecting other PRs. ([#18716](https://github.com/QwenLM/qwen-code/pull/18716))
- Raises the document export renderer size budget to match merged main, unblocking CI builds and downstream tests. ([#18893](https://github.com/QwenLM/qwen-code/pull/18893))
- Unblocks the MySQL CI unit-test phase by parsing the pull claim deadline explicitly and reading scheduled annotations from class files. ([#18878](https://github.com/QwenLM/qwen-code/pull/18878))
- Adds test coverage ensuring deleting the latest user turn invalidates the cached last-prompt timestamp for that session. ([#17765](https://github.com/QwenLM/qwen-code/pull/17765))
- Adds the P5.6 combined launch gate testing zero-member pull with two Java instances, two Harness processes, fresh MySQL 8.4 schemas, and no direct Session calls. ([#18902](https://github.com/QwenLM/qwen-code/pull/18902))
- Stabilizes the Linux and macOS process-table fanout test by holding the clock in one cache interval and allowing up to ten seconds to reap children. ([#18908](https://github.com/QwenLM/qwen-code/pull/18908))
- Release branch pushes now retry a bounded number of times when GitHub's workflow-scope check times out, preventing aborted Publish Release runs. ([#18910](https://github.com/QwenLM/qwen-code/pull/18910))
- Hosted MySQL test fixtures now align with journal recovery behavior, and new tests cover zombie detection and timeout cleanup paths. ([#18836](https://github.com/QwenLM/qwen-code/pull/18836))
- Sandbox docker builds now receive runner-configured npm/corepack mirrors and HTTP(S) proxies, with automatic fallback to the default registry on registry errors. ([#18901](https://github.com/QwenLM/qwen-code/pull/18901))
- Deflaked the CLI bootstrap-window same-origin exception test by isolating it from ambient HTTP proxy settings and using direct loopback connections. ([#18123](https://github.com/QwenLM/qwen-code/pull/18123))
- Re-synced the harness cli, core, and resource packages to Harness commit 99c928cf15, removing restored legacy telemetry except the anonymous CLI startup event. ([#18940](https://github.com/QwenLM/qwen-code/pull/18940))
- Scanner tests now verify that a single task failure does not log a misleading zero-additional-failures summary. ([#18862](https://github.com/QwenLM/qwen-code/pull/18862))
- serve: allow extension activation across workspaces during pinned turns ([#18936](https://github.com/QwenLM/qwen-code/pull/18936))
- The history-viewport smoke test now resets CPU throttling before its final scroll assertion, reducing flakiness. ([#16693](https://github.com/QwenLM/qwen-code/pull/16693))
- Headless compatibility tests for unimplemented items now use it.skip with reasons instead of pending, while keeping full contracts so they can be re-enabled later. ([#18967](https://github.com/QwenLM/qwen-code/pull/18967))
- subscription: support account image generation and ASR ([#18947](https://github.com/QwenLM/qwen-code/pull/18947))
- Pins 54 external GitHub Action references across release and verification workflows to full commit SHAs, with the Rust action using toolchain 1.97.1. ([#18846](https://github.com/QwenLM/qwen-code/pull/18846))
- PR unit and no-AK integration tests now wait for the shared build and Lint & Static jobs, and build logs show per-command timings. ([#18962](https://github.com/QwenLM/qwen-code/pull/18962))
- Stabilizes web-shell browser tests for retention, activity ranking, and large-file preview by improving keyboard activation and wait conditions. ([#18876](https://github.com/QwenLM/qwen-code/pull/18876))
- Adds tests and shared fixtures covering the external extension execution lane, including full-execution worker delegates and foreground-Shell refusals. ([#18954](https://github.com/QwenLM/qwen-code/pull/18954))
- Syncs Harness packages to commit 4c704dca62, switching in-stream provider error prefixes to English while keeping version and root wiring unchanged. ([#18978](https://github.com/QwenLM/qwen-code/pull/18978))
- Adds pending headless e2e cases for resuming sessions recorded by Qwen Code 0.29.2 using --resume and --continue. ([#18980](https://github.com/QwenLM/qwen-code/pull/18980))
- Strengthens composer browser tests to verify the exact submitted text block, including multiline desktop messages and mobile Chinese drafts. ([#17768](https://github.com/QwenLM/qwen-code/pull/17768))
- Adds a test ensuring streaming paragraph splits prefer a later paragraph boundary when an earlier line mentions a fence marker inline. ([#13329](https://github.com/QwenLM/qwen-code/pull/13329))
- Adds tests confirming the follow-up suggestion filter keeps CJK bounds for mixed Han-Thai text and does not count slashes as Thai words; no behavior change. ([#16968](https://github.com/QwenLM/qwen-code/pull/16968))
- Makes streaming cancellation and publication expiry tests deterministic by synchronizing renewal callbacks and verifying exact cancellation counts. ([#18882](https://github.com/QwenLM/qwen-code/pull/18882))
- Adds a test confirming that enabling a workspace Skill with different casing saves the requested spelling and reports changed with a settings event. ([#18838](https://github.com/QwenLM/qwen-code/pull/18838))
- Adds desktop and mobile tests verifying the simple composer add menu hides Plan even when the host supplies a working Plan toggle. ([#17767](https://github.com/QwenLM/qwen-code/pull/17767))
- Replaces managed loop routing logic with a single machine-readable declaration and adds a drift guard ensuring declared profiles stay in sync with runtime behavior. ([#18701](https://github.com/QwenLM/qwen-code/pull/18701))
- Extends the artifact library navigation test to verify that a workspace reload failure shows an error, keeps the session reachable, and hides the library button. ([#17844](https://github.com/QwenLM/qwen-code/pull/17844))

### 中文摘要

#### 亮点

- Web Shell 流式状态行新增估算提示、可点击停止按钮、更清晰的 Esc 取消提示，并在全部四种语言中本地化已用时间。 ([#18703](https://github.com/QwenLM/qwen-code/pull/18703))
- Web Shell 补齐面板、输入区和协议值中的中文本地化缺口，替换硬编码英文。 ([#18709](https://github.com/QwenLM/qwen-code/pull/18709))
- Web Shell 将 exec 工具 source 以带语法高亮的 JavaScript 代码块展示，保留真实换行，不再显示为转义 JSON 字符串。 ([#18616](https://github.com/QwenLM/qwen-code/pull/18616))
- Web Shell 输入框会话标签列出托管 Host agent 运行，提示需审批的运行，并可跳转到运行卡片，方便在长对话中提交决定。 ([#18786](https://github.com/QwenLM/qwen-code/pull/18786))
- 仅拉取模式的 Harness 池现可通过对象存储准备、检查和预览托管扩展包，不再返回 503 失败。 ([#18930](https://github.com/QwenLM/qwen-code/pull/18930))
- 检测在 Apple Silicon 上通过 Rosetta 2 运行的 Intel 桌面构建，显示明确说明及 Download Apple Silicon version 按钮。 ([#18415](https://github.com/QwenLM/qwen-code/pull/18415))

#### Web Shell 体验与本地化

改进 Web Shell 的流式状态、输入区、本地化与代码展示。

- Web Shell 流式状态行现在提供估算提示、可点击的停止按钮、更清晰的 Esc 取消提示，并在全部四种语言中本地化已用时间。 ([#18703](https://github.com/QwenLM/qwen-code/pull/18703))
- 补齐 Web Shell 的中文本地化缺口，翻译缺失条目并替换面板、输入区和协议值中的硬编码英文。 ([#18709](https://github.com/QwenLM/qwen-code/pull/18709))
- Web Shell 现在将 exec 工具的 source 以带语法高亮的 JavaScript 代码块展示，保留真实换行，不再显示为转义的 JSON 字符串。 ([#18616](https://github.com/QwenLM/qwen-code/pull/18616))
- 通过本地重置最小尺寸和盒模型，保持 Web Shell 输入框附件移除按钮为方形。 ([#18879](https://github.com/QwenLM/qwen-code/pull/18879))
- Web Shell 输入框的会话标签现会列出托管的 Host agent 运行，提示需要审批的运行，并可跳转到运行卡片，方便在长对话中提交决定。 ([#18786](https://github.com/QwenLM/qwen-code/pull/18786))
- 预设会话颜色现在在非主工作区侧边栏中显示为真实分组，分组选择器在目录加载缓慢时不再提前关闭。 ([#18713](https://github.com/QwenLM/qwen-code/pull/18713))

#### Pull-only Harness 与 Session

Pull-only 模式路由、认领截止时间、扩展包与 Hosted Harness 配置。

- 在 pull-only 模式下，side query 和 client-files 注册现在通过 Session 的 pull holder 使用派生凭据路由，队列中不存储任何令牌。 ([#18870](https://github.com/QwenLM/qwen-code/pull/18870))
- 将参考 Helm chart 的 Hosted Harnesses 切换为 pull-only 模式，通过 work poll 认领 Session 而非静态池成员。 ([#18886](https://github.com/QwenLM/qwen-code/pull/18886))
- 在 Turn 等待运行时准备期间，pull-only 认领会强制执行认领截止时间，剩余 P5.6 启动门禁场景已通过。 ([#18915](https://github.com/QwenLM/qwen-code/pull/18915))
- 仅拉取模式的 Harness 池现在可通过对象存储准备、检查和预览托管扩展包，不再返回 503 失败。 ([#18930](https://github.com/QwenLM/qwen-code/pull/18930))
- 新增 opt-in 标志，允许 pull 模式 Hosted Harness 轮询非回环 HTTP work origin，并为该已验证 origin 接受 HTTP Session Store 描述符。 ([#19002](https://github.com/QwenLM/qwen-code/pull/19002))
- 缩短 pull holder 停滞或排空后的恢复时间，减少 Turn 重试和 claim 预留延迟，不改变停滞规则或写入者隔离。 ([#18839](https://github.com/QwenLM/qwen-code/pull/18839))

#### Managed Agent 可靠性

修复 Managed Agent 的命令中继、SSE worker、调度租约与内存占用。

- Managed Agent 命令中继现会核对已完成的 relay 记录，避免恢复的命令使投递一直停留在 relaying 状态。 ([#18898](https://github.com/QwenLM/qwen-code/pull/18898))
- managed-agent 的 SSE worker 现在能在 servlet 关闭后安全完成而不再抛异常，活跃请求仍会收到原始的生产者错误。 ([#18897](https://github.com/QwenLM/qwen-code/pull/18897))
- Managed Agent 的 Turn 调度租约和重试截止时间改用数据库时间，使共享同一 catalog 的所有实例对租约失效和重试到期时间保持一致。 ([#18953](https://github.com/QwenLM/qwen-code/pull/18953))
- 通过共享重复对象引用、将 prompt 缓存上限设为 128 并清除已结束轮次的增量，降低 Managed Session authority 每会话常驻内存。 ([#18979](https://github.com/QwenLM/qwen-code/pull/18979))
- managed-agent: Batch Hosted Harness message reads ([#18934](https://github.com/QwenLM/qwen-code/pull/18934))

#### Session 与 Runtime 生命周期

修复 Session 创建、删除、外部 Runtime 放置与生命周期处理。

- 未绑定 Session 创建现在可在 InnoDB 死锁后通过重放已提交回执或在新事务中重试来恢复。 ([#18924](https://github.com/QwenLM/qwen-code/pull/18924))
- 删除 Hosted Session 时现在会等待运行中的异步 Hook 结算，在原 Runtime 上跟踪取消直至获得持久结果。 ([#18926](https://github.com/QwenLM/qwen-code/pull/18926))
- 当绑定的外部 Runtime 放置槽退役时将其释放，而不再保留在内存中直到 Broker 重启。 ([#18972](https://github.com/QwenLM/qwen-code/pull/18972))
- 允许同一绑定和代际的后续轮次使用外部前台 Shell，同时较早轮次仍可确认结果而不会接管。 ([#18872](https://github.com/QwenLM/qwen-code/pull/18872))
- 对于已预热但无任何 Runtime 活动的专用绑定，允许 lifecycle v2 关闭和删除按从未初始化处理，与共享绑定检查保持一致。 ([#18994](https://github.com/QwenLM/qwen-code/pull/18994))
- 跨副本冷启动接管现在覆盖所有已准入的外部 Runtime 部署，而不仅是 external-files 绑定，修复多副本外部 Runtime 行为。 ([#18981](https://github.com/QwenLM/qwen-code/pull/18981))
- 创建空的绑定工作区会话不再预热其 Runtime worker，session-create-warm 设置已被移除。 ([#18942](https://github.com/QwenLM/qwen-code/pull/18942))

#### 模型提供方与 API 修复

针对 Gemini、Qwen 与 workspace 生成 API 的修复与功能。

- 修复 Gemini 侧查询的 baseUrl 规范化以避免 API 版本后缀重复，并包装裸 functionResponse 部分以正确提升工具媒体。 ([#18748](https://github.com/QwenLM/qwen-code/pull/18748))
- 修复设置中 0.28 工具名检查，使 hook 匹配器按非锚定正则求值，与内核匹配方式一致。 ([#18971](https://github.com/QwenLM/qwen-code/pull/18971))
- qwen: Authenticate from OPENAI_* alone and reject 0.28 tool names in settings ([#18960](https://github.com/QwenLM/qwen-code/pull/18960))
- qwen: Send an undeclared -m id as is in headless runs ([#18951](https://github.com/QwenLM/qwen-code/pull/18951))
- POST /workspace/generate 现支持可选工作区选择、严格快速模型策略，以及包括 "none" 的请求级推理控制。 ([#18827](https://github.com/QwenLM/qwen-code/pull/18827))
- ci: preserve Runtime identity in long-answer failover ([#18679](https://github.com/QwenLM/qwen-code/pull/18679))

#### 桌面端与 CLI 修复

Rosetta 检测、CLI 流式分割器与工具账本键处理。

- 检测在 Apple Silicon 上通过 Rosetta 2 运行的 Intel 桌面构建，显示明确说明及 Download Apple Silicon version 按钮。 ([#18415](https://github.com/QwenLM/qwen-code/pull/18415))
- 修复 CLI 流式分割器：当内容结束于从偏移 0 开始的未闭合代码块内时保持整体，不再返回 0 分割点。 ([#18996](https://github.com/QwenLM/qwen-code/pull/18996))
- 工具执行账本现接受最长 257 字符的完整 runtimeSessionId:toolCallId 复合键，修复了预留被拒绝的问题。 ([#18900](https://github.com/QwenLM/qwen-code/pull/18900))

#### 审查与验证工具

Linux bwrap 回退、数据库验证配方与 /verify-pr 预算调整。

- 为 /review 可信执行新增 Linux bwrap 回退后端，并通过两阶段离线流程加固共享内核依赖安装。 ([#18866](https://github.com/QwenLM/qwen-code/pull/18866))
- 为 /verify-pr 技能新增通用数据库验证配方，更新为 MySQL 8.4，并加入安全校验与 CI 注册。 ([#18681](https://github.com/QwenLM/qwen-code/pull/18681))
- 将 /verify-pr 的 agent 预算提升至 260 分钟，作业上限 405 分钟，并限制准备与解析器安装时间。 ([#18719](https://github.com/QwenLM/qwen-code/pull/18719))

#### 文档更新

新增与更新的文档，涵盖提供方、故障排查与设计说明。

- providers: document Morse under OpenAI-compatible providers ([#18790](https://github.com/QwenLM/qwen-code/pull/18790))
- 记录 Windows Terminal 和 tmux 中流式输出闪烁的原因，并说明 Ink 同步更新和环境变量覆盖范围。 ([#16669](https://github.com/QwenLM/qwen-code/pull/16669))
- 新增基于网页终端 TUI 闪烁的故障排查条目，建议设置 ui.useTerminalBuffer: false，可选 ui.mouseTracking: false。 ([#8867](https://github.com/QwenLM/qwen-code/pull/8867))
- 在文档中新增 SpecStream 作为支持的 MCP 网页搜索服务，包含其工具、费用、API key 设置以及 CLI 和 settings.json 配置。 ([#17333](https://github.com/QwenLM/qwen-code/pull/17333))
- design: create_sub_session across qwen serve daemons ([#18964](https://github.com/QwenLM/qwen-code/pull/18964))
- 在 harness 包根目录新增 README，说明这些包的外部贡献已暂停，且未给出恢复时间。 ([#18933](https://github.com/QwenLM/qwen-code/pull/18933))

#### 其他变更

- 关闭或合并 PR 时现在会可靠地取消其进行中的 verify 运行并关闭遗留的 running 回执，且不影响其他 PR。 ([#18716](https://github.com/QwenLM/qwen-code/pull/18716))
- 提高文档导出渲染器体积预算以匹配合并后的 main，解除 CI 构建和下游测试的阻塞。 ([#18893](https://github.com/QwenLM/qwen-code/pull/18893))
- 通过显式解析 pull claim 截止时间并从类文件读取调度注解，解除 MySQL CI 单元测试阶段的阻塞。 ([#18878](https://github.com/QwenLM/qwen-code/pull/18878))
- 新增测试覆盖，确保删除最新用户轮次后会使该会话缓存的 last-prompt 时间戳失效。 ([#17765](https://github.com/QwenLM/qwen-code/pull/17765))
- 新增 P5.6 组合启动门禁，用两个 Java 实例、两个 Harness 进程和全新 MySQL 8.4 schema 测试零成员 pull，且无直接 Session 调用。 ([#18902](https://github.com/QwenLM/qwen-code/pull/18902))
- 通过将时钟保持在一个缓存区间内并允许最多十秒回收子进程，稳定 Linux 和 macOS 进程表 fanout 测试。 ([#18908](https://github.com/QwenLM/qwen-code/pull/18908))
- 当 GitHub 工作流范围检查超时时，发布分支推送现在会有限次重试，避免 Publish Release 运行中止。 ([#18910](https://github.com/QwenLM/qwen-code/pull/18910))
- Hosted MySQL 测试夹具现已与日志恢复行为对齐，并新增僵尸检测与超时清理路径的测试。 ([#18836](https://github.com/QwenLM/qwen-code/pull/18836))
- 沙箱 docker 构建现在会接收 runner 配置的 npm/corepack 镜像和 HTTP(S) 代理，并在注册表出错时自动回退到默认注册表。 ([#18901](https://github.com/QwenLM/qwen-code/pull/18901))
- 通过隔离环境 HTTP 代理设置并使用直连回环连接，消除了 CLI bootstrap-window 同源异常测试的不稳定。 ([#18123](https://github.com/QwenLM/qwen-code/pull/18123))
- 将 harness 的 cli、core 和 resource 包重新同步到 Harness 提交 99c928cf15，移除恢复的旧遥测，仅保留匿名 CLI 启动事件。 ([#18940](https://github.com/QwenLM/qwen-code/pull/18940))
- 扫描器测试现在验证单个任务失败时不会记录误导性的零额外失败摘要。 ([#18862](https://github.com/QwenLM/qwen-code/pull/18862))
- serve: allow extension activation across workspaces during pinned turns ([#18936](https://github.com/QwenLM/qwen-code/pull/18936))
- 历史视口冒烟测试现在在最终滚动断言前重置 CPU 节流，减少不稳定。 ([#16693](https://github.com/QwenLM/qwen-code/pull/16693))
- 针对不再实现的功能，headless 兼容性测试由 pending 改为带原因的 it.skip，并保留完整契约以便日后重新启用。 ([#18967](https://github.com/QwenLM/qwen-code/pull/18967))
- Qwen Account 订阅凭证现可在 CLI、ACP 模型选择和 Desktop/Web Shell 设置中支持图像生成与语音转写，并需显式选择模型。 ([#18947](https://github.com/QwenLM/qwen-code/pull/18947))
- 将发布和验证工作流中的 54 个外部 GitHub Action 引用固定到完整 commit SHA，其中 Rust action 使用工具链 1.97.1。 ([#18846](https://github.com/QwenLM/qwen-code/pull/18846))
- PR 单元测试和无 AK 集成测试现在需等待共享构建与 Lint & Static 任务完成，构建日志会显示各命令耗时。 ([#18962](https://github.com/QwenLM/qwen-code/pull/18962))
- 通过改进键盘激活和等待条件，稳定 web-shell 的保留、活动排名和大文件预览浏览器测试。 ([#18876](https://github.com/QwenLM/qwen-code/pull/18876))
- 新增测试和共享夹具，覆盖外部扩展执行通道，包括完整执行 worker 委托和前台 Shell 拒绝场景。 ([#18954](https://github.com/QwenLM/qwen-code/pull/18954))
- 将 Harness 包同步至提交 4c704dca62，把流内提供方错误前缀改为英文，版本和根配置保持不变。 ([#18978](https://github.com/QwenLM/qwen-code/pull/18978))
- 新增待定无头 e2e 用例，使用 --resume 和 --continue 恢复 Qwen Code 0.29.2 记录的会话。 ([#18980](https://github.com/QwenLM/qwen-code/pull/18980))
- 加强 composer 浏览器测试，精确校验提交的文本块，包括桌面多行消息和移动端中文草稿。 ([#17768](https://github.com/QwenLM/qwen-code/pull/17768))
- 新增测试，确保当较早行内联提及围栏标记时，流式段落拆分仍优先选择较晚的段落边界。 ([#13329](https://github.com/QwenLM/qwen-code/pull/13329))
- 新增测试，确认后续建议过滤器对汉泰混排文本保留 CJK 边界，且不将斜杠计为泰语单词；行为无变化。 ([#16968](https://github.com/QwenLM/qwen-code/pull/16968))
- 通过同步续期回调并校验精确的取消次数，使流式取消和发布过期测试具有确定性。 ([#18882](https://github.com/QwenLM/qwen-code/pull/18882))
- 新增测试，确认以不同大小写启用 workspace Skill 时会保存请求的拼写，并返回 changed 及 settings 事件。 ([#18838](https://github.com/QwenLM/qwen-code/pull/18838))
- 新增桌面和移动端测试，验证即使宿主提供可用的 Plan 开关，简单输入框添加菜单仍隐藏 Plan。 ([#17767](https://github.com/QwenLM/qwen-code/pull/17767))
- 用单一机器可读声明替换 managed loop 路由逻辑，并新增漂移防护确保声明的 profile 与运行时行为一致。 ([#18701](https://github.com/QwenLM/qwen-code/pull/18701))
- 扩展 artifact 库导航测试，验证 workspace 重新加载失败时显示错误、会话仍可访问并隐藏库按钮。 ([#17844](https://github.com/QwenLM/qwen-code/pull/17844))

### Complete Change List (72 pull requests)

#### Features

- managed-agent: Shorten recovery after a pull holder stalls or drains (P5.4) ([#18839](https://github.com/QwenLM/qwen-code/pull/18839)) by @doudouOUC
- web-shell: make the streaming status line honest and actionable ([#18703](https://github.com/QwenLM/qwen-code/pull/18703)) by @wenshao
- web-shell: fill Chinese coverage gaps across the UI ([#18709](https://github.com/QwenLM/qwen-code/pull/18709)) by @wenshao
- managed-agent: derive channel credentials and route pull-only side queries and client files (P5.3) ([#18870](https://github.com/QwenLM/qwen-code/pull/18870)) by @doudouOUC
- kubernetes: Run the reference chart's Harnesses pull-only (P5.5b) ([#18886](https://github.com/QwenLM/qwen-code/pull/18886)) by @doudouOUC
- daemon: add workspace generation options ([#18827](https://github.com/QwenLM/qwen-code/pull/18827)) by @callmeYe
- web-shell: show exec tool source as highlighted JavaScript ([#18616](https://github.com/QwenLM/qwen-code/pull/18616)) by @BigDaddy1337
- review: add Linux bwrap fallback backend and two-phase offline install hardening ([#18866](https://github.com/QwenLM/qwen-code/pull/18866)) by @wenshao
- managed-agent: Prepare packages in pull-only mode through object links ([#18930](https://github.com/QwenLM/qwen-code/pull/18930)) by @doudouOUC
- qwen: Send an undeclared -m id as is in headless runs ([#18951](https://github.com/QwenLM/qwen-code/pull/18951)) by @sorrycc
- qwen: Authenticate from OPENAI_* alone and reject 0.28 tool names in settings ([#18960](https://github.com/QwenLM/qwen-code/pull/18960)) by @sorrycc
- subscription: support account image generation and ASR ([#18947](https://github.com/QwenLM/qwen-code/pull/18947)) by @liuxuely0626
- web-shell: list Agent Collaboration runs in the composer chip ([#18786](https://github.com/QwenLM/qwen-code/pull/18786)) by @yiliang114
- serve: Allow opt-in HTTP work and Session Store origin for Hosted Harness ([#19002](https://github.com/QwenLM/qwen-code/pull/19002)) by @doudouOUC

#### Bug Fixes

- ci: preserve Runtime identity in long-answer failover ([#18679](https://github.com/QwenLM/qwen-code/pull/18679)) by @yiliang114
- build: align document export budget with merged main ([#18893](https://github.com/QwenLM/qwen-code/pull/18893)) by @yiliang114
- managed-agent: Unblock the MySQL CI unit-test phase ([#18878](https://github.com/QwenLM/qwen-code/pull/18878)) by @doudouOUC
- desktop: guide Rosetta 2 users to the Apple Silicon build ([#18415](https://github.com/QwenLM/qwen-code/pull/18415)) by @luoxuanzao
- web-shell: keep attachment remove buttons round in embeds ([#18879](https://github.com/QwenLM/qwen-code/pull/18879)) by @callmeYe
- managed-agent: Enforce pull claim deadline during runtime preparation and complete P5.6 gate cases ([#18915](https://github.com/QwenLM/qwen-code/pull/18915)) by @doudouOUC
- web-shell: restore secondary color groups and delayed picker ([#18713](https://github.com/QwenLM/qwen-code/pull/18713)) by @dreamWB
- managed-agent: Recover unbound Session creation after deadlocks ([#18924](https://github.com/QwenLM/qwen-code/pull/18924)) by @doudouOUC
- cli: Drain async Hooks during Hosted Session deletion ([#18926](https://github.com/QwenLM/qwen-code/pull/18926)) by @doudouOUC
- managed-agent: fit composite tool execution keys in the ledger ([#18900](https://github.com/QwenLM/qwen-code/pull/18900)) by @yiliang114
- managed-agent: handle SSE completion after servlet shutdown ([#18897](https://github.com/QwenLM/qwen-code/pull/18897)) by @yiliang114
- serve: allow extension activation across workspaces during pinned turns ([#18936](https://github.com/QwenLM/qwen-code/pull/18936)) by @chiga0
- managed-agent: Run Turn dispatch leases on database time ([#18953](https://github.com/QwenLM/qwen-code/pull/18953)) by @doudouOUC
- managed-agent: reconcile settled command relay rows ([#18898](https://github.com/QwenLM/qwen-code/pull/18898)) by @yiliang114
- qwen: Check 0.28 tool names in settings the way the kernel matches them ([#18971](https://github.com/QwenLM/qwen-code/pull/18971)) by @sorrycc
- managed-agent: Release external Runtime placement slots on binding retirement ([#18972](https://github.com/QwenLM/qwen-code/pull/18972)) by @doudouOUC
- managed-agent: admit external foreground Shell across turns ([#18872](https://github.com/QwenLM/qwen-code/pull/18872)) by @yiliang114
- managed-agent: Allow lifecycle v2 neverInitialized on zero-activity dedicated bindings ([#18994](https://github.com/QwenLM/qwen-code/pull/18994)) by @doudouOUC
- core: normalize side-query Gemini baseUrl and promote bare tool media ([#18748](https://github.com/QwenLM/qwen-code/pull/18748)) by @yiliang114
- managed-agent: Adopt all external Runtime bindings across Broker replicas ([#18981](https://github.com/QwenLM/qwen-code/pull/18981)) by @doudouOUC
- cli: keep an unclosed fence whole instead of stalling the split ([#18996](https://github.com/QwenLM/qwen-code/pull/18996)) by @yiliang114

#### Performance

- managed-agent: Batch Hosted Harness message reads ([#18934](https://github.com/QwenLM/qwen-code/pull/18934)) by @doudouOUC
- managed-agent: Reduce resident memory in Managed Session authority ([#18979](https://github.com/QwenLM/qwen-code/pull/18979)) by @doudouOUC

#### Documentation

- verify-pr: add generic database verification recipe covering Managed Agent MySQL 8.4 ([#18681](https://github.com/QwenLM/qwen-code/pull/18681)) by @wenshao
- harness: Note that external contributions are paused ([#18933](https://github.com/QwenLM/qwen-code/pull/18933)) by @sorrycc
- providers: document Morse under OpenAI-compatible providers ([#18790](https://github.com/QwenLM/qwen-code/pull/18790)) by @askmorse
- design: create_sub_session across qwen serve daemons ([#18964](https://github.com/QwenLM/qwen-code/pull/18964)) by @qqqys
- cli: explain synchronized output in Windows Terminal ([#16669](https://github.com/QwenLM/qwen-code/pull/16669)) by @2SinceJuly
- troubleshooting: add workaround for TUI flicker in web-based terminals ([#8867](https://github.com/QwenLM/qwen-code/pull/8867)) by @LelandJin
- tools: add SpecStream to the web search MCP services ([#17333](https://github.com/QwenLM/qwen-code/pull/17333)) by @Specstreamai

#### Internal Changes

- ci(verify): finish the cancel with force-cancel, and close the receipt it orphans ([#18716](https://github.com/QwenLM/qwen-code/pull/18716)) by @wenshao
- test(core): cover last prompt invalidation after turn deletion ([#17765](https://github.com/QwenLM/qwen-code/pull/17765)) by @Barzabel
- test(managed-agent): Add the P5.6 combined launch gate for zero-member pull ([#18902](https://github.com/QwenLM/qwen-code/pull/18902)) by @doudouOUC
- test(cli): stabilize process table fanout on busy runners ([#18908](https://github.com/QwenLM/qwen-code/pull/18908)) by @Barzabel
- ci(verify): raise verify to 260 agent minutes under a 405-minute job cap ([#18719](https://github.com/QwenLM/qwen-code/pull/18719)) by @wenshao
- ci(release): retry release branch push on GitHub workflow-check timeout ([#18910](https://github.com/QwenLM/qwen-code/pull/18910)) by @wenshao
- test(ci): align Hosted MySQL fixtures with journal recovery ([#18836](https://github.com/QwenLM/qwen-code/pull/18836)) by @yiliang114
- ci(docker): forward npm mirror and proxy fallback into sandbox builds ([#18901](https://github.com/QwenLM/qwen-code/pull/18901)) by @wenshao
- test(cli): deflake the bootstrap-window same-origin exception (#18113) ([#18123](https://github.com/QwenLM/qwen-code/pull/18123)) by @qwen-code-dev-bot
- chore(harness): Sync the Harness packages to 99c928cf15 ([#18940](https://github.com/QwenLM/qwen-code/pull/18940)) by @sorrycc
- test(managed-agent): cover single-failure scan logging ([#18862](https://github.com/QwenLM/qwen-code/pull/18862)) by @dancvv
- refactor(managed-agent): remove Session-create warm ([#18942](https://github.com/QwenLM/qwen-code/pull/18942)) by @doudouOUC
- test(web-shell): reset CPU throttle before the history-viewport live assertion ([#16693](https://github.com/QwenLM/qwen-code/pull/16693)) by @2SinceJuly
- test(qwen): Skip headless e2e cases for compatibility items that are not planned ([#18967](https://github.com/QwenLM/qwen-code/pull/18967)) by @sorrycc
- ci: pin release and verification actions to commit SHAs ([#18846](https://github.com/QwenLM/qwen-code/pull/18846)) by @yiliang114
- ci: avoid redundant PR validation work ([#18962](https://github.com/QwenLM/qwen-code/pull/18962)) by @yiliang114
- test(web-shell): stabilize retention, activity and large-file browser cases ([#18876](https://github.com/QwenLM/qwen-code/pull/18876)) by @yiliang114
- test: strengthen external extension lane coverage ([#18954](https://github.com/QwenLM/qwen-code/pull/18954)) by @yiliang114
- chore(harness): Sync the Harness packages to 4c704dca62 ([#18978](https://github.com/QwenLM/qwen-code/pull/18978)) by @sorrycc
- test(qwen): Pin resuming sessions written by Qwen Code 0.29.2 ([#18980](https://github.com/QwenLM/qwen-code/pull/18980)) by @sorrycc
- test(web-shell): verify submitted text after composer edits ([#17768](https://github.com/QwenLM/qwen-code/pull/17768)) by @Barzabel
- test(cli): pin paragraph splitting next to an inline fence marker ([#13329](https://github.com/QwenLM/qwen-code/pull/13329)) by @he-yufeng
- test(core): pin the CJK guard and word-like count in the Thai follow-up filter ([#16968](https://github.com/QwenLM/qwen-code/pull/16968)) by @spped2000
- test(managed-agent): synchronize cancellation and publication expiry checks ([#18882](https://github.com/QwenLM/qwen-code/pull/18882)) by @yiliang114
- test(serve): cover case-only workspace skill opt-ins ([#18838](https://github.com/QwenLM/qwen-code/pull/18838)) by @bluefateludi
- test(web-shell): cover host-supplied Plan in simple menus ([#17767](https://github.com/QwenLM/qwen-code/pull/17767)) by @Barzabel
- refactor(managed-agent): declare the loop routing once, as data ([#18701](https://github.com/QwenLM/qwen-code/pull/18701)) by @wenshao
- test(web-shell): cover artifact library access after workspace reload failure ([#17844](https://github.com/QwenLM/qwen-code/pull/17844)) by @Barzabel

### New Contributors

- @askmorse made their first contribution in [#18790](https://github.com/QwenLM/qwen-code/pull/18790)
- @dancvv made their first contribution in [#18862](https://github.com/QwenLM/qwen-code/pull/18862)
- @LelandJin made their first contribution in [#8867](https://github.com/QwenLM/qwen-code/pull/8867)
- @Specstreamai made their first contribution in [#17333](https://github.com/QwenLM/qwen-code/pull/17333)

**Full Changelog**: https://github.com/QwenLM/qwen-code/compare/v0.29.2...v0.29.3

## [0.29.2](https://github.com/QwenLM/qwen-code/releases/tag/v0.29.2) - 2026-12-02

### Highlights

- New read-only API GET /v1/agents/sessions/{sessionId}/skills returns ordered names and descriptions of user-invocable Session Skills. ([#18674](https://github.com/QwenLM/qwen-code/pull/18674))
- Web Shell Settings → Models now supports per-model thinking, effort and context window defaults, with source display and reset to inherit. ([#18529](https://github.com/QwenLM/qwen-code/pull/18529))
- Independent tool calls now run PreToolUse hooks concurrently, cutting the six-read fixture's median from 1,897.54 ms to 385.31 ms (79.7% reduction). ([#18727](https://github.com/QwenLM/qwen-code/pull/18727))
- Adds full Arabic support to the CLI and Web Shell, including right-to-left layout in the Web Shell and exported HTML transcripts. ([#17437](https://github.com/QwenLM/qwen-code/pull/17437))
- Web Shell session menu gains "Move to workspace…" with a trusted local workspace picker, inline errors, and automatic reopening in the target workspace. ([#18835](https://github.com/QwenLM/qwen-code/pull/18835))
- Web Shell "Token Usage" becomes "Usage & Time", with tiles for tokens, cache hit rate, time, speed and first-token time above five collapsible boards. ([#18757](https://github.com/QwenLM/qwen-code/pull/18757))

### Breaking Changes

No known breaking changes.

### Session Skills & Managed Agent APIs

New read-only and authenticated endpoints expose Session Skills, ACP JSON-RPC sessions, and placement bindings to embedded callers.

- Adds the read-only public API endpoint GET /v1/agents/sessions/{sessionId}/skills, returning ordered names and descriptions of user-invocable Session Skills. ([#18674](https://github.com/QwenLM/qwen-code/pull/18674))
- Adds an authenticated Managed Agent endpoint speaking ACP v1 JSON-RPC over HTTP and SSE for sessions, prompts, streaming updates, and tool permissions. ([#18849](https://github.com/QwenLM/qwen-code/pull/18849))
- Lets embedded callers resolve a Harness Session placement and read its latest persisted binding, including released generations, without creating a worker. ([#18813](https://github.com/QwenLM/qwen-code/pull/18813))
- web-shell: support session-required Skills menus ([#18116](https://github.com/QwenLM/qwen-code/pull/18116))

### Harness Pull & Holder Channel

Pull-held Sessions gain durable holder-channel requests, end-to-end delivery, pull-only pools, and claim-based placement.

- Adds a durable store for holder-channel requests to pull-held Sessions, fenced by placement so requests cannot land behind a takeover. ([#18684](https://github.com/QwenLM/qwen-code/pull/18684))
- Connects the holder channel end to end so pull-held Session calls travel through the holder's work poll, with no behavior change until claims mark placements pull-held. ([#18690](https://github.com/QwenLM/qwen-code/pull/18690))
- Makes Turns on pull-held Sessions run without a Harness event stream and delivers cancellation via the holder channel, with no behavior change yet. ([#18705](https://github.com/QwenLM/qwen-code/pull/18705))
- Enables the holder channel so pollers outside Java's pool configuration can claim released Sessions and receive all later calls through their work poll. ([#18708](https://github.com/QwenLM/qwen-code/pull/18708))
- Adds an opt-in harness-pull first-placement setting so new Sessions are claimed by a polling Harness instead of assigned round robin. ([#18737](https://github.com/QwenLM/qwen-code/pull/18737))
- Fixes holder-channel negotiation deadlocks and queues creates on their Session so out-of-pool pull works in real processes. ([#18783](https://github.com/QwenLM/qwen-code/pull/18783))
- Java can now run a Hosted Harness pool with no configured members in pull-only mode, with each instance negotiating its feature contract from the first poller. ([#18825](https://github.com/QwenLM/qwen-code/pull/18825))
- Wakes pull-holder work polls and callers on a Java instance from a shared 50 ms tick instead of independent SQL rechecks. ([#18808](https://github.com/QwenLM/qwen-code/pull/18808))
- managed-agent: Claim Sessions for lifecycle operations in pull-only mode (P5.2) ([#18845](https://github.com/QwenLM/qwen-code/pull/18845))
- managed-agent: Report Harness claim demand as gauges (P5.5a) ([#18837](https://github.com/QwenLM/qwen-code/pull/18837))
- cli: Cap the Sessions a Hosted Harness claims (P3.1) ([#18736](https://github.com/QwenLM/qwen-code/pull/18736))
- managed-agent: Fence holder requests on release ([#18720](https://github.com/QwenLM/qwen-code/pull/18720))
- Separates historical external binding settlement from execution admission so terminated or never-allocated bindings can be released without blocking later placement. ([#18777](https://github.com/QwenLM/qwen-code/pull/18777))
- Closing or deleting a Session is now refused while an automation model turn is still active, preventing close operations from being created mid-turn. ([#18834](https://github.com/QwenLM/qwen-code/pull/18834))

### Web Shell UI & Settings

Sidebar visibility settings, per-model defaults, mobile composer, usage panel, and richer tables improve the Web Shell experience.

- New settings ui.sidebar.showPrWatches, ui.sidebar.showGoals and ui.sidebar.showArtifacts hide those Web Shell sidebar entries; all default on. ([#18707](https://github.com/QwenLM/qwen-code/pull/18707))
- Web Shell Settings → Models now supports per-model thinking, effort and context window defaults with scope, source display and reset to inherit. ([#18529](https://github.com/QwenLM/qwen-code/pull/18529))
- Web Shell dialogs on iOS and Android now stay fully visible above the software keyboard, and iOS Add-to-Home-Screen metadata is improved. ([#18706](https://github.com/QwenLM/qwen-code/pull/18706))
- Mobile Web Shell users can collapse the composer into a floating trigger, freeing transcript space while keeping unsent work and turn controls accessible. ([#18767](https://github.com/QwenLM/qwen-code/pull/18767))
- The Web Shell "Token Usage" panel becomes "Usage & Time", with headline tiles for tokens, cache hit rate, time, speed and first-token time above five collapsible boards. ([#18757](https://github.com/QwenLM/qwen-code/pull/18757))
- Enhanced Markdown tables now show a shared hoverable tooltip for truncated headers, cells, and row details, letting users scroll and copy long content. ([#18729](https://github.com/QwenLM/qwen-code/pull/18729))
- Web Shell folds three or more consecutive routine background wakeup rounds into one toggleable summary row and restores readable task identity for background shell tasks. ([#18664](https://github.com/QwenLM/qwen-code/pull/18664))
- Web Shell hosts can now customize turn artifact card actions, keeping built-in actions, composing download and preview controls, or replacing buttons entirely. ([#18756](https://github.com/QwenLM/qwen-code/pull/18756))
- Adds "Move to workspace…" to the Web Shell session menu, with a picker of trusted local workspaces, inline errors, and automatic reopening in the target workspace. ([#18835](https://github.com/QwenLM/qwen-code/pull/18835))
- Adds a daemon operation that moves an idle session to another registered workspace, refusing sessions with work in flight and relocating the transcript and tools. ([#18760](https://github.com/QwenLM/qwen-code/pull/18760))
- Fixes the Web Shell thinking picker so it matches /effort, showing the confirmed tier and preserving the workspace default for new tasks. ([#18715](https://github.com/QwenLM/qwen-code/pull/18715))
- The session hover popover now reuses the sidebar's pulsing green and amber status dots for running and background-only states, matching the row's visual language. ([#18745](https://github.com/QwenLM/qwen-code/pull/18745))
- Shell mode now preserves draft composer tags when recalling history and restores them when navigating back to the draft, matching prompt mode on desktop and touch editors. ([#18672](https://github.com/QwenLM/qwen-code/pull/18672))
- Web Shell now runs the built-in /pr command immediately during active turns, resolving bare pull request numbers through a new workspace-scoped daemon route. ([#18702](https://github.com/QwenLM/qwen-code/pull/18702))
- generated-ui: let a follow-up card revise an earlier one ([#18669](https://github.com/QwenLM/qwen-code/pull/18669))

### Hooks & Agent Behavior

PreCompact and Stop hooks gain new control paths, exec-form command hooks arrive, and subagents move to the event-bus kernel.

- PreCompact hooks can now block compaction via decision block/deny or exit code 2, and command hook output steers the summary text. ([#18656](https://github.com/QwenLM/qwen-code/pull/18656))
- Stop and SubagentStop hooks returning additionalContext now continue the turn with that text, subject to the same loop protection as blocks. ([#18657](https://github.com/QwenLM/qwen-code/pull/18657))
- Command hooks can now set args to run in exec form without a shell, passing each element as one argument and expanding project directory variables as plain text. ([#18818](https://github.com/QwenLM/qwen-code/pull/18818))
- Subagents and workflow agents now run on the event-bus kernel by default, with an opt-out via the eventBusAgentLoop setting or environment variable. ([#18730](https://github.com/QwenLM/qwen-code/pull/18730))
- Auto Mode's permission classifier now explicitly considers AGENTS.md instructions when judging project intent for routine actions. ([#18704](https://github.com/QwenLM/qwen-code/pull/18704))
- Native extensions now load AGENTS.md as a default context file alongside QWEN.md, so extensions using only AGENTS.md need no manifest entry. ([#18530](https://github.com/QwenLM/qwen-code/pull/18530))

### Model & Multimodal Support

Gemini, Vertex, and OpenAI Responses gain native multimodal handling, dialect support, and correct context windows.

- core: fix Gemini/Vertex long-stream transport and support native multimodal tool outputs ([#18522](https://github.com/QwenLM/qwen-code/pull/18522))
- core,cli: support OpenAI Responses multimodal/dialects and auto-select Chat Completions audio encoding ([#18523](https://github.com/QwenLM/qwen-code/pull/18523))
- core: resolve context windows for same-provider model overrides ([#18304](https://github.com/QwenLM/qwen-code/pull/18304))

### SDK, CLI & Mods

Java SDK HttpClient injection, Mods host APIs, CLI flag translation, settings migration, and Arabic localization expand developer reach.

- The Java SDK Hosted Harness client can now be built with a caller-supplied HttpClient, routing all exchanges including capability negotiation through it. ([#18688](https://github.com/QwenLM/qwen-code/pull/18688))
- Mods can now call $.env.get, $.settings.read, $.telemetry.log and $.telemetry.mark in all hosts, and presentation gains isColorless. ([#18654](https://github.com/QwenLM/qwen-code/pull/18654))
- The Qwen CLI now translates 0.28 root flags such as -y and --approval-mode, and unsupported usages fail at startup with a stderr message and exit code 1. ([#18811](https://github.com/QwenLM/qwen-code/pull/18811))
- QwenSettingsService now automatically and idempotently migrates 0.28 settings to the Harness format, including project settings, without modifying tracked files. ([#18762](https://github.com/QwenLM/qwen-code/pull/18762))
- Adds full Arabic support to the CLI and Web Shell, including right-to-left layout in the Web Shell and exported HTML transcripts. ([#17437](https://github.com/QwenLM/qwen-code/pull/17437))
- Adds headless compatibility end-to-end tests for the new Qwen Code CLI covering prompt input, output formats and sandboxed execution. ([#18746](https://github.com/QwenLM/qwen-code/pull/18746))

### PR Verification & CI Reliability

Verification gains microVM profiles, WebKit coverage, screenshot publishing, and more reliable runners and caching.

- PR verification now covers Web Shell browser and iOS Safari/WebKit with explicit boundaries, a local recipe, and path-gated WebKit in CI. ([#18698](https://github.com/QwenLM/qwen-code/pull/18698))
- Adds java, browser, and full microVM rootfs profiles with automatic profile selection and guest toolchain setup for PR verification. ([#18685](https://github.com/QwenLM/qwen-code/pull/18685))
- Publishes verify screenshots to a GitHub assets repository with commit-pinned URLs, keeping the text report when uploads fail. ([#18778](https://github.com/QwenLM/qwen-code/pull/18778))
- A new workflow cancels active automatic verify-pr runs when a PR is merged or closed, preventing long-running verification jobs after merge. ([#18662](https://github.com/QwenLM/qwen-code/pull/18662))
- Legacy transcript renderer downloads in CI now use the configured proxy, npm registry mirror, and verified cache, eliminating intermittent 180-second E2E timeouts. ([#18678](https://github.com/QwenLM/qwen-code/pull/18678))
- Incremental CI build cleanup is now scoped to the changed workspace, so rebuilding one package no longer deletes cached output for sibling packages. ([#18755](https://github.com/QwenLM/qwen-code/pull/18755))
- Moves Hosted Java, Spring, MySQL fault gates and failover E2E lanes onto the persistent ECS runner pool with shared checkout hygiene. ([#18726](https://github.com/QwenLM/qwen-code/pull/18726))
- Routes write-permission fork PR gates and trusted lanes to self-hosted ECS runners while keeping untrusted fork execution isolated and the kill-switch intact. ([#18750](https://github.com/QwenLM/qwen-code/pull/18750))
- PR safety precheck now uses cone-mode sparse checkout so the trusted scripts directory materializes correctly on runners with an absolute Git directory. ([#18810](https://github.com/QwenLM/qwen-code/pull/18810))
- Isolates /tmp inside each review job's NVMe scratch directory via bwrap on self-hosted runners and hardens scratch cleanup. ([#18686](https://github.com/QwenLM/qwen-code/pull/18686))
- Automated PR review now always uses tiered fail-closed sandbox isolation, forcing hardware isolation when the container or pinned sandbox image is unavailable. ([#18355](https://github.com/QwenLM/qwen-code/pull/18355))

### Workspace & Session Lifecycle

External Workspace provisioning, private unbound Sessions, and safer close and cleanup behavior improve session management.

- New unbound Sessions created via Public or WebShell are now private to the creating actor, while existing shared and Workspace Sessions keep their current access. ([#17471](https://github.com/QwenLM/qwen-code/pull/17471))
- Wires the external foreground-Shell profile through the Control Plane, External Workspace Provisioner and Runtime Broker with dispatch, cancel and reconcile fences. ([#17474](https://github.com/QwenLM/qwen-code/pull/17474))
- Lets explicitly configured external Workspace Workers run extension Skills, scripts, MCP tools, and hooks, while public child Agents are reported as degraded and deferred. ([#18114](https://github.com/QwenLM/qwen-code/pull/18114))
- Files-only external workspaces can now enable control-plane extension package management without configuring a Worker; managed extensions still require full Worker setup. ([#18815](https://github.com/QwenLM/qwen-code/pull/18815))
- managed-agent: Resume original external Workspace provision during drain ([#18728](https://github.com/QwenLM/qwen-code/pull/18728))
- Broker replicas with an empty local session cache now resolve external Workspace file sessions via the shared store, keeping history, tool reservations, and cancellations working. ([#18751](https://github.com/QwenLM/qwen-code/pull/18751))
- Over-budget text attachments are now sent as short file references so the agent can read the original, while fitting attachments stay inline and remain readable after restart. ([#18848](https://github.com/QwenLM/qwen-code/pull/18848))
- Fixes Runtime Broker shutdown so a recycled servlet response no longer interrupts cleanup, letting pending requests finish and HTTP workers stop. ([#18860](https://github.com/QwenLM/qwen-code/pull/18860))
- Managed package preparations are now released when their consumer closes or fails to open the archive, freeing disk space while preserving archives still in use. ([#18129](https://github.com/QwenLM/qwen-code/pull/18129))
- User-message queue transactions now run at READ COMMITTED instead of REPEATABLE READ, avoiding gap locks between neighboring Sessions of the same tenant. ([#18803](https://github.com/QwenLM/qwen-code/pull/18803))

### Other Changes

- Trusted PR visual captures now run on the persistent runner fleet instead of a pool with no registered runners, restoring web-shell visual previews. ([#18673](https://github.com/QwenLM/qwen-code/pull/18673))
- test(managed-agent): read the client turn, not the injected permission snapshot ([#18670](https://github.com/QwenLM/qwen-code/pull/18670))
- Brackets each triage agent transcript with stop-commands so workflow commands quoted in agent output stay inert instead of being executed. ([#18700](https://github.com/QwenLM/qwen-code/pull/18700))
- publish-verify now checks the actual artifact to decide whether a report exists, embedding it and marking the comment substantive to prevent overwrites. ([#18699](https://github.com/QwenLM/qwen-code/pull/18699))
- Contributor guide now explains the merge gate bar and how fork contributors can clear it locally before requesting review. ([#18653](https://github.com/QwenLM/qwen-code/pull/18653))
- Test boots for the surface registry gate and admission matrix now enable the Harness pool so the work poll and reply routes mount correctly. ([#18725](https://github.com/QwenLM/qwen-code/pull/18725))
- Adds English and Chinese design docs for Harness pull phase P3, covering claim-based Session placement, virtual-thread callers, and scheduled sweeps. ([#18722](https://github.com/QwenLM/qwen-code/pull/18722))
- verify-pr: mark merge-ready verdicts with ✅ in the published comment ([#18712](https://github.com/QwenLM/qwen-code/pull/18712))
- Web Shell transcripts now start syntax highlighting only when code nears the viewport, avoiding upfront tokenization of every code block. ([#18483](https://github.com/QwenLM/qwen-code/pull/18483))
- Independent tool calls now run PreToolUse hooks concurrently; the six-read fixture's paired median dropped from 1,897.54 ms to 385.31 ms (79.7% reduction). ([#18727](https://github.com/QwenLM/qwen-code/pull/18727))
- Worktree-isolated sessions no longer show a fork icon in session lists; worktree identity remains in session details, the Managed status panel, and the git chip. ([#18718](https://github.com/QwenLM/qwen-code/pull/18718))
- cli: fail daemon start when the daemon dies during runtime startup ([#18749](https://github.com/QwenLM/qwen-code/pull/18749))
- Adds an opt-in latency baseline test that measures push and pull modes on identical load across two Java replicas, two Harness processes, and MySQL 8.4. ([#18797](https://github.com/QwenLM/qwen-code/pull/18797))
- Registers the verify-pr-assets publish call in the skill auditor's vocabulary, fixing the Linux unit test and Test aggregate failures that had turned main red. ([#18792](https://github.com/QwenLM/qwen-code/pull/18792))
- ci: apply the review fixes #18766 dropped at merge ([#18780](https://github.com/QwenLM/qwen-code/pull/18780))
- Adds English and Chinese design docs for a zero-Push Harness pull launch with pull-only pools; nothing is implemented yet. ([#18819](https://github.com/QwenLM/qwen-code/pull/18819))
- Moves the zombie-aware process reap probe into a shared helper and applies it to the timeout-escalation harness to avoid false alive results. ([#18785](https://github.com/QwenLM/qwen-code/pull/18785))
- Adds an opt-in real-process experiment recording where recovery stops after a Session's pull holder stalls or drains. ([#18822](https://github.com/QwenLM/qwen-code/pull/18822))
- Hosted Harness status reads can now wait up to 2 seconds for a finished Turn's cleanup, reporting idle as soon as the session can accept the next prompt. ([#18816](https://github.com/QwenLM/qwen-code/pull/18816))
- The opt-in P5.0 pull-holder recovery experiment now runs on durable local Runtimes so reconciliation timeouts no longer mask the recovery behavior under test. ([#18828](https://github.com/QwenLM/qwen-code/pull/18828))
- Extensions now load once during configuration startup, shared by hooks, skills, subagents, and tool discovery, removing a duplicate scan and startup delay. ([#18806](https://github.com/QwenLM/qwen-code/pull/18806))
- Updates the generated-UI acceptance harness so a save triggered by committing the draft field counts as the first Add acknowledgement. ([#18814](https://github.com/QwenLM/qwen-code/pull/18814))
- The session menu's autofix now runs in place in that session as a watch that asks before editing, and the item is relabelled in all four languages. ([#18711](https://github.com/QwenLM/qwen-code/pull/18711))
- Fixes five macOS Apple Silicon vfkit microVM issues, including Homebrew binary discovery and non-root guest fallback, and updates the runbook and design docs. ([#18697](https://github.com/QwenLM/qwen-code/pull/18697))
- Dependency gateway now keeps all verified IPs from one DNS lookup and falls back from IPv6 to IPv4 on dual-stack mirrors; shallow repos and guest /dev/fd are also handled. ([#18824](https://github.com/QwenLM/qwen-code/pull/18824))
- Tests now cover content-only mode rejection, and docs clarify that unknown execution modes are rejected only for external Workspaces with managed extensions enabled. ([#18843](https://github.com/QwenLM/qwen-code/pull/18843))
- Runtime Broker unit tests now run once in the Linux Java 21 SDK job instead of being duplicated in the MySQL job, cutting redundant test time. ([#18861](https://github.com/QwenLM/qwen-code/pull/18861))

### 中文摘要

#### 亮点

- 新增只读 API GET /v1/agents/sessions/{sessionId}/skills，返回用户可调用 Session Skills 的有序名称和描述。 ([#18674](https://github.com/QwenLM/qwen-code/pull/18674))
- Web Shell 设置 → 模型现支持按模型设置思考、effort 和上下文窗口默认值，可显示来源并重置为继承。 ([#18529](https://github.com/QwenLM/qwen-code/pull/18529))
- 独立工具调用现在并发执行 PreToolUse 钩子，六次读取测试中位耗时从 1,897.54 ms 降至 385.31 ms（减少 79.7%）。 ([#18727](https://github.com/QwenLM/qwen-code/pull/18727))
- 为 CLI 和 Web Shell 增加完整阿拉伯语支持，包括 Web Shell 及导出的 HTML 记录中的从右到左布局。 ([#17437](https://github.com/QwenLM/qwen-code/pull/17437))
- Web Shell 会话菜单新增 Move to workspace…，可从受信任的本地工作区中选择，错误内联显示，并在目标工作区自动重新打开会话。 ([#18835](https://github.com/QwenLM/qwen-code/pull/18835))
- Web Shell 的 Token Usage 面板更名为 Usage & Time，顶部展示 token、缓存命中率、耗时、速度和首 token 时间，下方为五个可折叠面板。 ([#18757](https://github.com/QwenLM/qwen-code/pull/18757))

#### 会话技能与托管代理 API

新增只读与认证端点，向嵌入式调用方暴露 Session Skills、ACP JSON-RPC 会话和 placement binding。

- 新增只读公共 API 端点 GET /v1/agents/sessions/{sessionId}/skills，返回用户可调用 Session Skills 的有序名称和描述。 ([#18674](https://github.com/QwenLM/qwen-code/pull/18674))
- 新增经认证的 Managed Agent 端点，通过 HTTP 和 SSE 支持 ACP v1 JSON-RPC 的会话、提示、流式更新和工具权限。 ([#18849](https://github.com/QwenLM/qwen-code/pull/18849))
- 允许嵌入式调用方解析 Harness Session 的 placement 并读取最新持久化 binding（含已释放代次），且不创建 worker。 ([#18813](https://github.com/QwenLM/qwen-code/pull/18813))
- 新增可选的会话级 Skills 菜单支持：打开斜杠 Skills 菜单时准备会话，保持菜单和草稿，首个提示复用该会话。 ([#18116](https://github.com/QwenLM/qwen-code/pull/18116))

#### Harness 拉取与 Holder 通道

pull-held Session 获得持久化 holder 通道请求、端到端投递、仅拉取池和基于 claim 的放置。

- 为 pull-held Session 的 holder 通道请求新增持久化存储，按 placement 加锁，防止请求落到接管之后。 ([#18684](https://github.com/QwenLM/qwen-code/pull/18684))
- 端到端接通 holder channel，使 pull-held Session 的调用通过持有者的 work poll 传递；在 claim 标记 pull-held 前行为不变。 ([#18690](https://github.com/QwenLM/qwen-code/pull/18690))
- 使 pull-held Session 的 Turn 无需 Harness 事件流即可运行，并通过 holder channel 传递取消；目前行为不变。 ([#18705](https://github.com/QwenLM/qwen-code/pull/18705))
- 启用 holder channel，使不在 Java 池配置中的 poller 可认领已释放的 Session，并通过其 work poll 接收后续所有调用。 ([#18708](https://github.com/QwenLM/qwen-code/pull/18708))
- 新增可选的 harness-pull 首次放置设置，使新 Session 由轮询的 Harness 领取，而非按轮询分配。 ([#18737](https://github.com/QwenLM/qwen-code/pull/18737))
- 修复 holder 通道协商死锁，并将创建请求排队到对应 Session，使池外拉取在真实进程中正常工作。 ([#18783](https://github.com/QwenLM/qwen-code/pull/18783))
- Java 现在可以仅拉取模式运行无成员的 Hosted Harness 池，每个实例从首个轮询方协商功能契约。 ([#18825](https://github.com/QwenLM/qwen-code/pull/18825))
- 在 Java 实例上用共享的 50 毫秒 tick 唤醒 pull holder 的工作轮询和调用方，替代各自重复查询 SQL。 ([#18808](https://github.com/QwenLM/qwen-code/pull/18808))
- managed-agent: Claim Sessions for lifecycle operations in pull-only mode (P5.2) ([#18845](https://github.com/QwenLM/qwen-code/pull/18845))
- managed-agent: Report Harness claim demand as gauges (P5.5a) ([#18837](https://github.com/QwenLM/qwen-code/pull/18837))
- cli: Cap the Sessions a Hosted Harness claims (P3.1) ([#18736](https://github.com/QwenLM/qwen-code/pull/18736))
- 释放 placement 时会在同一事务中使待处理和已投递的 holder 请求过期，同时保留投递历史，让调用方区分请求是否可能已执行。 ([#18720](https://github.com/QwenLM/qwen-code/pull/18720))
- 将历史外部 binding 结算与执行准入分离，使已终止或从未分配的 binding 可释放，不再阻塞后续 placement。 ([#18777](https://github.com/QwenLM/qwen-code/pull/18777))
- 当自动化模型轮次仍在进行时，现在会拒绝关闭或删除 Session，避免在轮次中途创建关闭操作。 ([#18834](https://github.com/QwenLM/qwen-code/pull/18834))

#### Web Shell 界面与设置

侧边栏可见性设置、按模型默认值、移动端输入框、用量面板和增强表格改善 Web Shell 体验。

- 新增设置 ui.sidebar.showPrWatches、ui.sidebar.showGoals 和 ui.sidebar.showArtifacts，可隐藏 Web Shell 侧边栏对应入口，默认均开启。 ([#18707](https://github.com/QwenLM/qwen-code/pull/18707))
- Web Shell 设置 → 模型现支持按模型设置思考、effort 和上下文窗口默认值，可显示来源并重置为继承。 ([#18529](https://github.com/QwenLM/qwen-code/pull/18529))
- Web Shell 在 iOS 和 Android 上的对话框现在能完整显示在软键盘上方，同时改进了 iOS 添加到主屏幕的元数据。 ([#18706](https://github.com/QwenLM/qwen-code/pull/18706))
- 移动端 Web Shell 用户可将输入框折叠为浮动按钮，释放记录空间，同时保留未发送内容和回合控制。 ([#18767](https://github.com/QwenLM/qwen-code/pull/18767))
- Web Shell 的 Token Usage 面板更名为 Usage & Time，顶部展示 token、缓存命中率、耗时、速度和首 token 时间，下方为五个可折叠面板。 ([#18757](https://github.com/QwenLM/qwen-code/pull/18757))
- 增强 Markdown 表格的截断表头、单元格和行详情改用共享的可悬停提示框，用户可滚动查看并复制长内容。 ([#18729](https://github.com/QwenLM/qwen-code/pull/18729))
- Web Shell 将连续三轮及以上的常规后台唤醒轮次折叠为可切换的摘要行，并恢复后台 shell 任务的可读标识。 ([#18664](https://github.com/QwenLM/qwen-code/pull/18664))
- Web Shell 宿主现在可自定义回合产物卡片操作，可保留内置操作、组合下载与预览控件，或完全替换按钮。 ([#18756](https://github.com/QwenLM/qwen-code/pull/18756))
- Web Shell 会话菜单新增 Move to workspace…，可从受信任的本地工作区中选择，错误内联显示，并在目标工作区自动重新打开会话。 ([#18835](https://github.com/QwenLM/qwen-code/pull/18835))
- 新增守护进程操作，可将空闲会话移动到另一个已注册工作区，拒绝有进行中工作的会话，并迁移对话记录和工具。 ([#18760](https://github.com/QwenLM/qwen-code/pull/18760))
- 修复 Web Shell 思考级别选择器，使其与 /effort 一致，显示已确认级别并保留工作区默认值。 ([#18715](https://github.com/QwenLM/qwen-code/pull/18715))
- 会话悬停弹窗现在复用侧边栏的绿色和琥珀色脉冲状态圆点表示运行中和仅后台状态，与列表行视觉一致。 ([#18745](https://github.com/QwenLM/qwen-code/pull/18745))
- Shell 模式现在在回溯历史时保留草稿的 composer 标签，并在返回草稿时恢复它们，桌面和触屏编辑器行为与 prompt 模式一致。 ([#18672](https://github.com/QwenLM/qwen-code/pull/18672))
- Web Shell 现在在活动回合中立即执行内置 /pr 命令，并通过新的工作区级守护进程路由解析纯 PR 编号。 ([#18702](https://github.com/QwenLM/qwen-code/pull/18702))
- generated-ui: let a follow-up card revise an earlier one ([#18669](https://github.com/QwenLM/qwen-code/pull/18669))

#### 钩子与代理行为

PreCompact 与 Stop 钩子获得新控制路径，新增 exec 形式命令钩子，子代理迁移到 event-bus 内核。

- PreCompact 钩子现可通过 decision block/deny 或退出码 2 阻止压缩，命令钩子的输出可用于引导摘要内容。 ([#18656](https://github.com/QwenLM/qwen-code/pull/18656))
- Stop 和 SubagentStop 钩子返回 additionalContext 时，现会以该文本继续本轮，并受与 block 相同的循环保护。 ([#18657](https://github.com/QwenLM/qwen-code/pull/18657))
- 命令钩子可设置 args 以 exec 形式无 shell 运行，每个元素作为单个参数传递，项目目录变量按纯文本展开。 ([#18818](https://github.com/QwenLM/qwen-code/pull/18818))
- 子代理和工作流代理现在默认在 event-bus 内核上运行，可通过 eventBusAgentLoop 设置或环境变量关闭。 ([#18730](https://github.com/QwenLM/qwen-code/pull/18730))
- Auto Mode 权限分类器在判断项目内常规操作意图时，现在会明确考虑 AGENTS.md 中的指令。 ([#18704](https://github.com/QwenLM/qwen-code/pull/18704))
- 原生扩展现在默认加载 AGENTS.md 作为上下文文件，与 QWEN.md 并列，仅使用 AGENTS.md 的扩展无需在 manifest 中声明。 ([#18530](https://github.com/QwenLM/qwen-code/pull/18530))

#### 模型与多模态支持

Gemini、Vertex 和 OpenAI Responses 获得原生多模态处理、方言支持和正确的上下文窗口。

- Gemini 和 Vertex 请求现在使用内置 undici 且不设 header 和 body 超时，避免长推理和多模态轮次被提前中断，并支持原生多模态工具输出。 ([#18522](https://github.com/QwenLM/qwen-code/pull/18522))
- OpenAI Responses 现支持原生多模态输入和工具结果，并处理方言与推理回放；Chat Completions 音频输入会自动选择 DashScope Data URI 或原始 base64 编码。 ([#18523](https://github.com/QwenLM/qwen-code/pull/18523))
- 同提供商模型覆盖现在按目标模型声明或目录限制解析上下文窗口，未知窗口保持未设置，不再误用源窗口。 ([#18304](https://github.com/QwenLM/qwen-code/pull/18304))

#### SDK、CLI 与 Mods

Java SDK HttpClient 注入、Mods 宿主 API、CLI 参数转换、设置迁移和阿拉伯语本地化扩展开发者能力。

- Java SDK 的 Hosted Harness 客户端现在支持使用调用方提供的 HttpClient，包括能力协商在内的所有交互都经由它。 ([#18688](https://github.com/QwenLM/qwen-code/pull/18688))
- Mods 现可在所有宿主中调用 $.env.get、$.settings.read、$.telemetry.log 和 $.telemetry.mark，presentation 新增 isColorless。 ([#18654](https://github.com/QwenLM/qwen-code/pull/18654))
- Qwen CLI 现在会转换 -y 和 --approval-mode 等 0.28 根参数，不支持的用法会在启动时向 stderr 输出信息并以退出码 1 失败。 ([#18811](https://github.com/QwenLM/qwen-code/pull/18811))
- QwenSettingsService 现在会自动且幂等地将 0.28 设置迁移到 Harness 格式，包括项目设置，且不修改受跟踪文件。 ([#18762](https://github.com/QwenLM/qwen-code/pull/18762))
- 为 CLI 和 Web Shell 增加完整阿拉伯语支持，包括 Web Shell 及导出的 HTML 记录中的从右到左布局。 ([#17437](https://github.com/QwenLM/qwen-code/pull/17437))
- 为新的 Qwen Code CLI 无头模式新增端到端兼容性测试，覆盖提示输入、输出格式和沙箱执行。 ([#18746](https://github.com/QwenLM/qwen-code/pull/18746))

#### PR 验证与 CI 可靠性

验证新增 microVM 配置、WebKit 覆盖、截图发布，以及更可靠的 runner 和缓存。

- PR 验证现覆盖 Web Shell 浏览器及 iOS Safari/WebKit，包含明确边界、本地验证流程和 CI 中按路径启用的 WebKit。 ([#18698](https://github.com/QwenLM/qwen-code/pull/18698))
- 为 PR 验证新增 java、browser 和 full 三种 microVM rootfs 配置，支持自动选择并配置客户机工具链。 ([#18685](https://github.com/QwenLM/qwen-code/pull/18685))
- 将验证截图发布到 GitHub 资源仓库并使用固定提交的 URL，上传失败时仍保留文本报告。 ([#18778](https://github.com/QwenLM/qwen-code/pull/18778))
- 新增工作流在 PR 合并或关闭时取消正在运行的自动 verify-pr，避免合并后验证任务长时间运行。 ([#18662](https://github.com/QwenLM/qwen-code/pull/18662))
- CI 中旧版 transcript renderer 下载现在走代理、npm 镜像和已验证缓存，消除了间歇性的 180 秒 E2E 超时。 ([#18678](https://github.com/QwenLM/qwen-code/pull/18678))
- 增量 CI 构建清理现在仅限变更的工作区，重建某个包不再删除同级包的缓存输出。 ([#18755](https://github.com/QwenLM/qwen-code/pull/18755))
- 将 Hosted Java、Spring、MySQL 故障门禁和 failover E2E 任务迁移到持久化 ECS runner 池，并复用共享的 checkout 清理流程。 ([#18726](https://github.com/QwenLM/qwen-code/pull/18726))
- 将写权限 fork PR 门禁和受信任任务路由到自托管 ECS runner，同时保持不可信 fork 执行隔离和禁用开关有效。 ([#18750](https://github.com/QwenLM/qwen-code/pull/18750))
- PR 安全检查改用 cone 模式稀疏检出，使受信任脚本目录在配置绝对 Git 目录的运行器上正确生成。 ([#18810](https://github.com/QwenLM/qwen-code/pull/18810))
- 在自托管 runner 上通过 bwrap 将 /tmp 隔离到每个审查任务的 NVMe 临时目录内，并加强临时目录清理。 ([#18686](https://github.com/QwenLM/qwen-code/pull/18686))
- 自动 PR 审查现在始终使用分层 fail-closed 沙箱隔离，容器或固定沙箱镜像不可用时强制硬件隔离。 ([#18355](https://github.com/QwenLM/qwen-code/pull/18355))

#### 工作区与会话生命周期

外部 Workspace 配置、私有未绑定会话以及更安全的关闭与清理行为改善会话管理。

- 通过 Public 或 WebShell 新建的未绑定会话现在仅创建者可见，现有共享会话和 Workspace 会话的访问权限保持不变。 ([#17471](https://github.com/QwenLM/qwen-code/pull/17471))
- 将外部前台 Shell 配置接入 Control Plane、External Workspace Provisioner 和 Runtime Broker，并加入调度、取消与协调保护。 ([#17474](https://github.com/QwenLM/qwen-code/pull/17474))
- 允许显式配置的外部 Workspace Worker 执行扩展 Skill、脚本、MCP 工具和 hook，公共子 Agent 则标记为降级并延后处理。 ([#18114](https://github.com/QwenLM/qwen-code/pull/18114))
- 仅文件的 external Workspace 现在无需配置 Worker 即可启用控制面扩展包管理；托管扩展仍需完整 Worker 配置。 ([#18815](https://github.com/QwenLM/qwen-code/pull/18815))
- Session DELETE 和 fenced storage retirement 现在可在现有绑定声明下恢复未完成的外部 Workspace 配置，失败时保留绑定以便重试。 ([#18728](https://github.com/QwenLM/qwen-code/pull/18728))
- 本地会话缓存为空的 Broker 副本现在通过共享存储解析外部 Workspace 文件会话，历史、工具预留和取消操作均可正常工作。 ([#18751](https://github.com/QwenLM/qwen-code/pull/18751))
- 超出预算的文本附件现在以简短文件引用发送，让 agent 读取原始内容；未超预算的附件保持内联，重启后仍可读取。 ([#18848](https://github.com/QwenLM/qwen-code/pull/18848))
- 修复 Runtime Broker 关闭流程，回收的 servlet 响应不再中断清理，使待处理请求完成并停止 HTTP 工作线程。 ([#18860](https://github.com/QwenLM/qwen-code/pull/18860))
- 托管包准备在消费者关闭或无法打开归档时释放，及时释放磁盘空间，同时保留仍被读取的归档。 ([#18129](https://github.com/QwenLM/qwen-code/pull/18129))
- 用户消息队列事务改为在 READ COMMITTED 隔离级别运行，避免同一租户相邻 Session 之间产生间隙锁。 ([#18803](https://github.com/QwenLM/qwen-code/pull/18803))

#### 其他变更

- 受信任 PR 的视觉截图改为在常驻 runner 集群上运行，不再使用无可用 runner 的池，恢复 web-shell 视觉预览。 ([#18673](https://github.com/QwenLM/qwen-code/pull/18673))
- test(managed-agent): read the client turn, not the injected permission snapshot ([#18670](https://github.com/QwenLM/qwen-code/pull/18670))
- 用 stop-commands 包裹每个 triage agent 的输出，使 agent 输出中引用的 workflow 命令保持惰性而不被执行。 ([#18700](https://github.com/QwenLM/qwen-code/pull/18700))
- publish-verify 现在通过检查实际产物判断报告是否存在，并嵌入报告、标记评论为实质性内容以防被覆盖。 ([#18699](https://github.com/QwenLM/qwen-code/pull/18699))
- 贡献者指南新增合并门槛说明，并介绍 fork 贡献者如何在请求评审前本地通过该门槛。 ([#18653](https://github.com/QwenLM/qwen-code/pull/18653))
- surface registry gate 和 admission matrix 的测试启动现在启用 Harness pool，使 work poll 及其回复路由正确挂载。 ([#18725](https://github.com/QwenLM/qwen-code/pull/18725))
- 新增 Harness pull 阶段 P3 的中英文设计文档，涵盖基于 claim 的 Session 放置、虚拟线程调用方和定时扫描。 ([#18722](https://github.com/QwenLM/qwen-code/pull/18722))
- verify-pr: mark merge-ready verdicts with ✅ in the published comment ([#18712](https://github.com/QwenLM/qwen-code/pull/18712))
- Web Shell 转录现在仅在代码接近视口时开始语法高亮，避免提前对所有代码块进行分词。 ([#18483](https://github.com/QwenLM/qwen-code/pull/18483))
- 独立工具调用现在并发执行 PreToolUse 钩子；六次读取测试的中位耗时从 1,897.54 ms 降至 385.31 ms（减少 79.7%）。 ([#18727](https://github.com/QwenLM/qwen-code/pull/18727))
- worktree 隔离会话不再在会话列表中显示 fork 图标；worktree 标识仍可在会话详情、Managed 状态面板和 git chip 中查看。 ([#18718](https://github.com/QwenLM/qwen-code/pull/18718))
- cli: fail daemon start when the daemon dies during runtime startup ([#18749](https://github.com/QwenLM/qwen-code/pull/18749))
- 新增可选的延迟基线测试，在相同负载下测量 push 和 pull 模式，覆盖两个 Java 副本、两个 Harness 进程和 MySQL 8.4。 ([#18797](https://github.com/QwenLM/qwen-code/pull/18797))
- 将 verify-pr-assets 发布调用注册到技能审计器中，修复导致 main 变红的 Linux 单元测试和 Test 聚合失败。 ([#18792](https://github.com/QwenLM/qwen-code/pull/18792))
- ci: apply the review fixes #18766 dropped at merge ([#18780](https://github.com/QwenLM/qwen-code/pull/18780))
- 新增中英文设计文档，规划零 Push 的 Harness pull 启动与仅 pull 模式；尚未实现。 ([#18819](https://github.com/QwenLM/qwen-code/pull/18819))
- 将僵尸进程感知的回收探测提取为共享实现，并用于超时升级测试框架，避免误判进程存活。 ([#18785](https://github.com/QwenLM/qwen-code/pull/18785))
- 新增可选的真实进程实验，记录 Session 的 pull holder 停滞或排空后恢复停止的位置。 ([#18822](https://github.com/QwenLM/qwen-code/pull/18822))
- Hosted Harness 状态读取现在最多等待 2 秒以完成已结束回合的清理，会话可接受下一条提示时即报告空闲。 ([#18816](https://github.com/QwenLM/qwen-code/pull/18816))
- 可选的 P5.0 拉取持有者恢复实验现在运行于持久化本地 Runtime，避免协调超时掩盖被测的恢复行为。 ([#18828](https://github.com/QwenLM/qwen-code/pull/18828))
- 扩展现在在配置启动时仅加载一次，供 hooks、skills、子代理和工具发现共用，消除了重复扫描和启动延迟。 ([#18806](https://github.com/QwenLM/qwen-code/pull/18806))
- 更新生成式 UI 验收测试框架，使提交草稿字段触发的保存被计为首次 Add 的确认。 ([#18814](https://github.com/QwenLM/qwen-code/pull/18814))
- 会话菜单中的 autofix 现在在该会话中就地运行，作为编辑前询问的监视任务，并在四种语言中更新了标签。 ([#18711](https://github.com/QwenLM/qwen-code/pull/18711))
- 修复五个 macOS Apple Silicon vfkit 微虚拟机问题，包括 Homebrew 二进制发现和非 root 客户机回退，并更新运行手册和设计文档。 ([#18697](https://github.com/QwenLM/qwen-code/pull/18697))
- 依赖网关现在保留单次 DNS 查询返回的全部已验证 IP，双栈镜像在 IPv6 不可达时自动回退到 IPv4；同时支持浅克隆仓库和 guest /dev/fd。 ([#18824](https://github.com/QwenLM/qwen-code/pull/18824))
- 测试现已覆盖 content-only 模式的拒绝场景，文档明确未知执行模式仅在启用托管扩展的外部 Workspace 中被拒绝。 ([#18843](https://github.com/QwenLM/qwen-code/pull/18843))
- Runtime Broker 单元测试改为仅在 Linux Java 21 SDK 任务中运行，不再在 MySQL 任务中重复执行，减少冗余测试时间。 ([#18861](https://github.com/QwenLM/qwen-code/pull/18861))

### Complete Change List (96 pull requests)

#### Features

- managed-agent: Expose Session Skills in the public API ([#18674](https://github.com/QwenLM/qwen-code/pull/18674)) by @doudouOUC
- managed-agent: Store holder requests for pull-held Sessions (P1.2) ([#18684](https://github.com/QwenLM/qwen-code/pull/18684)) by @doudouOUC
- sdk-java: Let the Hosted Harness client use a supplied HttpClient ([#18688](https://github.com/QwenLM/qwen-code/pull/18688)) by @doudouOUC
- extensions: load AGENTS.md as default extension context ([#18530](https://github.com/QwenLM/qwen-code/pull/18530)) by @callmeYe
- managed-agent: Connect the P1.2 holder channel end to end ([#18690](https://github.com/QwenLM/qwen-code/pull/18690)) by @doudouOUC
- managed-agent: Make pull-held Turns stream-free (P1.2 step 3a) ([#18705](https://github.com/QwenLM/qwen-code/pull/18705)) by @doudouOUC
- managed-agent: Let pollers outside the pool claim pull-held Sessions (P1.2 step 3b) ([#18708](https://github.com/QwenLM/qwen-code/pull/18708)) by @doudouOUC
- web-shell: let settings hide the PR watches, Goals and Artifacts sidebar entries ([#18707](https://github.com/QwenLM/qwen-code/pull/18707)) by @wenshao
- mods: let Mods read the environment and settings, and log telemetry ([#18654](https://github.com/QwenLM/qwen-code/pull/18654)) by @qqqys
- verify-pr: add Web Shell iOS browser boundaries, local recipe, and path-gated WebKit ([#18698](https://github.com/QwenLM/qwen-code/pull/18698)) by @wenshao
- web-shell: add model defaults to settings ([#18529](https://github.com/QwenLM/qwen-code/pull/18529)) by @callmeYe
- generated-ui: let a follow-up card revise an earlier one ([#18669](https://github.com/QwenLM/qwen-code/pull/18669)) by @qqqys
- core: fix Gemini/Vertex long-stream transport and support native multimodal tool outputs ([#18522](https://github.com/QwenLM/qwen-code/pull/18522)) by @HaveAnApplePie
- core,cli: support OpenAI Responses multimodal/dialects and auto-select Chat Completions audio encoding ([#18523](https://github.com/QwenLM/qwen-code/pull/18523)) by @HaveAnApplePie
- verify-pr: mark merge-ready verdicts with ✅ in the published comment ([#18712](https://github.com/QwenLM/qwen-code/pull/18712)) by @wenshao
- managed-agent: make new unbound Sessions owner-only 16023 A/2 ([#17471](https://github.com/QwenLM/qwen-code/pull/17471)) by @yiliang114
- cli: Cap the Sessions a Hosted Harness claims (P3.1) ([#18736](https://github.com/QwenLM/qwen-code/pull/18736)) by @doudouOUC
- managed-agent: wire external foreground Shell into Broker and Control Plane 17357 B/2 ([#17474](https://github.com/QwenLM/qwen-code/pull/17474)) by @yiliang114
- test(qwen): add headless compatibility e2e tests ([#18746](https://github.com/QwenLM/qwen-code/pull/18746)) by @sorrycc
- managed-agent: Place new Sessions by Harness claim (P3.2) ([#18737](https://github.com/QwenLM/qwen-code/pull/18737)) by @doudouOUC
- managed-agent: execute extensions on external Workspace workers ([#18114](https://github.com/QwenLM/qwen-code/pull/18114)) by @yiliang114
- serve: move an idle session to another workspace ([#18760](https://github.com/QwenLM/qwen-code/pull/18760)) by @qqqys
- verify-pr: add java, browser, and full microVM rootfs profiles with auto-selection ([#18685](https://github.com/QwenLM/qwen-code/pull/18685)) by @wenshao
- managed-agent: read the latest binding for a resolved placement ([#18813](https://github.com/QwenLM/qwen-code/pull/18813)) by @yiliang114
- managed-agent: Wake pull-holder waits from a 50 ms tick (P3.3) ([#18808](https://github.com/QwenLM/qwen-code/pull/18808)) by @doudouOUC
- web-shell: allow customizing turn artifact card actions ([#18756](https://github.com/QwenLM/qwen-code/pull/18756)) by @callmeYe
- managed-agent: Serve a Harness pool without members through polls (P5.1) ([#18825](https://github.com/QwenLM/qwen-code/pull/18825)) by @doudouOUC
- i18n: add Arabic support for CLI and Web Shell with RTL layout ([#17437](https://github.com/QwenLM/qwen-code/pull/17437)) by @callmeYe
- qwen: migrate 0.28 settings to Harness format in QwenSettingsService ([#18762](https://github.com/QwenLM/qwen-code/pull/18762)) by @luoxuanzao
- core: run subagents on the event-bus kernel by default ([#18730](https://github.com/QwenLM/qwen-code/pull/18730)) by @qqqys
- web-shell: execute /pr directly without queueing during active turns ([#18702](https://github.com/QwenLM/qwen-code/pull/18702)) by @wenshao
- web-shell: allow collapsing the mobile composer into a floating trigger ([#18767](https://github.com/QwenLM/qwen-code/pull/18767)) by @wenshao
- web-shell: replace native table title attributes with shared hoverable overflow tooltips ([#18729](https://github.com/QwenLM/qwen-code/pull/18729)) by @callmeYe
- web-shell: fold consecutive background rounds and improve shell task identity ([#18664](https://github.com/QwenLM/qwen-code/pull/18664)) by @wenshao
- managed-agent: Claim Sessions for lifecycle operations in pull-only mode (P5.2) ([#18845](https://github.com/QwenLM/qwen-code/pull/18845)) by @doudouOUC
- qwen: Translate 0.28 root flags and reject 0.28 tool names ([#18811](https://github.com/QwenLM/qwen-code/pull/18811)) by @sorrycc
- managed-agent: Report Harness claim demand as gauges (P5.5a) ([#18837](https://github.com/QwenLM/qwen-code/pull/18837)) by @doudouOUC
- managed-agent: Add an ACP v1 conversation pilot ([#18849](https://github.com/QwenLM/qwen-code/pull/18849)) by @doudouOUC
- web-shell: show usage figures above collapsible boards ([#18757](https://github.com/QwenLM/qwen-code/pull/18757)) by @qqqys
- web-shell: support session-required Skills menus ([#18116](https://github.com/QwenLM/qwen-code/pull/18116)) by @yiliang114
- web-shell: move a session to another workspace from the session menu ([#18835](https://github.com/QwenLM/qwen-code/pull/18835)) by @qqqys
- hooks: run command hooks with args in exec form ([#18818](https://github.com/QwenLM/qwen-code/pull/18818)) by @qqqys

#### Bug Fixes

- ci: route legacy transcript renderer fetches through proxy, npm registry mirror, and verified cache ([#18678](https://github.com/QwenLM/qwen-code/pull/18678)) by @wenshao
- ci(verify): cancel active automatic verify-pr runs when a PR closes ([#18662](https://github.com/QwenLM/qwen-code/pull/18662)) by @wenshao
- permissions: include AGENTS.md in Auto Mode project intent ([#18704](https://github.com/QwenLM/qwen-code/pull/18704)) by @callmeYe
- ci: isolate /tmp inside review scratch via bwrap on self-hosted runners ([#18686](https://github.com/QwenLM/qwen-code/pull/18686)) by @wenshao
- hooks: let PreCompact hooks block compaction and steer the summary ([#18656](https://github.com/QwenLM/qwen-code/pull/18656)) by @qqqys
- hooks: continue the turn when a Stop hook returns additionalContext ([#18657](https://github.com/QwenLM/qwen-code/pull/18657)) by @qqqys
- web-shell: keep draft tags across a shell-mode history round trip ([#18672](https://github.com/QwenLM/qwen-code/pull/18672)) by @yiliang114
- managed-agent: Fence holder requests on release ([#18720](https://github.com/QwenLM/qwen-code/pull/18720)) by @doudouOUC
- web-shell: keyboard-aware mobile dialogs and iOS Add-to-Home-Screen metadata ([#18706](https://github.com/QwenLM/qwen-code/pull/18706)) by @wenshao
- managed-agent: Resume original external Workspace provision during drain ([#18728](https://github.com/QwenLM/qwen-code/pull/18728)) by @doudouOUC
- ci: limit incremental cleanup to the changed workspace directory ([#18755](https://github.com/QwenLM/qwen-code/pull/18755)) by @yiliang114
- managed-agent: Resolve external file sessions across Broker replicas ([#18751](https://github.com/QwenLM/qwen-code/pull/18751)) by @doudouOUC
- cli: fail daemon start when the daemon dies during runtime startup ([#18749](https://github.com/QwenLM/qwen-code/pull/18749)) by @yiliang114
- ci: run Hosted Java E2E lanes on ECS ([#18726](https://github.com/QwenLM/qwen-code/pull/18726)) by @yiliang114
- ci: publish verify screenshots to the bot assets repository ([#18778](https://github.com/QwenLM/qwen-code/pull/18778)) by @yiliang114
- managed-agent: Unblock holder-channel negotiation and queue creates on their Session ([#18783](https://github.com/QwenLM/qwen-code/pull/18783)) by @doudouOUC
- managed-agent: Run user-message queue transactions at READ COMMITTED ([#18803](https://github.com/QwenLM/qwen-code/pull/18803)) by @doudouOUC
- managed-packages: release owned preparations after consumption ([#18129](https://github.com/QwenLM/qwen-code/pull/18129)) by @yiliang114
- ci: Use cone checkout for PR safety precheck ([#18810](https://github.com/QwenLM/qwen-code/pull/18810)) by @yiliang114
- web-shell: align the thinking picker with /effort ([#18715](https://github.com/QwenLM/qwen-code/pull/18715)) by @callmeYe
- managed-agent: settle historical external bindings ([#18777](https://github.com/QwenLM/qwen-code/pull/18777)) by @yiliang114
- managed-agent: allow package management on files-only external workspaces ([#18815](https://github.com/QwenLM/qwen-code/pull/18815)) by @yiliang114
- core: resolve context windows for same-provider model overrides ([#18304](https://github.com/QwenLM/qwen-code/pull/18304)) by @callmeYe
- serve: Let a Hosted status read wait out a finished Turn's cleanup ([#18816](https://github.com/QwenLM/qwen-code/pull/18816)) by @doudouOUC
- web-shell: match session hover popover status icons to the list row dots ([#18745](https://github.com/QwenLM/qwen-code/pull/18745)) by @wenshao
- web-shell: run the session menu's autofix in that session, in place ([#18711](https://github.com/QwenLM/qwen-code/pull/18711)) by @wenshao
- verify-pr: unblock macOS vfkit Phase 3 rounds and non-root guest fallback ([#18697](https://github.com/QwenLM/qwen-code/pull/18697)) by @wenshao
- verify-pr: fix dual-stack dep-gateway fallback, shallow bundles, and guest /dev/fd ([#18824](https://github.com/QwenLM/qwen-code/pull/18824)) by @wenshao
- managed-agent: refuse close during an active automation model turn ([#18834](https://github.com/QwenLM/qwen-code/pull/18834)) by @yiliang114
- web-shell: defer over-budget text attachments to file reads ([#18848](https://github.com/QwenLM/qwen-code/pull/18848)) by @callmeYe
- managed-agent: finish broker shutdown after a response is recycled ([#18860](https://github.com/QwenLM/qwen-code/pull/18860)) by @yiliang114

#### Performance

- web-shell: defer code highlighting until near the transcript viewport ([#18483](https://github.com/QwenLM/qwen-code/pull/18483)) by @callmeYe
- hooks: run PreToolUse concurrently for parallel tools ([#18727](https://github.com/QwenLM/qwen-code/pull/18727)) by @callmeYe
- core: load extensions once during configuration startup ([#18806](https://github.com/QwenLM/qwen-code/pull/18806)) by @callmeYe

#### Documentation

- review: tiered sandbox cutover, CLI capability gate, and external content-allowlist downgrade ([#18355](https://github.com/QwenLM/qwen-code/pull/18355)) by @wenshao
- tell fork contributors to clear the merge gate locally ([#18653](https://github.com/QwenLM/qwen-code/pull/18653)) by @wenshao
- managed-agent: Design Harness pull for Turn dispatch and live signals (P3) ([#18722](https://github.com/QwenLM/qwen-code/pull/18722)) by @doudouOUC
- managed-agent: Design the zero-Push launch for Harness pull (P5) ([#18819](https://github.com/QwenLM/qwen-code/pull/18819)) by @doudouOUC

#### Internal Changes

- ci(visuals): route trusted PR captures to the persistent fleet ([#18673](https://github.com/QwenLM/qwen-code/pull/18673)) by @wenshao
- test(managed-agent): read the client turn, not the injected permission snapshot ([#18670](https://github.com/QwenLM/qwen-code/pull/18670)) by @wenshao
- ci(triage): bracket the agent transcript so a quoted workflow command stays inert ([#18700](https://github.com/QwenLM/qwen-code/pull/18700)) by @wenshao
- ci(verify): stop declaring "no report" without checking the artifact ([#18699](https://github.com/QwenLM/qwen-code/pull/18699)) by @wenshao
- test(managed-agent): Mount the Harness work routes in the surface gates ([#18725](https://github.com/QwenLM/qwen-code/pull/18725)) by @doudouOUC
- refactor(web-shell): drop the redundant worktree marker from session rows ([#18718](https://github.com/QwenLM/qwen-code/pull/18718)) by @wenshao
- ci(runners): route write-permission fork PRs and trusted lanes to ECS ([#18750](https://github.com/QwenLM/qwen-code/pull/18750)) by @wenshao
- test(managed-agent): Measure push and pull latency on the same load (P3.0) ([#18797](https://github.com/QwenLM/qwen-code/pull/18797)) by @doudouOUC
- test(ci): pin the verify-pr-assets publish call that turned main red (#18778 regression) ([#18792](https://github.com/QwenLM/qwen-code/pull/18792)) by @yiliang114
- ci: apply the review fixes #18766 dropped at merge ([#18780](https://github.com/QwenLM/qwen-code/pull/18780)) by @yiliang114
- test(ci): share the zombie-aware reap probe and pin it (#18750 follow-up) ([#18785](https://github.com/QwenLM/qwen-code/pull/18785)) by @yiliang114
- test(managed-agent): Record where recovery stops after a pull holder stalls or drains (P5.0) ([#18822](https://github.com/QwenLM/qwen-code/pull/18822)) by @doudouOUC
- test(managed-agent): Run the P5.0 experiment on durable local Runtimes ([#18828](https://github.com/QwenLM/qwen-code/pull/18828)) by @doudouOUC
- test(generated-ui): credit the first Add saved when the draft commits ([#18814](https://github.com/QwenLM/qwen-code/pull/18814)) by @qqqys
- test(managed-agent): cover content-only rejection and clarify mode scope ([#18843](https://github.com/QwenLM/qwen-code/pull/18843)) by @yiliang114
- ci(managed-agent): Deduplicate Runtime Broker tests in the MySQL job ([#18861](https://github.com/QwenLM/qwen-code/pull/18861)) by @doudouOUC

### New Contributors

- @HaveAnApplePie made their first contribution in [#18522](https://github.com/QwenLM/qwen-code/pull/18522)
- @luoxuanzao made their first contribution in [#18762](https://github.com/QwenLM/qwen-code/pull/18762)

**Full Changelog**: https://github.com/QwenLM/qwen-code/compare/v0.29.1...v0.29.2

## [0.29.1](https://github.com/QwenLM/qwen-code/releases/tag/v0.29.1) - 2026-11-29

### Highlights

- Hosted Harness can now claim released Sessions over a work poll instead of round-robin placement, with hardened polling and an opt-in setting off by default. ([#18592](https://github.com/QwenLM/qwen-code/pull/18592), [#18624](https://github.com/QwenLM/qwen-code/pull/18624), [#18626](https://github.com/QwenLM/qwen-code/pull/18626))
- Sessions can reuse a shared resident external Workspace with read-only concurrent dispatch, reattach, recovery, and EPHEMERAL storage registration. ([#17472](https://github.com/QwenLM/qwen-code/pull/17472))
- /autofix-pr adds one-click controls and shared live watch state across Web Shell PR surfaces, plus multi-round audits, local verification, and a new --audit flag. ([#18607](https://github.com/QwenLM/qwen-code/pull/18607), [#18613](https://github.com/QwenLM/qwen-code/pull/18613))
- /verify-pr gains microVM golden rootfs, offline golden guest images, real Apple VZ/vfkit vsock transport, and automatic runs on pushes to write-permission PRs. ([#18581](https://github.com/QwenLM/qwen-code/pull/18581), [#18649](https://github.com/QwenLM/qwen-code/pull/18649), [#18633](https://github.com/QwenLM/qwen-code/pull/18633), [#18639](https://github.com/QwenLM/qwen-code/pull/18639))
- Web Shell mobile gets touch-friendly sidebar action sheets and long press, a working slash/Skill menu on touch devices, and Up/Down input history recall. ([#18617](https://github.com/QwenLM/qwen-code/pull/18617), [#18615](https://github.com/QwenLM/qwen-code/pull/18615), [#18643](https://github.com/QwenLM/qwen-code/pull/18643))
- A new worktree.root setting (default .qwen/worktrees) controls where CLI and Web Shell session worktrees are created, restored, and cleaned up. ([#18580](https://github.com/QwenLM/qwen-code/pull/18580))

### Breaking Changes

No known breaking changes.

### Hosted Harness and Session claims

Work-poll claiming, claim reservation, and hardened polling for Hosted Harness sessions.

- Adds Store-side claim reservation with a 30-second hold and demand tracking; no callers yet, so behavior is unchanged. ([#18589](https://github.com/QwenLM/qwen-code/pull/18589))
- Adds an opt-in setting letting a Hosted Harness claim released Sessions over a work poll instead of round-robin placement; off by default. ([#18592](https://github.com/QwenLM/qwen-code/pull/18592))
- managed-agent: Let a Hosted Harness claim released Sessions over the work poll ([#18626](https://github.com/QwenLM/qwen-code/pull/18626))
- Hardens Harness work polling: skips unloadable candidates, lets unrelated pollers proceed, and rejects work-pull configs lacking a Harness pool. ([#18624](https://github.com/QwenLM/qwen-code/pull/18624))

### Workspace and worktree handling

Shared external workspaces and configurable worktree locations for sessions.

- Lets Sessions reuse a shared resident external Workspace, with read-only concurrent dispatch, reattach, recovery, and EPHEMERAL storage registration. ([#17472](https://github.com/QwenLM/qwen-code/pull/17472))
- A new repository-relative worktree.root setting (default .qwen/worktrees) now controls where CLI and Web Shell session worktrees are created, restored, and cleaned up. ([#18580](https://github.com/QwenLM/qwen-code/pull/18580))

### Web Shell chat and mobile UX

Unified chat controls, session adapter, and touch-friendly composer and sidebar interactions.

- Routes the split chat pane's cancel and responding state through the shared chat controller and marks the unified chat surface design as implemented. ([#18596](https://github.com/QwenLM/qwen-code/pull/18596))
- Adds an optional session adapter for hosts embedding WebShell to supply the client and handle session creation, history restore, and prompt submission. ([#18365](https://github.com/QwenLM/qwen-code/pull/18365))
- Opens the slash command and Skill completion menu when typing / in the Web Shell composer on touch devices like iPhone and iPad. ([#18615](https://github.com/QwenLM/qwen-code/pull/18615))
- web-shell: touch-friendly sidebar action sheet, long press, and workspace/group controls ([#18617](https://github.com/QwenLM/qwen-code/pull/18617))
- Web Shell mobile editing-row Up and Down buttons now recall and step through workspace input history like desktop arrow keys, preserving unsent drafts. ([#18643](https://github.com/QwenLM/qwen-code/pull/18643))
- Web Shell settings now apply interface language changes immediately during a running turn, while the model output language keeps its refusal with a clearer blocker message. ([#18637](https://github.com/QwenLM/qwen-code/pull/18637))

### PR autofix and verification

Autofix watch controls, multi-round audits, and microVM-based PR verification.

- Adds /autofix-pr controls and shared live watch state across Web Shell PR surfaces to start, resume, restart, or clean up autofix watches in one click. ([#18607](https://github.com/QwenLM/qwen-code/pull/18607))
- /autofix-pr now runs built-in multi-round audits, local real-environment verification, a new --audit flag, fail-closed thread resolution, and higher budgets. ([#18613](https://github.com/QwenLM/qwen-code/pull/18613))
- /verify-pr microVM rounds can now derive read-only golden guest images offline and run the full guest lifecycle using only repository scripts. ([#18581](https://github.com/QwenLM/qwen-code/pull/18581))
- /verify-pr now runs automatically on every push to a PR whose author has write permission, using the dedicated ecs-verify-pr runner pool. ([#18639](https://github.com/QwenLM/qwen-code/pull/18639))
- /verify-pr now only credits a claim as tested on the runtime it depends on, naming that runtime beside each result in the report. ([#18619](https://github.com/QwenLM/qwen-code/pull/18619))
- /verify-pr microVM rounds now work over real Apple VZ/vfkit vsock transport and accept production-scale round inputs after the size cap was raised. ([#18633](https://github.com/QwenLM/qwen-code/pull/18633))
- verify-pr: add microVM golden rootfs, guest CLI workload, local runner, and dep gateway ([#18649](https://github.com/QwenLM/qwen-code/pull/18649))

### Session GC and recovery correctness

Bounded GC scans, durable recovery state, and byte-exact schedule visibility.

- Bounds Session resource GC scans by using existing ordered indexes for MySQL page reads, reducing scan load. ([#18608](https://github.com/QwenLM/qwen-code/pull/18608))
- Recovery views for active turns now use durable control-plane state, so cold and warm replicas report the same recovery state and keep the next turn blocked. ([#18641](https://github.com/QwenLM/qwen-code/pull/18641))
- Schedule visibility queries now match Workspace IDs byte-exactly in MySQL, so schedules appear only for workspaces covered by the caller's current grants. ([#18640](https://github.com/QwenLM/qwen-code/pull/18640))

### Linux AppImage packaging

Release builds exclude host Wayland libraries and the smoke check enforces it.

- The Linux AppImage smoke check now fails when a host library such as libwayland-client is bundled, and release builds exclude Wayland libraries. ([#18491](https://github.com/QwenLM/qwen-code/pull/18491))

### Managed Agent internals

Persistence facade refactors, daemon-free runtime bundle, and replica integration tests.

- Removes the last daemon imports from the managed-host entry point and adds a CI gate that fails if the runtime bundle includes daemon code. ([#18582](https://github.com/QwenLM/qwen-code/pull/18582))
- Extracts store assembly and read-only Session and Turn delegates from the Managed Agent persistence facade while keeping mutation transactions on the facade. ([#18478](https://github.com/QwenLM/qwen-code/pull/18478))
- Replaces the AST scanner for the managed-loop classifier decision with an executed test that drives the decision directly. ([#18010](https://github.com/QwenLM/qwen-code/pull/18010))
- Moved 13 read-only session, turn, and event queries from the Managed Agent store facade into its read delegates, preserving signatures and transaction behavior. ([#18642](https://github.com/QwenLM/qwen-code/pull/18642))
- Added a real-process MySQL integration test covering pull handoff across two Java replicas, including dropped claim replies, retries, and re-offer paths. ([#18650](https://github.com/QwenLM/qwen-code/pull/18650))
- test(managed-agent): Verify P4 event ingest across Java replicas ([#18671](https://github.com/QwenLM/qwen-code/pull/18671))

### Maintainer workflow and docs

Trusted-head approvals, PR pre-screening, and updated verification design docs.

- Updates the bilingual verification-hardening design docs to record the merged adversarial and guard gates and aligns the Chinese guard wording. ([#18591](https://github.com/QwenLM/qwen-code/pull/18591))
- Maintainers with write access can now approve local trusted-head verification of external fork PRs without posting a public approval comment. ([#18632](https://github.com/QwenLM/qwen-code/pull/18632))
- Docs-only and asset-only maintainer PRs are now pre-screened in authorize, skipping the full container and publish-verify lifecycle when no verification is needed. ([#18663](https://github.com/QwenLM/qwen-code/pull/18663))

### Other Changes

- Runs the MySQL-only Session resource GC dual-JVM test in the SDK Java multi-node CI job with a dedicated RocketMQ delay topic. ([#18594](https://github.com/QwenLM/qwen-code/pull/18594))
- Removed rotating witty loading phrases and their timers from the CLI, Web Shell, and locale packs while keeping status indicators, tips, and cancel hints visible. ([#18646](https://github.com/QwenLM/qwen-code/pull/18646))
- Tightened sidebar touch tests to cover both long-press threshold directions and verify action-sheet closed-state handoff rules on the overlay as well as the sheet. ([#18655](https://github.com/QwenLM/qwen-code/pull/18655))

### 中文摘要

#### 亮点

- Hosted Harness 现可通过 work poll 认领已释放的 Session，替代轮询分配，并加固轮询逻辑；该设置默认关闭。 ([#18592](https://github.com/QwenLM/qwen-code/pull/18592), [#18624](https://github.com/QwenLM/qwen-code/pull/18624), [#18626](https://github.com/QwenLM/qwen-code/pull/18626))
- Session 可复用共享常驻外部 Workspace，支持只读并发调度、重新挂载、恢复及 EPHEMERAL 存储注册。 ([#17472](https://github.com/QwenLM/qwen-code/pull/17472))
- /autofix-pr 在 Web Shell 各 PR 界面新增一键控件和共享实时监视状态，并支持多轮审计、本地验证及新增 --audit 参数。 ([#18607](https://github.com/QwenLM/qwen-code/pull/18607), [#18613](https://github.com/QwenLM/qwen-code/pull/18613))
- /verify-pr 新增 microVM golden rootfs、离线黄金客户机镜像、真实 Apple VZ/vfkit vsock 传输，并在写权限 PR 推送时自动运行。 ([#18581](https://github.com/QwenLM/qwen-code/pull/18581), [#18649](https://github.com/QwenLM/qwen-code/pull/18649), [#18633](https://github.com/QwenLM/qwen-code/pull/18633), [#18639](https://github.com/QwenLM/qwen-code/pull/18639))
- Web Shell 移动端新增触控侧边栏 Action Sheet 和长按、触屏可用的斜杠/Skill 菜单，以及 Up/Down 输入历史浏览。 ([#18617](https://github.com/QwenLM/qwen-code/pull/18617), [#18615](https://github.com/QwenLM/qwen-code/pull/18615), [#18643](https://github.com/QwenLM/qwen-code/pull/18643))
- 新增 worktree.root 设置（默认 .qwen/worktrees），统一控制 CLI 和 Web Shell 会话 worktree 的创建、恢复与清理位置。 ([#18580](https://github.com/QwenLM/qwen-code/pull/18580))

#### 托管 Harness 与 Session 认领

面向 Hosted Harness 会话的 work poll 认领、claim 预留与加固轮询。

- 新增 Store 侧 claim 预留，保留 30 秒并记录需求；暂无调用方，行为不变。 ([#18589](https://github.com/QwenLM/qwen-code/pull/18589))
- 新增默认关闭的设置，允许 Hosted Harness 通过 work poll 认领已释放的 Session，而非轮询分配。 ([#18592](https://github.com/QwenLM/qwen-code/pull/18592))
- managed-agent: Let a Hosted Harness claim released Sessions over the work poll ([#18626](https://github.com/QwenLM/qwen-code/pull/18626))
- 加固 Harness work poll：跳过无法加载的候选、允许无关轮询继续，并拒绝缺少 Harness 池的 work-pull 配置。 ([#18624](https://github.com/QwenLM/qwen-code/pull/18624))

#### Workspace 与 worktree 处理

共享外部 Workspace 以及可配置的会话 worktree 位置。

- 允许 Session 复用共享常驻外部 Workspace，支持只读并发调度、重新挂载、恢复及 EPHEMERAL 存储注册。 ([#17472](https://github.com/QwenLM/qwen-code/pull/17472))
- 新增仓库相对路径设置 worktree.root（默认 .qwen/worktrees），统一控制 CLI 和 Web Shell 会话 worktree 的创建、恢复与清理位置。 ([#18580](https://github.com/QwenLM/qwen-code/pull/18580))

#### Web Shell 聊天与移动端体验

统一聊天控制、会话适配器，以及触屏友好的输入框与侧边栏交互。

- 将分屏聊天面板的取消与响应状态统一交由共享聊天控制器处理，并将统一聊天界面设计标记为已实现。 ([#18596](https://github.com/QwenLM/qwen-code/pull/18596))
- 为嵌入 WebShell 的主机新增可选会话适配器，可提供客户端并处理会话创建、历史恢复和提示提交。 ([#18365](https://github.com/QwenLM/qwen-code/pull/18365))
- 在 iPhone 和 iPad 等触屏设备的 Web Shell 输入框中输入 / 时，打开斜杠命令和 Skill 补全菜单。 ([#18615](https://github.com/QwenLM/qwen-code/pull/18615))
- Web Shell 侧边栏的会话、工作区和分组操作现已在 iPhone、iPad 和 Android 上支持触控，包括长按和底部 Action Sheet，桌面行为保持不变。 ([#18617](https://github.com/QwenLM/qwen-code/pull/18617))
- Web Shell 移动端编辑行的 Up 和 Down 按钮现在可像桌面方向键一样浏览工作区输入历史，并保留未发送的草稿。 ([#18643](https://github.com/QwenLM/qwen-code/pull/18643))
- Web Shell 设置现在可在轮次运行期间立即应用界面语言更改，而模型输出语言仍会拒绝并给出更清晰的阻塞原因。 ([#18637](https://github.com/QwenLM/qwen-code/pull/18637))

#### PR 自动修复与验证

autofix 监视控件、多轮审计，以及基于 microVM 的 PR 验证。

- 在 Web Shell 各 PR 界面新增 /autofix-pr 控件和共享实时监视状态，一键启动、恢复、重启或清理 autofix 监视。 ([#18607](https://github.com/QwenLM/qwen-code/pull/18607))
- /autofix-pr 现在支持内置多轮审计、本地真实环境验证、新增 --audit 参数、fail-closed 线程处理和更高预算。 ([#18613](https://github.com/QwenLM/qwen-code/pull/18613))
- /verify-pr 的 microVM 轮次现在可离线生成只读黄金客户机镜像，并仅用仓库脚本运行完整客户机生命周期。 ([#18581](https://github.com/QwenLM/qwen-code/pull/18581))
- /verify-pr 现在会在作者拥有写权限的 PR 每次推送时自动运行，使用专用的 ecs-verify-pr 运行器池。 ([#18639](https://github.com/QwenLM/qwen-code/pull/18639))
- /verify-pr 现在仅在声明所依赖的运行时上认定其已测试，并在报告中于结果旁注明该运行时。 ([#18619](https://github.com/QwenLM/qwen-code/pull/18619))
- /verify-pr 的 microVM 轮次现在可在真实 Apple VZ/vfkit vsock 传输上运行，并在提高大小上限后支持生产规模的轮次输入。 ([#18633](https://github.com/QwenLM/qwen-code/pull/18633))
- 完成 microVM 推广的 Phase 3，提供 golden rootfs、guest CLI 工作负载、本地运行器和依赖网关以支持端到端 PR 验证，默认容器路径保持不变。 ([#18649](https://github.com/QwenLM/qwen-code/pull/18649))

#### Session GC 与恢复正确性

有界 GC 扫描、持久化恢复状态与字节精确的计划可见性。

- 通过使用现有有序索引进行 MySQL 分页读取，限制 Session 资源 GC 扫描范围，降低扫描负载。 ([#18608](https://github.com/QwenLM/qwen-code/pull/18608))
- 活动轮次的恢复视图现在使用持久化控制平面状态，使冷热副本报告相同的恢复状态并继续阻止下一轮次。 ([#18641](https://github.com/QwenLM/qwen-code/pull/18641))
- 计划可见性查询现在在 MySQL 中按字节精确匹配 Workspace ID，计划仅对调用者当前授权覆盖的工作区显示。 ([#18640](https://github.com/QwenLM/qwen-code/pull/18640))

#### Linux AppImage 打包

发布构建排除主机 Wayland 库，并由冒烟检查强制执行。

- Linux AppImage 冒烟检查在打包 libwayland-client 等主机库时失败，发布构建排除 Wayland 库。 ([#18491](https://github.com/QwenLM/qwen-code/pull/18491))

#### Managed Agent 内部实现

持久化门面重构、无 daemon 运行时包，以及副本集成测试。

- 移除托管主机入口最后的 daemon 导入，并新增 CI 门禁，运行时包包含 daemon 代码时即失败。 ([#18582](https://github.com/QwenLM/qwen-code/pull/18582))
- 从 Managed Agent 持久化门面中拆出存储组装及只读 Session 和 Turn 委托，变更事务仍保留在门面。 ([#18478](https://github.com/QwenLM/qwen-code/pull/18478))
- 用直接执行决策的测试替代 managed-loop 分类器决策的 AST 扫描器。 ([#18010](https://github.com/QwenLM/qwen-code/pull/18010))
- 将 13 个只读的 session、turn 和 event 查询从 Managed Agent 存储门面移入其读取委托，保持签名和事务行为不变。 ([#18642](https://github.com/QwenLM/qwen-code/pull/18642))
- 新增真实进程 MySQL 集成测试，覆盖两个 Java 副本间的拉取交接，包括丢失的认领回复、重试和重新提供路径。 ([#18650](https://github.com/QwenLM/qwen-code/pull/18650))
- 新增 P4 验收测试，验证两个共享 Session Store 和 MySQL 8.4 的 Java 副本间 Hosted Harness 事件摄取，覆盖故障、顺序、取消和审批场景。 ([#18671](https://github.com/QwenLM/qwen-code/pull/18671))

#### 维护者流程与文档

trusted-head 批准、PR 预筛，以及更新的验证设计文档。

- 更新中英文验证加固设计文档，记录对抗与防护门禁已合并，并对齐中文防护措辞。 ([#18591](https://github.com/QwenLM/qwen-code/pull/18591))
- 拥有写权限的维护者现在可以批准外部 fork PR 的本地 trusted-head 验证，无需发布公开批准评论。 ([#18632](https://github.com/QwenLM/qwen-code/pull/18632))
- 仅文档和资源的维护者 PR 现在会在 authorize 阶段预筛，无需验证时跳过完整的容器和 publish-verify 流程。 ([#18663](https://github.com/QwenLM/qwen-code/pull/18663))

#### 其他变更

- 在 SDK Java 多节点 CI 任务中运行仅限 MySQL 的 Session 资源 GC 双 JVM 测试，并使用专用 RocketMQ 延迟主题。 ([#18594](https://github.com/QwenLM/qwen-code/pull/18594))
- 从 CLI、Web Shell 和语言包中移除了轮换的趣味加载短语及其定时器，同时保留状态指示、提示和取消提示。 ([#18646](https://github.com/QwenLM/qwen-code/pull/18646))
- 收紧了侧边栏触摸测试，覆盖长按阈值的两个方向，并在遮罩层和操作表上验证关闭状态交接规则。 ([#18655](https://github.com/QwenLM/qwen-code/pull/18655))

### Complete Change List (35 pull requests)

#### Features

- web-shell: clear final 16 managed-host daemon imports and add CI zero-daemon bundle guard (slice 6c) ([#18582](https://github.com/QwenLM/qwen-code/pull/18582)) by @wenshao
- managed-agent: Reserve a Harness claim until its writer acquires ([#18589](https://github.com/QwenLM/qwen-code/pull/18589)) by @doudouOUC
- web-shell: converge ChatPane cancel and responding state onto ChatSurface and close out #17460 docs (slice 4b) ([#18596](https://github.com/QwenLM/qwen-code/pull/18596)) by @wenshao
- web-shell: support optional session adapters ([#18365](https://github.com/QwenLM/qwen-code/pull/18365)) by @yiliang114
- managed-agent: Let a Harness claim released Sessions over a work poll ([#18592](https://github.com/QwenLM/qwen-code/pull/18592)) by @doudouOUC
- managed-agent: share resident external Workspace across sessions 16023 B/2 ([#17472](https://github.com/QwenLM/qwen-code/pull/17472)) by @yiliang114
- managed-agent: Let a Hosted Harness claim released Sessions over the work poll ([#18626](https://github.com/QwenLM/qwen-code/pull/18626)) by @doudouOUC
- web-shell: surface /autofix-pr controls across PR UIs ([#18607](https://github.com/QwenLM/qwen-code/pull/18607)) by @wenshao
- autofix-pr: add built-in audit and real-env verification, --audit, fail-closed thread resolution, and raised budgets ([#18613](https://github.com/QwenLM/qwen-code/pull/18613)) by @wenshao
- verify-pr: add standard guest init/runner and offline ext4 image derivation ([#18581](https://github.com/QwenLM/qwen-code/pull/18581)) by @wenshao
- web-shell: touch-friendly sidebar action sheet, long press, and workspace/group controls ([#18617](https://github.com/QwenLM/qwen-code/pull/18617)) by @wenshao
- worktree: add configurable worktree.root setting (P7) ([#18580](https://github.com/QwenLM/qwen-code/pull/18580)) by @wenshao
- ci(triage): run /verify-pr on every push to a write-access author's PR ([#18639](https://github.com/QwenLM/qwen-code/pull/18639)) by @wenshao
- verify-pr: add microVM golden rootfs, guest CLI workload, local runner, and dep gateway ([#18649](https://github.com/QwenLM/qwen-code/pull/18649)) by @wenshao

#### Bug Fixes

- desktop: fail the AppImage smoke check when a host library is bundled ([#18491](https://github.com/QwenLM/qwen-code/pull/18491)) by @yiliang114
- managed-agent: Bound session resource GC scans ([#18608](https://github.com/QwenLM/qwen-code/pull/18608)) by @doudouOUC
- web-shell: open slash command and skill menu when typing / on touch devices ([#18615](https://github.com/QwenLM/qwen-code/pull/18615)) by @wenshao
- managed-agent: harden Harness work polling ([#18624](https://github.com/QwenLM/qwen-code/pull/18624)) by @doudouOUC
- verify-pr: make microVM rounds work on real VZ vsock and large images ([#18633](https://github.com/QwenLM/qwen-code/pull/18633)) by @wenshao
- web-shell: recall input history from mobile editing-row up/down buttons ([#18643](https://github.com/QwenLM/qwen-code/pull/18643)) by @wenshao
- managed-agent: stabilize recovery views for active turns ([#18641](https://github.com/QwenLM/qwen-code/pull/18641)) by @yiliang114
- managed-agent: match schedule workspace identities exactly ([#18640](https://github.com/QwenLM/qwen-code/pull/18640)) by @yiliang114
- web-shell: let the settings UI language change during a running turn ([#18637](https://github.com/QwenLM/qwen-code/pull/18637)) by @wenshao

#### Documentation

- design: mark verify-pr adversarial & guard gates merged (#18549) and align zh-CN wording ([#18591](https://github.com/QwenLM/qwen-code/pull/18591)) by @wenshao
- verify-pr: allow local trusted-head approval for external forks without public PR comments ([#18632](https://github.com/QwenLM/qwen-code/pull/18632)) by @wenshao
- verify-pr: credit claims only on the runtime they depend on ([#18619](https://github.com/QwenLM/qwen-code/pull/18619)) by @wenshao

#### Internal Changes

- ci(managed-agent): Require the Session resource GC MQ test ([#18594](https://github.com/QwenLM/qwen-code/pull/18594)) by @doudouOUC
- refactor(managed-agent): extract store assembly and read delegates ([#18478](https://github.com/QwenLM/qwen-code/pull/18478)) by @yiliang114
- test(managed-agent): execute the loop classifier decision instead of scanning it ([#18010](https://github.com/QwenLM/qwen-code/pull/18010)) by @wenshao
- refactor(ui): remove rotating witty loading phrases ([#18646](https://github.com/QwenLM/qwen-code/pull/18646)) by @wenshao
- refactor(managed-agent): move session reads into the existing read delegates ([#18642](https://github.com/QwenLM/qwen-code/pull/18642)) by @yiliang114
- test(web-shell): pin long-press threshold survival and sheet handoff overlay ([#18655](https://github.com/QwenLM/qwen-code/pull/18655)) by @yiliang114
- test(managed-agent): Cover P1.1 pull handoff across Java replicas ([#18650](https://github.com/QwenLM/qwen-code/pull/18650)) by @doudouOUC
- ci(triage): pre-screen docs-only PRs in authorize before starting auto verify ([#18663](https://github.com/QwenLM/qwen-code/pull/18663)) by @wenshao
- test(managed-agent): Verify P4 event ingest across Java replicas ([#18671](https://github.com/QwenLM/qwen-code/pull/18671)) by @doudouOUC

**Full Changelog**: https://github.com/QwenLM/qwen-code/compare/v0.29.0...v0.29.1

## [0.29.0](https://github.com/QwenLM/qwen-code/releases/tag/v0.29.0) - 2026-11-28

### Highlights

- Hosted Harness now recovers interrupted Turns after Broker failover, resuming the original Turn once its result and checkpoint are verified. ([#18455](https://github.com/QwenLM/qwen-code/pull/18455), [#18463](https://github.com/QwenLM/qwen-code/pull/18463), [#18453](https://github.com/QwenLM/qwen-code/pull/18453))
- Web Shell archived conversations gain instant local search, type and sort dropdowns, workspace filtering, and per-workspace cursor pagination. ([#18338](https://github.com/QwenLM/qwen-code/pull/18338))
- Custom provider setup and reconnect in /auth now auto-fetch model candidates for OpenAI and Anthropic-compatible endpoints, with search, toggle, and manual entry. ([#17692](https://github.com/QwenLM/qwen-code/pull/17692))
- Workspace memory now persists across task worktrees, bound to the session start directory or registered workspace, with a /memory migrate-worktree command. ([#18230](https://github.com/QwenLM/qwen-code/pull/18230))
- Web Shell conversation view shows session-bound scheduled tasks and live in-session schedules with inline pause, run-now, delete, and stop controls. ([#18112](https://github.com/QwenLM/qwen-code/pull/18112))
- Managed sessions gain capability-gated usage stats and context-usage detail, reusing the shared usage bar and diagnostics. ([#18518](https://github.com/QwenLM/qwen-code/pull/18518))

### Breaking Changes

No known breaking changes.

### Hosted Harness & Broker reliability

Failover recovery, event ingest, and shared listener changes that keep managed Turns running across Harness and Broker restarts.

- Restores Action parking after Harness replacement so recovered wake Turns keep their original Prompt, Action, and cleanup identities. ([#18453](https://github.com/QwenLM/qwen-code/pull/18453))
- The Kubernetes Helm chart now enables a two-member Hosted Harness pool by default, with harness on 127.0.0.1:4170 and harness-b on 127.0.0.1:4172. ([#18444](https://github.com/QwenLM/qwen-code/pull/18444))
- Managed Turns now resume after Broker failover, lifting the recovery block once the surviving Hosted Harness journals the tool result and verifies the original prompt. ([#18455](https://github.com/QwenLM/qwen-code/pull/18455))
- Hosted Harness now recovers interrupted Broker status polls after failover, resuming the original Turn once its result and checkpoint are verified. ([#18463](https://github.com/QwenLM/qwen-code/pull/18463))
- Proposes Harness event ingest and implements its first slice, letting the Hosted Harness deliver admitted Turn events to the control plane without holding the stream open. ([#18509](https://github.com/QwenLM/qwen-code/pull/18509))
- Adds the Hosted Harness side that pushes an ingested Turn's events, remaining inactive until the control plane requests ingest. ([#18519](https://github.com/QwenLM/qwen-code/pull/18519))
- managed-agent: Share the Runtime Broker HTTP listener ([#18497](https://github.com/QwenLM/qwen-code/pull/18497))
- Adds the qwen.managed-agent.event-ingest.enabled setting (off by default) so a fresh Turn's event delivery can be handed to the Harness. ([#18557](https://github.com/QwenLM/qwen-code/pull/18557))
- Adds English and Chinese design docs for P1 Harness pull scheduling of released Sessions, plus small event ingest follow-ups; no production code changes. ([#18561](https://github.com/QwenLM/qwen-code/pull/18561))

### Chat surface convergence

Moves all chat columns onto a shared ChatSurface and decouples the chat core from daemon-only imports.

- web-shell: switch ManagedSessionsPage chat column onto shared ChatSurface (slice 3c.3) ([#18376](https://github.com/QwenLM/qwen-code/pull/18376))
- web-shell: switch ChatPane onto shared ChatSurface (slice 4) ([#18476](https://github.com/QwenLM/qwen-code/pull/18476))
- Moves the main daemon chat column onto the shared ChatSurface, completing rendering convergence across all chat columns while keeping streaming performance and layout unchanged. ([#18505](https://github.com/QwenLM/qwen-code/pull/18505))
- Adds an automated TypeScript AST boundary guard for the backend-neutral chat core and decouples sixteen managed-host leaf daemon imports from the host bundle graph. ([#18532](https://github.com/QwenLM/qwen-code/pull/18532))
- Decouples ChatEditor's shared composer and upload hook from daemon-only imports, cutting the managed host entry point's daemon value-import edges from 31 to 16. ([#18543](https://github.com/QwenLM/qwen-code/pull/18543))

### Web Shell conversation & sessions

Archive search, in-session schedules, usage stats, and sidebar load indicators in the Web Shell.

- Web Shell archived conversations now offer instant local search, type and sort dropdowns, workspace filtering, and per-workspace cursor pagination. ([#18338](https://github.com/QwenLM/qwen-code/pull/18338))
- Shows session-bound scheduled tasks and live in-session schedules in the Web Shell conversation view with inline pause, run-now, delete, and stop controls. ([#18112](https://github.com/QwenLM/qwen-code/pull/18112))
- Adds capability-gated usage stats and context-usage detail to Managed sessions, reusing the shared usage bar and diagnostics with request cancellation on session switch. ([#18518](https://github.com/QwenLM/qwen-code/pull/18518))
- Session counts in the Usage dashboard and cross-session /stats now count distinct sessions once per window, including ledger-only days and resumed conversations. ([#18411](https://github.com/QwenLM/qwen-code/pull/18411))
- Shows the daemon's load-admission pause in the Web Shell sidebar with a warning indicator and compact strip, keeping CPU and memory metrics in the Daemon Status dialog. ([#18054](https://github.com/QwenLM/qwen-code/pull/18054))
- Fixes nested scrolling in the narrow model picker so the model list and card no longer scroll independently or leave blank space below models. ([#18441](https://github.com/QwenLM/qwen-code/pull/18441))
- Adds an opt-in composer action that saves unsent draft text to workspace Input history before a host recommendation replaces it, so drafts can be recalled. ([#18516](https://github.com/QwenLM/qwen-code/pull/18516))
- The workspace artifact library now opens on the list with nothing preselected, showing a prompt in the empty preview pane until a row is clicked. ([#18517](https://github.com/QwenLM/qwen-code/pull/18517))
- Branch sourceWarnings now appear as a warning toast as soon as the branch request resolves, even if the follow-up session switch fails or is aborted. ([#18555](https://github.com/QwenLM/qwen-code/pull/18555))

### Managed sessions & workspace memory

Preserves workspace memory across worktrees, accepts caller skill catalogs, and hardens session deletion.

- memory: preserve workspace memory across task worktrees ([#18230](https://github.com/QwenLM/qwen-code/pull/18230))
- Caller-supplied Session skill catalogs are now accepted on external Workspace creation and carried through the external execution path. ([#18099](https://github.com/QwenLM/qwen-code/pull/18099))
- Sessions without a worktree sidecar again get a deterministic archive-coordinator prefix, while unsafe sidecar entries still fail closed with a clear error. ([#18454](https://github.com/QwenLM/qwen-code/pull/18454))
- Session deletion now fails closed on unreadable worktree sidecars, treating dangling symlinks, symlink loops, and unreadable parent directories as errors rather than missing. ([#18535](https://github.com/QwenLM/qwen-code/pull/18535))

### PR verification & autofix

Adds execution preflight, VM staging, and watch mode for safer /verify-pr and /autofix-pr rounds.

- Adds an execution preflight for local /verify-pr rounds, requiring explicit host or VM selection and validated trust or approval before untrusted PR code runs. ([#18064](https://github.com/QwenLM/qwen-code/pull/18064))
- Adds fail-closed host capability probes for Linux KVM and Apple Silicon macOS plus per-round VM staging for hardware-isolated /verify-pr runs. ([#18552](https://github.com/QwenLM/qwen-code/pull/18552))
- Adds a --watch option to /autofix-pr for scheduled in-place co-driving with per-round approval, while plain --in-place keeps its one-shot behavior. ([#18521](https://github.com/QwenLM/qwen-code/pull/18521))
- Hardens autofix-pr against forged tracked watch state files, requires explicit watch consent for in-place watches, and fixes in-place skill handling of local commits. ([#18546](https://github.com/QwenLM/qwen-code/pull/18546))
- verify-pr: harden round-input byte and connection handoff ([#18400](https://github.com/QwenLM/qwen-code/pull/18400))
- PR verification now requires adversarial checks for destructive diffs, captures top-level reviews, and blocks publishing on stale or moved heads. ([#18549](https://github.com/QwenLM/qwen-code/pull/18549))

### Model & provider setup

Auto-fetches model candidates for custom providers and fixes model picker scrolling.

- Custom provider setup and reconnect in /auth now auto-fetch model candidates for OpenAI and Anthropic-compatible endpoints, with search, toggle, and manual entry. ([#17692](https://github.com/QwenLM/qwen-code/pull/17692))
- core: ask DashScope to stream tool-call arguments ([#18528](https://github.com/QwenLM/qwen-code/pull/18528))

### Performance & indexing

Reduces synchronous reads and full-table scans in catalog, transcript, and replay paths.

- The daemon now reads the prompt ledger only for sessions on the selected catalog page, avoiding hundreds of synchronous reads on cold catalog requests. ([#18452](https://github.com/QwenLM/qwen-code/pull/18452))
- Replay-floor candidate discovery now uses a generated pending flag and composite index, avoiding full-table scans and filesorts so large session backlogs are processed much faster. ([#18506](https://github.com/QwenLM/qwen-code/pull/18506))
- Persists a per-session prompt-time sidecar and extends the transcript index incrementally, eliminating repeated full-transcript rebuilds during multi-workspace session listings. ([#18480](https://github.com/QwenLM/qwen-code/pull/18480))
- Fixes worktree snapshot capture so checkout verification uses a hash-set lookup and the retention sweep re-reads its limit, preventing daemon event loop freezes. ([#18494](https://github.com/QwenLM/qwen-code/pull/18494))
- Adds opt-in RocketMQ wakeups for MySQL-only session resource GC after DELETE commits, while keeping scheduled SQL polling as a fallback. ([#18559](https://github.com/QwenLM/qwen-code/pull/18559))

### Build, CI & release tooling

Fixes apt mirrors, rpm build roots, SDK releases, and CI failure issue handling.

- The apt mirror probe now bypasses host proxy environment variables so it measures the same direct network path that docker build containers use. ([#18467](https://github.com/QwenLM/qwen-code/pull/18467))
- ci: honor the runner apt mirror for sandbox builds ([#18462](https://github.com/QwenLM/qwen-code/pull/18462))
- Re-pinned the RHEL 10 rpm build root to the current CentOS Stream 10 digest, fixing nightly Desktop Checks failing at container init with manifest unknown. ([#18473](https://github.com/QwenLM/qwen-code/pull/18473))
- The SDK release workflow now creates GitHub releases with the CI bot PAT, and release-event consumers ignore sdk-typescript tags so CLI finalization and OSS sync are unaffected. ([#18496](https://github.com/QwenLM/qwen-code/pull/18496))
- release: reconcile workflow-owned failure issues ([#18432](https://github.com/QwenLM/qwen-code/pull/18432))
- The CI failure resolver now has pull-requests read permission, so it can verify and retire failure issues instead of only warning. ([#18538](https://github.com/QwenLM/qwen-code/pull/18538))
- CI precheck now holds outside PRs that modify CI-execution or reviewer-instruction surfaces for maintainer approval and flags ambient credential probes as review signals. ([#18370](https://github.com/QwenLM/qwen-code/pull/18370))
- ci: provision the managed OSS MySQL test database ([#18479](https://github.com/QwenLM/qwen-code/pull/18479))
- Fork-PR reviews on GitHub-hosted runners now keep the default review endpoint instead of dialing the canary gateway they cannot reach. ([#18579](https://github.com/QwenLM/qwen-code/pull/18579))
- Triage publisher now prepends or normalizes the leading stage marker on drafted comments instead of failing the whole run when the marker is missing. ([#18533](https://github.com/QwenLM/qwen-code/pull/18533))
- Shares a content-verified pnpm store across CI runs so lint and integration lanes stop refetching all packages on every run. ([#18548](https://github.com/QwenLM/qwen-code/pull/18548))
- Runs the web-shell browser smoke test in an isolated loopback-only network namespace and splits the sidebar reload loop into its own smoke test to prevent flaky failures. ([#18547](https://github.com/QwenLM/qwen-code/pull/18547))
- Fixes the web-shell E2E smoke failure by accounting for the usage chip's session-stats read in the managed diagnostics test. ([#18577](https://github.com/QwenLM/qwen-code/pull/18577))
- The distribution integration test's process observer now polls at most every 500ms and stops after launcher exit, reducing PTY timeouts. ([#18568](https://github.com/QwenLM/qwen-code/pull/18568))
- The keyframe extraction timeout test now freezes the clock, so the exact 90,000 ms ffmpeg timeout assertion no longer fails intermittently. ([#18573](https://github.com/QwenLM/qwen-code/pull/18573))
- Adds a regression test for the recipe screen's null-builtin branch, splits large multi-scenario tests into independent cases, and makes symlink cleanup non-recursive. ([#18539](https://github.com/QwenLM/qwen-code/pull/18539))
- ci: retire the main-CI failure backlog and land the fixes behind it ([#18458](https://github.com/QwenLM/qwen-code/pull/18458))

### Other Changes

- serve: run the target's UserPromptSubmit on prompts from another session ([#18450](https://github.com/QwenLM/qwen-code/pull/18450))
- Child session admission logic is moved into a dedicated persistence component with no change to existing creation behavior, locks, or validation. ([#18468](https://github.com/QwenLM/qwen-code/pull/18468))
- English and Chinese design docs for cross-device shared workspace input history now record that the feature has merged and shipped, with verification and follow-up tracking. ([#18424](https://github.com/QwenLM/qwen-code/pull/18424))
- cli: record worktree retention merge status ([#18447](https://github.com/QwenLM/qwen-code/pull/18447))
- Tool argument validation errors now include the JSON parse error and a marked failure position when an array or object arrives as broken JSON text. ([#18481](https://github.com/QwenLM/qwen-code/pull/18481))
- Teaches Generated UI cards to add copy and download buttons using ui.copy and ui.download, with guidance on size limits, MIME types, and CSV formatting. ([#18510](https://github.com/QwenLM/qwen-code/pull/18510))
- Removes Web Shell texts for five loop stop causes no longer reported by the daemon; older transcripts with those causes now show the generic stop text. ([#18512](https://github.com/QwenLM/qwen-code/pull/18512))
- Updates the English and Chinese design docs to mark the daemon overload sidebar indicator as implemented now that the feature has shipped. ([#18554](https://github.com/QwenLM/qwen-code/pull/18554))
- Adds four DOM tests covering artifacts right-panel tab persistence, closing a restored empty tab, and focus restore, with no production changes. ([#17783](https://github.com/QwenLM/qwen-code/pull/17783))
- The developer guide now uses corepack pnpm install --frozen-lockfile for initial setup and the manual publishing example, matching CI. ([#18525](https://github.com/QwenLM/qwen-code/pull/18525))

### 中文摘要

#### 亮点

- Hosted Harness 现在可在 Broker 故障转移后恢复中断的 Turn，验证结果和检查点后继续原始 Turn。 ([#18455](https://github.com/QwenLM/qwen-code/pull/18455), [#18463](https://github.com/QwenLM/qwen-code/pull/18463), [#18453](https://github.com/QwenLM/qwen-code/pull/18453))
- Web Shell 归档对话新增即时本地搜索、类型与排序下拉、工作区筛选及按工作区游标分页。 ([#18338](https://github.com/QwenLM/qwen-code/pull/18338))
- /auth 中的自定义提供商设置与重连现在会为 OpenAI 和 Anthropic 兼容端点自动获取模型候选，支持搜索、切换和手动输入。 ([#17692](https://github.com/QwenLM/qwen-code/pull/17692))
- 项目自动记忆现在跨任务 worktree 保持不变，绑定到会话启动目录或注册工作区，并提供 /memory migrate-worktree 命令。 ([#18230](https://github.com/QwenLM/qwen-code/pull/18230))
- Web Shell 对话视图显示会话绑定的定时任务和实时会话计划，并提供内联暂停、立即运行、删除和停止控件。 ([#18112](https://github.com/QwenLM/qwen-code/pull/18112))
- Managed sessions 新增受能力门控的用量统计和上下文用量详情，复用共享用量栏与诊断。 ([#18518](https://github.com/QwenLM/qwen-code/pull/18518))

#### Hosted Harness 与 Broker 可靠性

故障转移恢复、事件摄取与共享监听器改动，确保 Managed Turn 在 Harness 和 Broker 重启后继续运行。

- 修复 Harness 替换后 Action 停放问题，恢复的唤醒 Turn 可保留原有 Prompt、Action 和清理标识。 ([#18453](https://github.com/QwenLM/qwen-code/pull/18453))
- Kubernetes Helm chart 默认启用双成员 Hosted Harness 池，harness 监听 127.0.0.1:4170，harness-b 监听 127.0.0.1:4172。 ([#18444](https://github.com/QwenLM/qwen-code/pull/18444))
- Broker 故障转移后 Managed Turn 可恢复，存活的 Hosted Harness 记录工具结果并校验原提示后解除恢复阻塞。 ([#18455](https://github.com/QwenLM/qwen-code/pull/18455))
- Hosted Harness 现在可在故障转移后恢复中断的 Broker 状态轮询，在验证结果和检查点后继续原始 Turn。 ([#18463](https://github.com/QwenLM/qwen-code/pull/18463))
- 提出 Harness 事件摄取并实现首个切片，让 Hosted Harness 将已准入 Turn 的事件发送到控制平面，无需保持流打开。 ([#18509](https://github.com/QwenLM/qwen-code/pull/18509))
- 新增 Hosted Harness 侧推送已摄取 Turn 事件的能力，在控制面请求摄取前保持不生效。 ([#18519](https://github.com/QwenLM/qwen-code/pull/18519))
- Runtime Broker 协议改由 Managed Agent Server 共享的 Spring HTTP 监听器提供，移除独立 JDK 监听器和端口，保留 Broker 启用开关。 ([#18497](https://github.com/QwenLM/qwen-code/pull/18497))
- 新增默认关闭的 qwen.managed-agent.event-ingest.enabled 设置，可将新 Turn 的事件投递交给 Harness。 ([#18557](https://github.com/QwenLM/qwen-code/pull/18557))
- 新增已释放 Session 的 P1 Harness 拉取调度中英文设计文档，并附带事件摄取的小幅后续修改；无生产代码变更。 ([#18561](https://github.com/QwenLM/qwen-code/pull/18561))

#### 聊天界面统一

将所有聊天列迁移到共享 ChatSurface，并将聊天核心与 daemon 专属导入解耦。

- Managed sessions 页面聊天栏改用共享 ChatSurface，移除重复的消息列表、审批、问题卡片和输入框逻辑，实时流与布局保持不变。 ([#18376](https://github.com/QwenLM/qwen-code/pull/18376))
- 守护进程分屏和侧任务聊天面板现使用共享聊天界面，移除重复的对话记录、工具审批、问题卡片和输入框逻辑，布局与面板行为保持不变。 ([#18476](https://github.com/QwenLM/qwen-code/pull/18476))
- 将主 daemon 聊天列迁移到共享 ChatSurface，完成所有聊天列的渲染统一，同时保持流式性能与布局不变。 ([#18505](https://github.com/QwenLM/qwen-code/pull/18505))
- 为后端无关的聊天核心新增自动 TypeScript AST 边界检查，并将十六个托管主机叶子守护进程导入从主机打包图中解耦。 ([#18532](https://github.com/QwenLM/qwen-code/pull/18532))
- 将 ChatEditor 的共享编辑器和上传钩子与 daemon 专属导入解耦，使 managed host 入口的 daemon 值导入边从 31 降至 16。 ([#18543](https://github.com/QwenLM/qwen-code/pull/18543))

#### Web Shell 对话与会话

Web Shell 中的归档搜索、会话内计划、用量统计和侧边栏负载指示。

- Web Shell 归档对话现在支持即时本地搜索、类型与排序下拉、工作区筛选以及按工作区的游标分页。 ([#18338](https://github.com/QwenLM/qwen-code/pull/18338))
- 在 Web Shell 对话视图中显示会话绑定的定时任务和实时会话计划，并提供内联暂停、立即运行、删除和停止控件。 ([#18112](https://github.com/QwenLM/qwen-code/pull/18112))
- 为 Managed sessions 增加受能力门控的用量统计和上下文用量详情，复用共享用量栏与诊断，并在切换会话时取消请求。 ([#18518](https://github.com/QwenLM/qwen-code/pull/18518))
- Usage 仪表盘和跨会话 /stats 的会话数现在按窗口去重计数，涵盖仅有 ledger 的日期和恢复的对话。 ([#18411](https://github.com/QwenLM/qwen-code/pull/18411))
- 在 Web Shell 侧边栏通过警告指示器和紧凑条显示守护进程的负载暂停，CPU 和内存指标仍保留在 Daemon Status 对话框。 ([#18054](https://github.com/QwenLM/qwen-code/pull/18054))
- 修复窄模型选择器中的嵌套滚动，使模型列表和卡片不再独立滚动或在模型下方留下空白。 ([#18441](https://github.com/QwenLM/qwen-code/pull/18441))
- 新增可选的输入框操作，在主机推荐替换前将未发送草稿保存到工作区 Input 历史，便于之后找回。 ([#18516](https://github.com/QwenLM/qwen-code/pull/18516))
- 工作区 artifact 库现在打开时显示列表且不预选任何项，预览区为空时显示提示，直到用户点击某一行。 ([#18517](https://github.com/QwenLM/qwen-code/pull/18517))
- 分支 sourceWarnings 现在在分支请求完成时立即以警告提示显示，即使后续会话切换失败或被中止。 ([#18555](https://github.com/QwenLM/qwen-code/pull/18555))

#### Managed 会话与工作区记忆

跨 worktree 保留工作区记忆，接受调用方 skill 目录，并加固会话删除。

- 项目自动记忆现在会绑定到会话启动目录或注册的工作区，跨任务 worktree 保持不变；新增 /memory migrate-worktree 命令可从旧记忆库提议主题变更。 ([#18230](https://github.com/QwenLM/qwen-code/pull/18230))
- 外部 Workspace 创建时现在接受调用方提供的 Session skill 目录，并在外部执行路径中完整传递。 ([#18099](https://github.com/QwenLM/qwen-code/pull/18099))
- 无 worktree sidecar 的会话重新获得确定性的归档协调前缀，而不安全的 sidecar 条目仍会以明确错误严格失败。 ([#18454](https://github.com/QwenLM/qwen-code/pull/18454))
- 会话删除现在对不可读的 worktree sidecar 采取失败关闭策略，将悬空符号链接、链接循环和不可读父目录视为错误而非缺失。 ([#18535](https://github.com/QwenLM/qwen-code/pull/18535))

#### PR 验证与自动修复

新增执行预检、VM 暂存和 watch 模式，使 /verify-pr 与 /autofix-pr 轮次更安全。

- 为本地 /verify-pr 增加执行预检，需显式选择 host 或 VM，并在运行不可信 PR 代码前校验信任或审批。 ([#18064](https://github.com/QwenLM/qwen-code/pull/18064))
- 为 Linux KVM 和 Apple Silicon macOS 新增失败关闭的主机能力探测，并为硬件隔离的 /verify-pr 运行提供每轮 VM 暂存。 ([#18552](https://github.com/QwenLM/qwen-code/pull/18552))
- 为 /autofix-pr 新增 --watch 选项，支持定时本地共驾并逐轮确认；单独使用 --in-place 仍保持一次性行为。 ([#18521](https://github.com/QwenLM/qwen-code/pull/18521))
- 加固 autofix-pr 以拦截伪造的受跟踪 watch 状态文件，in-place 排程需显式 --watch 同意，并修正 skill 对本地提交的处理。 ([#18546](https://github.com/QwenLM/qwen-code/pull/18546))
- 加固访客轮次输入投递，Node 与 Python 客户端统一校验规范清单，拒绝格式错误的计数、布尔值、小数和不安全整数。 ([#18400](https://github.com/QwenLM/qwen-code/pull/18400))
- PR 验证流程现要求对破坏性改动进行对抗性检查，捕获顶层评审，并在头部过期或变动时阻止发布。 ([#18549](https://github.com/QwenLM/qwen-code/pull/18549))

#### 模型与提供商设置

为自定义提供商自动获取模型候选，并修复模型选择器滚动。

- /auth 中的自定义提供商设置与重连现在会为 OpenAI 和 Anthropic 兼容端点自动获取模型候选，支持搜索、切换和手动输入。 ([#17692](https://github.com/QwenLM/qwen-code/pull/17692))
- core: ask DashScope to stream tool-call arguments ([#18528](https://github.com/QwenLM/qwen-code/pull/18528))

#### 性能与索引

减少目录、transcript 和重放路径中的同步读取与全表扫描。

- 守护进程现在只为所选目录页中的会话读取提示账本，避免冷启动目录请求时数百次同步读取。 ([#18452](https://github.com/QwenLM/qwen-code/pull/18452))
- 重放候选发现现使用生成的待处理标志和复合索引，避免全表扫描和文件排序，大幅加快大量会话积压的处理。 ([#18506](https://github.com/QwenLM/qwen-code/pull/18506))
- 持久化每会话 prompt-time sidecar 并增量扩展 transcript 索引，消除多工作区会话列表时的重复全量重建。 ([#18480](https://github.com/QwenLM/qwen-code/pull/18480))
- 修复 worktree 快照捕获：检出校验改用哈希集合查找，保留清理每次重读上限，避免守护进程事件循环卡死。 ([#18494](https://github.com/QwenLM/qwen-code/pull/18494))
- 为仅 MySQL 的会话资源 GC 新增可选的 RocketMQ 唤醒（DELETE 提交后触发），并保留定时 SQL 轮询作为兜底。 ([#18559](https://github.com/QwenLM/qwen-code/pull/18559))

#### 构建、CI 与发布工具

修复 apt 镜像、rpm 构建根、SDK 发布和 CI 失败 issue 处理。

- apt 镜像探测现在绕过主机代理环境变量，以测量与 docker build 容器相同的直连网络路径。 ([#18467](https://github.com/QwenLM/qwen-code/pull/18467))
- ci: honor the runner apt mirror for sandbox builds ([#18462](https://github.com/QwenLM/qwen-code/pull/18462))
- 将 RHEL 10 rpm 构建根重新固定到当前 CentOS Stream 10 摘要，修复夜间 Desktop Checks 在容器初始化时因 manifest unknown 失败的问题。 ([#18473](https://github.com/QwenLM/qwen-code/pull/18473))
- SDK 发布流程现使用 CI bot PAT 创建 GitHub 发布，发布事件消费者会忽略 sdk-typescript 标签，确保 CLI 收尾和 OSS 同步不受影响。 ([#18496](https://github.com/QwenLM/qwen-code/pull/18496))
- 发布失败问题现在使用 GitHub App 作者身份进行核对，成功后会关闭所有匹配的工作流自有重复问题，同时保留维护者接管的问题。 ([#18432](https://github.com/QwenLM/qwen-code/pull/18432))
- CI 失败处理流程现已获得 pull-requests 读取权限，可验证并关闭失败 issue，而不再只发出警告。 ([#18538](https://github.com/QwenLM/qwen-code/pull/18538))
- CI 预检现在会拦截修改 CI 执行或审查指令相关界面的外部 PR 并等待维护者批准，同时将环境凭证探测标记为审查信号。 ([#18370](https://github.com/QwenLM/qwen-code/pull/18370))
- CI 现在预置托管 OSS MySQL 测试数据库并将其 URL 传给 SDK Java MySQL 流水线，同时修复 Managed Agent 门禁报告清理和会话归档竞态测试。 ([#18479](https://github.com/QwenLM/qwen-code/pull/18479))
- GitHub 托管 runner 上的 fork PR 评审现在使用默认评审端点，不再连接其无法访问的 canary 网关。 ([#18579](https://github.com/QwenLM/qwen-code/pull/18579))
- Triage 发布器现在会为草稿评论补全或规范化前置阶段标记，而非在标记缺失时使整次运行失败。 ([#18533](https://github.com/QwenLM/qwen-code/pull/18533))
- 在 CI 运行间共享经内容校验的 pnpm store，使 lint 与集成任务不再每次重新拉取全部依赖包。 ([#18548](https://github.com/QwenLM/qwen-code/pull/18548))
- 在仅回环的隔离网络命名空间中运行 web-shell 浏览器冒烟测试，并将侧边栏重载循环拆分为独立冒烟测试以减少不稳定失败。 ([#18547](https://github.com/QwenLM/qwen-code/pull/18547))
- 修复 web-shell E2E 冒烟测试失败，在 managed diagnostics 测试中计入 usage chip 的 session-stats 读取请求。 ([#18577](https://github.com/QwenLM/qwen-code/pull/18577))
- 分发集成测试的进程观察器现在最多每 500ms 轮询一次，并在启动器退出后停止，减少 PTY 超时。 ([#18568](https://github.com/QwenLM/qwen-code/pull/18568))
- 关键帧提取超时测试现在冻结时钟，使精确的 90,000 ms ffmpeg 超时断言不再偶发失败。 ([#18573](https://github.com/QwenLM/qwen-code/pull/18573))
- 为 recipe screen 的空内置分支新增回归测试，将大型多场景测试拆分为独立用例，并将符号链接清理改为非递归删除。 ([#18539](https://github.com/QwenLM/qwen-code/pull/18539))
- 主 CI 失败问题在其流水线转绿后自动关闭，修复 E2E 偶发等待，Java 工具链安装器支持非 x64 运行器，Enter 不再丢失带参数的斜杠命令。 ([#18458](https://github.com/QwenLM/qwen-code/pull/18458))

#### 其他变更

- serve: run the target's UserPromptSubmit on prompts from another session ([#18450](https://github.com/QwenLM/qwen-code/pull/18450))
- 子会话准入逻辑已迁移到独立的持久化组件，现有创建行为、锁和校验均保持不变。 ([#18468](https://github.com/QwenLM/qwen-code/pull/18468))
- 跨设备共享工作区输入历史的中英文设计文档现已记录该功能已合并发布，并包含验证结果和后续跟踪。 ([#18424](https://github.com/QwenLM/qwen-code/pull/18424))
- cli: record worktree retention merge status ([#18447](https://github.com/QwenLM/qwen-code/pull/18447))
- 当数组或对象参数以损坏的 JSON 文本传入时，工具参数校验错误现在会包含 JSON 解析错误和标记的出错位置。 ([#18481](https://github.com/QwenLM/qwen-code/pull/18481))
- 让 Generated UI 卡片通过 ui.copy 和 ui.download 添加复制与下载按钮，并说明大小限制、MIME 类型和 CSV 格式。 ([#18510](https://github.com/QwenLM/qwen-code/pull/18510))
- 移除 Web Shell 中守护进程已不再上报的五种循环停止原因文案；旧记录中这些原因现显示通用停止文案。 ([#18512](https://github.com/QwenLM/qwen-code/pull/18512))
- daemon overload 侧边栏指示器功能已上线，英文和中文设计文档的状态已从 proposed 更新为 implemented。 ([#18554](https://github.com/QwenLM/qwen-code/pull/18554))
- 新增四个 DOM 测试，覆盖 artifacts 右侧面板标签页持久化、关闭恢复的空标签页及焦点恢复，无生产代码改动。 ([#17783](https://github.com/QwenLM/qwen-code/pull/17783))
- 开发者指南现在在初始设置和手动发布示例中使用 corepack pnpm install --frozen-lockfile，与 CI 保持一致。 ([#18525](https://github.com/QwenLM/qwen-code/pull/18525))

### Complete Change List (67 pull requests)

#### Features

- kubernetes: Enable a two-member Hosted Harness pool ([#18444](https://github.com/QwenLM/qwen-code/pull/18444)) by @doudouOUC
- serve: run the target's UserPromptSubmit on prompts from another session ([#18450](https://github.com/QwenLM/qwen-code/pull/18450)) by @qqqys
- web-shell: switch ManagedSessionsPage chat column onto shared ChatSurface (slice 3c.3) ([#18376](https://github.com/QwenLM/qwen-code/pull/18376)) by @wenshao
- web-shell: redesign archived conversations with search, filtering, sorting, and pagination ([#18338](https://github.com/QwenLM/qwen-code/pull/18338)) by @callmeYe
- cli: discover models during custom provider setup ([#17692](https://github.com/QwenLM/qwen-code/pull/17692)) by @deggs7
- memory: preserve workspace memory across task worktrees ([#18230](https://github.com/QwenLM/qwen-code/pull/18230)) by @callmeYe
- web-shell: switch ChatPane onto shared ChatSurface (slice 4) ([#18476](https://github.com/QwenLM/qwen-code/pull/18476)) by @wenshao
- verify-pr: preflight execution approvals ([#18064](https://github.com/QwenLM/qwen-code/pull/18064)) by @wenshao
- web-shell: switch App main chat column onto shared ChatSurface (slice 2f.3) ([#18505](https://github.com/QwenLM/qwen-code/pull/18505)) by @wenshao
- core,cli: add ledger-backed session census and daemon session-end usage persistence ([#18411](https://github.com/QwenLM/qwen-code/pull/18411)) by @wenshao
- web-shell: surface and control session scheduled tasks in-session ([#18112](https://github.com/QwenLM/qwen-code/pull/18112)) by @wenshao
- web-shell: add capability-gated usage stats and context usage parity on Managed sessions (slice 5) ([#18518](https://github.com/QwenLM/qwen-code/pull/18518)) by @wenshao
- managed-agent: Share the Runtime Broker HTTP listener ([#18497](https://github.com/QwenLM/qwen-code/pull/18497)) by @doudouOUC
- generated-ui: teach cards to copy and download their results ([#18510](https://github.com/QwenLM/qwen-code/pull/18510)) by @qqqys
- web-shell: pause task creation and show an overload strip in the sidebar ([#18054](https://github.com/QwenLM/qwen-code/pull/18054)) by @wenshao
- web-shell: add chat-core AST boundary guard and decouple 16 managed-host leaf daemon imports (slice 6a) ([#18532](https://github.com/QwenLM/qwen-code/pull/18532)) by @wenshao
- autofix-pr: support --watch and scheduled in-place co-driving ([#18521](https://github.com/QwenLM/qwen-code/pull/18521)) by @wenshao
- cli: Push an ingested Turn's events from the Harness ([#18519](https://github.com/QwenLM/qwen-code/pull/18519)) by @doudouOUC
- managed-agent: Hand a fresh Turn's event delivery to the Harness ([#18557](https://github.com/QwenLM/qwen-code/pull/18557)) by @doudouOUC
- managed-agent: Wake MySQL session resource GC via RocketMQ ([#18559](https://github.com/QwenLM/qwen-code/pull/18559)) by @doudouOUC
- verify-pr: add host capability probes and per-round VM staging ([#18552](https://github.com/QwenLM/qwen-code/pull/18552)) by @wenshao
- web-shell: decouple ChatEditor daemon toolbar and upload imports (slice 6b) ([#18543](https://github.com/QwenLM/qwen-code/pull/18543)) by @wenshao

#### Bug Fixes

- managed-agent: Restore Action parking across Harness replacement ([#18453](https://github.com/QwenLM/qwen-code/pull/18453)) by @doudouOUC
- managed-agent: admit session skills on external Workspace creation ([#18099](https://github.com/QwenLM/qwen-code/pull/18099)) by @yiliang114
- managed-agent: Resume Managed Turns after Broker failover ([#18455](https://github.com/QwenLM/qwen-code/pull/18455)) by @doudouOUC
- ci: bypass host proxy env vars in apt mirror probe ([#18467](https://github.com/QwenLM/qwen-code/pull/18467)) by @wenshao
- ci: honor the runner apt mirror for sandbox builds ([#18462](https://github.com/QwenLM/qwen-code/pull/18462)) by @yiliang114
- release: reconcile workflow-owned failure issues ([#18432](https://github.com/QwenLM/qwen-code/pull/18432)) by @yiliang114
- managed-agent: Recover interrupted Broker polls after failover ([#18463](https://github.com/QwenLM/qwen-code/pull/18463)) by @doudouOUC
- ci: re-pin the RHEL 10 rpm build root to the current stream10 digest ([#18473](https://github.com/QwenLM/qwen-code/pull/18473)) by @yiliang114
- cli: preserve archive coordinator prefix without sidecars ([#18454](https://github.com/QwenLM/qwen-code/pull/18454)) by @wenshao
- ci: provision the managed OSS MySQL test database ([#18479](https://github.com/QwenLM/qwen-code/pull/18479)) by @yiliang114
- ci: create the SDK GitHub release with the CI bot PAT ([#18496](https://github.com/QwenLM/qwen-code/pull/18496)) by @yiliang114
- core: point at the JSON error when a tool arg arrives as broken text ([#18481](https://github.com/QwenLM/qwen-code/pull/18481)) by @qqqys
- web-shell: prevent nested scrolling in the narrow model picker ([#18441](https://github.com/QwenLM/qwen-code/pull/18441)) by @callmeYe
- web-shell: preserve unsent drafts before host replacement ([#18516](https://github.com/QwenLM/qwen-code/pull/18516)) by @callmeYe
- verify-pr: harden round-input byte and connection handoff ([#18400](https://github.com/QwenLM/qwen-code/pull/18400)) by @wenshao
- core: stop worktree snapshot capture from freezing the daemon event loop ([#18494](https://github.com/QwenLM/qwen-code/pull/18494)) by @yiliang114
- triage: prepend or normalize stage marker in triage-publish ([#18533](https://github.com/QwenLM/qwen-code/pull/18533)) by @wenshao
- serve: fail closed on unreadable worktree sidecars during session deletion ([#18535](https://github.com/QwenLM/qwen-code/pull/18535)) by @wenshao
- autofix-pr: harden tracked-state guard, watch consent, and in-place skill rules ([#18546](https://github.com/QwenLM/qwen-code/pull/18546)) by @wenshao
- ci: fail closed on authority-surface PRs and ambient credential probes ([#18370](https://github.com/QwenLM/qwen-code/pull/18370)) by @wenshao
- ci: grant the failure resolver pull-requests read ([#18538](https://github.com/QwenLM/qwen-code/pull/18538)) by @yiliang114
- web-shell: surface branch sourceWarnings even when the follow-up switch fails or aborts ([#18555](https://github.com/QwenLM/qwen-code/pull/18555)) by @yiliang114
- web-shell: open the artifact library on the list, not a preselected preview ([#18517](https://github.com/QwenLM/qwen-code/pull/18517)) by @yiliang114
- ci: keep fork-PR reviews off the unreachable canary endpoint ([#18579](https://github.com/QwenLM/qwen-code/pull/18579)) by @wenshao
- core: ask DashScope to stream tool-call arguments ([#18528](https://github.com/QwenLM/qwen-code/pull/18528)) by @qqqys

#### Performance

- daemon: Defer prompt ledger reads until after pagination ([#18452](https://github.com/QwenLM/qwen-code/pull/18452)) by @callmeYe
- managed-agent: Avoid replay floor full-table scans ([#18506](https://github.com/QwenLM/qwen-code/pull/18506)) by @doudouOUC
- core: persist prompt-time sidecar, bound cold scans, and extend transcript index incrementally ([#18480](https://github.com/QwenLM/qwen-code/pull/18480)) by @wenshao

#### Documentation

- web-shell: mark shared input history design merged (#18120) ([#18424](https://github.com/QwenLM/qwen-code/pull/18424)) by @wenshao
- cli: record worktree retention merge status ([#18447](https://github.com/QwenLM/qwen-code/pull/18447)) by @wenshao
- managed-agent: Propose Harness event ingest and add its Store route ([#18509](https://github.com/QwenLM/qwen-code/pull/18509)) by @doudouOUC
- design: mark daemon overload sidebar indicator as implemented ([#18554](https://github.com/QwenLM/qwen-code/pull/18554)) by @wenshao
- align developer guide installs with the pnpm lockfile ([#18525](https://github.com/QwenLM/qwen-code/pull/18525)) by @jadelike-wine
- verify-pr: add destructive-diff adversarial protocol, top-level review capture, and mechanical publish guard ([#18549](https://github.com/QwenLM/qwen-code/pull/18549)) by @wenshao
- managed-agent: Design Harness pull for released Sessions (P1) ([#18561](https://github.com/QwenLM/qwen-code/pull/18561)) by @doudouOUC

#### Internal Changes

- ci: retire the main-CI failure backlog and land the fixes behind it ([#18458](https://github.com/QwenLM/qwen-code/pull/18458)) by @yiliang114
- refactor(managed-agent): extract child session admission ([#18468](https://github.com/QwenLM/qwen-code/pull/18468)) by @yiliang114
- chore(web-shell): drop texts for removed loop stop causes ([#18512](https://github.com/QwenLM/qwen-code/pull/18512)) by @qqqys
- ci(web-shell): isolate browser smoke in a loopback-only netns on self-hosted runners ([#18547](https://github.com/QwenLM/qwen-code/pull/18547)) by @wenshao
- ci(lint): share the content-verified pnpm store across runs ([#18548](https://github.com/QwenLM/qwen-code/pull/18548)) by @wenshao
- test(verify-pr): close #18064 deferred recipe-screen and test-isolation follow-ups ([#18539](https://github.com/QwenLM/qwen-code/pull/18539)) by @wenshao
- test(web-shell): account for the usage chip's stats read in managed diagnostics E2E ([#18577](https://github.com/QwenLM/qwen-code/pull/18577)) by @wenshao
- test(integration): keep the distribution process observer off the PTY loop (#18567) ([#18568](https://github.com/QwenLM/qwen-code/pull/18568)) by @yiliang114
- test(web-shell): harden artifacts right-panel entry test coverage ([#17783](https://github.com/QwenLM/qwen-code/pull/17783)) by @wenshao
- test(core): freeze the keyframe timeout clock ([#18573](https://github.com/QwenLM/qwen-code/pull/18573)) by @LyleLiu666

### New Contributors

- @LyleLiu666 made their first contribution in [#18573](https://github.com/QwenLM/qwen-code/pull/18573)
- @jadelike-wine made their first contribution in [#18525](https://github.com/QwenLM/qwen-code/pull/18525)

**Full Changelog**: https://github.com/QwenLM/qwen-code/compare/v0.28.7...v0.29.0

## [0.28.7](https://github.com/QwenLM/qwen-code/releases/tag/v0.28.7) - 2026-11-26

### Highlights

- Qwen Code CLI is now available on the Harness kernel, with usage statistics off by default unless privacy.usageStatisticsEnabled is true. ([#18351](https://github.com/QwenLM/qwen-code/pull/18351))
- Repeated-tool-call rejections now explain the cause and suggest /compress or /clear to recover, across TUI, headless, and daemon sessions. ([#18317](https://github.com/QwenLM/qwen-code/pull/18317))
- Web Shell applies the selected thinking level at session startup, so the first prompt uses it without a second request. ([#18326](https://github.com/QwenLM/qwen-code/pull/18326))
- The interactive CLI saves reasoning effort and context window per model and restores them on model switch or relaunch. ([#18316](https://github.com/QwenLM/qwen-code/pull/18316))
- Worktree snapshots are retained per workspace by a configurable count and restored on reopen; worktree.maxRetained set to zero disables sweeping. ([#18009](https://github.com/QwenLM/qwen-code/pull/18009))
- Managed Web Terminal tickets are stored in SQL, so any control-plane instance can serve the WebSocket upgrade while keeping single-use and cluster-wide caps. ([#18426](https://github.com/QwenLM/qwen-code/pull/18426))

### Breaking Changes

- Qwen Code no longer detects model loops or caps tool calls; tool results and errors now reach the model unchanged on all surfaces. ([#18418](https://github.com/QwenLM/qwen-code/pull/18418)) by @qqqys
  - Qwen Code 不再检测模型循环或限制工具调用次数，工具结果和错误在所有界面原样传给模型。

### Qwen Code CLI and Mods

New Qwen Code CLI package on the Harness kernel, plus compatibility for Claude Code mods and simplified tool-call handling.

- Adds the Qwen Code CLI product package on the Harness kernel, with usage statistics off by default unless privacy.usageStatisticsEnabled is set to true. ([#18351](https://github.com/QwenLM/qwen-code/pull/18351))
- Mods written for Claude Code 2.1.332 now load in Qwen Code, registering their commands and drawing their band, with new hook names skipped via a one-line diagnostic. ([#18435](https://github.com/QwenLM/qwen-code/pull/18435))

### Session Recovery and Takeover

Improves how sessions, leases, and hosted Harness instances hand off and recover across control planes.

- Lets clean idle suspensions and Action parks release their Session placement so another healthy Harness can take over before the old writer lease expires. ([#18404](https://github.com/QwenLM/qwen-code/pull/18404))
- managed-agent: Reattach Hosted Harness sessions across control planes ([#18433](https://github.com/QwenLM/qwen-code/pull/18433))
- Hosted Harness takeovers now end the released writer's lease in the same transaction, letting another pool member take over sooner. ([#18443](https://github.com/QwenLM/qwen-code/pull/18443))
- Managed Agent recovery and single-Session views now read committed Harness status across replicas, with authenticated access and input blocked during active Turns. ([#18440](https://github.com/QwenLM/qwen-code/pull/18440))
- Added seven Hosted Harness process cases covering Action parking wake scenarios and widened parked-seal Prompt ID fields to 128 characters. ([#18419](https://github.com/QwenLM/qwen-code/pull/18419))
- Added MySQL regression tests with two real Harness processes verifying that a second Harness takes over a parked public Shell Action and the tool runs exactly once. ([#18410](https://github.com/QwenLM/qwen-code/pull/18410))

### Multi-Instance Event and Ticket Sync

Lets control-plane replicas share session events and Web Terminal tickets promptly and reliably.

- Managed Web Terminal tickets are now stored in SQL, letting any control-plane instance serve the WebSocket upgrade while keeping single-use and cluster-wide ticket caps. ([#18426](https://github.com/QwenLM/qwen-code/pull/18426))
- Session event streams now pick up events committed by other control-plane instances within a few hundred milliseconds instead of waiting for the 5-second store re-read. ([#18431](https://github.com/QwenLM/qwen-code/pull/18431))

### Web Shell UI and Settings

Refines Web Shell settings, drafts, suggestions, and workspace management for a smoother experience.

- Web Shell adds a Settings → UI switch, on by default, to make arrow-key prompt history optional; Ctrl+R still opens history search. ([#18399](https://github.com/QwenLM/qwen-code/pull/18399))
- Web Shell now sends follow-up suggestions only when explicitly accepted, so attachments no longer include unadded suggested text. ([#18437](https://github.com/QwenLM/qwen-code/pull/18437))
- Web Shell drafts now preserve custom inline chip positions across reloads and session switches, restoring chips instead of showing raw serialized references. ([#18398](https://github.com/QwenLM/qwen-code/pull/18398))
- Every locally trusted workspace in the Web Shell sidebar now has its own management menu for MCP, Skills, Extensions, Channels and Settings, plus a Trust action for untrusted ones. ([#18140](https://github.com/QwenLM/qwen-code/pull/18140))
- Web Shell now applies the selected thinking level during session startup on hosts that support startup configuration, so the first prompt uses it without a second request. ([#18326](https://github.com/QwenLM/qwen-code/pull/18326))

### Model and Prompt Behavior

Improves how model requests, permission modes, and per-model settings are handled and persisted.

- Appends the effective permission mode to model requests only when it changes, preserving the cacheable prompt prefix and persisting snapshots across resume and compaction. ([#18257](https://github.com/QwenLM/qwen-code/pull/18257))
- The interactive CLI now saves reasoning effort and context window per model and restores them on model switch or relaunch. ([#18316](https://github.com/QwenLM/qwen-code/pull/18316))
- core: explain how to recover from a repeated-tool-call rejection ([#18317](https://github.com/QwenLM/qwen-code/pull/18317))

### Desktop and Worktree Management

Enhances desktop Git status display and adds configurable worktree snapshot retention.

- Fixes missing compact Git status severity badges in the desktop toolbar and adds width-aware progressive disclosure for Git branch indicators and status bar typography. ([#18359](https://github.com/QwenLM/qwen-code/pull/18359))
- Worktree snapshots are now retained per workspace by a configurable count and restored on reopen; worktree.maxRetained set to zero disables automatic sweeping. ([#18009](https://github.com/QwenLM/qwen-code/pull/18009))

### Daemon and Localization Fixes

Fixes daemon admission under IO load and corrects Russian localization across the Web Shell.

- The daemon's load-based admission gate now also checks event-loop lag, so IO storms no longer block new child spawns while CPUs are idle. ([#18420](https://github.com/QwenLM/qwen-code/pull/18420))
- Fixes Russian plural forms for extension and MCP server counts and quota durations, uses singular capability names, and updates six Russian Web Shell settings descriptions. ([#18320](https://github.com/QwenLM/qwen-code/pull/18320))

### Release and CI Reliability

Speeds up release preparation and stabilizes CI test fixtures and export budgets.

- Release preparation now uses a shallow single-commit checkout and fetches only version tags, avoiding full history clones on every release run. ([#18373](https://github.com/QwenLM/qwen-code/pull/18373))
- The document export renderer byte budget is re-tracked to the latest CI measurement, and Docker integration cleanup no longer fails when its helper script was not checked out. ([#18456](https://github.com/QwenLM/qwen-code/pull/18456))
- Updates verify-pr lifecycle test fixtures to use reaped child PIDs, fixing a flaky Linux unit test failure in the finalize end-to-end case. ([#18393](https://github.com/QwenLM/qwen-code/pull/18393))

### Other Changes

- serve: branch from nested workspace worktrees ([#18232](https://github.com/QwenLM/qwen-code/pull/18232))
- Updated the English and Chinese Action parking coverage designs to record merged stages, implemented Shell lanes, passing Linux/MySQL runs, and remaining CI evidence. ([#18414](https://github.com/QwenLM/qwen-code/pull/18414))

### 中文摘要

#### 亮点

- Qwen Code CLI 现已在 Harness 内核上提供，默认关闭使用统计，除非将 privacy.usageStatisticsEnabled 设为 true。 ([#18351](https://github.com/QwenLM/qwen-code/pull/18351))
- 重复工具调用被拒时，错误信息会说明原因并建议使用 /compress 或 /clear 恢复，覆盖 TUI、无头模式和守护进程会话。 ([#18317](https://github.com/QwenLM/qwen-code/pull/18317))
- Web Shell 在会话启动时应用所选思考级别，首个提示无需二次请求即可生效。 ([#18326](https://github.com/QwenLM/qwen-code/pull/18326))
- 交互式 CLI 按模型保存 reasoning effort 和上下文窗口大小，并在切换模型或重新启动时恢复。 ([#18316](https://github.com/QwenLM/qwen-code/pull/18316))
- 工作树快照按工作区按数量保留并在重新打开时恢复；worktree.maxRetained 设为零可关闭自动清理。 ([#18009](https://github.com/QwenLM/qwen-code/pull/18009))
- Managed Web Terminal 票据存储于 SQL，任意控制平面实例均可处理 WebSocket 升级，同时保留一次性使用和集群级上限。 ([#18426](https://github.com/QwenLM/qwen-code/pull/18426))

#### Qwen Code CLI 与 Mods

在 Harness 内核上新增 Qwen Code CLI 产品包，兼容 Claude Code Mods，并简化工具调用处理。

- 在 Harness 内核上新增 Qwen Code CLI 产品包，默认关闭使用统计，除非将 privacy.usageStatisticsEnabled 设为 true。 ([#18351](https://github.com/QwenLM/qwen-code/pull/18351))
- 为 Claude Code 2.1.332 编写的 Mods 现在可在 Qwen Code 中加载、注册命令并绘制其 band，新钩子名称会以单行诊断跳过。 ([#18435](https://github.com/QwenLM/qwen-code/pull/18435))

#### 会话恢复与接管

改进会话、租约和托管 Harness 实例在控制平面之间的交接与恢复。

- 允许干净的空闲挂起和 Action 停驻释放其 Session 放置，使其他健康的 Harness 能在旧写入租约到期前接管。 ([#18404](https://github.com/QwenLM/qwen-code/pull/18404))
- 附件缓存为空的控制平面现在可在常驻会话冲突后重新附加到现有 Hosted Harness 会话，并将其复用于首个 Turn 和审批。 ([#18433](https://github.com/QwenLM/qwen-code/pull/18433))
- Hosted Harness 接管时会在同一事务中结束已释放写入者的租约，使其他池成员能更早接管。 ([#18443](https://github.com/QwenLM/qwen-code/pull/18443))
- Managed Agent 的恢复视图和单会话视图现在可跨副本读取已提交的 Harness 状态，访问需认证，活跃 Turn 期间会阻止新输入。 ([#18440](https://github.com/QwenLM/qwen-code/pull/18440))
- 新增七个 Hosted Harness 进程用例覆盖 Action parking 唤醒场景，并将停放封存 Prompt ID 字段扩展至 128 字符。 ([#18419](https://github.com/QwenLM/qwen-code/pull/18419))
- 新增使用两个真实 Harness 进程的 MySQL 回归测试，验证第二个 Harness 接管已停放的公共 Shell Action，且工具仅执行一次。 ([#18410](https://github.com/QwenLM/qwen-code/pull/18410))

#### 多实例事件与票据同步

让控制平面副本之间及时可靠地共享会话事件和 Web Terminal 票据。

- Managed Web Terminal 票据现存储于 SQL，任意控制平面实例均可处理 WebSocket 升级，同时保留一次性使用和集群级票据上限。 ([#18426](https://github.com/QwenLM/qwen-code/pull/18426))
- 会话事件流现在可在数百毫秒内获取其他控制平面实例提交的事件，而无需等待 5 秒的存储重读。 ([#18431](https://github.com/QwenLM/qwen-code/pull/18431))

#### Web Shell 界面与设置

优化 Web Shell 的设置、草稿、建议和工作区管理，带来更顺畅的体验。

- Web Shell 在 Settings → UI 新增开关（默认开启），可关闭方向键调出历史提示；Ctrl+R 仍可搜索历史。 ([#18399](https://github.com/QwenLM/qwen-code/pull/18399))
- Web Shell 仅在明确接受时才发送后续建议，附件提交不再夹带用户未添加的建议文本。 ([#18437](https://github.com/QwenLM/qwen-code/pull/18437))
- Web Shell 草稿现在在刷新和切换会话后保留自定义内联 chip 的位置，恢复 chip 而非显示原始序列化引用。 ([#18398](https://github.com/QwenLM/qwen-code/pull/18398))
- Web Shell 侧边栏中每个本地受信工作区现可管理 MCP、Skills、Extensions、Channels 和 Settings，未受信工作区可直接执行 Trust。 ([#18140](https://github.com/QwenLM/qwen-code/pull/18140))
- 在支持启动配置的主机上，Web Shell 现在会在会话启动时应用所选的思考级别，使首个提示无需二次请求即可生效。 ([#18326](https://github.com/QwenLM/qwen-code/pull/18326))

#### 模型与提示行为

改进模型请求、权限模式以及按模型设置的保存与处理方式。

- 仅在权限模式变化时向模型请求追加有效权限模式，保留可缓存的提示前缀，并在恢复和压缩过程中持久化快照。 ([#18257](https://github.com/QwenLM/qwen-code/pull/18257))
- 交互式 CLI 现按模型保存 reasoning effort 和上下文窗口大小，并在切换模型或重新启动时恢复。 ([#18316](https://github.com/QwenLM/qwen-code/pull/18316))
- 当服务商因重复工具调用拒绝请求时，错误信息现在会说明原因并建议使用 /compress 或 /clear 恢复，覆盖 TUI、无头模式和守护进程会话。 ([#18317](https://github.com/QwenLM/qwen-code/pull/18317))

#### 桌面与工作树管理

增强桌面 Git 状态显示，并新增可配置的工作树快照保留。

- 修复桌面工具栏中紧凑 Git 状态严重性徽章缺失的问题，并为 Git 分支指示器和状态栏排版增加随宽度变化的渐进式显示。 ([#18359](https://github.com/QwenLM/qwen-code/pull/18359))
- 工作树快照现按工作区按数量保留并在重新打开时恢复；worktree.maxRetained 设为零可关闭自动清理。 ([#18009](https://github.com/QwenLM/qwen-code/pull/18009))

#### 守护进程与本地化修复

修复 IO 负载下的守护进程准入问题，并纠正 Web Shell 的俄语本地化。

- 守护进程的负载准入现在同时检查事件循环延迟，IO 高峰时 CPU 空闲也不再阻止启动新子进程。 ([#18420](https://github.com/QwenLM/qwen-code/pull/18420))
- 修复扩展和 MCP 服务器数量及配额时长的俄语复数形式，使用单数能力名称，并更新六条俄语 Web Shell 设置说明。 ([#18320](https://github.com/QwenLM/qwen-code/pull/18320))

#### 发布与 CI 可靠性

加快发布准备，并稳定 CI 测试夹具与导出预算。

- 发布准备现在使用浅层单提交检出并仅获取版本标签，避免每次发布运行都克隆完整历史。 ([#18373](https://github.com/QwenLM/qwen-code/pull/18373))
- 文档导出渲染器的字节预算已按最新 CI 测量更新，Docker 集成清理步骤在辅助脚本未检出时不再失败。 ([#18456](https://github.com/QwenLM/qwen-code/pull/18456))
- 更新 verify-pr 生命周期测试夹具以使用已回收的子进程 PID，修复 finalize 端到端用例中不稳定的 Linux 单元测试失败。 ([#18393](https://github.com/QwenLM/qwen-code/pull/18393))

#### 其他变更

- serve: branch from nested workspace worktrees ([#18232](https://github.com/QwenLM/qwen-code/pull/18232))
- 更新中英文 Action parking 覆盖设计文档，记录已合并阶段、已实现的 Shell 通道、通过的 Linux/MySQL 运行及剩余 CI 证据。 ([#18414](https://github.com/QwenLM/qwen-code/pull/18414))

### Complete Change List (27 pull requests)

#### Features

- qwen: add the Qwen Code CLI package on the Harness kernel ([#18351](https://github.com/QwenLM/qwen-code/pull/18351)) by @sorrycc
- managed-agent: Release and reclaim suspended Harness placements ([#18404](https://github.com/QwenLM/qwen-code/pull/18404)) by @doudouOUC
- managed-agent: Store terminal tickets in SQL ([#18426](https://github.com/QwenLM/qwen-code/pull/18426)) by @doudouOUC
- managed-agent: Wake event streams for other instances' commits ([#18431](https://github.com/QwenLM/qwen-code/pull/18431)) by @doudouOUC
- web-shell: make arrow-key prompt history optional ([#18399](https://github.com/QwenLM/qwen-code/pull/18399)) by @callmeYe
- cli: persist reasoning effort and context window per model ([#18316](https://github.com/QwenLM/qwen-code/pull/18316)) by @callmeYe
- cli: retain and restore worktree snapshots across workspaces ([#18009](https://github.com/QwenLM/qwen-code/pull/18009)) by @wenshao
- managed-agent: Read Harness recovery status across replicas ([#18440](https://github.com/QwenLM/qwen-code/pull/18440)) by @doudouOUC
- mods: load and draw Mods written for Claude Code 2.1.332 ([#18435](https://github.com/QwenLM/qwen-code/pull/18435)) by @qqqys

#### Bug Fixes

- core: explain how to recover from a repeated-tool-call rejection ([#18317](https://github.com/QwenLM/qwen-code/pull/18317)) by @qqqys
- web-shell: keep compact Git status badges visible and adapt status bar to width ([#18359](https://github.com/QwenLM/qwen-code/pull/18359)) by @callmeYe
- core: append effective permission context before model requests ([#18257](https://github.com/QwenLM/qwen-code/pull/18257)) by @callmeYe
- serve: branch from nested workspace worktrees ([#18232](https://github.com/QwenLM/qwen-code/pull/18232)) by @callmeYe
- i18n: correct Russian counts and settings descriptions ([#18320](https://github.com/QwenLM/qwen-code/pull/18320)) by @callmeYe
- web-shell: apply standalone reasoning at session startup ([#18326](https://github.com/QwenLM/qwen-code/pull/18326)) by @chiga0
- managed-agent: Reattach Hosted Harness sessions across control planes ([#18433](https://github.com/QwenLM/qwen-code/pull/18433)) by @doudouOUC
- managed-agent: Preserve wake prompt IDs across Action parking ([#18419](https://github.com/QwenLM/qwen-code/pull/18419)) by @doudouOUC
- managed-agent: End released writer leases on takeover ([#18443](https://github.com/QwenLM/qwen-code/pull/18443)) by @doudouOUC
- serve: Corroborate load-admission CPU signal with event-loop lag ([#18420](https://github.com/QwenLM/qwen-code/pull/18420)) by @wenshao
- web-shell: require explicit follow-up acceptance with attachments ([#18437](https://github.com/QwenLM/qwen-code/pull/18437)) by @callmeYe
- web-shell: restore custom inline tags in composer drafts ([#18398](https://github.com/QwenLM/qwen-code/pull/18398)) by @callmeYe
- web-templates: re-track export renderer budget and guard Docker cleanup ([#18456](https://github.com/QwenLM/qwen-code/pull/18456)) by @yiliang114

#### Performance

- release: shallow-checkout prepare job and fetch version tags without trees ([#18373](https://github.com/QwenLM/qwen-code/pull/18373)) by @yiliang114

#### Documentation

- managed-agent: Sync Action parking rollout status ([#18414](https://github.com/QwenLM/qwen-code/pull/18414)) by @doudouOUC
- web-shell: enable per-workspace management from sidebar menu and hover overview ([#18140](https://github.com/QwenLM/qwen-code/pull/18140)) by @wenshao

#### Internal Changes

- test(verify-pr): use reaped child PIDs for torn-down worker fixtures ([#18393](https://github.com/QwenLM/qwen-code/pull/18393)) by @wenshao
- test(managed-agent): Cover healthy pool handover for parked Actions ([#18410](https://github.com/QwenLM/qwen-code/pull/18410)) by @doudouOUC

**Full Changelog**: https://github.com/QwenLM/qwen-code/compare/v0.28.6...v0.28.7

## [0.28.6](https://github.com/QwenLM/qwen-code/releases/tag/v0.28.6) - 2026-11-26

### Highlights

- Managed sessions can now suspend while awaiting tool approvals, questions, or background work, and resume after Harness crashes via cold recovery. ([#17953](https://github.com/QwenLM/qwen-code/pull/17953), [#18115](https://github.com/QwenLM/qwen-code/pull/18115), [#18164](https://github.com/QwenLM/qwen-code/pull/18164), [#18166](https://github.com/QwenLM/qwen-code/pull/18166), [#18170](https://github.com/QwenLM/qwen-code/pull/18170), [#18187](https://github.com/QwenLM/qwen-code/pull/18187), [#18194](https://github.com/QwenLM/qwen-code/pull/18194), [#18224](https://github.com/QwenLM/qwen-code/pull/18224), [#18236](https://github.com/QwenLM/qwen-code/pull/18236), [#18303](https://github.com/QwenLM/qwen-code/pull/18303))
- Headless sessions and the Ink TUI now run on the event-bus kernel by default, with cancelled runs settling within 10 seconds. ([#18154](https://github.com/QwenLM/qwen-code/pull/18154), [#18213](https://github.com/QwenLM/qwen-code/pull/18213))
- New general.displayLanguage setting (off, zh-CN, en) shows translated replies and thoughts in Ink, OpenTUI, and Web Shell while keeping originals stored. ([#18175](https://github.com/QwenLM/qwen-code/pull/18175))
- Send no longer stops a running shell command; it moves to the background and keeps running, with the model receiving its id, output location, and status. ([#17926](https://github.com/QwenLM/qwen-code/pull/17926))
- Web Shell submits prompts with idempotency keys, silently retries transient failures twice, and shows a message-level resend indicator instead of a blocking banner. ([#18177](https://github.com/QwenLM/qwen-code/pull/18177))
- Generated UI cards gain ui.state view persistence plus ui.copy and ui.download, letting clicks copy text or download a small text file via Web Shell. ([#17922](https://github.com/QwenLM/qwen-code/pull/17922), [#18158](https://github.com/QwenLM/qwen-code/pull/18158))

### Breaking Changes

- Removes MessageRewriteMiddleware, the extra model call that rewrote ACP replies; reply and thought rewriting now goes through the hook-based route in Ink, OpenTUI, and Web Shell. ([#18156](https://github.com/QwenLM/qwen-code/pull/18156)) by @qqqys
  - 移除 MessageRewriteMiddleware 这一额外模型调用；回复和思考的重写现在通过 Ink、OpenTUI 和 Web Shell 中基于 hook 的路径实现。

### Managed session parking & recovery

Turns can now park while awaiting approvals, questions, or background work, and recover after Harness restarts or crashes.

- Moves managed-agent background capture into the worker so Harness restarts no longer lose output, and sessions with live background work can suspend safely. ([#17953](https://github.com/QwenLM/qwen-code/pull/17953))
- Idle hosted sessions can now suspend while a recoverable tool-approval Action awaits a decision, resuming on approval, cancel, or mode change. ([#18115](https://github.com/QwenLM/qwen-code/pull/18115))
- Action parking now reports why a waiting Turn stays resident, and parking and cold recovery share one set of Session-shape checks. ([#18157](https://github.com/QwenLM/qwen-code/pull/18157))
- Approval waits whose Prompt contains only images or attachments can now park and survive a Harness crash via cold recovery. ([#18164](https://github.com/QwenLM/qwen-code/pull/18164))
- Approval waits requested by extension command steps, such as Shell commands inside extensions, can now park while awaiting a decision. ([#18166](https://github.com/QwenLM/qwen-code/pull/18166))
- A wake-started Turn waiting on tool approval now resumes that approval wait on the next Harness after a crash, instead of being settled as an error. ([#18170](https://github.com/QwenLM/qwen-code/pull/18170))
- Tool approval waits can now park while a certified background hold covers the Session's background runs, instead of keeping the Session resident until the human decides. ([#18187](https://github.com/QwenLM/qwen-code/pull/18187))
- Turns started by wake inputs such as monitor notifications, automation runs, loop fires, or child results can now park while awaiting tool approval and resume when due. ([#18194](https://github.com/QwenLM/qwen-code/pull/18194))
- managed-agent: park channel and pr_event Turns' approval waits ([#18203](https://github.com/QwenLM/qwen-code/pull/18203))
- Child Session Turns can now park while awaiting tool approval or a question, and cold recovery resumes them instead of keeping the Session resident. ([#18224](https://github.com/QwenLM/qwen-code/pull/18224))
- Managed agents can now park Hooks and MCP Session approval waits instead of blocking, landing alongside the Harness-side MCP plan. ([#18236](https://github.com/QwenLM/qwen-code/pull/18236))
- Prevent the parked-MCP reclamation job from retiring the MCP owner of a Session whose seal parks a Turn awaiting an Action. ([#18234](https://github.com/QwenLM/qwen-code/pull/18234))
- Fixes Managed Agent recovery after a turn is cancelled before Harness admission by requesting session-level evidence and rechecking cleanup when permitted. ([#18132](https://github.com/QwenLM/qwen-code/pull/18132))
- managed-agent: advance a crashed wake Turn's await_action wait ([#18172](https://github.com/QwenLM/qwen-code/pull/18172))
- Unadmitted cancellations now settle with their owed runtime cleanup preserved for retry, so earlier settled turns' cleanup obligations remain available. ([#18212](https://github.com/QwenLM/qwen-code/pull/18212))
- Version-0 public Shell Sessions now park approval waits on both Shell lanes, and public Shell profiles admit Shell calls into saved plans. ([#18303](https://github.com/QwenLM/qwen-code/pull/18303))
- Managed sessions now use the shared question card, adding draft persistence, multi-line text, and submit-only blocking for a consistent chat experience. ([#18273](https://github.com/QwenLM/qwen-code/pull/18273))
- The instance metrics route now reports suspension counts, including clean suspensions, reverted attempts, eligibility failures, and cold opens. ([#18173](https://github.com/QwenLM/qwen-code/pull/18173))
- Adds English and Chinese design docs for widening Action parking coverage and confirming its pre-start checks. ([#18151](https://github.com/QwenLM/qwen-code/pull/18151))
- Corrects the Action parking design so MCP reclamation skipping parked owners is assigned to S6 rather than described as existing behavior. ([#18186](https://github.com/QwenLM/qwen-code/pull/18186))
- Documents the design and pre-start checks for parking tool approvals on Sessions with Hooks; no production code changes. ([#18218](https://github.com/QwenLM/qwen-code/pull/18218))
- Adds English and Chinese design docs for S8a Shell approval parking plus the two pre-start check tests, both passing. ([#18279](https://github.com/QwenLM/qwen-code/pull/18279))
- Adds real-process Action parking acceptance tests covering Allow, Deny, cancellation, approval-mode change, and expiry, including control plane restarts. ([#18276](https://github.com/QwenLM/qwen-code/pull/18276))
- Restored Workspace registration for Action parking acceptance and aligned approval validation with durable Hooks and MCP formats. ([#18353](https://github.com/QwenLM/qwen-code/pull/18353))

### Reasoning effort & model routing

Adds xhigh effort for Gemini 4 models, automatic Kimi K3 effort inference, and fixes for Gemini and DashScope request schemas.

- Gemini 4 Neon and Hydrogen models now support xhigh reasoning effort (default high) across Gemini and Vertex routes, including dated, preview, and suffixed aliases. ([#18121](https://github.com/QwenLM/qwen-code/pull/18121))
- Kimi K3 models on custom OpenAI-compatible gateways now infer low/high/max reasoning effort with max as default and mandatory thinking, without per-route declarations. ([#18095](https://github.com/QwenLM/qwen-code/pull/18095))
- Moves text out of Gemini functionResponse nested parts into the tool response payload, omitting empty parts, so Gemini requests stay schema-valid. ([#18220](https://github.com/QwenLM/qwen-code/pull/18220))
- DashScope tool schemas now send omitted additionalProperties as true at object levels with declared properties, while explicit false stays closed. ([#18256](https://github.com/QwenLM/qwen-code/pull/18256))
- Fixes compression deadlocks in long reasoning sessions by stripping unsigned reasoning blocks and retrying with reduced input when output is truncated. ([#18209](https://github.com/QwenLM/qwen-code/pull/18209))
- Streams that stall mid tool-call arguments now get a single retry instead of repeated replays, and the error explains the likely provider behavior. ([#18242](https://github.com/QwenLM/qwen-code/pull/18242))
- ACP sessions can opt in to replaying retryable transport cuts after reasoning and tool calls, and errors now retain their underlying cause. ([#18228](https://github.com/QwenLM/qwen-code/pull/18228))
- Context overflow errors worded as "is longer than the model's context length" are now recognized, triggering automatic compaction instead of failing. ([#18176](https://github.com/QwenLM/qwen-code/pull/18176))

### Web Shell & chat UI

Improves composer reliability, settings, history, and mobile layout across the shared chat surface.

- Web Shell now submits prompts with idempotency keys, silently retries transient failures twice, and shows a message-level resend indicator instead of a blocking banner. ([#18177](https://github.com/QwenLM/qwen-code/pull/18177))
- Generated UI cards gain ui.copy and ui.download, letting a click copy text or download a small text file via Web Shell. ([#18158](https://github.com/QwenLM/qwen-code/pull/18158))
- Generated UI cards can now persist view state via ui.state, with model guidance on restoring and saving values and acceptance tests measuring the result. ([#17922](https://github.com/QwenLM/qwen-code/pull/17922))
- The touch composer editing bar now stays on one compact row across phones and iPads while keeping all six editing controls. ([#18126](https://github.com/QwenLM/qwen-code/pull/18126))
- Narrow touch-session rows now wrap status metadata instead of covering it, keeping the More hit area clear and closing hover details while menus are open. ([#18092](https://github.com/QwenLM/qwen-code/pull/18092))
- Prevents Safari on iOS from zooming the page when focusing text inputs, textareas, editable content, and the composer, including inputs inside portaled dialogs. ([#17938](https://github.com/QwenLM/qwen-code/pull/17938))
- The floating environment panel in Web Shell now stops above a pending question and scrolls internally, updating its height on resize and returning to normal once answered. ([#18013](https://github.com/QwenLM/qwen-code/pull/18013))
- Clicking a single-task composer chip again now collapses its task detail, while multi-task chips still open their list and row selection switches tasks. ([#18128](https://github.com/QwenLM/qwen-code/pull/18128))
- Fix embedded Web Shell approval buttons losing theme colors, borders, and padding when a late scoped button reset loads. ([#18243](https://github.com/QwenLM/qwen-code/pull/18243))
- The Web Shell settings panel now shows a Not set badge for unset boolean settings, and the first click writes the schema's unsetToggleValue when present. ([#18301](https://github.com/QwenLM/qwen-code/pull/18301))
- Web Shell now stores composer prompt and shell command history on the local daemon per workspace, so desktop and mobile clients share history. ([#18120](https://github.com/QwenLM/qwen-code/pull/18120))
- Show short Skill names in the slash menu and /skills list, and highlight the owning Extension in the details tooltip. ([#18227](https://github.com/QwenLM/qwen-code/pull/18227))
- Skips redundant root scope guards in Web Shell CSS, cutting median click-to-visible history from 1,308 ms to 815 ms. ([#18223](https://github.com/QwenLM/qwen-code/pull/18223))
- web-shell: scope library CSS with native @scope and remove :has() subtree wildcards ([#18239](https://github.com/QwenLM/qwen-code/pull/18239))
- Coalesce transcript bottom-follow into one resize observer after layout, skipping redundant scroll writes when already at the bottom. ([#18180](https://github.com/QwenLM/qwen-code/pull/18180))
- The shared chat surface can now render and operate a live Managed session, with host integrations defaulting to off when no daemon context is present. ([#18246](https://github.com/QwenLM/qwen-code/pull/18246))
- web-shell: add pure Managed SessionChatController adapter core (slice 3a) ([#18117](https://github.com/QwenLM/qwen-code/pull/18117))
- web-shell: bind Managed provider to SessionChatController (slice 3b) ([#18205](https://github.com/QwenLM/qwen-code/pull/18205))
- Adds older-history pagination state to the chat controllers and scopes ChatSurface cancel errors to the owning session and active turn. ([#18091](https://github.com/QwenLM/qwen-code/pull/18091))

### Hooks & permissions

Refines hook lifecycle, stop behavior, permission rules, and warning surfacing.

- A Stop or SubagentStop hook returning continue: false now ends the turn, and stopReason text is shown to users in terminal, headless, and ACP sessions. ([#18229](https://github.com/QwenLM/qwen-code/pull/18229))
- PermissionRequest hooks that allow a tool call can now return updatedPermissions rules, applied like Always allow in the terminal UI and ACP sessions. ([#18237](https://github.com/QwenLM/qwen-code/pull/18237))
- UserPromptSubmit hooks now run once per fresh user message, skipping tool-result requests, retries, and automated prompts to cut latency and stray context. ([#18266](https://github.com/QwenLM/qwen-code/pull/18266))
- Hooks that cannot run as written now surface warnings at session start, in headless stderr, and after /hooks reloads, identifying source, event, and position. ([#18299](https://github.com/QwenLM/qwen-code/pull/18299))
- A tool hook returning continue: false now ends the turn, keeping batch results in the conversation and showing the stop reason to the user. ([#18345](https://github.com/QwenLM/qwen-code/pull/18345))

### Agent runtime & kernel

Moves headless and Ink sessions onto the event-bus kernel and improves tool execution, cancellation, and load handling.

- Headless sessions (-p, stream-json, SDK) now run on the event-bus kernel by default, with an opt-out setting and env var; cancelled runs settle within 10 seconds. ([#18154](https://github.com/QwenLM/qwen-code/pull/18154))
- The Ink TUI now runs the shared agent loop on the event-bus kernel by default, with Esc-cancelled turns settling within 10 seconds. ([#18213](https://github.com/QwenLM/qwen-code/pull/18213))
- Send now no longer stops a running shell command: it moves to the background and keeps running, and the model receives the background id, output location, and status. ([#17926](https://github.com/QwenLM/qwen-code/pull/17926))
- cli: refuse new sessions under sustained host load ([#18052](https://github.com/QwenLM/qwen-code/pull/18052))
- Grep now prefers a healthy system rg on PATH and falls back to the bundled binary, avoiding slow first launches on macOS; useBuiltinRipgrep false still means system-only. ([#17698](https://github.com/QwenLM/qwen-code/pull/17698))
- Very large session transcripts now stay openable across daemon load and replay, with the streaming file limit raised to 1 GiB and new memory guards. ([#18111](https://github.com/QwenLM/qwen-code/pull/18111))
- Archiving a session now blocks stale recorders from recreating its live transcript or title, while newly loaded recorders resume normally. ([#18012](https://github.com/QwenLM/qwen-code/pull/18012))
- Deleting a live workspace session now waits for the recorder to flush and close, preserving files on timeout while other sessions keep running. ([#17707](https://github.com/QwenLM/qwen-code/pull/17707))
- Token usage in the daemon dashboard and /stats now comes from the per-request usage ledger, attributing usage to the day each response occurred. ([#17902](https://github.com/QwenLM/qwen-code/pull/17902))
- MCP approvals now persist after a session changes directory, so approved servers no longer appear disconnected or require re-approval. ([#18262](https://github.com/QwenLM/qwen-code/pull/18262))
- The Java SDK now allows lifecycle v2 requests for the Hosted Workspace files profile when the Harness advertises hosted-workspace-files/1. ([#18268](https://github.com/QwenLM/qwen-code/pull/18268))
- Managed Agent Runtime Broker now discovers providers using the application class loader, fixing provider lookup from threads that cannot see application providers. ([#18125](https://github.com/QwenLM/qwen-code/pull/18125))
- Clear all high and critical production dependency audit findings, including direct package bumps and workspace overrides for transitive advisories. ([#18075](https://github.com/QwenLM/qwen-code/pull/18075))

### Prompt & context efficiency

Reduces prompt size, speeds up transcript loading, and improves compaction behavior.

- Shortens the inline memory policy and first-request prompts, omits empty memory catalogs in fresh sessions, and trims repeated tool examples to cut prompt size. ([#17789](https://github.com/QwenLM/qwen-code/pull/17789))
- Session creation no longer loads saved workflow snapshots or recovers interrupted workflows until workflow history is requested, removing 30 snapshot reads with 30 saved runs. ([#17896](https://github.com/QwenLM/qwen-code/pull/17896))
- After Summary compaction, a runtime hint now points the model to the local transcript for older details, without adding a new tool or retaining more history. ([#18018](https://github.com/QwenLM/qwen-code/pull/18018))
- The daemon now builds transcript catalog summaries from single bounded reads and loads Goal metadata only for the selected page, speeding up the sidebar's first page. ([#18146](https://github.com/QwenLM/qwen-code/pull/18146))
- Serve now pins Skills and extensions for the duration of a prompt turn and refreshes them on the next prompt in the same session. ([#18179](https://github.com/QwenLM/qwen-code/pull/18179))
- Corrects two misleading comments and test titles in the managed DingTalk witness tests; no assertions, fixtures, or production code change. ([#18046](https://github.com/QwenLM/qwen-code/pull/18046))
- Aligns transcript history documentation with the implemented live-flush barrier and in-process liveness check, clarifying the security boundary in English and Chinese. ([#18094](https://github.com/QwenLM/qwen-code/pull/18094))

### PR review & CI security

Adds hardware-isolated execution for PR verification and hardens CI credentials and workflows.

- verify-pr now runs hardware-isolated microVM rounds end to end, with per-round token issuance and revocation, model proxy enforcement, and fail-closed teardown. ([#18221](https://github.com/QwenLM/qwen-code/pull/18221))
- NIC-less /verify-pr microVMs can now receive per-round source inputs, call the host model proxy with an ephemeral token, and stream artifacts back. ([#18277](https://github.com/QwenLM/qwen-code/pull/18277))
- PR reviews can now execute inside hardware-isolated local microVMs over a framed Unix socket/vsock bridge without host directory mounts, with fail-closed fallback. ([#18280](https://github.com/QwenLM/qwen-code/pull/18280))
- PR review code execution now uses tiered, trust-aware sandboxing with mandatory escalation for high-risk changes, while existing sandbox modes stay compatible. ([#18226](https://github.com/QwenLM/qwen-code/pull/18226))
- Adds tiered hardware-isolated execution design for /verify-pr, classifying PRs by author trust and risk and blocking publication unless host execution is verified. ([#18181](https://github.com/QwenLM/qwen-code/pull/18181))
- Fork PR code and forged approval markers can no longer reach CI credentials or trigger automatic approvals in review and triage pipelines. ([#18270](https://github.com/QwenLM/qwen-code/pull/18270))
- Make the main failure reporter work without its bot PAT and stop test fixtures from spinning the provider reconnect loop. ([#18238](https://github.com/QwenLM/qwen-code/pull/18238))
- triage: fall back to GITHUB_TOKEN when bot PATs are absent ([#18282](https://github.com/QwenLM/qwen-code/pull/18282))
- The GitHub channel now posts its public failure receipt only for explicit bot mentions and skips machine-authored comments that do not name the bot. ([#18281](https://github.com/QwenLM/qwen-code/pull/18281))
- Release workflow checkouts now use a size-bounded blob filter so sparse checkout fetches complete within the action's retry window. ([#18309](https://github.com/QwenLM/qwen-code/pull/18309))
- Release workflows now use an inline runner bootstrap instead of a self-repository action, avoiding full repository archive downloads. ([#18366](https://github.com/QwenLM/qwen-code/pull/18366))
- Fixes the CI Failure Patrol checkout failure by keeping Git config isolation while skipping the global safe.directory write that tried to lock /dev/null. ([#18300](https://github.com/QwenLM/qwen-code/pull/18300))
- CI now provisions zip and unzip tools without sudo, so Linux unit tests no longer fail on runners lacking root access. ([#18343](https://github.com/QwenLM/qwen-code/pull/18343))
- Managed Agent CI now runs Java and daemon checks only for relevant changed paths, while the full suite still runs on maintainer approval and schedule. ([#18310](https://github.com/QwenLM/qwen-code/pull/18310))
- Repairs reproducible main CI failures across command IDs, storage guards, load admission, Windows socket tests, crash recovery and class sizes. ([#18297](https://github.com/QwenLM/qwen-code/pull/18297))
- capture-tui now drains queued signals across a full event loop turn before exiting, fixing the recurring SIGTERM CI flake. ([#18312](https://github.com/QwenLM/qwen-code/pull/18312))
- Fixed the Web Shell package publish failure by keeping private core imports out of published type declarations. ([#18377](https://github.com/QwenLM/qwen-code/pull/18377))

### SDK, packaging & docs

Adds Harness packages as workspaces, fixes SDK behavior, and updates bilingual design documentation.

- Adds the Harness CLI, core and resource packages as workspaces so they install, build and typecheck with the repository. ([#18314](https://github.com/QwenLM/qwen-code/pull/18314))
- Adds a complete zh-display example Mod to the Mods guide that shows model replies and thinking in Simplified Chinese across Ink, OpenTUI, and Web Shell. ([#18150](https://github.com/QwenLM/qwen-code/pull/18150))
- New general.displayLanguage setting (off, zh-CN, en) shows translated replies and thoughts in Ink, OpenTUI, and Web Shell while keeping originals stored. ([#18175](https://github.com/QwenLM/qwen-code/pull/18175))
- Updates bilingual sidebar background-work design docs to the running-green active-work contract and adds stylesheet tests pinning the running color override precedence. ([#18105](https://github.com/QwenLM/qwen-code/pull/18105))
- Test-only follow-up syncing the bilingual sidebar background-work indicator design doc and pinning hover/dot precedence rules, with no production changes. ([#18093](https://github.com/QwenLM/qwen-code/pull/18093))
- Updates the mobile follow-up suggestion design doc to mark the feature as implemented and merged into main, with no product behavior changes. ([#18103](https://github.com/QwenLM/qwen-code/pull/18103))
- Registers the /artifacts page as pre-auth so reloads return the Web Shell while APIs stay authenticated, and adds stale-jump and interval guards. ([#18102](https://github.com/QwenLM/qwen-code/pull/18102))
- Adds a Disposable background services rule to AGENTS.md with four concrete rules for throwaway mysqld, proxy, and worker processes started during a session. ([#18168](https://github.com/QwenLM/qwen-code/pull/18168))
- Moves the disposable MySQL procedure into the managed-agent-server module docs, leaving a short generic rule in the root instructions. ([#18183](https://github.com/QwenLM/qwen-code/pull/18183))
- Documentation now marks the GitHub registration-identity keying design as merged, with merge verification and deferred follow-ups recorded. ([#17923](https://github.com/QwenLM/qwen-code/pull/17923))
- The Hosted Harness Session implementation is split into 16 responsibility-focused modules while preserving the HTTP contract and route registration order. ([#18290](https://github.com/QwenLM/qwen-code/pull/18290))
- Split the Hosted Harness Session test suite into 33 independently runnable files while preserving all 905 existing test cases. ([#18216](https://github.com/QwenLM/qwen-code/pull/18216))
- Managed agent identity columns now use bounded VARCHAR with canonical references instead of hashed values, fixing the actor ID length validation failure in the SDK Java tests. ([#18058](https://github.com/QwenLM/qwen-code/pull/18058))
- Restores index usage on MySQL for several identity joins by aligning VARCHAR types and widths, improving query performance after the identity dehash change. ([#18190](https://github.com/QwenLM/qwen-code/pull/18190))
- MySQL integration tests now verify recovery lookups use both target ID and revision, and cancel evidence uses Turn ID when probing the Turn key. ([#18211](https://github.com/QwenLM/qwen-code/pull/18211))

### Other Changes

- Extracts tool-publication object-key construction into a shared component and lowers size ratchet ceilings, with no change to SQL identities, object layouts, or validation. ([#18083](https://github.com/QwenLM/qwen-code/pull/18083))
- Speeds up the HTML export formatter test by using a lightweight web-templates copy and async operations, fixing repeated Linux shard failures while keeping all assertions. ([#18104](https://github.com/QwenLM/qwen-code/pull/18104))
- Retires the Kubernetes Harness deployment templates and removes archived CSI remnants as a single cleanup change, with no user-facing behavior impact. ([#18118](https://github.com/QwenLM/qwen-code/pull/18118))
- managed-agent: close three confirmed post-merge observation audit findings ([#18110](https://github.com/QwenLM/qwen-code/pull/18110))
- Removes an unreachable helper-download fallback in the reference build and adds bounded cleanup for helpers downloaded by older SDK source checkouts. ([#18101](https://github.com/QwenLM/qwen-code/pull/18101))
- The conversation Change Overview now lists bound pull requests newest-bound first, so the latest delivery appears right after Uncommitted. ([#18134](https://github.com/QwenLM/qwen-code/pull/18134))
- Fixes the failing actor admission test to match the UTF-16 VARCHAR(36) identity cap; admission behavior itself is unchanged. ([#18195](https://github.com/QwenLM/qwen-code/pull/18195))
- Test-only change: monitor-wake recovery cases now wait for the resumed Turn to free the Session before closing, avoiding 409 failures. ([#18233](https://github.com/QwenLM/qwen-code/pull/18233))
- Add tests confirming Shell execution supports prepare-without-dispatch and replay semantics, and pin existing Shell parking behavior. ([#18231](https://github.com/QwenLM/qwen-code/pull/18231))
- Runtime tool-result diagnostics metadata now uses a named typed envelope across transport and persistence, with English and Chinese design docs. ([#18278](https://github.com/QwenLM/qwen-code/pull/18278))
- test(triage): supply HAS_BOT_PAT in re-run workflow fixtures ([#18328](https://github.com/QwenLM/qwen-code/pull/18328))
- Managed Agent Server production code now uses Java imports and short type names, with the Harness SDK adapter keeping one qualified name. ([#18325](https://github.com/QwenLM/qwen-code/pull/18325))
- Managed Agent JSON structures now use explicit typed fields while preserving existing payloads, database representation, and digest inputs. ([#18267](https://github.com/QwenLM/qwen-code/pull/18267))
- Pins the clock in scheduled-tasks reseat tests so they no longer fail depending on CI run time, and removes duplicate test fixture keys. ([#18315](https://github.com/QwenLM/qwen-code/pull/18315))
- Strengthens Maven cache-helper failure test coverage, distinguishing real permission denials from inconclusive probes and preserving cleanup warnings and process statuses. ([#18143](https://github.com/QwenLM/qwen-code/pull/18143))
- Daemon E2E fixtures now start with the host-load admission gate disabled, matching existing fixtures; production behavior stays default-on. ([#18308](https://github.com/QwenLM/qwen-code/pull/18308))
- Adds a test pinning the embed listener force-close path for upgraded sockets and documents the drain pairing-teardown contract. ([#18275](https://github.com/QwenLM/qwen-code/pull/18275))
- Updated the submitted-prompt provenance E2E test to expect a single UserPromptSubmit invocation per user message, matching the new hook lifecycle. ([#18363](https://github.com/QwenLM/qwen-code/pull/18363))
- Fixed a flaky workflow-runner test cleanup race by waiting for run settlement before removing temporary directories. ([#18371](https://github.com/QwenLM/qwen-code/pull/18371))
- Docker integration runs now report the workspace input-history suite as skipped instead of failing with an empty-suite error. ([#18395](https://github.com/QwenLM/qwen-code/pull/18395))

### 中文摘要

#### 亮点

- 托管会话现在可在等待工具审批、提问或后台任务时挂起，并在 Harness 崩溃后通过冷恢复继续。 ([#17953](https://github.com/QwenLM/qwen-code/pull/17953), [#18115](https://github.com/QwenLM/qwen-code/pull/18115), [#18164](https://github.com/QwenLM/qwen-code/pull/18164), [#18166](https://github.com/QwenLM/qwen-code/pull/18166), [#18170](https://github.com/QwenLM/qwen-code/pull/18170), [#18187](https://github.com/QwenLM/qwen-code/pull/18187), [#18194](https://github.com/QwenLM/qwen-code/pull/18194), [#18224](https://github.com/QwenLM/qwen-code/pull/18224), [#18236](https://github.com/QwenLM/qwen-code/pull/18236), [#18303](https://github.com/QwenLM/qwen-code/pull/18303))
- 无头会话和 Ink TUI 现默认在事件总线内核上运行，取消的运行会在 10 秒内结束。 ([#18154](https://github.com/QwenLM/qwen-code/pull/18154), [#18213](https://github.com/QwenLM/qwen-code/pull/18213))
- 新增 general.displayLanguage 设置（off、zh-CN、en），在 Ink、OpenTUI 和 Web Shell 中显示翻译后的回复和思考，原文仍保留。 ([#18175](https://github.com/QwenLM/qwen-code/pull/18175))
- Send 不再停止正在运行的 shell 命令，而是将其移到后台继续运行，模型会收到后台 id、输出位置和状态。 ([#17926](https://github.com/QwenLM/qwen-code/pull/17926))
- Web Shell 使用幂等键提交提示，对瞬时失败静默重试两次，并以消息级重发提示取代阻塞式横幅。 ([#18177](https://github.com/QwenLM/qwen-code/pull/18177))
- Generated UI 卡片新增 ui.state 视图持久化及 ui.copy 和 ui.download，点击即可通过 Web Shell 复制文本或下载小型文本文件。 ([#17922](https://github.com/QwenLM/qwen-code/pull/17922), [#18158](https://github.com/QwenLM/qwen-code/pull/18158))

#### 托管会话挂起与恢复

Turn 现在可在等待审批、提问或后台任务时挂起，并在 Harness 重启或崩溃后恢复。

- 将 managed-agent 后台捕获移至 worker，使 Harness 重启不再丢失输出，且存在后台任务的会话可安全挂起。 ([#17953](https://github.com/QwenLM/qwen-code/pull/17953))
- 空闲的托管会话现在可在可恢复的工具审批 Action 等待决定时挂起，并在批准、取消或模式变更时恢复。 ([#18115](https://github.com/QwenLM/qwen-code/pull/18115))
- Action parking 现在会说明等待中的 Turn 为何保持驻留，且 parking 与冷恢复共用同一套 Session 形态检查。 ([#18157](https://github.com/QwenLM/qwen-code/pull/18157))
- 仅含图片或附件的 Prompt 审批等待现在可以 parking，并可通过冷恢复在 Harness 崩溃后继续。 ([#18164](https://github.com/QwenLM/qwen-code/pull/18164))
- 扩展命令步骤请求的审批等待（例如扩展内的 Shell 命令）现在可以在等待决定时 parking。 ([#18166](https://github.com/QwenLM/qwen-code/pull/18166))
- 由唤醒启动的 Turn 在等待工具审批时若 Harness 崩溃，现在会在下一个 Harness 上恢复该审批等待，而不是被判定为错误。 ([#18170](https://github.com/QwenLM/qwen-code/pull/18170))
- 当已验证的后台保持覆盖会话的后台运行时，工具审批等待现在可以挂起，而不再让会话一直驻留到用户做出决定。 ([#18187](https://github.com/QwenLM/qwen-code/pull/18187))
- 由监控通知、自动化运行、循环触发或子结果等唤醒输入启动的 Turn，现在可在等待工具审批时挂起，并在到期时恢复。 ([#18194](https://github.com/QwenLM/qwen-code/pull/18194))
- managed-agent: park channel and pr_event Turns' approval waits ([#18203](https://github.com/QwenLM/qwen-code/pull/18203))
- 子 Session 的 Turn 现在可在等待工具审批或提问时挂起，冷恢复可继续执行，无需全程驻留。 ([#18224](https://github.com/QwenLM/qwen-code/pull/18224))
- 托管代理现可挂起 Hooks 和 MCP Session 审批等待而不再阻塞，并与 Harness 侧 MCP 方案一同落地。 ([#18236](https://github.com/QwenLM/qwen-code/pull/18236))
- 防止 parked-MCP 回收任务回收因等待 Action 而暂停 Turn 的 Session 的 MCP owner。 ([#18234](https://github.com/QwenLM/qwen-code/pull/18234))
- 修复 Managed Agent 在 Harness 准入前取消轮次后的恢复，改为请求会话级证据并在允许时重新检查清理。 ([#18132](https://github.com/QwenLM/qwen-code/pull/18132))
- managed-agent: advance a crashed wake Turn's await_action wait ([#18172](https://github.com/QwenLM/qwen-code/pull/18172))
- 未准入的取消现在会结算并保留待执行的运行时清理以便重试，先前已结算轮次的清理义务仍可用。 ([#18212](https://github.com/QwenLM/qwen-code/pull/18212))
- 版本 0 的公共 Shell 会话现在在两个 Shell 通道上等待审批，公共 Shell 配置允许将 Shell 调用纳入已保存计划。 ([#18303](https://github.com/QwenLM/qwen-code/pull/18303))
- Managed 会话现在使用共享问题卡片，新增草稿持久化、多行文本和仅提交时阻塞，带来一致的聊天体验。 ([#18273](https://github.com/QwenLM/qwen-code/pull/18273))
- 实例 metrics 路由现在会报告挂起计数，包括正常挂起、回滚尝试、资格失败和冷启动。 ([#18173](https://github.com/QwenLM/qwen-code/pull/18173))
- 新增中英文设计文档，说明如何扩大 Action parking 覆盖范围并确认其启动前检查。 ([#18151](https://github.com/QwenLM/qwen-code/pull/18151))
- 修正 Action parking 设计，将 MCP 回收跳过已 parking 所有者的行为明确归入 S6，而非描述为现有行为。 ([#18186](https://github.com/QwenLM/qwen-code/pull/18186))
- 记录了带 Hooks 的 Session 上工具审批挂起的设计与启动前检查，无生产代码变更。 ([#18218](https://github.com/QwenLM/qwen-code/pull/18218))
- 新增 S8a Shell 审批挂起的中英文设计文档，并加入两项启动前检查测试，均已通过。 ([#18279](https://github.com/QwenLM/qwen-code/pull/18279))
- 新增真实进程 Action 挂起验收测试，覆盖 Allow、Deny、取消、审批模式变更和过期，包括控制平面重启。 ([#18276](https://github.com/QwenLM/qwen-code/pull/18276))
- 恢复了用于 Action 停放验收的 Workspace 注册，并使审批校验与持久化 Hooks 和 MCP 格式保持一致。 ([#18353](https://github.com/QwenLM/qwen-code/pull/18353))

#### 推理强度与模型路由

为 Gemini 4 模型新增 xhigh 强度，自动推断 Kimi K3 强度，并修复 Gemini 与 DashScope 请求 schema。

- Gemini 4 Neon 和 Hydrogen 模型现支持 xhigh 推理强度（默认 high），覆盖 Gemini 与 Vertex 路由及带日期、preview 和后缀的别名。 ([#18121](https://github.com/QwenLM/qwen-code/pull/18121))
- 自定义 OpenAI 兼容网关上的 Kimi K3 模型现自动推断 low/high/max 推理强度，默认 max 并强制思考，无需逐路由声明。 ([#18095](https://github.com/QwenLM/qwen-code/pull/18095))
- 将文本从 Gemini functionResponse 的嵌套 parts 移入工具响应负载，空 parts 时省略该字段，确保请求符合 Gemini schema。 ([#18220](https://github.com/QwenLM/qwen-code/pull/18220))
- DashScope 工具 schema 现在对声明了属性的对象层级将省略的 additionalProperties 发送为 true，显式 false 仍保持关闭。 ([#18256](https://github.com/QwenLM/qwen-code/pull/18256))
- 修复长时间推理会话中的压缩死锁：移除无签名推理块，并在输出被截断时以缩减输入重试。 ([#18209](https://github.com/QwenLM/qwen-code/pull/18209))
- 在工具调用参数中途停滞的流现在只重试一次而非反复重放，错误信息会说明可能的提供方行为。 ([#18242](https://github.com/QwenLM/qwen-code/pull/18242))
- ACP 会话可选择在推理和工具调用后重放可重试的传输中断，错误信息现保留底层原因。 ([#18228](https://github.com/QwenLM/qwen-code/pull/18228))
- 现在能识别“is longer than the model's context length”形式的上下文溢出错误，触发自动压缩而非直接失败。 ([#18176](https://github.com/QwenLM/qwen-code/pull/18176))

#### Web Shell 与聊天界面

改进共享聊天界面的输入可靠性、设置、历史记录和移动端布局。

- Web Shell 现在使用幂等键提交提示，对瞬时失败静默重试两次，并以消息级重发提示取代阻塞式横幅。 ([#18177](https://github.com/QwenLM/qwen-code/pull/18177))
- Generated UI 卡片新增 ui.copy 和 ui.download，点击即可通过 Web Shell 复制文本或下载小型文本文件。 ([#18158](https://github.com/QwenLM/qwen-code/pull/18158))
- Generated UI 卡片现在可通过 ui.state 持久化视图状态，并提供模型使用指引与验收测试来衡量效果。 ([#17922](https://github.com/QwenLM/qwen-code/pull/17922))
- 触屏编辑器的编辑栏现在在手机和 iPad 上保持单行紧凑布局，同时保留全部六个编辑控件。 ([#18126](https://github.com/QwenLM/qwen-code/pull/18126))
- 窄屏触控会话行现在换行显示状态元数据而非遮挡，保持 More 点击区域可用，并在菜单打开时关闭悬停详情。 ([#18092](https://github.com/QwenLM/qwen-code/pull/18092))
- 修复 iOS Safari 聚焦文本输入框、文本域、可编辑内容和输入框时页面缩放的问题，包括弹窗中的输入框。 ([#17938](https://github.com/QwenLM/qwen-code/pull/17938))
- Web Shell 中浮动的环境面板现在会停在待回答问题上方并在内部滚动，尺寸变化时更新高度，回答后恢复正常。 ([#18013](https://github.com/QwenLM/qwen-code/pull/18013))
- 再次点击单任务 composer chip 现在会折叠其任务详情，多任务 chip 仍打开列表，选择行会切换任务。 ([#18128](https://github.com/QwenLM/qwen-code/pull/18128))
- 修复嵌入式 Web Shell 中审批按钮在延迟加载的 scoped 按钮重置后丢失主题颜色、边框和内边距的问题。 ([#18243](https://github.com/QwenLM/qwen-code/pull/18243))
- Web Shell 设置面板现在为未设置的布尔项显示 Not set 徽章，首次点击时若存在 schema 的 unsetToggleValue 则写入该值。 ([#18301](https://github.com/QwenLM/qwen-code/pull/18301))
- Web Shell 现在按工作区将输入提示和 shell 命令历史存储在本地守护进程上，使桌面和移动客户端共享历史记录。 ([#18120](https://github.com/QwenLM/qwen-code/pull/18120))
- 在斜杠菜单和 /skills 列表中显示简短 Skill 名称，并在详情提示中高亮所属 Extension。 ([#18227](https://github.com/QwenLM/qwen-code/pull/18227))
- 跳过 Web Shell CSS 中冗余的根作用域守卫，历史记录点击到可见的中位耗时从 1,308 ms 降至 815 ms。 ([#18223](https://github.com/QwenLM/qwen-code/pull/18223))
- web-shell: scope library CSS with native @scope and remove :has() subtree wildcards ([#18239](https://github.com/QwenLM/qwen-code/pull/18239))
- 将 transcript 底部跟随合并为布局后的单个 resize observer，在已处于底部时跳过冗余滚动写入。 ([#18180](https://github.com/QwenLM/qwen-code/pull/18180))
- 共享聊天界面现可渲染并操作实时 Managed 会话，无 daemon 上下文时宿主集成默认关闭。 ([#18246](https://github.com/QwenLM/qwen-code/pull/18246))
- 新增纯 Managed SessionChatController 适配器核心，将 Managed 能力和会话状态映射到共享聊天模型，支持取消、分页和恢复。 ([#18117](https://github.com/QwenLM/qwen-code/pull/18117))
- 新增 React 绑定，将 Managed Agent 会话、转录流、审批、提问与取消接入后端无关的聊天控制器；在后续页面切换前不生效。 ([#18205](https://github.com/QwenLM/qwen-code/pull/18205))
- 为聊天控制器新增更早历史分页状态，并将 ChatSurface 取消错误限定到所属会话和当前轮次。 ([#18091](https://github.com/QwenLM/qwen-code/pull/18091))

#### 钩子与权限

完善钩子生命周期、停止行为、权限规则和警告提示。

- Stop 或 SubagentStop 钩子返回 continue: false 时现会结束回合，stopReason 文本会在终端、无头和 ACP 会话中显示。 ([#18229](https://github.com/QwenLM/qwen-code/pull/18229))
- 允许工具调用的 PermissionRequest 钩子现可返回 updatedPermissions 规则，在终端 UI 和 ACP 会话中按 Always allow 方式应用。 ([#18237](https://github.com/QwenLM/qwen-code/pull/18237))
- UserPromptSubmit 钩子现在每条新用户消息只运行一次，跳过工具结果请求、重试和自动提示，减少延迟和多余上下文。 ([#18266](https://github.com/QwenLM/qwen-code/pull/18266))
- 无法按原样运行的钩子现在会在会话启动、无头 stderr 及 /hooks 重载后显示警告，并标明来源、事件和位置。 ([#18299](https://github.com/QwenLM/qwen-code/pull/18299))
- 工具钩子返回 continue: false 时现在会结束本轮，保留批次结果于对话中，并向用户显示停止原因。 ([#18345](https://github.com/QwenLM/qwen-code/pull/18345))

#### 代理运行时与内核

将无头与 Ink 会话迁移到事件总线内核，并改进工具执行、取消和负载处理。

- 无头会话（-p、stream-json、SDK）现在默认在 event-bus 内核上运行，可通过设置和环境变量关闭；取消的运行会在 10 秒内结束。 ([#18154](https://github.com/QwenLM/qwen-code/pull/18154))
- Ink TUI 现默认在事件总线内核上运行共享代理循环，按 Esc 取消的回合会在 10 秒内结束。 ([#18213](https://github.com/QwenLM/qwen-code/pull/18213))
- Send now 不再停止正在运行的 shell 命令，而是将其移到后台继续运行，模型会收到后台 id、输出位置和状态。 ([#17926](https://github.com/QwenLM/qwen-code/pull/17926))
- cli: refuse new sessions under sustained host load ([#18052](https://github.com/QwenLM/qwen-code/pull/18052))
- Grep 现在优先使用 PATH 中可用的系统 rg，再回退到内置二进制，避免 macOS 首次启动缓慢；useBuiltinRipgrep 设为 false 时仍仅用系统版本。 ([#17698](https://github.com/QwenLM/qwen-code/pull/17698))
- 超大会话记录现可在 daemon 加载和重放时正常打开，流式文件上限提升至 1 GiB 并新增内存保护。 ([#18111](https://github.com/QwenLM/qwen-code/pull/18111))
- 归档会话后，旧记录器无法再重建活动转录或标题，新加载的记录器可正常恢复。 ([#18012](https://github.com/QwenLM/qwen-code/pull/18012))
- 删除活动工作区会话时现在会等待 recorder 刷新并关闭，超时则保留文件，其他会话继续运行。 ([#17707](https://github.com/QwenLM/qwen-code/pull/17707))
- 守护进程仪表盘和 /stats 中的 token 用量现在来自按请求的使用账本，按每次响应实际发生的日期归属用量。 ([#17902](https://github.com/QwenLM/qwen-code/pull/17902))
- 会话切换目录后 MCP 审批现在会保留，已批准的服务器不再显示为断开或需要重新审批。 ([#18262](https://github.com/QwenLM/qwen-code/pull/18262))
- 当 Harness 声明 hosted-workspace-files/1 时，Java SDK 现在允许为 Hosted Workspace 文件配置发送 lifecycle v2 请求。 ([#18268](https://github.com/QwenLM/qwen-code/pull/18268))
- Managed Agent Runtime Broker 现使用应用类加载器发现提供者，修复无法看到应用提供者的线程中的查找问题。 ([#18125](https://github.com/QwenLM/qwen-code/pull/18125))
- 清除所有高危和严重级别的生产依赖审计问题，包括直接升级依赖包及为传递依赖添加 workspace overrides。 ([#18075](https://github.com/QwenLM/qwen-code/pull/18075))

#### 提示与上下文效率

减小提示体积、加快 transcript 加载并改进压缩行为。

- 精简内联记忆策略和首次请求提示，新会话省略空记忆目录，并删减重复工具示例以减小提示体积。 ([#17789](https://github.com/QwenLM/qwen-code/pull/17789))
- 创建会话时不再加载已保存的工作流快照或恢复中断的工作流，直到请求工作流历史时才执行；在保存 30 个运行时减少 30 次快照读取。 ([#17896](https://github.com/QwenLM/qwen-code/pull/17896))
- Summary 压缩后，运行时提示会引导模型查看本地 transcript 获取旧细节，不新增工具也不保留更多历史。 ([#18018](https://github.com/QwenLM/qwen-code/pull/18018))
- 守护进程现在通过单次有界读取构建 transcript 目录摘要，仅为所选页加载 Goal 元数据，加快侧边栏首页加载。 ([#18146](https://github.com/QwenLM/qwen-code/pull/18146))
- Serve 现在在一次 prompt 回合内固定 Skills 和扩展，并在同一会话的下一次 prompt 时刷新。 ([#18179](https://github.com/QwenLM/qwen-code/pull/18179))
- 修正托管 DingTalk witness 测试中两处与代码不符的注释和测试标题，不改变断言、fixture 或生产代码。 ([#18046](https://github.com/QwenLM/qwen-code/pull/18046))
- 使 transcript 历史文档与已实现的 live-flush 屏障和进程内存活检查保持一致，并在中英文中明确安全边界。 ([#18094](https://github.com/QwenLM/qwen-code/pull/18094))

#### PR 审查与 CI 安全

为 PR 验证新增硬件隔离执行，并加固 CI 凭据与工作流。

- verify-pr 现可端到端运行硬件隔离 microVM 轮次，含每轮令牌签发与吊销、模型代理强制及失败关闭式清理。 ([#18221](https://github.com/QwenLM/qwen-code/pull/18221))
- 无网卡的 /verify-pr microVM 现可接收每轮源码输入、用临时令牌调用主机模型代理，并将产物流式回传。 ([#18277](https://github.com/QwenLM/qwen-code/pull/18277))
- PR 审查现可在硬件隔离的本地 microVM 中通过带帧的 Unix socket/vsock 桥执行，无需挂载主机目录，并保留失败即关闭的回退。 ([#18280](https://github.com/QwenLM/qwen-code/pull/18280))
- PR 审查代码执行现采用分级、信任感知的沙箱，高风险变更强制升级，同时保持现有沙箱模式兼容。 ([#18226](https://github.com/QwenLM/qwen-code/pull/18226))
- 为 /verify-pr 新增分级硬件隔离执行设计，按作者信任度和风险分类 PR，未验证宿主执行则阻止发布。 ([#18181](https://github.com/QwenLM/qwen-code/pull/18181))
- 在审查与分诊流水线中，fork PR 代码和伪造的批准标记不再能接触 CI 凭据或触发自动批准。 ([#18270](https://github.com/QwenLM/qwen-code/pull/18270))
- 使 main 失败报告器在缺少 bot PAT 时仍可运行，并阻止测试夹具触发 provider 重连循环。 ([#18238](https://github.com/QwenLM/qwen-code/pull/18238))
- triage: fall back to GITHUB_TOKEN when bot PATs are absent ([#18282](https://github.com/QwenLM/qwen-code/pull/18282))
- GitHub 频道现在仅对显式提及 bot 的事件发布公开失败回执，并跳过未提及 bot 的机器账号评论。 ([#18281](https://github.com/QwenLM/qwen-code/pull/18281))
- 发布工作流检出改用有大小上限的 blob 过滤器，使稀疏检出在操作的 retry 窗口内完成。 ([#18309](https://github.com/QwenLM/qwen-code/pull/18309))
- 发布工作流现在使用内联 runner 引导而非自仓库 action，避免下载完整仓库归档。 ([#18366](https://github.com/QwenLM/qwen-code/pull/18366))
- 修复 CI Failure Patrol 的 checkout 失败：保留 Git 配置隔离，同时跳过会尝试锁定 /dev/null 的全局 safe.directory 写入。 ([#18300](https://github.com/QwenLM/qwen-code/pull/18300))
- CI 现在无需 sudo 即可安装 zip 和 unzip，Linux 单元测试不再因运行器缺少 root 权限而失败。 ([#18343](https://github.com/QwenLM/qwen-code/pull/18343))
- Managed Agent CI 现仅针对相关变更路径运行 Java 和 daemon 检查，完整测试套件仍在维护者批准和定时计划下运行。 ([#18310](https://github.com/QwenLM/qwen-code/pull/18310))
- 修复 main 上可复现的 CI 失败，涉及命令 ID、存储校验、负载准入、Windows socket 测试、崩溃恢复和类大小。 ([#18297](https://github.com/QwenLM/qwen-code/pull/18297))
- capture-tui 现在退出前会跨完整事件循环轮次排空排队信号，修复反复出现的 SIGTERM CI 偶发失败。 ([#18312](https://github.com/QwenLM/qwen-code/pull/18312))
- 通过将私有 core 导入排除在发布的类型声明之外，修复了 Web Shell 包发布失败的问题。 ([#18377](https://github.com/QwenLM/qwen-code/pull/18377))

#### SDK、打包与文档

将 Harness 包添加为 workspace，修复 SDK 行为，并更新双语设计文档。

- 将 Harness CLI、core 和 resource 包添加为 workspace，使其随仓库一起安装、构建和类型检查。 ([#18314](https://github.com/QwenLM/qwen-code/pull/18314))
- 在 Mods 指南中新增完整的 zh-display 示例 Mod，在 Ink、OpenTUI 和 Web Shell 中以简体中文显示模型回复和思考内容。 ([#18150](https://github.com/QwenLM/qwen-code/pull/18150))
- 新增 general.displayLanguage 设置（off、zh-CN、en），在 Ink、OpenTUI 和 Web Shell 中显示翻译后的回复和思考，原文仍保留。 ([#18175](https://github.com/QwenLM/qwen-code/pull/18175))
- 更新中英文侧边栏后台任务设计文档以匹配运行中绿色状态，并新增样式测试固定运行色覆盖优先级。 ([#18105](https://github.com/QwenLM/qwen-code/pull/18105))
- 仅测试与文档的后续改动：同步侧边栏后台工作指示器的双语设计文档，并固定悬停与圆点的优先级规则，无生产代码变更。 ([#18093](https://github.com/QwenLM/qwen-code/pull/18093))
- 更新移动端后续建议设计文档，标记该功能已实现并合并到 main，不涉及产品行为变更。 ([#18103](https://github.com/QwenLM/qwen-code/pull/18103))
- 将 /artifacts 页面注册为预认证路由以便刷新返回 Web Shell 且 API 仍需认证，并新增过期跳转与间隔保护。 ([#18102](https://github.com/QwenLM/qwen-code/pull/18102))
- 在 AGENTS.md 中新增 Disposable background services 规则，为会话期间启动的临时 mysqld、代理和工作进程提供四条具体规则。 ([#18168](https://github.com/QwenLM/qwen-code/pull/18168))
- 将一次性 MySQL 流程移入 managed-agent-server 模块文档，根指令中仅保留简短的通用规则。 ([#18183](https://github.com/QwenLM/qwen-code/pull/18183))
- 文档现将 GitHub 注册身份键控设计标记为已合并，并记录合并验证与后续跟进事项。 ([#17923](https://github.com/QwenLM/qwen-code/pull/17923))
- Hosted Harness Session 实现已拆分为 16 个按职责划分的模块，同时保留 HTTP 契约和路由注册顺序。 ([#18290](https://github.com/QwenLM/qwen-code/pull/18290))
- 将 Hosted Harness Session 测试套件拆分为 33 个可独立运行的文件，并保留全部 905 个现有测试用例。 ([#18216](https://github.com/QwenLM/qwen-code/pull/18216))
- Managed agent 身份列改用有界 VARCHAR 和规范引用而非哈希值，修复 SDK Java 测试中 actor ID 长度校验失败的问题。 ([#18058](https://github.com/QwenLM/qwen-code/pull/18058))
- 通过统一 VARCHAR 类型和宽度，恢复 MySQL 上多个身份关联的索引使用，改善身份去哈希后的查询性能。 ([#18190](https://github.com/QwenLM/qwen-code/pull/18190))
- MySQL 集成测试现在验证恢复查询同时使用 target ID 和 revision，取消证据在探测 Turn key 时使用 Turn ID。 ([#18211](https://github.com/QwenLM/qwen-code/pull/18211))

#### 其他变更

- 将工具发布对象键构造提取为共享组件并降低体积上限，不改变 SQL 标识、对象布局或校验逻辑。 ([#18083](https://github.com/QwenLM/qwen-code/pull/18083))
- 通过轻量 web-templates 副本和异步操作加速 HTML 导出格式化测试，修复 Linux 分片反复失败并保留全部断言。 ([#18104](https://github.com/QwenLM/qwen-code/pull/18104))
- 一次性清理退役 Kubernetes Harness 部署模板并移除归档的 CSI 残留，不影响用户可见行为。 ([#18118](https://github.com/QwenLM/qwen-code/pull/18118))
- 修复三个已确认的审计问题：校验客户端资源 ID 为单一路径段、会话接管前增加租户范围预检查、修复测试辅助函数的 drain 等待。 ([#18110](https://github.com/QwenLM/qwen-code/pull/18110))
- 移除参考构建中不可达的辅助工具下载回退，并为旧版 SDK 源码检出下载的辅助工具增加有界清理。 ([#18101](https://github.com/QwenLM/qwen-code/pull/18101))
- 会话的 Change Overview 现在按最新绑定优先列出关联 PR，最新交付紧跟在 Uncommitted 之后显示。 ([#18134](https://github.com/QwenLM/qwen-code/pull/18134))
- 修复失败的 actor 准入测试，使其符合 UTF-16 VARCHAR(36) 身份上限；准入逻辑本身不变。 ([#18195](https://github.com/QwenLM/qwen-code/pull/18195))
- 仅测试变更：monitor-wake 恢复用例现在等待恢复的 Turn 释放 Session 后再关闭，避免 409 失败。 ([#18233](https://github.com/QwenLM/qwen-code/pull/18233))
- 新增测试确认 Shell 执行支持先准备后派发及重放语义，并固定现有 Shell 暂停行为。 ([#18231](https://github.com/QwenLM/qwen-code/pull/18231))
- 运行时工具结果诊断元数据现跨传输与持久化使用具名类型化封装，并附中英文设计文档。 ([#18278](https://github.com/QwenLM/qwen-code/pull/18278))
- test(triage): supply HAS_BOT_PAT in re-run workflow fixtures ([#18328](https://github.com/QwenLM/qwen-code/pull/18328))
- Managed Agent Server 生产代码改用 Java 导入和短类型名，Harness SDK 适配器保留一个限定名。 ([#18325](https://github.com/QwenLM/qwen-code/pull/18325))
- Managed Agent 的 JSON 结构改用显式类型字段，同时保持现有载荷、数据库表示和摘要输入不变。 ([#18267](https://github.com/QwenLM/qwen-code/pull/18267))
- 在 scheduled-tasks 重排测试中固定时钟，使其不再因 CI 运行时间而失败，并移除重复的测试夹具键。 ([#18315](https://github.com/QwenLM/qwen-code/pull/18315))
- 加强 Maven 缓存辅助脚本的失败测试覆盖，区分真正的权限拒绝与不确定的探测，并保留清理警告和进程状态。 ([#18143](https://github.com/QwenLM/qwen-code/pull/18143))
- 守护进程 E2E 夹具现在在禁用主机负载准入闸门的情况下启动，与现有夹具一致；生产行为仍默认开启。 ([#18308](https://github.com/QwenLM/qwen-code/pull/18308))
- 新增测试固定升级套接字下嵌入监听器的强制关闭路径，并记录 drain 配对拆除约定。 ([#18275](https://github.com/QwenLM/qwen-code/pull/18275))
- 更新了提交提示来源的 E2E 测试，改为每个用户消息只期望一次 UserPromptSubmit 调用，以匹配新的 hook 生命周期。 ([#18363](https://github.com/QwenLM/qwen-code/pull/18363))
- 修复了 workflow-runner 测试清理中的不稳定竞态，在删除临时目录前先等待运行结束。 ([#18371](https://github.com/QwenLM/qwen-code/pull/18371))
- Docker 集成运行现在将 workspace input-history 测试套件标记为跳过，而不再因空套件报错失败。 ([#18395](https://github.com/QwenLM/qwen-code/pull/18395))

### Complete Change List (128 pull requests)

#### Features

- managed-agent: runtime-owned background observation with suspend-safe staging and drain (Phase 3b) ([#17953](https://github.com/QwenLM/qwen-code/pull/17953)) by @doudouOUC
- web-shell: bind transcript history pagination facts and scope ChatSurface cancel errors to the owning session ([#18091](https://github.com/QwenLM/qwen-code/pull/18091)) by @wenshao
- core: infer reasoning defaults for Kimi K3 routes ([#18095](https://github.com/QwenLM/qwen-code/pull/18095)) by @wenshao
- managed-agent: park recoverable Action waits behind a sealed certificate (Phase 4) ([#18115](https://github.com/QwenLM/qwen-code/pull/18115)) by @doudouOUC
- generated-ui: teach cards to keep their state with ui.state ([#17922](https://github.com/QwenLM/qwen-code/pull/17922)) by @qqqys
- core: run headless sessions on the event-bus kernel by default ([#18154](https://github.com/QwenLM/qwen-code/pull/18154)) by @qqqys
- acp: move running shells to the background when queued input is sent now ([#17926](https://github.com/QwenLM/qwen-code/pull/17926)) by @qqqys
- managed-agent: name why a waiting Turn cannot park ([#18157](https://github.com/QwenLM/qwen-code/pull/18157)) by @doudouOUC
- managed-agent: report suspension counts on the instance metrics route ([#18173](https://github.com/QwenLM/qwen-code/pull/18173)) by @doudouOUC
- web-shell: keep touch composer editing bar single-row across phone and iPad ([#18126](https://github.com/QwenLM/qwen-code/pull/18126)) by @wenshao
- managed-agent: park and recover image-only approval waits ([#18164](https://github.com/QwenLM/qwen-code/pull/18164)) by @doudouOUC
- managed-agent: park extension command-step approval waits ([#18166](https://github.com/QwenLM/qwen-code/pull/18166)) by @doudouOUC
- managed-agent: park an approval wait beside a certified background hold ([#18187](https://github.com/QwenLM/qwen-code/pull/18187)) by @doudouOUC
- managed-agent: park a wake-started Turn's approval wait ([#18194](https://github.com/QwenLM/qwen-code/pull/18194)) by @doudouOUC
- web-shell: add pure Managed SessionChatController adapter core (slice 3a) ([#18117](https://github.com/QwenLM/qwen-code/pull/18117)) by @wenshao
- managed-agent: park channel and pr_event Turns' approval waits ([#18203](https://github.com/QwenLM/qwen-code/pull/18203)) by @doudouOUC
- core: point the compacted summary at its local transcript ([#18018](https://github.com/QwenLM/qwen-code/pull/18018)) by @callmeYe
- managed-agent: park a child Session's approval wait ([#18224](https://github.com/QwenLM/qwen-code/pull/18224)) by @doudouOUC
- web-shell: idempotent prompt auto-retry and message-level resend ([#18177](https://github.com/QwenLM/qwen-code/pull/18177)) by @callmeYe
- generated-ui: let a click copy or download through the host ([#18158](https://github.com/QwenLM/qwen-code/pull/18158)) by @qqqys
- web-shell: bind Managed provider to SessionChatController (slice 3b) ([#18205](https://github.com/QwenLM/qwen-code/pull/18205)) by @wenshao
- managed-agent: park Hooks and MCP Session approval waits ([#18236](https://github.com/QwenLM/qwen-code/pull/18236)) by @doudouOUC
- cli: add built-in display translation for replies and thoughts ([#18175](https://github.com/QwenLM/qwen-code/pull/18175)) by @qqqys
- cli: refuse new sessions under sustained host load ([#18052](https://github.com/QwenLM/qwen-code/pull/18052)) by @wenshao
- core: run the Ink TUI on the event-bus kernel by default ([#18213](https://github.com/QwenLM/qwen-code/pull/18213)) by @qqqys
- web-shell: ready ChatSurface for Managed hosts (slice 3c.1) ([#18246](https://github.com/QwenLM/qwen-code/pull/18246)) by @wenshao
- verify-pr: add executable hardware microVM round orchestrator and token-revoked model proxy ([#18221](https://github.com/QwenLM/qwen-code/pull/18221)) by @wenshao
- serve: pin Skills and extensions for a turn and refresh them on the next prompt ([#18179](https://github.com/QwenLM/qwen-code/pull/18179)) by @chiga0
- managed-agent: park Shell approvals on version-0 public Shell Sessions (S8a) ([#18303](https://github.com/QwenLM/qwen-code/pull/18303)) by @doudouOUC
- harness: import the Harness cli, core and resource packages ([#18314](https://github.com/QwenLM/qwen-code/pull/18314)) by @sorrycc
- verify-pr: add NIC-less microVM vsock input channel and model proxy bridge ([#18277](https://github.com/QwenLM/qwen-code/pull/18277)) by @wenshao
- web-shell: unify Managed question card onto shared AskUserQuestion (slice 3c.2) ([#18273](https://github.com/QwenLM/qwen-code/pull/18273)) by @wenshao
- serve,web-shell: share workspace input history across devices ([#18120](https://github.com/QwenLM/qwen-code/pull/18120)) by @wenshao

#### Bug Fixes

- managed-agent: extract publication object key construction ([#18083](https://github.com/QwenLM/qwen-code/pull/18083)) by @wenshao
- managed-agent: close three confirmed post-merge observation audit findings ([#18110](https://github.com/QwenLM/qwen-code/pull/18110)) by @doudouOUC
- core: support xhigh reasoning effort for Gemini 4 Neon and Hydrogen ([#18121](https://github.com/QwenLM/qwen-code/pull/18121)) by @wenshao
- ci: clean up Maven seed helper downloads ([#18101](https://github.com/QwenLM/qwen-code/pull/18101)) by @wenshao
- managed-agent: Discover runtime providers with the application loader ([#18125](https://github.com/QwenLM/qwen-code/pull/18125)) by @doudouOUC
- managed-agent: Use session recovery after unadmitted cancellation ([#18132](https://github.com/QwenLM/qwen-code/pull/18132)) by @doudouOUC
- web-shell: order Change Overview PRs by newest binding ([#18134](https://github.com/QwenLM/qwen-code/pull/18134)) by @wenshao
- core: prefer a healthy system rg over the bundled binary ([#17698](https://github.com/QwenLM/qwen-code/pull/17698)) by @callmeYe
- web-shell: prevent narrow actions from covering metadata ([#18092](https://github.com/QwenLM/qwen-code/pull/18092)) by @wenshao
- web-shell: keep the environment panel reachable above pending questions ([#18013](https://github.com/QwenLM/qwen-code/pull/18013)) by @callmeYe
- managed-agent: advance a crashed wake Turn's await_action wait ([#18172](https://github.com/QwenLM/qwen-code/pull/18172)) by @doudouOUC
- web-shell: prevent iOS focus zoom in portaled inputs ([#17938](https://github.com/QwenLM/qwen-code/pull/17938)) by @callmeYe
- managed-agent: resume a wake Turn's approval wait after a Harness crash ([#18170](https://github.com/QwenLM/qwen-code/pull/18170)) by @doudouOUC
- managed-agent: align actor admission test with the UTF-16 VARCHAR(36) cap ([#18195](https://github.com/QwenLM/qwen-code/pull/18195)) by @doudouOUC
- web-shell: allow composer task chips to collapse on repeat click ([#18128](https://github.com/QwenLM/qwen-code/pull/18128)) by @wenshao
- serve: isolate session deletion from sibling sessions ([#17707](https://github.com/QwenLM/qwen-code/pull/17707)) by @callmeYe
- core: recognize Kimi longer-than-context-length overflow errors ([#18176](https://github.com/QwenLM/qwen-code/pull/18176)) by @wenshao
- managed-agent: Settle unadmitted cancellations with owed cleanup ([#18212](https://github.com/QwenLM/qwen-code/pull/18212)) by @doudouOUC
- core: keep text out of Gemini functionResponse.parts ([#18220](https://github.com/QwenLM/qwen-code/pull/18220)) by @wenshao
- web-shell: preserve approval button styling in embeds ([#18243](https://github.com/QwenLM/qwen-code/pull/18243)) by @callmeYe
- managed-agent: keep an Action-parked Session's MCP owner from reclamation ([#18234](https://github.com/QwenLM/qwen-code/pull/18234)) by @doudouOUC
- deps: clear the current high-and-critical prod audit findings ([#18075](https://github.com/QwenLM/qwen-code/pull/18075)) by @yiliang114
- ci: keep the main failure reporter filing without its PAT ([#18238](https://github.com/QwenLM/qwen-code/pull/18238)) by @yiliang114
- web-shell: show skill names in slash menu and highlight owning extension in details ([#18227](https://github.com/QwenLM/qwen-code/pull/18227)) by @callmeYe
- core: prevent compression deadlocks from unsigned thoughts and clamped budgets ([#18209](https://github.com/QwenLM/qwen-code/pull/18209)) by @wenshao
- cli,core: preserve ACP transport error cause and replay cut tool calls ([#18228](https://github.com/QwenLM/qwen-code/pull/18228)) by @wenshao
- hooks: end the turn when a Stop hook returns continue: false ([#18229](https://github.com/QwenLM/qwen-code/pull/18229)) by @qqqys
- hooks: apply PermissionRequest updatedPermissions rules ([#18237](https://github.com/QwenLM/qwen-code/pull/18237)) by @qqqys
- core,cli,web-shell: support oversized session transcripts across daemon load and replay ([#18111](https://github.com/QwenLM/qwen-code/pull/18111)) by @wenshao
- core: send omitted additionalProperties as true on DashScope tool schemas ([#18256](https://github.com/QwenLM/qwen-code/pull/18256)) by @qqqys
- ci: keep fork PR code and forged approval markers away from CI credentials ([#18270](https://github.com/QwenLM/qwen-code/pull/18270)) by @yiliang114
- sdk-java: allow the files profile in Hosted lifecycle v2 ([#18268](https://github.com/QwenLM/qwen-code/pull/18268)) by @jkxiao
- triage: fall back to GITHUB_TOKEN when bot PATs are absent ([#18282](https://github.com/QwenLM/qwen-code/pull/18282)) by @yiliang114
- channels: scope the GitHub failure receipt to explicit mentions ([#18281](https://github.com/QwenLM/qwen-code/pull/18281)) by @wenshao
- core: fence stale session writers after archive ([#18012](https://github.com/QwenLM/qwen-code/pull/18012)) by @callmeYe
- ci: scope Managed Agent fast checks by changed paths ([#18310](https://github.com/QwenLM/qwen-code/pull/18310)) by @yiliang114
- release: fetch sparse checkout blobs with retries ([#18309](https://github.com/QwenLM/qwen-code/pull/18309)) by @yiliang114
- ci: repair reproducible main branch failures ([#18297](https://github.com/QwenLM/qwen-code/pull/18297)) by @yiliang114
- hooks: run UserPromptSubmit once per user message ([#18266](https://github.com/QwenLM/qwen-code/pull/18266)) by @callmeYe
- core: stop re-sending a stream that stalls mid tool-call arguments ([#18242](https://github.com/QwenLM/qwen-code/pull/18242)) by @qqqys
- hooks: warn about hooks that cannot run as written ([#18299](https://github.com/QwenLM/qwen-code/pull/18299)) by @qqqys
- cli: drain queued signals across a full loop turn before capture-tui exits ([#18312](https://github.com/QwenLM/qwen-code/pull/18312)) by @yiliang114
- ci: provision ZIP tools without sudo ([#18343](https://github.com/QwenLM/qwen-code/pull/18343)) by @qqqys
- core: correct usage token accounting across the dashboard and /stats ([#17902](https://github.com/QwenLM/qwen-code/pull/17902)) by @wenshao
- ci: keep patrol checkout off global Git config ([#18300](https://github.com/QwenLM/qwen-code/pull/18300)) by @qqqys
- web-shell: show unset boolean settings as not set ([#18301](https://github.com/QwenLM/qwen-code/pull/18301)) by @qqqys
- hooks: end the turn when a tool hook returns continue: false ([#18345](https://github.com/QwenLM/qwen-code/pull/18345)) by @qqqys
- release: inline pre-checkout runner bootstrap to avoid full repo archive downloads ([#18366](https://github.com/QwenLM/qwen-code/pull/18366)) by @yiliang114
- web-shell: keep private core imports out of published declarations ([#18377](https://github.com/QwenLM/qwen-code/pull/18377)) by @yiliang114
- serve: preserve workspace MCP approvals after session cd ([#18262](https://github.com/QwenLM/qwen-code/pull/18262)) by @chiga0
- managed-agent: Restore Workspace registration for Action parking acceptance ([#18353](https://github.com/QwenLM/qwen-code/pull/18353)) by @doudouOUC

#### Performance

- core: compact the inline memory and first-request prompts ([#17789](https://github.com/QwenLM/qwen-code/pull/17789)) by @callmeYe
- serve: defer ACP workflow history until requested ([#17896](https://github.com/QwenLM/qwen-code/pull/17896)) by @callmeYe
- managed-agent: keep identity joins on full index keys ([#18190](https://github.com/QwenLM/qwen-code/pull/18190)) by @doudouOUC
- test(managed-agent): Pin identity join key parts in MySQL ([#18211](https://github.com/QwenLM/qwen-code/pull/18211)) by @doudouOUC
- daemon: reduce session catalog scan I/O ([#18146](https://github.com/QwenLM/qwen-code/pull/18146)) by @callmeYe
- web-shell: Skip redundant root scope guards ([#18223](https://github.com/QwenLM/qwen-code/pull/18223)) by @callmeYe
- web-shell: coalesce transcript bottom follow ([#18180](https://github.com/QwenLM/qwen-code/pull/18180)) by @callmeYe
- web-shell: scope library CSS with native @scope and remove :has() subtree wildcards ([#18239](https://github.com/QwenLM/qwen-code/pull/18239)) by @callmeYe

#### Documentation

- serve: align transcript live-flush descriptions ([#18094](https://github.com/QwenLM/qwen-code/pull/18094)) by @wenshao
- test(web-shell): pin active-work running color token and sync design docs ([#18105](https://github.com/QwenLM/qwen-code/pull/18105)) by @wenshao
- serve,web-shell: register /artifacts pre-auth route and address #18071 round-2 findings ([#18102](https://github.com/QwenLM/qwen-code/pull/18102)) by @wenshao
- design: record touch follow-up suggestion landing ([#18103](https://github.com/QwenLM/qwen-code/pull/18103)) by @wenshao
- test(web-shell): close #18088 hover-status follow-ups (doc sync + precedence pins) ([#18093](https://github.com/QwenLM/qwen-code/pull/18093)) by @wenshao
- mods: add an example Mod that shows output in Chinese ([#18150](https://github.com/QwenLM/qwen-code/pull/18150)) by @qqqys
- agents: add rules for disposable background services ([#18168](https://github.com/QwenLM/qwen-code/pull/18168)) by @doudouOUC
- managed-agent: design widening Action parking coverage and confirm its pre-start checks ([#18151](https://github.com/QwenLM/qwen-code/pull/18151)) by @doudouOUC
- agents: scope disposable MySQL rules to managed-agent-server ([#18183](https://github.com/QwenLM/qwen-code/pull/18183)) by @doudouOUC
- managed-agent: schedule MCP reclamation guard for Action parks ([#18186](https://github.com/QwenLM/qwen-code/pull/18186)) by @doudouOUC
- verify-pr: add tiered microVM design, trust classification, lifecycle gate, and backend planners ([#18181](https://github.com/QwenLM/qwen-code/pull/18181)) by @wenshao
- managed-agent: scope S5 Hooks parking and confirm its pre-start checks ([#18218](https://github.com/QwenLM/qwen-code/pull/18218)) by @doudouOUC
- cli: add tiered sandbox execution for PR reviews ([#18226](https://github.com/QwenLM/qwen-code/pull/18226)) by @wenshao
- managed-agent: design S8a Shell approval parking and confirm its pre-start checks ([#18279](https://github.com/QwenLM/qwen-code/pull/18279)) by @doudouOUC
- channels: mark GitHub registration-identity keying design merged (#17775) ([#17923](https://github.com/QwenLM/qwen-code/pull/17923)) by @wenshao
- cli: add guest-exec UDS bridge for microVM review execution ([#18280](https://github.com/QwenLM/qwen-code/pull/18280)) by @wenshao

#### Internal Changes

- test(channels): correct two DingTalk witness descriptions that read against the code ([#18046](https://github.com/QwenLM/qwen-code/pull/18046)) by @wenshao
- test(cli): isolate web-templates builds asynchronously in HTML export test ([#18104](https://github.com/QwenLM/qwen-code/pull/18104)) by @wenshao
- chore(managed-agent): retire K8s harness deployment templates and clean up archived CSI remnants ([#18118](https://github.com/QwenLM/qwen-code/pull/18118)) by @doudouOUC
- refactor(managed-agent): de-hash identity columns with bounded VARCHAR and canonical refs ([#18058](https://github.com/QwenLM/qwen-code/pull/18058)) by @doudouOUC
- test(managed-agent): wait for the resumed wake Turn to free the Session before closing ([#18233](https://github.com/QwenLM/qwen-code/pull/18233)) by @doudouOUC
- test(serve): Split Hosted Harness Session tests ([#18216](https://github.com/QwenLM/qwen-code/pull/18216)) by @doudouOUC
- test(managed-agent): pin public-children Shell parking and confirm S8a pre-start checks ([#18231](https://github.com/QwenLM/qwen-code/pull/18231)) by @doudouOUC
- test(managed-agent): Add real-process Action parking acceptance ([#18276](https://github.com/QwenLM/qwen-code/pull/18276)) by @doudouOUC
- refactor(runtime-broker): Type measurement diagnostics metadata ([#18278](https://github.com/QwenLM/qwen-code/pull/18278)) by @doudouOUC
- refactor(serve): Split Hosted Harness Session by responsibility ([#18290](https://github.com/QwenLM/qwen-code/pull/18290)) by @doudouOUC
- test(triage): supply HAS_BOT_PAT in re-run workflow fixtures ([#18328](https://github.com/QwenLM/qwen-code/pull/18328)) by @qqqys
- refactor(managed-agent): Simplify Java type references ([#18325](https://github.com/QwenLM/qwen-code/pull/18325)) by @doudouOUC
- refactor(managed-agent): Make closed JSON fields explicit ([#18267](https://github.com/QwenLM/qwen-code/pull/18267)) by @doudouOUC
- test(serve): pin the clock in scheduled-tasks reseat assertions ([#18315](https://github.com/QwenLM/qwen-code/pull/18315)) by @yiliang114
- test(ci): harden Maven helper failure coverage ([#18143](https://github.com/QwenLM/qwen-code/pull/18143)) by @wenshao
- test(e2e): keep the host-load gate out of daemon fixture session creation ([#18308](https://github.com/QwenLM/qwen-code/pull/18308)) by @yiliang114
- test(serve): pin the embed force-close path and document the drain pairing-teardown contract ([#18275](https://github.com/QwenLM/qwen-code/pull/18275)) by @wenshao
- test(e2e): pin UserPromptSubmit to once per user message ([#18363](https://github.com/QwenLM/qwen-code/pull/18363)) by @yiliang114
- test(core): await run settlement before cleaning workflow-runner temp dirs ([#18371](https://github.com/QwenLM/qwen-code/pull/18371)) by @wenshao
- test(integration): skip input history suite in Docker ([#18395](https://github.com/QwenLM/qwen-code/pull/18395)) by @yiliang114

**Full Changelog**: https://github.com/QwenLM/qwen-code/compare/v0.28.4...v0.28.6

## [0.28.4](https://github.com/QwenLM/qwen-code/releases/tag/v0.28.4) - 2026-11-22

### Highlights

- Web Shell local daemon mode adds a workspace artifact library page with progressive scanning and streaming updates. ([#18071](https://github.com/QwenLM/qwen-code/pull/18071))
- Web Shell chat adds a shared ChatSurface, Continue badges, suggestion chips, and mobile layout fixes for sessions. ([#17952](https://github.com/QwenLM/qwen-code/pull/17952), [#18044](https://github.com/QwenLM/qwen-code/pull/18044), [#17918](https://github.com/QwenLM/qwen-code/pull/17918), [#17883](https://github.com/QwenLM/qwen-code/pull/17883), [#18011](https://github.com/QwenLM/qwen-code/pull/18011))
- Core adds built-in Gemini 4 reasoning defaults. ([#18039](https://github.com/QwenLM/qwen-code/pull/18039))
- Local Runtime now creates its state directory at process spawn with owner-private permissions. ([#17964](https://github.com/QwenLM/qwen-code/pull/17964))
- Command migration creates Markdown destinations exclusively and preserves the original TOML on destination conflicts. ([#17873](https://github.com/QwenLM/qwen-code/pull/17873))
- Extensions now load manifests saved with a UTF-8 BOM. ([#15786](https://github.com/QwenLM/qwen-code/pull/15786))

### Breaking Changes

No known breaking changes.

### Web Shell

Improves the Web Shell chat experience with session continuation, artifact browsing, mobile layout, suggestion chips, and clearer status cues.

- web-shell: keep mobile Send above software keyboard ([#17883](https://github.com/QwenLM/qwen-code/pull/17883))
- Adds a tappable suggestion chip in Web Shell composers so touch users can insert and edit follow-up suggestions before sending. ([#17918](https://github.com/QwenLM/qwen-code/pull/17918))
- Web Shell now renders Mod rewrites of expanded thinking rows while preserving the original stored thought and collapsed Done thinking line. ([#17920](https://github.com/QwenLM/qwen-code/pull/17920))
- web-shell: update sidebar logo for dark theme ([#17935](https://github.com/QwenLM/qwen-code/pull/17935))
- Web Shell adds a shared ChatSurface chat column that renders transcript, approvals, questions, and composer from session state. ([#17952](https://github.com/QwenLM/qwen-code/pull/17952))
- web-shell: compact automatic trigger messages ([#17970](https://github.com/QwenLM/qwen-code/pull/17970))
- Gives session titles more space on mobile and desktop by moving optional row actions into the More menu. ([#18011](https://github.com/QwenLM/qwen-code/pull/18011))
- Web Shell sidebar now shows a Continue badge for sessions whose last turn was interrupted and needs continuation. ([#18044](https://github.com/QwenLM/qwen-code/pull/18044))
- web-shell: scope ChatSurface admission locks to the owning session and bind loadOlder ([#18066](https://github.com/QwenLM/qwen-code/pull/18066))
- web-shell: align session hover status with the row's status cues ([#18070](https://github.com/QwenLM/qwen-code/pull/18070))
- Adds the workspace artifact library page in Web Shell local daemon mode, with progressive scanning and streaming updates. ([#18071](https://github.com/QwenLM/qwen-code/pull/18071))
- web-shell: use running color for active work ([#18072](https://github.com/QwenLM/qwen-code/pull/18072))

### Managed Agent and Hosted Harness

Fixes hosted session races, preflight configuration, permissions, telemetry channels, and storage identifiers for Managed Agent environments.

- managed-agent: close over the resources a config_install record names ([#17468](https://github.com/QwenLM/qwen-code/pull/17468))
- Fixes a Hosted Harness race by using one lock when building, closing, and adopting the lazily built client. ([#17961](https://github.com/QwenLM/qwen-code/pull/17961))
- Managed-agent preflight now treats a blank workspace-cwd as unconfigured instead of using the current working directory, and docs now match shipped state-directory rules. ([#17965](https://github.com/QwenLM/qwen-code/pull/17965))
- Durable preflight fixtures now skip cleanly when nobody cannot be resolved, use explicit 0755 permissions, and docs clarify service-user ownership expectations. ([#18020](https://github.com/QwenLM/qwen-code/pull/18020))
- Adds a managed telemetry client-channel value so Managed Agent sessions can be distinguished from ordinary daemon traffic. ([#18022](https://github.com/QwenLM/qwen-code/pull/18022))
- Managed-agent OSS objects now use readable tenant, workspace, and session identifiers in keys, making bucket contents easier to inspect. ([#18048](https://github.com/QwenLM/qwen-code/pull/18048))

### Core runtime and models

Updates command migration, local Runtime state permissions, tool-output recovery, transcript performance, and Gemini 4 reasoning defaults.

- Command migration now creates Markdown destinations exclusively and preserves the original TOML when a destination conflict exists. ([#17873](https://github.com/QwenLM/qwen-code/pull/17873))
- core: protect persisted tool-output recovery ([#17875](https://github.com/QwenLM/qwen-code/pull/17875))
- Caches oversized transcript indexes in a separate bounded class so large indexes no longer block small-session hook retention. ([#17910](https://github.com/QwenLM/qwen-code/pull/17910))
- Creates the local Runtime state directory at process spawn with owner-private permissions instead of during provider creation. ([#17964](https://github.com/QwenLM/qwen-code/pull/17964))
- core: add built-in Gemini 4 reasoning defaults ([#18039](https://github.com/QwenLM/qwen-code/pull/18039))

### Extensions and channels

Improves extension manifest loading and ACP channel liveness handling for busy agents.

- extensions: load extension manifests saved with a UTF-8 BOM ([#15786](https://github.com/QwenLM/qwen-code/pull/15786))
- Lets ACP channel liveness treat busy agents as healthy longer and records evidence when channels are closed. ([#18028](https://github.com/QwenLM/qwen-code/pull/18028))

### Sessions and approvals

- Docs now state that running interactive sessions automatically pick up mcpServers changes, with restart kept only as a troubleshooting fallback. ([#17743](https://github.com/QwenLM/qwen-code/pull/17743))
- serve: refine create_sub_session workspace approvals ([#17863](https://github.com/QwenLM/qwen-code/pull/17863))

### Autofix evidence

Strips terminal control characters and Unicode Bidi overrides from Autofix failed-check evidence before display.

- Autofix failed-check evidence now strips terminal control characters and Unicode Bidi overrides from log excerpts before display. ([#16748](https://github.com/QwenLM/qwen-code/pull/16748))

### Other Changes

- ci: use live review bot for manual re-review ([#17848](https://github.com/QwenLM/qwen-code/pull/17848))
- Stabilizes the required Managed Agent check name as Managed Agent gate and prevents skipped or no-suite review runs from overwriting real results. ([#17865](https://github.com/QwenLM/qwen-code/pull/17865))
- Replaces the receipt-catalog SpotBugs exclusion with an explicit assertion while keeping the HTTP 400 contract for missing receipt bytes unchanged. ([#17919](https://github.com/QwenLM/qwen-code/pull/17919))
- Updates identity de-hash design docs to correct workspace and storage budgets and record duplicate-key constraints before VARCHAR conversion. ([#17960](https://github.com/QwenLM/qwen-code/pull/17960))
- Makes RocketMQ stop checks wait for listeners to clear instead of immediately rebinding ports, reducing flaky CI failures. ([#17967](https://github.com/QwenLM/qwen-code/pull/17967))
- Release retries can resume after a partial publish by reusing a matching release branch and publishing remaining packages; divergent same-version trees are still rejected. ([#17951](https://github.com/QwenLM/qwen-code/pull/17951))
- Managed-agent identity storage removes redundant same-row hash key columns and rebuilds affected unique keys and indexes on raw identity columns without changing column order. ([#18019](https://github.com/QwenLM/qwen-code/pull/18019))
- ci: isolate verify scratch in runner temp ([#17879](https://github.com/QwenLM/qwen-code/pull/17879))
- web-shell: deliver per-turn assistant feedback to telemetry ([#18021](https://github.com/QwenLM/qwen-code/pull/18021))
- refactor(managed-agent): drop dead and redundant schema objects ([#18041](https://github.com/QwenLM/qwen-code/pull/18041))
- test(channels): make four managed DingTalk witnesses exclude what they claim ([#17968](https://github.com/QwenLM/qwen-code/pull/17968))
- CI verification now fails clearly when the scratch directory is not prepared instead of silently using shared OS temp space. ([#18040](https://github.com/QwenLM/qwen-code/pull/18040))
- The DingTalk recent-window cap test timeout is raised to 120 seconds and pinned to reduce flaky CI failures. ([#17837](https://github.com/QwenLM/qwen-code/pull/17837))
- The CLI restart-recovery crash test now waits for transcript and partial-response state before killing the daemon. ([#18049](https://github.com/QwenLM/qwen-code/pull/18049))
- Documentation now proposes a read-only workspace artifact library page for Web Shell local daemon mode. ([#18036](https://github.com/QwenLM/qwen-code/pull/18036))
- Adds bilingual design documentation for managed-agent Action parking in stateless Hosted Harness Phase 4. ([#18047](https://github.com/QwenLM/qwen-code/pull/18047))
- Marks the workspace artifact library design as accepted but not yet implemented in bilingual documentation. ([#18063](https://github.com/QwenLM/qwen-code/pull/18063))
- Restores green CI builds by updating the document export renderer size budget for ChatSurface copy. ([#18067](https://github.com/QwenLM/qwen-code/pull/18067))
- Fixes nightly desktop release checks by re-pinning the RHEL 10 rpm build root to a current CentOS Stream 10 digest. ([#18069](https://github.com/QwenLM/qwen-code/pull/18069))
- Fixes macOS e2e tests for qwen serve assistant feedback telemetry by using real workspace transcript paths. ([#18074](https://github.com/QwenLM/qwen-code/pull/18074))
- test(managed-agent): gate the four durable existing-dir preflight tests to Linux ([#18076](https://github.com/QwenLM/qwen-code/pull/18076))
- refactor(managed-agent): move publication OSS scope naming to the contract ([#18085](https://github.com/QwenLM/qwen-code/pull/18085))
- test(integration): deflake the SIGKILL restart-recovery case (#18055) ([#18057](https://github.com/QwenLM/qwen-code/pull/18057))
- test(cli): deflake the admitted-mutation idle-timer case (#18053) ([#18056](https://github.com/QwenLM/qwen-code/pull/18056))
- Updates design docs to mark the automatic-trigger message as landed and align renderer-budget history with implemented behavior. ([#18080](https://github.com/QwenLM/qwen-code/pull/18080))
- Makes self-hosted Java CI jobs rebuild a writable job-local Maven repository and safely fall back when cache reuse fails. ([#18065](https://github.com/QwenLM/qwen-code/pull/18065))

### 中文摘要

#### 亮点

- Web Shell 本地 daemon 模式新增 workspace artifact library 页面，支持渐进式扫描与流式更新。 ([#18071](https://github.com/QwenLM/qwen-code/pull/18071))
- Web Shell 新增共享 ChatSurface、Continue 标记、suggestion chips，并优化移动端布局。 ([#17952](https://github.com/QwenLM/qwen-code/pull/17952), [#18044](https://github.com/QwenLM/qwen-code/pull/18044), [#17918](https://github.com/QwenLM/qwen-code/pull/17918), [#17883](https://github.com/QwenLM/qwen-code/pull/17883), [#18011](https://github.com/QwenLM/qwen-code/pull/18011))
- Core 新增内置 Gemini 4 reasoning 默认设置。 ([#18039](https://github.com/QwenLM/qwen-code/pull/18039))
- 本地 Runtime 现在在进程启动时创建状态目录，并仅允许属主访问。 ([#17964](https://github.com/QwenLM/qwen-code/pull/17964))
- 命令迁移现在独占创建 Markdown 目标，冲突时保留原有 TOML。 ([#17873](https://github.com/QwenLM/qwen-code/pull/17873))
- Extensions 现在可加载保存为 UTF-8 BOM 的 manifest。 ([#15786](https://github.com/QwenLM/qwen-code/pull/15786))

#### Web Shell

改进 Web Shell 聊天体验，新增会话继续、工件浏览、移动端布局、suggestion chips 和更清晰的状态提示。

- web-shell: keep mobile Send above software keyboard ([#17883](https://github.com/QwenLM/qwen-code/pull/17883))
- Web Shell 输入框新增可点按的 suggestion chip，触控用户可插入并编辑 follow-up suggestion 后再发送。 ([#17918](https://github.com/QwenLM/qwen-code/pull/17918))
- Web Shell 现在可渲染展开的 thinking 行的 Mod 重写，同时保留原始存储内容和折叠的 Done thinking 行。 ([#17920](https://github.com/QwenLM/qwen-code/pull/17920))
- web-shell: update sidebar logo for dark theme ([#17935](https://github.com/QwenLM/qwen-code/pull/17935))
- Web Shell 新增共享 ChatSurface 聊天列，可根据会话状态渲染转录、审批、提问和输入区。 ([#17952](https://github.com/QwenLM/qwen-code/pull/17952))
- web-shell: compact automatic trigger messages ([#17970](https://github.com/QwenLM/qwen-code/pull/17970))
- 在移动端和桌面端为会话标题留出更多空间，并将可选操作移入 More 菜单。 ([#18011](https://github.com/QwenLM/qwen-code/pull/18011))
- Web Shell 侧边栏会为上次回合被中断、需要继续的会话显示 Continue 标记。 ([#18044](https://github.com/QwenLM/qwen-code/pull/18044))
- web-shell: scope ChatSurface admission locks to the owning session and bind loadOlder ([#18066](https://github.com/QwenLM/qwen-code/pull/18066))
- web-shell: align session hover status with the row's status cues ([#18070](https://github.com/QwenLM/qwen-code/pull/18070))
- Web Shell 本地 daemon 模式新增 workspace artifact library 页面，支持渐进式扫描与流式更新。 ([#18071](https://github.com/QwenLM/qwen-code/pull/18071))
- web-shell: use running color for active work ([#18072](https://github.com/QwenLM/qwen-code/pull/18072))

#### Managed Agent 与 Hosted Harness

修复托管会话竞态、预检配置、权限、遥测通道和存储标识，提升 Managed Agent 环境可靠性。

- managed-agent: close over the resources a config_install record names ([#17468](https://github.com/QwenLM/qwen-code/pull/17468))
- 修复 Hosted Harness 竞态，在构建、关闭和接管延迟创建的客户端时统一使用同一个锁。 ([#17961](https://github.com/QwenLM/qwen-code/pull/17961))
- managed-agent 将空白的 workspace-cwd 视为未配置，而不是使用当前工作目录，并同步预检文档。 ([#17965](https://github.com/QwenLM/qwen-code/pull/17965))
- 持久预检 fixture 在无法解析 nobody 时跳过，使用显式 0755 权限，并说明 service-user 的所有者期望。 ([#18020](https://github.com/QwenLM/qwen-code/pull/18020))
- 新增 managed 遥测 client-channel 值，以便区分 Managed Agent 会话与普通 daemon 流量。 ([#18022](https://github.com/QwenLM/qwen-code/pull/18022))
- Managed-agent 的 OSS 对象键改用可读的 tenant、workspace 和 session 标识，便于运维查看。 ([#18048](https://github.com/QwenLM/qwen-code/pull/18048))

#### 核心运行时与模型

更新命令迁移、本地 Runtime 状态目录权限、工具输出恢复、转录性能以及 Gemini 4 推理默认值。

- 命令迁移现在独占创建 Markdown 目标文件，遇到目标冲突时保留原有 TOML。 ([#17873](https://github.com/QwenLM/qwen-code/pull/17873))
- core: protect persisted tool-output recovery ([#17875](https://github.com/QwenLM/qwen-code/pull/17875))
- 将超大 transcript index 放入独立受限缓存类，避免大索引阻塞小会话的 hook 保留。 ([#17910](https://github.com/QwenLM/qwen-code/pull/17910))
- 在本地 Runtime 进程启动时创建状态目录并使用仅属主可访问权限，而不是在 provider 创建时创建。 ([#17964](https://github.com/QwenLM/qwen-code/pull/17964))
- core: add built-in Gemini 4 reasoning defaults ([#18039](https://github.com/QwenLM/qwen-code/pull/18039))

#### 扩展与通道

改进扩展清单加载，并优化繁忙 agent 的 ACP 通道存活检测。

- extensions: load extension manifests saved with a UTF-8 BOM ([#15786](https://github.com/QwenLM/qwen-code/pull/15786))
- 让 ACP 通道存活检测将繁忙 agent 视为暂时健康，并在关闭通道时记录证据。 ([#18028](https://github.com/QwenLM/qwen-code/pull/18028))

#### 会话与审批

- 文档现在说明运行中的交互式会话会自动应用 mcpServers 更改，重启仅作为故障排查手段。 ([#17743](https://github.com/QwenLM/qwen-code/pull/17743))
- serve: refine create_sub_session workspace approvals ([#17863](https://github.com/QwenLM/qwen-code/pull/17863))

#### Autofix 证据

Autofix 失败检查证据在展示前会移除终端控制字符和 Unicode Bidi 覆盖字符。

- Autofix 失败检查证据会在展示前移除日志摘录中的终端控制字符和 Unicode Bidi 覆盖字符。 ([#16748](https://github.com/QwenLM/qwen-code/pull/16748))

#### 其他变更

- ci: use live review bot for manual re-review ([#17848](https://github.com/QwenLM/qwen-code/pull/17848))
- 将必需的 Managed Agent 检查名称稳定为 Managed Agent gate，并防止跳过或无套件的审查运行覆盖真实结果。 ([#17865](https://github.com/QwenLM/qwen-code/pull/17865))
- 用显式断言替代 receipt-catalog 的 SpotBugs 排除，同时保持缺少 receipt 字节时返回 HTTP 400 的行为不变。 ([#17919](https://github.com/QwenLM/qwen-code/pull/17919))
- 更新 identity de-hash 设计文档，修正 workspace 和 storage 预算，并记录 VARCHAR 转换前的重复键约束。 ([#17960](https://github.com/QwenLM/qwen-code/pull/17960))
- 让 RocketMQ 停止检查等待 listener 清理完成，而不是立即重新绑定端口，减少 CI 偶发失败。 ([#17967](https://github.com/QwenLM/qwen-code/pull/17967))
- 发布重试可在部分发布后恢复：匹配时复用现有 release branch 并发布剩余包；同版本内容不一致仍会被拒绝。 ([#17951](https://github.com/QwenLM/qwen-code/pull/17951))
- managed-agent 移除仅重复本行原始身份列的哈希键列，并在原始身份列上重建唯一键和索引，保持列顺序。 ([#18019](https://github.com/QwenLM/qwen-code/pull/18019))
- ci: isolate verify scratch in runner temp ([#17879](https://github.com/QwenLM/qwen-code/pull/17879))
- web-shell: deliver per-turn assistant feedback to telemetry ([#18021](https://github.com/QwenLM/qwen-code/pull/18021))
- refactor(managed-agent): drop dead and redundant schema objects ([#18041](https://github.com/QwenLM/qwen-code/pull/18041))
- test(channels): make four managed DingTalk witnesses exclude what they claim ([#17968](https://github.com/QwenLM/qwen-code/pull/17968))
- CI 校验在 scratch 目录未准备好时会明确失败，而不是静默使用共享 OS 临时空间。 ([#18040](https://github.com/QwenLM/qwen-code/pull/18040))
- DingTalk recent-window cap 测试超时被提高到 120 秒并固定，以减少 CI 偶发失败。 ([#17837](https://github.com/QwenLM/qwen-code/pull/17837))
- CLI 重启恢复崩溃测试现在会先等待会话记录和部分响应状态就绪，再终止 daemon。 ([#18049](https://github.com/QwenLM/qwen-code/pull/18049))
- 新增设计文档，提议在 Web Shell 本地 daemon 模式下提供只读的 workspace 工件库页面。 ([#18036](https://github.com/QwenLM/qwen-code/pull/18036))
- 新增 managed-agent 在 stateless Hosted Harness Phase 4 的 Action parking 双语设计文档。 ([#18047](https://github.com/QwenLM/qwen-code/pull/18047))
- 将 workspace artifact library 双语设计文档状态更新为 accepted 且尚未实现。 ([#18063](https://github.com/QwenLM/qwen-code/pull/18063))
- 恢复 CI 构建，更新文档导出渲染大小预算以适配 ChatSurface 复制。 ([#18067](https://github.com/QwenLM/qwen-code/pull/18067))
- 通过重新固定 RHEL 10 rpm 构建根镜像到当前 CentOS Stream 10 digest，修复桌面发布夜间检查。 ([#18069](https://github.com/QwenLM/qwen-code/pull/18069))
- 修复 macOS e2e 中 qwen serve assistant feedback telemetry 的 transcript 路径检查。 ([#18074](https://github.com/QwenLM/qwen-code/pull/18074))
- test(managed-agent): gate the four durable existing-dir preflight tests to Linux ([#18076](https://github.com/QwenLM/qwen-code/pull/18076))
- refactor(managed-agent): move publication OSS scope naming to the contract ([#18085](https://github.com/QwenLM/qwen-code/pull/18085))
- test(integration): deflake the SIGKILL restart-recovery case (#18055) ([#18057](https://github.com/QwenLM/qwen-code/pull/18057))
- test(cli): deflake the admitted-mutation idle-timer case (#18053) ([#18056](https://github.com/QwenLM/qwen-code/pull/18056))
- 更新设计文档，将 automatic-trigger message 标记为已落地，并使 renderer-budget 历史说明与已实现行为一致。 ([#18080](https://github.com/QwenLM/qwen-code/pull/18080))
- 自托管 Java CI 作业会重建可写的作业本地 Maven 仓库，缓存复用失败时安全回退。 ([#18065](https://github.com/QwenLM/qwen-code/pull/18065))

### Complete Change List (54 pull requests)

#### Features

- serve,web-shell: draw Mod rewrites of thinking rows ([#17920](https://github.com/QwenLM/qwen-code/pull/17920)) by @qqqys
- web-shell: deliver per-turn assistant feedback to telemetry ([#18021](https://github.com/QwenLM/qwen-code/pull/18021)) by @wenshao
- web-shell: update sidebar logo for dark theme ([#17935](https://github.com/QwenLM/qwen-code/pull/17935)) by @wenshao
- core: add built-in Gemini 4 reasoning defaults ([#18039](https://github.com/QwenLM/qwen-code/pull/18039)) by @wenshao
- web-shell: mark sessions needing continuation in the sidebar ([#18044](https://github.com/QwenLM/qwen-code/pull/18044)) by @wenshao
- web-shell: add the contract-driven ChatSurface chat column ([#17952](https://github.com/QwenLM/qwen-code/pull/17952)) by @wenshao
- web-shell: compact automatic trigger messages ([#17970](https://github.com/QwenLM/qwen-code/pull/17970)) by @wenshao
- web-shell: scope ChatSurface admission locks to the owning session and bind loadOlder ([#18066](https://github.com/QwenLM/qwen-code/pull/18066)) by @wenshao
- web-shell: accept follow-up suggestions on touch composers ([#17918](https://github.com/QwenLM/qwen-code/pull/17918)) by @wenshao
- cli: attribute Managed Agent sessions to the managed telemetry channel ([#18022](https://github.com/QwenLM/qwen-code/pull/18022)) by @wenshao
- web-shell: implement the local-daemon workspace artifact library page ([#18071](https://github.com/QwenLM/qwen-code/pull/18071)) by @wenshao

#### Bug Fixes

- ci: use live review bot for manual re-review ([#17848](https://github.com/QwenLM/qwen-code/pull/17848)) by @yiliang114
- refactor(managed-agent-server): retire the receipt-catalog SpotBugs exclusion with an analyzer-visible assertion ([#17919](https://github.com/QwenLM/qwen-code/pull/17919)) by @wenshao
- managed-agent: hand the Hosted Harness client over under one lock ([#17961](https://github.com/QwenLM/qwen-code/pull/17961)) by @doudouOUC
- cli: preserve command migration destinations ([#17873](https://github.com/QwenLM/qwen-code/pull/17873)) by @yiliang114
- managed-agent: create the ephemeral Runtime state directory at spawn, not at provider creation ([#17964](https://github.com/QwenLM/qwen-code/pull/17964)) by @wenshao
- release: resume a partial release instead of refusing its retry ([#17951](https://github.com/QwenLM/qwen-code/pull/17951)) by @yiliang114
- managed-agent: treat blank workspace-cwd as unconfigured and align preflight docs ([#17965](https://github.com/QwenLM/qwen-code/pull/17965)) by @yiliang114
- test(managed-agent): harden durable preflight fixtures ([#18020](https://github.com/QwenLM/qwen-code/pull/18020)) by @wenshao
- ci: isolate verify scratch in runner temp ([#17879](https://github.com/QwenLM/qwen-code/pull/17879)) by @yiliang114
- extensions: load extension manifests saved with a UTF-8 BOM ([#15786](https://github.com/QwenLM/qwen-code/pull/15786)) by @jaeminbird
- core: protect persisted tool-output recovery ([#17875](https://github.com/QwenLM/qwen-code/pull/17875)) by @yiliang114
- web-shell: keep mobile Send above software keyboard ([#17883](https://github.com/QwenLM/qwen-code/pull/17883)) by @yiliang114
- ci: refuse verification without a prepared scratch directory ([#18040](https://github.com/QwenLM/qwen-code/pull/18040)) by @yiliang114
- ci: strip terminal and Bidi controls from the autofix failed-check evidence ([#16748](https://github.com/QwenLM/qwen-code/pull/16748)) by @wenshao
- web-templates: re-track export renderer budget for ChatSurface copy ([#18067](https://github.com/QwenLM/qwen-code/pull/18067)) by @wenshao
- web-shell: prioritize session titles across devices ([#18011](https://github.com/QwenLM/qwen-code/pull/18011)) by @wenshao
- ci: re-pin the RHEL 10 rpm build root to the current stream10 digest ([#18069](https://github.com/QwenLM/qwen-code/pull/18069)) by @yiliang114
- managed-agent: close over the resources a config_install record names ([#17468](https://github.com/QwenLM/qwen-code/pull/17468)) by @yiliang114
- acp-bridge: tolerate busy agents in channel liveness and capture failure evidence ([#18028](https://github.com/QwenLM/qwen-code/pull/18028)) by @wenshao
- web-shell: use running color for active work ([#18072](https://github.com/QwenLM/qwen-code/pull/18072)) by @wenshao
- web-shell: align session hover status with the row's status cues ([#18070](https://github.com/QwenLM/qwen-code/pull/18070)) by @wenshao
- ci: isolate self-hosted Maven cache reuse ([#18065](https://github.com/QwenLM/qwen-code/pull/18065)) by @wenshao

#### Performance

- core: retain oversized transcript indexes in a bounded cache class ([#17910](https://github.com/QwenLM/qwen-code/pull/17910)) by @wenshao

#### Documentation

- managed-agent: correct identity budgets and record duplicate-key survey in de-hash design ([#17960](https://github.com/QwenLM/qwen-code/pull/17960)) by @doudouOUC
- mcp: drop outdated restart instructions after mcpServers hot-reload ([#17743](https://github.com/QwenLM/qwen-code/pull/17743)) by @Barzabel
- serve: refine create_sub_session workspace approvals ([#17863](https://github.com/QwenLM/qwen-code/pull/17863)) by @wenshao
- design the local-daemon workspace artifact library page ([#18036](https://github.com/QwenLM/qwen-code/pull/18036)) by @wenshao
- managed-agent: design Action parking (stateless Harness phase 4) ([#18047](https://github.com/QwenLM/qwen-code/pull/18047)) by @doudouOUC
- mark the workspace artifact library design accepted (#18036) ([#18063](https://github.com/QwenLM/qwen-code/pull/18063)) by @wenshao
- design: record automatic-trigger message landing ([#18080](https://github.com/QwenLM/qwen-code/pull/18080)) by @wenshao

#### Internal Changes

- ci(managed-agent): stabilize required gate name ([#17865](https://github.com/QwenLM/qwen-code/pull/17865)) by @yiliang114
- test(ci): wait for RocketMQ listeners to clear after stop ([#17967](https://github.com/QwenLM/qwen-code/pull/17967)) by @yiliang114
- refactor(managed-agent): drop redundant same-row identity hash keys ([#18019](https://github.com/QwenLM/qwen-code/pull/18019)) by @doudouOUC
- refactor(managed-agent): drop dead and redundant schema objects ([#18041](https://github.com/QwenLM/qwen-code/pull/18041)) by @doudouOUC
- test(channels): make four managed DingTalk witnesses exclude what they claim ([#17968](https://github.com/QwenLM/qwen-code/pull/17968)) by @wenshao
- test(channels): deflake the DingTalk recent-window cap case (#17834) ([#17837](https://github.com/QwenLM/qwen-code/pull/17837)) by @qwen-code-dev-bot
- refactor(managed-agent): use plaintext identity segments in OSS object keys ([#18048](https://github.com/QwenLM/qwen-code/pull/18048)) by @doudouOUC
- test(cli): synchronize restart recovery crash fixture ([#18049](https://github.com/QwenLM/qwen-code/pull/18049)) by @wenshao
- test(e2e): resolve the feedback transcript path by realpath on macOS ([#18074](https://github.com/QwenLM/qwen-code/pull/18074)) by @yiliang114
- test(managed-agent): gate the four durable existing-dir preflight tests to Linux ([#18076](https://github.com/QwenLM/qwen-code/pull/18076)) by @yiliang114
- refactor(managed-agent): move publication OSS scope naming to the contract ([#18085](https://github.com/QwenLM/qwen-code/pull/18085)) by @yiliang114
- test(integration): deflake the SIGKILL restart-recovery case (#18055) ([#18057](https://github.com/QwenLM/qwen-code/pull/18057)) by @qwen-code-dev-bot
- test(cli): deflake the admitted-mutation idle-timer case (#18053) ([#18056](https://github.com/QwenLM/qwen-code/pull/18056)) by @qwen-code-dev-bot

### New Contributors

- @jaeminbird made their first contribution in [#15786](https://github.com/QwenLM/qwen-code/pull/15786)

**Full Changelog**: https://github.com/QwenLM/qwen-code/compare/v0.28.3...v0.28.4

## [0.28.3](https://github.com/QwenLM/qwen-code/releases/tag/v0.28.3) - 2026-11-21

### Highlights

_See the complete change list below._

### Breaking Changes

No known breaking changes.

### Complete Change List

#### Features

- feat(web-shell): explain background tasks from the composer chips ([#17398](https://github.com/QwenLM/qwen-code/pull/17398)) by @wenshao
- Adds the backend-neutral unified chat surface contract and capability guards for Web Shell, with no user-visible behavior change yet. ([#17520](https://github.com/QwenLM/qwen-code/pull/17520)) by @wenshao
- feat(channels): add GitHub as the third managed channel adapter ([#17511](https://github.com/QwenLM/qwen-code/pull/17511)) by @wenshao
- Lets Generated UI cards preserve view state across page reloads, reopened conversations, and forks. ([#17522](https://github.com/QwenLM/qwen-code/pull/17522)) by @qqqys
- feat(web-shell): send to another session with /send ([#17539](https://github.com/QwenLM/qwen-code/pull/17539)) by @qqqys
- Removes daemon dependencies from shared approval and composer components so the managed chat kernel can use them without loading daemon code. ([#17661](https://github.com/QwenLM/qwen-code/pull/17661)) by @wenshao
- Adds a send-only Generic Webhook Channel that posts notification, prompt, and scheduled-task results as JSON to a configured HTTPS endpoint, with optional Bearer authentication. ([#17610](https://github.com/QwenLM/qwen-code/pull/17610)) by @jkxiao
- Managed agents now notify owners when attachments are retired and classify suspension age-out waits with control-plane wait codes. ([#17681](https://github.com/QwenLM/qwen-code/pull/17681)) by @doudouOUC
- Adds Generic Webhook destinations in the Web Shell Channel editor, with endpoint URL, optional Bearer token, and local/private receiver options. ([#17405](https://github.com/QwenLM/qwen-code/pull/17405)) by @jkxiao
- Session switching now shows the artifact count immediately from session metadata, before full loading completes. ([#17518](https://github.com/QwenLM/qwen-code/pull/17518)) by @wenshao
- Enables Mods in ACP sessions for qwen --acp, Zed, and the VS Code companion when experimental.mods is enabled. ([#17693](https://github.com/QwenLM/qwen-code/pull/17693)) by @qqqys
- Applies the --max-sse-connections admission budget to all daemon stream surfaces, with shared occupancy accounting and logged refusal when the limit is exceeded. ([#17662](https://github.com/QwenLM/qwen-code/pull/17662)) by @wenshao
- Adds an experimental WeCom managed-channel adapter that routes private-chat messages into bound Managed Agent Sessions and returns replies over the authenticated WebSocket. ([#17441](https://github.com/QwenLM/qwen-code/pull/17441)) by @wenshao
- Installs and pins default Workspace Skills from an optional catalog when a Workspace Session is created without caller-provided Skills or an explicit pin list. ([#17703](https://github.com/QwenLM/qwen-code/pull/17703)) by @doudouOUC
- Adds a status-tinted Goal marker to Web Shell sidebar session rows so sessions with active Goals are recognizable and can be opened from the marker. ([#17515](https://github.com/QwenLM/qwen-code/pull/17515)) by @wenshao
- Adds a Traditional Chinese UI locale to Web Shell and VS Code companion chrome, with zh-TW, zh-HK, zh-MO, and zh-Hant resolving to 繁體中文 [zh-TW]. ([#17421](https://github.com/QwenLM/qwen-code/pull/17421)) by @callmeYe
- Marks shortened inbound messages from WeCom, DingTalk, and GitHub managed adapters with a truncation notice while keeping them within character and byte limits. ([#17726](https://github.com/QwenLM/qwen-code/pull/17726)) by @wenshao
- Hosted Harness now suspends idle managed-agent sessions after active work drains and cold-opens them on the next request. ([#17690](https://github.com/QwenLM/qwen-code/pull/17690)) by @doudouOUC
- Adds an opt-in setting that skips models exhausted by capacity errors for the rest of the turn and re-probes them on the next turn. ([#17377](https://github.com/QwenLM/qwen-code/pull/17377)) by @wenshao
- Binds DingTalk persisted ledger to registration identity so pending messages are not replayed under a different registration of the same robot app. ([#17742](https://github.com/QwenLM/qwen-code/pull/17742)) by @wenshao
- Adds an inject channel dispatchMode that delivers incoming messages to the running turn so the agent can read them at the next tool-batch boundary. ([#15634](https://github.com/QwenLM/qwen-code/pull/15634)) by @Eric-GoodBoy-Tech
- Adds a workspace artifact library to the Managed Agent Web UI for browsing, previewing, and downloading artifacts across sessions. ([#17728](https://github.com/QwenLM/qwen-code/pull/17728)) by @wenshao
- Adds opt-in native screen-reader presentation for the CLI with keyboard navigation, stable completed-reply announcements, and semantic history while Ink remains default. ([#17500](https://github.com/QwenLM/qwen-code/pull/17500)) by @chiga0
- Moves the Artifacts (N) header entry to the right panel so clicking it toggles a dedicated session-scoped Artifacts list tab. ([#17689](https://github.com/QwenLM/qwen-code/pull/17689)) by @wenshao
- Adds the daemon chat intent lifecycle core so submit, cancel, approval, and question states are settled from authoritative evidence rather than transport responses alone. ([#17709](https://github.com/QwenLM/qwen-code/pull/17709)) by @wenshao
- Wakes the Managed Session bound to a watched pull request with private prompts when CI fails, conflicts appear, or the head changes, without posting publicly. ([#17665](https://github.com/QwenLM/qwen-code/pull/17665)) by @wenshao
- Adds an opt-in setting, qwen.managed-agent.runtime-broker.mcp-parking.enabled, to keep idle MCP connections across suspension so reopened sessions reuse them. ([#17749](https://github.com/QwenLM/qwen-code/pull/17749)) by @doudouOUC
- Shows a workflow's declared meta.phases as Not started lanes before they begin, then replaces each lane when the script reaches that phase. ([#17782](https://github.com/QwenLM/qwen-code/pull/17782)) by @qqqys
- Adds managed-agent support for external Shell workers to publish control-plane events. ([#17478](https://github.com/QwenLM/qwen-code/pull/17478)) by @yiliang114
- Adds an off-by-default QQ bot option exposing tools for agents to send local files, images, videos, and voice messages. ([#15450](https://github.com/QwenLM/qwen-code/pull/15450)) by @Eric-GoodBoy-Tech
- Adds a Microsoft Teams channel extension with personal chats, group mentions, thread isolation, and createTeamsIngress host webhook setup. ([#15620](https://github.com/QwenLM/qwen-code/pull/15620)) by @XIQIXIQIXIQI
- feat(telemetry): record OpenRouter routing backend and generation id ([#16495](https://github.com/QwenLM/qwen-code/pull/16495)) by @2SinceJuly
- WebShell transcripts expose an optional overscan prop so hosts can tune or disable the offscreen row buffer for virtualized message lists. ([#17807](https://github.com/QwenLM/qwen-code/pull/17807)) by @callmeYe
- DingTalk managed-agent replies now render as a single editable native card that updates as more reply segments arrive, instead of plain text messages. ([#17748](https://github.com/QwenLM/qwen-code/pull/17748)) by @wenshao
- feat(core): name the output budget when truncation rejects a write ([#16632](https://github.com/QwenLM/qwen-code/pull/16632)) by @xxwtiancai
- feat(web-shell): let hosts disable the composer glow ([#17814](https://github.com/QwenLM/qwen-code/pull/17814)) by @callmeYe
- feat(core): run ACP sessions on the shared agent loop by default ([#17744](https://github.com/QwenLM/qwen-code/pull/17744)) by @qqqys
- feat(cli): run background workflows in headless mode ([#17809](https://github.com/QwenLM/qwen-code/pull/17809)) by @qqqys
- Shows Mod-rewritten assistant reply rows in the Web Shell while preserving original text for history, copy, search, and branching. ([#17718](https://github.com/QwenLM/qwen-code/pull/17718)) by @qqqys
- Adds a --timeout option to /model --vision for setting visionBridgeTimeoutMs, accepting seconds or ms-style values and applying immediately. ([#17830](https://github.com/QwenLM/qwen-code/pull/17830)) by @qqqys
- Adds the daemon chat controller so incoming daemon events are bound to the correct attempt before settling, preventing late events from affecting finished chat attempts. ([#17794](https://github.com/QwenLM/qwen-code/pull/17794)) by @wenshao
- Binds the managed GitHub adapter ledger to its registration identity so pending comments are not replayed under a different registration. ([#17775](https://github.com/QwenLM/qwen-code/pull/17775)) by @wenshao
- feat(managed-agent): clarify Web UI parity and wire local terminal ([#17795](https://github.com/QwenLM/qwen-code/pull/17795)) by @wenshao
- feat(managed-agent): stamp clean suspensions for wake dispatch ([#17908](https://github.com/QwenLM/qwen-code/pull/17908)) by @doudouOUC
- feat(core): run OpenTUI on the shared agent loop by default ([#17745](https://github.com/QwenLM/qwen-code/pull/17745)) by @qqqys
- feat(acp): end a tool-calling turn when queued input is sent now ([#17825](https://github.com/QwenLM/qwen-code/pull/17825)) by @qqqys
- feat(serve): add daemon restart recovery inbox ([#17677](https://github.com/QwenLM/qwen-code/pull/17677)) by @wenshao
- feat(web-shell): worktree carry metadata + snapshot-then-delete cleanup (#17237, P6 partial) ([#17533](https://github.com/QwenLM/qwen-code/pull/17533)) by @wenshao
- feat(acp): deliver pending async hook output on the default legacy round ([#17890](https://github.com/QwenLM/qwen-code/pull/17890)) by @wenshao
- feat(web-shell): bind the daemon chat controller to the session provider ([#17895](https://github.com/QwenLM/qwen-code/pull/17895)) by @wenshao
- feat(managed-agent): degrade process components per package in content-only extension runtimes ([#17944](https://github.com/QwenLM/qwen-code/pull/17944)) by @doudouOUC
- feat(channels): bind the email ledger to its registration identity ([#17925](https://github.com/QwenLM/qwen-code/pull/17925)) by @wenshao

#### Bug Fixes

- fix(verify-pr): harden the watch-state shape guard, container nonce, and VM prose ([#17440](https://github.com/QwenLM/qwen-code/pull/17440)) by @wenshao
- fix(external-context): deflake cumulative-deadline deletion timing ([#17342](https://github.com/QwenLM/qwen-code/pull/17342)) by @qwen-code-dev-bot
- fix(serve): reserve listener headroom from SSE and reap stalled writers by default ([#17502](https://github.com/QwenLM/qwen-code/pull/17502)) by @wenshao
- fix(triage): fail closed when QWEN_TRIAGE_DRAFT_DIR is unset in CI ([#17549](https://github.com/QwenLM/qwen-code/pull/17549)) by @yiliang114
- fix(managed-agent): recover vanished Harness admissions safely ([#17521](https://github.com/QwenLM/qwen-code/pull/17521)) by @doudouOUC
- Fixes Web Shell so PR watch deep links can be served before authentication, improving direct link access. ([#17119](https://github.com/QwenLM/qwen-code/pull/17119)) by @Afloat16
- Updates the Read unchanged-file message to tell users to re-read with a different offset or limit when earlier content is unavailable or out-of-band changes are suspected. ([#17465](https://github.com/QwenLM/qwen-code/pull/17465)) by @callmeYe
- On touch devices and narrow viewports, the composer model picker now opens as a bottom sheet with model search and reasoning controls, while desktop behavior stays unchanged. ([#17401](https://github.com/QwenLM/qwen-code/pull/17401)) by @callmeYe
- Limits Grep fallback searches to tracked and non-ignored untracked files so results match git-grep and avoid excluded build output. ([#17530](https://github.com/QwenLM/qwen-code/pull/17530)) by @callmeYe
- Recovers resubmitted managed-agent turns that are already accepted and, when the parked execution is ready, drives its continuation instead of leaving it stalled. ([#17680](https://github.com/QwenLM/qwen-code/pull/17680)) by @doudouOUC
- Managed Web Shell now shows request, session, and recovery errors as normal conversation messages, with retry via message link or Ctrl+Y and fewer separate recovery panels. ([#17557](https://github.com/QwenLM/qwen-code/pull/17557)) by @yiliang114
- Keeps managed DingTalk replies sent in multiple chunks from being truncated and documents why no aggregate send limit is applied. ([#17529](https://github.com/QwenLM/qwen-code/pull/17529)) by @wenshao
- Cold worktree restoration now delays automatic work until ownership validation and working-directory restore finish, preventing blocked restores and preserving pending questions. ([#17654](https://github.com/QwenLM/qwen-code/pull/17654)) by @doudouOUC
- Web Shell now removes the extra gap under /send records and keeps each reply visible beside its Cross-session message card when turns are collapsed. ([#17686](https://github.com/QwenLM/qwen-code/pull/17686)) by @qqqys
- /verify-pr --watch now registers its watch round before prepare, and --start no longer requires --artifact-dir, improving liveness without breaking existing callers. ([#17550](https://github.com/QwenLM/qwen-code/pull/17550)) by @wenshao
- Long-running processes now release idle JSONL append locks after successful or failed writes settle, reducing lock accumulation. ([#17577](https://github.com/QwenLM/qwen-code/pull/17577)) by @Afloat16
- Web Shell Memory panel now has a Refresh control that reloads the file list and retries the selected file without closing the panel, restoring editing when reads succeed. ([#17108](https://github.com/QwenLM/qwen-code/pull/17108)) by @Afloat16
- SDK header merging now treats HTTP header names case-insensitively, so caller headers override transport defaults instead of creating duplicate values. ([#17579](https://github.com/QwenLM/qwen-code/pull/17579)) by @Afloat16
- CLI exit cleanup now preserves pending cleanup work when handlers unregister, preventing skipped or repeated cleanup during shutdown. ([#17572](https://github.com/QwenLM/qwen-code/pull/17572)) by @Afloat16
- Stops delivering buffered SSE events after a stream is cancelled, preventing stale session updates. ([#17569](https://github.com/QwenLM/qwen-code/pull/17569)) by @Afloat16
- Cancels heartbeats for sessions removed or replaced during heartbeat registration, preventing leaked timers. ([#17117](https://github.com/QwenLM/qwen-code/pull/17117)) by @Afloat16
- Custom commands now preserve argument text literally during prompt expansion, so $$ and $& are not reinterpreted. ([#17367](https://github.com/QwenLM/qwen-code/pull/17367)) by @Afloat16
- Keeps Python SDK initialization running when one waiting control call is cancelled, allowing other calls and prompt input to continue. ([#17499](https://github.com/QwenLM/qwen-code/pull/17499)) by @Afloat16
- Shows an amber busy marker in Web Shell sidebar session rows when background work is running and aligns row actions with that state. ([#17676](https://github.com/QwenLM/qwen-code/pull/17676)) by @wenshao
- Delivers completed background async hook output to the model on the next turn instead of silently dropping it. ([#17477](https://github.com/QwenLM/qwen-code/pull/17477)) by @wenshao
- Labels shell tool results as Output (stdout and stderr combined) and Execution Error, while keeping compatibility with earlier labels. ([#17685](https://github.com/QwenLM/qwen-code/pull/17685)) by @qqqys
- CLI and Web Shell copy extraction now keeps fence-like lines inside copied code and does not extract math from code blocks, reducing truncated copies. ([#17578](https://github.com/QwenLM/qwen-code/pull/17578)) by @Afloat16
- ACP Java SDK now returns selected file lines joined by normal newlines instead of path separators, preventing corrupted file content shown to the agent. ([#17688](https://github.com/QwenLM/qwen-code/pull/17688)) by @Afloat16
- The SDK now clears permission callback deadlines after failures, preventing stray timeout rejections, crashes, or leftover timers after a denial. ([#17581](https://github.com/QwenLM/qwen-code/pull/17581)) by @Afloat16
- Web Shell change overview now limits its commit fallback to the current session's own commits and hides it when no reliable session start exists. ([#17514](https://github.com/QwenLM/qwen-code/pull/17514)) by @wenshao
- Raises the document export renderer JavaScript size budget so newly added Web Shell transcript copy does not fail the build. ([#17746](https://github.com/QwenLM/qwen-code/pull/17746)) by @wenshao
- SDK now rejects oversized peer frames before dispatch, even when completed in one chunk, and stops overflowing batches while preserving valid separate frames. ([#17576](https://github.com/QwenLM/qwen-code/pull/17576)) by @Afloat16
- Managed DingTalk streams now centralize reconnection so a single drop starts at most one reconnect chain, and concurrent connect calls join the in-progress attempt. ([#17691](https://github.com/QwenLM/qwen-code/pull/17691)) by @wenshao
- Cancelling a composer image batch now stops queued image reads that have not started, preventing unnecessary reads and base64 allocation after cancellation. ([#17705](https://github.com/QwenLM/qwen-code/pull/17705)) by @cactuser-Lu
- Restores managed-agent class-size and facade-population gate checks without changing runtime behavior, fixing deterministic gate failures left on main. ([#17753](https://github.com/QwenLM/qwen-code/pull/17753)) by @doudouOUC
- SDK now waits for actual child termination, classifies intentional shutdown, preserves failures, and tears down transport before rejecting pending Query and MCP requests. ([#17580](https://github.com/QwenLM/qwen-code/pull/17580)) by @Afloat16
- Fixes QQ bot direct chats so voice attachments from qqbot.ugcimg.cn are downloaded and delivered as audio instead of empty turns. ([#15339](https://github.com/QwenLM/qwen-code/pull/15339)) by @mvanhorn
- Shows the managed composer attachment entry for unbound active Sessions when their Harness supports input attachments. ([#17722](https://github.com/QwenLM/qwen-code/pull/17722)) by @wenshao
- Stabilizes the composer toolbar near width thresholds so approval and model labels no longer shift or disappear when the chat-width toggle appears. ([#17729](https://github.com/QwenLM/qwen-code/pull/17729)) by @callmeYe
- Fixes qwen-managed-agent-server tool-result publication failures when embedded with json-schema-validator 2.x. ([#17752](https://github.com/QwenLM/qwen-code/pull/17752)) by @yiliang114
- The delete dialog now blocks deleting any session with running background work and shows the reason, while the current session remains deletable once no work is running. ([#17713](https://github.com/QwenLM/qwen-code/pull/17713)) by @wenshao
- Time to first token for streamed requests now starts when the request is dispatched, making TTFT and related timing metrics more accurate. ([#17790](https://github.com/QwenLM/qwen-code/pull/17790)) by @qqqys
- Sessions that contain only side records now show their artifact count on first open, and remaining artifact-summary display issues are fixed. ([#17711](https://github.com/QwenLM/qwen-code/pull/17711)) by @wenshao
- fix(web-shell): Group approval scopes in a dropdown ([#17801](https://github.com/QwenLM/qwen-code/pull/17801)) by @callmeYe
- fix(ci): raise the CodeQL JavaScript cap to 180m after the nightly overran 90m ([#17808](https://github.com/QwenLM/qwen-code/pull/17808)) by @yiliang114
- fix(serve): pin remote-access admission and non-REST shutdown drain (#17712) ([#17737](https://github.com/QwenLM/qwen-code/pull/17737)) by @wenshao
- Completes Russian UI coverage in Desktop and CLI and keeps long account-menu labels on one line. ([#17719](https://github.com/QwenLM/qwen-code/pull/17719)) by @callmeYe
- Fixes permission rules so Windows drive-letter and UNC absolute paths match correctly, including Always Allow entries. ([#17810](https://github.com/QwenLM/qwen-code/pull/17810)) by @yiliang114
- Allows LocalDirectory writes of valid text beginning with a UTF-8 BOM while still rejecting invalid unpaired surrogates. ([#17820](https://github.com/QwenLM/qwen-code/pull/17820)) by @yiliang114
- fix(web-shell): evict aborted mention cache lookups ([#17826](https://github.com/QwenLM/qwen-code/pull/17826)) by @yiliang114
- Ensures JSONL logs remain readable after an interrupted append by adding a leading newline before the next record when the previous record is unterminated. ([#17771](https://github.com/QwenLM/qwen-code/pull/17771)) by @wenshao
- Adds missing Russian translations for experimental.mods, visionBridgeTimeoutMs, and /model --vision --timeout CLI messages. ([#17858](https://github.com/QwenLM/qwen-code/pull/17858)) by @wenshao
- Compression now reduces or refuses summarization requests that cannot fit the model window and recovers once from context-length rejections. ([#15936](https://github.com/QwenLM/qwen-code/pull/15936)) by @yanyukang2003-ux
- Web Shell markdown images that point to local paths or fail to load now render as selectable text chips instead of broken placeholders. ([#17866](https://github.com/QwenLM/qwen-code/pull/17866)) by @doudouOUC
- Caps the joined async hook context block sent to the model at 10,000 characters to prevent oversized requests. ([#17736](https://github.com/QwenLM/qwen-code/pull/17736)) by @wenshao
- Preserves MCP tool-reported failure diagnostics in failed tool responses so CLI and ACP replay the exact tool error content. ([#17803](https://github.com/QwenLM/qwen-code/pull/17803)) by @callmeYe
- Fixes six deferred managed /loop issues, improving behavior and related test coverage. ([#17594](https://github.com/QwenLM/qwen-code/pull/17594)) by @wenshao
- Allows editing a draft in Web Shell while a saved session loads, while sending remains disabled until the session is ready. ([#17842](https://github.com/QwenLM/qwen-code/pull/17842)) by @callmeYe
- fix(managed-agent): settle recovery from durable native terminals ([#17886](https://github.com/QwenLM/qwen-code/pull/17886)) by @doudouOUC
- fix(web-shell): decouple first prompt from automatic title writes ([#17843](https://github.com/QwenLM/qwen-code/pull/17843)) by @callmeYe
- fix(core): bound JSONL tail diagnostic recovery and cache churn ([#17901](https://github.com/QwenLM/qwen-code/pull/17901)) by @wenshao
- fix(managed-agent-server): keep journal blob reclamation moving past sealed heads ([#17907](https://github.com/QwenLM/qwen-code/pull/17907)) by @doudouOUC
- fix(memory): rebuild extraction indexes in the runtime ([#17785](https://github.com/QwenLM/qwen-code/pull/17785)) by @callmeYe
- fix(daemon): include memory metrics in detailed status JSON ([#17906](https://github.com/QwenLM/qwen-code/pull/17906)) by @callmeYe
- fix(agents): reject incompatible Host replacements ([#17702](https://github.com/QwenLM/qwen-code/pull/17702)) by @water-in-stone
- fix(i18n): unify ru timeout spelling and vision-bridge term ([#17867](https://github.com/QwenLM/qwen-code/pull/17867)) by @wenshao
- fix(web-shell): keep the model sheet's rows and search field touch-sized ([#17892](https://github.com/QwenLM/qwen-code/pull/17892)) by @wenshao
- fix(managed-agent): settle a parked turn whose runtime is terminally lost ([#17932](https://github.com/QwenLM/qwen-code/pull/17932)) by @doudouOUC
- fix(ci): route autofix reviews through live bot ([#17881](https://github.com/QwenLM/qwen-code/pull/17881)) by @yiliang114
- fix(core): resolve dotted DeepSeek catalog limits ([#17876](https://github.com/QwenLM/qwen-code/pull/17876)) by @yiliang114
- fix(channels): address Aone channel deferred review findings (#17517) ([#17519](https://github.com/QwenLM/qwen-code/pull/17519)) by @wenshao
- fix(channels): own DingTalk endpoint discovery so a hung connect stops muting the process ([#17773](https://github.com/QwenLM/qwen-code/pull/17773)) by @wenshao
- fix(cli): attribute daemon log lines and bind late channel restores to the boot conflict decline ([#17904](https://github.com/QwenLM/qwen-code/pull/17904)) by @wenshao
- fix(web-templates): re-track renderer byte budget ([#17940](https://github.com/QwenLM/qwen-code/pull/17940)) by @wenshao
- fix(managed-agent): create the ephemeral Runtime state directory before spawning ([#17949](https://github.com/QwenLM/qwen-code/pull/17949)) by @yiliang114
- fix(models): support Gemini proxy streaming and model refresh ([#17947](https://github.com/QwenLM/qwen-code/pull/17947)) by @wenshao
- fix(managed-agent): load transport wakes through the passive verb ([#17955](https://github.com/QwenLM/qwen-code/pull/17955)) by @doudouOUC
- fix(core): tie async hook output consumption to the accepted turn ([#17930](https://github.com/QwenLM/qwen-code/pull/17930)) by @wenshao

#### Performance

- Speeds up follow-up suggestions by limiting context to a compact 4,000-character projection when cache sharing is unavailable or a different model is used. ([#17532](https://github.com/QwenLM/qwen-code/pull/17532)) by @callmeYe
- Improves session catalog performance by loading sidecar data only for returned rows instead of all sessions. ([#17738](https://github.com/QwenLM/qwen-code/pull/17738)) by @callmeYe
- Indexes bundled startup chunks to speed up packaged serve and ACP startup, cutting median workspace-ready time by 41.16% in one measured sandbox. ([#17720](https://github.com/QwenLM/qwen-code/pull/17720)) by @callmeYe
- Improves Web Shell theme switching performance by reducing repeated style recalculations. ([#17786](https://github.com/QwenLM/qwen-code/pull/17786)) by @callmeYe
- Reduces Web Shell input lag during history replay, with a recorded case improving key-to-editor delay by up to 1,706 ms. ([#17788](https://github.com/QwenLM/qwen-code/pull/17788)) by @callmeYe
- Improves web-shell typing performance by preventing composer input from triggering unnecessary transcript relayouts. ([#17821](https://github.com/QwenLM/qwen-code/pull/17821)) by @callmeYe
- Web Shell loads Simplified Chinese, Traditional Chinese, and Russian language catalogs on demand to reduce startup JavaScript while keeping English fallback. ([#17833](https://github.com/QwenLM/qwen-code/pull/17833)) by @callmeYe
- Improves managed-agent-server responsiveness by limiting database scans and round trips that grew with unrelated history. ([#17856](https://github.com/QwenLM/qwen-code/pull/17856)) by @doudouOUC
- perf(web-shell): load xterm on demand ([#17840](https://github.com/QwenLM/qwen-code/pull/17840)) by @callmeYe
- fix(acp-bridge): merge background-turn live text chunks ([#17862](https://github.com/QwenLM/qwen-code/pull/17862)) by @wenshao
- perf(web-shell): render large workspace PDFs on demand ([#17899](https://github.com/QwenLM/qwen-code/pull/17899)) by @callmeYe
- perf(web-shell): gzip serve responses for large transcript loads (#6181) ([#11220](https://github.com/QwenLM/qwen-code/pull/11220)) by @now-ing

#### Documentation

- docs(design): propose idle Session suspension toward a stateless Hosted Harness ([#17527](https://github.com/QwenLM/qwen-code/pull/17527)) by @doudouOUC
- docs(design): drop the 20-run parity requirement from the loop rollout steps ([#17535](https://github.com/QwenLM/qwen-code/pull/17535)) by @qqqys
- Updates managed-agent documentation and regression tests to match current read-retry and probe-removal behavior. ([#17082](https://github.com/QwenLM/qwen-code/pull/17082)) by @wenshao
- Clarifies that /btw is the recommended side-question syntax for Ink and OpenTUI and explains how ?btw behaves in each. ([#17759](https://github.com/QwenLM/qwen-code/pull/17759)) by @Barzabel
- Adds tests and design documentation for Web Shell sidebar goal marker double-click protection and clearing transitions. ([#17733](https://github.com/QwenLM/qwen-code/pull/17733)) by @wenshao
- Updates English and Chinese design documentation to mark the PR-watch bound-session feature as merged and record its follow-up tracking details. ([#17793](https://github.com/QwenLM/qwen-code/pull/17793)) by @wenshao
- Updates docs to say new sessions start in Auto Mode and how to start Ask Permissions Mode via setting or --approval-mode default. ([#17799](https://github.com/QwenLM/qwen-code/pull/17799)) by @qqqys
- docs(security): add GitHub private vulnerability reporting to SECURITY.md ([#17806](https://github.com/QwenLM/qwen-code/pull/17806)) by @yiliang114
- feat(serve): let create_sub_session reach any session, skip its workspace prompt in YOLO, and drop the thread glyph ([#17818](https://github.com/QwenLM/qwen-code/pull/17818)) by @qqqys
- Adds bilingual documentation for Phase 3 control-plane wake scheduling and Runtime-owned background observation in the Hosted Harness roadmap. ([#17805](https://github.com/QwenLM/qwen-code/pull/17805)) by @doudouOUC
- Adds a verification guide for Web Shell changes, covering daemon capability fallback, partial settings writes, channel session startup, and model turn evidence. ([#17762](https://github.com/QwenLM/qwen-code/pull/17762)) by @Barzabel
- Updates the H5e card-surfaces design status to record the merged DingTalk interactive-card private-chat vertical, its verification ledger, and deferred follow-ups. ([#17815](https://github.com/QwenLM/qwen-code/pull/17815)) by @wenshao
- Adds documentation for the Phase 3 seal-time wake stamp addendum that replaces the earlier wake-scheduling mechanism. ([#17869](https://github.com/QwenLM/qwen-code/pull/17869)) by @doudouOUC
- docs(web-shell): link the deferred background-work reporting gap to its issue ([#17850](https://github.com/QwenLM/qwen-code/pull/17850)) by @wenshao
- Adds English and Simplified Chinese verification documentation for legacy JSONL append isolation behavior and follow-up gaps. ([#17853](https://github.com/QwenLM/qwen-code/pull/17853)) by @wenshao
- docs(managed-agent): mark the deferred loop pins design merged with its verification ledger ([#17905](https://github.com/QwenLM/qwen-code/pull/17905)) by @wenshao
- docs(core): mark JSONL tail diagnostics design as merged ([#17913](https://github.com/QwenLM/qwen-code/pull/17913)) by @wenshao
- docs(managed-agent): design Runtime-owned background observation (Phase 3b) ([#17912](https://github.com/QwenLM/qwen-code/pull/17912)) by @doudouOUC
- docs(managed-agent): record the workspace artifact library's merged status ([#17779](https://github.com/QwenLM/qwen-code/pull/17779)) by @wenshao
- docs(worktree): record merged delivery and verification ([#17928](https://github.com/QwenLM/qwen-code/pull/17928)) by @wenshao
- docs(managed-agent): record web UI parity delivery ([#17915](https://github.com/QwenLM/qwen-code/pull/17915)) by @wenshao
- docs(design): record background-turn live replay landing ([#17916](https://github.com/QwenLM/qwen-code/pull/17916)) by @wenshao
- docs(design): record recovery merge and fix workflow test isolation ([#17941](https://github.com/QwenLM/qwen-code/pull/17941)) by @wenshao

#### Internal Changes

- test(managed-agent): observe a real scheduled /loop fire in the full-stack E2E ([#17506](https://github.com/QwenLM/qwen-code/pull/17506)) by @wenshao
- Raises the timeout for a DingTalk webhook-cache test to reduce flaky CI failures without changing product behavior. ([#17615](https://github.com/QwenLM/qwen-code/pull/17615)) by @qwen-code-dev-bot
- Refactors the Web Shell composer status stack into a shared component with no user-visible behavior change. ([#17684](https://github.com/QwenLM/qwen-code/pull/17684)) by @wenshao
- Adds a 120-second per-test budget for Web Shell browser smoke tests that boot the app twice, covering setup and test body. ([#17487](https://github.com/QwenLM/qwen-code/pull/17487)) by @qwen-code-dev-bot
- Adds tests for disabling a Skill by workspace-qualified name when the workspace catalog is empty, including settings write failure handling. ([#17766](https://github.com/QwenLM/qwen-code/pull/17766)) by @Barzabel
- Stabilizes the CLI SSE pairing-listener clamp test by shutting down the daemon before deleting its temporary log directory. ([#17764](https://github.com/QwenLM/qwen-code/pull/17764)) by @qwen-code-dev-bot
- Improves end-to-end test isolation by cloning gitRemotes fixtures and correcting the fixture-ownership comment, with no user-facing behavior change. ([#17800](https://github.com/QwenLM/qwen-code/pull/17800)) by @wenshao
- Adds a CI meta-test ensuring scheduled workflows keep non-empty cron triggers. ([#17829](https://github.com/QwenLM/qwen-code/pull/17829)) by @yiliang114
- Internal test changes improve coverage for listener stream limits and socket pruning without changing user-visible behavior. ([#17841](https://github.com/QwenLM/qwen-code/pull/17841)) by @yiliang114
- Adds a test verifying that the Web Shell mobile composer retains editor focus when switching between simple and advanced modes. ([#17828](https://github.com/QwenLM/qwen-code/pull/17828)) by @Barzabel
- Strengthens e2e fixture-ownership tests to pin cloned fixture values and content, helping catch regressions that could leak shared test data. ([#17824](https://github.com/QwenLM/qwen-code/pull/17824)) by @wenshao
- Managed-agent file sessions now use the unified lifecycle v2 close path and related preflight checks. ([#17871](https://github.com/QwenLM/qwen-code/pull/17871)) by @doudouOUC
- Removes pre-production rolling-upgrade version machinery and unifies managed-agent version-shaped formats. ([#17864](https://github.com/QwenLM/qwen-code/pull/17864)) by @doudouOUC
- test(managed-agent): re-home publication lifecycle IT v1 witness to external-files ([#17909](https://github.com/QwenLM/qwen-code/pull/17909)) by @doudouOUC
- test(integration): deflake the export document budget on all CI runners (#17884) ([#17887](https://github.com/QwenLM/qwen-code/pull/17887)) by @qwen-code-dev-bot
- test(managed-agent): scope the workspace artifact index assertion to its own database ([#17893](https://github.com/QwenLM/qwen-code/pull/17893)) by @wenshao
- refactor(managed-agent): key tenant guard on readable VARCHAR scope (identity de-hash increment 1) ([#17927](https://github.com/QwenLM/qwen-code/pull/17927)) by @doudouOUC
- test(managed-agent): run the wake stamp suites on MySQL and pin each suspension gate clause ([#17954](https://github.com/QwenLM/qwen-code/pull/17954)) by @doudouOUC
- refactor(managed-agent): drop redundant storage keys ([#17958](https://github.com/QwenLM/qwen-code/pull/17958)) by @doudouOUC
- refactor(managed-agent): drop redundant in-process locks and the archived legacy Session guard stub ([#17959](https://github.com/QwenLM/qwen-code/pull/17959)) by @doudouOUC
- test(managed-agent): use canonical schema initializer ([#17921](https://github.com/QwenLM/qwen-code/pull/17921)) by @wenshao

### New Contributors

- @Barzabel made their first contribution in [#17766](https://github.com/QwenLM/qwen-code/pull/17766)

**Full Changelog**: https://github.com/QwenLM/qwen-code/compare/v0.28.0...v0.28.3

## [0.28.0](https://github.com/QwenLM/qwen-code/releases/tag/v0.28.0) - 2026-11-17

### Highlights

_See the complete change list below._

### Breaking Changes

No known breaking changes.

### Complete Change List

#### Features

- feat(web-shell): add sidebar workspace filter ([#17244](https://github.com/QwenLM/qwen-code/pull/17244)) by @callmeYe
- feat(managed-agent): add the DingTalk adapter on the managed channel path ([#17136](https://github.com/QwenLM/qwen-code/pull/17136)) by @wenshao
- feat(acp): route live and read-only Agent Host sessions through the shared tool batch ([#17218](https://github.com/QwenLM/qwen-code/pull/17218)) by @yiliang114
- feat(core): let the loop switches be forced off, not only on ([#17048](https://github.com/QwenLM/qwen-code/pull/17048)) by @2SinceJuly
- feat(web-shell): make the local files bridge easier to discover and use ([#17198](https://github.com/QwenLM/qwen-code/pull/17198)) by @wenshao
- feat: make each surface's resolved agent-loop path visible ([#17256](https://github.com/QwenLM/qwen-code/pull/17256)) by @wenshao
- feat(managed-agent): enable external workspace execution ([#15684](https://github.com/QwenLM/qwen-code/pull/15684)) by @yiliang114
- feat(verify-pr): require a boundary declaration and own the watch state ([#17185](https://github.com/QwenLM/qwen-code/pull/17185)) by @wenshao
- feat(channels): digest bound-PR comment backlog after a downtime gap ([#17199](https://github.com/QwenLM/qwen-code/pull/17199)) by @wenshao
- feat(core): run headless sessions and the Ink TUI on the shared agent loop by default ([#17362](https://github.com/QwenLM/qwen-code/pull/17362)) by @qqqys
- feat(serve): localize the daemon PR-watch prompt and pin the recorded follow-ups ([#17352](https://github.com/QwenLM/qwen-code/pull/17352)) by @wenshao
- feat(managed-agent): publish the managed /loop skill variant by profile ([#17272](https://github.com/QwenLM/qwen-code/pull/17272)) by @wenshao
- feat(web-shell): Complete the Russian Web Shell UI catalog ([#17414](https://github.com/QwenLM/qwen-code/pull/17414)) by @callmeYe
- feat(core): retain the latest complete operation during compaction ([#17141](https://github.com/QwenLM/qwen-code/pull/17141)) by @callmeYe
- feat(web-shell): add active highlight styling to selected reasoning e… ([#16622](https://github.com/QwenLM/qwen-code/pull/16622)) by @pranavshankar1221
- feat(core): run subagents on the shared agent loop by default ([#17420](https://github.com/QwenLM/qwen-code/pull/17420)) by @qqqys
- feat(web-shell): show per-turn hook statistics ([#17327](https://github.com/QwenLM/qwen-code/pull/17327)) by @callmeYe
- feat(acp): let sessions a program drives take accepted cross-session messages ([#17436](https://github.com/QwenLM/qwen-code/pull/17436)) by @qqqys
- feat(mods): let Mods rewrite expanded thinking in the terminals ([#17443](https://github.com/QwenLM/qwen-code/pull/17443)) by @qqqys
- feat(core): slim edit output and add authorized stale recovery ([#17255](https://github.com/QwenLM/qwen-code/pull/17255)) by @callmeYe
- feat(web-shell): surface a session-artifact header entry before the replay on cold open ([#17397](https://github.com/QwenLM/qwen-code/pull/17397)) by @wenshao
- feat(generated-ui): store card view state in the session transcript ([#17448](https://github.com/QwenLM/qwen-code/pull/17448)) by @qqqys
- feat(web-shell): make Goal state and session navigation readable at a glance ([#17349](https://github.com/QwenLM/qwen-code/pull/17349)) by @wenshao
- feat(web-shell): resolve dirty-tree checkout refusals in the branch picker ([#17364](https://github.com/QwenLM/qwen-code/pull/17364)) by @wenshao
- feat(serve): run a create_sub_session sub-session in another workspace ([#17454](https://github.com/QwenLM/qwen-code/pull/17454)) by @qqqys
- feat(web-shell): add delivery-unit change overview for sessions ([#17378](https://github.com/QwenLM/qwen-code/pull/17378)) by @wenshao
- feat(channels): add Aone Code channel plugin with polling event-stream inbound ([#17442](https://github.com/QwenLM/qwen-code/pull/17442)) by @wenshao
- feat(web-shell): Codex-style managed worktree sessions (default-on, detached, branch & handoff) ([#17228](https://github.com/QwenLM/qwen-code/pull/17228)) by @wenshao
- feat(serve): let create_sub_session follow up a sub-session the caller created ([#17484](https://github.com/QwenLM/qwen-code/pull/17484)) by @qqqys
- feat(web-shell): add activity date session grouping ([#17447](https://github.com/QwenLM/qwen-code/pull/17447)) by @callmeYe
- feat: add qwen4-max support with native effort ladder, cache TTL, and image detail ([#17513](https://github.com/QwenLM/qwen-code/pull/17513)) by @doudouOUC

#### Bug Fixes

- fix(managed-agent): settle stale public-child recovery as terminal instead of retrying forever ([#17273](https://github.com/QwenLM/qwen-code/pull/17273)) by @yiliang114
- fix(sdk): route Skill mutations through native REST ([#17111](https://github.com/QwenLM/qwen-code/pull/17111)) by @Afloat16
- fix(sdk): keep the capabilities deadline through body reads ([#17103](https://github.com/QwenLM/qwen-code/pull/17103)) by @Afloat16
- fix(sdk): release settled WebSocket probe deadlines ([#17107](https://github.com/QwenLM/qwen-code/pull/17107)) by @Afloat16
- fix(cli): preserve surfaced task selection across reordering ([#17126](https://github.com/QwenLM/qwen-code/pull/17126)) by @Afloat16
- fix(cli): ignore unchanged JSON todo snapshots ([#17122](https://github.com/QwenLM/qwen-code/pull/17122)) by @Afloat16
- fix(web-shell): preserve withheld memory content as read-only ([#17109](https://github.com/QwenLM/qwen-code/pull/17109)) by @Afloat16
- fix(review): propagate explicit run deadlines to the child ([#17118](https://github.com/QwenLM/qwen-code/pull/17118)) by @Afloat16
- fix(cli): preserve the auth dialog exit confirmation window ([#17125](https://github.com/QwenLM/qwen-code/pull/17125)) by @Afloat16
- fix(cli): show disabled multiselect rows by selection state ([#17124](https://github.com/QwenLM/qwen-code/pull/17124)) by @Afloat16
- fix(core): retain buffered shell output after process exit ([#17112](https://github.com/QwenLM/qwen-code/pull/17112)) by @Afloat16
- fix(web-shell): clear Goals multi-workspace post-merge review items ([#17291](https://github.com/QwenLM/qwen-code/pull/17291)) by @wenshao
- fix(core): recheck transcript file type on the opened fd (TOCTOU hardening) ([#17301](https://github.com/QwenLM/qwen-code/pull/17301)) by @wenshao
- fix(web-shell): finalize voice dictation before sending a message ([#17331](https://github.com/QwenLM/qwen-code/pull/17331)) by @wenshao
- fix(acp): skip unusable transcript refreshes during active loads ([#17106](https://github.com/QwenLM/qwen-code/pull/17106)) by @Afloat16
- fix(cli): hide root-restricted workspace settings ([#17121](https://github.com/QwenLM/qwen-code/pull/17121)) by @Afloat16
- fix(sdk): refresh replay capability after transport reconnects ([#17110](https://github.com/QwenLM/qwen-code/pull/17110)) by @Afloat16
- fix(cli): record cancelled tool results on the headless shared loop ([#17353](https://github.com/QwenLM/qwen-code/pull/17353)) by @qqqys
- fix(cli): preserve hosted turn history after interruption ([#15959](https://github.com/QwenLM/qwen-code/pull/15959)) by @water-in-stone
- fix(channels): land the managed-channel review follow-ups (#17173) ([#17351](https://github.com/QwenLM/qwen-code/pull/17351)) by @wenshao
- fix(cli): preserve full commands in execution confirmations ([#17361](https://github.com/QwenLM/qwen-code/pull/17361)) by @chiga0
- fix(channels): evict refused DingTalk webhooks and surface admission diagnostics ([#17396](https://github.com/QwenLM/qwen-code/pull/17396)) by @wenshao
- fix(cli): narrow /effort to the tiers the active model supports ([#17425](https://github.com/QwenLM/qwen-code/pull/17425)) by @DragonnZhang
- fix(verify-pr): close the context trust refusal's root-tmp and hard-link bypasses ([#17375](https://github.com/QwenLM/qwen-code/pull/17375)) by @wenshao
- fix(cli): let a rerun join go on with the credential its first run saved ([#16831](https://github.com/QwenLM/qwen-code/pull/16831)) by @wenshao
- fix(channels): guard every managed DingTalk persist by its side-effect position ([#17432](https://github.com/QwenLM/qwen-code/pull/17432)) by @wenshao
- fix(managed-agent): Wait for workspace preparation before turn admission ([#17457](https://github.com/QwenLM/qwen-code/pull/17457)) by @doudouOUC
- fix(serve): accept hook description and statusMessage during extension preparation ([#17439](https://github.com/QwenLM/qwen-code/pull/17439)) by @doudouOUC
- fix(managed-agent): read the content-only approval selection at public-child version 1 ([#17428](https://github.com/QwenLM/qwen-code/pull/17428)) by @yiliang114
- fix(managed-agent): resolve external execution actor through child session lineage ([#17412](https://github.com/QwenLM/qwen-code/pull/17412)) by @yiliang114
- fix(managed-agent): resolve shared workspace owners for extension control ([#17480](https://github.com/QwenLM/qwen-code/pull/17480)) by @doudouOUC
- fix(managed-agent): recover macOS workspaces after reboot ([#17466](https://github.com/QwenLM/qwen-code/pull/17466)) by @doudouOUC
- fix(managed-agent): recover timed-out hosted journal commits ([#17459](https://github.com/QwenLM/qwen-code/pull/17459)) by @doudouOUC
- fix(web-shell): classify the directory-collision checkout refusal and close post-merge gaps ([#17476](https://github.com/QwenLM/qwen-code/pull/17476)) by @wenshao
- fix(channels): retire the DingTalk SDK heartbeat interval on socket close ([#17462](https://github.com/QwenLM/qwen-code/pull/17462)) by @wenshao
- fix(cli): avoid watching unrelated settings entries ([#17475](https://github.com/QwenLM/qwen-code/pull/17475)) by @chiga0
- fix(channels): give each DingTalk reply chunk its own send budget ([#17504](https://github.com/QwenLM/qwen-code/pull/17504)) by @wenshao
- fix(deps): patch express-rate-limit window accounting ([#17525](https://github.com/QwenLM/qwen-code/pull/17525)) by @chiga0
- fix(core): accept native ripgrep regex syntax in Grep ([#14315](https://github.com/QwenLM/qwen-code/pull/14315)) by @dakjdakd

#### Documentation

- docs(design): add the agent loop's capability ledger and rollout rules ([#17285](https://github.com/QwenLM/qwen-code/pull/17285)) by @qqqys
- docs(serve): document the two ignored watch knobs and calibrate the bound-delivery designs ([#17309](https://github.com/QwenLM/qwen-code/pull/17309)) by @wenshao
- docs(design): record speculation PR 6b decision to keep its own tool step ([#17324](https://github.com/QwenLM/qwen-code/pull/17324)) by @wenshao
- docs(design): close the owed claims #17352 landed and the stale role-guidance status ([#17395](https://github.com/QwenLM/qwen-code/pull/17395)) by @wenshao
- docs(users): add Web Shell voice, Live, and image generation guides ([#17347](https://github.com/QwenLM/qwen-code/pull/17347)) by @wenshao
- docs(design): record the landings the channel design statuses still hide ([#17409](https://github.com/QwenLM/qwen-code/pull/17409)) by @wenshao
- docs(design): bring the rollout-switch design up to date with main ([#17410](https://github.com/QwenLM/qwen-code/pull/17410)) by @qqqys
- docs(design): reconcile the unified-loop end state with the keep-its-own decisions ([#17416](https://github.com/QwenLM/qwen-code/pull/17416)) by @wenshao
- docs(design): propose a unified chat surface for daemon and managed sessions ([#17460](https://github.com/QwenLM/qwen-code/pull/17460)) by @wenshao

#### Internal Changes

- chore(deps): update vulnerable dependencies ([#13169](https://github.com/QwenLM/qwen-code/pull/13169)) by @LubabaKhalid
- test(cli): cover the shared batch host inputs on cron and notification turns ([#17330](https://github.com/QwenLM/qwen-code/pull/17330)) by @yiliang114
- test(web-shell): stabilize global turn navigation scroll-follow E2E (#17252) ([#17259](https://github.com/QwenLM/qwen-code/pull/17259)) by @qwen-code-dev-bot
- chore(deps): clear remaining CVE audit findings (diff DoS, uuid bounds check) ([#10985](https://github.com/QwenLM/qwen-code/pull/10985)) by @now-ing
- test(web-shell): stabilize the workflow-mode policy read test (#17348) ([#17355](https://github.com/QwenLM/qwen-code/pull/17355)) by @qwen-code-dev-bot
- test(core): deflake the unawaited-timer code mode test ([#17345](https://github.com/QwenLM/qwen-code/pull/17345)) by @qwen-code-dev-bot
- test(integration): settle the ACP parity debug log before stopping the agent ([#17365](https://github.com/QwenLM/qwen-code/pull/17365)) by @qwen-code-dev-bot
- test(ci): stabilize the macOS nightly CI legs ([#17219](https://github.com/QwenLM/qwen-code/pull/17219)) by @wenshao
- ci(release): retry the Docker integration test suites once ([#16862](https://github.com/QwenLM/qwen-code/pull/16862)) by @qwen-code-dev-bot
- test(core): cover speculation's partial-batch boundary hand-back on both arms ([#17399](https://github.com/QwenLM/qwen-code/pull/17399)) by @wenshao
- test(cli): wait for the applied skills selection before navigating ([#17413](https://github.com/QwenLM/qwen-code/pull/17413)) by @qwen-code-dev-bot
- test(channels): pin the managed DingTalk lifecycle, settings, and export surfaces ([#17417](https://github.com/QwenLM/qwen-code/pull/17417)) by @wenshao
- test(channels): pin the managed DingTalk stream wiring and webhook send budget ([#17426](https://github.com/QwenLM/qwen-code/pull/17426)) by @wenshao
- refactor(managed-agent): archive Kubernetes runtime and resident CSI backend ([#17415](https://github.com/QwenLM/qwen-code/pull/17415)) by @doudouOUC
- test(generated-ui): read comma-joined amounts and drop an unobservable check ([#17430](https://github.com/QwenLM/qwen-code/pull/17430)) by @qqqys
- test(core): characterize leader delivery and terminal state per host class ([#14855](https://github.com/QwenLM/qwen-code/pull/14855)) by @tonydzi
- test(managed-agent): add a real model-turn E2E for the /loop skill ([#17433](https://github.com/QwenLM/qwen-code/pull/17433)) by @wenshao
- test(managed-runtime): pin the deferred acquire against close ([#16492](https://github.com/QwenLM/qwen-code/pull/16492)) by @2SinceJuly
- test(serve): pin description and statusMessage acceptance on managed hooks ([#17393](https://github.com/QwenLM/qwen-code/pull/17393)) by @MohammedAlkindi
- test(web-shell): deflake large source file smoke test ([#17373](https://github.com/QwenLM/qwen-code/pull/17373)) by @qwen-code-dev-bot
- test(managed-agent): restore the round-3 /loop E2E fixes and wire the scenario into CI ([#17470](https://github.com/QwenLM/qwen-code/pull/17470)) by @wenshao
- ci(review): opt the review's own commands into the execution sandbox ([#17282](https://github.com/QwenLM/qwen-code/pull/17282)) by @yiliang114
- refactor(managed-agent): unify coordinator dispatch deduplication and lease renewal ([#17508](https://github.com/QwenLM/qwen-code/pull/17508)) by @doudouOUC
- refactor(managed-agent): replace regex DDL catalog parsing with a tokenizing parser ([#17509](https://github.com/QwenLM/qwen-code/pull/17509)) by @doudouOUC
- chore(managed-agent): deduplicate verification Failsafe profiles and land #17139 follow-ups ([#17507](https://github.com/QwenLM/qwen-code/pull/17507)) by @doudouOUC
- test(web-shell): restore the label-only adoption witness and reconcile the classifier's documented reach ([#17503](https://github.com/QwenLM/qwen-code/pull/17503)) by @wenshao
- test(cli): bound managed terminal watchdogs and teardown by host budget ([#17268](https://github.com/QwenLM/qwen-code/pull/17268)) by @qwen-code-dev-bot
- refactor(managed-agent): require canonical Broker URLs at the preflight and Harness entry ([#17510](https://github.com/QwenLM/qwen-code/pull/17510)) by @doudouOUC
- test(integration): settle the second turn before reloading the generated-UI session ([#17537](https://github.com/QwenLM/qwen-code/pull/17537)) by @qwen-code-dev-bot

### New Contributors

- @LubabaKhalid made their first contribution in [#13169](https://github.com/QwenLM/qwen-code/pull/13169)
- @pranavshankar1221 made their first contribution in [#16622](https://github.com/QwenLM/qwen-code/pull/16622)

**Full Changelog**: https://github.com/QwenLM/qwen-code/compare/v0.27.4...v0.28.0

## [0.27.4](https://github.com/QwenLM/qwen-code/releases/tag/v0.27.4) - 2026-11-15

### Highlights

- Managed Agent sessions can access granted local directories and open an interactive Managed Web Terminal without persisting credentials or paths. ([#16844](https://github.com/QwenLM/qwen-code/pull/16844), [#16866](https://github.com/QwenLM/qwen-code/pull/16866))
- Send outputs to Feishu and WeCom webhooks, with long managed-channel replies delivered as ordered segments instead of being truncated. ([#17012](https://github.com/QwenLM/qwen-code/pull/17012), [#17013](https://github.com/QwenLM/qwen-code/pull/17013), [#17223](https://github.com/QwenLM/qwen-code/pull/17223), [#17224](https://github.com/QwenLM/qwen-code/pull/17224), [#17002](https://github.com/QwenLM/qwen-code/pull/17002))
- Auto Mode now requires explicit authorization for risky actions, reviews classifier timeouts, avoids HTTP(S) URL filesystem lookups, and visibly marks Full Access. ([#16858](https://github.com/QwenLM/qwen-code/pull/16858), [#17127](https://github.com/QwenLM/qwen-code/pull/17127), [#17146](https://github.com/QwenLM/qwen-code/pull/17146), [#17100](https://github.com/QwenLM/qwen-code/pull/17100))
- Web Shell Goals page can merge goals from trusted workspaces, show workspace badges, and target a selected workspace when creating goals. ([#17230](https://github.com/QwenLM/qwen-code/pull/17230))
- Manage memory with restored CLI /memory controls, persistent workspace settings, and typed SDK APIs to preview, submit, inspect, cancel, and retry Codex memory imports. ([#17162](https://github.com/QwenLM/qwen-code/pull/17162), [#17213](https://github.com/QwenLM/qwen-code/pull/17213))
- Terminal tabs, web previews, local commands, and slash commands keep working over plain HTTP when native UUID support is unavailable. ([#17196](https://github.com/QwenLM/qwen-code/pull/17196))

### Breaking Changes

No known breaking changes.

### Complete Change List

#### Features

- Managed Agent sessions can use the browser user's local filesystem through temporary directory grants, without persisting credentials or paths. ([#16844](https://github.com/QwenLM/qwen-code/pull/16844)) by @wenshao
- Long managed-channel replies are split into ordered delivery segments instead of being truncated, with a visible truncation notice if the segment limit is exceeded. ([#17002](https://github.com/QwenLM/qwen-code/pull/17002)) by @wenshao
- With experimental.unifiedAgentLoop enabled, each AgentCore round runs model and tool batch in one runAgentLoop call, optionally on the event-bus kernel. ([#17059](https://github.com/QwenLM/qwen-code/pull/17059)) by @qqqys
- feat(cli): run each OpenTUI round in one runAgentLoop call ([#17104](https://github.com/QwenLM/qwen-code/pull/17104)) by @qqqys
- feat(channels): add Feishu custom bot webhook delivery ([#17012](https://github.com/QwenLM/qwen-code/pull/17012)) by @jkxiao
- Auto Mode now lets the session model review a fast-classifier timeout once when identifiers differ, allowing or blocking the action under existing policy. ([#17146](https://github.com/QwenLM/qwen-code/pull/17146)) by @callmeYe
- Exposes a typed workspace-bound SDK API for previewing, submitting, inspecting, canceling, and retrying Codex memory imports. ([#17162](https://github.com/QwenLM/qwen-code/pull/17162)) by @callmeYe
- Runs each Ink TUI round in one runAgentLoop call when experimental.unifiedAgentLoop is enabled, aligning TUI loop execution. ([#17160](https://github.com/QwenLM/qwen-code/pull/17160)) by @qqqys
- Adds per-turn Hook execution records, read-only Hook pages, SDK access, summaries, and signed snapshots for session history. ([#17015](https://github.com/QwenLM/qwen-code/pull/17015)) by @callmeYe
- Makes cancelled runs publish loop.cancelled and finish within a 10-second bound, preserving completed batch results when possible. ([#17145](https://github.com/QwenLM/qwen-code/pull/17145)) by @qqqys
- Adds a send-only Feishu Webhook connection method with secret URL, optional signing secret, channel control, and scheduled group delivery. ([#17013](https://github.com/QwenLM/qwen-code/pull/17013)) by @jkxiao
- Adds nightly E2E loop rollout legs for kernel and OpenTUI, including forced parity arms, while push runs keep their current legs. ([#17050](https://github.com/QwenLM/qwen-code/pull/17050)) by @wenshao
- Enables the serve daemon's PR-state watch to observe and deliver PR updates promptly by provisioning its dependencies and adding resume delivery. ([#17032](https://github.com/QwenLM/qwen-code/pull/17032)) by @wenshao
- Improves web-shell session search with a dedicated centered dialog, clearer results, keyboard selection, loading and retry states, and responsive layouts. ([#16779](https://github.com/QwenLM/qwen-code/pull/16779)) by @deggs7
- Adds an interactive Managed Web Terminal to Managed Agent sessions, using a short-lived ticket for authenticated WebSocket access and keeping the runtime active while attached. ([#16866](https://github.com/QwenLM/qwen-code/pull/16866)) by @wenshao
- feat(managed-agent): fixed-interval /loop schedules for Managed Sessions ([#17088](https://github.com/QwenLM/qwen-code/pull/17088)) by @wenshao
- With experimental.unifiedAgentLoop enabled, each ACP round runs in one runAgentLoop call; experimental.eventBusAgentLoop uses the event-bus kernel. ([#17181](https://github.com/QwenLM/qwen-code/pull/17181)) by @qqqys
- When experimental.unifiedAgentLoop is enabled, speculation model rounds now use the shared agent loop; otherwise behavior is unchanged. ([#17029](https://github.com/QwenLM/qwen-code/pull/17029)) by @wenshao
- Experimental loop switches now resolve per surface and can be forced on or off by environment overrides such as 1, 0, or headless,acp=0. ([#17055](https://github.com/QwenLM/qwen-code/pull/17055)) by @wenshao
- Adds a send-only WeCom group webhook Channel that can deliver Notify outputs, prompt results, and supported scheduled-task results to a configured WeCom group. ([#17223](https://github.com/QwenLM/qwen-code/pull/17223)) by @jkxiao
- Adds a send-only WeCom Webhook connection method with group URL configuration, channel control, and scheduled delivery selection. ([#17224](https://github.com/QwenLM/qwen-code/pull/17224)) by @jkxiao
- Makes PR watch operator-owned by adding the operator-only serve.sessionPrWatch setting and retiring GitHub channel state-transition delivery. ([#17214](https://github.com/QwenLM/qwen-code/pull/17214)) by @wenshao
- Restored native /memory controls and User/Project file or managed-folder actions in the CLI, with workspace settings persisting across restarts. ([#17213](https://github.com/QwenLM/qwen-code/pull/17213)) by @chiga0
- Adds multi-workspace support to the Web Shell Goals page, merging goals from trusted workspaces, adding workspace badges, and letting new goals target a selected workspace. ([#17230](https://github.com/QwenLM/qwen-code/pull/17230)) by @wenshao
- Adds experimental.unifiedAgentLoop hosted surface so Hosted Harness model rounds can use the shared agent loop while the legacy path remains default. ([#17264](https://github.com/QwenLM/qwen-code/pull/17264)) by @wenshao

#### Bug Fixes

- AUTO permission checks now judge explicit user authorization, especially for destructive, discarding, shared-history, or bulk actions, rather than mere relevance. ([#16858](https://github.com/QwenLM/qwen-code/pull/16858)) by @yanyukang2003-ux
- When Full Access (yolo) is active, the web shell composer mode trigger now shows its icon and label in the destructive color, keeping the risky mode visibly marked. ([#17100](https://github.com/QwenLM/qwen-code/pull/17100)) by @callmeYe
- Synchronous managed-session rename settlement no longer waits on the stale tenant guard, allowing concurrent first renames to settle independently within or across tenants. ([#17074](https://github.com/QwenLM/qwen-code/pull/17074)) by @doudouOUC
- fix(web-shell): preserve observer activity during recovery ([#17098](https://github.com/QwenLM/qwen-code/pull/17098)) by @callmeYe
- fix(web-shell): show timeline on narrower screens ([#16986](https://github.com/QwenLM/qwen-code/pull/16986)) by @callmeYe
- fix(deps): 修复 MCP、DOMPurify 和压缩请求解析漏洞 ([#17105](https://github.com/QwenLM/qwen-code/pull/17105)) by @chiga0
- fix(managed-agent): stop the legacy CSI guard from gap-locking other Sessions ([#17069](https://github.com/QwenLM/qwen-code/pull/17069)) by @doudouOUC
- Updated qs, fast-uri, ip-address, Hono, and Node adapter security dependencies across workspace and Mobile MCP trees. ([#17134](https://github.com/QwenLM/qwen-code/pull/17134)) by @chiga0
- AUTO mode no longer tries filesystem resolution for HTTP(S) URLs, preventing Windows network lookup delays and session termination before requests start. ([#17127](https://github.com/QwenLM/qwen-code/pull/17127)) by @callmeYe
- Native Anthropic conversations now omit unsigned thinking blocks from completed history while keeping visible answers, signed thinking, and completed tool exchanges. ([#17031](https://github.com/QwenLM/qwen-code/pull/17031)) by @callmeYe
- Updated fast-uri and ip-address in the independent Live Host and CUA Electron installations to secure versions, closing remaining URI and IPv6 advisories. ([#17147](https://github.com/QwenLM/qwen-code/pull/17147)) by @chiga0
- Goal status messages now show a compact one-line objective preview with Expand details, keeping long objectives from filling the chat. ([#17133](https://github.com/QwenLM/qwen-code/pull/17133)) by @callmeYe
- An unconfirmed send from another conversation no longer locks the composer; it remains editable, but submission is blocked until retry or discard. ([#17140](https://github.com/QwenLM/qwen-code/pull/17140)) by @yiliang114
- Edit now recovers matches between non-ASCII text and Unicode escape spellings when exact matching fails, preserving the file's original representation. ([#17096](https://github.com/QwenLM/qwen-code/pull/17096)) by @callmeYe
- Raises the document export renderer size budget to 2,136,000 bytes so current builds pass export validation. ([#17153](https://github.com/QwenLM/qwen-code/pull/17153)) by @chiga0
- Upgrades glob and minimatch together to secure versions, improving matching reliability and preventing search regressions. ([#17149](https://github.com/QwenLM/qwen-code/pull/17149)) by @chiga0
- Hover timestamps no longer cover message controls in the web shell, keeping buttons such as Goal details readable. ([#17168](https://github.com/QwenLM/qwen-code/pull/17168)) by @callmeYe
- Removes obsolete ExcelJS archive dependency paths and updates unzipper to 0.12.5 for cleaner dependency resolution. ([#17163](https://github.com/QwenLM/qwen-code/pull/17163)) by @chiga0
- Upgrades minimatch and glob dependencies in independent Electron build trees to address security advisories. ([#17165](https://github.com/QwenLM/qwen-code/pull/17165)) by @chiga0
- fix(external-context): deflake malformed proxy env test (#17176) ([#17179](https://github.com/QwenLM/qwen-code/pull/17179)) by @qwen-code-dev-bot
- Prevents table toolbar overlap in narrow web-shell views by compacting controls, shortening summaries, and preserving row counts. ([#17020](https://github.com/QwenLM/qwen-code/pull/17020)) by @Lilian0122
- Clears non-sensitive OpenTUI extension-setting drafts when Ctrl+C is pressed, fixing text accumulation in ordinary setting fields. ([#15951](https://github.com/QwenLM/qwen-code/pull/15951)) by @chiga0
- Prepares file watchers before final interactive exit so /quit can complete cleanly instead of leaving the CLI process alive. ([#17148](https://github.com/QwenLM/qwen-code/pull/17148)) by @chiga0
- Fixes Unicode Edit recovery so it no longer damages syntax by matching inside backslash, hexadecimal, or Unicode escape sequences. ([#17152](https://github.com/QwenLM/qwen-code/pull/17152)) by @callmeYe
- fix(ci): route classify_pr by association and admit dispatch to the fleet ([#17178](https://github.com/QwenLM/qwen-code/pull/17178)) by @yiliang114
- Terminal tabs, web previews, local and slash commands, and related shell flows now keep working over plain HTTP by generating IDs when native UUID support is unavailable. ([#17196](https://github.com/QwenLM/qwen-code/pull/17196)) by @wenshao
- Managed Sessions /loop schedules now recover more efficiently and only expose the cron tools declared for the session profile. ([#17197](https://github.com/QwenLM/qwen-code/pull/17197)) by @wenshao
- Fixes the agent tab context usage meter to use the agent's own model window instead of the main session window. ([#13614](https://github.com/QwenLM/qwen-code/pull/13614)) by @Shizoqua
- Fixed the CLI feedback prompt to preserve typed input and made newly registered workflow commands appear immediately in the model-facing catalog. ([#17233](https://github.com/QwenLM/qwen-code/pull/17233)) by @qqqys
- Fixed managed-agent configuration reads to accept PUBLISHED as a settled state for the relevant Agent resources. ([#17207](https://github.com/QwenLM/qwen-code/pull/17207)) by @yiliang114
- Fixed the memory-manager integration suite so it can choose an output root without requiring a special environment variable. ([#17265](https://github.com/QwenLM/qwen-code/pull/17265)) by @wenshao
- Returns correlated error responses for Java SDK control callback failures, including request ID, subtype, and error value. ([#17113](https://github.com/QwenLM/qwen-code/pull/17113)) by @Afloat16
- Fixes release validation failures in interactive memory-manager tests by ensuring fake editor and opener scripts run correctly. ([#17294](https://github.com/QwenLM/qwen-code/pull/17294)) by @qwen-code-dev-bot
- Fixes managed agent child sessions to use inherited extension configuration at committed state and report failures before Runtime acquisition. ([#17281](https://github.com/QwenLM/qwen-code/pull/17281)) by @yiliang114

#### Performance

- Improves CLI performance in ACP by skipping interactive extension watching, reducing startup contention. ([#17177](https://github.com/QwenLM/qwen-code/pull/17177)) by @callmeYe
- Speeds up the first native ACP session by overlapping initialization work and deferring unneeded command and dependency loading. ([#17209](https://github.com/QwenLM/qwen-code/pull/17209)) by @callmeYe
- Improves Java transcript performance by sharing immutable event snapshots instead of duplicating parsed page data. ([#17115](https://github.com/QwenLM/qwen-code/pull/17115)) by @Afloat16
- Speeds up the Web Shell Daemon Status Usage dashboard by caching per-transcript usage summaries and rescanning only changed transcripts. ([#17239](https://github.com/QwenLM/qwen-code/pull/17239)) by @wenshao

#### Documentation

- Adds bilingual Managed Agent design documentation inventorying lifecycle claim mirrors and tenant guards without changing runtime behavior. ([#17073](https://github.com/QwenLM/qwen-code/pull/17073)) by @doudouOUC
- Documents streaming tool dispatch decisions in English and Chinese, with opt-in implementation deferred to a follow-up. ([#17171](https://github.com/QwenLM/qwen-code/pull/17171)) by @qqqys
- README Capabilities now presents a grouped overview of Qwen Code features, with links to user docs and labels for experimental and opt-in features. ([#17226](https://github.com/QwenLM/qwen-code/pull/17226)) by @wenshao
- Added design documentation evaluating the Hosted Harness agent-loop migration and its separation into journaled tool batch and model round paths. ([#17248](https://github.com/QwenLM/qwen-code/pull/17248)) by @wenshao
- Updated README availability claims to distinguish default features from experimental or opt-in features and expanded listed chat channels. ([#17263](https://github.com/QwenLM/qwen-code/pull/17263)) by @wenshao
- Updates README capability labels to avoid repeated pitch text and links /resume to the commands reference. ([#17277](https://github.com/QwenLM/qwen-code/pull/17277)) by @wenshao
- Updates PR watch design documents to record shipped status, settled review questions, and the removal of the enablement switch. ([#17250](https://github.com/QwenLM/qwen-code/pull/17250)) by @wenshao

#### Internal Changes

- Web shell test now opens Session Overview from the footer entry instead of the More menu, matching single-column layouts. ([#17067](https://github.com/QwenLM/qwen-code/pull/17067)) by @qwen-code-dev-bot
- Managed Agent schema initialization now uses ManagedSchema.initialize directly after removing the redundant JdbcRuntimeBrokerSchema alias. ([#17075](https://github.com/QwenLM/qwen-code/pull/17075)) by @doudouOUC
- refactor(managed-agent): drop the catalog probe and repeated root lock from binding control ([#17072](https://github.com/QwenLM/qwen-code/pull/17072)) by @doudouOUC
- test(cli): compare the kernel off and on in every headless parity scenario ([#17130](https://github.com/QwenLM/qwen-code/pull/17130)) by @qqqys
- Improves ACP turn handling by replacing host-ownership flags with explicit turn inputs and caller-owned interaction spans. ([#17070](https://github.com/QwenLM/qwen-code/pull/17070)) by @yiliang114
- Adds an embedding regression test and removes obsolete release repair steps to preserve Managed Agent scheduler isolation. ([#17139](https://github.com/QwenLM/qwen-code/pull/17139)) by @doudouOUC
- Stabilizes the TUI background notification parity test by normalizing launch size fields and PID-width variations. ([#17114](https://github.com/QwenLM/qwen-code/pull/17114)) by @qwen-code-dev-bot
- Stabilizes headless and TUI agent-loop parity tests to reduce flaky CI failures without weakening assertions. ([#17172](https://github.com/QwenLM/qwen-code/pull/17172)) by @yiliang114
- Moves the mid-width toolbar compaction test into the intended container-width band; no product behavior changes. ([#17187](https://github.com/QwenLM/qwen-code/pull/17187)) by @wenshao
- Stabilizes the managed runtime terminal replay test by attaching the output listener before WebSocket reconnection; no product behavior changes. ([#17194](https://github.com/QwenLM/qwen-code/pull/17194)) by @qwen-code-dev-bot
- Adds a CI lane that verifies shared-loop and event-bus agent execution across Managed headless, AgentCore, and ACP entry points. ([#17180](https://github.com/QwenLM/qwen-code/pull/17180)) by @yiliang114
- CI stability improves for large transcript export tests on shared ARM64 runners without weakening regression detection on GitHub-hosted CI or local runs. ([#17205](https://github.com/QwenLM/qwen-code/pull/17205)) by @qwen-code-dev-bot
- Adds tests verifying Managed Sessions automation handling of null creator keys and tenant isolation, with no production behavior change. ([#17235](https://github.com/QwenLM/qwen-code/pull/17235)) by @wenshao
- test(external-context): clear lowercase proxy vars in the fail-fast pack test ([#17240](https://github.com/QwenLM/qwen-code/pull/17240)) by @wenshao
- Internal test change: deflakes the queued-input parity case by treating process-derived shell result size telemetry as volatile. ([#17220](https://github.com/QwenLM/qwen-code/pull/17220)) by @qwen-code-dev-bot
- Internal test change: strengthens CI coverage for tree-ref encoding guards and corrects misleading test comments. ([#17191](https://github.com/QwenLM/qwen-code/pull/17191)) by @wenshao
- Internal test change: makes the external-context fail-fast pack test self-contained on proxied runners and adjusts its subprocess timeout. ([#17246](https://github.com/QwenLM/qwen-code/pull/17246)) by @qwen-code-dev-bot
- Improved web-shell retention tests so wheel events target the transcript and virtualized card restore checks run reliably. ([#17242](https://github.com/QwenLM/qwen-code/pull/17242)) by @wenshao
- Improved ACP integration tests by counting loop rounds with a dedicated marker for each runAgentLoop call. ([#17227](https://github.com/QwenLM/qwen-code/pull/17227)) by @qqqys
- Removes an unused per-call client ID override from Web Shell QR-login wiring without changing login behavior. ([#16999](https://github.com/QwenLM/qwen-code/pull/16999)) by @wenshao
- Moves trusted pull request CI jobs to persistent runners while keeping untrusted PRs on disposable runners. ([#17279](https://github.com/QwenLM/qwen-code/pull/17279)) by @yiliang114

**Full Changelog**: https://github.com/QwenLM/qwen-code/compare/v0.27.3...v0.27.4

## [0.27.3](https://github.com/QwenLM/qwen-code/releases/tag/v0.27.3) - 2026-11-13

### Highlights

_See the complete change list below._

### Breaking Changes

No known breaking changes.

### Complete Change List

#### Features

- Added chips above the Web Shell composer for unfinished background workflows, shells, monitors, and local agents, replacing the status-bar task pill. ([#16813](https://github.com/QwenLM/qwen-code/pull/16813)) by @qqqys
- Added Chinese localization for GitHub channel event prompts in PR-bound sessions when the channel UI language is Chinese, while other languages remain English. ([#16773](https://github.com/QwenLM/qwen-code/pull/16773)) by @wenshao
- Managed MCP now counts only up to 32 live selections, retains removed entries for recovery, keeps the 16-enabled limit, and caps retained snapshots at 96 entries. ([#15161](https://github.com/QwenLM/qwen-code/pull/15161)) by @yiliang114
- Added managed-agent SPIs that let embedding applications import exact Skill or extension revisions from external sources and store compiled archives in private storage. ([#16882](https://github.com/QwenLM/qwen-code/pull/16882)) by @doudouOUC
- Enables Mods to rewrite displayed reply rows in the OpenTUI terminal via ui.render while preserving stored message text and /copy output. ([#16873](https://github.com/QwenLM/qwen-code/pull/16873)) by @qqqys
- Records pull request states from slim listings and passes their keys to the watch so closed pull requests can leave view rotation correctly. ([#16847](https://github.com/QwenLM/qwen-code/pull/16847)) by @wenshao
- Adds a sending-only dingtalk-webhook channel that posts notifications and successful task results as Markdown to configured DingTalk custom group robots. ([#16802](https://github.com/QwenLM/qwen-code/pull/16802)) by @jkxiao
- Sidebar session lists now expand ten sessions per click, with labels showing remaining count, instead of showing all at once. ([#16830](https://github.com/QwenLM/qwen-code/pull/16830)) by @wenshao
- Managed Sessions now store oversized resources and compacted closed journals in object storage, preserving recovery and normal reads. ([#16868](https://github.com/QwenLM/qwen-code/pull/16868)) by @doudouOUC
- Adds internal event-bus primitives for the unified agent loop without changing current behavior. ([#16935](https://github.com/QwenLM/qwen-code/pull/16935)) by @wenshao
- Adds DingTalk webhook configuration in Web Shell and lets Scheduled Tasks pick saved Channel destinations. ([#16804](https://github.com/QwenLM/qwen-code/pull/16804)) by @jkxiao
- Lets embedding hosts add header and per-model content to the composer model picker while preserving native search, selection, and keyboard behavior. ([#16933](https://github.com/QwenLM/qwen-code/pull/16933)) by @callmeYe
- Adds opt-in AgentLoopOptions.useEventBus to run the shared agent loop on event-bus handlers without changing observable behavior. ([#16938](https://github.com/QwenLM/qwen-code/pull/16938)) by @wenshao
- The sandboxed /verify flow now deepens the checkout to include the PR and base history needed before verification, improving handling of force-pushes and missing commits. ([#16781](https://github.com/QwenLM/qwen-code/pull/16781)) by @wenshao
- feat(cli): enable the event-bus agent loop on headless behind an experimental setting ([#16994](https://github.com/QwenLM/qwen-code/pull/16994)) by @wenshao
- When experimental.unifiedAgentLoop is enabled, AgentCore model rounds now run through the shared agent loop. ([#16880](https://github.com/QwenLM/qwen-code/pull/16880)) by @qqqys
- feat(workflows): allow model-requested background runs in ACP sessions ([#16876](https://github.com/QwenLM/qwen-code/pull/16876)) by @qqqys
- feat(core): run AgentCore's tool batches on the shared agent loop ([#17035](https://github.com/QwenLM/qwen-code/pull/17035)) by @qqqys
- feat: Manual session PR binding (/pr command + Web Shell dialog) ([#16877](https://github.com/QwenLM/qwen-code/pull/16877)) by @wenshao
- Managed agent journal readers now resolve evicted records from journal packs, enabling qwen.managed-agent.session-resources.deletion-enabled. ([#17047](https://github.com/QwenLM/qwen-code/pull/17047)) by @doudouOUC
- Managed Sessions now store self-paced /loop wakeups durably in the session journal so they survive restarts and takeovers. ([#16835](https://github.com/QwenLM/qwen-code/pull/16835)) by @wenshao

#### Bug Fixes

- Fixed managed-agent session close to release the MCP owner so MCP configurations are no longer left drained or held after closing. ([#16728](https://github.com/QwenLM/qwen-code/pull/16728)) by @wenshao
- Improved managed-agent reliability when parsing Harness conflict error codes, reading host command output, and reporting exception causes. ([#16826](https://github.com/QwenLM/qwen-code/pull/16826)) by @doudouOUC
- Web Shell approval picker is now more compact, and Full Access (yolo) is visually marked as a destructive, high-risk mode. ([#16874](https://github.com/QwenLM/qwen-code/pull/16874)) by @callmeYe
- CI ephemeral runners can now remain available past their age threshold and finish late-assigned jobs instead of being destroyed prematurely. ([#16871](https://github.com/QwenLM/qwen-code/pull/16871)) by @yiliang114
- Web Shell WeChat login startup now uses the daemon's longer QR creation timeout, preventing logins from aborting when QR minting takes up to 30 seconds. ([#16838](https://github.com/QwenLM/qwen-code/pull/16838)) by @wenshao
- CLI startup in Docker or Podman sandboxes now creates the sandbox home directory and tolerates a missing $HOME instead of crashing. ([#16878](https://github.com/QwenLM/qwen-code/pull/16878)) by @yiliang114
- Web Shell managed model changes are now acknowledged correctly after failed reads, preventing the picker from staying stuck and avoiding duplicate resubmissions. ([#16869](https://github.com/QwenLM/qwen-code/pull/16869)) by @yiliang114
- Fixed CI failures by making TUI agent-loop parity approval waits verify approved file effects and restoring checkstyle import order, improving pipeline reliability. ([#16881](https://github.com/QwenLM/qwen-code/pull/16881)) by @wenshao
- Fixed CI capture tests on fork PR runners by installing the DejaVu font package so bold and plain terminal renders differ correctly. ([#16864](https://github.com/QwenLM/qwen-code/pull/16864)) by @qwen-code-dev-bot
- Allows ephemeral runner managers to drain running jobs before shutdown, reducing interrupted jobs and leftover containers during restarts. ([#16892](https://github.com/QwenLM/qwen-code/pull/16892)) by @yiliang114
- Fixes the shell-command explanation and thinking-translation popovers to keep their intended 480px width instead of falling back to a narrower default. ([#16916](https://github.com/QwenLM/qwen-code/pull/16916)) by @callmeYe
- Fixes private CSI retirements that stalled after freezing by reading frozen commit bodies with the correct larger size limit. ([#16923](https://github.com/QwenLM/qwen-code/pull/16923)) by @doudouOUC
- Allows manual workspace memory forget while automatic memory is disabled, and Direct ACP rejects it when an external tool guard provider is attached. ([#16913](https://github.com/QwenLM/qwen-code/pull/16913)) by @callmeYe
- Aligns shell-command approval explanation and permission choices in one responsive footer so the approval card looks consistent on wide and narrow screens. ([#16914](https://github.com/QwenLM/qwen-code/pull/16914)) by @callmeYe
- Moves sidebar session sorting next to multi-select in the session action row, keeping sort options and saved preferences unchanged. ([#16776](https://github.com/QwenLM/qwen-code/pull/16776)) by @deggs7
- Raises the web-shell production build heap limit to 4096MB to prevent macOS out-of-memory failures during companion releases. ([#16902](https://github.com/QwenLM/qwen-code/pull/16902)) by @yiliang114
- GitHub channel now retries stored replies in the background while running after rate-limit refusals, not only at start. ([#16839](https://github.com/QwenLM/qwen-code/pull/16839)) by @wenshao
- CLI channel status now counts routes persisted by qwen serve workers, fixing underreported daemon-managed channel conversations. ([#16929](https://github.com/QwenLM/qwen-code/pull/16929)) by @wenshao
- Fixes base64 handling so activation proof fields honor their declared size limits instead of being incorrectly clamped. ([#16934](https://github.com/QwenLM/qwen-code/pull/16934)) by @doudouOUC
- Managed model selection follows DAC flow and applies immediately after validation, refreshing in background without blocking confirmation. ([#16890](https://github.com/QwenLM/qwen-code/pull/16890)) by @yiliang114
- CI pool jobs now clear stale package-manager cache and workspace git state before checkout, preventing failures from previous runs. ([#16939](https://github.com/QwenLM/qwen-code/pull/16939)) by @yiliang114
- In auto-edit mode, tool calls matching permissions.ask rules now require confirmation instead of being automatically approved. ([#16932](https://github.com/QwenLM/qwen-code/pull/16932)) by @qqqys
- Web Shell now supports GitLab as a repository-only channel, accepting nested project paths and hiding direct-message controls. ([#16845](https://github.com/QwenLM/qwen-code/pull/16845)) by @wenshao
- fix(managed-agent): map the resend identity conflict to 409 and pin the projection wire shape ([#16846](https://github.com/QwenLM/qwen-code/pull/16846)) by @wenshao
- Centralized CSI retirement size bounds and strengthened base64 validation so managed-agent retirement commits stay within consistent limits. ([#16956](https://github.com/QwenLM/qwen-code/pull/16956)) by @doudouOUC
- Updated the CI workflow-size baseline after approved growth so nightly release script tests stop failing. ([#16978](https://github.com/QwenLM/qwen-code/pull/16978)) by @qwen-code-dev-bot
- Added a builder lease to prevent concurrent journal-pack publication races that could advance watermarks without publishing a pack. ([#16983](https://github.com/QwenLM/qwen-code/pull/16983)) by @doudouOUC
- Vertically centers the live-session timeline in the chat area and keeps turn navigation aligned when request confirmation is visible. ([#16912](https://github.com/QwenLM/qwen-code/pull/16912)) by @callmeYe
- Cancels pending QQ login sessions when the channel editor closes or the page unloads, preventing stale login sessions from lingering. ([#16841](https://github.com/QwenLM/qwen-code/pull/16841)) by @wenshao
- Makes file-history backup capture crash-safe by writing backups atomically, preserving permissions, and cleaning up temporary files on failure. ([#16926](https://github.com/QwenLM/qwen-code/pull/16926)) by @wenshao
- Fixed CLI detach so config-scoped Hook owners are not prematurely released, preventing recovered turns from invalidating owners that should persist. ([#16594](https://github.com/QwenLM/qwen-code/pull/16594)) by @wenshao
- System prompts are now resolved after selecting the model for each request, improving correctness for overrides, fallbacks, and non-streaming requests. ([#17023](https://github.com/QwenLM/qwen-code/pull/17023)) by @callmeYe
- Fixed the CLI SSH storage probe to reject hosts with unreadable machine identities using a clear non-retryable error instead of leaking ENOENT. ([#17034](https://github.com/QwenLM/qwen-code/pull/17034)) by @yiliang114
- Fixed web-shell home-only embeddings to hide redundant navigation while keeping settings, theme, status, and expand controls in the session footer. ([#17027](https://github.com/QwenLM/qwen-code/pull/17027)) by @chiga0
- Updated Browser Use to bundle Zod 4.6.6, removing an advisory-affected dependency; locator validation stays the same, while error code and message text may change. ([#17022](https://github.com/QwenLM/qwen-code/pull/17022)) by @yiliang114
- Fixed Settings in the web-shell welcome screen so the selected model immediately shows as current after Set current is clicked. ([#16819](https://github.com/QwenLM/qwen-code/pull/16819)) by @deggs7
- Changed permission handling so commands containing git commit --amend require human approval instead of being hard blocked in AUTO mode. ([#16075](https://github.com/QwenLM/qwen-code/pull/16075)) by @yiliang114
- ci: classify the disk floor refusal, and keep survey checkouts off /tmp ([#17011](https://github.com/QwenLM/qwen-code/pull/17011)) by @yiliang114
- fix(managed-agent): repair rename recovery test and address the #17006 review round ([#17043](https://github.com/QwenLM/qwen-code/pull/17043)) by @doudouOUC
- fix(permissions): see the write in a `>|` clobber redirect ([#17042](https://github.com/QwenLM/qwen-code/pull/17042)) by @yiliang114

#### Performance

- Managed Agent reconciliation skips unnecessary delivery-record reads and batches segment-plan writes and reads, reducing sweep overhead. ([#16865](https://github.com/QwenLM/qwen-code/pull/16865)) by @wenshao

#### Documentation

- docs(providers): document Wiro AI under OpenAI-compatible providers ([#16850](https://github.com/QwenLM/qwen-code/pull/16850)) by @EminBudak
- Clarified documentation that the Skill endpoint updates workspace Skill settings by name. ([#16833](https://github.com/QwenLM/qwen-code/pull/16833)) by @521Peter
- README now includes a Qwen Code 1.0 Preview section with links and clarifies that installation commands shown below are for the main version. ([#16872](https://github.com/QwenLM/qwen-code/pull/16872)) by @0xvincent
- Formatted README with the repository's pinned Prettier version to fix the Lint & Static workflow failure without changing prose or code. ([#16887](https://github.com/QwenLM/qwen-code/pull/16887)) by @yiliang114
- Updated WeChat channel documentation to name the conversation the bot reads and explain admission steps that can silently drop messages. ([#16888](https://github.com/QwenLM/qwen-code/pull/16888)) by @wenshao
- Updates reply-loss design notes to match terminal-drain behavior, clarifying release-before-forward ends with the session released and no storage owner retained. ([#16898](https://github.com/QwenLM/qwen-code/pull/16898)) by @yiliang114
- Clarifies WeChat documentation that unapproved first messages receive a pairing-code reply and are not replayed after approval. ([#16930](https://github.com/QwenLM/qwen-code/pull/16930)) by @wenshao
- Documentation now lists only the current deletion-enabled reader-migration preconditions and notes that WorkspaceCsiCheckpointSnapshotStore was removed. ([#16984](https://github.com/QwenLM/qwen-code/pull/16984)) by @doudouOUC
- Managed Agent gate documentation now explains why the gate is not yet a required check and how its pass rate is measured. ([#16955](https://github.com/QwenLM/qwen-code/pull/16955)) by @yiliang114
- Design docs now cross-link the event-bus agent loop and unified-agent loop and update the unified-loop status. ([#17014](https://github.com/QwenLM/qwen-code/pull/17014)) by @wenshao
- Updated Browser Use development documentation to use corepack pnpm install instead of npm install. ([#17019](https://github.com/QwenLM/qwen-code/pull/17019)) by @qqqys
- CLAUDE.md now imports AGENTS.md so repository conventions load automatically at session start. ([#17017](https://github.com/QwenLM/qwen-code/pull/17017)) by @qqqys
- Updated Browser Use documentation to correctly attribute bundle-size differences to esbuild path comments. ([#17041](https://github.com/QwenLM/qwen-code/pull/17041)) by @yiliang114
- docs(core): correct stale PR status and preview file count in event-bus design ([#16952](https://github.com/QwenLM/qwen-code/pull/16952)) by @wenshao

#### Internal Changes

- Made hosted tool output publication always asynchronous, returning HTTP 202 pending state and relying on background verification instead of synchronous upload mode. ([#16840](https://github.com/QwenLM/qwen-code/pull/16840)) by @doudouOUC
- Added CLI tests verifying OpenTUI steering input and retry behavior when experimental.unifiedAgentLoop is enabled. ([#16820](https://github.com/QwenLM/qwen-code/pull/16820)) by @qqqys
- Improves test fidelity for managed-agent channel recording without changing production behavior. ([#16843](https://github.com/QwenLM/qwen-code/pull/16843)) by @wenshao
- Improved CI reliability by giving the hosted-harness message-stop test a longer settle budget for the halted message turn, reducing flaky failures. ([#16855](https://github.com/QwenLM/qwen-code/pull/16855)) by @qwen-code-dev-bot
- Fixed web-shell browser tests by making Collapse button lookups exact so they no longer match Collapse all workspaces. ([#16905](https://github.com/QwenLM/qwen-code/pull/16905)) by @yiliang114
- Restored the nightly Desktop Checks RHEL 10 rpm build by re-pinning the build root to a current CentOS Stream 10 image digest. ([#16897](https://github.com/QwenLM/qwen-code/pull/16897)) by @yiliang114
- Updates subscription activation tests to match the current behavior where activated models are not persisted as workspace default. ([#16904](https://github.com/QwenLM/qwen-code/pull/16904)) by @yiliang114
- Improves web-shell test stability by starting the composer context mobile hover check from a neutral focus state. ([#16907](https://github.com/QwenLM/qwen-code/pull/16907)) by @yiliang114
- Improves managed-agent CSI retirement reliability by limiting retirement evidence to the affected session. ([#16910](https://github.com/QwenLM/qwen-code/pull/16910)) by @doudouOUC
- Adds acceptance tests for generated UI bill splitter, checklist, activity form, and plan comparator scenarios. ([#16811](https://github.com/QwenLM/qwen-code/pull/16811)) by @qqqys
- Fixes the nightly web-shell Browser Regression test cluster by addressing E2E-layer failures without changing product behavior. ([#16919](https://github.com/QwenLM/qwen-code/pull/16919)) by @yiliang114
- Completes managed-agent broker facade decomposition with no user-visible behavior change. ([#16922](https://github.com/QwenLM/qwen-code/pull/16922)) by @doudouOUC
- Removes uncalled managed-agent CSI admission and workspace catalog code with no user-visible behavior change. ([#16928](https://github.com/QwenLM/qwen-code/pull/16928)) by @doudouOUC
- Refactors managed-agent persistence by extracting binding admission and fence engine logic without changing user-visible behavior. ([#16936](https://github.com/QwenLM/qwen-code/pull/16936)) by @doudouOUC
- Adds CI tests that pin lint-lane gate conditions and failure policy for docs-only pull requests without changing workflow behavior. ([#16950](https://github.com/QwenLM/qwen-code/pull/16950)) by @yiliang114
- Preinstalled Chromium, ffmpeg, and libraries in the disposable-runner CI image and capped typecheck heap to avoid browser downloads. ([#16951](https://github.com/QwenLM/qwen-code/pull/16951)) by @yiliang114
- Made TUI agent-loop parity tests ignore the startup date so runs crossing midnight no longer fail. ([#16961](https://github.com/QwenLM/qwen-code/pull/16961)) by @qwen-code-dev-bot
- Removed unused CSI checkpoint snapshot and pod-log reader tooling that had no production callers. ([#16957](https://github.com/QwenLM/qwen-code/pull/16957)) by @doudouOUC
- Finished CSI bound cleanup so managed-agent history decoding consistently enforces the new size limits. ([#16981](https://github.com/QwenLM/qwen-code/pull/16981)) by @doudouOUC
- Routed credential-free Web Shell PR jobs to ephemeral runners while keeping privileged publishing and managed-host push runs on GitHub-hosted runners. ([#16917](https://github.com/QwenLM/qwen-code/pull/16917)) by @yiliang114
- Removes unused in-memory runtime broker repositories and shifts tests to JDBC storage to match production behavior. ([#16953](https://github.com/QwenLM/qwen-code/pull/16953)) by @doudouOUC
- Re-runs a failed unit-test workspace once when Vitest reports only worker RPC timeout errors, reducing false CI failures on contended hosts. ([#16945](https://github.com/QwenLM/qwen-code/pull/16945)) by @yiliang114
- CI now checks host CPU load before unit suites start and fails quickly with a rerun prompt when the host is too contended. ([#16987](https://github.com/QwenLM/qwen-code/pull/16987)) by @yiliang114
- Added tests ensuring the default tool executor correctly passes scheduler options and runtime content-generator view through the event-bus path. ([#17009](https://github.com/QwenLM/qwen-code/pull/17009)) by @wenshao
- Session renames now complete synchronously, so the confirmed session title is shown immediately and consistently. ([#17006](https://github.com/QwenLM/qwen-code/pull/17006)) by @doudouOUC
- CI lint gate freshness checks are narrowed to the lint slice and related follow-up fixes are included. ([#16946](https://github.com/QwenLM/qwen-code/pull/16946)) by @yiliang114
- SSH bootstrap process tests now pin the Linux host machine-id to avoid failures on runners lacking it. ([#16976](https://github.com/QwenLM/qwen-code/pull/16976)) by @qwen-code-dev-bot
- Hardened the lint freshness gate so stale lint configurations and invalid workflow definitions cause a clear CI failure. ([#17028](https://github.com/QwenLM/qwen-code/pull/17028)) by @yiliang114
- test(channels): pin bound-event localization contracts ([#17026](https://github.com/QwenLM/qwen-code/pull/17026)) by @wenshao
- ci: bake the standalone runtime archives into the ephemeral image ([#17033](https://github.com/QwenLM/qwen-code/pull/17033)) by @yiliang114
- chore(managed-agent): trim verification meta-ratchets and align local gate profiles ([#17044](https://github.com/QwenLM/qwen-code/pull/17044)) by @doudouOUC
- Internal test now opens Settings from the inline footer action in Home-only shells instead of the removed More menu. ([#17066](https://github.com/QwenLM/qwen-code/pull/17066)) by @qwen-code-dev-bot
- Container-boundary preflight tests now derive expected isolation markers from the environment while still requiring SANDBOX=docker. ([#17049](https://github.com/QwenLM/qwen-code/pull/17049)) by @qwen-code-dev-bot
- Managed agent server distribution now ships as a single executable jar, removing redundant operator-tool jars. ([#17064](https://github.com/QwenLM/qwen-code/pull/17064)) by @doudouOUC
- Managed agent OSS reads no longer perform redundant bucket-versioning probes, and object storage can be used without enabling tool publication. ([#17058](https://github.com/QwenLM/qwen-code/pull/17058)) by @doudouOUC

### New Contributors

- @EminBudak made their first contribution in [#16850](https://github.com/QwenLM/qwen-code/pull/16850)
- @0xvincent made their first contribution in [#16872](https://github.com/QwenLM/qwen-code/pull/16872)

**Full Changelog**: https://github.com/QwenLM/qwen-code/compare/v0.27.2...v0.27.3

## [0.27.2](https://github.com/QwenLM/qwen-code/releases/tag/v0.27.2) - 2026-11-10

### Highlights

- Web Shell can configure WeChat, QQ, and Email channels, including QR login, scan progress, identity display, and logout where supported. ([#16736](https://github.com/QwenLM/qwen-code/pull/16736), [#16724](https://github.com/QwenLM/qwen-code/pull/16724), [#16746](https://github.com/QwenLM/qwen-code/pull/16746))
- Mods can run one-off $.model.complete calls, rewrite displayed AssistantMessage text via ui.render, and persist plugin values with $.store. ([#16737](https://github.com/QwenLM/qwen-code/pull/16737), [#16794](https://github.com/QwenLM/qwen-code/pull/16794), [#16791](https://github.com/QwenLM/qwen-code/pull/16791))
- /btw side questions are replayed for context, and Managed Agent adds private follow-ups with manual or optional automatic session recaps. ([#16408](https://github.com/QwenLM/qwen-code/pull/16408), [#16758](https://github.com/QwenLM/qwen-code/pull/16758))
- Pending approvals now appear in the live panel and can trigger a terminal bell or desktop notification when the terminal is unfocused. ([#16800](https://github.com/QwenLM/qwen-code/pull/16800), [#16809](https://github.com/QwenLM/qwen-code/pull/16809))
- Web Shell shows turns, output speed, total tokens, and cache hit rate under the composer, with hover details and Token Usage access. ([#16815](https://github.com/QwenLM/qwen-code/pull/16815))
- Users can import a Skill from the original Runtime workspace of a selected Session and install it explicitly without re-uploading it. ([#16638](https://github.com/QwenLM/qwen-code/pull/16638))

### Breaking Changes

- fix(deps)!: upgrade dependencies shipped by SDK and Web Shell ([#16452](https://github.com/QwenLM/qwen-code/pull/16452)) by @yiliang114

### Complete Change List

#### Features

- Lets users import a Skill from the original Runtime workspace of a selected Session and install it explicitly without re-uploading it. ([#16638](https://github.com/QwenLM/qwen-code/pull/16638)) by @doudouOUC
- Makes /btw side questions part of the session and replays the last 20 answered side questions so follow-ups can reference earlier ones. ([#16408](https://github.com/QwenLM/qwen-code/pull/16408)) by @sorrycc
- Adds Tool v4 execution measurements to Managed activity diagnostics, showing duration, valid sample counts, and proposed versus applied line changes. ([#16498](https://github.com/QwenLM/qwen-code/pull/16498)) by @doudouOUC
- Daemon PR-state watch adds allowed-host discovery from gh configuration and ordered shutdown while remaining turned off. ([#16732](https://github.com/QwenLM/qwen-code/pull/16732)) by @wenshao
- With experimental.unifiedAgentLoop enabled, OpenTUI model rounds now run through the shared agent loop, improving parity with Ink while keeping its own tool step. ([#16743](https://github.com/QwenLM/qwen-code/pull/16743)) by @qqqys
- Mods can now run one-off text completions with $.model.complete(request, {signal}), using the session client without tools, history, or an added system prompt. ([#16737](https://github.com/QwenLM/qwen-code/pull/16737)) by @qqqys
- Managed Agent adds private BTW follow-ups and manual or optional automatic session recap, with WebShell panels using persisted results; automatic recap is off by default. ([#16758](https://github.com/QwenLM/qwen-code/pull/16758)) by @doudouOUC
- Goal verifier verdicts now show the Last check reason in the session output language while decision values remain accept or reject. ([#15806](https://github.com/QwenLM/qwen-code/pull/15806)) by @4ekuct25
- Mods can now use the AssistantMessage render site and ui.render hook to rewrite displayed model reply text in the Ink terminal without changing stored or copied text. ([#16794](https://github.com/QwenLM/qwen-code/pull/16794)) by @qqqys
- Self-hosted autofix runs now have a 240-minute agent budget, reducing premature timeouts for long autofix rounds. ([#16777](https://github.com/QwenLM/qwen-code/pull/16777)) by @wenshao
- feat(web-shell): configure the Email channel from the channel manager ([#16746](https://github.com/QwenLM/qwen-code/pull/16746)) by @wenshao
- feat(cli): run OpenTUI's tool batches on the shared agent loop ([#16789](https://github.com/QwenLM/qwen-code/pull/16789)) by @qqqys
- feat(mods): keep each plugin's values between sessions with $.store ([#16791](https://github.com/QwenLM/qwen-code/pull/16791)) by @qqqys
- Web shell managed sessions can reuse host shell chrome with showManagedSessionHeader and alignManagedChatWithHost, reducing duplicate headers and hints. ([#16324](https://github.com/QwenLM/qwen-code/pull/16324)) by @yiliang114
- Managed Agent channel delivery ledger now records each delivery segment separately, preserving segment receipts for multi-segment deliveries. ([#16797](https://github.com/QwenLM/qwen-code/pull/16797)) by @wenshao
- Adds requireBoundWatch to the GitHub channel so review or verify bindings receive PR events only while an active /autofix-pr or /verify-pr watch is held. ([#16772](https://github.com/QwenLM/qwen-code/pull/16772)) by @wenshao
- Adds WeChat as a configurable Web Shell channel with in-browser QR login, scan progress, identity display, logout, and expired-code refresh. ([#16736](https://github.com/QwenLM/qwen-code/pull/16736)) by @wenshao
- Adds QQ channel configuration and an optional QR-login management flow that lets the Web Shell bind accounts by scanning a QR code. ([#16724](https://github.com/QwenLM/qwen-code/pull/16724)) by @wenshao
- Adds a segments array to the public channel delivery resource while keeping existing singular segment fields compatible. ([#16807](https://github.com/QwenLM/qwen-code/pull/16807)) by @wenshao
- Shows turns, output speed, total tokens, and cache hit rate under the Web Shell composer, with hover details and Token Usage panel access. ([#16815](https://github.com/QwenLM/qwen-code/pull/16815)) by @qqqys

#### Bug Fixes

- Fixes the CI lint freshness check to compare the full prettier ignore set at the base tip so verdicts are not narrowed incorrectly. ([#16729](https://github.com/QwenLM/qwen-code/pull/16729)) by @wenshao
- Lets an Agent Host safely retry a lost enrollment or Replace command so it finishes with the existing Host instead of failing or creating a duplicate. ([#16722](https://github.com/QwenLM/qwen-code/pull/16722)) by @wenshao
- Rejects malformed authorExclude values on inbound task records before they reach comment delivery, preventing crashes and invalid delivery behavior. ([#16740](https://github.com/QwenLM/qwen-code/pull/16740)) by @wenshao
- Makes CI lint narrowing log a warning when a truncated tree prevents narrowing and handles slash-bearing base refs correctly. ([#16747](https://github.com/QwenLM/qwen-code/pull/16747)) by @wenshao
- Stops fork PR CI failures by keeping Ctrl+C out of the focused shell, giving the Managed Agent test fork 40% of machine memory, and stabilizing lease renewal checks. ([#16150](https://github.com/QwenLM/qwen-code/pull/16150)) by @TianYuan1024
- Fixes shell command parsing so the self-kill guard and file-permission checks correctly handle ANSI-C escapes and -c option terminators. ([#16540](https://github.com/QwenLM/qwen-code/pull/16540)) by @yiliang114
- Prevents autofix stale-base updates from restarting automated PR reviews that timed out, avoiding repeated review and base-update cycles. ([#16749](https://github.com/QwenLM/qwen-code/pull/16749)) by @wenshao
- Falls back to the Data table view when a chart renderer fails but inline data is readable, instead of showing the chart as unavailable. ([#16021](https://github.com/QwenLM/qwen-code/pull/16021)) by @zhangxy-zju
- Document export renderer size budgets are raised to the merged bundle size, fixing npm run build failures caused by the post-merge Web Shell increase. ([#16774](https://github.com/QwenLM/qwen-code/pull/16774)) by @yiliang114
- Idle-only slash commands such as /branch, /cd, /fork, /recap, and /advisor now run when dispatched from an idle Ink TUI session instead of being blocked by app-wide state. ([#16731](https://github.com/QwenLM/qwen-code/pull/16731)) by @qqqys
- The Web Shell slash menu now gives command and Skill names priority, truncating descriptions first while full details remain on hover. ([#16790](https://github.com/QwenLM/qwen-code/pull/16790)) by @callmeYe
- Background and workflow approval requests now trigger a terminal bell or desktop notification when unfocused, honoring general.terminalBell and general.notificationMode. ([#16800](https://github.com/QwenLM/qwen-code/pull/16800)) by @qqqys
- The CLI now opens the composer silently when a saved subscription model is unavailable and defers the error to send, showing the gateway response. ([#16798](https://github.com/QwenLM/qwen-code/pull/16798)) by @liuxuely0626
- fix(core): write auto session titles in the conversation's language ([#16806](https://github.com/QwenLM/qwen-code/pull/16806)) by @qqqys
- fix(cli): show a foreground agent's pending approval in the live panel ([#16809](https://github.com/QwenLM/qwen-code/pull/16809)) by @qqqys
- fix(cli): only enable sandbox debugging for explicit DEBUG values ([#16805](https://github.com/QwenLM/qwen-code/pull/16805)) by @yiliang114
- Pull requests created with gh pr create are now bound using the directory where the command runs, improving worktree binding accuracy. ([#16725](https://github.com/QwenLM/qwen-code/pull/16725)) by @wenshao
- HTTP Managed Session writer reacquisition now waits for in-flight seals and avoids acquiring a lease while a seal may still settle. ([#16726](https://github.com/QwenLM/qwen-code/pull/16726)) by @wenshao
- Prevents stale sessions from being reported active when their PID is recycled by validating a process-start token on Linux. ([#16128](https://github.com/QwenLM/qwen-code/pull/16128)) by @yiliang114
- Allows channel config fields to declare an inclusive lower bound so zero values are accepted correctly in validation and range messages. ([#16783](https://github.com/QwenLM/qwen-code/pull/16783)) by @wenshao

#### Performance

- perf(memory): drop the bundled auto-memory reference and keep the resident policy ([#16739](https://github.com/QwenLM/qwen-code/pull/16739)) by @qqqys
- GitHub channel's PR state watch and notifications list now use conditional requests and cache unchanged responses to avoid spending quota on unchanged data. ([#16741](https://github.com/QwenLM/qwen-code/pull/16741)) by @wenshao
- Improves managed-agent performance by reducing CSI proof copying, optimizing CSI lookup, and using capped startup polling backoff. ([#16828](https://github.com/QwenLM/qwen-code/pull/16828)) by @doudouOUC
- Improves managed-agent responsiveness by removing redundant read-path queries without changing behavior. ([#16827](https://github.com/QwenLM/qwen-code/pull/16827)) by @doudouOUC

#### Documentation

- docs: clarify tool bridge requirements when migrating from tools.core ([#16750](https://github.com/QwenLM/qwen-code/pull/16750)) by @521Peter
- Adds bilingual design proposals for bringing /loop to Managed Sessions, covering schedules and wakeups without changing production behavior. ([#16792](https://github.com/QwenLM/qwen-code/pull/16792)) by @wenshao
- docs(managed-agent): Managed scheduling designs — loop review fixes and external schedulers ([#16796](https://github.com/QwenLM/qwen-code/pull/16796)) by @wenshao
- Corrects design documentation to state wakeDormant false may delay delivery until the next refresh tick rather than stranding pending transitions. ([#16834](https://github.com/QwenLM/qwen-code/pull/16834)) by @wenshao

#### Internal Changes

- Renames Managed Agent JDBC persistence implementations to distinguish them from repository interfaces and simplify imports. ([#16759](https://github.com/QwenLM/qwen-code/pull/16759)) by @doudouOUC
- Shares Hosted Harness capability tokens across connectors so feature checks remain consistent without changing connector behavior. ([#16763](https://github.com/QwenLM/qwen-code/pull/16763)) by @doudouOUC
- Reduces all sharded CI lanes to two shards and raises the smoke job cap to 75 minutes while preserving run headroom. ([#16764](https://github.com/QwenLM/qwen-code/pull/16764)) by @wenshao
- Excludes background activation renewal from a Managed Session log test to prevent unrelated log writes from affecting its byte-offset check. ([#16756](https://github.com/QwenLM/qwen-code/pull/16756)) by @wenshao
- Managed Runtime worker HTTP routes now derive from a single route plan, improving consistency between route gating and mounting. ([#16788](https://github.com/QwenLM/qwen-code/pull/16788)) by @doudouOUC
- Removes unused managed-agent-server constructors and helpers without changing runtime behavior. ([#16822](https://github.com/QwenLM/qwen-code/pull/16822)) by @doudouOUC
- Refactors session restore into a shared core so in-process callers can restore workspace sessions without HTTP. ([#16810](https://github.com/QwenLM/qwen-code/pull/16810)) by @wenshao

### New Contributors

- @521Peter made their first contribution in [#16750](https://github.com/QwenLM/qwen-code/pull/16750)

**Full Changelog**: https://github.com/QwenLM/qwen-code/compare/v0.27.1...v0.27.2

## [0.27.1](https://github.com/QwenLM/qwen-code/releases/tag/v0.27.1) - 2026-11-09

### Highlights

_See the complete change list below._

### Breaking Changes

No known breaking changes.

### Complete Change List

#### Features

- feat(core): name the active shell in the startup context ([#16491](https://github.com/QwenLM/qwen-code/pull/16491)) by @2SinceJuly
- feat(qqbot): add opt-in forwardBotMessages for bot-authored messages ([#15904](https://github.com/QwenLM/qwen-code/pull/15904)) by @Eric-GoodBoy-Tech
- feat(agents): make default background execution configurable ([#15178](https://github.com/QwenLM/qwen-code/pull/15178)) by @ZedingZhang
- feat(cli): enable LSP through a user-scoped setting and env pair ([#14613](https://github.com/QwenLM/qwen-code/pull/14613)) by @BigDaddy1337
- feat(channels): give bound sessions role guidance without operator templates ([#16576](https://github.com/QwenLM/qwen-code/pull/16576)) by @wenshao
- feat(ci): switch review runner day pool to a numeric count over hz runners ([#16544](https://github.com/QwenLM/qwen-code/pull/16544)) by @yiliang114
- feat(ci): support HTTP proxy in ephemeral runner containers ([#16592](https://github.com/QwenLM/qwen-code/pull/16592)) by @yiliang114
- feat(serve): add the daemon PR watch store foundation ([#16590](https://github.com/QwenLM/qwen-code/pull/16590)) by @wenshao
- feat(acp-bridge): expose replay projection watermark ([#16538](https://github.com/QwenLM/qwen-code/pull/16538)) by @chiga0
- feat(web-shell): expose Channel delivery targets in Scheduled Tasks ([#16524](https://github.com/QwenLM/qwen-code/pull/16524)) by @jkxiao
- feat(web-shell): add workspace collapse controls and drag sorting ([#16197](https://github.com/QwenLM/qwen-code/pull/16197)) by @ytahdn
- feat(web-shell): label rendered artifact cards Preview and strengthen the details UI-language prompt ([#16587](https://github.com/QwenLM/qwen-code/pull/16587)) by @wenshao
- feat(daemon): expose last user prompt time and session sorting ([#14654](https://github.com/QwenLM/qwen-code/pull/14654)) by @samuelhsin
- feat(serve): observe bound PRs and detect state transitions behind an off switch ([#16611](https://github.com/QwenLM/qwen-code/pull/16611)) by @wenshao
- feat(managed-agent): add Session resource and agent-trace diagnostics ([#16640](https://github.com/QwenLM/qwen-code/pull/16640)) by @doudouOUC
- feat(ci): give the autofix address agent failed-check evidence ([#16659](https://github.com/QwenLM/qwen-code/pull/16659)) by @wenshao
- feat(serve): drain bound-PR watch pending transitions behind an off switch ([#16656](https://github.com/QwenLM/qwen-code/pull/16656)) by @wenshao
- feat(managed-agent): persist Session model statistics and request context ([#16641](https://github.com/QwenLM/qwen-code/pull/16641)) by @doudouOUC
- feat(managed-agent): add archive and MCP self-service installation ([#16500](https://github.com/QwenLM/qwen-code/pull/16500)) by @doudouOUC
- feat(channels): protect the GitHub mention lane from watch budget spend ([#16701](https://github.com/QwenLM/qwen-code/pull/16701)) by @wenshao
- feat(managed-agent): persist Session execution diagnostics ([#16642](https://github.com/QwenLM/qwen-code/pull/16642)) by @doudouOUC
- feat(channels): deliver bound-PR comments to every session that did not post them ([#16602](https://github.com/QwenLM/qwen-code/pull/16602)) by @wenshao
- feat(web-shell): show scheduled task workspace when the picker is hidden ([#16630](https://github.com/QwenLM/qwen-code/pull/16630)) by @jkxiao
- feat(mods): run the prompts a Mod submits in the OpenTUI terminal ([#16426](https://github.com/QwenLM/qwen-code/pull/16426)) by @qqqys
- feat(web-shell): add sidebar multi-select with bulk pin and archive ([#16702](https://github.com/QwenLM/qwen-code/pull/16702)) by @deggs7
- feat(managed-agent): add opt-in personal memory backed by Mem0 ([#16488](https://github.com/QwenLM/qwen-code/pull/16488)) by @doudouOUC

#### Bug Fixes

- fix(core): share one gh runner and name an unusable view directory ([#16545](https://github.com/QwenLM/qwen-code/pull/16545)) by @wenshao
- fix(telemetry): report OpenAI cache_write_tokens as cache creation ([#16454](https://github.com/QwenLM/qwen-code/pull/16454)) by @2SinceJuly
- fix(ci): route external PR CI directly to disposable runners ([#16551](https://github.com/QwenLM/qwen-code/pull/16551)) by @yiliang114
- fix(channels): skip memory extraction and follow-up suggestions on channel turns ([#16565](https://github.com/QwenLM/qwen-code/pull/16565)) by @wenshao
- fix(ci): report timed-out main CI runs instead of letting cancelled hide them ([#16280](https://github.com/QwenLM/qwen-code/pull/16280)) by @yiliang114
- fix(web-shell): refresh standalone sessions after allocation ([#15311](https://github.com/QwenLM/qwen-code/pull/15311)) by @ZedingZhang
- fix(batch): report provider-specific output budgets in readiness checks ([#15181](https://github.com/QwenLM/qwen-code/pull/15181)) by @Jun516
- fix(core): share compression cache for equivalent model selectors ([#15318](https://github.com/QwenLM/qwen-code/pull/15318)) by @xxwtiancai
- fix(desktop): restore saved web previews ([#14597](https://github.com/QwenLM/qwen-code/pull/14597)) by @zonemeen
- fix(managed-agent): create a never-attached Session for its first automation verb (#14548) ([#14561](https://github.com/QwenLM/qwen-code/pull/14561)) by @xxwtiancai
- fix(memory): report why a background memory agent stopped ([#13466](https://github.com/QwenLM/qwen-code/pull/13466)) by @everyoneexe
- fix(web-shell): do not persist rejected daemon URL credentials ([#12285](https://github.com/QwenLM/qwen-code/pull/12285)) by @lorenzozanee
- fix(core): base web terminal backpressure on pending input ([#14313](https://github.com/QwenLM/qwen-code/pull/14313)) by @dakjdakd
- fix(cli): emit headless results before draining memory ([#13885](https://github.com/QwenLM/qwen-code/pull/13885)) by @xxwtiancai
- fix(lsp): Attribute diagnostics to explicit extension owners ([#14117](https://github.com/QwenLM/qwen-code/pull/14117)) by @loglapa
- fix(cli): settle Live call stops after failure ([#13835](https://github.com/QwenLM/qwen-code/pull/13835)) by @GoldArowana
- fix(cli): remove dead REPLACE mergeStrategy declarations for modelProviders and providerProtocol ([#12613](https://github.com/QwenLM/qwen-code/pull/12613)) by @liwenjie200543
- fix(ci): run the failure patrol on ECS and time its sandbox image pull separately ([#16462](https://github.com/QwenLM/qwen-code/pull/16462)) by @wenshao
- fix(managed-agent): let --check read the configuration the server reads ([#16364](https://github.com/QwenLM/qwen-code/pull/16364)) by @wenshao
- fix(ci): keep sdk-java resolver bookkeeping and in-house jars out of the host cache (#15281) ([#15286](https://github.com/QwenLM/qwen-code/pull/15286)) by @qwen-code-dev-bot
- fix(web-shell): narrow sidebarless live-state polling to displayed workspaces ([#16550](https://github.com/QwenLM/qwen-code/pull/16550)) by @yiliang114
- fix(cli): warn about Node 24/25 Wasm memory spikes without disabling AST checks ([#15321](https://github.com/QwenLM/qwen-code/pull/15321)) by @Willam2004
- fix(extension): persist CDP reconnect backoff across service worker restarts ([#14022](https://github.com/QwenLM/qwen-code/pull/14022)) by @he-yufeng
- fix(web-shell): isolate mixed-direction Markdown text ([#14035](https://github.com/QwenLM/qwen-code/pull/14035)) by @hahahahahayesyeseys
- fix(review): refuse the findings artifact by name and print the expected schema ([#14824](https://github.com/QwenLM/qwen-code/pull/14824)) by @ZedingZhang
- fix(sdk-typescript): clamp an overflowing session-spawn deadline to the timer ceiling ([#14676](https://github.com/QwenLM/qwen-code/pull/14676)) by @Bug-killer-prog
- fix(web-shell): route standalone reloads by session source type ([#12384](https://github.com/QwenLM/qwen-code/pull/12384)) by @cactuser-Lu
- fix(ci): harden the already-published desktop probe ([#12184](https://github.com/QwenLM/qwen-code/pull/12184)) by @lorenzozanee
- fix(web-shell): remove productScope gating on managed provider capabilities ([#16554](https://github.com/QwenLM/qwen-code/pull/16554)) by @yiliang114
- fix(managed-agent): prove A3 rewritten command recovery without Hook rerun ([#16116](https://github.com/QwenLM/qwen-code/pull/16116)) by @wenshao
- fix(channels): journal GitHub mentions added by editing an older comment ([#16588](https://github.com/QwenLM/qwen-code/pull/16588)) by @wenshao
- fix(serve): refuse to validate a restored worktree whose lock is not held ([#16593](https://github.com/QwenLM/qwen-code/pull/16593)) by @wenshao
- fix(ci): check out all of .github for owner assignment ([#16599](https://github.com/QwenLM/qwen-code/pull/16599)) by @yiliang114
- fix(ci): stop ephemeral runner slots from wedging and alert on stalls ([#16597](https://github.com/QwenLM/qwen-code/pull/16597)) by @yiliang114
- fix(cli): accept explicitly named Local Control addresses outside RFC 1918/3927 ([#14140](https://github.com/QwenLM/qwen-code/pull/14140)) by @pomelo-nwu
- fix(web-shell): keep footer actions stable during inline rename ([#15182](https://github.com/QwenLM/qwen-code/pull/15182)) by @Jun516
- fix(web-shell): show file changes in standalone sessions ([#15070](https://github.com/QwenLM/qwen-code/pull/15070)) by @zonemeen
- fix(web-shell): keep the first prompt running when switching sessions during creation ([#16582](https://github.com/QwenLM/qwen-code/pull/16582)) by @wenshao
- fix(mcp): name the capped server timeout in App read timeout warnings ([#13312](https://github.com/QwenLM/qwen-code/pull/13312)) by @tonydzi
- fix(channels): read GitHub comments of the cursor's own second once ([#16606](https://github.com/QwenLM/qwen-code/pull/16606)) by @wenshao
- fix(web-shell): scope file changes to the session workspace ([#16102](https://github.com/QwenLM/qwen-code/pull/16102)) by @ytahdn
- fix(managed-agent): clear the SpotBugs null dereference in preflight ([#16600](https://github.com/QwenLM/qwen-code/pull/16600)) by @wenshao
- fix(ci): stop cross-job qwen-home pollution from killing PR review ([#16618](https://github.com/QwenLM/qwen-code/pull/16618)) by @yiliang114
- fix(web-shell): reload an e2e boot aborted by host network churn ([#16595](https://github.com/QwenLM/qwen-code/pull/16595)) by @wenshao
- fix(ci): exponential backoff on rate-limited runner registration ([#16608](https://github.com/QwenLM/qwen-code/pull/16608)) by @yiliang114
- fix(web-shell): label proxied daemon failures instead of an empty 500 ([#16610](https://github.com/QwenLM/qwen-code/pull/16610)) by @yiliang114
- fix(ci): cover hz hosts in the fleet qwen update and pin both prefixes ([#16619](https://github.com/QwenLM/qwen-code/pull/16619)) by @yiliang114
- fix(web-shell): close managed host integration gaps left by the host mount entry ([#16200](https://github.com/QwenLM/qwen-code/pull/16200)) by @yiliang114
- fix(managed-agent): fail preflight rows this process cannot verify ([#16639](https://github.com/QwenLM/qwen-code/pull/16639)) by @wenshao
- fix(channels): post the GitHub error comment only after the last attempt ([#16631](https://github.com/QwenLM/qwen-code/pull/16631)) by @wenshao
- fix(ci): quarantine a qwen-home neither rm nor sudo can reclaim ([#16627](https://github.com/QwenLM/qwen-code/pull/16627)) by @wenshao
- fix(channels): stop paying for a CI aggregate a failure already decided ([#16665](https://github.com/QwenLM/qwen-code/pull/16665)) by @wenshao
- fix(web-shell): keep Open for managed artifacts the default panel cannot preview ([#16645](https://github.com/QwenLM/qwen-code/pull/16645)) by @wenshao
- fix(serve): clean a worktree checkout after more than one reset ([#16643](https://github.com/QwenLM/qwen-code/pull/16643)) by @wenshao
- fix(web-shell): harden the dev daemon probe and proxy error attribution ([#16663](https://github.com/QwenLM/qwen-code/pull/16663)) by @yiliang114
- fix(web-shell): keep transcript visible during session resync ([#16688](https://github.com/QwenLM/qwen-code/pull/16688)) by @chiga0
- fix(ci): self-heal ephemeral runner slots wedged by orphaned resource piles ([#16628](https://github.com/QwenLM/qwen-code/pull/16628)) by @yiliang114
- fix(ci): add bounded, idempotent retry to the SDK release branch push ([#16705](https://github.com/QwenLM/qwen-code/pull/16705)) by @yiliang114
- fix(web-shell): let hosts own the composer add menu ([#16715](https://github.com/QwenLM/qwen-code/pull/16715)) by @yiliang114
- fix(managed): Allow short browser tokens in Web gateway ([#16723](https://github.com/QwenLM/qwen-code/pull/16723)) by @doudouOUC
- fix(stats): include time to first token in output speed ([#16716](https://github.com/QwenLM/qwen-code/pull/16716)) by @qqqys
- fix(ci): only delete label-recovered registrations GitHub reports offline ([#16713](https://github.com/QwenLM/qwen-code/pull/16713)) by @yiliang114
- fix(ci): stop staling branches for eslint ignores they never excluded ([#16706](https://github.com/QwenLM/qwen-code/pull/16706)) by @wenshao
- fix(core): stop the renewal timer before reacquireWriter drops the grant ([#16720](https://github.com/QwenLM/qwen-code/pull/16720)) by @wenshao
- fix(subscription): restore model switching and align session recovery ([#16738](https://github.com/QwenLM/qwen-code/pull/16738)) by @liuxuely0626

#### Performance

- perf(managed-agent): read each restore resource once on a cold Workspace load ([#16625](https://github.com/QwenLM/qwen-code/pull/16625)) by @wenshao

#### Documentation

- docs(providers): document Wally under OpenAI-compatible providers ([#16529](https://github.com/QwenLM/qwen-code/pull/16529)) by @sanchitmonga22
- docs(daemon): document session-scoped permission vote for channel auto-approve ([#16541](https://github.com/QwenLM/qwen-code/pull/16541)) by @yiliang114
- docs(tools): add You.com free MCP to the web search MCP services ([#14000](https://github.com/QwenLM/qwen-code/pull/14000)) by @brainsparker
- docs(channels): document self-pushed head echoes and scope their suppression ([#16577](https://github.com/QwenLM/qwen-code/pull/16577)) by @wenshao
- docs(design): propose idle parking for resident Hosted Sessions ([#16564](https://github.com/QwenLM/qwen-code/pull/16564)) by @wenshao
- docs(memory): document external context_search MCP setup ([#16041](https://github.com/QwenLM/qwen-code/pull/16041)) by @vshulcz
- docs(serve): state the worktree lock key rule and the restore's lock-mismatch 500 ([#16601](https://github.com/QwenLM/qwen-code/pull/16601)) by @wenshao

#### Internal Changes

- test(cli): stop a flaky A2A approval poll from failing the whole shard ([#16555](https://github.com/QwenLM/qwen-code/pull/16555)) by @wenshao
- refactor(serve): share the prompt admission with in-process callers ([#16543](https://github.com/QwenLM/qwen-code/pull/16543)) by @wenshao
- ci: raise the ephemeral runner slot cap to 64 per host ([#16591](https://github.com/QwenLM/qwen-code/pull/16591)) by @yiliang114
- test(managed-agent): make the preflight tests pin what they claim ([#16589](https://github.com/QwenLM/qwen-code/pull/16589)) by @wenshao
- test(serve): drive the reconcile probe through the Broker's real rejection path ([#16568](https://github.com/QwenLM/qwen-code/pull/16568)) by @2SinceJuly
- refactor(serve): move the restore's worktree reconciliation into a helper ([#16583](https://github.com/QwenLM/qwen-code/pull/16583)) by @wenshao
- test(acp-bridge): pin background activity and scope spy cleanup ([#12243](https://github.com/QwenLM/qwen-code/pull/12243)) by @Oscar-Williams
- test(cli): pin that the trust store is forwarded, not mounted ([#16401](https://github.com/QwenLM/qwen-code/pull/16401)) by @qwen-code-dev-bot
- test(ci): pin the stall alert to one per stall episode ([#16650](https://github.com/QwenLM/qwen-code/pull/16650)) by @yiliang114
- refactor(web-shell): share session view reset state ([#15060](https://github.com/QwenLM/qwen-code/pull/15060)) by @qwen-code-dev-bot
- test(ci): keep the visuals publisher and the failure reporter off the pool ([#16561](https://github.com/QwenLM/qwen-code/pull/16561)) by @wenshao
- ci: route the web-shell visuals capture for fork PRs to the disposable pool ([#16617](https://github.com/QwenLM/qwen-code/pull/16617)) by @yiliang114
- test(ci): pin the stall alert re-arm after a recovery ([#16660](https://github.com/QwenLM/qwen-code/pull/16660)) by @yiliang114
- test(managed-agent): give the diagnostics surface probes a session body ([#16694](https://github.com/QwenLM/qwen-code/pull/16694)) by @wenshao
- test(cli): give two serve-side CI waits real poll budgets ([#16699](https://github.com/QwenLM/qwen-code/pull/16699)) by @wenshao
- test(serve): pin the worktree ownership lock key derivations together ([#16646](https://github.com/QwenLM/qwen-code/pull/16646)) by @wenshao
- test(ci): isolate the checkout hook fixture from the release runner git config ([#16684](https://github.com/QwenLM/qwen-code/pull/16684)) by @qwen-code-dev-bot
- test(web-shell): let a boot retry outlast a network-change abort storm ([#16717](https://github.com/QwenLM/qwen-code/pull/16717)) by @wenshao
- test(channels): pin the watch budget recovery edge against repeat rows ([#16721](https://github.com/QwenLM/qwen-code/pull/16721)) by @wenshao
- test(cli): cover the Ink TUI's Goal, notification, cron and teammate turns ([#16704](https://github.com/QwenLM/qwen-code/pull/16704)) by @qqqys
- test(cli): derive the upload cleanup budget from the lane test timeout ([#16711](https://github.com/QwenLM/qwen-code/pull/16711)) by @wenshao
- test: deflake the temp-name watcher and auto-open disarm suites ([#16697](https://github.com/QwenLM/qwen-code/pull/16697)) by @wenshao
- test(core): let the heavy title log test outlast a contended host ([#16730](https://github.com/QwenLM/qwen-code/pull/16730)) by @wenshao

### New Contributors

- @sanchitmonga22 made their first contribution in [#16529](https://github.com/QwenLM/qwen-code/pull/16529)
- @everyoneexe made their first contribution in [#13466](https://github.com/QwenLM/qwen-code/pull/13466)
- @brainsparker made their first contribution in [#14000](https://github.com/QwenLM/qwen-code/pull/14000)
- @vshulcz made their first contribution in [#16041](https://github.com/QwenLM/qwen-code/pull/16041)

**Full Changelog**: https://github.com/QwenLM/qwen-code/compare/v0.27.0...v0.27.1

## [0.27.0](https://github.com/QwenLM/qwen-code/releases/tag/v0.27.0) - 2026-11-07

### Highlights

- Managed-agent sessions can hold multiple child questions at once, answer them in any order, and keep drafts and errors separated per child. ([#16484](https://github.com/QwenLM/qwen-code/pull/16484))
- Web Shell adds a task Q&A heatmap and an Ask for details side task that explains pending Ask User Question options without answering. ([#16037](https://github.com/QwenLM/qwen-code/pull/16037), [#16458](https://github.com/QwenLM/qwen-code/pull/16458))
- GitHub channel editor adds Repository Filter allowlists and blocklists, while bound PR delivery and plain comment delivery become more reliable. ([#16493](https://github.com/QwenLM/qwen-code/pull/16493), [#16502](https://github.com/QwenLM/qwen-code/pull/16502), [#16416](https://github.com/QwenLM/qwen-code/pull/16416))
- Shell tool edits now handle CRLF and Unicode safely in sed substitutions, and cancelled commands report as interrupted while keeping partial output. ([#15701](https://github.com/QwenLM/qwen-code/pull/15701), [#15836](https://github.com/QwenLM/qwen-code/pull/15836))
- Managed-agent runtime is faster and less prone to deadlocks, with safer session rename, snapshot publication, storage admission, and lock handling. ([#16480](https://github.com/QwenLM/qwen-code/pull/16480), [#16478](https://github.com/QwenLM/qwen-code/pull/16478), [#16376](https://github.com/QwenLM/qwen-code/pull/16376), [#16489](https://github.com/QwenLM/qwen-code/pull/16489), [#16447](https://github.com/QwenLM/qwen-code/pull/16447))
- Upgrade refusals and Advisor startup errors no longer expose embedded credentials, and empty Harness user info is rejected during start and verify. ([#16352](https://github.com/QwenLM/qwen-code/pull/16352), [#16083](https://github.com/QwenLM/qwen-code/pull/16083))

### Breaking Changes

No known breaking changes.

### Complete Change List

#### Features

- Added FileChanged hooks for local non-managed sessions, reporting add, change, and unlink events for watched files and directories. ([#13969](https://github.com/QwenLM/qwen-code/pull/13969)) by @samuelhsin
- CI Failure Patrol now posts visible bilingual notices when it reruns flaky failures or cannot classify them, improving PR feedback. ([#16459](https://github.com/QwenLM/qwen-code/pull/16459)) by @wenshao
- feat(cli): align managed agent basic tools with daemon ([#16445](https://github.com/QwenLM/qwen-code/pull/16445)) by @doudouOUC
- Moves Web Shell session search into the sidebar top row beside View activity and improves narrow-layout behavior. ([#16467](https://github.com/QwenLM/qwen-code/pull/16467)) by @wenshao
- Improves CI triage security by isolating triage agent credentials and routing all triage runs to ECS. ([#16468](https://github.com/QwenLM/qwen-code/pull/16468)) by @wenshao
- Managed-agent sessions can now keep multiple child questions pending, answer child questions in any order, and keep drafts and errors separated per child. ([#16484](https://github.com/QwenLM/qwen-code/pull/16484)) by @doudouOUC
- With experimental.unifiedAgentLoop enabled, Ink TUI turns send the continuation round after tool batches and handle queued input and retries. ([#16428](https://github.com/QwenLM/qwen-code/pull/16428)) by @qqqys
- Web Shell composer now offers a task Q&A activity heatmap; clicking a day scrolls the transcript to that day's first Q&A and highlights it. ([#16037](https://github.com/QwenLM/qwen-code/pull/16037)) by @samuelhsin
- Adds a Repository Filter to the GitHub channel editor with allowlist and blocklist modes, URL-friendly entries, and skipped-notification timeline rows. ([#16493](https://github.com/QwenLM/qwen-code/pull/16493)) by @wenshao
- Adds an Ask for details action to pending Ask User Question panels in Web Shell, opening a side task that explains options without answering. ([#16458](https://github.com/QwenLM/qwen-code/pull/16458)) by @wenshao
- Reclaims idle channel sessions in serve so cached channel routes no longer exhaust the maxSessions budget. ([#16532](https://github.com/QwenLM/qwen-code/pull/16532)) by @wenshao
- Adds a single-pull-request view by URL for daemon PR-state watch, returning state, mergeability, and head SHA. ([#16530](https://github.com/QwenLM/qwen-code/pull/16530)) by @wenshao
- feat(ci): add disposable external PR runners ([#16513](https://github.com/QwenLM/qwen-code/pull/16513)) by @yiliang114
- feat(web-shell): show tool arguments and result in expanded cards ([#15435](https://github.com/QwenLM/qwen-code/pull/15435)) by @BigDaddy1337

#### Bug Fixes

- Fixed Managed Agent session rename failures by waiting for an in-flight title delivery to settle instead of returning a 503 error. ([#16447](https://github.com/QwenLM/qwen-code/pull/16447)) by @yiliang114
- Fixed release blocking by moving audio capture prebuilds to macOS 15 while still producing Apple Silicon and Intel Mac artifacts. ([#16464](https://github.com/QwenLM/qwen-code/pull/16464)) by @liuxuely0626
- Improved Web Shell Skill suggestions by showing the Skill name as the title and the owning Extension on a separate line. ([#16451](https://github.com/QwenLM/qwen-code/pull/16451)) by @callmeYe
- Fixes CI failures on older PR checkouts by refreshing OpenTUI host assets after unpacking shared builds. ([#16476](https://github.com/QwenLM/qwen-code/pull/16476)) by @yiliang114
- Fixes Web Shell sidebar layout so session search appears to the right of View activity. ([#16481](https://github.com/QwenLM/qwen-code/pull/16481)) by @wenshao
- fix(channels): deliver plain conversation comments to PR-bound sessions ([#16416](https://github.com/QwenLM/qwen-code/pull/16416)) by @wenshao
- Managed agent storage admission now locks rows through alias keys so concurrent storage requests queue instead of deadlocking. ([#16376](https://github.com/QwenLM/qwen-code/pull/16376)) by @wenshao
- Local Managed journal reads now accept a grown journal prefix even when file timestamps do not change, preventing unnecessary read failures. ([#16483](https://github.com/QwenLM/qwen-code/pull/16483)) by @wenshao
- The shell tool's sed simulation now handles CRLF files and Unicode characters correctly in substitution patterns, preventing failed edits and corruption. ([#15701](https://github.com/QwenLM/qwen-code/pull/15701)) by @2SinceJuly
- CI Maven cache handling now preserves suite results and reports failures clearly when cache setup or write-back fails. ([#15274](https://github.com/QwenLM/qwen-code/pull/15274)) by @qwen-code-dev-bot
- After Esc or Ctrl+C, cancelled shell commands are reported as interrupted instead of completed, preserving partial output. ([#15836](https://github.com/QwenLM/qwen-code/pull/15836)) by @2SinceJuly
- Managed agent snapshot publication now waits for an in-progress claim, reducing failed publications caused by deadlocks. ([#16489](https://github.com/QwenLM/qwen-code/pull/16489)) by @wenshao
- VS Code companion now writes only the selected model name and baseUrl, preserving other settings.model values when configuring providers. ([#15829](https://github.com/QwenLM/qwen-code/pull/15829)) by @2SinceJuly
- Web Shell session view now names tool blocks using lifecycle toolName when no other tool name is present, preventing unknown Tool labels. ([#16306](https://github.com/QwenLM/qwen-code/pull/16306)) by @yiliang114
- Interactive TUI now prompts for background workflow agent tool approvals by opening background-task details, preventing stalled runs. ([#16432](https://github.com/QwenLM/qwen-code/pull/16432)) by @yiliang114
- Non-interactive, ACP, and channel runs now warn when a prompt stacks more than five skills, delivering the notice without disrupting model replies. ([#16404](https://github.com/QwenLM/qwen-code/pull/16404)) by @yiliang114
- fix(serve): treat a payload-invalid start reply as a definite refusal ([#16460](https://github.com/QwenLM/qwen-code/pull/16460)) by @yiliang114
- Startup errors for unavailable Advisor models now sanitize aux-model selectors, hiding embedded credentials and NUL bytes while keeping routing unchanged. ([#16083](https://github.com/QwenLM/qwen-code/pull/16083)) by @yiliang114
- Ctrl+B promoted commands that create the first commit in an unborn repository now register it for Auto-mode amend exemption. ([#16081](https://github.com/QwenLM/qwen-code/pull/16081)) by @yiliang114
- The publish-triage CI job now recreates Git metadata before checkout, preventing leftover workspace hooks or config from running in credential-bearing steps. ([#16494](https://github.com/QwenLM/qwen-code/pull/16494)) by @wenshao
- fix(core): keep follow-up suggestions in Thai, Lao, Khmer and Myanmar ([#16341](https://github.com/QwenLM/qwen-code/pull/16341)) by @spped2000
- Enables sandbox image builds on mainland release hosts by detecting the managed egress proxy and using it only when Docker Hub is reachable. ([#16281](https://github.com/QwenLM/qwen-code/pull/16281)) by @yiliang114
- Keeps the user's instruction as the last content in fresh-turn model requests by moving injected context ahead of it. ([#16274](https://github.com/QwenLM/qwen-code/pull/16274)) by @yiliang114
- Masks passwords in upgrade command refusal messages and rejects empty Harness user info during start and verify. ([#16352](https://github.com/QwenLM/qwen-code/pull/16352)) by @wenshao
- Fixes managed-host Web Shell issues so shell panes, host status updates, session measurement, and owner navigation behave reliably. ([#16203](https://github.com/QwenLM/qwen-code/pull/16203)) by @yiliang114
- Keeps channel turns completed when the answer was delivered but the follow-up notice fails, and fails turns only when nothing was delivered. ([#16512](https://github.com/QwenLM/qwen-code/pull/16512)) by @yiliang114
- Makes GitHub channel bound PR delivery reliable by watching all open bound PRs and continuing polling during public turns. ([#16502](https://github.com/QwenLM/qwen-code/pull/16502)) by @wenshao
- Web Shell now respects optional transport capabilities and keeps local prompt timing correct while waiting for an authoritative user echo. ([#16536](https://github.com/QwenLM/qwen-code/pull/16536)) by @chiga0
- Web Shell no longer crashes when a UI language lacks relay copy and now falls back to English text. ([#15474](https://github.com/QwenLM/qwen-code/pull/15474)) by @4ekuct25
- Cursor saves now succeed on filesystems that refuse temporary-file permission changes instead of failing before publishing. ([#16257](https://github.com/QwenLM/qwen-code/pull/16257)) by @wenshao
- fix(ci): route the review/resolve permission gate to the ECS pool ([#16482](https://github.com/QwenLM/qwen-code/pull/16482)) by @wenshao
- fix(cli): restore OpenTUI dialog editing controls ([#15908](https://github.com/QwenLM/qwen-code/pull/15908)) by @chiga0
- fix(managed-agent): restore two runtime-broker classes to their size ratchet ([#16542](https://github.com/QwenLM/qwen-code/pull/16542)) by @wenshao
- fix(serve): serialize overlapping cleanup retries ([#15482](https://github.com/QwenLM/qwen-code/pull/15482)) by @jabrailkhalil
- fix(memory): match reader advice to the binding index budget ([#15368](https://github.com/QwenLM/qwen-code/pull/15368)) by @jabrailkhalil
- fix(release): derive the next patch when the preview baseline lags latest ([#16470](https://github.com/QwenLM/qwen-code/pull/16470)) by @qwen-code-dev-bot
- fix(web-shell): include channel sessions in release dialog ([#16537](https://github.com/QwenLM/qwen-code/pull/16537)) by @wenshao
- Show Anthropic refusal details in finish messages instead of the generic SAFETY notice, while keeping refusal handling fatal. ([#16079](https://github.com/QwenLM/qwen-code/pull/16079)) by @yiliang114

#### Performance

- Improves managed-agent performance by reducing tenant guard locking for ordinary session runtime binding control. ([#16480](https://github.com/QwenLM/qwen-code/pull/16480)) by @doudouOUC
- Improves managed-agent tool execution performance by removing tenant placement locking from ordinary session admission. ([#16478](https://github.com/QwenLM/qwen-code/pull/16478)) by @doudouOUC
- MySQL pools now cache parsed statements by default with cachePrepStmts=true, prepStmtCacheSize=512, and prepStmtCacheSqlLimit=8192 unless already set. ([#16414](https://github.com/QwenLM/qwen-code/pull/16414)) by @wenshao
- Reduces memory use when reading large growing local journals by comparing grown prefixes in 64 KiB chunks. ([#16507](https://github.com/QwenLM/qwen-code/pull/16507)) by @wenshao

#### Documentation

- docs(design): correct the daemon PR state transitions design ([#16487](https://github.com/QwenLM/qwen-code/pull/16487)) by @wenshao

#### Internal Changes

- Improved interactive foreground-shell test reliability by waiting for composer draft and approval footer to appear before asserting. ([#16455](https://github.com/QwenLM/qwen-code/pull/16455)) by @yiliang114
- Updated managed-agent lifecycle tests and snapshot publication retries to reduce false failures from deadlocks and lane changes. ([#16446](https://github.com/QwenLM/qwen-code/pull/16446)) by @yiliang114
- test(serve): cover the workspace_runtime_stop boot-time conjunction ([#16469](https://github.com/QwenLM/qwen-code/pull/16469)) by @yiliang114
- Adds an internal unit test for Web Shell /settings development route rewriting. ([#16456](https://github.com/QwenLM/qwen-code/pull/16456)) by @yiliang114
- Managed-agent storage alias key generation and digest handling are now consolidated without changing user-visible behavior. ([#16485](https://github.com/QwenLM/qwen-code/pull/16485)) by @doudouOUC
- Consolidated managed-agent JDBC statement preparation and JSON mapper reuse without changing timeout behavior. ([#16486](https://github.com/QwenLM/qwen-code/pull/16486)) by @doudouOUC
- Internal refactor consolidates CSI statement timeout handling with no user-facing behavior change. ([#16503](https://github.com/QwenLM/qwen-code/pull/16503)) by @doudouOUC
- Internal runtime modules replace inline fully qualified type names with imports, improving readability without changing behavior. ([#16504](https://github.com/QwenLM/qwen-code/pull/16504)) by @doudouOUC
- Makes typecheck projects compile cleanly under the TypeScript 7 native compiler while keeping the existing tsc 5.8 build unchanged. ([#16463](https://github.com/QwenLM/qwen-code/pull/16463)) by @sorrycc
- Moves Runtime binding provisioning, recovery, cleanup, and attestation from RuntimeBrokerService into a dedicated internal collaborator. ([#16501](https://github.com/QwenLM/qwen-code/pull/16501)) by @doudouOUC
- Hardens TUI workspace reconciliation tests by pinning literal workspace exclusions, checking diagnostics, and extending glob spelling coverage. ([#16033](https://github.com/QwenLM/qwen-code/pull/16033)) by @jianyx1
- Internal Runtime Broker code cleanup that replaces fully qualified names with imports, with no user-facing behavior change. ([#16535](https://github.com/QwenLM/qwen-code/pull/16535)) by @doudouOUC
- Internal Adapters module cleanup that replaces fully qualified names with imports, with no user-facing behavior change. ([#16533](https://github.com/QwenLM/qwen-code/pull/16533)) by @doudouOUC
- Internal Contracts module cleanup that replaces fully qualified names with imports, with no user-facing behavior change. ([#16534](https://github.com/QwenLM/qwen-code/pull/16534)) by @doudouOUC
- Shares the bound-session prompt validation contract so daemon PR-state monitoring can reuse it. ([#16523](https://github.com/QwenLM/qwen-code/pull/16523)) by @wenshao
- Release notifiers now file issues only for real failures and close stale bot-authored issues after later successful releases. ([#15852](https://github.com/QwenLM/qwen-code/pull/15852)) by @2SinceJuly

**Full Changelog**: https://github.com/QwenLM/qwen-code/compare/v0.26.9...v0.27.0

## [0.26.9](https://github.com/QwenLM/qwen-code/releases/tag/v0.26.9) - 2026-11-06

### Highlights

_See the complete change list below._

### Breaking Changes

No known breaking changes.

### Skill installation and activation

Skill ZIP uploads, daemon APIs, TypeScript SDK support, bulk activation, and recovery protections make installing and managing Skills more reliable.

- Adds PUT /skills/activation and setUserSkillsActivation to enable or disable 1-100 user Skills in one request, with saved preferences and propagation status. ([#16186](https://github.com/QwenLM/qwen-code/pull/16186))
- Prepares Skill installation for larger archives by adding disk-based ZIP handling and recovery-backup protection to the installer. ([#16421](https://github.com/QwenLM/qwen-code/pull/16421))
- Adds daemon API routes for installing large Skill ZIPs by upload or host file path and querying installation receipts after failures. ([#16422](https://github.com/QwenLM/qwen-code/pull/16422))
- Adds TypeScript SDK support for installing Skill ZIPs from File, Blob, bytes, or host path, with attempt IDs and receipt lookup. ([#16423](https://github.com/QwenLM/qwen-code/pull/16423))
- WebShell can now upload Skill ZIP archives from the Skills page, show daemon limits, and check uncertain installation results. ([#16424](https://github.com/QwenLM/qwen-code/pull/16424))

### Web Shell sessions and composer

Web Shell session titles, Add menu polish, draft preservation, batch deletion, and listSessions pagination fixes improve everyday session management.

- Keeps Web Shell sidebar session titles visible when a transcript is rebuilt, preventing session names from disappearing. ([#16299](https://github.com/QwenLM/qwen-code/pull/16299))
- Polishes the Web Shell composer Add menu with consistent icons, labels, descriptions, spacing, and improved accessibility for actions and Plan state. ([#16181](https://github.com/QwenLM/qwen-code/pull/16181))
- WebShell now preserves unsent drafts when ArrowUp or ArrowDown moves through wrapped prompt lines before history navigation. ([#14909](https://github.com/QwenLM/qwen-code/pull/14909))
- web-shell: batch session deletions at the route limit ([#14637](https://github.com/QwenLM/qwen-code/pull/14637))
- listSessions pagination no longer skips sessions when multiple session files share the same modification time. ([#16024](https://github.com/QwenLM/qwen-code/pull/16024))

### Managed agents and sessions

Managed agent automation, durable questions, activation renewals, writer recovery, and history caching improve hosted session reliability and speed.

- managed-agent: support durable structured user questions ([#16433](https://github.com/QwenLM/qwen-code/pull/16433))
- managed-agent: enable automation by default ([#16448](https://github.com/QwenLM/qwen-code/pull/16448))
- Managed agent activation renewals now locate the activation lease more efficiently, reducing renewal lookup overhead. ([#16336](https://github.com/QwenLM/qwen-code/pull/16336))
- Improves managed-agent performance by removing tenant guard locks from native journal snapshot publication. ([#16410](https://github.com/QwenLM/qwen-code/pull/16410))
- Managed Session history rebuilds now cache message bodies per process, reducing repeated reads and improving performance for hosted turns. ([#16337](https://github.com/QwenLM/qwen-code/pull/16337))
- HTTP Managed Session writer recovery now keeps a live in-flight renewal grant instead of unnecessarily re-acquiring the writer. ([#16287](https://github.com/QwenLM/qwen-code/pull/16287))

### GitHub PR automation

Sandboxed /verify can read PR review threads, /autofix-pr refusals expose machine-readable codes, and GitHub inbound recovery retries failed reads.

- The sandboxed /verify round can now see PR review threads, including resolved and outdated threads, so reviewer findings are available during verification. ([#16300](https://github.com/QwenLM/qwen-code/pull/16300))
- /autofix-pr helper refusals now include a machine-readable refused code and next step on stderr, making failures easier to handle. ([#16238](https://github.com/QwenLM/qwen-code/pull/16238))
- GitHub inbound recovery now retries after a failed read instead of stopping, so recovered tasks run once the task store becomes readable. ([#16402](https://github.com/QwenLM/qwen-code/pull/16402))

### Model and provider support

Image input fixes for Llama, LLaVA, Pixtral, Mistral Small, and Qwen VL models plus OCI Generative AI documentation broaden provider coverage.

- Enables image input for Llama 3.2 Vision, Llama 4, LLaVA, Pixtral, and Mistral Small 3.1 and 3.2 models. ([#16311](https://github.com/QwenLM/qwen-code/pull/16311))
- core: accept images for Qwen VL models under their Ollama names ([#16309](https://github.com/QwenLM/qwen-code/pull/16309))
- providers: document OCI Generative AI under OpenAI-compatible providers ([#16345](https://github.com/QwenLM/qwen-code/pull/16345))

### Channels and messaging

QQ proactive delivery and richer Channel event timeline recording improve active group messaging, delivery tracking, and scan health visibility.

- Enables QQ proactive delivery so loop messages, webhook tasks, background responses, and daemon sends can be sent as active group messages. ([#15635](https://github.com/QwenLM/qwen-code/pull/15635))
- Channel event timeline now records private bound-session deliveries, undelivered events, and scan health outcomes. ([#16237](https://github.com/QwenLM/qwen-code/pull/16237))

### CLI and terminal status

Interactive CLI reports working, blocked, done, or error status via OSC 7501, while experimental.unifiedAgentLoop helps Ink TUI finish tool batches.

- The interactive CLI now reports working, blocked, done, or error status to terminals using OSC 7501 with app=qwen-code. ([#16407](https://github.com/QwenLM/qwen-code/pull/16407))
- With experimental.unifiedAgentLoop enabled, Ink TUI turns await their shared tool batch so tool continuations complete within the turn. ([#16385](https://github.com/QwenLM/qwen-code/pull/16385))

### Daemon, runtime, and account recovery

Faster SSH registration and MCP startup, reduced tool-execution locking, bounded daemon replay memory, and subscription recovery improve platform stability.

- SSH registration settlement and Session worktree preparation are less serialized, allowing more concurrent Runtime work and faster workspace preparation. ([#16386](https://github.com/QwenLM/qwen-code/pull/16386))
- Loads MCP client Google auth providers on demand to reduce startup load while keeping configured server behavior unchanged. ([#16242](https://github.com/QwenLM/qwen-code/pull/16242))
- Improves ordinary session tool execution performance by reducing unnecessary locking during admission and dispatch. ([#16415](https://github.com/QwenLM/qwen-code/pull/16415))
- Daemon command and skill replay now limits snapshot memory with an 8 MiB per-session ring, configurable via --event-ring-max-bytes. ([#16413](https://github.com/QwenLM/qwen-code/pull/16413))
- subscription: isolate activation and restore sign-in recovery ([#16453](https://github.com/QwenLM/qwen-code/pull/16453))

### Other Changes

- Internal test coverage for renewal recovery and writer seal handling was hardened without changing production behavior. ([#14482](https://github.com/QwenLM/qwen-code/pull/14482))
- Consolidates Web Shell sidebar test scaffolding onto a shared sidebarHarness without changing user-visible behavior. ([#16016](https://github.com/QwenLM/qwen-code/pull/16016))
- Adds a design proposal for moving PR state transition detection from GitHub channel polling to the daemon PR refresh timer. ([#16246](https://github.com/QwenLM/qwen-code/pull/16246))
- Shortens the stale PR policy to mark pull requests stale after 30 inactive days and close them after 14 more days, with a larger sweep budget. ([#16435](https://github.com/QwenLM/qwen-code/pull/16435))
- Fixes release Docker integration builds to use the same apt-mirror probe as E2E builds, improving mirror selection and cache reliability. ([#16278](https://github.com/QwenLM/qwen-code/pull/16278))
- The no-AK integration gate now runs on the self-hosted ECS pool for every pull request, including untrusted forks. ([#16132](https://github.com/QwenLM/qwen-code/pull/16132))
- test(managed-agent): cover pending sibling approval holds ([#15994](https://github.com/QwenLM/qwen-code/pull/15994))
- ci: build the PR tree once and shorten the required path ([#16450](https://github.com/QwenLM/qwen-code/pull/16450))

### 中文摘要

#### Skill 安装与激活

Skill ZIP 上传、daemon API、TypeScript SDK 支持、批量激活与恢复备份保护，让 Skill 安装和管理更可靠。

- 新增 PUT /skills/activation 与 setUserSkillsActivation，可一次启用或禁用 1-100 个用户 Skill，并返回保存与传播状态。 ([#16186](https://github.com/QwenLM/qwen-code/pull/16186))
- 为大型 Skill 压缩包安装做准备，在安装器中加入从磁盘读取 ZIP 的能力与恢复备份保护。 ([#16421](https://github.com/QwenLM/qwen-code/pull/16421))
- 新增守护进程 API，可通过上传或主机文件路径安装大型 Skill ZIP，并在失败后查询安装回执。 ([#16422](https://github.com/QwenLM/qwen-code/pull/16422))
- TypeScript SDK 支持通过 File、Blob、字节或主机路径安装 Skill ZIP，并提供尝试 ID 与回执查询。 ([#16423](https://github.com/QwenLM/qwen-code/pull/16423))
- WebShell 现在可从 Skills 页面上传 Skill ZIP，显示守护进程限制，并查询不确定的安装结果。 ([#16424](https://github.com/QwenLM/qwen-code/pull/16424))

#### Web Shell 会话与输入

Web Shell 会话标题、Add 菜单细节、草稿保留、批量删除与 listSessions 分页修复改进日常会话管理。

- 当 transcript 重建时保留 Web Shell 会话列表标题，避免会话名称丢失。 ([#16299](https://github.com/QwenLM/qwen-code/pull/16299))
- 优化 Web Shell 作曲器 Add 菜单的图标、标签、描述、间距，并改进无障碍展示与 Plan 状态指示。 ([#16181](https://github.com/QwenLM/qwen-code/pull/16181))
- WebShell 现在在 ArrowUp 或 ArrowDown 浏览换行提示行时保留未发送草稿。 ([#14909](https://github.com/QwenLM/qwen-code/pull/14909))
- web-shell: batch session deletions at the route limit ([#14637](https://github.com/QwenLM/qwen-code/pull/14637))
- listSessions 分页在多个会话文件修改时间相同时不再跳过会话。 ([#16024](https://github.com/QwenLM/qwen-code/pull/16024))

#### Managed agent 与会话

Managed agent 自动化、持久用户问题、activation 续期、writer 恢复与历史缓存提升托管会话的可靠性与性能。

- managed-agent: support durable structured user questions ([#16433](https://github.com/QwenLM/qwen-code/pull/16433))
- managed-agent: enable automation by default ([#16448](https://github.com/QwenLM/qwen-code/pull/16448))
- Managed agent 激活续期现在能更高效定位 activation lease，降低查询开销。 ([#16336](https://github.com/QwenLM/qwen-code/pull/16336))
- 通过移除 native journal 快照发布中的 tenant 守卫锁，提升 managed-agent 性能。 ([#16410](https://github.com/QwenLM/qwen-code/pull/16410))
- Managed Session 历史重建现在按进程缓存消息正文，减少重复读取并提升性能。 ([#16337](https://github.com/QwenLM/qwen-code/pull/16337))
- HTTP Managed Session 写入方恢复现在会保留有效的在途续期授权，避免不必要重新获取。 ([#16287](https://github.com/QwenLM/qwen-code/pull/16287))

#### GitHub PR 自动化

沙箱 /verify 可读取 PR review threads，/autofix-pr 拒绝输出机器可读代码，GitHub 入站恢复在读取失败后重试。

- 沙箱 /verify 轮次现在可读取 PR review threads，包括已解决和过期讨论，便于验证时参考评审意见。 ([#16300](https://github.com/QwenLM/qwen-code/pull/16300))
- /autofix-pr 助手拒绝时会在 stderr 输出 refused 代码和 next 步骤，便于自动处理。 ([#16238](https://github.com/QwenLM/qwen-code/pull/16238))
- GitHub 入站恢复在读取失败后会继续重试，任务存储可读后已恢复任务将运行。 ([#16402](https://github.com/QwenLM/qwen-code/pull/16402))

#### 模型与 Provider 支持

Llama、LLaVA、Pixtral、Mistral Small 与 Qwen VL 图像输入修复，以及 OCI Generative AI 文档扩展 provider 覆盖。

- Llama 3.2 Vision、Llama 4、LLaVA、Pixtral 及 Mistral Small 3.1/3.2 支持图像输入。 ([#16311](https://github.com/QwenLM/qwen-code/pull/16311))
- core: accept images for Qwen VL models under their Ollama names ([#16309](https://github.com/QwenLM/qwen-code/pull/16309))
- providers: document OCI Generative AI under OpenAI-compatible providers ([#16345](https://github.com/QwenLM/qwen-code/pull/16345))

#### Channel 与消息

QQ 主动消息投递与更完整的 Channel 事件时间线记录改进群消息、投递跟踪和扫描健康可见性。

- QQ 支持主动消息投递，循环、webhook、后台任务和 daemon 发送可作为主动群消息发出。 ([#15635](https://github.com/QwenLM/qwen-code/pull/15635))
- Channel 事件时间线现在记录私有绑定会话投递、未投递事件和扫描健康结果。 ([#16237](https://github.com/QwenLM/qwen-code/pull/16237))

#### CLI 与终端状态

交互式 CLI 通过 OSC 7501 报告 working、blocked、done 或 error 状态，experimental.unifiedAgentLoop 帮助 Ink TUI 完成工具批处理。

- 交互式 CLI 现在通过 OSC 7501 向终端报告 working、blocked、done 或 error 状态，并标记 app=qwen-code。 ([#16407](https://github.com/QwenLM/qwen-code/pull/16407))
- 启用 experimental.unifiedAgentLoop 后，Ink TUI 回合会等待共享工具批处理完成。 ([#16385](https://github.com/QwenLM/qwen-code/pull/16385))

#### Daemon、Runtime 与账户恢复

SSH 注册、MCP 启动、工具执行锁与 daemon 回放内存限制优化，以及 subscription 恢复改进平台稳定性。

- SSH 注册结算与 Session worktree 准备减少串行限制，支持更多并发 Runtime 工作。 ([#16386](https://github.com/QwenLM/qwen-code/pull/16386))
- 按需加载 MCP 客户端的 Google auth providers，降低启动负载且配置服务器行为不变。 ([#16242](https://github.com/QwenLM/qwen-code/pull/16242))
- 通过减少普通会话工具执行准入与调度中的不必要锁，提高执行性能。 ([#16415](https://github.com/QwenLM/qwen-code/pull/16415))
- 守护进程命令和技能回放限制快照内存，默认每会话 8 MiB，可用 --event-ring-max-bytes 配置。 ([#16413](https://github.com/QwenLM/qwen-code/pull/16413))
- subscription: isolate activation and restore sign-in recovery ([#16453](https://github.com/QwenLM/qwen-code/pull/16453))

#### 其他变更

- 增强续期恢复与 writer seal 的测试覆盖，不改变生产行为。 ([#14482](https://github.com/QwenLM/qwen-code/pull/14482))
- 将 Web Shell 侧边栏测试脚手架合并到共享 sidebarHarness，不影响用户可见行为。 ([#16016](https://github.com/QwenLM/qwen-code/pull/16016))
- 新增设计提案，将 PR 状态变化检测从 GitHub 频道轮询迁移到 daemon 的 PR 刷新定时器。 ([#16246](https://github.com/QwenLM/qwen-code/pull/16246))
- 将 stale PR 策略缩短为 30 天无活动标记、再过 14 天关闭，并提高单次清理预算。 ([#16435](https://github.com/QwenLM/qwen-code/pull/16435))
- 修复 release Docker 集成构建，使其与 E2E 一样使用 apt-mirror 探测，提升镜像选择与缓存可靠性。 ([#16278](https://github.com/QwenLM/qwen-code/pull/16278))
- no-AK 集成门禁现在对所有 pull request 路由到自托管 ECS 池，包括不受信任分支。 ([#16132](https://github.com/QwenLM/qwen-code/pull/16132))
- test(managed-agent): cover pending sibling approval holds ([#15994](https://github.com/QwenLM/qwen-code/pull/15994))
- ci: build the PR tree once and shorten the required path ([#16450](https://github.com/QwenLM/qwen-code/pull/16450))

### Complete Change List (39 pull requests)

#### Features

- verify-pr: give the sandboxed round the PR's review threads ([#16300](https://github.com/QwenLM/qwen-code/pull/16300)) by @wenshao
- autofix-pr: give helper refusals a code and a next step ([#16238](https://github.com/QwenLM/qwen-code/pull/16238)) by @wenshao
- qqbot: deliver proactive loop messages as active group messages ([#15635](https://github.com/QwenLM/qwen-code/pull/15635)) by @Eric-GoodBoy-Tech
- cli: have an Ink TUI turn await its shared tool batch ([#16385](https://github.com/QwenLM/qwen-code/pull/16385)) by @qqqys
- serve: add atomic user Skill activation ([#16186](https://github.com/QwenLM/qwen-code/pull/16186)) by @callmeYe
- skills: add file-backed archive installation kernel (1/4) ([#16421](https://github.com/QwenLM/qwen-code/pull/16421)) by @callmeYe
- skills: expose native archive routes and receipts (2/4) ([#16422](https://github.com/QwenLM/qwen-code/pull/16422)) by @callmeYe
- sdk: support native Skill archives and receipt lookup (3/4) ([#16423](https://github.com/QwenLM/qwen-code/pull/16423)) by @callmeYe
- web-shell: polish composer action menu presentation ([#16181](https://github.com/QwenLM/qwen-code/pull/16181)) by @ytahdn
- managed-agent: support durable structured user questions ([#16433](https://github.com/QwenLM/qwen-code/pull/16433)) by @doudouOUC
- cli: report interactive program status with OSC 7501 ([#16407](https://github.com/QwenLM/qwen-code/pull/16407)) by @sorrycc
- web-shell: upload Skill archives and reconcile results (4/4) ([#16424](https://github.com/QwenLM/qwen-code/pull/16424)) by @callmeYe
- channels: journal private bound-session delivery and scan health ([#16237](https://github.com/QwenLM/qwen-code/pull/16237)) by @wenshao
- managed-agent: enable automation by default ([#16448](https://github.com/QwenLM/qwen-code/pull/16448)) by @doudouOUC

#### Bug Fixes

- channels: keep GitHub inbound recovery armed after a failed read ([#16402](https://github.com/QwenLM/qwen-code/pull/16402)) by @wenshao
- core: keep a writer grant an in-flight renewal refreshed ([#16287](https://github.com/QwenLM/qwen-code/pull/16287)) by @wenshao
- core: keep session list titles when a transcript is rebuilt ([#16299](https://github.com/QwenLM/qwen-code/pull/16299)) by @wenshao
- core: accept images for Llama 3.2 Vision, Llama 4, LLaVA, Pixtral and Mistral Small 3.1 and 3.2 ([#16311](https://github.com/QwenLM/qwen-code/pull/16311)) by @Shizoqua
- ci: apply the apt-mirror probe to the release docker lane too ([#16278](https://github.com/QwenLM/qwen-code/pull/16278)) by @yiliang114
- core: make persisted session pagination safe for equal mtimes ([#16024](https://github.com/QwenLM/qwen-code/pull/16024)) by @yiliang114
- serve: bound command snapshot replay memory ([#16413](https://github.com/QwenLM/qwen-code/pull/16413)) by @doudouOUC
- web-shell: preserve wrapped drafts during arrow navigation ([#14909](https://github.com/QwenLM/qwen-code/pull/14909)) by @jianyx1
- web-shell: batch session deletions at the route limit ([#14637](https://github.com/QwenLM/qwen-code/pull/14637)) by @jianyx1
- core: accept images for Qwen VL models under their Ollama names ([#16309](https://github.com/QwenLM/qwen-code/pull/16309)) by @Shizoqua
- subscription: isolate activation and restore sign-in recovery ([#16453](https://github.com/QwenLM/qwen-code/pull/16453)) by @liuxuely0626

#### Performance

- core: read each Managed message body once per process ([#16337](https://github.com/QwenLM/qwen-code/pull/16337)) by @wenshao
- managed-agent: index the activation lease lookup ([#16336](https://github.com/QwenLM/qwen-code/pull/16336)) by @wenshao
- managed-agent: narrow SSH settlement and worktree locking ([#16386](https://github.com/QwenLM/qwen-code/pull/16386)) by @doudouOUC
- core: load the MCP client's Google auth providers on demand ([#16242](https://github.com/QwenLM/qwen-code/pull/16242)) by @wenshao
- managed-agent: take native journal snapshots off the tenant guards ([#16410](https://github.com/QwenLM/qwen-code/pull/16410)) by @doudouOUC
- managed-agent: take tool execution control off the tenant guards ([#16415](https://github.com/QwenLM/qwen-code/pull/16415)) by @doudouOUC

#### Documentation

- design: propose PR state transitions from the daemon PR refresh ([#16246](https://github.com/QwenLM/qwen-code/pull/16246)) by @wenshao
- providers: document OCI Generative AI under OpenAI-compatible providers ([#16345](https://github.com/QwenLM/qwen-code/pull/16345)) by @fede-kamel

#### Internal Changes

- test(core): harden renewal waits and writer seal coverage ([#14482](https://github.com/QwenLM/qwen-code/pull/14482)) by @xxwtiancai
- test(web-shell): consolidate sidebar suite fixtures on the shared sidebarHarness ([#16016](https://github.com/QwenLM/qwen-code/pull/16016)) by @4ekuct25
- chore(ci): shorten stale PR window to 30 + 14 days ([#16435](https://github.com/QwenLM/qwen-code/pull/16435)) by @wenshao
- ci: route the no-AK integration gate to ECS for every pull request ([#16132](https://github.com/QwenLM/qwen-code/pull/16132)) by @yiliang114
- test(managed-agent): cover pending sibling approval holds ([#15994](https://github.com/QwenLM/qwen-code/pull/15994)) by @jianyx1
- ci: build the PR tree once and shorten the required path ([#16450](https://github.com/QwenLM/qwen-code/pull/16450)) by @sorrycc

### New Contributors

- @xxwtiancai made their first contribution in [#14482](https://github.com/QwenLM/qwen-code/pull/14482)
- @fede-kamel made their first contribution in [#16345](https://github.com/QwenLM/qwen-code/pull/16345)

**Full Changelog**: https://github.com/QwenLM/qwen-code/compare/v0.26.8...v0.26.9

## [0.26.8](https://github.com/QwenLM/qwen-code/releases/tag/v0.26.8) - 2026-11-05

### Highlights

_See the complete change list below._

### Breaking Changes

No known breaking changes.

### Complete Change List

#### Features

- feat(mods): run prompt.submit hooks in the OpenTUI terminal ([#16195](https://github.com/QwenLM/qwen-code/pull/16195)) by @qqqys
- feat(cli): run the Ink TUI's model rounds on the shared loop's round ([#16206](https://github.com/QwenLM/qwen-code/pull/16206)) by @qqqys
- feat(web-shell): collapse channel editor tuning behind advanced settings ([#16239](https://github.com/QwenLM/qwen-code/pull/16239)) by @wenshao
- feat(web-shell): link GitHub PR/Issue targets in channel events ([#16226](https://github.com/QwenLM/qwen-code/pull/16226)) by @wenshao
- feat(channels): role-aware action templates for GitHub bound-session delivery ([#16258](https://github.com/QwenLM/qwen-code/pull/16258)) by @wenshao
- feat(cli): run the Ink TUI's tool batches on the shared loop's batch ([#16304](https://github.com/QwenLM/qwen-code/pull/16304)) by @qqqys
- feat(mods): let a Mod submit a prompt of its own in headless runs ([#16302](https://github.com/QwenLM/qwen-code/pull/16302)) by @qqqys
- feat(managed-agent): allow concurrent workspace rewinds ([#16369](https://github.com/QwenLM/qwen-code/pull/16369)) by @doudouOUC
- feat(channels): edit bound-session action templates on demand ([#16349](https://github.com/QwenLM/qwen-code/pull/16349)) by @wenshao
- feat(serve): allow configuring the Conversations working-directory root ([#16105](https://github.com/QwenLM/qwen-code/pull/16105)) by @jkxiao
- feat(cli): end the Ink TUI's shared tool batch on the TUI's own stops ([#16365](https://github.com/QwenLM/qwen-code/pull/16365)) by @qqqys
- feat(web-shell): link channel event rows to their sessions ([#16375](https://github.com/QwenLM/qwen-code/pull/16375)) by @wenshao
- feat(mods): run the prompts a Mod submits in the Ink terminal ([#16373](https://github.com/QwenLM/qwen-code/pull/16373)) by @qqqys
- feat: add Qwen subscription support across CLI, VS Code, and Desktop ([#16378](https://github.com/QwenLM/qwen-code/pull/16378)) by @liuxuely0626

#### Bug Fixes

- Makes linter archive downloads resume after stalls so CI lint installs fail less often on slow or throttled releases. ([#16067](https://github.com/QwenLM/qwen-code/pull/16067)) by @yiliang114
- Repins the RHEL 10 rpm build root to a current CentOS stream10 digest so CI containers start instead of failing on manifest lookup. ([#16261](https://github.com/QwenLM/qwen-code/pull/16261)) by @yiliang114
- Waits for the RocketMQ port listener to clear after stop, reducing flaky script test failures on shared CI hosts. ([#16252](https://github.com/QwenLM/qwen-code/pull/16252)) by @qwen-code-dev-bot
- fix(core): preserve Gemini thought signatures for tool replay ([#16270](https://github.com/QwenLM/qwen-code/pull/16270)) by @doudouOUC
- fix(core): recognize Hugging Face TGI context overflow errors so reactive compaction runs ([#16245](https://github.com/QwenLM/qwen-code/pull/16245)) by @Shizoqua
- fix(core): accept images for Qwen2-VL, Qwen2.5-VL and QVQ models the catalog does not list ([#16247](https://github.com/QwenLM/qwen-code/pull/16247)) by @Shizoqua
- fix(daemon): automatically discover config Skills changes ([#16262](https://github.com/QwenLM/qwen-code/pull/16262)) by @callmeYe
- fix(mods): skip hooks on ui.backdrop instead of failing ([#16289](https://github.com/QwenLM/qwen-code/pull/16289)) by @qqqys
- fix(cli): derive context tool details from declared schemas ([#16292](https://github.com/QwenLM/qwen-code/pull/16292)) by @callmeYe
- fix(managed-agent): enforce strict SQL mode per embedded connection ([#16288](https://github.com/QwenLM/qwen-code/pull/16288)) by @doudouOUC
- fix(ci): widen the built-tree download window for eight shards ([#16285](https://github.com/QwenLM/qwen-code/pull/16285)) by @yiliang114
- fix(ci): fail Java lanes before disk exhaustion ([#16068](https://github.com/QwenLM/qwen-code/pull/16068)) by @yiliang114
- fix(managed-agent): use current state for approval changes ([#16296](https://github.com/QwenLM/qwen-code/pull/16296)) by @doudouOUC
- fix(managed): Reap Git descendants before terminating parents ([#16298](https://github.com/QwenLM/qwen-code/pull/16298)) by @doudouOUC
- fix(cli): gate project hooks behind an approval dialog ([#14748](https://github.com/QwenLM/qwen-code/pull/14748)) by @TianYuan1024
- fix(managed-agent): reject dangling Hosted cleanup references ([#16275](https://github.com/QwenLM/qwen-code/pull/16275)) by @doudouOUC
- fix(web-shell): express the PR watch events dependency in the channel editor ([#16236](https://github.com/QwenLM/qwen-code/pull/16236)) by @wenshao
- fix(serve): read PR sidecars directly for the bindings snapshot ([#16241](https://github.com/QwenLM/qwen-code/pull/16241)) by @wenshao
- fix(managed-agent): restore JournalCommit under its class-size ratchet ([#16323](https://github.com/QwenLM/qwen-code/pull/16323)) by @wenshao
- fix(ci): pin COREPACK_HOME for Linux test shards on cold-HOME runs ([#16328](https://github.com/QwenLM/qwen-code/pull/16328)) by @yiliang114
- fix(managed-agent): bound runtime thread pools ([#16330](https://github.com/QwenLM/qwen-code/pull/16330)) by @doudouOUC
- fix(managed-agent): refuse every URL fetch refuses and say why a health probe failed ([#16110](https://github.com/QwenLM/qwen-code/pull/16110)) by @wenshao
- fix(cli): keep project hook approval env inside the workspace ([#16316](https://github.com/QwenLM/qwen-code/pull/16316)) by @yiliang114
- fix(verify-pr): post flaky demotions on closed PRs and pin the blank class ([#16135](https://github.com/QwenLM/qwen-code/pull/16135)) by @wenshao
- fix(managed-agent): find the Flyway scripts in the module jar the server ships them in ([#16175](https://github.com/QwenLM/qwen-code/pull/16175)) by @wenshao
- fix(managed-agent): harden capacity recovery and clean up Java conventions ([#16318](https://github.com/QwenLM/qwen-code/pull/16318)) by @doudouOUC
- fix(ci): clear the pinned corepack cache before every install ([#16351](https://github.com/QwenLM/qwen-code/pull/16351)) by @wenshao
- fix(core): headless project-hook trust requires the folder-trust feature ([#16264](https://github.com/QwenLM/qwen-code/pull/16264)) by @yiliang114
- fix(web-shell): align welcome models and make UI language sessionless ([#16297](https://github.com/QwenLM/qwen-code/pull/16297)) by @liuxuely0626
- fix(channels): keep GitHub notifications unread on transient thread errors ([#16333](https://github.com/QwenLM/qwen-code/pull/16333)) by @wenshao
- fix(cli): stop Agent Host disconnects being undone and report unsaved joins ([#16156](https://github.com/QwenLM/qwen-code/pull/16156)) by @wenshao
- fix(core): tell the model the date once, from the history ([#16362](https://github.com/QwenLM/qwen-code/pull/16362)) by @qqqys
- fix(cli): preserve raw context usage estimates ([#16360](https://github.com/QwenLM/qwen-code/pull/16360)) by @callmeYe
- fix(serve): serve qualified hooks status for untrusted workspaces ([#16388](https://github.com/QwenLM/qwen-code/pull/16388)) by @yiliang114
- fix(cli): land a Web Shell update on the current latest release ([#16374](https://github.com/QwenLM/qwen-code/pull/16374)) by @wenshao
- fix(channels): keep GitHub replies hit by a secondary rate limit ([#16334](https://github.com/QwenLM/qwen-code/pull/16334)) by @wenshao
- fix(cli): forward the folder-trust store into the container sandbox ([#16390](https://github.com/QwenLM/qwen-code/pull/16390)) by @yiliang114

#### Performance

- Improves managed-agent performance and stability by queueing ordinary journal commits on the Session row instead of a tenant-wide lock. ([#16256](https://github.com/QwenLM/qwen-code/pull/16256)) by @doudouOUC
- Narrows managed-agent lock scopes for output, lifecycle, and storage updates to reduce contention and improve throughput. ([#16268](https://github.com/QwenLM/qwen-code/pull/16268)) by @doudouOUC
- perf(managed-agent): separate workspace reads from durable admission ([#16283](https://github.com/QwenLM/qwen-code/pull/16283)) by @doudouOUC
- perf(managed-agent): avoid storage locks in read preflight ([#16312](https://github.com/QwenLM/qwen-code/pull/16312)) by @doudouOUC
- perf(managed-agent): index the Runtime slot lookup by isolation key ([#16325](https://github.com/QwenLM/qwen-code/pull/16325)) by @wenshao
- perf(managed-agent): share the storage fence in session command admissions ([#16329](https://github.com/QwenLM/qwen-code/pull/16329)) by @doudouOUC
- perf(managed-agent): take ordinary tool publication and read leases off the tenant lock ([#16335](https://github.com/QwenLM/qwen-code/pull/16335)) by @doudouOUC
- perf(core): defer workflow tool schemas by default ([#16310](https://github.com/QwenLM/qwen-code/pull/16310)) by @callmeYe
- perf(managed-agent): narrow queue dispatch and workspace session creation locks ([#16327](https://github.com/QwenLM/qwen-code/pull/16327)) by @doudouOUC
- perf(managed-agent): take ordinary publication lanes off the placement guard ([#16354](https://github.com/QwenLM/qwen-code/pull/16354)) by @doudouOUC
- perf(memory): move the main session's auto-memory guidance into a bundled skill ([#16303](https://github.com/QwenLM/qwen-code/pull/16303)) by @qqqys
- perf(managed-agent): remove ordinary journal and publication storage locks ([#16370](https://github.com/QwenLM/qwen-code/pull/16370)) by @doudouOUC
- perf(serve): keep the ACP spawn channel out of Managed Runtime workers ([#16235](https://github.com/QwenLM/qwen-code/pull/16235)) by @wenshao

#### Documentation

- docs: configure Qwen3.x served under a custom model name ([#16342](https://github.com/QwenLM/qwen-code/pull/16342)) by @spped2000

#### Internal Changes

- Keeps ACP parity test runtime state outside the workspace so integration tests compare only intended files and run more reliably. ([#16254](https://github.com/QwenLM/qwen-code/pull/16254)) by @qwen-code-dev-bot
- Makes the ACP parity workspace guard compare the home directory against its pre-run listing, improving test reliability. ([#16266](https://github.com/QwenLM/qwen-code/pull/16266)) by @wenshao
- Speeds up CI by sharding Linux unit tests and web-shell smoke tests and reusing cached builds instead of rebuilding each workspace. ([#16133](https://github.com/QwenLM/qwen-code/pull/16133)) by @sorrycc
- test(web-shell): wait for the restored card before clicking continue ([#16286](https://github.com/QwenLM/qwen-code/pull/16286)) by @yiliang114
- test(interactive): share one CI-scaled wait policy across the TUI suites ([#16276](https://github.com/QwenLM/qwen-code/pull/16276)) by @yiliang114
- test(e2e): accept both plan-mode wordings in the ACP case ([#16273](https://github.com/QwenLM/qwen-code/pull/16273)) by @yiliang114
- test(managed-agent): ratchet persistence and runtime-broker class sizes ([#16284](https://github.com/QwenLM/qwen-code/pull/16284)) by @wenshao
- test(acp): expect the scheduler's plan-mode notice on the shared loop ([#16305](https://github.com/QwenLM/qwen-code/pull/16305)) by @qqqys
- test(sdk): read before an approved write in the tool-control E2E tests ([#16366](https://github.com/QwenLM/qwen-code/pull/16366)) by @qqqys
- test(managed-agent): declare v2 reader in the cleanup-conflict MySql IT ([#16372](https://github.com/QwenLM/qwen-code/pull/16372)) by @yiliang114
- test(managed-agent): fix busy-storage assertion broken by #16369 ([#16382](https://github.com/QwenLM/qwen-code/pull/16382)) by @yiliang114
- test(ci): pin the zero-skip timeout shape in awaitTwoSkipLines ([#16384](https://github.com/QwenLM/qwen-code/pull/16384)) by @yiliang114
- test(web-shell): pin the rewind capacity-latch re-open ([#16358](https://github.com/QwenLM/qwen-code/pull/16358)) by @yiliang114
- test(managed-agent): gate lifecycle-v2 close with a stopped worker ([#16123](https://github.com/QwenLM/qwen-code/pull/16123)) by @wenshao
- test(review): pin the carried-ledger carrier order and fail-open arms (#10464) ([#16395](https://github.com/QwenLM/qwen-code/pull/16395)) by @yiliang114

### New Contributors

- @sorrycc made their first contribution in [#16133](https://github.com/QwenLM/qwen-code/pull/16133)
- @spped2000 made their first contribution in [#16342](https://github.com/QwenLM/qwen-code/pull/16342)
- @liuxuely0626 made their first contribution in [#16297](https://github.com/QwenLM/qwen-code/pull/16297)

**Full Changelog**: https://github.com/QwenLM/qwen-code/compare/v0.26.7...v0.26.8

## [0.26.7](https://github.com/QwenLM/qwen-code/releases/tag/v0.26.7) - 2026-11-04

### Highlights

_See the complete change list below._

### Breaking Changes

No known breaking changes.

### Complete Change List

#### Features

- Adds an operator-scoped model.catalogRefresh setting and lets privacy.usageStatisticsEnabled: false stop background catalog refreshes while local metadata remains available. ([#16066](https://github.com/QwenLM/qwen-code/pull/16066)) by @yiliang114
- feat(managed-agent): support full model configuration at session creation ([#16153](https://github.com/QwenLM/qwen-code/pull/16153)) by @doudouOUC
- When experimental.unifiedAgentLoop is enabled, ACP Goal turns run on the shared agent loop with shared rounds, tool batches, and stop points. ([#16131](https://github.com/QwenLM/qwen-code/pull/16131)) by @qqqys
- Adds a Channel events page to Web Shell with a filterable, auto-refreshing timeline of Channel activity, skip reasons, replies, task transitions, and poll results. ([#16106](https://github.com/QwenLM/qwen-code/pull/16106)) by @wenshao
- Adds a local /verify-pr Docker recipe that runs untrusted PR code in a container while keeping model credentials on the host through a chat-completion proxy. ([#16077](https://github.com/QwenLM/qwen-code/pull/16077)) by @wenshao
- Runs Mods prompt.submit hooks in the Ink terminal before typed prompts are processed, allowing hooks to see composer text with pasted content expanded. ([#16180](https://github.com/QwenLM/qwen-code/pull/16180)) by @qqqys
- Adds a managed Web Shell host entry, improves managed empty-state layout, and consolidates session-failure and unconfirmed-submission notices above the composer. ([#15928](https://github.com/QwenLM/qwen-code/pull/15928)) by @yiliang114
- Adds Settings → Connections → Allow remote connections to qwen serve, enabling remote access, token use, and client disconnects without restarting. ([#15887](https://github.com/QwenLM/qwen-code/pull/15887)) by @yiliang114
- With experimental.unifiedAgentLoop enabled, ACP cron and background-notification turns now use the shared agent loop for consistent rounds, tool batching, and stopping. ([#16190](https://github.com/QwenLM/qwen-code/pull/16190)) by @qqqys
- Workspace uploads can now proceed concurrently while still rejecting occupied destinations and preserving directory occupancy protections. ([#16212](https://github.com/QwenLM/qwen-code/pull/16212)) by @doudouOUC
- GitHub events for bound PRs now go to the associated session as untrusted prompts, and replies stay private unless published. ([#16117](https://github.com/QwenLM/qwen-code/pull/16117)) by @wenshao
- Web Shell channel editor can now edit GitHub repository access, mention behavior, and notification polling settings instead of requiring manual settings changes. ([#16149](https://github.com/QwenLM/qwen-code/pull/16149)) by @wenshao

#### Bug Fixes

- Pins the RHEL 10 EPEL bootstrap RPM and makes desktop smoke teardown treat Linux zombie processes as stopped while still reporting live daemon failures. ([#16154](https://github.com/QwenLM/qwen-code/pull/16154)) by @yiliang114
- Compacts live ACP tool-result displays for session replay, so large file edit results show a saved-session preview instead of full old and new contents. ([#16172](https://github.com/QwenLM/qwen-code/pull/16172)) by @wenshao
- Fixes PR review endpoint routing by selecting the cohort before the model and reports the final bucket, cohort, model, and endpoint hostname. ([#16151](https://github.com/QwenLM/qwen-code/pull/16151)) by @yiliang114
- fix(serve): keep record_artifact guidance out of Managed Runtime worker results ([#16148](https://github.com/QwenLM/qwen-code/pull/16148)) by @wenshao
- Binds web-shell config synchronization to the current attachment so config writes made by the first prompt are no longer silently discarded. ([#16170](https://github.com/QwenLM/qwen-code/pull/16170)) by @wenshao
- Fixes tool-choice failures on Claude Opus 5.5, Sonnet 5.5, Fable 5.1, and Mythos 5.1 by avoiding unsupported forced tool selection. ([#15558](https://github.com/QwenLM/qwen-code/pull/15558)) by @Adkid-Zephyr
- Fixes Web Shell pasting so a single copied image with an HTTP(S) URL attaches the image, while unavailable file pastes show a warning. ([#16179](https://github.com/QwenLM/qwen-code/pull/16179)) by @ytahdn
- Requires explicit folder trust before repository-supplied hooks, permission grants, and project language servers can run, improving safety for untrusted projects. ([#16182](https://github.com/QwenLM/qwen-code/pull/16182)) by @yiliang114
- Anthropic-compatible requests now honor the configured transport timeout and dispatcher, preventing premature request aborts when a longer API timeout is set. ([#16193](https://github.com/QwenLM/qwen-code/pull/16193)) by @yiliang114
- Remote-access error handling now hides internal error details from callers and fixes several reviewed reliability and security defects. ([#16199](https://github.com/QwenLM/qwen-code/pull/16199)) by @yiliang114
- On touch devices, navigation now keeps focus on the chat pane instead of opening the composer keyboard, while desktop focus behavior remains unchanged. ([#16198](https://github.com/QwenLM/qwen-code/pull/16198)) by @ytahdn
- The bundled Generated UI MCP server now runs correctly in Node mode when the CLI is launched from an Electron-based IDE companion. ([#16064](https://github.com/QwenLM/qwen-code/pull/16064)) by @yar3333
- ACP bridge operations that finish alongside long-lived session or channel events now clean up their results instead of retaining them. ([#15347](https://github.com/QwenLM/qwen-code/pull/15347)) by @Sumire-no-kai
- Ordinary workspace execution, member release, and file rewind no longer take the tenant-wide placement lock, reducing cross-workspace blocking. ([#16205](https://github.com/QwenLM/qwen-code/pull/16205)) by @doudouOUC
- Embedded-webview bundle guard failures now show a readable assertion naming the forbidden marker instead of crashing on a large diff. ([#16210](https://github.com/QwenLM/qwen-code/pull/16210)) by @yiliang114
- Project hooks in .qwen/settings.json now require explicit folder or workspace trust in interactive sessions and show a warning when withheld. ([#16196](https://github.com/QwenLM/qwen-code/pull/16196)) by @yiliang114
- OpenRouter IDs with :exacto now keep the base model name, so qwen/qwen3-coder:exacto gets its 262,144-token window instead of 200K. ([#16165](https://github.com/QwenLM/qwen-code/pull/16165)) by @Shizoqua
- Shell permission analysis now treats grep -n and grep --line-number as flags, so grep file reads are still checked. ([#14383](https://github.com/QwenLM/qwen-code/pull/14383)) by @kabishou11
- Monitor and workflow completion notifications are attributed to the registering turn, letting active-turn results reach the next model request sooner. ([#16177](https://github.com/QwenLM/qwen-code/pull/16177)) by @yiliang114
- Makes CI sandbox image builds more reliable on hosts with slow default Debian mirrors by switching to a faster mirror only when speed checks require it. ([#16218](https://github.com/QwenLM/qwen-code/pull/16218)) by @yiliang114
- Scopes GitHub, GitLab, and DWS polling cursors to each workspace, preserving existing positions on upgrade while storing channel state with stricter permissions. ([#16231](https://github.com/QwenLM/qwen-code/pull/16231)) by @wenshao
- Improves CI apt mirror selection by preferring the VPC intranet mirror and switching when a candidate is fast enough, even if the default mirror seems acceptable. ([#16260](https://github.com/QwenLM/qwen-code/pull/16260)) by @yiliang114
- Fixes RHEL 10 desktop smoke tests by running them headless without requiring Xvfb. ([#16211](https://github.com/QwenLM/qwen-code/pull/16211)) by @yiliang114

#### Performance

- Managed Agent resident Runtime Session claim and release no longer wait on the tenant placement lock, improving resident runtime performance without changing success behavior. ([#16217](https://github.com/QwenLM/qwen-code/pull/16217)) by @doudouOUC
- Managed Agent turn submission admission and migration preparation avoid the tenant placement lock where safe, reducing wait time without changing request outcomes. ([#16223](https://github.com/QwenLM/qwen-code/pull/16223)) by @doudouOUC
- Standalone Harness admission, recovery, cleanup, and Hook admission checks no longer take the tenant placement lock, improving Managed Agent performance with unchanged verdicts. ([#16221](https://github.com/QwenLM/qwen-code/pull/16221)) by @doudouOUC
- Speeds up local Workspace file reads, uploads, and status checks by reusing CLI capability probes when local CLI identity is unchanged. ([#16229](https://github.com/QwenLM/qwen-code/pull/16229)) by @doudouOUC
- Improves Session responsiveness by reducing locking for common commands such as model changes, approvals, context compression, task cancel, and renames. ([#16225](https://github.com/QwenLM/qwen-code/pull/16225)) by @doudouOUC

#### Documentation

- Release documentation now explains why publish can remain queued on GitHub-hosted runners and why those steps are not moved to ECS pools. ([#16194](https://github.com/QwenLM/qwen-code/pull/16194)) by @yiliang114
- Managed Agent structure-review documentation now reflects the completed store decomposition and current audit status. ([#16230](https://github.com/QwenLM/qwen-code/pull/16230)) by @wenshao

#### Internal Changes

- Adds an /autofix-pr chain test for rerunning a timed-out job when the rerun answer is lost. ([#16138](https://github.com/QwenLM/qwen-code/pull/16138)) by @wenshao
- Makes Local, SSH, Kubernetes, External, and Static runtime backends optional so embedded servers can include only needed backends; pending operations resume when available. ([#16141](https://github.com/QwenLM/qwen-code/pull/16141)) by @doudouOUC
- Simplifies managed-agent row locking and runtime verification while preserving session, turn, journal, and checkpoint validation order. ([#16139](https://github.com/QwenLM/qwen-code/pull/16139)) by @doudouOUC
- Refactors internal Managed Agent session-store consumers to narrower role interfaces without changing user-visible behavior. ([#16121](https://github.com/QwenLM/qwen-code/pull/16121)) by @wenshao
- Adds regression tests covering removal of active persistent permission rules, including post-removal decisions and preservation of unrelated rules. ([#13818](https://github.com/QwenLM/qwen-code/pull/13818)) by @TYY-2005
- Pins hook telemetry redaction tests with value-level assertions so future raw-text properties fail instead of leaking. ([#11785](https://github.com/QwenLM/qwen-code/pull/11785)) by @RunMintOn
- Reserves Hosted integration-test ports below ephemeral ranges to reduce port conflicts and improve test reliability. ([#16174](https://github.com/QwenLM/qwen-code/pull/16174)) by @wenshao
- Adds a regression test ensuring completed background shell notifications reach the next model request in the same turn without starting extra notification turns. ([#16176](https://github.com/QwenLM/qwen-code/pull/16176)) by @yiliang114
- ci(e2e): run the nightly suite with the unified agent loop on ([#16192](https://github.com/QwenLM/qwen-code/pull/16192)) by @qqqys
- Managed Agent's shared MySQL schema now follows documented conventions for identifiers, booleans, counters, indexes, and digests, improving SQL consistency. ([#16143](https://github.com/QwenLM/qwen-code/pull/16143)) by @doudouOUC
- EmbeddedRuntimeBroker now depends only on SessionQueryStore, simplifying Managed Agent internals without changing user-facing behavior. ([#16216](https://github.com/QwenLM/qwen-code/pull/16216)) by @wenshao
- Integration tests now install the local extension fixture from a dedicated subdirectory, fixing E2E failures caused by copying the extension store into itself. ([#16222](https://github.com/QwenLM/qwen-code/pull/16222)) by @yiliang114
- Improves managed-agent test reliability by refreshing Workspace owner membership expectations for concurrent sessions. ([#16240](https://github.com/QwenLM/qwen-code/pull/16240)) by @doudouOUC
- Fixes ACP parity tests by keeping session runtime state out of the compared workspace directory. ([#16224](https://github.com/QwenLM/qwen-code/pull/16224)) by @yiliang114

### New Contributors

- @TYY-2005 made their first contribution in [#13818](https://github.com/QwenLM/qwen-code/pull/13818)
- @RunMintOn made their first contribution in [#11785](https://github.com/QwenLM/qwen-code/pull/11785)
- @Adkid-Zephyr made their first contribution in [#15558](https://github.com/QwenLM/qwen-code/pull/15558)

**Full Changelog**: https://github.com/QwenLM/qwen-code/compare/v0.26.6...v0.26.7

## [0.26.6](https://github.com/QwenLM/qwen-code/releases/tag/v0.26.6) - 2026-11-02

### Highlights

_See the complete change list below._

### Breaking Changes

No known breaking changes.

### Complete Change List

#### Features

- Adds a Web Shell sidebar activity view for trusted workspace conversations, showing approval/input/error states, unread completions, running work, and bulk read/archive controls. ([#16022](https://github.com/QwenLM/qwen-code/pull/16022)) by @deggs7
- Adds an "Add to Split View" option to eligible sidebar session menus in web shell, making it easier to open sessions side by side. ([#15956](https://github.com/QwenLM/qwen-code/pull/15956)) by @4ekuct25
- Adds request success rate, output speed, per-model success indicators, and distinct model colors to the Web Shell token usage panel. ([#16108](https://github.com/QwenLM/qwen-code/pull/16108)) by @qqqys
- Web Shell composer shows a dismissible Workflow chip that turns Workflow mode off, warns when tools are unavailable, and summarizes the mode in the + menu. ([#16107](https://github.com/QwenLM/qwen-code/pull/16107)) by @qqqys
- Web Shell Token Usage now plots per-request output speed, first-token latency, and failure details by model, making session performance and errors easier to inspect. ([#16111](https://github.com/QwenLM/qwen-code/pull/16111)) by @qqqys
- With experimental.unifiedAgentLoop enabled, more ACP turns, including channel prompts and Goal-proposal approvals, run on the shared loop. ([#15902](https://github.com/QwenLM/qwen-code/pull/15902)) by @qqqys
- Mods can now run prompt.submit hooks in headless runs for -p prompts and stream-json user messages, allowing prompt inspection or rewriting before submission. ([#15905](https://github.com/QwenLM/qwen-code/pull/15905)) by @qqqys
- Desktop releases now publish Fedora 44 and RHEL 10 x64 RPM installers alongside existing Linux packages. ([#16060](https://github.com/QwenLM/qwen-code/pull/16060)) by @yiliang114
- feat(web-shell): make GitHub channel configuration usable ([#16096](https://github.com/QwenLM/qwen-code/pull/16096)) by @wenshao
- feat(verify-pr): inherit --publish consent on same-session re-verification ([#16112](https://github.com/QwenLM/qwen-code/pull/16112)) by @wenshao
- feat(ci): let the PR review canary cohort carry its own endpoint ([#16130](https://github.com/QwenLM/qwen-code/pull/16130)) by @yiliang114

#### Bug Fixes

- OAuth refresh lock cleanup now removes the lock only when the current process owns it, preventing exiting processes from deleting active refresh locks. ([#15661](https://github.com/QwenLM/qwen-code/pull/15661)) by @2SinceJuly
- MCP tool discovery now skips duplicate tool names but keeps all uniquely named tools, preventing one name collision from hiding an entire server's tools. ([#15757](https://github.com/QwenLM/qwen-code/pull/15757)) by @2SinceJuly
- The Web Shell Plugins page now shows a back control when the navigation rail is unavailable, letting users return to chat from compact layouts. ([#15651](https://github.com/QwenLM/qwen-code/pull/15651)) by @2SinceJuly
- LSP code-navigation queries now fail with an explicit reason when no language server is ready instead of returning empty results. ([#15946](https://github.com/QwenLM/qwen-code/pull/15946)) by @404khai
- The verify report now counts targeted gate test-suite results separately from a round's scripted assertions, making assertion totals reflect only round checks. ([#16013](https://github.com/QwenLM/qwen-code/pull/16013)) by @wenshao
- Makes long /btw answers scroll in a bounded panel with mouse wheel, Shift+Up/Down, PageUp/PageDown, and a scrollbar, while short answers remain unchanged. ([#15982](https://github.com/QwenLM/qwen-code/pull/15982)) by @2SinceJuly
- Fixes verify-pr to count each suite run as one assertion and handle skip notices on closed PRs so review rounds are not rejected with zero assertions. ([#16050](https://github.com/QwenLM/qwen-code/pull/16050)) by @wenshao
- Fixes Kimi K3 generation recognition so supported IDs use the 1,000,000-token context window, while k3-256k keeps its 256K window. ([#16048](https://github.com/QwenLM/qwen-code/pull/16048)) by @wenshao
- Fixes review command so plain-language re-review requests target the intended PR and do not misread resume flags or file-like tokens. ([#15998](https://github.com/QwenLM/qwen-code/pull/15998)) by @wenshao
- Installs DejaVu fonts in the sandbox so capture cards use the intended monospace font and render legibly. ([#16032](https://github.com/QwenLM/qwen-code/pull/16032)) by @yiliang114
- Moves the Workflow mode toggle from the composer toolbar into the composer “+” menu to reduce toolbar clutter while keeping it accessible. ([#16047](https://github.com/QwenLM/qwen-code/pull/16047)) by @qqqys
- Improves managed-agent recovery accuracy by blocking gap fills without child ledger evidence and clarifying unknown or never-started states. ([#16015](https://github.com/QwenLM/qwen-code/pull/16015)) by @wenshao
- Fixes managed-agent child result delivery status so consumed child results are no longer marked pending. ([#16074](https://github.com/QwenLM/qwen-code/pull/16074)) by @wenshao
- Fixes AI attribution notes for loosely spelled git commit --amend commands so they diff against the amended commit, not earlier commits. ([#16073](https://github.com/QwenLM/qwen-code/pull/16073)) by @yiliang114
- Makes loop-protection reminder delivery and telemetry settle only when the model request carrying the reminder is accepted, preventing premature clearing or logging. ([#15559](https://github.com/QwenLM/qwen-code/pull/15559)) by @suzhiguo7
- fix(core): don't treat fd duplication (2>&1) as a file write in shell permission checks ([#15681](https://github.com/QwenLM/qwen-code/pull/15681)) by @Suaroman
- Sanitizes goal approval text and edit-diff file paths in Web Shell by escaping control and bidi characters so displayed approval content cannot carry hidden controls. ([#16080](https://github.com/QwenLM/qwen-code/pull/16080)) by @yiliang114
- Shows Managed Session list failures as a localized Retry notice with request details and avoids the empty state until loading succeeds. ([#16082](https://github.com/QwenLM/qwen-code/pull/16082)) by @yiliang114
- Fixes invalid Javadoc left after the module split so the managed-agent release profile can build documentation again. ([#16099](https://github.com/QwenLM/qwen-code/pull/16099)) by @doudouOUC
- Moves the Web Shell managed session list failure notice below the Sessions / Archived tabs and prevents its request id from being cut off. ([#16104](https://github.com/QwenLM/qwen-code/pull/16104)) by @yiliang114
- Fixes qwen-managed-agent-upgrade start and verify so they reach the control plane and Hosted Harness using the server's resolved endpoint configuration. ([#16051](https://github.com/QwenLM/qwen-code/pull/16051)) by @wenshao
- Tightens the Web Shell mobile composer layout by aligning workspace controls, truncating long names, and centering the context-usage ring. ([#16103](https://github.com/QwenLM/qwen-code/pull/16103)) by @ytahdn
- VS Code companion session history now groups This Week by the current calendar week, so earlier sessions are placed in Older instead of incorrectly appearing under This Week. ([#16097](https://github.com/QwenLM/qwen-code/pull/16097)) by @yiliang114
- The bundled review skill now tells fetch-pr to re-run with both --since and --since-model and removes the retired range model, preventing incomplete anchors. ([#16094](https://github.com/QwenLM/qwen-code/pull/16094)) by @yiliang114
- The Managed runtime release workflow can now rebuild the missing 0.26.5 runtime from its original tag after repairing the Javadoc issue that blocked the release. ([#16114](https://github.com/QwenLM/qwen-code/pull/16114)) by @doudouOUC
- Windows installer updates now stop the bundled runtime before replacing files, reducing update failures when node.exe remains locked. ([#16071](https://github.com/QwenLM/qwen-code/pull/16071)) by @yiliang114
- Channel users can now /approve or /deny their own pending one-time tool permission requests in the current attended turn. ([#16087](https://github.com/QwenLM/qwen-code/pull/16087)) by @BenGuanRan
- Linux AppImage builds now verify required dynamic libraries are bundled or documented as host-provided, helping prevent missing-library failures. ([#16062](https://github.com/QwenLM/qwen-code/pull/16062)) by @yiliang114
- Mods that register prompt.paint or ui.place hooks now load successfully, with those unsupported hooks skipped instead of stopping startup. ([#16124](https://github.com/QwenLM/qwen-code/pull/16124)) by @qqqys
- fix(mcp): warn about disabled tool typos on every discovery path ([#16120](https://github.com/QwenLM/qwen-code/pull/16120)) by @yiliang114
- fix(managed-agent): Restore profile-owned runtime verification ([#16134](https://github.com/QwenLM/qwen-code/pull/16134)) by @doudouOUC
- fix(core): attribute background shell notifications to the registering turn ([#16125](https://github.com/QwenLM/qwen-code/pull/16125)) by @yiliang114
- fix(core): report redirects on cd segments ([#16129](https://github.com/QwenLM/qwen-code/pull/16129)) by @yiliang114

#### Documentation

- Updates daemon usage documentation with current deployment, security, authenticated startup, token sidecar lifecycle, and lifecycle-command guidance. ([#16056](https://github.com/QwenLM/qwen-code/pull/16056)) by @wenshao
- Adds a README quickstart for daemon mode covering qwen serve startup, status/log/stop commands, default loopback binding, and local security warnings. ([#16053](https://github.com/QwenLM/qwen-code/pull/16053)) by @wenshao
- Updates managed-agent structure-review documentation to reflect the Runtime Broker extraction and newly separated recovery, reconciliation, and cancellation components. ([#16109](https://github.com/QwenLM/qwen-code/pull/16109)) by @wenshao
- ManagedAgentStore documentation now reflects the completed store conversion and removes outdated setter descriptions. ([#16118](https://github.com/QwenLM/qwen-code/pull/16118)) by @wenshao

#### Internal Changes

- Public and WebShell Session event streams now share replay and live delivery while keeping existing payloads, event names, and delivery order. ([#15952](https://github.com/QwenLM/qwen-code/pull/15952)) by @doudouOUC
- ci: route the classify_pr gate to ECS for every pull request ([#16019](https://github.com/QwenLM/qwen-code/pull/16019)) by @yiliang114
- Adds an end-to-end test for /autofix-pr watch helpers against real git and a fake gh to improve automated fix reliability. ([#16017](https://github.com/QwenLM/qwen-code/pull/16017)) by @wenshao
- Adds a managed-agent contract test asserting A3 sibling call binding and approval snapshot consistency, with no production behavior change. ([#15995](https://github.com/QwenLM/qwen-code/pull/15995)) by @wang1408
- Makes Windows preview installer tests run reliably through cmd.exe so nightly results are reported correctly. ([#16028](https://github.com/QwenLM/qwen-code/pull/16028)) by @yiliang114
- Improves managed-agent broker reliability by separating runtime execution workflows. ([#16029](https://github.com/QwenLM/qwen-code/pull/16029)) by @doudouOUC
- Makes managed-agent session store initialization safer by using constructor dependency injection. ([#16061](https://github.com/QwenLM/qwen-code/pull/16061)) by @doudouOUC
- test(managed-agent): gate the expired-cursor resync answer ([#16076](https://github.com/QwenLM/qwen-code/pull/16076)) by @wenshao
- Refactors Managed Agent runtime execution to centralize dispatch, cancellation, and completion tracking in an internal dispatcher. ([#16084](https://github.com/QwenLM/qwen-code/pull/16084)) by @doudouOUC
- Adds a Managed Agent test verifying mcp-release refusal and same-id retry behavior when a session uses two MCP servers. ([#16089](https://github.com/QwenLM/qwen-code/pull/16089)) by @wenshao
- Adds a managed-agent test verifying detach is refused while a tool result is unknown and the session remains attached. ([#16098](https://github.com/QwenLM/qwen-code/pull/16098)) by @wenshao
- Reconnects Hosted fault probes to current execution owners so managed-agent tests observe dispatch, cancellation, and delayed replies accurately. ([#16101](https://github.com/QwenLM/qwen-code/pull/16101)) by @doudouOUC
- Settings documentation now matches the runtime schema, and memory.enableAutoSkill and security.auth.useExternal are correctly shown as false. ([#16085](https://github.com/QwenLM/qwen-code/pull/16085)) by @yiliang114
- Windows installation PATH persistence is now protected by a contract test, reducing the chance that a fresh install fails to remain on PATH. ([#16072](https://github.com/QwenLM/qwen-code/pull/16072)) by @yiliang114
- Managed Agent storage was reorganized into Agent and Session stores without changing user-visible behavior. ([#16090](https://github.com/QwenLM/qwen-code/pull/16090)) by @doudouOUC
- refactor(managed-agent): trim store delegation boilerplate ([#16142](https://github.com/QwenLM/qwen-code/pull/16142)) by @doudouOUC

### New Contributors

- @404khai made their first contribution in [#15946](https://github.com/QwenLM/qwen-code/pull/15946)
- @wang1408 made their first contribution in [#15995](https://github.com/QwenLM/qwen-code/pull/15995)
- @suzhiguo7 made their first contribution in [#15559](https://github.com/QwenLM/qwen-code/pull/15559)
- @Suaroman made their first contribution in [#15681](https://github.com/QwenLM/qwen-code/pull/15681)

**Full Changelog**: https://github.com/QwenLM/qwen-code/compare/v0.26.5...v0.26.6

## [0.26.5](https://github.com/QwenLM/qwen-code/releases/tag/v0.26.5) - 2026-11-01

### Highlights

_See the complete change list below._

### Breaking Changes

No known breaking changes.

### Complete Change List

#### Features

- Adds bounded SQL history queries for Managed local H2 and Hosted MySQL, enabling paged recent messages, journal transactions, and exact operation or command lookups. ([#15839](https://github.com/QwenLM/qwen-code/pull/15839)) by @doudouOUC
- Enables Generated UI by default and lets users continue chatting with interactive card values attached as removable context above the composer. ([#15856](https://github.com/QwenLM/qwen-code/pull/15856)) by @qqqys
- feat(web-shell): keyboard shortcuts for Session Overview and Split View ([#14179](https://github.com/QwenLM/qwen-code/pull/14179)) by @4ekuct25
- Adds a Russian locale for the Web Shell Goal card and Goals dialog, with English fallback for untranslated strings. ([#13685](https://github.com/QwenLM/qwen-code/pull/13685)) by @4ekuct25
- Extends Web Shell one-click daemon updates to pnpm, yarn, bun, and sudo-prefixed npm installs, and shows manual steps when automatic update is unavailable. ([#15849](https://github.com/QwenLM/qwen-code/pull/15849)) by @wenshao
- Web Shell and Qwen Code Desktop now show active background agent counts in the status-bar task pill while agents are running. ([#14002](https://github.com/QwenLM/qwen-code/pull/14002)) by @4ekuct25
- Managed WebShell now reads the latest 100 live items directly and pages upward for older messages, while live updates continue. ([#15865](https://github.com/QwenLM/qwen-code/pull/15865)) by @doudouOUC
- The /verify-pr local flow now reuses the current working tree only when it is a clean checkout of the PR head and records round details. ([#15913](https://github.com/QwenLM/qwen-code/pull/15913)) by @wenshao
- Archived conversations in Settings now show Export conversation and Restore inline beside More, making archive management faster. ([#15872](https://github.com/QwenLM/qwen-code/pull/15872)) by @deggs7
- PR watch now merges a stale base before attempting fixes when CI failures may be caused by the branch being behind. ([#15922](https://github.com/QwenLM/qwen-code/pull/15922)) by @wenshao
- Adds an experimental one-command Helm deployment for Managed Agent with Hosted Harness, MySQL, local execution, and an authenticated gateway. ([#15492](https://github.com/QwenLM/qwen-code/pull/15492)) by @doudouOUC
- Adds --in-place mode to the PR-watch skill to co-drive in your checkout, push the branch, and reply on the PR. ([#15929](https://github.com/QwenLM/qwen-code/pull/15929)) by @wenshao
- Keeps skill slash-command argument hints visible while typing and shrinks them to missing arguments. ([#15930](https://github.com/QwenLM/qwen-code/pull/15930)) by @wenshao
- Makes context memory files in the Context Usage panel clickable to open read-only previews such as AGENTS.md. ([#15932](https://github.com/QwenLM/qwen-code/pull/15932)) by @wenshao
- Makes autofix-pr post a pull-request comment when a round is blocked, stating what was attempted, what blocks it, and what human action is needed. ([#15978](https://github.com/QwenLM/qwen-code/pull/15978)) by @wenshao
- Adds a retry budget to /autofix-pr so a check left failing after three fix pushes is handed to a human and shown in /autofix-pr status. ([#15985](https://github.com/QwenLM/qwen-code/pull/15985)) by @wenshao
- Adds a Workflow switch in Web Shell, split panes, and VS Code chat to update saved session Workflow preferences for the next turn without interrupting responses. ([#15779](https://github.com/QwenLM/qwen-code/pull/15779)) by @qqqys
- Enables channel adapters to expose tools to agent sessions and adds QQ moderation tools, including recall, mute, kick, and join approval, controlled by moderationTools. ([#14348](https://github.com/QwenLM/qwen-code/pull/14348)) by @Eric-GoodBoy-Tech
- Adds a batch request and SDK method to fetch live-session snapshots for up to 20 selected workspaces in one call. ([#12513](https://github.com/QwenLM/qwen-code/pull/12513)) by @XIQIXIQIXIQI
- feat(cli): support exact-version updates without npm discovery ([#11486](https://github.com/QwenLM/qwen-code/pull/11486)) by @XIQIXIQIXIQI
- Improves the bundled code-review skill by re-anchoring after head drift, running actionlint checks, accounting for blockers, and refusing retries. ([#16001](https://github.com/QwenLM/qwen-code/pull/16001)) by @wenshao

#### Bug Fixes

- Hardens the managed-agent upgrade command's check, backup, install, start, and verify phases, including cleanup after interrupted installs. ([#15853](https://github.com/QwenLM/qwen-code/pull/15853)) by @wenshao
- TUI CI now runs impact-selected checks and reserves full source TUI acceptance for nightly runs, manual dispatch, and high-risk changes. ([#15864](https://github.com/QwenLM/qwen-code/pull/15864)) by @yiliang114
- Main pushes now run one macOS E2E shard instead of two, while schedules, manual dispatch, and feat/e2e branches keep the two-shard matrix. ([#15873](https://github.com/QwenLM/qwen-code/pull/15873)) by @yiliang114
- The Web Shell floating approval card for tool approvals now uses a single scroll region, avoiding nested scrollbars in long diffs. ([#14621](https://github.com/QwenLM/qwen-code/pull/14621)) by @4ekuct25
- Release builds and eligible downstream jobs now use labelled runners on existing ECS hosts to reduce hosted-runner queue delays. ([#15832](https://github.com/QwenLM/qwen-code/pull/15832)) by @yiliang114
- CUA input, window selection, and session cleanup align with 0.27.0 across CUA SDK, Browser SDK, and Node REPL for more reliable sessions. ([#15784](https://github.com/QwenLM/qwen-code/pull/15784)) by @LaZzyMan
- Review command tests now pin ghApiAllNested pagination and response merging behavior to prevent regressions in GitHub API requests. ([#12560](https://github.com/QwenLM/qwen-code/pull/12560)) by @indexGin
- The No-workspace sessions header now matches Pinned, Workspaces, and Recent with consistent height, muted text, spacing, chevron, and hover/focus behavior. ([#15897](https://github.com/QwenLM/qwen-code/pull/15897)) by @deggs7
- E2E builds now use the same pool-first runner routing and disk gate as other jobs, reducing hosted queue delays for post-merge test signals. ([#15885](https://github.com/QwenLM/qwen-code/pull/15885)) by @yiliang114
- Web Shell browser smoke tests now run on isolated ubuntu-latest runners to avoid shared-runner network failures. ([#15886](https://github.com/QwenLM/qwen-code/pull/15886)) by @yiliang114
- Web Shell now hides the No-workspace sessions sidebar section when it loads empty, matching Pinned behavior. ([#15916](https://github.com/QwenLM/qwen-code/pull/15916)) by @deggs7
- fix(web-shell): keep "+ Add session" clickable when the catalog is empty ([#15835](https://github.com/QwenLM/qwen-code/pull/15835)) by @2SinceJuly
- fix(ci): weight PR owner assignment by open issue load ([#15194](https://github.com/QwenLM/qwen-code/pull/15194)) by @DragonnZhang
- fix(cli): separate instruction files from auto memory in context usage ([#15863](https://github.com/QwenLM/qwen-code/pull/15863)) by @callmeYe
- fix(core): skip memory imports of files already loaded as context files ([#15687](https://github.com/QwenLM/qwen-code/pull/15687)) by @tneemo
- fix(core): retry bodyless 400 responses instead of treating them as fail-fast ([#15821](https://github.com/QwenLM/qwen-code/pull/15821)) by @Andrea-Bruno
- fix(cli): share hosted harness deadlines and bail after CI retries ([#14752](https://github.com/QwenLM/qwen-code/pull/14752)) by @zonemeen
- fix(web-shell): prune split panes whose session left the active catalog ([#14577](https://github.com/QwenLM/qwen-code/pull/14577)) by @4ekuct25
- fix(core): stop the session LSP client on Config shutdown ([#14778](https://github.com/QwenLM/qwen-code/pull/14778)) by @he-yufeng
- Session messaging guidance now explains safe-mode suppression or missing peer addresses without implying recipients do not exist. ([#13948](https://github.com/QwenLM/qwen-code/pull/13948)) by @haomint
- Memory writes now report omitted index entries and scan-cap omissions separately, with sample names and preserved warnings. ([#14937](https://github.com/QwenLM/qwen-code/pull/14937)) by @jabrailkhalil
- Web Shell tool-card diffs now wrap long lines so diffs with long comments or paths scroll vertically instead of showing per-line horizontal scrollbars. ([#13272](https://github.com/QwenLM/qwen-code/pull/13272)) by @ifan855
- /context now displays token counts of one million or more as millions in terminal, plain text, and OpenTUI views. ([#13237](https://github.com/QwenLM/qwen-code/pull/13237)) by @Shizoqua
- Fixed a CLI test-suite build failure by completing the settle-budget rename in hosted harness tests. ([#15935](https://github.com/QwenLM/qwen-code/pull/15935)) by @wenshao
- The sandboxed /verify-pr publisher now runs the artifact check itself and marks the round inconclusive if the check fails or cannot run. ([#15938](https://github.com/QwenLM/qwen-code/pull/15938)) by @wenshao
- Startup probe now separates broker write failures from wrong topic type, giving clearer fail-fast guidance and mqadmin remedy. ([#15941](https://github.com/QwenLM/qwen-code/pull/15941)) by @wenshao
- Fixes /verify-pr publishing to use the newest round and updates skill text to match CI harness-fault behavior. ([#15966](https://github.com/QwenLM/qwen-code/pull/15966)) by @wenshao
- Queues peer-controller registry writes from the same process before taking the cross-process file lock to reduce lock contention and make concurrent updates more reliable. ([#15971](https://github.com/QwenLM/qwen-code/pull/15971)) by @wenshao
- fix(managed-agent): stop a drained pool owner's not-found from retiring automations ([#15990](https://github.com/QwenLM/qwen-code/pull/15990)) by @wenshao
- Routes helper-test temporary files to the runner data-disk temp directory to prevent CI failures caused by a small host /tmp tmpfs. ([#15979](https://github.com/QwenLM/qwen-code/pull/15979)) by @yiliang114
- Exempts non-TUI package trees from the parity and no-flicker gates so PRs touching only them skip those lanes. ([#15937](https://github.com/QwenLM/qwen-code/pull/15937)) by @yiliang114
- Fixes session-commit registration when an absolute cd or pushd resolves to the same repository or a subdirectory, keeping commits tracked. ([#15953](https://github.com/QwenLM/qwen-code/pull/15953)) by @yiliang114
- isAoneHostFamily now uses the shared host normalizer so review remote matching and write routing judge Aone hosts consistently. ([#15934](https://github.com/QwenLM/qwen-code/pull/15934)) by @yiliang114
- fix(vscode): gate the companion vitest worker cap on the shared pool ([#15940](https://github.com/QwenLM/qwen-code/pull/15940)) by @yiliang114
- Peer-controller registry writers now wait up to 8s for a contended lock and can take over a crashed holder's lock without losing writes. ([#15992](https://github.com/QwenLM/qwen-code/pull/15992)) by @wenshao
- The CLI now requests consent for native extension commands before direct installation in OpenTUI; replacement or unmount cancels pending requests. ([#15947](https://github.com/QwenLM/qwen-code/pull/15947)) by @chiga0
- Fixes managed-agent cancellation, Maven embedding, Hosted fault testing, and SDK stream-idle recovery so verification flows behave reliably. ([#15927](https://github.com/QwenLM/qwen-code/pull/15927)) by @doudouOUC
- Makes each /verify round publish and update only its own status comment instead of overwriting other verification comments. ([#15988](https://github.com/QwenLM/qwen-code/pull/15988)) by @wenshao
- Fixes deep-verification reports so the verdict line stays a plain paragraph and the published comment is verified against the intended body. ([#16002](https://github.com/QwenLM/qwen-code/pull/16002)) by @wenshao
- Adds the missing development proxy for autofix-pr routes so the PR watches page reaches the daemon. ([#16004](https://github.com/QwenLM/qwen-code/pull/16004)) by @wenshao
- Updates MCP client and core to 2.4.0 to drop pre-bundled fast-uri 3.1.0 and improve dependency auditability. ([#15925](https://github.com/QwenLM/qwen-code/pull/15925)) by @yiliang114
- Uses the automatic GitHub job token for release publish checkout, reducing authentication failures while keeping PAT for branch push and release creation. ([#15730](https://github.com/QwenLM/qwen-code/pull/15730)) by @qwen-code-dev-bot
- Adds isolation so /verify-pr mutation matrix runs in its own tree and never on live measured cells. ([#15999](https://github.com/QwenLM/qwen-code/pull/15999)) by @wenshao
- Fixes /verify-pr PR badge binding when a flag is glued directly to the PR number, such as 15979--publish. ([#15989](https://github.com/QwenLM/qwen-code/pull/15989)) by @wenshao
- Extends built-in reasoning effort to DeepSeek-V4 and new Qwen prefixes while keeping explicit overrides. ([#15987](https://github.com/QwenLM/qwen-code/pull/15987)) by @wenshao
- Reports a registry that keeps changing during a write as PeerControllerError with code registry-changed and a retry message. ([#16007](https://github.com/QwenLM/qwen-code/pull/16007)) by @wenshao

#### Performance

- Release builds now reuse verified native audio prebuilds from matching successful main releases to skip redundant native builds. ([#15854](https://github.com/QwenLM/qwen-code/pull/15854)) by @yiliang114

#### Documentation

- Managed agent upgrade docs now state that SIGKILL skips cleanup and leaves a temporary upgrade directory that operators should remove. ([#15878](https://github.com/QwenLM/qwen-code/pull/15878)) by @wenshao
- Updated CI documentation to match the actual qwen-autofix job timeout and worst-case budget values. ([#15914](https://github.com/QwenLM/qwen-code/pull/15914)) by @yiliang114
- Adds a bilingual Managed Agent server configuration reference generated from server metadata to keep it current. ([#15939](https://github.com/QwenLM/qwen-code/pull/15939)) by @wenshao
- Adds a bilingual Managed Agent design document with a structure review and staged refactor proposal. ([#15942](https://github.com/QwenLM/qwen-code/pull/15942)) by @wenshao
- Reorganizes the bilingual Managed Agent deployment guide into three tiers for first-time deployments. ([#15944](https://github.com/QwenLM/qwen-code/pull/15944)) by @wenshao
- Adds documentation proposing scheduled /autofix-pr --in-place rounds that report findings and require explicit approval before editing. ([#15960](https://github.com/QwenLM/qwen-code/pull/15960)) by @wenshao
- Updates Managed Agent server docs to link setting tables to the generated configuration reference instead of duplicating settings. ([#15965](https://github.com/QwenLM/qwen-code/pull/15965)) by @wenshao
- Clarifies artifacts.read-timeout documentation to qualify storage stall behavior and retain the per-row lease note. ([#15980](https://github.com/QwenLM/qwen-code/pull/15980)) by @wenshao
- Managed-agent docs now note that private CSI sessions record no committed tool receipts and correct lease wording for artifacts.enabled. ([#16000](https://github.com/QwenLM/qwen-code/pull/16000)) by @wenshao
- Updates managed-agent documentation to describe extracted collaborators and reconciliation prerequisites without changing behavior. ([#16012](https://github.com/QwenLM/qwen-code/pull/16012)) by @wenshao
- Documents the ManagedAgentStore setter investigation and its Spring injection findings. ([#16014](https://github.com/QwenLM/qwen-code/pull/16014)) by @wenshao

#### Internal Changes

- Updates Web Shell smoke tests to use the renamed Add workspace dialog and Workspaces sidebar label. ([#15860](https://github.com/QwenLM/qwen-code/pull/15860)) by @wenshao
- Adds a regression gate for managed-agent failover that verifies recovery when a replacement host loses its first takeover-load reply. ([#15857](https://github.com/QwenLM/qwen-code/pull/15857)) by @wenshao
- Managed public items, transcripts, recent history, and export now use bounded current-message paging instead of persisted snapshots. ([#15870](https://github.com/QwenLM/qwen-code/pull/15870)) by @doudouOUC
- Hosted fault tests now use Managed JDBC stores so identity handling matches production and avoids false test failures. ([#15882](https://github.com/QwenLM/qwen-code/pull/15882)) by @yiliang114
- Web shell test setup now selects the retained radio via keyboard focus and Space, making Generated UI retention checks more stable. ([#15896](https://github.com/QwenLM/qwen-code/pull/15896)) by @yiliang114
- Hosted recovery and transcript fixtures now follow current cancellation, cleanup, and transcript-event contracts for more reliable managed recovery tests. ([#15899](https://github.com/QwenLM/qwen-code/pull/15899)) by @yiliang114
- Web shell recovery tests now include transcript coverage and temporary storage routing so recovered sessions show confirmed answers and latest requests. ([#15883](https://github.com/QwenLM/qwen-code/pull/15883)) by @yiliang114
- Improved managed-agent test reliability by retrying expected 503 projection-pending reads during coordinator restart checks. ([#15910](https://github.com/QwenLM/qwen-code/pull/15910)) by @yiliang114
- Managed tests now count cancellation takeovers only after successful HTTP acceptance while recording all load attempts. ([#15912](https://github.com/QwenLM/qwen-code/pull/15912)) by @yiliang114
- Managed Agent Server is now organized into Maven modules while remaining a single executable service. ([#15871](https://github.com/QwenLM/qwen-code/pull/15871)) by @doudouOUC
- Managed crash-recovery validation now treats targeted cleanup loads as non-resuming recovery while still requiring cancellation takeover. ([#15926](https://github.com/QwenLM/qwen-code/pull/15926)) by @yiliang114
- Adds a failover test verifying Managed Agent recovery when a generation crashes before committing assistant output. ([#15881](https://github.com/QwenLM/qwen-code/pull/15881)) by @wenshao
- Managed Agent session creation now uses a single SessionCreationCommand and fails closed when workspace creation is unsupported. ([#15955](https://github.com/QwenLM/qwen-code/pull/15955)) by @wenshao
- Adds an E2E fault test ensuring Managed Agent recovers correctly when Harness crashes between sibling approvals. ([#15945](https://github.com/QwenLM/qwen-code/pull/15945)) by @wenshao
- Restores classifier-driven web-shell smoke routing to self-hosted ARM64 for admitted runs, with ubuntu-latest fallback for fork PRs. ([#15961](https://github.com/QwenLM/qwen-code/pull/15961)) by @yiliang114
- Adds test evidence and documentation pins for the A3 original-plan count and corrects related prose without changing production behavior. ([#15977](https://github.com/QwenLM/qwen-code/pull/15977)) by @wenshao
- Splits AgentStateStore into six role interfaces so managed-agent components can depend on narrower session-state contracts without behavior changes. ([#15962](https://github.com/QwenLM/qwen-code/pull/15962)) by @wenshao
- Tightens CI checks so the Runtime Broker fault gate only relies on Hosted process setup steps that cannot be skipped or ignored after failure. ([#15964](https://github.com/QwenLM/qwen-code/pull/15964)) by @wenshao
- Adds a CI fault scenario that crashes the managed-agent harness after earlier tool rounds to verify recovery of round, cost, and token state. ([#15981](https://github.com/QwenLM/qwen-code/pull/15981)) by @wenshao
- Adds tests confirming Aliyun OSS tool-publication object open operations retry transient service errors and client timeouts before succeeding. ([#15983](https://github.com/QwenLM/qwen-code/pull/15983)) by @wenshao
- Refactors Runtime Broker by extracting the UNKNOWN-execution lookup cooldown into a dedicated component without changing behavior. ([#15986](https://github.com/QwenLM/qwen-code/pull/15986)) by @wenshao
- Routes the Lint & Static lane to self-hosted ECS runners for all pull requests, including forks, while preserving timeout and override controls. ([#15974](https://github.com/QwenLM/qwen-code/pull/15974)) by @yiliang114
- Fixes Hosted attachment and harness-client lookups for decorated HarnessConnector beans by resolving the underlying connector state. ([#15984](https://github.com/QwenLM/qwen-code/pull/15984)) by @wenshao
- qwen review drive now builds its not-started unavailable report from one factory, keeping zero values and notes unchanged. ([#15943](https://github.com/QwenLM/qwen-code/pull/15943)) by @yiliang114
- Managed-agent recovery tests now verify B2 replacement attempt and stream identities, blanked retracted prefixes, and the live SSE view. ([#15993](https://github.com/QwenLM/qwen-code/pull/15993)) by @wenshao
- The review-salvage replay test now derives the supersede kill-dir prefix from the workflow text, preventing the stub glob from drifting. ([#15963](https://github.com/QwenLM/qwen-code/pull/15963)) by @yiliang114
- Refactors managed-agent runtime hold inventory handling without changing user-visible behavior. ([#15997](https://github.com/QwenLM/qwen-code/pull/15997)) by @wenshao
- Adds tests pinning private CSI receipt guards and applies a follow-up managed-agent design correction. ([#16011](https://github.com/QwenLM/qwen-code/pull/16011)) by @wenshao
- Adds tests covering managed-agent lapsed-lease ledger writes and result-store wiring, with no direct user-facing change. ([#16018](https://github.com/QwenLM/qwen-code/pull/16018)) by @wenshao

### New Contributors

- @indexGin made their first contribution in [#12560](https://github.com/QwenLM/qwen-code/pull/12560)
- @tneemo made their first contribution in [#15687](https://github.com/QwenLM/qwen-code/pull/15687)
- @ifan855 made their first contribution in [#13272](https://github.com/QwenLM/qwen-code/pull/13272)

**Full Changelog**: https://github.com/QwenLM/qwen-code/compare/v0.26.4...v0.26.5

## [0.26.4](https://github.com/QwenLM/qwen-code/releases/tag/v0.26.4) - 2026-10-29

### Highlights

_See the complete change list below._

### Breaking Changes

No known breaking changes.

### Complete Change List

#### Features

- feat(generated-ui): follow the host theme in generated views ([#15798](https://github.com/QwenLM/qwen-code/pull/15798)) by @qqqys
- feat(ci): bound autofix takeover with a round budget ([#15388](https://github.com/QwenLM/qwen-code/pull/15388)) by @wenshao
- feat(verify-pr): make "re-verify after update" a follow-up trigger ([#15816](https://github.com/QwenLM/qwen-code/pull/15816)) by @wenshao
- feat(extensions): support unscoped npm installation and updates ([#15781](https://github.com/QwenLM/qwen-code/pull/15781)) by @callmeYe
- feat(web-shell): move no-workspace sessions beside workspaces ([#15319](https://github.com/QwenLM/qwen-code/pull/15319)) by @deggs7
- feat(managed): add independent worktrees for main sessions ([#15745](https://github.com/QwenLM/qwen-code/pull/15745)) by @doudouOUC
- feat(web-shell): allow embedding hosts to pick workspace directories ([#15296](https://github.com/QwenLM/qwen-code/pull/15296)) by @jkxiao
- feat(generated-ui): localize and reshape the card frame ([#15803](https://github.com/QwenLM/qwen-code/pull/15803)) by @qqqys
- feat(web-shell): show model timing inline in Token Usage ([#15774](https://github.com/QwenLM/qwen-code/pull/15774)) by @qqqys
- feat(cli): raise workspace skill install limits ([#15030](https://github.com/QwenLM/qwen-code/pull/15030)) by @callmeYe
- feat(dws): configure quoted replies by conversation type ([#15019](https://github.com/QwenLM/qwen-code/pull/15019)) by @qqqys
- feat(web-shell): present Generated UI cards as interactive views ([#15831](https://github.com/QwenLM/qwen-code/pull/15831)) by @qqqys
- feat(autofix-pr): root watches at the session worktree under the daemon ([#15817](https://github.com/QwenLM/qwen-code/pull/15817)) by @wenshao
- feat(managed-agent): add a phased upgrade command to the reference distribution ([#15792](https://github.com/QwenLM/qwen-code/pull/15792)) by @wenshao
- feat(desktop): extend the PATH of the daemon the Desktop spawns on macOS ([#15190](https://github.com/QwenLM/qwen-code/pull/15190)) by @4ekuct25
- feat(verify-pr): stamp model, CLI and skill version on published reports ([#15838](https://github.com/QwenLM/qwen-code/pull/15838)) by @wenshao
- feat(cua): enable default cursor and live macOS PiP ([#15669](https://github.com/QwenLM/qwen-code/pull/15669)) by @LaZzyMan
- feat(generated-ui): offer interactive views when users want to adjust values ([#15846](https://github.com/QwenLM/qwen-code/pull/15846)) by @qqqys
- feat(acp): run the stop point of fresh prompts on the client's chain ([#15695](https://github.com/QwenLM/qwen-code/pull/15695)) by @qqqys

#### Bug Fixes

- fix(config): report controls that were silently dropped ([#15794](https://github.com/QwenLM/qwen-code/pull/15794)) by @yiliang114
- fix(cli): probe ICU before the UI import so an ICU-less Node fails loud ([#11753](https://github.com/QwenLM/qwen-code/pull/11753)) by @he-yufeng
- fix(core): keep reasoning and function_call items adjacent through Responses cleanup ([#11684](https://github.com/QwenLM/qwen-code/pull/11684)) by @he-yufeng
- fix(cli): carry branch points through the session load replay ([#13814](https://github.com/QwenLM/qwen-code/pull/13814)) by @he-yufeng
- fix(web-shell): pause requests offline and recover automatically ([#14980](https://github.com/QwenLM/qwen-code/pull/14980)) by @ytahdn
- fix(cli): map held pidfile lock and identity refusals to one stderr line ([#15818](https://github.com/QwenLM/qwen-code/pull/15818)) by @yiliang114
- fix(release): unblock Managed runtime 0.26.3 backfill ([#15825](https://github.com/QwenLM/qwen-code/pull/15825)) by @yiliang114
- fix(cli): prevent provider menu overlap in short terminals ([#15807](https://github.com/QwenLM/qwen-code/pull/15807)) by @yiliang114
- fix(core): infer DeepSeek Flash effort on Alibaba proxies ([#15828](https://github.com/QwenLM/qwen-code/pull/15828)) by @callmeYe
- fix(ci): exempt surefire-bound IT classes from the failsafe roster ([#15830](https://github.com/QwenLM/qwen-code/pull/15830)) by @yiliang114
- fix(managed-agent): retry owed Hosted cleanup after its generation dies ([#15824](https://github.com/QwenLM/qwen-code/pull/15824)) by @wenshao
- fix(verify-pr): bind reports to their round snapshot ([#15746](https://github.com/QwenLM/qwen-code/pull/15746)) by @jianyx1
- fix(web-shell): standardize workspace and session display copy ([#15315](https://github.com/QwenLM/qwen-code/pull/15315)) by @deggs7
- fix(web-shell): list and open standalone sessions in the Session Overview ([#13679](https://github.com/QwenLM/qwen-code/pull/13679)) by @4ekuct25
- fix(cli): limit provider updates to the models served to the stored key ([#15230](https://github.com/QwenLM/qwen-code/pull/15230)) by @qqqys
- fix(cli): return clean status for confirmed OpenTUI keyboard quits ([#15723](https://github.com/QwenLM/qwen-code/pull/15723)) by @chiga0
- fix(web-shell): preserve model names after selection ([#15841](https://github.com/QwenLM/qwen-code/pull/15841)) by @callmeYe
- fix(acp): keep setCoreValue resolving when the output-language write fails ([#15848](https://github.com/QwenLM/qwen-code/pull/15848)) by @yiliang114

#### Performance

- perf(web-templates): reclaim 92 KB of the HTML export renderer bundle ([#15778](https://github.com/QwenLM/qwen-code/pull/15778)) by @yiliang114
- perf(managed): Bound activation renewal journal growth ([#15813](https://github.com/QwenLM/qwen-code/pull/15813)) by @doudouOUC

#### Documentation

- docs(managed): cite the shared-Session queue decision in the gate design ([#15797](https://github.com/QwenLM/qwen-code/pull/15797)) by @wenshao

#### Internal Changes

- test(managed-agent): pin HostedProcessLiveness.running on every host ([#15791](https://github.com/QwenLM/qwen-code/pull/15791)) by @wenshao
- test: settle the two loaded-host waits from #15593 ([#15639](https://github.com/QwenLM/qwen-code/pull/15639)) by @2SinceJuly
- test(core,cli): stop flat 30s budgets shadowing the raised ECS timeout ceiling ([#15801](https://github.com/QwenLM/qwen-code/pull/15801)) by @yiliang114
- test(managed-agent): qualify test fixtures onto the managed JdbcTemplate ([#15809](https://github.com/QwenLM/qwen-code/pull/15809)) by @yiliang114
- ci(java): remove MariaDB full integration lane ([#15827](https://github.com/QwenLM/qwen-code/pull/15827)) by @doudouOUC
- test(managed-agent): bind the full-application suites to the managed beans ([#15802](https://github.com/QwenLM/qwen-code/pull/15802)) by @yiliang114
- test(managed-agent): verify journal constraint rollback across databases ([#15842](https://github.com/QwenLM/qwen-code/pull/15842)) by @yiliang114

### New Contributors

- @2SinceJuly made their first contribution in [#15639](https://github.com/QwenLM/qwen-code/pull/15639)
- @jianyx1 made their first contribution in [#15746](https://github.com/QwenLM/qwen-code/pull/15746)

**Full Changelog**: https://github.com/QwenLM/qwen-code/compare/v0.26.3...v0.26.4

## [0.26.3](https://github.com/QwenLM/qwen-code/releases/tag/v0.26.3) - 2026-10-28

### Highlights

- Generated UI cards keep inputs and state across navigation and split views, show live views after initial calculation, and appear only for clients that can render MCP Apps. ([#15611](https://github.com/QwenLM/qwen-code/pull/15611), [#15787](https://github.com/QwenLM/qwen-code/pull/15787), [#15720](https://github.com/QwenLM/qwen-code/pull/15720), [#15790](https://github.com/QwenLM/qwen-code/pull/15790))
- Persistent session Workflow mode can be enabled with --workflow-mode on, /workflows mode on, SDK, or ACP, and workflow switches now reach the CLI sandbox. ([#15422](https://github.com/QwenLM/qwen-code/pull/15422), [#15743](https://github.com/QwenLM/qwen-code/pull/15743))
- Tool results shrink to remaining headroom before auto-compaction, and qwen-latest-series- or qwen4 aliases are detected with 1M-token context windows. ([#13599](https://github.com/QwenLM/qwen-code/pull/13599), [#15758](https://github.com/QwenLM/qwen-code/pull/15758), [#15762](https://github.com/QwenLM/qwen-code/pull/15762))
- Valid XML tool calls are recovered when parameters quote other call markup, malformed blocks are isolated, and quoted examples are not dispatched. ([#13579](https://github.com/QwenLM/qwen-code/pull/13579))
- ACP and daemon clients keep rewind identity consistent across retries, cancellations, checkpoints, recordings, and notifications, while SDK frames preserve subagent identity. ([#15441](https://github.com/QwenLM/qwen-code/pull/15441), [#15657](https://github.com/QwenLM/qwen-code/pull/15657))
- /autofix-pr start stops when the PR head branch has unpushed commits or uncommitted changes, preventing the watch from overwriting unseen work. ([#15736](https://github.com/QwenLM/qwen-code/pull/15736))

### Breaking Changes

No known breaking changes.

### Complete Change List

#### Features

- feat(memory): opt-in extraction cadence after a no-op run ([#13571](https://github.com/QwenLM/qwen-code/pull/13571)) by @yiliang114
- Shrinks tool results to remaining headroom before auto-compaction, respecting explicit truncation settings and protected content to reduce unnecessary compaction. ([#13599](https://github.com/QwenLM/qwen-code/pull/13599)) by @yiliang114
- Keeps eligible Generated UI cards alive across history navigation, session switching, and split-view changes in the same page, preserving inputs, controls, and runtime state. ([#15611](https://github.com/QwenLM/qwen-code/pull/15611)) by @qqqys
- Adds persistent session Workflow mode through --workflow-mode on, /workflows mode on, SDK, and ACP controls, with saved mode shown in Ink and OpenTUI. ([#15422](https://github.com/QwenLM/qwen-code/pull/15422)) by @qqqys
- Adds opt-in composerVariant simple to Web Shell, providing a compact input with a limited add menu and shared editor, attachments, and session actions. ([#15663](https://github.com/QwenLM/qwen-code/pull/15663)) by @samuelhsin
- /autofix-pr start now stops if the PR head branch has unpushed commits or uncommitted changes, preventing the watch from overwriting unseen work. ([#15736](https://github.com/QwenLM/qwen-code/pull/15736)) by @wenshao
- Adds administrator-driven reclamation and reuse of idle resident CSI Workspaces with cleanup verification and atomic release. ([#15729](https://github.com/QwenLM/qwen-code/pull/15729)) by @doudouOUC
- OpenTUI terminals now draw the Mods band above the prompt and run Mod ui.render hooks there, matching the Ink terminal experience. ([#15699](https://github.com/QwenLM/qwen-code/pull/15699)) by @qqqys
- ACP live frames, persisted replays, SDK normalization, and transcript reduction now preserve subagent identity for thoughts, messages, and tool frames. ([#15657](https://github.com/QwenLM/qwen-code/pull/15657)) by @yiliang114
- Archived conversations are now managed in Settings → Archived conversations in Web Shell, keeping archive groups, filters, and lifecycle actions. ([#15557](https://github.com/QwenLM/qwen-code/pull/15557)) by @deggs7
- Managed Agent can now be embedded opt-in in a Java host's JVM and Spring context, with dedicated connection pooling or a supplied DataSource. ([#15718](https://github.com/QwenLM/qwen-code/pull/15718)) by @yiliang114
- /verify-pr now supports a failures ledger and rejects findings or blocked verdicts unless failures are attributed to the PR. ([#15764](https://github.com/QwenLM/qwen-code/pull/15764)) by @wenshao
- Adds the qwen-managed-agent-admin launcher for running managed-agent offline maintenance commands by name, with help and unknown-command handling. ([#15772](https://github.com/QwenLM/qwen-code/pull/15772)) by @wenshao
- feat(generated-ui): check a view's initial calculation before display ([#15790](https://github.com/QwenLM/qwen-code/pull/15790)) by @qqqys

#### Bug Fixes

- Recovers valid XML tool calls when parameters quote other call markup, isolates malformed blocks, and prevents quoted examples from being dispatched. ([#13579](https://github.com/QwenLM/qwen-code/pull/13579)) by @yiliang114
- Carries rewind identity through ACP/daemon clients so retries, cancellations, checkpoint resolution, recording, and notifications stay consistent. ([#15441](https://github.com/QwenLM/qwen-code/pull/15441)) by @yiliang114
- Fixes release publishing checkout failures by using the run-scoped GitHub token for read-only checkout while keeping the bot PAT for write steps. ([#15728](https://github.com/QwenLM/qwen-code/pull/15728)) by @qwen-code-dev-bot
- Pins pull request CI retries to the head SHA from the triggering event so reruns test the intended commit. ([#15734](https://github.com/QwenLM/qwen-code/pull/15734)) by @yiliang114
- fix(cli): forward workflow switches into the CLI sandbox (#15740) ([#15743](https://github.com/QwenLM/qwen-code/pull/15743)) by @qwen-code-dev-bot
- Recognizes invite-only qwen-latest-series- model aliases as 1M-context models in the context-window detector. ([#15758](https://github.com/QwenLM/qwen-code/pull/15758)) by @wenshao
- Makes daemon-managed channels honor approvalMode even when no webhooks are configured, matching standalone startup. ([#15754](https://github.com/QwenLM/qwen-code/pull/15754)) by @qqqys
- Shows the exception class in managed-agent scan summaries for non-first row failures that have no message. ([#15725](https://github.com/QwenLM/qwen-code/pull/15725)) by @yiliang114
- Workspace Skill inventory queries now return a retained snapshot immediately and refresh in the background, while cold reads, deletion, and enablement wait for fresh data. ([#14890](https://github.com/QwenLM/qwen-code/pull/14890)) by @callmeYe
- qwen4 model identifiers are now sized with a 1,000,000-token context window by default when no upstream catalog entry defines them. ([#15762](https://github.com/QwenLM/qwen-code/pull/15762)) by @wenshao
- Acceptance tests now wait for the focused shell Tab byte to reach the child process before asserting exact input bytes, preventing flaky failures. ([#15763](https://github.com/QwenLM/qwen-code/pull/15763)) by @yiliang114
- Managed runtime distribution now publishes verified server artifacts to GitHub Releases and OSS without requiring Maven Central, keeping CLI downloads unchanged. ([#15782](https://github.com/QwenLM/qwen-code/pull/15782)) by @doudouOUC
- Generated UI is now offered only to sessions whose client can render MCP Apps, while unsupported clients receive a clear unsupported-client reason. ([#15720](https://github.com/QwenLM/qwen-code/pull/15720)) by @qqqys
- In Web Shell, live Generated UI cards now attach and show their interactive view immediately when tool results arrive instead of requiring reopen. ([#15787](https://github.com/QwenLM/qwen-code/pull/15787)) by @qqqys
- Desktop release preparation now resets Git metadata on self-hosted runners before checkout to avoid stale-workspace failures. ([#15761](https://github.com/QwenLM/qwen-code/pull/15761)) by @yiliang114

#### Documentation

- Documents managed-agent shared-Session queue behavior and advises giving slow-probed gated definitions their own Session. ([#15724](https://github.com/QwenLM/qwen-code/pull/15724)) by @yiliang114

#### Internal Changes

- Internal tests now compare git worktree prune dry-run results as an unordered set, making them insensitive to git output order. ([#15767](https://github.com/QwenLM/qwen-code/pull/15767)) by @yiliang114
- Managed snapshot pool test setup now allows a three-second database connection lease so schema creation on busy CI runners is less likely to fail. ([#15749](https://github.com/QwenLM/qwen-code/pull/15749)) by @yiliang114
- Installed npm and private Bun acceptance tests now run nightly and by manual dispatch instead of on every PR update, while source TUI PR behavior stays unchanged. ([#15719](https://github.com/QwenLM/qwen-code/pull/15719)) by @yiliang114
- Improved Managed Agent reliability testing by adding terminal recovery fault gates for failover scenarios. ([#15756](https://github.com/QwenLM/qwen-code/pull/15756)) by @wenshao
- Improved CLI test stability for review cleanup orphan-process handling by making process liveness deterministic. ([#15751](https://github.com/QwenLM/qwen-code/pull/15751)) by @yiliang114
- Hosted gates now use a shared zombie-aware liveness check, improving consistency when waiting for processes to stop. ([#15777](https://github.com/QwenLM/qwen-code/pull/15777)) by @wenshao

**Full Changelog**: https://github.com/QwenLM/qwen-code/compare/v0.26.2...v0.26.3

## [0.26.2](https://github.com/QwenLM/qwen-code/releases/tag/v0.26.2) - 2026-10-27

### Highlights

_See the complete change list below._

### Breaking Changes

- fix(managed-agent)!: simplify Web Shell controls and retire cwd submissions ([#15616](https://github.com/QwenLM/qwen-code/pull/15616)) by @doudouOUC

### Complete Change List

#### Features

- feat(managed): add session permission rules and Auto approval ([#15448](https://github.com/QwenLM/qwen-code/pull/15448)) by @doudouOUC
- feat(core): add an experimental shared agent loop and run headless on it ([#15369](https://github.com/QwenLM/qwen-code/pull/15369)) by @qqqys
- Adds X-DashScope-Source-Config to matching QwenCloud and Qianwen AI Platform requests to identify site and client, without changing authentication or retries. ([#15041](https://github.com/QwenLM/qwen-code/pull/15041)) by @yiliang114
- Resumed OpenTUI sessions now retain recorded text, images, tool results, and prompt identities, while rewind restores transcript, request, and draft. ([#15384](https://github.com/QwenLM/qwen-code/pull/15384)) by @chiga0
- OpenTUI now captures complete checkpoints at edit approvals and restores them safely, preserving conversation metadata and blocking stale or cancelled owners. ([#15389](https://github.com/QwenLM/qwen-code/pull/15389)) by @chiga0
- Adds automation.scanner-threads to run managed automation scanner rows on a dedicated pool and leases rows from claim time. ([#15442](https://github.com/QwenLM/qwen-code/pull/15442)) by @yiliang114
- Adds Continue analysis with current parameters so Generated UI users can review and send frozen parameters to the original session. ([#15333](https://github.com/QwenLM/qwen-code/pull/15333)) by @qqqys
- Adds an opt-in external-scratch Runtime provider that lets an operator-run HTTP service place Session workers while preserving attestation and recovery. ([#15261](https://github.com/QwenLM/qwen-code/pull/15261)) by @yiliang114
- Adds a prompt argument hint for /verify-pr so users can see the PR number and supported flags such as --publish and --watch. ([#15463](https://github.com/QwenLM/qwen-code/pull/15463)) by @wenshao
- Adds a durable queue for messages sent during a Managed Turn, allowing queued text and file references to be delivered, edited, withdrawn, or resumed safely. ([#15449](https://github.com/QwenLM/qwen-code/pull/15449)) by @doudouOUC
- Adds /autofix-pr status to list all watches in a clone and lets users resume a watch in a later session. ([#15510](https://github.com/QwenLM/qwen-code/pull/15510)) by @wenshao
- Adds a Git URL source to the Web Shell Add-workspace dialog so users can clone a repository and open it as a workspace in the browser. ([#15361](https://github.com/QwenLM/qwen-code/pull/15361)) by @wenshao
- Enables image and PDF delivery for managed runtime providers with a 768 KiB base64 media limit and a 896 KiB tool-result limit. ([#13606](https://github.com/QwenLM/qwen-code/pull/13606)) by @water-in-stone
- feat(managed-agent): give the Hosted Harness its Broker through the environment ([#15244](https://github.com/QwenLM/qwen-code/pull/15244)) by @wenshao
- Adds an operator endpoint to register immutable, idempotent EXTERNAL Workspace storage ownership with provider identity and tenant alias. ([#15516](https://github.com/QwenLM/qwen-code/pull/15516)) by @yiliang114
- UserPromptSubmit hooks no longer re-append byte-identical additionalContext within a session, avoiding duplicate context and keeping transcripts accurate. ([#14129](https://github.com/QwenLM/qwen-code/pull/14129)) by @yiliang114
- Mods can now observe turn.start and turn.complete events in headless and terminal runs, and use $.turn.abort to end a running turn. ([#15443](https://github.com/QwenLM/qwen-code/pull/15443)) by @qqqys
- Web Shell Settings now lets you list, add, and remove extra workspace directories, applying changes to live sessions and informing the model of new roots. ([#15393](https://github.com/QwenLM/qwen-code/pull/15393)) by @wenshao
- feat(autofix-pr): run the helpers through a tool, and let a confirmed watch's fixes run unattended ([#15548](https://github.com/QwenLM/qwen-code/pull/15548)) by @wenshao
- feat(managed-agent): let the bootstrap set the service account and MySQL up ([#15543](https://github.com/QwenLM/qwen-code/pull/15543)) by @wenshao
- feat(managed-agent): add pinned extension package management ([#15490](https://github.com/QwenLM/qwen-code/pull/15490)) by @doudouOUC
- feat(managed-agent): support Workspace file uploads ([#15586](https://github.com/QwenLM/qwen-code/pull/15586)) by @doudouOUC
- feat(core): Add durable terminal identity lookup ([#15566](https://github.com/QwenLM/qwen-code/pull/15566)) by @doudouOUC
- When experimental.unifiedAgentLoop is enabled, fresh ACP user prompts run their model round on the shared agent loop while ACP keeps its own tool-step handling. ([#15509](https://github.com/QwenLM/qwen-code/pull/15509)) by @qqqys
- The Mod runtime adds ui.render, $.ui.resolve, and $.ui.invalidate support, enabling render-site hooks and terminal element resolution before hosts draw UI. ([#15591](https://github.com/QwenLM/qwen-code/pull/15591)) by @qqqys
- feat(web-shell): add plain-text and Markdown reply copying ([#15345](https://github.com/QwenLM/qwen-code/pull/15345)) by @ytahdn
- feat(cli): connect OpenTUI voice input to the shared pipeline ([#15617](https://github.com/QwenLM/qwen-code/pull/15617)) by @chiga0
- feat(ci): canary-split the PR review model by PR number ([#15538](https://github.com/QwenLM/qwen-code/pull/15538)) by @yiliang114
- feat(daemon): add cached workspace artifact queries and batch removal ([#15594](https://github.com/QwenLM/qwen-code/pull/15594)) by @BZ-D
- feat(managed-agent): add native snapshots and HTTP recovery ([#15569](https://github.com/QwenLM/qwen-code/pull/15569)) by @doudouOUC
- feat(cli): admit Managed Runtime boot-v2 with external storage and publication surface in container mode ([#15522](https://github.com/QwenLM/qwen-code/pull/15522)) by @yiliang114
- feat(tools): let an explicitly configured search backend name its host ([#15638](https://github.com/QwenLM/qwen-code/pull/15638)) by @yiliang114
- feat(cli): align OpenTUI foreground shell controls with Ink ([#15642](https://github.com/QwenLM/qwen-code/pull/15642)) by @chiga0
- feat(acp): run the tool batches of fresh prompts on the shared agent loop ([#15627](https://github.com/QwenLM/qwen-code/pull/15627)) by @qqqys
- feat(serve): allow secondary sessions to cd within their workspace ([#15323](https://github.com/QwenLM/qwen-code/pull/15323)) by @rockybot2026
- feat(mods): draw the band above the prompt in the Ink terminal ([#15619](https://github.com/QwenLM/qwen-code/pull/15619)) by @qqqys
- feat(autofix-pr): run an unattended watch's fix agent in the background ([#15578](https://github.com/QwenLM/qwen-code/pull/15578)) by @wenshao
- feat(core): add local managed journal snapshot recovery ([#15626](https://github.com/QwenLM/qwen-code/pull/15626)) by @doudouOUC
- feat(verify-pr): add a local preflight and a verdict check ([#15614](https://github.com/QwenLM/qwen-code/pull/15614)) by @wenshao
- feat(web-shell): show /autofix-pr watches and stop them from the Web Shell ([#15668](https://github.com/QwenLM/qwen-code/pull/15668)) by @wenshao
- feat(mods): compile JSX in .tsx and .jsx Mod modules ([#15624](https://github.com/QwenLM/qwen-code/pull/15624)) by @qqqys
- feat(cli): bind the PR named by a /verify-pr prompt ([#15625](https://github.com/QwenLM/qwen-code/pull/15625)) by @wenshao
- feat(cli): complete OpenTUI extension discovery and source management ([#15671](https://github.com/QwenLM/qwen-code/pull/15671)) by @chiga0
- feat(managed-agent): add the external-workspace provisioning prerequisite (#15512) ([#15654](https://github.com/QwenLM/qwen-code/pull/15654)) by @yiliang114
- feat(web-shell): nest derived sessions under their parent in the sidebar ([#15714](https://github.com/QwenLM/qwen-code/pull/15714)) by @wenshao
- feat(web-shell): name new sessions from the first prompt ([#15689](https://github.com/QwenLM/qwen-code/pull/15689)) by @wenshao
- feat(managed-agent): check Harness compatibility, leftover workers and a live service in preflight ([#15564](https://github.com/QwenLM/qwen-code/pull/15564)) by @wenshao
- feat(web-shell): stream BTW answers with reconnect and scroll following ([#15709](https://github.com/QwenLM/qwen-code/pull/15709)) by @ytahdn
- feat(cli): run only the tests related to the diff in review build-test ([#15547](https://github.com/QwenLM/qwen-code/pull/15547)) by @wenshao

#### Bug Fixes

- fix(cli): harden serve token resolution against project env injection ([#15228](https://github.com/QwenLM/qwen-code/pull/15228)) by @yiliang114
- fix(cli): align OpenTUI cancellation and retry with Ink ([#15283](https://github.com/QwenLM/qwen-code/pull/15283)) by @chiga0
- test(managed-agent): assert web_fetch in the Hosted workspace gate fixture ([#15451](https://github.com/QwenLM/qwen-code/pull/15451)) by @yiliang114
- fix(vscode): leave edit mode after a refused edit ([#15439](https://github.com/QwenLM/qwen-code/pull/15439)) by @yiliang114
- fix(rewind): resolve legacy turns by source identity ([#13737](https://github.com/QwenLM/qwen-code/pull/13737)) by @yiliang114
- Retires registered Linux zombie workers before startup waits, preventing a 30-second delay and returning a prompt terminal conflict instead. ([#15459](https://github.com/QwenLM/qwen-code/pull/15459)) by @doudouOUC
- Preserves arrival order of direct-mode stream-json startup messages so pipelined client requests execute and return results in the intended order. ([#15378](https://github.com/QwenLM/qwen-code/pull/15378)) by @yiliang114
- Restores managed-agent module and CLI build lanes by correcting the schema inventory column total after new permission-rule columns were added. ([#15455](https://github.com/QwenLM/qwen-code/pull/15455)) by @yiliang114
- Makes the team-lead Hosted MySQL integration boot retry when the harness loses its reserved port, reducing flaky test timeouts. ([#15224](https://github.com/QwenLM/qwen-code/pull/15224)) by @qwen-code-dev-bot
- CLI checkpoint restores now preserve ownership, Read permissions, and prompt history so cold resume and later rewind behave consistently. ([#15386](https://github.com/QwenLM/qwen-code/pull/15386)) by @chiga0
- Eligible npm sessions using OpenTUI now run on private Bun 1.4.4 while preserving Node for npm subprocesses and existing encrypted settings. ([#15387](https://github.com/QwenLM/qwen-code/pull/15387)) by @chiga0
- The main CI failure reporter now files issues even when a newer main run is still pending, adding a provisional note instead of dropping the failure. ([#15471](https://github.com/QwenLM/qwen-code/pull/15471)) by @yiliang114
- Web Shell permission-rule declarations are now self-contained so package publishing no longer fails on unresolvable core-module imports. ([#15501](https://github.com/QwenLM/qwen-code/pull/15501)) by @yiliang114
- CLI preserves OpenTUI clipboard source attribution and collapsed large pastes during draft recovery, queue restoration, cancellation, and recall. ([#15396](https://github.com/QwenLM/qwen-code/pull/15396)) by @chiga0
- Hosted MySQL test isolation preserves the original table-truncation error when foreign-key restore also fails. ([#15505](https://github.com/QwenLM/qwen-code/pull/15505)) by @yiliang114
- CLI cost estimates no longer double-count reasoning tokens for OpenAI Chat Completions, OpenAI Responses, and Qwen OAuth usage. ([#15464](https://github.com/QwenLM/qwen-code/pull/15464)) by @yiliang114
- Release automation limits release-note summary requests to three concurrent waves, keeps result order, and refreshes release PRs from main before automated approvals. ([#15500](https://github.com/QwenLM/qwen-code/pull/15500)) by @yiliang114
- Managed Web Shell prevents duplicate message composers and keeps drafts stable during Session polling or permission-rule rerenders. ([#15496](https://github.com/QwenLM/qwen-code/pull/15496)) by @doudouOUC
- On Linux, Web Shell no longer shows the native directory Browse button when the X11 display is unreachable. ([#15434](https://github.com/QwenLM/qwen-code/pull/15434)) by @yiliang114
- Raises timeout budgets for the standalone Node/Bun regression suite on the release pool and cleans up outdated exemptions. ([#15102](https://github.com/QwenLM/qwen-code/pull/15102)) by @qwen-code-dev-bot
- Refuses to start pull-request autofix watch from a checkout that cannot run it and reports the required working directory. ([#15506](https://github.com/QwenLM/qwen-code/pull/15506)) by @wenshao
- Simplifies Web Shell status display when loading phrases are hidden and improves status text contrast. ([#15423](https://github.com/QwenLM/qwen-code/pull/15423)) by @deggs7
- Keeps incremental lint history fetching lightweight and surfaces fallback as a CI warning and step summary. ([#15511](https://github.com/QwenLM/qwen-code/pull/15511)) by @yiliang114
- Gives eligible main push SHAs separate CI concurrency groups so independent main validations are not displaced by newer pending runs. ([#15508](https://github.com/QwenLM/qwen-code/pull/15508)) by @yiliang114
- Authenticates managed-runtime OSS preflight checks so release publishing can verify existing artifacts and avoid failed uploads. ([#15504](https://github.com/QwenLM/qwen-code/pull/15504)) by @yiliang114
- Runs the self-hosted SDK Java test suite before taking the host lock to reduce timeouts and lock contention in CI. ([#15254](https://github.com/QwenLM/qwen-code/pull/15254)) by @qwen-code-dev-bot
- Prevents the main CI failure tracker from filing issues for post-merge PR reruns that do not reflect the merged tree. ([#15250](https://github.com/QwenLM/qwen-code/pull/15250)) by @qwen-code-dev-bot
- Hides unavailable Managed background tools so Background Shell and Monitor appear only when the session can run them. ([#15497](https://github.com/QwenLM/qwen-code/pull/15497)) by @doudouOUC
- Fixes a managed-agent shutdown error caused by lifecycle renewal scheduling. ([#15231](https://github.com/QwenLM/qwen-code/pull/15231)) by @qwen-code-dev-bot
- Unblocks independent same-tenant resident workspaces blocked by an unreclaimed binding and fixes hosted file tool admission. ([#15457](https://github.com/QwenLM/qwen-code/pull/15457)) by @doudouOUC
- In Web Shell standalone sessions, Language: UI is now a user setting, so changing it no longer fails with workspace-scope errors. ([#15521](https://github.com/QwenLM/qwen-code/pull/15521)) by @wenshao
- Failed queued automatic memory extraction now logs a debug warning instead of causing an unhandled rejection. ([#15338](https://github.com/QwenLM/qwen-code/pull/15338)) by @wenshao
- Credential-free release preparation jobs now run on shared ECS runners in the official repository, with existing fallbacks preserved. ([#15517](https://github.com/QwenLM/qwen-code/pull/15517)) by @yiliang114
- Headless CLI retries now show a retry classification on stderr, making transport failures and restart reasons easier to diagnose. ([#15515](https://github.com/QwenLM/qwen-code/pull/15515)) by @yiliang114
- In Web Shell, /autofix-pr watches now persist as durable tasks, so they survive idle session reclamation and appear in Scheduled tasks. ([#15523](https://github.com/QwenLM/qwen-code/pull/15523)) by @wenshao
- Deletes a turn's memory catalog snapshot record when the turn is removed, preventing orphaned snapshots while preserving catalog continuity. ([#15540](https://github.com/QwenLM/qwen-code/pull/15540)) by @yiliang114
- Fixes ARM64 CI lane pricing so self-hosted lanes get correct ceilings: lint 45 to 90 minutes and no-AK integration 30 to 60 minutes. ([#15529](https://github.com/QwenLM/qwen-code/pull/15529)) by @yiliang114
- Hosted sessions now persist Todo and project committed task lists, showing them in Managed WebShell so later turns use the latest state. ([#15155](https://github.com/QwenLM/qwen-code/pull/15155)) by @yiliang114
- Incremental lint CI now deepens history until the merge base is provable, reducing unnecessary full-repository scans on long-lived pull requests. ([#15525](https://github.com/QwenLM/qwen-code/pull/15525)) by @yiliang114
- Incremental Prettier checks now group files by the nearest configuration directory, so formatting rules and ignores apply correctly across touched paths. ([#15531](https://github.com/QwenLM/qwen-code/pull/15531)) by @yiliang114
- Kubernetes Harness pool now passes qwen serve the managed runtime broker URL and token environment pair, with clearer errors for missing, invalid, or non-HTTPS Broker URLs. ([#15394](https://github.com/QwenLM/qwen-code/pull/15394)) by @wenshao
- The tui-parity Check TUI impact gate now runs on the persistent ECS pool for trusted PRs, while untrusted fork PRs stay on GitHub-hosted runners. ([#15561](https://github.com/QwenLM/qwen-code/pull/15561)) by @yiliang114
- UserPromptSubmit hook context is no longer duplicated on the next turn after automatic compaction, and compression checkpoints are protected from later rescue mutations. ([#15575](https://github.com/QwenLM/qwen-code/pull/15575)) by @yiliang114
- The Mod runtime now targets Claude Code 2.1.310, accepts tool.check answers with setting fields, and reports that version from $.session.version(). ([#15560](https://github.com/QwenLM/qwen-code/pull/15560)) by @qqqys
- UserPromptSubmit hook context remains deduplicated after memory catalog snapshots or added message parts, preventing repeated hook context copies in CLI requests. ([#15556](https://github.com/QwenLM/qwen-code/pull/15556)) by @yiliang114
- fix(ci): resolve the pool's Maven dependencies through a domestic mirror ([#15610](https://github.com/QwenLM/qwen-code/pull/15610)) by @yiliang114
- fix(ci): stop failing the Maven bootstrap on a rate-limited pool egress ([#15539](https://github.com/QwenLM/qwen-code/pull/15539)) by @yiliang114
- fix(managed-agent): retry read-only attestation after EOF ([#15608](https://github.com/QwenLM/qwen-code/pull/15608)) by @doudouOUC
- fix(ci): resolve libfaketime for the host architecture ([#15609](https://github.com/QwenLM/qwen-code/pull/15609)) by @yiliang114
- fix(ci): bound setup-java on the pool and fall back to the tool cache ([#15605](https://github.com/QwenLM/qwen-code/pull/15605)) by @yiliang114
- fix(web-shell): match cancellation duration to turn summary ([#15615](https://github.com/QwenLM/qwen-code/pull/15615)) by @ytahdn
- fix(web-shell): hide turn navigation without sufficient gutters ([#15604](https://github.com/QwenLM/qwen-code/pull/15604)) by @ytahdn
- fix(core): stop warning about a placeholder in the attribution header ([#15636](https://github.com/QwenLM/qwen-code/pull/15636)) by @yiliang114
- fix(ci): resolve the pool's Maven dependencies from the intranet mirror ([#15641](https://github.com/QwenLM/qwen-code/pull/15641)) by @yiliang114
- fix: preserve interleaved reasoning in TUI and Chat replay ([#15621](https://github.com/QwenLM/qwen-code/pull/15621)) by @DragonnZhang
- fix(cli): preserve previews and verify installed OpenTUI distribution ([#15655](https://github.com/QwenLM/qwen-code/pull/15655)) by @chiga0
- fix(ci): Isolate Managed runtime release test classes ([#15676](https://github.com/QwenLM/qwen-code/pull/15676)) by @doudouOUC
- fix(ci): deepen until the lint scope's own acceptance holds ([#15644](https://github.com/QwenLM/qwen-code/pull/15644)) by @yiliang114
- fix(release): extend standalone runtime download retries ([#15673](https://github.com/QwenLM/qwen-code/pull/15673)) by @qwen-code-dev-bot
- fix(ci): preserve setup-java JDKs during pool fallback ([#15623](https://github.com/QwenLM/qwen-code/pull/15623)) by @yiliang114
- fix(ci): keep the sdk-java cache write-back on a failed suite ([#15555](https://github.com/QwenLM/qwen-code/pull/15555)) by @wenshao
- fix(serve): Fix Hosted local state and foreground Shell validation ([#15670](https://github.com/QwenLM/qwen-code/pull/15670)) by @doudouOUC
- fix(release): close the failure issue once a re-run passes ([#15711](https://github.com/QwenLM/qwen-code/pull/15711)) by @yiliang114
- fix(ci): refresh the stale ci.yml workflow-size baseline ([#15717](https://github.com/QwenLM/qwen-code/pull/15717)) by @wenshao
- fix(web-shell): keep session rename responsive ([#15688](https://github.com/QwenLM/qwen-code/pull/15688)) by @wenshao
- fix(cli): preserve OpenTUI extension update state ([#15716](https://github.com/QwenLM/qwen-code/pull/15716)) by @chiga0
- fix(ci): Preserve canonical artifacts across job retries ([#15713](https://github.com/QwenLM/qwen-code/pull/15713)) by @doudouOUC

#### Performance

- Runs web-shell and standalone tests concurrently with the main CLI test suite to shorten required Linux CI time. ([#15438](https://github.com/QwenLM/qwen-code/pull/15438)) by @wenshao
- Keeps unchanged legacy memory catalog snapshots stable in history to improve DashScope cache reuse, resume, and retry behavior. ([#15246](https://github.com/QwenLM/qwen-code/pull/15246)) by @yiliang114

#### Documentation

- Updates scheduled-task gate examples so copied first-run commands include required repository and PR options. ([#15452](https://github.com/QwenLM/qwen-code/pull/15452)) by @sxl-lucky7
- docs(design): external Hosted Workspace profile (phase 2) ([#15520](https://github.com/QwenLM/qwen-code/pull/15520)) by @yiliang114
- docs(managed): describe gate scanner capacity under the row pool ([#15571](https://github.com/QwenLM/qwen-code/pull/15571)) by @wenshao
- docs: clarify usage statistics across authentication methods ([#15554](https://github.com/QwenLM/qwen-code/pull/15554)) by @sxl-lucky7
- docs(qwencloud): document the forced attribution header and pin the admission split ([#15633](https://github.com/QwenLM/qwen-code/pull/15633)) by @yiliang114

#### Internal Changes

- test(cli): cover remaining Managed Workspace activation refusals ([#15460](https://github.com/QwenLM/qwen-code/pull/15460)) by @doudouOUC
- Corrects the managed-agent CSI inventory column count so test suites pass after permission-rule columns were added. ([#15469](https://github.com/QwenLM/qwen-code/pull/15469)) by @yiliang114
- test(ci): pin the disk-pressure collector revision and FULL_PAYLOAD run bodies ([#15475](https://github.com/QwenLM/qwen-code/pull/15475)) by @yiliang114
- Adds an integration test verifying the removeScratchDir retry budget removes busy scratch directories without logging cleanup warnings. ([#15488](https://github.com/QwenLM/qwen-code/pull/15488)) by @yiliang114
- Tests now capture expected disk-full log output so real CI disk-full failures are easier to distinguish from deliberate test errors. ([#8549](https://github.com/QwenLM/qwen-code/pull/8549)) by @EthDing
- Managed Agent tests now wait for a dead worker to become unusable before checking lease identity reuse or reconciling its loss. ([#15503](https://github.com/QwenLM/qwen-code/pull/15503)) by @yiliang114
- SDK Java CI retains Surefire and Failsafe failure reports and preserves original SQL causes in channel ownership race tests. ([#14910](https://github.com/QwenLM/qwen-code/pull/14910)) by @Aling33
- Adds CI regression coverage to keep JUnit report paths where CI collects them. ([#15502](https://github.com/QwenLM/qwen-code/pull/15502)) by @barry166
- Applies the slow-host policy to hosted approval test waits so slow runners get longer approval-test timeouts. ([#15183](https://github.com/QwenLM/qwen-code/pull/15183)) by @qwen-code-dev-bot
- Adjusts hosted approval test waits based on runner load policies to improve CI reliability on slower hosts. ([#15101](https://github.com/QwenLM/qwen-code/pull/15101)) by @qwen-code-dev-bot
- Adds automated checks for memory recovery and hard-rescue catalog accounting to prevent regressions. ([#15535](https://github.com/QwenLM/qwen-code/pull/15535)) by @yiliang114
- Adds automated checks for managed-agent row pool fan-out and corrects design documentation on shutdown and task limits. ([#15528](https://github.com/QwenLM/qwen-code/pull/15528)) by @yiliang114
- Adds a repeatable Harness Kubernetes qualification workflow for deploying, verifying, and exercising shared pools. ([#15519](https://github.com/QwenLM/qwen-code/pull/15519)) by @doudouOUC
- test(cli): pin the lifecycle-protocol refusal on the load route ([#15536](https://github.com/QwenLM/qwen-code/pull/15536)) by @yiliang114
- Adds tests verifying the lint --setup guard installs only required linters and installs nothing when no lane is selected. ([#15533](https://github.com/QwenLM/qwen-code/pull/15533)) by @yiliang114
- Consolidates catalog visibility rules so curated history reads consistently hide catalog snapshots when legacy memory is suppressed. ([#15534](https://github.com/QwenLM/qwen-code/pull/15534)) by @yiliang114
- Centralizes QwenCloud MaaS host list usage for telemetry classification and DashScope admission to keep host handling consistent. ([#15532](https://github.com/QwenLM/qwen-code/pull/15532)) by @yiliang114
- Hosted harness tests now use longer adaptive wait budgets for interrupted-model checks, reducing flaky timeouts without changing asserted behavior. ([#15551](https://github.com/QwenLM/qwen-code/pull/15551)) by @yiliang114
- test(managed-agent): align S1 acceptance fixtures with runtime contracts ([#15585](https://github.com/QwenLM/qwen-code/pull/15585)) by @doudouOUC
- Managed Agent workspace upload admission tests now use valid binary upload parameters and upload-status queries, and expect precise not-found errors for unknown uploads. ([#15588](https://github.com/QwenLM/qwen-code/pull/15588)) by @doudouOUC
- test(runtime-broker): build the extension-profile fixture paths portably ([#15598](https://github.com/QwenLM/qwen-code/pull/15598)) by @yiliang114
- test(cli): budget the skill-recovery poll through the settle policy ([#15589](https://github.com/QwenLM/qwen-code/pull/15589)) by @yiliang114
- test(lint): pin the .gitignore grouping arm and the batch stride ([#15640](https://github.com/QwenLM/qwen-code/pull/15640)) by @yiliang114
- Pin unknown sed long options ([#15223](https://github.com/QwenLM/qwen-code/pull/15223)) by @waybarrios
- ci: run every suite but CLI and core in the side test lane ([#15570](https://github.com/QwenLM/qwen-code/pull/15570)) by @wenshao
- test(cli): read xn-- hosts by the running URL parser in the Broker URL fixture ([#15544](https://github.com/QwenLM/qwen-code/pull/15544)) by @wenshao
- test(integration): widen the ready-prompt budget on GitHub-hosted macOS x64 ([#15692](https://github.com/QwenLM/qwen-code/pull/15692)) by @yiliang114
- chore(goal): remove an unused evidence helper and stale /goal hook comments ([#15693](https://github.com/QwenLM/qwen-code/pull/15693)) by @qqqys
- test(web-shell): raise the 200-record history-viewport smoke budget to 300s ([#15656](https://github.com/QwenLM/qwen-code/pull/15656)) by @yiliang114
- refactor(managed-agent): close the scanner row-pool residues (#15527) ([#15632](https://github.com/QwenLM/qwen-code/pull/15632)) by @yiliang114
- test(managed-agent): initialize the snapshot pool connection synchronously ([#15715](https://github.com/QwenLM/qwen-code/pull/15715)) by @doudouOUC
- test(cli): close the deferred review Suggestions from #15625 ([#15710](https://github.com/QwenLM/qwen-code/pull/15710)) by @wenshao

### New Contributors

- @sxl-lucky7 made their first contribution in [#15452](https://github.com/QwenLM/qwen-code/pull/15452)
- @EthDing made their first contribution in [#8549](https://github.com/QwenLM/qwen-code/pull/8549)
- @Aling33 made their first contribution in [#14910](https://github.com/QwenLM/qwen-code/pull/14910)

**Full Changelog**: https://github.com/QwenLM/qwen-code/compare/v0.26.1...v0.26.2

## [0.26.1](https://github.com/QwenLM/qwen-code/releases/tag/v0.26.1) - 2026-10-24

### Highlights

_See the complete change list below._

### Breaking Changes

- fix(qqbot)!: restore per-group session isolation under thread scope ([#13882](https://github.com/QwenLM/qwen-code/pull/13882)) by @Eric-GoodBoy-Tech

### Complete Change List

#### Features

- Adds opt-in daemon token persistence: qwen daemon start --save-token stores the bearer token in an owner-only file, qwen daemon token manages it, and daemon stop removes it. ([#15023](https://github.com/QwenLM/qwen-code/pull/15023)) by @wenshao
- Adds idle-only manual context compression for Workspace-bound Managed Sessions via public API and the WebShell context-usage popover, preserving audit history. ([#15104](https://github.com/QwenLM/qwen-code/pull/15104)) by @doudouOUC
- Aligns OpenTUI input, editing, drafts, and /statusline behavior with Ink, adding configurable status lines and more predictable completion, queue, and cancel handling. ([#14964](https://github.com/QwenLM/qwen-code/pull/14964)) by @chiga0
- feat(shell): remind the model to record files a command writes ([#15055](https://github.com/QwenLM/qwen-code/pull/15055)) by @zjgzx1988
- Managed Workspace recovery now waits for durable settlement before continuing, shows recovery reasons and valid actions in WebShell, and gates message sending. ([#15131](https://github.com/QwenLM/qwen-code/pull/15131)) by @doudouOUC
- Embedding hosts can now show unavailable models as disabled rows in the composer picker, with hover or focus hints and optional host-provided actions. ([#15015](https://github.com/QwenLM/qwen-code/pull/15015)) by @callmeYe
- feat(managed-agent): Add session lifecycle UI and reading exports ([#15100](https://github.com/QwenLM/qwen-code/pull/15100)) by @doudouOUC
- feat(generated-ui): expose interaction outcomes and applied parameter snapshots ([#15004](https://github.com/QwenLM/qwen-code/pull/15004)) by @qqqys
- feat(managed-agent): expose durable capacity observations ([#15162](https://github.com/QwenLM/qwen-code/pull/15162)) by @yiliang114
- Pages Managed checkpoint history, adds durable model API error codes, and shows running indicators in Managed sidebar rows for clearer session feedback. ([#15170](https://github.com/QwenLM/qwen-code/pull/15170)) by @doudouOUC
- feat(core): gate scheduled tasks on a shell command run outside the model ([#15069](https://github.com/QwenLM/qwen-code/pull/15069)) by @wenshao
- Session lists now support case-insensitive title filtering before pagination, with archive filtering and a WebShell title search box. ([#15157](https://github.com/QwenLM/qwen-code/pull/15157)) by @yiliang114
- feat(managed-agent): read the Harness credentials from one file ([#15063](https://github.com/QwenLM/qwen-code/pull/15063)) by @wenshao
- feat(managed-agent): manage MCP servers without recreating sessions ([#15119](https://github.com/QwenLM/qwen-code/pull/15119)) by @doudouOUC
- feat(cli): align OpenTUI Vim, history and live output with Ink ([#15067](https://github.com/QwenLM/qwen-code/pull/15067)) by @chiga0
- feat(managed-agent): Enable public subagent delegation by default ([#15171](https://github.com/QwenLM/qwen-code/pull/15171)) by @doudouOUC
- feat(managed-agent): Start daemon and Managed locally with one command ([#14928](https://github.com/QwenLM/qwen-code/pull/14928)) by @doudouOUC
- feat(cli): ship private Bun and preserve interpreter boundaries ([#14959](https://github.com/QwenLM/qwen-code/pull/14959)) by @chiga0
- feat(mods): skip hooks for Claude Code events this runtime does not run ([#15273](https://github.com/QwenLM/qwen-code/pull/15273)) by @qqqys
- feat(mods): send a Mod's own tool.check ask to the user ([#15306](https://github.com/QwenLM/qwen-code/pull/15306)) by @qqqys
- feat(serve): carry a scheduled-task gate through the daemon and Web Shell ([#15211](https://github.com/QwenLM/qwen-code/pull/15211)) by @wenshao
- feat(ci): switchable Linux runner fleet (hosted/arm64) via LINUX_RUNNER_FLEET variable + dispatch option ([#15329](https://github.com/QwenLM/qwen-code/pull/15329)) by @yiliang114
- feat(serve): bind reviewed PR when a /review prompt is admitted ([#15207](https://github.com/QwenLM/qwen-code/pull/15207)) by @wenshao
- feat(cli): add a capability parity matrix against the Managed Agent path ([#15085](https://github.com/QwenLM/qwen-code/pull/15085)) by @wenshao
- feat(managed-agent): Enable unified Shell session lifecycle ([#15330](https://github.com/QwenLM/qwen-code/pull/15330)) by @doudouOUC
- feat(managed): gate managed automations on a Runtime probe run before the claim ([#15218](https://github.com/QwenLM/qwen-code/pull/15218)) by @wenshao
- feat(web-shell): let users reorder sidebar workspaces ([#15360](https://github.com/QwenLM/qwen-code/pull/15360)) by @wenshao
- feat(managed-agent): Add web_fetch to Workspace Sessions ([#15313](https://github.com/QwenLM/qwen-code/pull/15313)) by @doudouOUC
- feat(cli): add the PR watch probes behind the scheduled-task gate ([#15057](https://github.com/QwenLM/qwen-code/pull/15057)) by @qqqys
- feat(managed-agent): Add a shared Harness pool for Kubernetes ([#15255](https://github.com/QwenLM/qwen-code/pull/15255)) by @doudouOUC
- feat(verify-pr): configure the assets host and branch once ([#15377](https://github.com/QwenLM/qwen-code/pull/15377)) by @wenshao
- feat(web-shell): expose model output language in settings panel ([#15363](https://github.com/QwenLM/qwen-code/pull/15363)) by @wenshao
- feat(serve): give managed workspace sessions todo_write (#15076) ([#15089](https://github.com/QwenLM/qwen-code/pull/15089)) by @wenshao
- feat(serve): persist max-sessions in settings.json ([#15419](https://github.com/QwenLM/qwen-code/pull/15419)) by @wenshao
- feat(web-shell): add unified recent sessions sidebar ([#14904](https://github.com/QwenLM/qwen-code/pull/14904)) by @deggs7
- feat(mods): read session facts and the clock ([#15348](https://github.com/QwenLM/qwen-code/pull/15348)) by @qqqys
- feat(verify-pr): add a watch mode backed by the PR probe gate ([#15409](https://github.com/QwenLM/qwen-code/pull/15409)) by @wenshao
- feat(memory): add scoped external import jobs for CLI and HTTP ([#14281](https://github.com/QwenLM/qwen-code/pull/14281)) by @callmeYe
- feat(ci): fail fast when a pool host drifts off the font baseline ([#15410](https://github.com/QwenLM/qwen-code/pull/15410)) by @yiliang114
- feat(cli): attach a terminal to daemon sessions ([#15209](https://github.com/QwenLM/qwen-code/pull/15209)) by @wenshao
- feat(cli): add the /autofix-pr reaction layer: guarded push, sync, replies, re-runs and the skill ([#15385](https://github.com/QwenLM/qwen-code/pull/15385)) by @wenshao

#### Bug Fixes

- Release tarball checks now verify execute bits for every spawned vendored binary, including the Landlock runner, preventing silent permission regressions. ([#15008](https://github.com/QwenLM/qwen-code/pull/15008)) by @yiliang114
- Fixes an issue where directory changes could make a completed session appear interrupted, while keeping real pending prompts and tool calls recoverable. ([#15012](https://github.com/QwenLM/qwen-code/pull/15012)) by @ytahdn
- Fixes CI by enrolling OpenTUI parity integration tests in the no-AK lane so required test selection passes. ([#15142](https://github.com/QwenLM/qwen-code/pull/15142)) by @yiliang114
- Fixes a core TypeScript build failure by removing a duplicate import in a chat test, with no product behavior change. ([#15146](https://github.com/QwenLM/qwen-code/pull/15146)) by @ytahdn
- Gives fast Java CI jobs priority for SDK Java host-lock tickets while preventing starvation of full-tier jobs. ([#15035](https://github.com/QwenLM/qwen-code/pull/15035)) by @qwen-code-dev-bot
- Workflow agent subagent IDs now include the Workflow tool call ID when available, helping Web Shell link subagents to the call that started them. ([#15145](https://github.com/QwenLM/qwen-code/pull/15145)) by @qqqys
- Official DeepSeek support now uses deepseek-flash, accepts images for that exact model, and aligns effort mapping with DeepSeek's API. ([#15164](https://github.com/QwenLM/qwen-code/pull/15164)) by @qqqys
- The lint lane failure dump now reports swap alongside RAM and falls back to df -h when df -T is unavailable, improving resource diagnostics. ([#15095](https://github.com/QwenLM/qwen-code/pull/15095)) by @yiliang114
- The MariaDB lane now writes back only Maven artifacts fetched in that job and raises its timeout ceiling from 200 to 280 minutes. ([#15064](https://github.com/QwenLM/qwen-code/pull/15064)) by @yiliang114
- fix(web-shell): show actionable skill installation errors ([#15013](https://github.com/QwenLM/qwen-code/pull/15013)) by @callmeYe
- fix(web-shell): reduce table menu opening latency ([#15179](https://github.com/QwenLM/qwen-code/pull/15179)) by @ytahdn
- Restores a MariaDB integration leg in CI so the non-Hosted integration tests run against MariaDB 10.11.18 and MySQL 8.4. ([#15003](https://github.com/QwenLM/qwen-code/pull/15003)) by @yiliang114
- Aligns managed-checkpoint budgets, improves resource publication error details, and detects recovery-blocked Harness sessions even when heartbeats continue. ([#15094](https://github.com/QwenLM/qwen-code/pull/15094)) by @doudouOUC
- Updates Alibaba ModelStudio Token Plan models and thinking controls, adding deepseek-v4.1-flash variants and glm-5.3 while removing unavailable entries. ([#15184](https://github.com/QwenLM/qwen-code/pull/15184)) by @qqqys
- Refreshes the Alibaba ModelStudio Standard preset, enables model discovery, removes unavailable models, and adds deepseek-v4.1-flash and glm-5.3. ([#15189](https://github.com/QwenLM/qwen-code/pull/15189)) by @qqqys
- Anthropic global prompt-cache scope is now opt-in on every base URL, keeping per-session caching by default. ([#15053](https://github.com/QwenLM/qwen-code/pull/15053)) by @yiliang114
- Improves CI reliability by limiting the sdk-java host lock to Maven cache write-back and extending the integration timeout. ([#15128](https://github.com/QwenLM/qwen-code/pull/15128)) by @qwen-code-dev-bot
- fix(mods): exclude native waits from root execution budget ([#14986](https://github.com/QwenLM/qwen-code/pull/14986)) by @qqqys
- fix(core): cap MiniMax-M2.5 output at the DashScope endpoint limit ([#15210](https://github.com/QwenLM/qwen-code/pull/15210)) by @qqqys
- fix(serve): fall back to an available Local Control port ([#12352](https://github.com/QwenLM/qwen-code/pull/12352)) by @Sumire-no-kai
- fix(core): stop sed simulation from misreading backslashes in brackets ([#13557](https://github.com/QwenLM/qwen-code/pull/13557)) by @MohammedAlkindi
- test(managed-agent): poll ToolTurn producers instead of waiting on onExit() ([#15065](https://github.com/QwenLM/qwen-code/pull/15065)) by @wenshao
- fix(cli): recover from hosted send_message encoding limits ([#14726](https://github.com/QwenLM/qwen-code/pull/14726)) by @water-in-stone
- fix(web-shell): preserve composer draft attachments across views ([#15025](https://github.com/QwenLM/qwen-code/pull/15025)) by @ytahdn
- fix(cli): reject malformed hosted shell Unicode before admission ([#13678](https://github.com/QwenLM/qwen-code/pull/13678)) by @water-in-stone
- fix(web-shell): prevent artifact card overlap on narrow screens ([#15300](https://github.com/QwenLM/qwen-code/pull/15300)) by @ytahdn
- fix(managed-agent): refuse `;` comments in the Harness credentials file ([#15236](https://github.com/QwenLM/qwen-code/pull/15236)) by @wenshao
- fix(managed-agent): drop removed publication constructor argument ([#15314](https://github.com/QwenLM/qwen-code/pull/15314)) by @qwen-code-dev-bot
- fix(ci): reuse open workflow failure issues ([#15256](https://github.com/QwenLM/qwen-code/pull/15256)) by @yiliang114
- fix(ci): gate the Windows Hosted suite on a successful install ([#15290](https://github.com/QwenLM/qwen-code/pull/15290)) by @qwen-code-dev-bot
- fix(web-shell): preserve draft attachments through refresh and allocation ([#15303](https://github.com/QwenLM/qwen-code/pull/15303)) by @ytahdn
- fix(core): bind session PRs when gh is outside PATH ([#15212](https://github.com/QwenLM/qwen-code/pull/15212)) by @wenshao
- fix(acp): stop blanking replay App html that cannot reclaim bytes ([#15279](https://github.com/QwenLM/qwen-code/pull/15279)) by @yiliang114
- fix(ci): refuse a partial jobs page list before reporting ([#15174](https://github.com/QwenLM/qwen-code/pull/15174)) by @wenshao
- fix(web-shell): honor loading phrase visibility setting ([#15337](https://github.com/QwenLM/qwen-code/pull/15337)) by @ytahdn
- fix(web-shell): Align Managed sidebar with daemon navigation ([#15331](https://github.com/QwenLM/qwen-code/pull/15331)) by @doudouOUC
- fix(mods): refuse values nested too deeply to cross the Mod boundary ([#15317](https://github.com/QwenLM/qwen-code/pull/15317)) by @qqqys
- fix(ci): install linters on linux/arm64 runners ([#15350](https://github.com/QwenLM/qwen-code/pull/15350)) by @wenshao
- fix(cli): kill a timed-out review command's process tree ([#15352](https://github.com/QwenLM/qwen-code/pull/15352)) by @wenshao
- fix(managed-agent): resume collection blockers at their own clearing instant ([#15195](https://github.com/QwenLM/qwen-code/pull/15195)) by @wenshao
- fix(cli): drop the removed V2 tool lists from the parity test ([#15362](https://github.com/QwenLM/qwen-code/pull/15362)) by @wenshao
- test(web-shell): cover reopened session details focus handoff ([#15351](https://github.com/QwenLM/qwen-code/pull/15351)) by @Jun516
- fix(release): skip cua-sdk publish dry-run when the version is already on npm ([#15355](https://github.com/QwenLM/qwen-code/pull/15355)) by @yiliang114
- fix(ci): annotate the temp short-alias guard's failing branches ([#15366](https://github.com/QwenLM/qwen-code/pull/15366)) by @yiliang114
- fix(ci): stabilize TUI attachment wait and allow full acceptance run ([#15372](https://github.com/QwenLM/qwen-code/pull/15372)) by @yiliang114
- test(core): give the paged-outcomes turn a CI-sized timeout ([#15374](https://github.com/QwenLM/qwen-code/pull/15374)) by @yiliang114
- fix(ci): route web shell smoke to ARM64 independently ([#15364](https://github.com/QwenLM/qwen-code/pull/15364)) by @yiliang114
- fix(node-repl): let the kernel exit promptly on shutdown ([#15160](https://github.com/QwenLM/qwen-code/pull/15160)) by @wenshao
- fix(ci): pin and cache the standalone runtime archives ([#15159](https://github.com/QwenLM/qwen-code/pull/15159)) by @wenshao
- fix(cli): install the reaping traps before the review command starts ([#15367](https://github.com/QwenLM/qwen-code/pull/15367)) by @wenshao
- fix(cli): keep reaping a review command's tree on a busy machine and under old bash ([#15375](https://github.com/QwenLM/qwen-code/pull/15375)) by @wenshao
- fix(ci): file new main CI failure signatures as their own issues ([#15405](https://github.com/QwenLM/qwen-code/pull/15405)) by @yiliang114
- fix(vscode): keep transcript selection alive during host-driven webview copy ([#15403](https://github.com/QwenLM/qwen-code/pull/15403)) by @yar3333
- fix(web-shell): move group creation into workspace menu ([#15320](https://github.com/QwenLM/qwen-code/pull/15320)) by @deggs7
- test(integration): give the skill-hook parity E2E the docker startup budget (#15226) ([#15237](https://github.com/QwenLM/qwen-code/pull/15237)) by @qwen-code-dev-bot
- fix(ci): raise the sdk-java test-lane lock wait above the longest hold ([#15257](https://github.com/QwenLM/qwen-code/pull/15257)) by @qwen-code-dev-bot
- fix(acp): refuse an edit whose arguments were cut off or arrived incomplete ([#15346](https://github.com/QwenLM/qwen-code/pull/15346)) by @qqqys
- fix(ci): skip stale main CI failure issues after main advances ([#15272](https://github.com/QwenLM/qwen-code/pull/15272)) by @qwen-code-dev-bot
- fix(cua): sign Windows UIAccess workers before publishing ([#12442](https://github.com/QwenLM/qwen-code/pull/12442)) by @yiliang114
- fix(cli): Replace synthesized tool-result placeholders with late real results ([#15308](https://github.com/QwenLM/qwen-code/pull/15308)) by @yiliang114
- fix(ci): skip the font baseline gate when the checkout predates it ([#15436](https://github.com/QwenLM/qwen-code/pull/15436)) by @yiliang114
- fix(cli): let review build-test reach the test phase on this monorepo ([#15332](https://github.com/QwenLM/qwen-code/pull/15332)) by @wenshao
- fix(core): count only well-formed snapshots toward the workflow retention cap ([#15391](https://github.com/QwenLM/qwen-code/pull/15391)) by @yiliang114

#### Performance

- Parallelizes MySQL and MariaDB integration tests, removes redundant validation work, and consolidates load scenarios to speed up CI. ([#15200](https://github.com/QwenLM/qwen-code/pull/15200)) by @doudouOUC
- perf(ci): scope PR lint and reuse static build outputs ([#15381](https://github.com/QwenLM/qwen-code/pull/15381)) by @yiliang114

#### Documentation

- Adds documentation for .agents/skills locations, the skills.directories setting, precedence, and reusing one skills folder with other agents. ([#15086](https://github.com/QwenLM/qwen-code/pull/15086)) by @shpaker
- Adds a bilingual design proposal for an opt-in Linux local-process confinement profile for Managed Agent, including qualification and fail-closed behavior. ([#15163](https://github.com/QwenLM/qwen-code/pull/15163)) by @yiliang114
- test(managed-agent): pin both worker launch paths to the env filter ([#15051](https://github.com/QwenLM/qwen-code/pull/15051)) by @wenshao
- test(managed-agent): align the FG12d reload comment with the lease expiry ([#15234](https://github.com/QwenLM/qwen-code/pull/15234)) by @wenshao
- docs(mods): propose the Claude Code compatibility baseline ([#15270](https://github.com/QwenLM/qwen-code/pull/15270)) by @qqqys
- docs(design): add the unified agent loop design ([#15343](https://github.com/QwenLM/qwen-code/pull/15343)) by @qqqys
- docs(verify-pr): add a --publish shorthand for maintainer rounds ([#15357](https://github.com/QwenLM/qwen-code/pull/15357)) by @wenshao
- docs(managed): document the PR watch probes as Managed automation gates ([#15420](https://github.com/QwenLM/qwen-code/pull/15420)) by @wenshao

#### Internal Changes

- Adds a test verifying that repeating a managed-agent cancel with the same idempotency key reuses the existing cancellation and starts no new work. ([#14997](https://github.com/QwenLM/qwen-code/pull/14997)) by @wenshao
- Internal test cleanup: shares the quote and camel helpers across managed-agent gate tests without changing behavior. ([#15047](https://github.com/QwenLM/qwen-code/pull/15047)) by @wenshao
- Updates Hosted fault gate tests to verify execution ownership, membership clearing, and scoped shutdown behavior. ([#15066](https://github.com/QwenLM/qwen-code/pull/15066)) by @doudouOUC
- Adds a CI guard ensuring every runnable integration test is selected by the no-AK gate or explicitly exempted, preventing accidental omissions. ([#14989](https://github.com/QwenLM/qwen-code/pull/14989)) by @zonemeen
- Improves internal CLI test reliability by resolving temporary Git fixture paths under symlinked directories. ([#15133](https://github.com/QwenLM/qwen-code/pull/15133)) by @wenshao
- test(managed-agent): refuse a second fire while the turn runs (FG11d) ([#14998](https://github.com/QwenLM/qwen-code/pull/14998)) by @wenshao
- Java SDK tests now mark body-less 404 responses as non-persistent so follow-up submissions use a fresh connection and avoid pooled connection failures. ([#15172](https://github.com/QwenLM/qwen-code/pull/15172)) by @qwen-code-dev-bot
- test(managed-agent): keep a sibling run alive past a cancel (FG11d) ([#14999](https://github.com/QwenLM/qwen-code/pull/14999)) by @wenshao
- test(core): pin that setTools writes the tool declarations ([#15118](https://github.com/QwenLM/qwen-code/pull/15118)) by @yiliang114
- test(managed-agent): pin durable recovery park acceptance ([#15154](https://github.com/QwenLM/qwen-code/pull/15154)) by @yiliang114
- Makes Hosted MCP fault test fixtures claim close operations atomically, preventing race conditions from interfering with intended fault scenarios. ([#15158](https://github.com/QwenLM/qwen-code/pull/15158)) by @yiliang114
- Adds a test ensuring the branch picker shows the Sets upstream on push hint when a branch has no upstream configured. ([#15073](https://github.com/QwenLM/qwen-code/pull/15073)) by @yiliang114
- Corrects the daemon E2E install warning and adds safeguards that keep Build, Bundle, and Java daemon E2E steps in the expected order. ([#14884](https://github.com/QwenLM/qwen-code/pull/14884)) by @qwen-code-dev-bot
- Adds a regression test ensuring the VS Code webview language attribute is HTML-escaped correctly. ([#10492](https://github.com/QwenLM/qwen-code/pull/10492)) by @CanReader
- Stabilizes the SDK Java idle-watchdog timing test without changing runtime watchdog behavior. ([#15103](https://github.com/QwenLM/qwen-code/pull/15103)) by @qwen-code-dev-bot
- test(managed-agent): keep the FG12d lifecycle cells' writer lease past the close window ([#15068](https://github.com/QwenLM/qwen-code/pull/15068)) by @wenshao
- test(managed-agent): pin the queue_one reachability (FG11d) ([#15187](https://github.com/QwenLM/qwen-code/pull/15187)) by @wenshao
- test(managed-agent): replace the Runtime MCP connection mid-stream (FG12e) ([#15198](https://github.com/QwenLM/qwen-code/pull/15198)) by @wenshao
- test(e2e): isolate permission-control suite from shared QWEN_HOME memory state ([#11401](https://github.com/QwenLM/qwen-code/pull/11401)) by @he-yufeng
- test(integration): give the resume gate E2E its CI startup budget (#15185) ([#15188](https://github.com/QwenLM/qwen-code/pull/15188)) by @qwen-code-dev-bot
- refactor(managed-agent): Remove pre-release compatibility paths ([#15263](https://github.com/QwenLM/qwen-code/pull/15263)) by @doudouOUC
- test(web-shell): pin which binding the session PR badge renders ([#15238](https://github.com/QwenLM/qwen-code/pull/15238)) by @wenshao
- test(managed-agent): fix ToolPublicationStore constructor call in HostedWorkspaceToolTurnIT ([#15305](https://github.com/QwenLM/qwen-code/pull/15305)) by @yiliang114
- test(managed-agent): share the Hosted gate attachment lookup ([#15295](https://github.com/QwenLM/qwen-code/pull/15295)) by @wenshao
- test(cli): cover workspace-scope aux model persistence in ModelDialog ([#15356](https://github.com/QwenLM/qwen-code/pull/15356)) by @yiliang114
- test(cli): stop assuming one build's CA loader and sleep semantics ([#15370](https://github.com/QwenLM/qwen-code/pull/15370)) by @yiliang114
- test(web-shell): pin running title cue spinner parity ([#15371](https://github.com/QwenLM/qwen-code/pull/15371)) by @Jun516
- test(web-shell): stop pinning hero header wrap in token usage min-width check ([#15399](https://github.com/QwenLM/qwen-code/pull/15399)) by @yiliang114
- test(web-shell): stop requiring the token-usage meta to wrap at min width ([#15400](https://github.com/QwenLM/qwen-code/pull/15400)) by @yiliang114
- test(web-shell): cross the hover-menu corridor with raw pointer moves ([#15404](https://github.com/QwenLM/qwen-code/pull/15404)) by @yiliang114
- ci: reduce redundant TUI parity runs and build scope ([#15383](https://github.com/QwenLM/qwen-code/pull/15383)) by @yiliang114
- refactor(web-shell): share the openable-PR filter with the details tooltip ([#15373](https://github.com/QwenLM/qwen-code/pull/15373)) by @wenshao
- test(scripts): pin newline-bearing takeover round seed bodies ([#15390](https://github.com/QwenLM/qwen-code/pull/15390)) by @yiliang114
- test(cli): widen held-expiry margins in the peer listing stale test ([#15413](https://github.com/QwenLM/qwen-code/pull/15413)) by @wenshao
- test(review): witness the unasserted halves of two Aone routing pins ([#15395](https://github.com/QwenLM/qwen-code/pull/15395)) by @yiliang114
- test(cli): pin the reaping shell's trap order and tighten its interrupt test ([#15415](https://github.com/QwenLM/qwen-code/pull/15415)) by @wenshao
- test(cli): poll the held-expiry assertions instead of sleeping ([#15417](https://github.com/QwenLM/qwen-code/pull/15417)) by @wenshao
- test(feishu): cover inbound file attachment lifecycle ([#13278](https://github.com/QwenLM/qwen-code/pull/13278)) by @jabrailkhalil
- test(managed-agent): retry the Hosted boot when a probed port is taken ([#15432](https://github.com/QwenLM/qwen-code/pull/15432)) by @yiliang114
- test(core): isolate outcomes-test retries from the dispatch gate ([#15429](https://github.com/QwenLM/qwen-code/pull/15429)) by @yiliang114
- test(runtime-broker): show what the rig saw when an execution wait times out ([#15437](https://github.com/QwenLM/qwen-code/pull/15437)) by @wenshao

**Full Changelog**: https://github.com/QwenLM/qwen-code/compare/v0.26.0...v0.26.1

## [0.26.0](https://github.com/QwenLM/qwen-code/releases/tag/v0.26.0) - 2026-10-21

### Highlights

_See the complete change list below._

### Breaking Changes

No known breaking changes.

### Complete Change List

#### Features

- feat(daemon): support session-targeted Skill and Extension refresh ([#14050](https://github.com/QwenLM/qwen-code/pull/14050)) by @callmeYe
- feat(runtime-broker): Session-create warm for Workspace-isolated bound Sessions ([#14599](https://github.com/QwenLM/qwen-code/pull/14599)) by @doudouOUC
- feat(managed-agent): ship a configuration template in the reference distribution ([#14631](https://github.com/QwenLM/qwen-code/pull/14631)) by @wenshao
- feat(serve): run private CSI file turns through Hosted Harness ([#14487](https://github.com/QwenLM/qwen-code/pull/14487)) by @doudouOUC
- feat(managed-agent): support local and SSH workspace file references ([#14639](https://github.com/QwenLM/qwen-code/pull/14639)) by @doudouOUC
- Adds a read-only --check preflight that prints PASS, WARN, FAIL, or SKIP for managed-agent deployment checks and exits nonzero on failure. ([#14632](https://github.com/QwenLM/qwen-code/pull/14632)) by @wenshao
- Lets a successor Hosted owner finish private CSI file turns that already have durable receipts, preserving tool responses and avoiding repeated file operations. ([#14523](https://github.com/QwenLM/qwen-code/pull/14523)) by @doudouOUC
- Managed Agent submissions now accept up to 8 MiB of attachment input, preserve large pending requests across refresh, and let users discard unrecoverable drafts. ([#14628](https://github.com/QwenLM/qwen-code/pull/14628)) by @doudouOUC
- Hosted Turn recovery now asks the Runtime Broker for execution evidence and treats unprovable outcomes as unknown instead of transient faults. ([#14669](https://github.com/QwenLM/qwen-code/pull/14669)) by @wenshao
- Adds systemd units and setup guidance for single-host managed-agent deployments so Runtime workers stay running when Broker restarts ([#14633](https://github.com/QwenLM/qwen-code/pull/14633)) by @wenshao
- Parks managed-agent turns with unknown Runtime outcomes for later rechecks instead of repeatedly retrying cancellation, keeping them active and avoiding false FAILED results ([#14681](https://github.com/QwenLM/qwen-code/pull/14681)) by @wenshao
- feat(artifacts): record files the agent creates or edits ([#14292](https://github.com/QwenLM/qwen-code/pull/14292)) by @zjgzx1988
- Adds a managed-agent credential bootstrap that generates required deployment tokens and writes protected configuration to simplify secure setup. ([#14634](https://github.com/QwenLM/qwen-code/pull/14634)) by @wenshao
- Completes private CSI cold recovery so settled file work can resume from saved results without repeating file effects or extra model requests. ([#14695](https://github.com/QwenLM/qwen-code/pull/14695)) by @doudouOUC
- Adds an optional Generated UI extension that renders model-generated HTML/CSS cards with bounded local JavaScript, letting users adjust inputs without another model turn. ([#14338](https://github.com/QwenLM/qwen-code/pull/14338)) by @qqqys
- feat(workflow): authorize daemon ancestor workflows ([#14646](https://github.com/QwenLM/qwen-code/pull/14646)) by @qqqys
- feat(web-shell): show per-model TTFT and output speed in Token Usage ([#14728](https://github.com/QwenLM/qwen-code/pull/14728)) by @qqqys
- feat(runtime): add original CSI application retirement ([#14698](https://github.com/QwenLM/qwen-code/pull/14698)) by @doudouOUC
- feat(telemetry): Record reasoning effort on LLM spans ([#14718](https://github.com/QwenLM/qwen-code/pull/14718)) by @zonemeen
- feat(serve): add local daemon discovery and control commands ([#14739](https://github.com/QwenLM/qwen-code/pull/14739)) by @wenshao
- feat(web-shell): Polish advanced table controls and copying ([#14707](https://github.com/QwenLM/qwen-code/pull/14707)) by @ytahdn
- feat(core): account tool result sizes from producer to injection ([#14545](https://github.com/QwenLM/qwen-code/pull/14545)) by @yiliang114
- feat(web-shell): add trajectory follow and pause controls (PR7B) ([#14723](https://github.com/QwenLM/qwen-code/pull/14723)) by @qqqys
- feat(web-shell): delete selected message groups from session history ([#14297](https://github.com/QwenLM/qwen-code/pull/14297)) by @ytahdn
- feat(core): honor preview budgets and make truncated previews recoverable ([#14546](https://github.com/QwenLM/qwen-code/pull/14546)) by @yiliang114
- feat(web-shell): Preview collapsed Home content on hover ([#14826](https://github.com/QwenLM/qwen-code/pull/14826)) by @ytahdn
- feat(web-shell): preview PDFs with the native browser viewer ([#14825](https://github.com/QwenLM/qwen-code/pull/14825)) by @ytahdn
- feat(web-shell): improve token usage hierarchy ([#14648](https://github.com/QwenLM/qwen-code/pull/14648)) by @ytahdn
- feat(mods): support tool middleware in interactive terminals ([#14565](https://github.com/QwenLM/qwen-code/pull/14565)) by @qqqys
- feat(web-shell): show background shell task runtime details ([#14831](https://github.com/QwenLM/qwen-code/pull/14831)) by @ytahdn
- feat(core): report why loop protection stopped a turn ([#14858](https://github.com/QwenLM/qwen-code/pull/14858)) by @qqqys
- feat(serve): add qwen daemon start ([#14869](https://github.com/QwenLM/qwen-code/pull/14869)) by @wenshao
- feat(channels): add WeCom application callback support ([#13976](https://github.com/QwenLM/qwen-code/pull/13976)) by @callmeYe
- feat(serve): add daemon status detail ([#14902](https://github.com/QwenLM/qwen-code/pull/14902)) by @wenshao
- feat(cli): expose experimental Mods in settings ([#14889](https://github.com/QwenLM/qwen-code/pull/14889)) by @qqqys
- feat(web-shell): preview DOCX files across file entry points ([#14868](https://github.com/QwenLM/qwen-code/pull/14868)) by @ytahdn
- feat(web-shell): refresh model catalogs from the model selector ([#14685](https://github.com/QwenLM/qwen-code/pull/14685)) by @callmeYe
- feat(serve): add daemon start --wait ([#14914](https://github.com/QwenLM/qwen-code/pull/14914)) by @wenshao
- feat(managed-agent): expose session MCP catalog in WebShell ([#14916](https://github.com/QwenLM/qwen-code/pull/14916)) by @doudouOUC
- feat(runtime): add explicit idle resident Workspace retirement ([#14765](https://github.com/QwenLM/qwen-code/pull/14765)) by @doudouOUC
- feat(web-shell): consolidate trajectory chrome into a summary bar and toolbar ([#14913](https://github.com/QwenLM/qwen-code/pull/14913)) by @qqqys
- feat(managed-agent): Support approval changes during a turn ([#14920](https://github.com/QwenLM/qwen-code/pull/14920)) by @doudouOUC
- feat(managed-agent): simplify existing local project onboarding ([#14970](https://github.com/QwenLM/qwen-code/pull/14970)) by @doudouOUC
- feat(generated-ui): bundle Generated UI behind an experimental flag ([#14888](https://github.com/QwenLM/qwen-code/pull/14888)) by @qqqys
- feat(web-shell): show model refresh as an icon beside search ([#14983](https://github.com/QwenLM/qwen-code/pull/14983)) by @callmeYe
- feat(managed-agent): import enabled skills at session creation ([#14930](https://github.com/QwenLM/qwen-code/pull/14930)) by @doudouOUC
- feat(serve): add daemon restart ([#14929](https://github.com/QwenLM/qwen-code/pull/14929)) by @wenshao
- feat(cua): streamline computer use and port native reliability fixes ([#14846](https://github.com/QwenLM/qwen-code/pull/14846)) by @LaZzyMan
- feat(web-shell): support managed session rename ([#14987](https://github.com/QwenLM/qwen-code/pull/14987)) by @doudouOUC
- feat(serve): add persisted workspace artifact library ([#14867](https://github.com/QwenLM/qwen-code/pull/14867)) by @BZ-D
- feat(workflow): add per-turn human-origin workflow hints ([#14876](https://github.com/QwenLM/qwen-code/pull/14876)) by @qqqys
- feat(web-shell): open trajectory record details as a drill-in or side panel ([#14984](https://github.com/QwenLM/qwen-code/pull/14984)) by @qqqys
- feat(core): add a real PTY backend for the Bun runtime ([#14046](https://github.com/QwenLM/qwen-code/pull/14046)) by @chiga0
- feat(managed-agent): allow concurrent sessions on shared workspace storage ([#15026](https://github.com/QwenLM/qwen-code/pull/15026)) by @doudouOUC
- feat(managed-agent): derive Session Store wiring on a single host ([#15005](https://github.com/QwenLM/qwen-code/pull/15005)) by @wenshao
- feat(serve): make paired Web Shell devices listable and revocable ([#15000](https://github.com/QwenLM/qwen-code/pull/15000)) by @yiliang114
- feat(core): add model.loopProtection and remind instead of stopping loops by default ([#15016](https://github.com/QwenLM/qwen-code/pull/15016)) by @qqqys
- feat(cli): paste clipboard text with Ctrl+V on Linux ([#14172](https://github.com/QwenLM/qwen-code/pull/14172)) by @qwen-code-dev-bot
- feat(web-shell): unify daemon and managed workspace navigation ([#15061](https://github.com/QwenLM/qwen-code/pull/15061)) by @doudouOUC

#### Bug Fixes

- fix(managed-agent): bound initial publication guard waits ([#14563](https://github.com/QwenLM/qwen-code/pull/14563)) by @yiliang114
- test(cli): retry ENOTEMPTY in hosted harness teardowns ([#14636](https://github.com/QwenLM/qwen-code/pull/14636)) by @ZedingZhang
- Automatically recovers public Sessions with committed, unconsumed inputs after managed-agent writer loss so pending wakes are replayed instead of dropped. ([#14603](https://github.com/QwenLM/qwen-code/pull/14603)) by @doudouOUC
- Session creation and worktree reset via the daemon HTTP API now use the daemon's session budget deadline, preventing in-progress initialization from timing out too early. ([#14588](https://github.com/QwenLM/qwen-code/pull/14588)) by @yiliang114
- On POSIX, Hosted stdio MCP servers now run in their own process group with supervised shutdown, improving cleanup; Windows behavior is unchanged. ([#14640](https://github.com/QwenLM/qwen-code/pull/14640)) by @wenshao
- Hosted Session journals now recover after a lapsed writer lease, applying committed entries once and retrying missing ones instead of failing. ([#14570](https://github.com/QwenLM/qwen-code/pull/14570)) by @wenshao
- Hosted PostToolUse, PostToolUseFailure, and PostToolBatch hooks now report the tool input left by PreToolUse, excluding refused or invalid replacements. ([#14650](https://github.com/QwenLM/qwen-code/pull/14650)) by @qqqys
- fix(ci): repair Java gates and report failures on PRs ([#14522](https://github.com/QwenLM/qwen-code/pull/14522)) by @yiliang114
- Hosted sessions now continue recovered child-result and monitor notification turns after a crash instead of waiting for new input. ([#14679](https://github.com/QwenLM/qwen-code/pull/14679)) by @doudouOUC
- Raises Playwright wait limits for web-shell smoke tests from 10 to 20 seconds to reduce false failures on busy shared CI hosts ([#14643](https://github.com/QwenLM/qwen-code/pull/14643)) by @yiliang114
- Fixes managed-agent tool cards so expanding a settled ReadFile or Shell card loads saved arguments, output, and errors ([#14604](https://github.com/QwenLM/qwen-code/pull/14604)) by @doudouOUC
- Preserves keyboard focus in the web-shell trajectory panel when recent execution views are removed or evicted ([#14641](https://github.com/QwenLM/qwen-code/pull/14641)) by @qqqys
- fix(cli): reconcile managed recovery failure reasons ([#14567](https://github.com/QwenLM/qwen-code/pull/14567)) by @yiliang114
- fix(hooks): reap a Hook command unit when its worker dies (#14502) ([#14675](https://github.com/QwenLM/qwen-code/pull/14675)) by @wenshao
- fix(config): let a Managed host restore its own session ([#14688](https://github.com/QwenLM/qwen-code/pull/14688)) by @wenshao
- Widens interactive E2E wait budgets for saved workflow slash-command completion replies to 120 seconds to reduce flaky CI stalls. ([#14202](https://github.com/QwenLM/qwen-code/pull/14202)) by @qwen-code-dev-bot
- Prevents a pending user cancellation from being recorded as a failed turn when recovery is not ready, allowing it to remain cancelling or settle as cancelled. ([#14694](https://github.com/QwenLM/qwen-code/pull/14694)) by @wenshao
- Bounds managed-agent publication placement waits to prevent unlimited blocking and long lock timeouts during dispatch, completion, claim, and verification. ([#14542](https://github.com/QwenLM/qwen-code/pull/14542)) by @yiliang114
- Managed Agent image attachments now accept PNG, JPEG, GIF, WebP, and the image/jpg alias, matching Qwen Code image handling. ([#14704](https://github.com/QwenLM/qwen-code/pull/14704)) by @doudouOUC
- Stabilizes the FG12b released-store fault gate so it reliably verifies owner-release resend behavior without depending on CI load. ([#14711](https://github.com/QwenLM/qwen-code/pull/14711)) by @qwen-code-dev-bot
- Fixes CI so Java failure summaries can be posted as pull request comments by granting the comment writer job pull-request write permission. ([#14717](https://github.com/QwenLM/qwen-code/pull/14717)) by @yiliang114
- fix(managed-agent): reject an incomplete Workspace tool path in --check ([#14635](https://github.com/QwenLM/qwen-code/pull/14635)) by @wenshao
- fix(cli): hold pre-runtime /acp WebSocket upgrades instead of falling through to a 406 (#13995) ([#13997](https://github.com/QwenLM/qwen-code/pull/13997)) by @qwen-code-dev-bot
- fix: align DeepSeek reasoning controls across official and MaaS routes ([#14689](https://github.com/QwenLM/qwen-code/pull/14689)) by @qqqys
- fix(web-shell): surface the fix witness in the review artifact viewer ([#14725](https://github.com/QwenLM/qwen-code/pull/14725)) by @yiliang114
- fix(managed-agent): align fault gates with unsettled-append recovery ([#14716](https://github.com/QwenLM/qwen-code/pull/14716)) by @yiliang114
- test(managed-agent): widen the hosted recovery and hook-cancel gate windows (#14729) ([#14741](https://github.com/QwenLM/qwen-code/pull/14741)) by @qwen-code-dev-bot
- fix(web-shell): preserve slash highlighting in user messages ([#14171](https://github.com/QwenLM/qwen-code/pull/14171)) by @Lilian0122
- fix(managed-agent): prove a zombie-only group stopped ([#14738](https://github.com/QwenLM/qwen-code/pull/14738)) by @wenshao
- test(managed-agent): drive the FG12b releasing gate until the fault fires (#14782) ([#14799](https://github.com/QwenLM/qwen-code/pull/14799)) by @qwen-code-dev-bot
- test(managed-agent): pin the FG13c worker-kill reaper contract ([#14802](https://github.com/QwenLM/qwen-code/pull/14802)) by @qwen-code-dev-bot
- test(managed-agent): give the failed-spawn test a realistic deadline (#14779) ([#14783](https://github.com/QwenLM/qwen-code/pull/14783)) by @qwen-code-dev-bot
- fix(core): Compact managed activation and inbox journals ([#14760](https://github.com/QwenLM/qwen-code/pull/14760)) by @doudouOUC
- fix(managed-agent): Reconcile parked Turn cancels from durable results ([#14763](https://github.com/QwenLM/qwen-code/pull/14763)) by @doudouOUC
- fix(ci): repair main's Prettier step and deflake the hook-cancel fence test (#14581) ([#14590](https://github.com/QwenLM/qwen-code/pull/14590)) by @qwen-code-dev-bot
- fix(ci): wait 90 minutes for the sdk-java host lock (#14787) ([#14801](https://github.com/QwenLM/qwen-code/pull/14801)) by @qwen-code-dev-bot
- perf(core): Index managed Session history reads ([#14767](https://github.com/QwenLM/qwen-code/pull/14767)) by @doudouOUC
- fix(managed-agent): park a cancel over an unobserved Turn (D7-2) ([#14700](https://github.com/QwenLM/qwen-code/pull/14700)) by @wenshao
- fix(ci): include updatedInput hook integration tests in PR checks ([#14747](https://github.com/QwenLM/qwen-code/pull/14747)) by @yiliang114
- fix(ci): allow fault gates to outlive the Surefire fork timeout ([#14745](https://github.com/QwenLM/qwen-code/pull/14745)) by @yiliang114
- fix(cli): keep one-shot system reminders out of the user's own message ([#14740](https://github.com/QwenLM/qwen-code/pull/14740)) by @yiliang114
- fix(ci): raise the build heap cap from 4096 to 6144 MB ([#14822](https://github.com/QwenLM/qwen-code/pull/14822)) by @yiliang114
- fix(acp): avoid splitting surrogate pairs when truncating turn text ([#14744](https://github.com/QwenLM/qwen-code/pull/14744)) by @yiliang114
- fix(managed-agent): Preserve original owners for owed Hosted cleanup ([#14764](https://github.com/QwenLM/qwen-code/pull/14764)) by @doudouOUC
- fix(core): keep a producer-declared truncation bit when raw size is unknown ([#14830](https://github.com/QwenLM/qwen-code/pull/14830)) by @yiliang114
- fix(ci): cap the prepare build heap and share the self-hosted Node preflight ([#14827](https://github.com/QwenLM/qwen-code/pull/14827)) by @wenshao
- fix(ci): skip failure reports for superseded run attempts (#14768) ([#14771](https://github.com/QwenLM/qwen-code/pull/14771)) by @qwen-code-dev-bot
- fix(managed-agent): answer self-healing Harness conflicts as retryable 503 ([#14645](https://github.com/QwenLM/qwen-code/pull/14645)) by @wenshao
- fix(web-shell): avoid flashing the credential form during boot token verification ([#14770](https://github.com/QwenLM/qwen-code/pull/14770)) by @BigDaddy1337
- fix(core): stop double-truncating web_fetch and keep the full text recoverable ([#14547](https://github.com/QwenLM/qwen-code/pull/14547)) by @yiliang114
- fix(managed-agent): keep the CSI retirement key mode-independent on MariaDB (#14832) ([#14853](https://github.com/QwenLM/qwen-code/pull/14853)) by @yiliang114
- fix(hosted): bind execution to the final hook input ([#14708](https://github.com/QwenLM/qwen-code/pull/14708)) by @qqqys
- test(managed-agent): stabilize the FG12b intent and cwd hosted gates ([#14730](https://github.com/QwenLM/qwen-code/pull/14730)) by @qwen-code-dev-bot
- fix(managed-agent): treat hosted_turn_active as a lifecycle wait (#14492) ([#14806](https://github.com/QwenLM/qwen-code/pull/14806)) by @qwen-code-dev-bot
- fix(ci): retry transient pnpm installs in the SDK Java workflow (#14845) ([#14851](https://github.com/QwenLM/qwen-code/pull/14851)) by @qwen-code-dev-bot
- fix(channels): preserve Markdown structure when splitting messages ([#14043](https://github.com/QwenLM/qwen-code/pull/14043)) by @callmeYe
- fix(memory): report the real cause and drop set when MEMORY.md exceeds its budget ([#14841](https://github.com/QwenLM/qwen-code/pull/14841)) by @yiliang114
- fix(ci): skip Managed Agent reviews after the PR closes (#14774) ([#14777](https://github.com/QwenLM/qwen-code/pull/14777)) by @qwen-code-dev-bot
- fix(managed-agent): bound settled runtime dispatch entries ([#14657](https://github.com/QwenLM/qwen-code/pull/14657)) by @wenshao
- fix(ci): skip prepare's duplicate build in the daemon E2E install (#14861) ([#14873](https://github.com/QwenLM/qwen-code/pull/14873)) by @qwen-code-dev-bot
- fix(cli): keep workspace skill status aligned after session load ([#14840](https://github.com/QwenLM/qwen-code/pull/14840)) by @callmeYe
- test(managed-agent): Measure the post-commit gate as per-round growth (#14197) ([#14207](https://github.com/QwenLM/qwen-code/pull/14207)) by @qwen-code-dev-bot
- fix(managed-agent): refresh schema upgrade expectations for V12/V13 ([#14893](https://github.com/QwenLM/qwen-code/pull/14893)) by @qwen-code-dev-bot
- fix(managed-agent): bound and harden session resource storage ([#14656](https://github.com/QwenLM/qwen-code/pull/14656)) by @wenshao
- fix(managed-agent): stop activation renewal after persistent failure ([#14658](https://github.com/QwenLM/qwen-code/pull/14658)) by @wenshao
- test(cli): give resident model recovery waits the slow-host budget (#14922) ([#14927](https://github.com/QwenLM/qwen-code/pull/14927)) by @qwen-code-dev-bot
- fix(ci): hold the MariaDB lane's sdk-java lock once per job (#14896) ([#14903](https://github.com/QwenLM/qwen-code/pull/14903)) by @qwen-code-dev-bot
- fix(ci): hold chosen RocketMQ ports until the JVMs bind them ([#14860](https://github.com/QwenLM/qwen-code/pull/14860)) by @yiliang114
- fix(release): publish the generated CLI with npm so vendored ripgrep keeps its exec bit ([#14907](https://github.com/QwenLM/qwen-code/pull/14907)) by @yiliang114
- test(managed-agent): run the MariaDB lane's fixtures on MariaDB ([#14906](https://github.com/QwenLM/qwen-code/pull/14906)) by @yiliang114
- test(ci): pin the heap caps that failed the Managed Agent fast tier (#14862) ([#14874](https://github.com/QwenLM/qwen-code/pull/14874)) by @qwen-code-dev-bot
- test(integration): wait for the CLI PTY to exit before resetting a case directory (#14957) ([#14960](https://github.com/QwenLM/qwen-code/pull/14960)) by @qwen-code-dev-bot
- fix(ci): isolate hosted MySQL integration test classes ([#14875](https://github.com/QwenLM/qwen-code/pull/14875)) by @doudouOUC
- test(managed-agent): widen the held-approval lease margins against CI scheduler jitter ([#14478](https://github.com/QwenLM/qwen-code/pull/14478)) by @qwen-code-dev-bot
- fix(core): preserve compressed context during recovery ([#14702](https://github.com/QwenLM/qwen-code/pull/14702)) by @ytahdn
- test(integration): give each workflow completion case its own test directory ([#14792](https://github.com/QwenLM/qwen-code/pull/14792)) by @qwen-code-dev-bot
- fix(cli): restore bounded OpenTUI dialogs and add migration gates ([#14933](https://github.com/QwenLM/qwen-code/pull/14933)) by @chiga0
- fix(test): keep E2E CI runs off the pool host's auth state ([#14972](https://github.com/QwenLM/qwen-code/pull/14972)) by @qwen-code-dev-bot
- fix(web-shell): align Managed Session titles, file access and the Workspace row ([#14924](https://github.com/QwenLM/qwen-code/pull/14924)) by @yiliang114
- fix(ci): queue the sdk-java host lock first-come-first-serve (#14743) ([#14912](https://github.com/QwenLM/qwen-code/pull/14912)) by @yiliang114
- fix(cli): preserve runtime boundaries during standalone updates ([#14934](https://github.com/QwenLM/qwen-code/pull/14934)) by @chiga0
- fix(cua): restore release version validation from README ([#15001](https://github.com/QwenLM/qwen-code/pull/15001)) by @LaZzyMan
- fix(cli): keep review's gh reads machine-readable under forced colour ([#14944](https://github.com/QwenLM/qwen-code/pull/14944)) by @yiliang114
- fix(cli): report a zenity 4 display failure instead of a silent cancel ([#14923](https://github.com/QwenLM/qwen-code/pull/14923)) by @yiliang114
- fix(serve): admit loopback origins on any port via --allow-origin ([#15002](https://github.com/QwenLM/qwen-code/pull/15002)) by @yiliang114
- fix(core): preserve Responses cache boundaries before auto-memory context ([#15006](https://github.com/QwenLM/qwen-code/pull/15006)) by @LaZzyMan
- fix(web-shell): preserve reading position across SSE reconnects ([#15009](https://github.com/QwenLM/qwen-code/pull/15009)) by @ytahdn
- fix(managed-agent): keep control-plane settings out of Runtime workers ([#15024](https://github.com/QwenLM/qwen-code/pull/15024)) by @wenshao
- fix(core): place DashScope conversation cache before the attachment-bearing message ([#15020](https://github.com/QwenLM/qwen-code/pull/15020)) by @yiliang114
- fix(core): keep a close admitted mid-request from wedging the Hosted writer ([#15010](https://github.com/QwenLM/qwen-code/pull/15010)) by @wenshao
- fix(web-shell): keep the sidebar PR badge still when row actions appear ([#14994](https://github.com/QwenLM/qwen-code/pull/14994)) by @wenshao
- test(cli): keep daemon workflow intent E2E off the container sandbox ([#15029](https://github.com/QwenLM/qwen-code/pull/15029)) by @qwen-code-dev-bot
- fix(core): pluralize the Goal token budget stop reason ([#15062](https://github.com/QwenLM/qwen-code/pull/15062)) by @yiliang114
- fix(ci): align Java integration database and lock lifetime ([#14936](https://github.com/QwenLM/qwen-code/pull/14936)) by @yiliang114
- fix(ci): name the sdk-java host lock holder when a ticket starves ([#15031](https://github.com/QwenLM/qwen-code/pull/15031)) by @yiliang114

#### Performance

- Shell tool receipt lookups are faster because committed receipts are indexed by execution call instead of scanning full history. ([#14660](https://github.com/QwenLM/qwen-code/pull/14660)) by @wenshao
- Improves web-shell performance by incrementally updating managed session messages when new events append, avoiding full history rebuilds ([#14562](https://github.com/QwenLM/qwen-code/pull/14562)) by @yiliang114
- perf(managed-agent): bound the held-Runtime inventory read cost (#13930) ([#14691](https://github.com/QwenLM/qwen-code/pull/14691)) by @wenshao

#### Documentation

- Adds a bilingual design document proposing bounded retention, replay floors, snapshots, and windowed event storage for managed-agent session state. ([#14659](https://github.com/QwenLM/qwen-code/pull/14659)) by @wenshao
- Clarifies VS Code documentation on why embedded webviews cannot use the standalone Web Shell same-origin exception for daemon URLs. ([#14684](https://github.com/QwenLM/qwen-code/pull/14684)) by @Jun516
- test(managed-agent): finish the FG13f decision-delivery arms ([#14736](https://github.com/QwenLM/qwen-code/pull/14736)) by @wenshao
- docs(managed-agent): name the pre-dispatch commit-spy assertion ([#14756](https://github.com/QwenLM/qwen-code/pull/14756)) by @wenshao
- docs(managed-agent): record the D7-2 report as closed out ([#14800](https://github.com/QwenLM/qwen-code/pull/14800)) by @wenshao
- docs(managed-agent): scope the FG11f publication fault gates ([#14734](https://github.com/QwenLM/qwen-code/pull/14734)) by @wenshao
- docs(managed-agent): pin the reconcile-before-refusal and the OBJECT_PUT admission ([#14811](https://github.com/QwenLM/qwen-code/pull/14811)) by @wenshao
- docs(managed-agent): record the FG13f remaining-arm coverage ([#14814](https://github.com/QwenLM/qwen-code/pull/14814)) by @wenshao
- docs(managed-agent): close out the D7 report statuses ([#14813](https://github.com/QwenLM/qwen-code/pull/14813)) by @wenshao
- docs(runtime): simplify CSI delivery around resident Workspaces ([#14758](https://github.com/QwenLM/qwen-code/pull/14758)) by @doudouOUC
- docs(telemetry): clarify OTLP HTTP uses JSON encoding ([#14664](https://github.com/QwenLM/qwen-code/pull/14664)) by @Jun516
- docs(managed-agent): scope the FG11e stream-gap gate ([#14881](https://github.com/QwenLM/qwen-code/pull/14881)) by @wenshao
- docs(managed-agent): record what the remaining FG11d cells answer ([#14882](https://github.com/QwenLM/qwen-code/pull/14882)) by @wenshao
- docs(managed-agent): locate the FG11e replay branch and gap contract ([#14899](https://github.com/QwenLM/qwen-code/pull/14899)) by @wenshao
- docs(managed-agent): name the replay contract document ([#14905](https://github.com/QwenLM/qwen-code/pull/14905)) by @wenshao
- docs(mcp): clarify restrictive prefixes and legacy grants ([#14683](https://github.com/QwenLM/qwen-code/pull/14683)) by @Jun516
- docs(managed-agent): propose where a late reply settles after the connection is gone ([#14926](https://github.com/QwenLM/qwen-code/pull/14926)) by @wenshao
- docs(board): clarify suggested task owner semantics ([#14967](https://github.com/QwenLM/qwen-code/pull/14967)) by @Jun516
- docs(ci): correct stale MariaDB CI claims and host reaper bound ([#14995](https://github.com/QwenLM/qwen-code/pull/14995)) by @yiliang114

#### Internal Changes

- test(cli): give turn-settling waits the slow-host budget ([#14598](https://github.com/QwenLM/qwen-code/pull/14598)) by @yiliang114
- Raises CLI hosted probe-start test guards from 1 second to 10 seconds to tolerate scheduling delays and reduce false failures. ([#14662](https://github.com/QwenLM/qwen-code/pull/14662)) by @yiliang114
- Adds a managed-agent test verifying DELETE drains a held async PreToolUse hook before SessionEnd and SessionDelete lifecycle hooks run. ([#14638](https://github.com/QwenLM/qwen-code/pull/14638)) by @wenshao
- Internal tests now verify automation recovery after Spring crashes and scanner lease races. ([#14649](https://github.com/QwenLM/qwen-code/pull/14649)) by @wenshao
- Internal cleanup that shares CSI runtime marker reads without changing managed-agent behavior ([#14571](https://github.com/QwenLM/qwen-code/pull/14571)) by @yiliang114
- Adds a managed-agent fault test ensuring a lost hook-catalog reply before registration does not create duplicate or stale Hook registrations ([#14668](https://github.com/QwenLM/qwen-code/pull/14668)) by @wenshao
- test(managed-agent): assert G3 approval identities and pin drift ([#14673](https://github.com/QwenLM/qwen-code/pull/14673)) by @wenshao
- test(managed-agent): drop the FG13a HTTP Hook reply after the request ([#14692](https://github.com/QwenLM/qwen-code/pull/14692)) by @wenshao
- test(managed-agent): scope the FG11c crash assertions and fix the race fixture ([#14682](https://github.com/QwenLM/qwen-code/pull/14682)) by @wenshao
- Adds tests confirming the Session-close drain flag is sent and handled correctly during managed-agent release requests. ([#14712](https://github.com/QwenLM/qwen-code/pull/14712)) by @wenshao
- Adds a regression test ensuring session labels are recovered only from verified Goal records, not lines that merely mention the marker. ([#14705](https://github.com/QwenLM/qwen-code/pull/14705)) by @yiliang114
- Removes the fixed JavaScript size ceiling for read-only transcript artifact checks to reduce recurring test maintenance and merge conflicts. ([#14703](https://github.com/QwenLM/qwen-code/pull/14703)) by @ytahdn
- Reorganizes Managed Agent Server internal packages by responsibility without changing deployment or service behavior. ([#14710](https://github.com/QwenLM/qwen-code/pull/14710)) by @doudouOUC
- Adds G3 approval fault-point end-to-end arms that verify durable approval recovery after crashes, lost replies, and dispatch failures. ([#14687](https://github.com/QwenLM/qwen-code/pull/14687)) by @wenshao
- Synchronizes scheduler disposal fault-injection testing to reliably count failed claims before disposal without fake-clock interference. ([#14727](https://github.com/QwenLM/qwen-code/pull/14727)) by @yiliang114
- test(managed-agent): replay a denied Hook decision after a lost reply ([#14701](https://github.com/QwenLM/qwen-code/pull/14701)) by @wenshao
- test(cli): pin the FG13d pre-dispatch cancel in a unit test ([#14735](https://github.com/QwenLM/qwen-code/pull/14735)) by @wenshao
- test(managed-agent): witness the durable hold sweep across both families (#13930) ([#14719](https://github.com/QwenLM/qwen-code/pull/14719)) by @wenshao
- test(managed-agent): gate a disabled automation span (FG11d) ([#14731](https://github.com/QwenLM/qwen-code/pull/14731)) by @wenshao
- test(managed-agent): leave a v2 execution unknown across a Harness kill (D7-2) ([#14750](https://github.com/QwenLM/qwen-code/pull/14750)) by @wenshao
- test(managed-agent): cover the remaining FG12a reply-loss cells ([#14715](https://github.com/QwenLM/qwen-code/pull/14715)) by @wenshao
- test(managed-agent): replay a failClosed Hook failure after a lost reply ([#14803](https://github.com/QwenLM/qwen-code/pull/14803)) by @wenshao
- test(managed-agent): Verify private media retention boundaries ([#14766](https://github.com/QwenLM/qwen-code/pull/14766)) by @doudouOUC
- refactor(managed-agent): simplify the event transport package ([#14816](https://github.com/QwenLM/qwen-code/pull/14816)) by @doudouOUC
- test(managed-agent): refuse the first FG12d release before forwarding ([#14737](https://github.com/QwenLM/qwen-code/pull/14737)) by @wenshao
- test(ci): pin that the temp short-alias guard visits both keys ([#14805](https://github.com/QwenLM/qwen-code/pull/14805)) by @yiliang114
- test(managed-agent): Verify MCP retention through Session retirement ([#14762](https://github.com/QwenLM/qwen-code/pull/14762)) by @doudouOUC
- test(managed-agent): let the FG13f failClosed cell reach the Hook ([#14818](https://github.com/QwenLM/qwen-code/pull/14818)) by @wenshao
- test(managed-agent): settle a landed turn reply without a cold load ([#14820](https://github.com/QwenLM/qwen-code/pull/14820)) by @yiliang114
- test(managed-agent): crash the approval result-commit barrier ([#14733](https://github.com/QwenLM/qwen-code/pull/14733)) by @wenshao
- test(core): pin the durability snapshot after reactive compaction ([#14815](https://github.com/QwenLM/qwen-code/pull/14815)) by @wenshao
- test(managed-agent): reject Hook store commits (FG13b) ([#14817](https://github.com/QwenLM/qwen-code/pull/14817)) by @wenshao
- test(managed-agent): gate the FG11f lost-ack publication fault (FG11f) ([#14819](https://github.com/QwenLM/qwen-code/pull/14819)) by @wenshao
- test(managed-agent): gate FG12f result and catalog delivery ([#14829](https://github.com/QwenLM/qwen-code/pull/14829)) by @wenshao
- test(ci): pin the root build heap cap above the CLI compile ceiling (#14835) ([#14843](https://github.com/QwenLM/qwen-code/pull/14843)) by @qwen-code-dev-bot
- test(web-shell): stabilize branch picker workspace-switch focus test ([#14842](https://github.com/QwenLM/qwen-code/pull/14842)) by @qwen-code-dev-bot
- ci(gate): skip the Managed Agent gate run for reviews that are not approvals ([#14857](https://github.com/QwenLM/qwen-code/pull/14857)) by @yiliang114
- test(managed-agent): gate the FG11f refusing arms (FG11f) ([#14821](https://github.com/QwenLM/qwen-code/pull/14821)) by @wenshao
- test(managed-agent): wait for the landed reply's applied record ([#14833](https://github.com/QwenLM/qwen-code/pull/14833)) by @yiliang114
- test(managed-agent): ignore transient MySQL deadlocks in hosted gate waits ([#14812](https://github.com/QwenLM/qwen-code/pull/14812)) by @qwen-code-dev-bot
- style(managed-agent): clear the checkstyle violations in the result-delivery IT ([#14883](https://github.com/QwenLM/qwen-code/pull/14883)) by @wenshao
- test(managed-agent): reject Hook result and plan-result commits (FG13b) ([#14848](https://github.com/QwenLM/qwen-code/pull/14848)) by @wenshao
- test(managed-agent): pin which commit the plan rejection hit ([#14898](https://github.com/QwenLM/qwen-code/pull/14898)) by @wenshao
- test(managed-agent): gate the per-run cancel on a parked wake turn (FG11d) ([#14900](https://github.com/QwenLM/qwen-code/pull/14900)) by @wenshao
- test(integration): stop the session-id uniqueness E2E at the init message (#14579) ([#14585](https://github.com/QwenLM/qwen-code/pull/14585)) by @qwen-code-dev-bot
- test(managed-agent): gate a late conclusive reply after outcome_unknown ([#14892](https://github.com/QwenLM/qwen-code/pull/14892)) by @wenshao
- test(managed-agent): settle a claim retired at intent (FG11d) ([#14915](https://github.com/QwenLM/qwen-code/pull/14915)) by @wenshao
- test(managed-agent): skip a closed Session's automation slots (FG11d) ([#14931](https://github.com/QwenLM/qwen-code/pull/14931)) by @wenshao
- test(managed-agent): resume both Session streams across a held Hook (FG13e) ([#14917](https://github.com/QwenLM/qwen-code/pull/14917)) by @wenshao
- test(managed-agent): pin the close refusal while a turn is active (FG11d) ([#14974](https://github.com/QwenLM/qwen-code/pull/14974)) by @wenshao
- test(managed-agent): gate a pre-dispatch MCP operation cancel (FG12d) ([#14963](https://github.com/QwenLM/qwen-code/pull/14963)) by @wenshao
- test(managed-agent): keep a suppressed reply suppressed across a reload (FG13f) ([#14978](https://github.com/QwenLM/qwen-code/pull/14978)) by @wenshao
- test(managed-agent): reuse the run on a same-key retry (FG11d) ([#14981](https://github.com/QwenLM/qwen-code/pull/14981)) by @wenshao
- test(managed-agent): gate R1-1 owner-release recovery across a Spring restart (FG12d) ([#14990](https://github.com/QwenLM/qwen-code/pull/14990)) by @wenshao
- test(managed-agent): keep a settled run's outcome (FG11d) ([#14996](https://github.com/QwenLM/qwen-code/pull/14996)) by @wenshao
- test(managed-agent): lose the store ack after the result commit (FG13a) ([#14991](https://github.com/QwenLM/qwen-code/pull/14991)) by @wenshao
- test(managed-agent): keep the durable dispatch after a lost ack (FG13a) ([#14992](https://github.com/QwenLM/qwen-code/pull/14992)) by @wenshao
- test(managed-agent): reuse the pinned registration after a lost ack (FG13a) ([#14993](https://github.com/QwenLM/qwen-code/pull/14993)) by @wenshao
- test(managed-agent): resume the automation streams across a settle (FG11e) ([#15017](https://github.com/QwenLM/qwen-code/pull/15017)) by @wenshao
- test(web-shell): pin the openable session PR filter directly ([#15059](https://github.com/QwenLM/qwen-code/pull/15059)) by @wenshao
- test(managed-agent): wait for the D7-2 runtime park, not a takeover refusal ([#15046](https://github.com/QwenLM/qwen-code/pull/15046)) by @yiliang114

### New Contributors

- @Jun516 made their first contribution in [#14684](https://github.com/QwenLM/qwen-code/pull/14684)
- @BigDaddy1337 made their first contribution in [#14770](https://github.com/QwenLM/qwen-code/pull/14770)

**Full Changelog**: https://github.com/QwenLM/qwen-code/compare/v0.25.3...v0.26.0

## [0.25.3](https://github.com/QwenLM/qwen-code/releases/tag/v0.25.3) - 2026-10-19

### Highlights

_See the complete change list below._

### Breaking Changes

No known breaking changes.

### Complete Change List

#### Features

- Adds optional model-generated layouts to Test Failure Explorer, with validation and fallback to the fixed view ([#14269](https://github.com/QwenLM/qwen-code/pull/14269)) by @qqqys
- The Web Shell mobile composer no longer shows the ↑ and ↓ history buttons, reducing clutter while keeping history search available. ([#14220](https://github.com/QwenLM/qwen-code/pull/14220)) by @pomelo-nwu
- The Web Shell trajectory panel now includes a collapsible Recent executions section that shows live requests and tools with elapsed time and final durations. ([#14071](https://github.com/QwenLM/qwen-code/pull/14071)) by @qqqys
- Managed sessions created from published AgentDefinitions can now load static Skills and pass pinned MCP server and Hook catalog selections to Hosted Runtimes. ([#14319](https://github.com/QwenLM/qwen-code/pull/14319)) by @doudouOUC
- Files now offers New file and New folder actions, and folder Delete asks for a second confirmation before permanently removing the folder and its contents. ([#14169](https://github.com/QwenLM/qwen-code/pull/14169)) by @ytahdn
- Eligible legacy cancellations now require confirmation through the daemon or WebShell Continue flow before continuing, while explicitly user-cancelled work stays blocked. ([#14087](https://github.com/QwenLM/qwen-code/pull/14087)) by @yiliang114
- Hosted parent agents can launch snapshot-isolated child agents that read a frozen workspace copy without changing files, running commands, or affecting the parent. ([#14265](https://github.com/QwenLM/qwen-code/pull/14265)) by @wenshao
- Clicking the workspace folder beside the chat title now opens and selects the Files tree in the right panel, with keyboard and focus preserved. ([#14344](https://github.com/QwenLM/qwen-code/pull/14344)) by @ytahdn
- Managed sessions now integrate into the home and sidebar, supporting workspace creation, approval policy and model selection, and context usage in the composer. ([#14316](https://github.com/QwenLM/qwen-code/pull/14316)) by @doudouOUC
- The Files panel adds a Delete menu for regular files, requiring a permanent-deletion confirmation for the selected trusted local workspace. ([#14158](https://github.com/QwenLM/qwen-code/pull/14158)) by @ytahdn
- Adds resident Kubernetes Workspace file sessions that retain an original Pod and fixed CSI PVC so configured Workspaces preserve files across sessions. ([#14340](https://github.com/QwenLM/qwen-code/pull/14340)) by @doudouOUC
- Adds Shell Full Access and default/auto-edit/yolo switching for built-in Workspace-bound qwen-code Sessions without losing history, Workspace, or drafts. ([#14323](https://github.com/QwenLM/qwen-code/pull/14323)) by @doudouOUC
- feat(mods): support commands in interactive terminals (PR4a) ([#14268](https://github.com/QwenLM/qwen-code/pull/14268)) by @qqqys
- feat(providers): add QwenCloud as the first /auth entry ([#14073](https://github.com/QwenLM/qwen-code/pull/14073)) by @yiliang114
- feat(ci): route the release lane's hosted stragglers onto ECS runners ([#14336](https://github.com/QwenLM/qwen-code/pull/14336)) by @yiliang114
- feat(web-shell): add side task archive controls ([#14300](https://github.com/QwenLM/qwen-code/pull/14300)) by @yiliang114
- feat(managed-agent): Add SSH Tool Runtime support ([#14318](https://github.com/QwenLM/qwen-code/pull/14318)) by @doudouOUC
- feat(web-shell): list every Managed task kind in the task panel ([#14415](https://github.com/QwenLM/qwen-code/pull/14415)) by @wenshao
- feat(managed-agent): H4f-c public task cancel for background Shell and Monitor tasks ([#14412](https://github.com/QwenLM/qwen-code/pull/14412)) by @wenshao
- feat(managed-agent): link a child task to its child Session (#13746 F2) ([#14413](https://github.com/QwenLM/qwen-code/pull/14413)) by @wenshao
- feat(managed-agent): Improve workspace selection and tool progress ([#14405](https://github.com/QwenLM/qwen-code/pull/14405)) by @doudouOUC
- feat(managed-agent): project channel deliveries as tasks and serve their cancel (#13746 F3) ([#14414](https://github.com/QwenLM/qwen-code/pull/14414)) by @wenshao
- feat(managed-agent): record Turn input and cancel as durable command operations (D7-1) ([#14404](https://github.com/QwenLM/qwen-code/pull/14404)) by @wenshao
- feat(managed-agent): support native macOS workspace runtime ([#14442](https://github.com/QwenLM/qwen-code/pull/14442)) by @doudouOUC
- feat(qqbot): accept inbound files and voice messages ([#14343](https://github.com/QwenLM/qwen-code/pull/14343)) by @Eric-GoodBoy-Tech
- feat(managed-agent): reconcile acceptance-unknown operations through one rule (D7-2) ([#14443](https://github.com/QwenLM/qwen-code/pull/14443)) by @wenshao
- feat(managed-agent): reconcile a parked SSH Workspace registration (D7-2) ([#14456](https://github.com/QwenLM/qwen-code/pull/14456)) by @wenshao
- feat(runtime-broker): Workspace-resident Tool Runtime for bound Sessions ([#14435](https://github.com/QwenLM/qwen-code/pull/14435)) by @doudouOUC
- fix(ci): run three hosted control-plane jobs on the ECS pool ([#14469](https://github.com/QwenLM/qwen-code/pull/14469)) by @wenshao
- feat(managed-agent): add the opt-in java_durable admission profile (D7-3) ([#14470](https://github.com/QwenLM/qwen-code/pull/14470)) by @wenshao
- feat(ci): gate Managed Agent changes on a full SDK Java run before merge ([#14397](https://github.com/QwenLM/qwen-code/pull/14397)) by @yiliang114
- feat(serve): attach private CSI Sessions to Hosted text turns ([#14081](https://github.com/QwenLM/qwen-code/pull/14081)) by @doudouOUC
- feat(managed-agent): reconcile parked Session title deliveries (D7-2) ([#14475](https://github.com/QwenLM/qwen-code/pull/14475)) by @wenshao
- feat(managed-agent): register the Managed engine in paired daemons ([#14483](https://github.com/QwenLM/qwen-code/pull/14483)) by @wenshao
- feat(managed-agent): allow approval changes in stored agent sessions ([#14484](https://github.com/QwenLM/qwen-code/pull/14484)) by @doudouOUC
- feat(managed-agent): support Plan mode and inline attachments ([#14531](https://github.com/QwenLM/qwen-code/pull/14531)) by @doudouOUC
- feat(workflow): discover trusted ancestor workflows in local sessions ([#14369](https://github.com/QwenLM/qwen-code/pull/14369)) by @qqqys
- feat(managed-agent): Support per-run automation cancellation ([#14526](https://github.com/QwenLM/qwen-code/pull/14526)) by @doudouOUC
- feat(managed-agent): bound half-open Hosted event streams behind a keepalive capability (#14135) ([#14512](https://github.com/QwenLM/qwen-code/pull/14512)) by @wenshao
- feat(managed-agent): connect the composer to pinned Skills ([#14602](https://github.com/QwenLM/qwen-code/pull/14602)) by @doudouOUC
- feat(web-shell): add approval mode allowlist ([#14345](https://github.com/QwenLM/qwen-code/pull/14345)) by @ytahdn

#### Bug Fixes

- Fixes plan approval crashes during journal-only interrupted turns so takeover can settle the session instead of failing terminally ([#14160](https://github.com/QwenLM/qwen-code/pull/14160)) by @wenshao
- Fixes checkstyle build failures in the Java SDK by reordering FG8 test imports ([#14305](https://github.com/QwenLM/qwen-code/pull/14305)) by @wenshao
- Standardizes Managed Agent timestamps to Unix epoch milliseconds and updates query mappings for consistent data handling ([#14185](https://github.com/QwenLM/qwen-code/pull/14185)) by @doudouOUC
- Fixes CSI preparation failures by retaining input, tool declaration, and intent resources through the HTTP store ([#14180](https://github.com/QwenLM/qwen-code/pull/14180)) by @doudouOUC
- Managed Hosted model prompts now stay aligned with declared tools, including empty or changed tool sets, so tool guidance and examples remain accurate. ([#14306](https://github.com/QwenLM/qwen-code/pull/14306)) by @doudouOUC
- Closing a parent session now stops each child session's running Turn, reducing lingering background work and making close behavior more reliable. ([#14218](https://github.com/QwenLM/qwen-code/pull/14218)) by @wenshao
- Session close after a Harness restart or takeover now correctly tracks and releases held background Shell or Monitor runtimes, preventing abandoned runs. ([#13986](https://github.com/QwenLM/qwen-code/pull/13986)) by @wenshao
- fix(managed-agent): name the plan's size and room in the team-plan bound refusal ([#14057](https://github.com/QwenLM/qwen-code/pull/14057)) by @wenshao
- Windows merge checks now report known workspace and script failures as warnings while keeping installer, security, and Hosted process tests blocking. ([#14298](https://github.com/QwenLM/qwen-code/pull/14298)) by @yiliang114
- Managed-agent retry loops now have budgets and terminal states, letting stuck projections fail safely, reducing repeated log noise and preventing endless retries. ([#13219](https://github.com/QwenLM/qwen-code/pull/13219)) by @wenshao
- When a hosted member message reply times out, the CLI now advises not to resend because the recipient may already have it or receive it later. ([#14296](https://github.com/QwenLM/qwen-code/pull/14296)) by @yiliang114
- Dialogs opened over the mobile sidebar drawer remain touch-scrollable instead of being locked by the drawer's background scroll behavior. ([#14217](https://github.com/QwenLM/qwen-code/pull/14217)) by @pomelo-nwu
- Managed agent publication grants and background session close now work reliably for Shell and Monitor output. ([#14364](https://github.com/QwenLM/qwen-code/pull/14364)) by @doudouOUC
- Fixes CLI custom commands so injected file content is preserved during later shell and argument interpolation instead of being reinterpreted. ([#14295](https://github.com/QwenLM/qwen-code/pull/14295)) by @yiliang114
- Fixes Web Shell so Show Response Tokens Per Second displays an estimated t/s rate beside the streaming token counter when enabled. ([#14294](https://github.com/QwenLM/qwen-code/pull/14294)) by @yiliang114
- Polishes Web Shell file display and preview by showing safe file names, preserving paths, adding a close-preview action, and limiting syntax highlighting resources. ([#14143](https://github.com/QwenLM/qwen-code/pull/14143)) by @ytahdn
- Routes post-merge classifier jobs to ECS when enabled and lets CLI test workers yield between tests to drain queued progress replies. ([#14293](https://github.com/QwenLM/qwen-code/pull/14293)) by @yiliang114
- fix(hooks): gate headless file and skill prompts before expansion ([#14356](https://github.com/QwenLM/qwen-code/pull/14356)) by @qqqys
- fix(ci): make finalize-release second-bot approve non-blocking (#14341) ([#14342](https://github.com/QwenLM/qwen-code/pull/14342)) by @yiliang114
- fix(managed-agent): hold behind an older message whose body cannot be read ([#14299](https://github.com/QwenLM/qwen-code/pull/14299)) by @wenshao
- fix(managed-agent): tenant-wide InnoDB locks must not wedge unrelated Sessions ([#13918](https://github.com/QwenLM/qwen-code/pull/13918)) by @wenshao
- fix(managed-runtime): landed PR 12691 review follow-ups across providers, activator, core tools and runtime broker ([#13297](https://github.com/QwenLM/qwen-code/pull/13297)) by @wenshao
- fix(channels/email): re-register on a channel_disconnected answer ([#13768](https://github.com/QwenLM/qwen-code/pull/13768)) by @wenshao
- fix(sdk-java): Close Hosted Harness review criticals from #12654 ([#13314](https://github.com/QwenLM/qwen-code/pull/13314)) by @wenshao
- fix(managed-agent): hand back the Workspace mount when a tool turn goes recovery blocked ([#13816](https://github.com/QwenLM/qwen-code/pull/13816)) by @wenshao
- fix(managed-agent): Report merges deleting uncommitted parent content as conflicts ([#14058](https://github.com/QwenLM/qwen-code/pull/14058)) by @wenshao
- fix(ci): document the shared-group supersede policy and keep main uncancellable ([#14286](https://github.com/QwenLM/qwen-code/pull/14286)) by @yiliang114
- fix(serve): fan out never-started process probes ([#14303](https://github.com/QwenLM/qwen-code/pull/14303)) by @yiliang114
- fix(web-shell): inset the right edge of a label-only composer chip ([#13968](https://github.com/QwenLM/qwen-code/pull/13968)) by @Bug-killer-prog
- fix(web-shell): neutralise controls in the generic approval content block ([#13972](https://github.com/QwenLM/qwen-code/pull/13972)) by @Bug-killer-prog
- fix(web-shell): delete attachments from an empty composer ([#13947](https://github.com/QwenLM/qwen-code/pull/13947)) by @Zhangchenhao-111
- fix(managed-agent): close the deferred #13182 terminal-state suggestions ([#14358](https://github.com/QwenLM/qwen-code/pull/14358)) by @wenshao
- fix(managed-agent): log the check behind a refused internal request ([#14391](https://github.com/QwenLM/qwen-code/pull/14391)) by @wenshao
- fix(ci): assemble the reference distribution into a fresh directory ([#14421](https://github.com/QwenLM/qwen-code/pull/14421)) by @wenshao
- fix(daemon): preserve active work when deleting scheduled tasks ([#14276](https://github.com/QwenLM/qwen-code/pull/14276)) by @yiliang114
- fix(core): report a defunct session pid as dead instead of active ([#14301](https://github.com/QwenLM/qwen-code/pull/14301)) by @yiliang114
- fix(runtime-broker): support credential key rotation ([#14317](https://github.com/QwenLM/qwen-code/pull/14317)) by @yiliang114
- fix(ci): keep the setup-java Maven cache on hosted runners ([#14396](https://github.com/QwenLM/qwen-code/pull/14396)) by @yiliang114
- fix(managed-agent): run a merge recorded on a snapshot as a discard (#13905 items 33-36) ([#14432](https://github.com/QwenLM/qwen-code/pull/14432)) by @wenshao
- fix(ci): start the reference distribution MySQL without native AIO ([#14429](https://github.com/QwenLM/qwen-code/pull/14429)) by @yiliang114
- fix(web-shell): Distinguish unavailable shell output ([#14436](https://github.com/QwenLM/qwen-code/pull/14436)) by @doudouOUC
- fix(ci): stop re-running the H2 unit suite in every Hosted job step ([#14423](https://github.com/QwenLM/qwen-code/pull/14423)) by @yiliang114
- fix(managed-agent): address the H4f task cancel review follow-ups ([#14437](https://github.com/QwenLM/qwen-code/pull/14437)) by @wenshao
- fix(managed-agent): flush early reject responses before draining the unread body ([#14444](https://github.com/QwenLM/qwen-code/pull/14444)) by @wenshao
- fix(web-shell): improve favicon contrast on dark browser tabs ([#14417](https://github.com/QwenLM/qwen-code/pull/14417)) by @wenshao
- fix(managed-agent): answer a full tool publication reservation with its own code ([#14451](https://github.com/QwenLM/qwen-code/pull/14451)) by @wenshao
- fix(serve): answer a batch the publication limit refused instead of blocking the Session ([#14452](https://github.com/QwenLM/qwen-code/pull/14452)) by @wenshao
- fix(managed): Recover cancellation after process restarts ([#14377](https://github.com/QwenLM/qwen-code/pull/14377)) by @doudouOUC
- fix(managed-agent): skip the deletion probe when a resume owes nothing (#13905 items 50-52) ([#14462](https://github.com/QwenLM/qwen-code/pull/14462)) by @wenshao
- fix(vscode): avoid navigator reads in the extension host ([#14304](https://github.com/QwenLM/qwen-code/pull/14304)) by @zonemeen
- fix(managed-agent): address the record/contract review follow-ups of the H3 enablement (#13930) ([#14464](https://github.com/QwenLM/qwen-code/pull/14464)) by @wenshao
- test: fix the SDK Java suite's red jobs (FG6e frames, schema V8 pin, client flakes) ([#14457](https://github.com/QwenLM/qwen-code/pull/14457)) by @yiliang114
- fix(ci): give the hosted Test lane the same 120-minute ceiling as ECS ([#14474](https://github.com/QwenLM/qwen-code/pull/14474)) by @wenshao
- fix(ci): run the trusted web-shell browser smoke on the ECS pool ([#14471](https://github.com/QwenLM/qwen-code/pull/14471)) by @wenshao
- fix(ci): skip application tests for Markdown-only and CODEOWNERS-only changes ([#14284](https://github.com/QwenLM/qwen-code/pull/14284)) by @yiliang114
- fix(core): fill empty signature on unsigned thinking blocks for strict Anthropic-compatible proxies ([#13676](https://github.com/QwenLM/qwen-code/pull/13676)) by @4ekuct25
- fix(managed-agent): never re-drive an unsettled workflow Turn on the recovery path (#14387) ([#14461](https://github.com/QwenLM/qwen-code/pull/14461)) by @wenshao
- test(core): size the hosted cold-scan ceiling from the slowest hosted runners ([#14497](https://github.com/QwenLM/qwen-code/pull/14497)) by @wenshao
- test(managed-agent): stub the acquire provisioner overload the Broker calls ([#14498](https://github.com/QwenLM/qwen-code/pull/14498)) by @wenshao
- test(managed-agent): pin #14387's Turn-row accessors in the lock canary ([#14501](https://github.com/QwenLM/qwen-code/pull/14501)) by @wenshao
- fix(managed-agent): keep a crash-blocked workflow run unknown and honestly notified, gated by FG10d (#14165) ([#14506](https://github.com/QwenLM/qwen-code/pull/14506)) by @wenshao
- test(managed-agent): parse only complete rows in the wedge driver wire ([#14496](https://github.com/QwenLM/qwen-code/pull/14496)) by @wenshao
- fix(managed-agent): keep runtime MCP state and permission sync honest ([#14488](https://github.com/QwenLM/qwen-code/pull/14488)) by @wenshao
- fix(sdk-java): keep the snapshot flag when a load copy restates child Workspaces (#13905 item 40) ([#14519](https://github.com/QwenLM/qwen-code/pull/14519)) by @wenshao
- fix(acp-bridge): forget a replaced child's runtime MCP servers ([#14527](https://github.com/QwenLM/qwen-code/pull/14527)) by @wenshao
- fix(mods): skip catches for re-entered registrations ([#14489](https://github.com/QwenLM/qwen-code/pull/14489)) by @qqqys
- fix(ci): classify host lock starvation as infrastructure (#14550) ([#14552](https://github.com/QwenLM/qwen-code/pull/14552)) by @wenshao
- fix(channels/base): strip zero-ink code points from display projections ([#14510](https://github.com/QwenLM/qwen-code/pull/14510)) by @yiliang114
- fix(managed-agent): preserve rotated credential keys during operator recovery ([#14509](https://github.com/QwenLM/qwen-code/pull/14509)) by @yiliang114
- fix(managed-agent): verify ambiguous Linux workspace birth times ([#14505](https://github.com/QwenLM/qwen-code/pull/14505)) by @yiliang114
- fix(core): stamp an aged-out final cron fire with its own minute ([#14559](https://github.com/QwenLM/qwen-code/pull/14559)) by @yiliang114
- fix(serve): tell a batch its Session can never hold at once to send fewer calls ([#14575](https://github.com/QwenLM/qwen-code/pull/14575)) by @wenshao
- fix(managed-agent): wait out a wake pump pass before settling its input ([#14574](https://github.com/QwenLM/qwen-code/pull/14574)) by @wenshao
- fix(core): quiet the crawler's ripgrep probe and stop double-reporting one failed spawn ([#14573](https://github.com/QwenLM/qwen-code/pull/14573)) by @yiliang114
- fix(managed-agent): bound retention root and head waits ([#14558](https://github.com/QwenLM/qwen-code/pull/14558)) by @yiliang114
- fix(managed-agent): free Workspace storage after a refused release ([#14568](https://github.com/QwenLM/qwen-code/pull/14568)) by @wenshao
- test(e2e): widen the channel-worker sandbox budgets ([#14587](https://github.com/QwenLM/qwen-code/pull/14587)) by @wenshao
- fix(managed-agent): reindent the retired-holder close stage for checkstyle ([#14607](https://github.com/QwenLM/qwen-code/pull/14607)) by @yiliang114
- test(e2e): mount the fixture root into the container sandbox for workflow ancestor discovery (#14589) ([#14593](https://github.com/QwenLM/qwen-code/pull/14593)) by @qwen-code-dev-bot
- test(cli): give the Hosted MCP cancellation gates' waitFor an explicit timeout ([#14614](https://github.com/QwenLM/qwen-code/pull/14614)) by @qwen-code-dev-bot
- fix(managed-agent): accept MariaDB numeric booleans in CHECK validation and repair drain-chain indentation (#14615) ([#14618](https://github.com/QwenLM/qwen-code/pull/14618)) by @qwen-code-dev-bot

#### Performance

- perf(managed-agent): avoid redundant session root materialization ([#14557](https://github.com/QwenLM/qwen-code/pull/14557)) by @yiliang114

#### Documentation

- Design docs now describe the DingTalk permission field as a checkbox group with single-choice submission and fix a broken reference. ([#11774](https://github.com/QwenLM/qwen-code/pull/11774)) by @L4XB
- The README Ecosystem section now lists the qwen-audio-agent realtime voice frontend for connecting through ACP stdio mode. ([#8630](https://github.com/QwenLM/qwen-code/pull/8630)) by @x-lixu
- Adds documentation for looot as a supported MCP web search service, including CLI and settings.json setup. ([#13999](https://github.com/QwenLM/qwen-code/pull/13999)) by @walidboulanouar
- docs(memory): plan extraction baseline before input changes ([#14368](https://github.com/QwenLM/qwen-code/pull/14368)) by @yiliang114
- docs(managed-agent): require one child Workspace setting on every replica ([#14411](https://github.com/QwenLM/qwen-code/pull/14411)) by @wenshao
- docs(managed-agent): stop saying no lifecycle operation sets failure_code ([#14422](https://github.com/QwenLM/qwen-code/pull/14422)) by @wenshao
- docs(managed-agent): keep hooks on snapshot children (#13905 item 37) ([#14440](https://github.com/QwenLM/qwen-code/pull/14440)) by @wenshao
- docs(managed-agent): state the read-profile step-3 acceptance (#13905 item 45) ([#14450](https://github.com/QwenLM/qwen-code/pull/14450)) by @wenshao
- docs: clarify safe mode tool schemas for small contexts ([#14445](https://github.com/QwenLM/qwen-code/pull/14445)) by @cenab
- docs(managed-agent): specify the M6 engine registration and workspace-change contract ([#14479](https://github.com/QwenLM/qwen-code/pull/14479)) by @wenshao
- docs(managed-agent): record M6 as implemented in #14483 ([#14491](https://github.com/QwenLM/qwen-code/pull/14491)) by @wenshao
- docs(managed-agent): add the FG12b and FG12e fault-gate designs (#14447) ([#14560](https://github.com/QwenLM/qwen-code/pull/14560)) by @wenshao
- docs(managed-agent): format the FG12b design pair ([#14580](https://github.com/QwenLM/qwen-code/pull/14580)) by @wenshao

#### Internal Changes

- test(managed-agent): add the FG8e/FG8f monitor_run and background-shell fault gates ([#14120](https://github.com/QwenLM/qwen-code/pull/14120)) by @wenshao
- Uses the permission probe to skip chmod-based CLI tests only where permission bits are not enforced ([#14271](https://github.com/QwenLM/qwen-code/pull/14271)) by @wenshao
- Reuses standard utilities for Git output, XML escaping, and artifact byte-range parsing without changing existing behavior ([#14307](https://github.com/QwenLM/qwen-code/pull/14307)) by @doudouOUC
- Managed Agent server and Runtime Broker sources are consolidated into one module without changing public APIs or behavior. ([#14277](https://github.com/QwenLM/qwen-code/pull/14277)) by @doudouOUC
- Qwen Code now separates the CLI launcher from the JavaScript interpreter used by hooks, sandbox file writes, and code-mode execution. ([#14036](https://github.com/QwenLM/qwen-code/pull/14036)) by @chiga0
- Runtime Broker now determines Harness ownership by Runtime Session for shared Workspace bindings, preparing for shared workspace-resident tool runtimes. ([#14339](https://github.com/QwenLM/qwen-code/pull/14339)) by @doudouOUC
- Internal tests for hosted member commands now stay within fork timeout budgets and avoid unnecessary relay holds. ([#14061](https://github.com/QwenLM/qwen-code/pull/14061)) by @wenshao
- Adds internal acceptance tests for real extension processes, MCP servers, and Hooks in managed-agent sessions. ([#14357](https://github.com/QwenLM/qwen-code/pull/14357)) by @doudouOUC
- test(managed-agent): add the FG9a/FG9f session_message and session_command relay fault gates (#14164) ([#14333](https://github.com/QwenLM/qwen-code/pull/14333)) by @wenshao
- test: skip the chmod-based core, wecom and scripts tests where permission bits do not bind ([#14283](https://github.com/QwenLM/qwen-code/pull/14283)) by @wenshao
- refactor(managed-agent): Decouple tool publication storage from OSS ([#14370](https://github.com/QwenLM/qwen-code/pull/14370)) by @doudouOUC
- test(managed-agent): give WorkspaceCreationSchemaMySqlIT its own disposable catalog ([#14375](https://github.com/QwenLM/qwen-code/pull/14375)) by @wenshao
- test(managed-agent): expect legacy creation to refuse a CSI storage alias ([#14382](https://github.com/QwenLM/qwen-code/pull/14382)) by @wenshao
- test(managed-agent): add the FG8a/FG8b/FG8d monitor_run and background-shell fault gates (#14163) ([#14334](https://github.com/QwenLM/qwen-code/pull/14334)) by @wenshao
- test(managed-agent): add the FG9d/FG9e session relay cancellation and SSE-gap fault gates (#14164) ([#14402](https://github.com/QwenLM/qwen-code/pull/14402)) by @wenshao
- test: gate the remaining chmod-based root skips on the permission-bit probe ([#14403](https://github.com/QwenLM/qwen-code/pull/14403)) by @wenshao
- test(managed-agent): add the FG8c process-crash gates for monitor_run and background shells (#14163) ([#14407](https://github.com/QwenLM/qwen-code/pull/14407)) by @wenshao
- test(managed-agent): ground the FG8a/FG8b/FG8d gate choreography in Linux truth ([#14398](https://github.com/QwenLM/qwen-code/pull/14398)) by @wenshao
- test(managed-agent): keep the harness daemon log in Hosted shell lifecycle evidence ([#14401](https://github.com/QwenLM/qwen-code/pull/14401)) by @yiliang114
- test(serve): widen the Hosted Harness idle wait on loaded runners ([#14394](https://github.com/QwenLM/qwen-code/pull/14394)) by @yiliang114
- test(managed-agent): give FG8d Sessions a 10 s writer lease so drain-release gets a capture slot ([#14425](https://github.com/QwenLM/qwen-code/pull/14425)) by @wenshao
- test(managed-agent): add the FG10a workflow child_run digest-integrity fault gate (#14165) ([#14390](https://github.com/QwenLM/qwen-code/pull/14390)) by @wenshao
- test(managed-agent): add the FG9b/FG9c session relay store-failure and crash fault gates (#14164) ([#14420](https://github.com/QwenLM/qwen-code/pull/14420)) by @wenshao
- test(sdk-java): read the heartbeat scheduler queue on its own thread ([#14427](https://github.com/QwenLM/qwen-code/pull/14427)) by @yiliang114
- refactor(integration-tests): extract the shared helpers duplicated across the hosted gate drivers (#14147) ([#14439](https://github.com/QwenLM/qwen-code/pull/14439)) by @wenshao
- test(managed-agent): pin the read-profile Session's serve wiring (#13905 items 41-44) ([#14459](https://github.com/QwenLM/qwen-code/pull/14459)) by @wenshao
- test(managed-agent): add the FG10b/FG10f workflow relay lost-reply and delivery fault gates (#14165) ([#14468](https://github.com/QwenLM/qwen-code/pull/14468)) by @wenshao
- test(managed-agent): add the FG10c/FG10e workflow relay store-failure and cancellation fault gates (#14165) ([#14473](https://github.com/QwenLM/qwen-code/pull/14473)) by @wenshao
- ci(sdk-java): run the Hosted failover arms in their own job ([#14467](https://github.com/QwenLM/qwen-code/pull/14467)) by @wenshao
- test(managed-agent): pin that reconcile_run leaves a live wake turn's run alone ([#14480](https://github.com/QwenLM/qwen-code/pull/14480)) by @wenshao
- test(managed-agent): add the FG12a MCP reply-loss fault gates (#14447) ([#14499](https://github.com/QwenLM/qwen-code/pull/14499)) by @wenshao
- test(managed-agent): hold every Hosted IT class to the shared fork budget (#14148) ([#14521](https://github.com/QwenLM/qwen-code/pull/14521)) by @wenshao
- test(managed-agent): add the FG13c Hook owner-restart fault gates (#14449) ([#14490](https://github.com/QwenLM/qwen-code/pull/14490)) by @wenshao
- test(managed-agent): add the FG12c MCP restart fault gates (#14447) ([#14524](https://github.com/QwenLM/qwen-code/pull/14524)) by @wenshao
- test(managed-agent): add the FG13d Hook cancel and timeout fault gates ([#14533](https://github.com/QwenLM/qwen-code/pull/14533)) by @wenshao
- test(managed-agent): drive the FG12c configure recovery past running (#14447) ([#14535](https://github.com/QwenLM/qwen-code/pull/14535)) by @wenshao
- test(managed-agent): add the FG11a automation lost-reply fault gates (#14446) ([#14534](https://github.com/QwenLM/qwen-code/pull/14534)) by @wenshao
- test(managed-agent): pin the reconcile_run route's own crash repair ([#14529](https://github.com/QwenLM/qwen-code/pull/14529)) by @wenshao
- test(managed-agent): add the FG13d stopped-worker cancel gate ([#14541](https://github.com/QwenLM/qwen-code/pull/14541)) by @wenshao
- test(managed-agent): add the FG12d MCP release fault gate (#14447) ([#14549](https://github.com/QwenLM/qwen-code/pull/14549)) by @wenshao
- test(managed-agent): cover workspace-change request validation ([#14525](https://github.com/QwenLM/qwen-code/pull/14525)) by @wenshao
- test(core): witness the sealed Managed commit-proof clause ([#14514](https://github.com/QwenLM/qwen-code/pull/14514)) by @yiliang114
- test(managed-agent): add the FG11b Spring-side automation store-fault gates (#14446) ([#14551](https://github.com/QwenLM/qwen-code/pull/14551)) by @wenshao
- test(managed-agent): keep a workspace-scope permission change out of a worktree session ([#14554](https://github.com/QwenLM/qwen-code/pull/14554)) by @wenshao
- test(managed-agent): fix the FG12d post-merge evidence and ledger P3s ([#14553](https://github.com/QwenLM/qwen-code/pull/14553)) by @wenshao
- refactor(web-shell): drop the input-history nav state nothing consumed ([#14543](https://github.com/QwenLM/qwen-code/pull/14543)) by @yiliang114
- test(managed-agent): add the FG11b Harness-side automation store-fault gates (#14446) ([#14564](https://github.com/QwenLM/qwen-code/pull/14564)) by @wenshao
- test(managed-agent): drop the FG13d hook-cancel reply through a broker proxy ([#14555](https://github.com/QwenLM/qwen-code/pull/14555)) by @wenshao
- test(managed-agent): add FG12b Hosted MCP store fault gates ([#14569](https://github.com/QwenLM/qwen-code/pull/14569)) by @wenshao
- test(managed-agent): add the FG12f MCP stream-gap gates ([#14592](https://github.com/QwenLM/qwen-code/pull/14592)) by @wenshao
- test(managed-agent): drop the FG13a hook-execute reply through the broker proxy ([#14556](https://github.com/QwenLM/qwen-code/pull/14556)) by @wenshao
- test(managed-agent): add the FG11c Harness-crash fault gates (#14446) ([#14601](https://github.com/QwenLM/qwen-code/pull/14601)) by @wenshao
- test(managed-agent): witness the FG12d release ordering (#14447) ([#14624](https://github.com/QwenLM/qwen-code/pull/14624)) by @wenshao

### New Contributors

- @x-lixu made their first contribution in [#8630](https://github.com/QwenLM/qwen-code/pull/8630)
- @walidboulanouar made their first contribution in [#13999](https://github.com/QwenLM/qwen-code/pull/13999)
- @cenab made their first contribution in [#14445](https://github.com/QwenLM/qwen-code/pull/14445)
- @4ekuct25 made their first contribution in [#13676](https://github.com/QwenLM/qwen-code/pull/13676)

**Full Changelog**: https://github.com/QwenLM/qwen-code/compare/v0.25.2...v0.25.3

## [0.25.2](https://github.com/QwenLM/qwen-code/releases/tag/v0.25.2) - 2026-10-15

### Highlights

_See the complete change list below._

### Breaking Changes

No known breaking changes.

### Complete Change List

#### Features

- feat(managed-agent): H4e-b2 the lead's mailbox over Session messages ([#13892](https://github.com/QwenLM/qwen-code/pull/13892)) by @wenshao
- A new private extension imports Vitest 3.2 JSON reports and exposes failures, errors, counts, and diagnostics through MCP tools with search and pagination. ([#13854](https://github.com/QwenLM/qwen-code/pull/13854)) by @qqqys
- Opt-in headless Mods now support TypeScript authoring, relative imports, typed non-secret configuration, and dependency validation before startup. ([#13890](https://github.com/QwenLM/qwen-code/pull/13890)) by @qqqys
- Adds a default-off option allowing authorized public REST and WebShell sessions to use foreground Shell with mandatory approval. ([#13674](https://github.com/QwenLM/qwen-code/pull/13674)) by @doudouOUC
- feat(managed-agent): Introduce the EventTransport seam behind the after-commit publisher ([#13909](https://github.com/QwenLM/qwen-code/pull/13909)) by @wenshao
- feat(managed-agent): Stop Hosted team members with request_shutdown (H4e-b3a) ([#13923](https://github.com/QwenLM/qwen-code/pull/13923)) by @wenshao
- Opt-in headless Mod runtime gains ordered middleware dispatch, command interception, and bounded failure recovery without resetting module state. ([#13915](https://github.com/QwenLM/qwen-code/pull/13915)) by @qqqys
- Adds a Test Failure Explorer app that lets users browse, search, page through, and copy analysis requests for up to 20 selected test failures. ([#13916](https://github.com/QwenLM/qwen-code/pull/13916)) by @qqqys
- Enables H3 Monitor and background Shell capabilities, allowing background runs to outlive their turn and output artifacts. ([#13889](https://github.com/QwenLM/qwen-code/pull/13889)) by @wenshao
- Adds a Java mirror of the managed-event-envelope contract with derivation, validation, deduplication, and fixture tests, without changing runtime behavior. ([#13940](https://github.com/QwenLM/qwen-code/pull/13940)) by @wenshao
- Adds a selection menu to completed Web Shell assistant replies with Copy plain text and Copy Markdown actions while preserving selected formatting. ([#13833](https://github.com/QwenLM/qwen-code/pull/13833)) by @ytahdn
- Adds Web Shell task reminders for tool approval or AskUserQuestion answers, with notification controls, authorization prompts, and in-panel help. ([#13832](https://github.com/QwenLM/qwen-code/pull/13832)) by @ytahdn
- Enables opt-in Mods in trusted headless main sessions to intercept tool calls, rewrite arguments, refuse calls, return synthetic results, and check permissions. ([#13950](https://github.com/QwenLM/qwen-code/pull/13950)) by @qqqys
- feat(managed-agent): verify tool publications asynchronously ([#13654](https://github.com/QwenLM/qwen-code/pull/13654)) by @doudouOUC
- feat(web-shell): add Managed child Agent task panel ([#13936](https://github.com/QwenLM/qwen-code/pull/13936)) by @doudouOUC
- feat(managed-agent): recover Hosted G3 parked turns ([#13777](https://github.com/QwenLM/qwen-code/pull/13777)) by @doudouOUC
- feat(runtime): add private CSI file worker with local-process isolation ([#13899](https://github.com/QwenLM/qwen-code/pull/13899)) by @doudouOUC
- feat(managed-agent): member board tools ride the session_command channel end to end (H4e-b3b) ([#13928](https://github.com/QwenLM/qwen-code/pull/13928)) by @wenshao
- feat(web-shell): add read-only Excel artifact previews ([#13664](https://github.com/QwenLM/qwen-code/pull/13664)) by @ytahdn
- feat(managed-agent): H4 workflow child runtime ([#13858](https://github.com/QwenLM/qwen-code/pull/13858)) by @wenshao
- feat(managed-agent): member-to-member messages ride the session_command channel (H4e-b3c) ([#13955](https://github.com/QwenLM/qwen-code/pull/13955)) by @wenshao
- feat(managed-agent): give a Monitor auto-stop its remote exit evidence (#13896) ([#13929](https://github.com/QwenLM/qwen-code/pull/13929)) by @wenshao
- feat(web-shell): Reuse standard UI for Managed Agents ([#13973](https://github.com/QwenLM/qwen-code/pull/13973)) by @doudouOUC
- feat(managed-agent): add L4 Shell and MCP session lifecycle ([#13931](https://github.com/QwenLM/qwen-code/pull/13931)) by @doudouOUC
- feat(core): add a convergence reminder for read-only exploration ([#13601](https://github.com/QwenLM/qwen-code/pull/13601)) by @yiliang114
- feat(cli): add repeatable --disable-mcp-server to exclude servers per invocation ([#14003](https://github.com/QwenLM/qwen-code/pull/14003)) by @yiliang114
- feat(web-shell): Add workspace file browser and previews ([#13878](https://github.com/QwenLM/qwen-code/pull/13878)) by @ytahdn
- feat(managed-agent): add durable team plan approval (H4e-b3d) ([#13974](https://github.com/QwenLM/qwen-code/pull/13974)) by @wenshao
- feat(managed-agent): Add the LiteTopic journal-event transport (MQ2b) ([#14029](https://github.com/QwenLM/qwen-code/pull/14029)) by @wenshao
- feat(web-shell): bridge trajectory history and live lifecycle state ([#13952](https://github.com/QwenLM/qwen-code/pull/13952)) by @qqqys
- feat(web-shell): pulse the header environment entry while tasks run ([#14048](https://github.com/QwenLM/qwen-code/pull/14048)) by @ytahdn
- feat(web-shell,desktop): update Qwen Code logo to the current brand mark ([#14052](https://github.com/QwenLM/qwen-code/pull/14052)) by @pomelo-nwu
- feat(managed-agent): Add the public-event transport and the wake/materialization consumers (MQ2c) ([#14080](https://github.com/QwenLM/qwen-code/pull/14080)) by @wenshao
- feat(managed-agent): consolidate persistence into a 32-table baseline ([#14069](https://github.com/QwenLM/qwen-code/pull/14069)) by @doudouOUC
- feat(web-shell): open context details in the side panel from the ring ([#14086](https://github.com/QwenLM/qwen-code/pull/14086)) by @pomelo-nwu
- feat(runtime-broker): add bounded retention for terminal JDBC history ([#13642](https://github.com/QwenLM/qwen-code/pull/13642)) by @doudouOUC
- feat(web-shell): review MCP App messages before submission (PR3a) ([#13958](https://github.com/QwenLM/qwen-code/pull/13958)) by @qqqys
- feat(managed-agent): H4f public task cancel for workflow tasks ([#14076](https://github.com/QwenLM/qwen-code/pull/14076)) by @wenshao
- feat(mods): support selected Claude tool input contracts (PR3b) ([#14027](https://github.com/QwenLM/qwen-code/pull/14027)) by @qqqys
- feat(sdk-java): add private CSI Session and native SQL authority ([#13996](https://github.com/QwenLM/qwen-code/pull/13996)) by @doudouOUC
- feat(managed-agent): publish an experimental reference distribution ([#14176](https://github.com/QwenLM/qwen-code/pull/14176)) by @yiliang114
- feat(web-shell): show a reduced header on the new-task page ([#14159](https://github.com/QwenLM/qwen-code/pull/14159)) by @ytahdn
- feat(web-shell): upload files by dropping into the file tree ([#14145](https://github.com/QwenLM/qwen-code/pull/14145)) by @ytahdn
- feat(web-shell): open workflow agents in the detail panel ([#14175](https://github.com/QwenLM/qwen-code/pull/14175)) by @qqqys

#### Bug Fixes

- Runtime Broker now rejects closed or deleted managed-agent sessions with a non-retryable error, and closed Hosted Harness connectors fail immediately. ([#13330](https://github.com/QwenLM/qwen-code/pull/13330)) by @wenshao
- Child worktree runs now settle correctly after merges and stopped runs discard their worktrees, preventing stale workspace state. ([#13872](https://github.com/QwenLM/qwen-code/pull/13872)) by @wenshao
- Monitor admission and initial-call startup failures are now classified tool errors with full guidance instead of false success. ([#13460](https://github.com/QwenLM/qwen-code/pull/13460)) by @GoldArowana
- CLI now strips a leading UTF-8 BOM when reading MCP configuration files, including project .mcp.json and --mcp-config file input. ([#13596](https://github.com/QwenLM/qwen-code/pull/13596)) by @Bug-killer-prog
- Uses the server-reported context limit when retrying after a context-overflow rejection, making reactive compaction recover requests more reliably. ([#13788](https://github.com/QwenLM/qwen-code/pull/13788)) by @yiliang114
- Fixes a hang when closing Hosted event streams and canceling managed-agent tasks after a Hosted Harness restart, so cancellation completes promptly. ([#13877](https://github.com/QwenLM/qwen-code/pull/13877)) by @wenshao
- Improves CI routing and safety for the SDK Java MariaDB test lane on trusted triggers. ([#13627](https://github.com/QwenLM/qwen-code/pull/13627)) by @qwen-code-dev-bot
- Allows idle local managed-agent workspace sessions with original command Hooks to finish retirement after Broker restart, worker exit, or reboot. ([#13673](https://github.com/QwenLM/qwen-code/pull/13673)) by @doudouOUC
- Makes Claude MCP config import tolerate a leading UTF-8 BOM so configs saved by Windows editors can be imported. ([#13711](https://github.com/QwenLM/qwen-code/pull/13711)) by @Bug-killer-prog
- fix(managed-agent): e2e runner and image robustness from the #12692 R2 review ([#13344](https://github.com/QwenLM/qwen-code/pull/13344)) by @wenshao
- fix(managed-agent): return 404 for unknown tool publications ([#13602](https://github.com/QwenLM/qwen-code/pull/13602)) by @ZedingZhang
- fix(serve): name Hosted recovery-refusal branches in cold-load 409s ([#13276](https://github.com/QwenLM/qwen-code/pull/13276)) by @wenshao
- fix(cli): bound managed function-hook module evaluation and keep hold-fenced owners recoverable ([#13243](https://github.com/QwenLM/qwen-code/pull/13243)) by @wenshao
- Fixes a managed-agent publication issue by ensuring placement is selected before retention, quota, and session writer locks. ([#13894](https://github.com/QwenLM/qwen-code/pull/13894)) by @doudouOUC
- fix(managed-agent): settle provably never-started dispatches at session open (#13801) ([#13917](https://github.com/QwenLM/qwen-code/pull/13917)) by @wenshao
- Fixes /review Test Plan checks to correctly parse comma-grouped test counts such as 2,239 passed. ([#13881](https://github.com/QwenLM/qwen-code/pull/13881)) by @wenshao
- Fixes managed-agent config and API behavior with input-size aggregate limits, removed dead config, corrected defaults, and better duration handling. ([#13335](https://github.com/QwenLM/qwen-code/pull/13335)) by @wenshao
- Localizes Web Shell voice dictation feedback in English and Simplified Chinese, adds dismissible error and no-speech messages, and restores the microphone for retry. ([#13938](https://github.com/QwenLM/qwen-code/pull/13938)) by @ytahdn
- Repairs CLI CI tests by draining wake park before teardown and restoring shell gate guard expectations. ([#13959](https://github.com/QwenLM/qwen-code/pull/13959)) by @qwen-code-dev-bot
- fix(lsp): load .lsp.json files saved with a UTF-8 BOM ([#13946](https://github.com/QwenLM/qwen-code/pull/13946)) by @Shizoqua
- fix(desktop): preserve bundled runtime integrity in AppImage ([#13695](https://github.com/QwenLM/qwen-code/pull/13695)) by @hahahahahayesyeseys
- fix(release): anchor desktop release notes at the previous desktop release ([#13960](https://github.com/QwenLM/qwen-code/pull/13960)) by @Jay0130-a
- test(web-shell): re-measure the transcript entry ceiling (#13982) ([#13985](https://github.com/QwenLM/qwen-code/pull/13985)) by @qwen-code-dev-bot
- fix(cli): report a spawn failure of the CLI child instead of exiting silently ([#13077](https://github.com/QwenLM/qwen-code/pull/13077)) by @drakeo338
- fix(ci): double the sdk-java MariaDB lane's per-host lock budget (#13989) ([#13991](https://github.com/QwenLM/qwen-code/pull/13991)) by @qwen-code-dev-bot
- fix(cli): drop the stale gate-close from the restored-shell-gate test ([#13983](https://github.com/QwenLM/qwen-code/pull/13983)) by @yiliang114
- fix(core): clean the folded cause before getErrorMessage caps the retained subagent error text ([#14008](https://github.com/QwenLM/qwen-code/pull/14008)) by @yiliang114
- fix(cli): load TOML custom commands saved with a UTF-8 BOM ([#13945](https://github.com/QwenLM/qwen-code/pull/13945)) by @Shizoqua
- fix(ci): recover reused runner checkouts and Java lock waits ([#14017](https://github.com/QwenLM/qwen-code/pull/14017)) by @yiliang114
- fix(core): strip a leading BOM before converting a TOML command ([#13975](https://github.com/QwenLM/qwen-code/pull/13975)) by @Bug-killer-prog
- fix(cli): give bare ↑/↓ back to input history in Virtualized History ([#14016](https://github.com/QwenLM/qwen-code/pull/14016)) by @chiga0
- fix(web-shell): hide the discontinued built-in OAuth model in Settings ([#13971](https://github.com/QwenLM/qwen-code/pull/13971)) by @Bug-killer-prog
- fix(cli): window the OpenTUI transcript to fix the blank-screen resume ([#13669](https://github.com/QwenLM/qwen-code/pull/13669)) by @chiga0
- fix(cli): keep the OpenTUI composer caret steady ([#13693](https://github.com/QwenLM/qwen-code/pull/13693)) by @chiga0
- fix(managed-agent): share title blankness and pin the lease-renewal clamp ([#13979](https://github.com/QwenLM/qwen-code/pull/13979)) by @yiliang114
- fix(managed-agent): count http/function result Hooks at child admission ([#13978](https://github.com/QwenLM/qwen-code/pull/13978)) by @yiliang114
- fix(cli): stop OpenTUI slash commands reading their own dispatch as busy ([#12960](https://github.com/QwenLM/qwen-code/pull/12960)) by @MohammedAlkindi
- fix(cli): recognize markdown fences only on matching lines ([#13331](https://github.com/QwenLM/qwen-code/pull/13331)) by @GoldArowana
- fix(sdk): strip terminal escapes from plaintext tool previews ([#12751](https://github.com/QwenLM/qwen-code/pull/12751)) by @sxh313
- fix(cli): split comma-separated --include-tools/--exclude-tools in mcp add ([#12985](https://github.com/QwenLM/qwen-code/pull/12985)) by @yanyukang2003-ux
- fix(web-shell): Ignore standalone whitespace assistant chunks ([#14031](https://github.com/QwenLM/qwen-code/pull/14031)) by @ytahdn
- fix(managed-agent): order a sender's commands by commit sequence, and make the member restart IT interrupt a live wait ([#14014](https://github.com/QwenLM/qwen-code/pull/14014)) by @wenshao
- fix(desktop): let Web Shell receive OS file drops ([#14053](https://github.com/QwenLM/qwen-code/pull/14053)) by @pomelo-nwu
- fix(managed-agent): numeric parity and family-list hoisting for publication families, with end-to-end admission and wedge witnesses ([#13815](https://github.com/QwenLM/qwen-code/pull/13815)) by @wenshao
- fix(cli): reject batch plan targets that alias the same path ([#14055](https://github.com/QwenLM/qwen-code/pull/14055)) by @yiliang114
- fix(managed-agent): close shell profiles after native file calls ([#14045](https://github.com/QwenLM/qwen-code/pull/14045)) by @doudouOUC
- fix(managed-agent): recover lost lifecycle detach replies ([#14039](https://github.com/QwenLM/qwen-code/pull/14039)) by @doudouOUC
- fix(serve): resume committed file results after runtime retirement ([#14059](https://github.com/QwenLM/qwen-code/pull/14059)) by @doudouOUC
- fix(release): raise the npm package unpacked-size budget to 160 MiB ([#14066](https://github.com/QwenLM/qwen-code/pull/14066)) by @qwen-code-dev-bot
- test(managed-agent): widen process-death observation windows in the operator recovery probe (#14072) ([#14079](https://github.com/QwenLM/qwen-code/pull/14079)) by @qwen-code-dev-bot
- fix(managed-agent): passively reattach child relay sessions after control-plane restart ([#14020](https://github.com/QwenLM/qwen-code/pull/14020)) by @yiliang114
- fix(desktop): keep desktop-latest release notes pointing at the current release ([#13900](https://github.com/QwenLM/qwen-code/pull/13900)) by @shpaker
- test(managed-agent): handle the procfs exit race in the operator recovery probe ([#14090](https://github.com/QwenLM/qwen-code/pull/14090)) by @wenshao
- test(serve): widen hosted approval inline-limit windows for CI contention (#14084) ([#14091](https://github.com/QwenLM/qwen-code/pull/14091)) by @qwen-code-dev-bot
- fix(ci): raise the Hosted MySQL fork and step budgets past the L4 class (#14125) ([#14128](https://github.com/QwenLM/qwen-code/pull/14128)) by @qwen-code-dev-bot
- test(managed-agent): Pin the history response size boundary ([#14111](https://github.com/QwenLM/qwen-code/pull/14111)) by @loglapa
- fix(cli): bound short OpenTUI scroll dialogs (MYWO-3, MYWO-7) ([#14034](https://github.com/QwenLM/qwen-code/pull/14034)) by @chiga0
- fix(managed-agent): Repair the Hosted storage-guard fixtures red since #14069 ([#14131](https://github.com/QwenLM/qwen-code/pull/14131)) by @yiliang114
- fix(acp): preserve cancellation intent across session recovery ([#13436](https://github.com/QwenLM/qwen-code/pull/13436)) by @yiliang114
- test(managed-agent): register storage for Hosted admission gates ([#14154](https://github.com/QwenLM/qwen-code/pull/14154)) by @yiliang114
- test(managed-agent): stabilize retraction snapshot verification ([#14151](https://github.com/QwenLM/qwen-code/pull/14151)) by @yiliang114
- fix(managed-agent): settle journal-only parked Harness turns on takeover (#13847) ([#14078](https://github.com/QwenLM/qwen-code/pull/14078)) by @wenshao
- test(managed-agent): wait for the published Snapshot before naming its Items ([#14156](https://github.com/QwenLM/qwen-code/pull/14156)) by @yiliang114
- fix(managed-agent): Wire OSS capture budgets into Hosted sessions ([#14124](https://github.com/QwenLM/qwen-code/pull/14124)) by @doudouOUC
- test(managed-agent): cover coordinator-only Hosted restart ([#14155](https://github.com/QwenLM/qwen-code/pull/14155)) by @yiliang114
- fix(build): re-apply the ink patch when install skipped lifecycle scripts ([#14170](https://github.com/QwenLM/qwen-code/pull/14170)) by @yiliang114
- fix(cli): preserve Unicode queries in at completion ([#13866](https://github.com/QwenLM/qwen-code/pull/13866)) by @dakjdakd
- fix(sdk-python): resolve Windows command shims on the effective PATH ([#13862](https://github.com/QwenLM/qwen-code/pull/13862)) by @dakjdakd
- fix(cli): gate non-interactive /update installs on enableAutoUpdate ([#13665](https://github.com/QwenLM/qwen-code/pull/13665)) by @fengyue-xve
- fix(core): preserve fuzzy edit line boundaries ([#13484](https://github.com/QwenLM/qwen-code/pull/13484)) by @GoldArowana
- fix(sdk): release reconnect transports created after disposal ([#13864](https://github.com/QwenLM/qwen-code/pull/13864)) by @dakjdakd
- fix(sdk-java): get the MariaDB lane past #13996's schema, recovery IT and baseline witness ([#14177](https://github.com/QwenLM/qwen-code/pull/14177)) by @wenshao
- fix(core): resolve ${CLAUDE_PLUGIN_ROOT} in plugin markdown without hooks ([#14194](https://github.com/QwenLM/qwen-code/pull/14194)) by @yiliang114
- fix(ci): repair Java backlog and schema/Hosted test failures ([#14178](https://github.com/QwenLM/qwen-code/pull/14178)) by @yiliang114
- fix(ci): re-pin Java gate CI tests to the daily-trigger shape (#14223) ([#14227](https://github.com/QwenLM/qwen-code/pull/14227)) by @qwen-code-dev-bot
- fix(sdk-java): restore session-root materialization in acquireWriter (#14224) ([#14228](https://github.com/QwenLM/qwen-code/pull/14228)) by @qwen-code-dev-bot
- fix(core): keep Artifact guidance out of record_artifact description ([#14206](https://github.com/QwenLM/qwen-code/pull/14206)) by @zjgzx1988
- fix(managed-agent): settle the monitor loop when its resume finds a settled record ([#14074](https://github.com/QwenLM/qwen-code/pull/14074)) by @wenshao
- fix(ci): repair daily failure reporting and contract guards ([#14238](https://github.com/QwenLM/qwen-code/pull/14238)) by @yiliang114
- fix(ci): repin the sdk-java test job's MAVEN_ARGS count for the checkstyle gate (#14247) ([#14258](https://github.com/QwenLM/qwen-code/pull/14258)) by @qwen-code-dev-bot
- fix(sdk-java): Order the MQ3 gate's imports for the new checkstyle rules ([#14253](https://github.com/QwenLM/qwen-code/pull/14253)) by @wenshao
- fix(core): select the DashScope provider for Model Studio workspace domains ([#14245](https://github.com/QwenLM/qwen-code/pull/14245)) by @qqqys
- fix(managed-agent): close the critical R2 review findings on #12692 ([#13325](https://github.com/QwenLM/qwen-code/pull/13325)) by @wenshao
- fix(core): surface the provider request id on bodyless API errors ([#14133](https://github.com/QwenLM/qwen-code/pull/14133)) by @yiliang114
- fix(managed-agent): hand one run's session messages over in send order ([#14235](https://github.com/QwenLM/qwen-code/pull/14235)) by @wenshao
- fix(Managed agent): settle never-started background dispatches in the live turn ([#14021](https://github.com/QwenLM/qwen-code/pull/14021)) by @yiliang114
- fix(core): keep the git snapshot out of the system prompt ([#14255](https://github.com/QwenLM/qwen-code/pull/14255)) by @qqqys
- fix(ci): gate Desktop and Java SDK releases on checks of the release commit ([#14259](https://github.com/QwenLM/qwen-code/pull/14259)) by @yiliang114
- fix(serve): align Hosted team delivery answers ([#14267](https://github.com/QwenLM/qwen-code/pull/14267)) by @yiliang114
- fix(ci): drain Hosted test turns and repair nightly browser checks ([#14275](https://github.com/QwenLM/qwen-code/pull/14275)) by @yiliang114
- fix(cli): close post-merge takeover findings from the #13083 review ([#13188](https://github.com/QwenLM/qwen-code/pull/13188)) by @wenshao
- fix(vscode): move conversation payloads out of globalState ([#14285](https://github.com/QwenLM/qwen-code/pull/14285)) by @yiliang114

#### Documentation

- Adds design documentation for managed-agent team member commands, plan approval, and shutdown on the Hosted path. ([#13912](https://github.com/QwenLM/qwen-code/pull/13912)) by @wenshao
- docs(managed-agent): Resolve the EventTransport §5.1 LiteTopic verification ledger ([#13927](https://github.com/QwenLM/qwen-code/pull/13927)) by @wenshao
- docs(managed-agent): Resolve the EventTransport §11 routing and wake-carrier questions ([#13933](https://github.com/QwenLM/qwen-code/pull/13933)) by @wenshao
- Adds documentation planning the EventTransport MQ2 Java producer/consumer wiring into four independently reviewable sub-slices. ([#13939](https://github.com/QwenLM/qwen-code/pull/13939)) by @wenshao
- docs(sdk): clarify empty core-tool allowlists across SDKs ([#13949](https://github.com/QwenLM/qwen-code/pull/13949)) by @Zhangchenhao-111
- docs: record local tool visibility comparison and verification steps ([#13767](https://github.com/QwenLM/qwen-code/pull/13767)) by @yiliang114
- docs(readme): simplify evaluation overview and refine trend chart ([#14093](https://github.com/QwenLM/qwen-code/pull/14093)) by @pomelo-nwu
- docs(cli): stop naming Terminal.app in the arrowKeysScrollTranscript description ([#14092](https://github.com/QwenLM/qwen-code/pull/14092)) by @yiliang114
- docs(runtime-broker): design Workspace-resident Managed Tool Runtime ([#14214](https://github.com/QwenLM/qwen-code/pull/14214)) by @doudouOUC
- docs: remind to update workflow meta-tests when changing CI workflows ([#14239](https://github.com/QwenLM/qwen-code/pull/14239)) by @yiliang114
- docs(design): drop stray conflict markers from the actor-roles design ([#14270](https://github.com/QwenLM/qwen-code/pull/14270)) by @doudouOUC

#### Internal Changes

- Adds internal FG7 fault-gate tests that verify managed-agent channel behavior during control-plane and provider failures. ([#13839](https://github.com/QwenLM/qwen-code/pull/13839)) by @wenshao
- Improves test stability for child-Workspace Git layout validation by avoiding a possible directory-name collision. ([#13844](https://github.com/QwenLM/qwen-code/pull/13844)) by @qwen-code-dev-bot
- test(integration): sync the updatedInput ask approval on the dialog, not the tool row (#13849) ([#13855](https://github.com/QwenLM/qwen-code/pull/13855)) by @qwen-code-dev-bot
- Raises the Web Shell transcript entry size ceiling after selection-copy strings increased bundle size, with no production behavior change. ([#13964](https://github.com/QwenLM/qwen-code/pull/13964)) by @qwen-code-dev-bot
- test(runtime-broker): budget the 1 MiB tool round trips past the request deadline ([#13990](https://github.com/QwenLM/qwen-code/pull/13990)) by @yiliang114
- test(managed-agent): clean up recovery fixtures after probe failures ([#14018](https://github.com/QwenLM/qwen-code/pull/14018)) by @yiliang114
- test(managed-agent): stabilize publication and API contract fixtures ([#14012](https://github.com/QwenLM/qwen-code/pull/14012)) by @yiliang114
- test(managed-agent): land the deferred findings from the definition-execution review ([#13980](https://github.com/QwenLM/qwen-code/pull/13980)) by @yiliang114
- test(core): cover unfinished invocation guard before turn reclamation ([#13257](https://github.com/QwenLM/qwen-code/pull/13257)) by @jayfeng7
- refactor(core): one record/array gate for file-history snapshot payloads ([#13981](https://github.com/QwenLM/qwen-code/pull/13981)) by @yiliang114
- test(managed-agent): deflake the transient verification retry rescan (#14037) ([#14042](https://github.com/QwenLM/qwen-code/pull/14042)) by @qwen-code-dev-bot
- Add SerpApi to web search MCP services list ([#13104](https://github.com/QwenLM/qwen-code/pull/13104)) by @pulkitchowdry
- test(managed-agent): fix the shell lifecycle recovery journal-head assertions (#14103) ([#14108](https://github.com/QwenLM/qwen-code/pull/14108)) by @qwen-code-dev-bot
- test(serve): widen hosted recovery waitFor windows for CI contention (#14101) ([#14107](https://github.com/QwenLM/qwen-code/pull/14107)) by @qwen-code-dev-bot
- test(managed-agent): Run the EventTransport fault rows against a real RocketMQ broker (MQ2d) ([#14109](https://github.com/QwenLM/qwen-code/pull/14109)) by @wenshao
- test(integration): Cover a completing write_file tool call over ACP ([#14144](https://github.com/QwenLM/qwen-code/pull/14144)) by @yiliang114
- test(managed-agent): retry the team-lead hosted boot past the free-port race ([#14153](https://github.com/QwenLM/qwen-code/pull/14153)) by @yiliang114
- refactor(core): give the Code Mode tool-result stamp a single owner ([#13666](https://github.com/QwenLM/qwen-code/pull/13666)) by @fengyue-xve
- test(ci): pin the main-failure watcher's whole job condition ([#14233](https://github.com/QwenLM/qwen-code/pull/14233)) by @wenshao
- chore: adopt qwen-code-checks.xml and fix all checkstyle violations ([#14186](https://github.com/QwenLM/qwen-code/pull/14186)) by @doudouOUC
- test(managed-agent): Run the EventTransport fault matrix against two nodes (MQ3) ([#14242](https://github.com/QwenLM/qwen-code/pull/14242)) by @wenshao
- test(cli): skip the chmod-based tests where permission bits do not bind ([#14162](https://github.com/QwenLM/qwen-code/pull/14162)) by @wenshao
- refactor(runtime-broker): name the local-process kind and Workspace isolation policy ([#14254](https://github.com/QwenLM/qwen-code/pull/14254)) by @doudouOUC
- test(managed-agent): gate G3 Step 3 recovery, model-round takeover and control-plane fencing ([#14181](https://github.com/QwenLM/qwen-code/pull/14181)) by @wenshao
- diagnostics(ci): capture RocketMQ latency stages separately ([#14241](https://github.com/QwenLM/qwen-code/pull/14241)) by @yiliang114
- refactor(managed-agent): Reuse Apache Commons utilities ([#14280](https://github.com/QwenLM/qwen-code/pull/14280)) by @doudouOUC

### New Contributors

- @ZedingZhang made their first contribution in [#13602](https://github.com/QwenLM/qwen-code/pull/13602)
- @Zhangchenhao-111 made their first contribution in [#13949](https://github.com/QwenLM/qwen-code/pull/13949)
- @hahahahahayesyeseys made their first contribution in [#13695](https://github.com/QwenLM/qwen-code/pull/13695)
- @Jay0130-a made their first contribution in [#13960](https://github.com/QwenLM/qwen-code/pull/13960)
- @drakeo338 made their first contribution in [#13077](https://github.com/QwenLM/qwen-code/pull/13077)
- @MohammedAlkindi made their first contribution in [#12960](https://github.com/QwenLM/qwen-code/pull/12960)
- @jayfeng7 made their first contribution in [#13257](https://github.com/QwenLM/qwen-code/pull/13257)
- @yanyukang2003-ux made their first contribution in [#12985](https://github.com/QwenLM/qwen-code/pull/12985)
- @shpaker made their first contribution in [#13900](https://github.com/QwenLM/qwen-code/pull/13900)
- @pulkitchowdry made their first contribution in [#13104](https://github.com/QwenLM/qwen-code/pull/13104)
- @loglapa made their first contribution in [#14111](https://github.com/QwenLM/qwen-code/pull/14111)
- @dakjdakd made their first contribution in [#13866](https://github.com/QwenLM/qwen-code/pull/13866)
- @fengyue-xve made their first contribution in [#13665](https://github.com/QwenLM/qwen-code/pull/13665)

**Full Changelog**: https://github.com/QwenLM/qwen-code/compare/v0.25.1...v0.25.2

## [0.25.1](https://github.com/QwenLM/qwen-code/releases/tag/v0.25.1) - 2026-10-11

### Highlights

_See the complete change list below._

### Breaking Changes

No known breaking changes.

### Complete Change List

#### Features

- Restores the selected text-only connection and validated session or workspace route after Android Activity recreation, while preserving explicit retry screens after failures. ([#12247](https://github.com/QwenLM/qwen-code/pull/12247)) by @jabrailkhalil
- Improves mobile profile screen accessibility with clearer connection actions, editor labels, validation announcements, and scrollable storage recovery. ([#12129](https://github.com/QwenLM/qwen-code/pull/12129)) by @jabrailkhalil
- Adds an experimental Kubernetes CSI-backed runtime that validates workspaces, persists pod identity, and records durable worker acknowledgements for managed sessions. ([#13289](https://github.com/QwenLM/qwen-code/pull/13289)) by @doudouOUC
- Adds background Shell and Monitor capabilities to the Managed Agent runtime, enabling durable background shell sessions and task event reporting. ([#13265](https://github.com/QwenLM/qwen-code/pull/13265)) by @wenshao
- Web Shell /btw side can now create independent side-task conversations in a parent session's secondary workspace, including while the parent is responding. ([#13468](https://github.com/QwenLM/qwen-code/pull/13468)) by @wenshao
- Agent and Goal coordination tools are now deferred by default and discovered on demand, reducing unnecessary tool declarations in ordinary tool-call sessions. ([#13033](https://github.com/QwenLM/qwen-code/pull/13033)) by @yiliang114
- Local Managed Agent runtime tool outcomes are now durably recorded, including parameters, receipts, and checkpoints, before results are returned to the model. ([#13291](https://github.com/QwenLM/qwen-code/pull/13291)) by @wenshao
- Hosted approval requests can now include bounded previews of file and shell input, exposed through public and WebShell APIs with truncation metadata. ([#13400](https://github.com/QwenLM/qwen-code/pull/13400)) by @yiliang114
- Lets creators change a Workspace-bound Managed Session's working directory through a durable, idempotent operation. ([#13247](https://github.com/QwenLM/qwen-code/pull/13247)) by @wenshao
- Adds read-only glob file discovery to Hosted Workspace /2 profiles while keeping searches inside the session working directory. ([#13166](https://github.com/QwenLM/qwen-code/pull/13166)) by @yiliang114
- Adds planned Stage H5 agent channel API route shapes and persistence tables for channel routes and outbound deliveries. ([#13497](https://github.com/QwenLM/qwen-code/pull/13497)) by @wenshao
- feat(web-shell): take back a cancelled prompt that produced nothing ([#13488](https://github.com/QwenLM/qwen-code/pull/13488)) by @wenshao
- feat(hosted): show captured inputs in native approval cards ([#13407](https://github.com/QwenLM/qwen-code/pull/13407)) by @yiliang114
- feat(managed-agent): EventTransport message-envelope contract ([#13498](https://github.com/QwenLM/qwen-code/pull/13498)) by @wenshao
- feat(managed-agent): adopt the next Hosted Harness generation (G3) ([#13174](https://github.com/QwenLM/qwen-code/pull/13174)) by @wenshao
- feat(managed-agent): enumerate the public and WebShell surface with an admission gate ([#13543](https://github.com/QwenLM/qwen-code/pull/13543)) by @wenshao
- feat(managed-agent): H4a child agent and child acceptance record contract ([#13505](https://github.com/QwenLM/qwen-code/pull/13505)) by @wenshao
- feat(managed-agent): give Hosted turns the Workspace's project context ([#13168](https://github.com/QwenLM/qwen-code/pull/13168)) by @yiliang114
- feat(managed-agent): H6a schedule and automation run record contract ([#13536](https://github.com/QwenLM/qwen-code/pull/13536)) by @wenshao
- feat(managed-agent): H5a channel route and delivery record contract ([#13548](https://github.com/QwenLM/qwen-code/pull/13548)) by @wenshao
- feat(web-shell): Add fullscreen viewing for history tables ([#13589](https://github.com/QwenLM/qwen-code/pull/13589)) by @wenshao
- feat(managed-agent): prove Shell process-group stops with a worker ledger (M5c) ([#13352](https://github.com/QwenLM/qwen-code/pull/13352)) by @wenshao
- feat(managed-agent): add W1c offline workspace migration ([#13260](https://github.com/QwenLM/qwen-code/pull/13260)) by @doudouOUC
- feat(agents): session-centric multi-agent collaboration ([#13467](https://github.com/QwenLM/qwen-code/pull/13467)) by @yiliang114
- feat(managed-agent): add reliable ACTIVE Workspace deletion (L3) ([#13354](https://github.com/QwenLM/qwen-code/pull/13354)) by @doudouOUC
- feat(hooks): apply PreToolUse updatedInput with full revalidation ([#13442](https://github.com/QwenLM/qwen-code/pull/13442)) by @qqqys
- feat(web-shell): add trajectory search and diagnostic filters ([#13264](https://github.com/QwenLM/qwen-code/pull/13264)) by @qqqys
- feat(web-shell): restore aggregated workspace hosts in sidebar ([#13677](https://github.com/QwenLM/qwen-code/pull/13677)) by @yiliang114
- feat(managed-agent): persist workspace actor roles and session owners ([#13544](https://github.com/QwenLM/qwen-code/pull/13544)) by @wenshao
- feat(managed-agent): H4b child Session runtime ([#13550](https://github.com/QwenLM/qwen-code/pull/13550)) by @wenshao
- feat(web-shell): browse earlier trajectory windows ([#13716](https://github.com/QwenLM/qwen-code/pull/13716)) by @qqqys
- feat(agents): remove the thread backend and run A2A on sessions ([#13583](https://github.com/QwenLM/qwen-code/pull/13583)) by @yiliang114
- feat(trajectory): preserve model request execution identity ([#13740](https://github.com/QwenLM/qwen-code/pull/13740)) by @qqqys
- feat(managed-agent): H5b/H5c channel runtime for the email reference adapter ([#13572](https://github.com/QwenLM/qwen-code/pull/13572)) by @wenshao
- feat(managed-agent): add opt-in production replay-floor advancement for Session event retention (#12380) ([#13621](https://github.com/QwenLM/qwen-code/pull/13621)) by @qwen-code-dev-bot
- feat(managed-agent): H4c workflow child kind and child launch budget ([#13754](https://github.com/QwenLM/qwen-code/pull/13754)) by @wenshao
- feat(managed-agent): enforce workspace actor roles across the bound-Session surface ([#13545](https://github.com/QwenLM/qwen-code/pull/13545)) by @wenshao
- feat(managed-agent): H6b/H6c automation runtime for persistent definitions ([#13598](https://github.com/QwenLM/qwen-code/pull/13598)) by @wenshao
- feat(core): record prompt execution context ([#13712](https://github.com/QwenLM/qwen-code/pull/13712)) by @ytahdn
- feat(managed-agent): H4d-a session message record contract and child continuation rules ([#13786](https://github.com/QwenLM/qwen-code/pull/13786)) by @wenshao
- feat(managed-agent): H4e-a team record contract ([#13811](https://github.com/QwenLM/qwen-code/pull/13811)) by @wenshao
- feat(managed-agent): child Workspace capability for managed child Sessions (#13753 I1) ([#13781](https://github.com/QwenLM/qwen-code/pull/13781)) by @wenshao
- feat(trajectory): record and replay request lifecycle (PR6B) ([#13755](https://github.com/QwenLM/qwen-code/pull/13755)) by @qqqys
- feat(managed-agent): restart-recoverable foreground child wait (fixes #13708) ([#13769](https://github.com/QwenLM/qwen-code/pull/13769)) by @wenshao
- feat(web-shell): connect saved daemons simultaneously, no-flash host switching (#13727) ([#13739](https://github.com/QwenLM/qwen-code/pull/13739)) by @yiliang114
- feat(managed-agent): H4e-b1 lead-side team runtime ([#13824](https://github.com/QwenLM/qwen-code/pull/13824)) by @wenshao
- feat(managed-agent): H4f public task cancel for child agent tasks ([#13823](https://github.com/QwenLM/qwen-code/pull/13823)) by @wenshao
- feat(trajectory): record native tool execution lifecycles ([#13836](https://github.com/QwenLM/qwen-code/pull/13836)) by @qqqys
- feat(managed-agent): worktree admission for managed child agents (#13753 I2) ([#13841](https://github.com/QwenLM/qwen-code/pull/13841)) by @wenshao
- feat(managed-agent): H4d-b session message runtime ([#13822](https://github.com/QwenLM/qwen-code/pull/13822)) by @wenshao
- feat(mods): run experimental headless Mod commands ([#13843](https://github.com/QwenLM/qwen-code/pull/13843)) by @qqqys
- feat(managed-agent): enable the H4e-b1 team domains after the physical pass ([#13846](https://github.com/QwenLM/qwen-code/pull/13846)) by @wenshao
- feat(managed-agent): Collect retired stream-capture tool outputs (#13534) ([#13554](https://github.com/QwenLM/qwen-code/pull/13554)) by @wenshao
- feat(managed-agent): execute pinned AgentDefinition revisions ([#13530](https://github.com/QwenLM/qwen-code/pull/13530)) by @yiliang114
- feat(core): Keep complete file reads on one opened source ([#13776](https://github.com/QwenLM/qwen-code/pull/13776)) by @doudouOUC
- feat(managed-agent): support WebShell session cwd changes ([#13760](https://github.com/QwenLM/qwen-code/pull/13760)) by @doudouOUC
- feat(web-shell): add Send now for queued mid-turn messages ([#13681](https://github.com/QwenLM/qwen-code/pull/13681)) by @wenshao

#### Bug Fixes

- Replaces a selected remote host in Web Shell without losing agent bindings by revoking the old credential and moving bindings to the new host. ([#13430](https://github.com/QwenLM/qwen-code/pull/13430)) by @yiliang114
- Adds a 60-second wait before retrying E2E build artifact downloads to reduce false failures from immediate back-to-back attempts. ([#13292](https://github.com/QwenLM/qwen-code/pull/13292)) by @qwen-code-dev-bot
- Makes yamllint and shellcheck CI lanes fail clearly when the git file list is empty instead of silently passing or showing misleading errors. ([#12650](https://github.com/QwenLM/qwen-code/pull/12650)) by @qwen-code-dev-bot
- Improves managed-agent SSE delivery by using Condition-based waiting instead of pinning virtual-thread carriers. ([#13402](https://github.com/QwenLM/qwen-code/pull/13402)) by @wenshao
- Prevents managed-agent harness attachment creation from blocking concurrent map monitors, avoiding virtual-thread carrier pinning under cold bursts. ([#13403](https://github.com/QwenLM/qwen-code/pull/13403)) by @wenshao
- Fixes /context detail so per-tool MCP rows are scaled consistently and add up to the MCP tools row on both estimate and provider-count paths. ([#13390](https://github.com/QwenLM/qwen-code/pull/13390)) by @Shizoqua
- Aligns memory-index prompt loading with the writer budget so oversized entries are omitted whole and later complete entries remain available in order. ([#13315](https://github.com/QwenLM/qwen-code/pull/13315)) by @beibeihk
- Fixes vim-mode clipboard paste on Windows by making clipboard reads more reliable with PowerShell UTF-8 output, a longer timeout, and normalized line endings. ([#13198](https://github.com/QwenLM/qwen-code/pull/13198)) by @Bug-killer-prog
- Stops automatic QWEN.md and AGENTS.md discovery at the Git root so files in parent directories above the repository no longer enter requests. ([#13381](https://github.com/QwenLM/qwen-code/pull/13381)) by @agammann
- Extension Git operations no longer stall waiting for interactive credentials; unauthenticated sources now fail immediately. ([#13454](https://github.com/QwenLM/qwen-code/pull/13454)) by @yiliang114
- Settings file replacement now preserves the existing file's POSIX permission bits under stricter umask, improving safety and consistency when saving settings. ([#13293](https://github.com/QwenLM/qwen-code/pull/13293)) by @doudouOUC
- Fixes WeChat login QR code generation by sending required iLink headers with the request. ([#13482](https://github.com/QwenLM/qwen-code/pull/13482)) by @yiliang114
- Recognizes llama.cpp context-overflow wording so compaction runs instead of looping on HTTP 400. ([#13421](https://github.com/QwenLM/qwen-code/pull/13421)) by @yiliang114
- Recovers complete function-style XML tool calls so they execute instead of remaining assistant text. ([#13437](https://github.com/QwenLM/qwen-code/pull/13437)) by @yiliang114
- Honors memory.agentMaxTurns in user-scoped memory dream and restricts turn/timeout limits to trusted operator settings. ([#13462](https://github.com/QwenLM/qwen-code/pull/13462)) by @yiliang114
- Prevents MCP permission rules for one server from authorizing a different colliding server. ([#12531](https://github.com/QwenLM/qwen-code/pull/12531)) by @yiliang114
- Fixes web-shell managed session UI correctness issues including stale error banners, turn settling, pending-prompt handling, session switching, and provider rebuild behavior. ([#13342](https://github.com/QwenLM/qwen-code/pull/13342)) by @wenshao
- Makes main-branch CI failures caused only by GitHub infrastructure issues rerun failed jobs once instead of filing an autofix issue. ([#13512](https://github.com/QwenLM/qwen-code/pull/13512)) by @qwen-code-dev-bot
- fix(core): keep nested tool_call arguments open on Responses; name the target in bridged validation errors ([#12901](https://github.com/QwenLM/qwen-code/pull/12901)) by @yiliang114
- Ensures memory agent budget settings are honored only from User, System, and SystemDefaults scopes, with workspace values ignored and warned. ([#13508](https://github.com/QwenLM/qwen-code/pull/13508)) by @yiliang114
- Prevents an XML tool call quoted inside a parameter value from being dispatched as a real tool call. ([#13515](https://github.com/QwenLM/qwen-code/pull/13515)) by @yiliang114
- fix(ci): raise the Hosted verify step ceiling above its failsafe fork timeout (#13503) ([#13504](https://github.com/QwenLM/qwen-code/pull/13504)) by @qwen-code-dev-bot
- fix(ci): sweep stale pool residue before sdk-java checkouts ([#13507](https://github.com/QwenLM/qwen-code/pull/13507)) by @qwen-code-dev-bot
- fix(managed-agent): check the replay before publishing a domain record ([#13376](https://github.com/QwenLM/qwen-code/pull/13376)) by @wenshao
- fix(core): key the models.dev catalog under dotted as well as dashed ids ([#13299](https://github.com/QwenLM/qwen-code/pull/13299)) by @yiliang114
- fix(mobile): resolve document providers once per selection ([#13147](https://github.com/QwenLM/qwen-code/pull/13147)) by @jabrailkhalil
- fix(managed-agent): close the three Critical H0c follow-ups from #13300 ([#13355](https://github.com/QwenLM/qwen-code/pull/13355)) by @wenshao
- fix(core): stop advertising unsupported LSP dynamic registration ([#13494](https://github.com/QwenLM/qwen-code/pull/13494)) by @shenyankm
- fix(core): stop JSONL prefix reads when their budget is met ([#13486](https://github.com/QwenLM/qwen-code/pull/13486)) by @GoldArowana
- fix(web-shell): escape control characters in the managed approval args preview ([#13549](https://github.com/QwenLM/qwen-code/pull/13549)) by @yiliang114
- fix(core): budget side-query output tokens against the resolved context window ([#13244](https://github.com/QwenLM/qwen-code/pull/13244)) by @yiliang114
- fix(agent): enforce per-model concurrency cap on foreground sub-agents ([#12461](https://github.com/QwenLM/qwen-code/pull/12461)) by @Andrea-Bruno
- fix(runtime-broker): keep the HTTP exchange cancel off the deadline completion path ([#13562](https://github.com/QwenLM/qwen-code/pull/13562)) by @wenshao
- fix(ci): skip millisecond latency budgets on the release ECS pool (#13541) ([#13547](https://github.com/QwenLM/qwen-code/pull/13547)) by @qwen-code-dev-bot
- fix(docs): apply Prettier formatting to the daemon event schema (#13573) ([#13580](https://github.com/QwenLM/qwen-code/pull/13580)) by @qwen-code-dev-bot
- fix(acp): preserve branch checkpoints after Code Mode turns ([#13574](https://github.com/QwenLM/qwen-code/pull/13574)) by @yiliang114
- fix(web-shell): allow deleting queued prompts during admission ([#13594](https://github.com/QwenLM/qwen-code/pull/13594)) by @yiliang114
- fix(serve): invalidate the Hosted Workspace context on instruction-file changes ([#13605](https://github.com/QwenLM/qwen-code/pull/13605)) by @yiliang114
- fix(web-shell): follow an accepted approval answer to its terminal operation ([#13609](https://github.com/QwenLM/qwen-code/pull/13609)) by @yiliang114
- fix(managed-agent): commit oversized message records as inline chunks ([#13375](https://github.com/QwenLM/qwen-code/pull/13375)) by @wenshao
- fix(ci): classify runner-acquisition failure as infrastructure (#13622) ([#13626](https://github.com/QwenLM/qwen-code/pull/13626)) by @qwen-code-dev-bot
- fix(web-shell): sanitise model-supplied text at the approval card's sibling render sites ([#13578](https://github.com/QwenLM/qwen-code/pull/13578)) by @yiliang114
- fix(feishu): preserve text and clean up failed inbound file writes ([#13337](https://github.com/QwenLM/qwen-code/pull/13337)) by @jabrailkhalil
- fix(managed-agent): clear successful Workspace migration diagnostics ([#13655](https://github.com/QwenLM/qwen-code/pull/13655)) by @doudouOUC
- fix(managed-agent): stop a bound Turn under refused authorization ([#13163](https://github.com/QwenLM/qwen-code/pull/13163)) by @yiliang114
- fix(acp): include stored attachment paths in model context ([#13668](https://github.com/QwenLM/qwen-code/pull/13668)) by @ytahdn
- fix(core): preserve GLM vision metadata for dashed model IDs ([#13651](https://github.com/QwenLM/qwen-code/pull/13651)) by @yiliang114
- fix(goals): separate aggregate summaries from external facts ([#13575](https://github.com/QwenLM/qwen-code/pull/13575)) by @yiliang114
- fix(core): hide the hook child console on Windows ([#13670](https://github.com/QwenLM/qwen-code/pull/13670)) by @yiliang114
- fix(acp-bridge): keep local published file artifacts ephemeral ([#12395](https://github.com/QwenLM/qwen-code/pull/12395)) by @zjgzx1988
- fix(workflow): show results and failures in /workflows run details ([#13646](https://github.com/QwenLM/qwen-code/pull/13646)) by @qqqys
- fix(core): gate discovery hints on registered capabilities ([#13576](https://github.com/QwenLM/qwen-code/pull/13576)) by @yiliang114
- fix(memory): preserve the prompt prefix when memory indexes change ([#13521](https://github.com/QwenLM/qwen-code/pull/13521)) by @yiliang114
- fix(core): surface PreToolUse ask content on MCP tool confirmations (#13687) ([#13697](https://github.com/QwenLM/qwen-code/pull/13697)) by @yiliang114
- fix(web-shell): preserve artifact cards during reconnect ([#13714](https://github.com/QwenLM/qwen-code/pull/13714)) by @ytahdn
- fix(web-shell): allow downloading changed workspace artifacts ([#13718](https://github.com/QwenLM/qwen-code/pull/13718)) by @ytahdn
- fix(browser-use): fail fast when no Native Messaging host can be registered ([#13699](https://github.com/QwenLM/qwen-code/pull/13699)) by @yiliang114
- fix(web-shell): Select worktree mode without extra confirmation ([#13607](https://github.com/QwenLM/qwen-code/pull/13607)) by @wenshao
- fix(web-shell): show workspace artifacts by their filename ([#13672](https://github.com/QwenLM/qwen-code/pull/13672)) by @zjgzx1988
- fix(cli): preserve complete Hosted no-tool model Parts ([#13750](https://github.com/QwenLM/qwen-code/pull/13750)) by @doudouOUC
- fix(ci): raise the O4 gate step ceiling above its failsafe fork timeout (#13684) ([#13688](https://github.com/QwenLM/qwen-code/pull/13688)) by @qwen-code-dev-bot
- fix(verify-pr): drop the stale "ships no JDK" claim from the Java lane guidance (#13791) ([#13792](https://github.com/QwenLM/qwen-code/pull/13792)) by @qwen-code-dev-bot
- fix(release): reclaim docker disk and gate the data root before the sandbox image build (#13479) ([#13481](https://github.com/QwenLM/qwen-code/pull/13481)) by @qwen-code-dev-bot
- fix(managed-agent): unblock H3 background Shell and Monitor start path ([#13789](https://github.com/QwenLM/qwen-code/pull/13789)) by @wenshao
- fix(core): leave unknown ${identifier} placeholders literal in subagent prompts ([#13694](https://github.com/QwenLM/qwen-code/pull/13694)) by @yiliang114
- fix(mcp): discover tools on the readResource lazy-spawn path ([#13806](https://github.com/QwenLM/qwen-code/pull/13806)) by @yiliang114
- fix(cli): match ink's OpenTUI popup geometry and completion truncation ([#12559](https://github.com/QwenLM/qwen-code/pull/12559)) by @chiga0
- fix(ci): bound E2E sandbox image cleanup ([#13686](https://github.com/QwenLM/qwen-code/pull/13686)) by @zonemeen
- fix(ci): reject unsupported Bash in workflow size checks ([#13470](https://github.com/QwenLM/qwen-code/pull/13470)) by @zonemeen
- fix(web-shell): collapse background results with turn steps ([#13825](https://github.com/QwenLM/qwen-code/pull/13825)) by @ytahdn
- fix(managed-agent): answer journal-only calls on every interrupted-turn route ([#13829](https://github.com/QwenLM/qwen-code/pull/13829)) by @wenshao
- fix(core): suppress trailing orphan thinking tags in prose ([#13600](https://github.com/QwenLM/qwen-code/pull/13600)) by @yiliang114
- fix(core): make lazy-spawn MCP discovery best-effort ([#13828](https://github.com/QwenLM/qwen-code/pull/13828)) by @yiliang114
- fix(browser-use): report Windows as unsupported instead of advising an install ([#13675](https://github.com/QwenLM/qwen-code/pull/13675)) by @yiliang114
- fix(managed-agent): observe background-process exits at Session re-acquire ([#13830](https://github.com/QwenLM/qwen-code/pull/13830)) by @wenshao
- fix(permissions): escalate repeated destructive-command denials to manual approval ([#13636](https://github.com/QwenLM/qwen-code/pull/13636)) by @yiliang114
- fix(core): surface failed or unavailable LSP diagnostics as errors ([#13128](https://github.com/QwenLM/qwen-code/pull/13128)) by @yiliang114
- fix(managed-agent): harden the managed panel failure lifecycle and worker path containment ([#13179](https://github.com/QwenLM/qwen-code/pull/13179)) by @wenshao
- fix(core): close Managed session correctness gaps from #12693 post-merge review ([#13332](https://github.com/QwenLM/qwen-code/pull/13332)) by @wenshao
- fix(session): reserve retained snapshot prompt identities on resume ([#13729](https://github.com/QwenLM/qwen-code/pull/13729)) by @yiliang114
- fix(runtime): retain CSI mount identity through directory resolution ([#13772](https://github.com/QwenLM/qwen-code/pull/13772)) by @doudouOUC
- fix(managed-agent): reconcile approval delivery and concurrent session titles ([#13682](https://github.com/QwenLM/qwen-code/pull/13682)) by @yiliang114
- fix(hosted): Count future result-hook mounts at child admission ([#13773](https://github.com/QwenLM/qwen-code/pull/13773)) by @yiliang114
- fix(managed-agent): settle the deferred review findings of PR #13352 ([#13630](https://github.com/QwenLM/qwen-code/pull/13630)) by @wenshao
- fix(core): tell the parent model why a foreground subagent stopped ([#13624](https://github.com/QwenLM/qwen-code/pull/13624)) by @yiliang114

#### Performance

- Speeds up full extension scans by loading extension directories in bounded parallel batches while preserving order and error behavior. ([#13379](https://github.com/QwenLM/qwen-code/pull/13379)) by @callmeYe

#### Documentation

- Adds Stage H4/H5/H6 slice design documents for managed agents, channels, and automation. ([#13499](https://github.com/QwenLM/qwen-code/pull/13499)) by @wenshao
- Adds English and Chinese design documentation for the optional cross-node EventTransport based on message queues. ([#13500](https://github.com/QwenLM/qwen-code/pull/13500)) by @wenshao
- Repairs managed-agent documentation findings from the R2 review, fixing stale links, port guidance, stage labels, and incorrect claims. ([#13343](https://github.com/QwenLM/qwen-code/pull/13343)) by @wenshao
- docs(serve): fix stale permission-route note and document pending-prompt events ([#13281](https://github.com/QwenLM/qwen-code/pull/13281)) by @LUOSENGWA
- docs(managed-agent): add the delivery ledger for #12380 ([#13565](https://github.com/QwenLM/qwen-code/pull/13565)) by @wenshao
- docs(troubleshooting): add a "connection resets on some networks" entry (TLS-stack-selective middleboxes) ([#13235](https://github.com/QwenLM/qwen-code/pull/13235)) by @LUOSENGWA
- docs(managed-agent): bring the delivery ledger up to main d0ddd020c8 ([#13593](https://github.com/QwenLM/qwen-code/pull/13593)) by @wenshao
- docs(serve): fix Prettier formatting in the daemon event schema (#13585) ([#13587](https://github.com/QwenLM/qwen-code/pull/13587)) by @qwen-code-dev-bot
- docs(managed-agent): link every PR and issue reference in the delivery ledger ([#13631](https://github.com/QwenLM/qwen-code/pull/13631)) by @wenshao
- docs(core): point the session-agents contract at its SDK mirror ([#13648](https://github.com/QwenLM/qwen-code/pull/13648)) by @yiliang114
- docs(verify-pr): add local-round publish, follow-up, mutation and rig rules ([#13756](https://github.com/QwenLM/qwen-code/pull/13756)) by @wenshao
- docs(managed-agent): record H3 Linux acceptance blockers and replay inputs ([#13764](https://github.com/QwenLM/qwen-code/pull/13764)) by @yiliang114
- docs(verify-pr): name scenario axes in scope selection and attribute merge-only reds ([#13813](https://github.com/QwenLM/qwen-code/pull/13813)) by @wenshao
- docs(managed-agent): H4e-b1 lead-side team runtime design ([#13817](https://github.com/QwenLM/qwen-code/pull/13817)) by @wenshao
- docs(managed-agent): Name RocketMQ LiteTopic (5.5.0+) as the preferred P2 EventTransport candidate ([#13826](https://github.com/QwenLM/qwen-code/pull/13826)) by @wenshao
- docs(verify-pr): key the turn-axes rule to the diff, not the central claim ([#13819](https://github.com/QwenLM/qwen-code/pull/13819)) by @wenshao
- docs(managed-agent): H4e-b2 team mailbox design ([#13879](https://github.com/QwenLM/qwen-code/pull/13879)) by @wenshao
- docs(verify-pr): budget the turn-axes secondary A/B as a harness slot ([#13850](https://github.com/QwenLM/qwen-code/pull/13850)) by @wenshao

#### Internal Changes

- Adds post-merge test coverage and hygiene checks for HTTP store integrity scenarios, including multi-page journals and restore refusal on inconsistent data. ([#13341](https://github.com/QwenLM/qwen-code/pull/13341)) by @wenshao
- Stabilizes the /hooks dialog E2E test by using CI-aware timeouts and asserting against the rendered dialog. ([#13427](https://github.com/QwenLM/qwen-code/pull/13427)) by @qwen-code-dev-bot
- Increases the waitFor timeout for hosted tool-turn approval tests to reduce flaky CI failures. ([#13399](https://github.com/QwenLM/qwen-code/pull/13399)) by @qwen-code-dev-bot
- test(integration): make the utf-bom defaultFileEncoding test deterministic ([#13196](https://github.com/QwenLM/qwen-code/pull/13196)) by @Bug-killer-prog
- test(managed-agent): pin untested contracts from the #12692 R2 review ([#13348](https://github.com/QwenLM/qwen-code/pull/13348)) by @wenshao
- test(integration): let the headless workflow-skill E2E inherit the suite timeout (#13518) ([#13520](https://github.com/QwenLM/qwen-code/pull/13520)) by @qwen-code-dev-bot
- test(managed-agent): commit authority-valid deltas in the restore byte-budget test ([#13551](https://github.com/QwenLM/qwen-code/pull/13551)) by @wenshao
- test(core): pin the limit-less alias shape the models.dev projection ships ([#13539](https://github.com/QwenLM/qwen-code/pull/13539)) by @yiliang114
- test(integration): require a successful monitor tool call ([#13452](https://github.com/QwenLM/qwen-code/pull/13452)) by @GoldArowana
- test(managed-agent): harden pinning witnesses and add renewal-arm pinning witness (#13388 follow-up) ([#13401](https://github.com/QwenLM/qwen-code/pull/13401)) by @wenshao
- test(integration): share the Hosted proxy header filter across all store relays ([#13431](https://github.com/QwenLM/qwen-code/pull/13431)) by @wenshao
- test: isolate hosted catalog refresh and verify ACP defaults ([#13653](https://github.com/QwenLM/qwen-code/pull/13653)) by @yiliang114
- test(desktop): pin both Linux release legs to the ubuntu-22.04 glibc floor ([#13616](https://github.com/QwenLM/qwen-code/pull/13616)) by @tonydzi
- test(managed-agent): tolerate scheduling slack in the detach heartbeat window ([#13658](https://github.com/QwenLM/qwen-code/pull/13658)) by @yiliang114
- test(integration): let workflow-completion reply waits inherit the helper default (#13552) ([#13555](https://github.com/QwenLM/qwen-code/pull/13555)) by @qwen-code-dev-bot
- refactor(transcript): centralize internal Code Mode result detection ([#13577](https://github.com/QwenLM/qwen-code/pull/13577)) by @yiliang114
- test(memory): cover request-tail catalog and protocol contracts ([#13736](https://github.com/QwenLM/qwen-code/pull/13736)) by @yiliang114
- test(managed-agent): verify Hosted Shell operator recovery on MySQL and MariaDB ([#13759](https://github.com/QwenLM/qwen-code/pull/13759)) by @yiliang114
- test(managed-agent): cover AgentDefinition review follow-ups ([#13757](https://github.com/QwenLM/qwen-code/pull/13757)) by @yiliang114
- ci(sdk-java): re-check open PRs for Flyway version collisions as main moves ([#13770](https://github.com/QwenLM/qwen-code/pull/13770)) by @wenshao
- ci(verify): provision a Java toolchain for sdk-java PRs ([#13763](https://github.com/QwenLM/qwen-code/pull/13763)) by @doudouOUC
- refactor(managed-agent): classify child Session run kinds by name ([#13779](https://github.com/QwenLM/qwen-code/pull/13779)) by @wenshao
- test(managed-agent): widen HostedHarnessMySqlIT lifecycle budgets for CI MySQL stalls (#13780) ([#13783](https://github.com/QwenLM/qwen-code/pull/13783)) by @qwen-code-dev-bot
- test(cli): bind ephemeral loopback port in container-mode tests (#13775) ([#13778](https://github.com/QwenLM/qwen-code/pull/13778)) by @qwen-code-dev-bot
- ci(sdk-java): stop the API contract version from regressing or stalling (#13804) ([#13808](https://github.com/QwenLM/qwen-code/pull/13808)) by @wenshao
- test(cli): avoid port conflicts in managed runtime container tests ([#13569](https://github.com/QwenLM/qwen-code/pull/13569)) by @zonemeen
- test(cli): pin the background capture pause across the launcher-exit flush ([#13834](https://github.com/QwenLM/qwen-code/pull/13834)) by @wenshao
- test(managed-agent): run the H4e-b1 team flow end to end in the Hosted MySQL lane ([#13867](https://github.com/QwenLM/qwen-code/pull/13867)) by @wenshao

### New Contributors

- @beibeihk made their first contribution in [#13315](https://github.com/QwenLM/qwen-code/pull/13315)
- @agammann made their first contribution in [#13381](https://github.com/QwenLM/qwen-code/pull/13381)
- @GoldArowana made their first contribution in [#13486](https://github.com/QwenLM/qwen-code/pull/13486)
- @LUOSENGWA made their first contribution in [#13281](https://github.com/QwenLM/qwen-code/pull/13281)
- @zonemeen made their first contribution in [#13686](https://github.com/QwenLM/qwen-code/pull/13686)

**Full Changelog**: https://github.com/QwenLM/qwen-code/compare/v0.25.0...v0.25.1

## [0.21.2](https://github.com/QwenLM/qwen-code/releases/tag/v0.21.2) - 2026-07-31

### Highlights

- Autofix now defers lower-severity suggestions after five rounds and posts visible notices when refusing to proceed due to round limits. ([#7913](https://github.com/QwenLM/qwen-code/pull/7913), [#8067](https://github.com/QwenLM/qwen-code/pull/8067))
- Added an opt-in Auto Recall profile that automatically searches external context with built-in security limits. ([#7877](https://github.com/QwenLM/qwen-code/pull/7877))
- Enhanced the /verify command with increased time budgets, evidence screenshots, and new maintainer verification techniques. ([#8010](https://github.com/QwenLM/qwen-code/pull/8010), [#8014](https://github.com/QwenLM/qwen-code/pull/8014), [#8016](https://github.com/QwenLM/qwen-code/pull/8016))
- Web Shell now supports contextual task panels, theme-aware visuals, and correctly handles artifact previews and session states. ([#7929](https://github.com/QwenLM/qwen-code/pull/7929), [#8098](https://github.com/QwenLM/qwen-code/pull/8098), [#8078](https://github.com/QwenLM/qwen-code/pull/8078), [#8106](https://github.com/QwenLM/qwen-code/pull/8106))
- GitHub channels now emit exactly one final comment per event and display eyes reactions to indicate active agent processing. ([#8033](https://github.com/QwenLM/qwen-code/pull/8033), [#8061](https://github.com/QwenLM/qwen-code/pull/8061))
- Added APIs and UI controls to view, approve, and revoke channel pairing approvals within specific workspaces. ([#8045](https://github.com/QwenLM/qwen-code/pull/8045), [#8081](https://github.com/QwenLM/qwen-code/pull/8081))

### Breaking Changes

No known breaking changes.

### Complete Change List

#### Features

- Autofix now defers lower-severity suggestions after five change rounds, allowing only critical findings and failed checks to drive further code modifications. ([#7913](https://github.com/QwenLM/qwen-code/pull/7913)) by @qqqys
- Goal v3 is now connected to the turn engine with deterministic permit handling, ensuring runtime continuations do not consume session or recursive turn budgets. ([#7895](https://github.com/QwenLM/qwen-code/pull/7895)) by @qqqys
- Static image reads now return a canonical, auto-oriented JPEG overview with source dimensions to support reliable zooming within shared resource budgets. ([#7911](https://github.com/QwenLM/qwen-code/pull/7911)) by @qqqys
- The triage system now mechanically triggers the 2b-bis sandboxed-lane recommendation when a Stage 2 draft explicitly contains a not-verified sentence. ([#7965](https://github.com/QwenLM/qwen-code/pull/7965)) by @wenshao
- Adds an opt-in Auto Recall profile that automatically searches external context when you submit a prompt, with built-in security limits. ([#7877](https://github.com/QwenLM/qwen-code/pull/7877)) by @doudouOUC
- Updates WebShell to use a shared renderer for streaming charts, ensuring canonical markdown-chart blocks work without extra host configuration. ([#7916](https://github.com/QwenLM/qwen-code/pull/7916)) by @zhangxy-zju
- Improves ripgrep reliability by retrying failed searches and correctly distinguishing between no matches found and incomplete search results. ([#7888](https://github.com/QwenLM/qwen-code/pull/7888)) by @water-in-stone
- feat(channels): add DingTalk interactive cards ([#6930](https://github.com/QwenLM/qwen-code/pull/6930)) by @BenGuanRan
- feat(web-shell): refine advanced table controls ([#7999](https://github.com/QwenLM/qwen-code/pull/7999)) by @ytahdn
- Updated triage comments to lead with a clear pass or fail verdict and display English by default with Chinese translations folded. ([#7974](https://github.com/QwenLM/qwen-code/pull/7974)) by @wenshao
- feat(triage): run external /verify on ECS behind a workspace wipe ([#7985](https://github.com/QwenLM/qwen-code/pull/7985)) by @wenshao
- Added the security.allowPrivateNetworkHooks setting to allow HTTP hooks to access private network addresses in trusted platform-managed environments. ([#7968](https://github.com/QwenLM/qwen-code/pull/7968)) by @xurik
- Added a customizable action slot to split pane headers that automatically overflows into a menu when space is limited. ([#7808](https://github.com/QwenLM/qwen-code/pull/7808)) by @samuelhsin
- Added a GitLab polling channel adapter that converts GitLab todos into inbound messages for automated processing. ([#7862](https://github.com/QwenLM/qwen-code/pull/7862)) by @OrbitZore
- Added APIs and SDK helpers to list approved pairing senders and revoke access within a specific workspace. ([#8045](https://github.com/QwenLM/qwen-code/pull/8045)) by @qqqys
- Introduced an optional reasonFilter setting for GitHub channels to skip unwanted notification reasons and prevent unintended agent actions. ([#8031](https://github.com/QwenLM/qwen-code/pull/8031)) by @xianjianlf2
- Review approvals with zero findings on non-trivial diffs now explicitly disclose low signal status in the verdict line. ([#7987](https://github.com/QwenLM/qwen-code/pull/7987)) by @wenshao
- Added a threshold setting to automatically preload deferred tools into the context window when their total size fits within limits. ([#7922](https://github.com/QwenLM/qwen-code/pull/7922)) by @DragonnZhang
- feat(review): add `review run` — headless review with a machine-readable verdict ([#7983](https://github.com/QwenLM/qwen-code/pull/7983)) by @wenshao
- Enhanced the verify-pr skill with seven new techniques from maintainer verification rounds to improve change validation. ([#8010](https://github.com/QwenLM/qwen-code/pull/8010)) by @wenshao
- Increased the /verify agent budget from 25 to 120 minutes to allow comprehensive verification matching local maintainer rounds. ([#8014](https://github.com/QwenLM/qwen-code/pull/8014)) by @wenshao
- Added automatic milestone summaries every tenth takeover round to provide visibility into long-running fix attempts. ([#8046](https://github.com/QwenLM/qwen-code/pull/8046)) by @wenshao
- Adds a temporary eyes reaction to GitHub issues and comments while an agent turn is running to indicate active processing. ([#8061](https://github.com/QwenLM/qwen-code/pull/8061)) by @yiliang114
- Reduces scan delays by skipping inspection of idle autofix candidates to prioritize fresh engagements. ([#8049](https://github.com/QwenLM/qwen-code/pull/8049)) by @wenshao
- The /verify command now successfully captures and includes evidence screenshots in its reports. ([#8016](https://github.com/QwenLM/qwen-code/pull/8016)) by @wenshao
- Ensures maintainer feedback containing specific phrases is not deferred in Critical-only mode by implementing a per-source feedback budget. ([#8071](https://github.com/QwenLM/qwen-code/pull/8071)) by @wenshao
- Tags UserPromptSubmit hook context in model requests and records display provenance to ensure session replays accurately reflect what the model saw. ([#7956](https://github.com/QwenLM/qwen-code/pull/7956)) by @zjgzx1988
- Adds byte-cursor paging to large text file reads across HTTP, ACP, and SDK surfaces to efficiently retrieve subsequent content without rescanning. ([#8002](https://github.com/QwenLM/qwen-code/pull/8002)) by @doudouOUC
- The qwen review test-efficacy command now detects unprotected safety statements using statement-level mutation probes that delete single lines to verify test coverage. ([#8020](https://github.com/QwenLM/qwen-code/pull/8020)) by @wenshao
- feat(web-shell): add contextual task panels ([#7929](https://github.com/QwenLM/qwen-code/pull/7929)) by @ytahdn
- Subagents using the fork type now support an optional fork_tools allowlist to restrict execution to specific canonical tool names or MCP server patterns. ([#8066](https://github.com/QwenLM/qwen-code/pull/8066)) by @destire-mio
- The Channel editor now allows operators to view, approve, and revoke pairing approvals with explicit confirmation dialogs distinct from the configured allowlist. ([#8081](https://github.com/QwenLM/qwen-code/pull/8081)) by @qqqys
- Enhanced Web Shell visuals with theme-aware composer highlights, interactive dot animations for empty sessions, and a new typewriter effect for placeholders. ([#8098](https://github.com/QwenLM/qwen-code/pull/8098)) by @ytahdn

#### Bug Fixes

- Interactive end-to-end tests now scale read-then-write waits with the environment timeout instead of using a fixed 15-second limit to prevent flakiness. ([#7943](https://github.com/QwenLM/qwen-code/pull/7943)) by @qwen-code-dev-bot
- CI now cleans stale .qwen/ directories before checkout to prevent permission denied errors caused by restrictive file modes left by previous jobs. ([#7977](https://github.com/QwenLM/qwen-code/pull/7977)) by @qwen-code-dev-bot
- CI verify jobs now correctly restore write permissions on the .qwen tree before returning workspace ownership to prevent checkout failures on self-hosted runners. ([#7992](https://github.com/QwenLM/qwen-code/pull/7992)) by @yiliang114
- Fixes an issue where ECS runners on specific hosts failed to update the Qwen binary to the requested version. ([#8000](https://github.com/QwenLM/qwen-code/pull/8000)) by @yiliang114
- Fixes directory listing to clearly distinguish between folders that are empty and those that were skipped due to item budget limits. ([#7868](https://github.com/QwenLM/qwen-code/pull/7868)) by @chinesepowered
- Fixes a bug where code blocks in Feishu messages could exceed size limits by incorrectly calculating space needed for closing fences. ([#7850](https://github.com/QwenLM/qwen-code/pull/7850)) by @chinesepowered
- Ensures standalone WebShell URLs preserve authentication tokens and deployment base paths when navigating between sessions. ([#7926](https://github.com/QwenLM/qwen-code/pull/7926)) by @ytahdn
- fix(web-shell): polish Channel pairing requests ([#7997](https://github.com/QwenLM/qwen-code/pull/7997)) by @qqqys
- fix(cli): correct hardware cursor off-by-one in fullscreen mode ([#7998](https://github.com/QwenLM/qwen-code/pull/7998)) by @chiga0
- fix(cli): prevent SGR mouse events from being swallowed as paste on Windows ([#7988](https://github.com/QwenLM/qwen-code/pull/7988)) by @chiga0
- fix(serve): allow bounded reads of large text files ([#7947](https://github.com/QwenLM/qwen-code/pull/7947)) by @doudouOUC
- fix(web-shell): prefer artifact type metadata in cards ([#7973](https://github.com/QwenLM/qwen-code/pull/7973)) by @ytahdn
- fix(web-shell): reduce composer input latency ([#8015](https://github.com/QwenLM/qwen-code/pull/8015)) by @ytahdn
- Fixed session history pagination to prevent failures when loading earlier records by using stable record boundaries instead of opaque cursors. ([#8001](https://github.com/QwenLM/qwen-code/pull/8001)) by @ytahdn
- Fixed release note generation to correctly handle cases where the previous release tag diverges from the current release target. ([#7970](https://github.com/QwenLM/qwen-code/pull/7970)) by @qwen-code-dev-bot
- Increased the browser daemon SDK bundle size budget to 177KB to accommodate recent feature additions and restore successful builds. ([#8024](https://github.com/QwenLM/qwen-code/pull/8024)) by @wenshao
- Fixed keyboard handling in Kitty protocol terminals to correctly map the Command or Super key modifier to the meta flag for shortcuts. ([#7996](https://github.com/QwenLM/qwen-code/pull/7996)) by @chiga0
- Improved diagnostic messages to distinguish between a missing channel worker and a worker that is intentionally draining during workspace reloads. ([#7932](https://github.com/QwenLM/qwen-code/pull/7932)) by @destire-mio
- Added preflight disk space checks to the build-test command to prevent installation and build failures caused by insufficient storage. ([#7986](https://github.com/QwenLM/qwen-code/pull/7986)) by @wenshao
- Fixed Ctrl+Shift+C to correctly copy text in the terminal instead of triggering quit or clear actions. ([#8011](https://github.com/QwenLM/qwen-code/pull/8011)) by @chiga0
- Artifact file writes are now automatically recorded upon success, eliminating the need for a separate manual registration step. ([#7914](https://github.com/QwenLM/qwen-code/pull/7914)) by @chiga0
- Fixed an issue where pressing Enter during MCP prompt completion incorrectly treated optional parameters as mandatory. ([#7995](https://github.com/QwenLM/qwen-code/pull/7995)) by @qwen-code-dev-bot
- Disabled native cron jobs in daemon-managed Channel sessions to ensure scheduled tasks are correctly tracked and delivered. ([#8034](https://github.com/QwenLM/qwen-code/pull/8034)) by @qqqys
- GitHub channels now fail startup with guidance if configured with a self-only operator allowlist that cannot receive usable notifications. ([#8055](https://github.com/QwenLM/qwen-code/pull/8055)) by @zjunothing
- Removed a schema combinator from the send_message tool to fix compatibility with Anthropic models that previously rejected the request. ([#7989](https://github.com/QwenLM/qwen-code/pull/7989)) by @netbrah
- Fixed a terminal resize issue that caused excessive scrolling and history re-rendering during panel toggle animations. ([#8009](https://github.com/QwenLM/qwen-code/pull/8009)) by @chiga0
- Forked background agents now correctly refresh tool capabilities and system instructions when resumed while preserving conversation history. ([#7927](https://github.com/QwenLM/qwen-code/pull/7927)) by @DragonnZhang
- GitHub channel publications now emit exactly one final comment per event, preventing duplicate or intermediate outputs while recording detailed audit metadata for every attempt. ([#8033](https://github.com/QwenLM/qwen-code/pull/8033)) by @yiliang114
- The review-pr job now restores workspace ownership before checkout to prevent permission denied errors on reused self-hosted runners. ([#8062](https://github.com/QwenLM/qwen-code/pull/8062)) by @yiliang114
- Preview version generation now detects existing stable releases and bumps the patch number to prevent npm publishing conflicts for channel packages. ([#7978](https://github.com/QwenLM/qwen-code/pull/7978)) by @yiliang114
- Daemon-managed session writers now use an integrity-protected handoff protocol with sealed locks to ensure safe ownership transfer during managed shutdowns. ([#7976](https://github.com/QwenLM/qwen-code/pull/7976)) by @doudouOUC
- Transport stream retries are now allowed during the thinking-only phase by distinguishing non-thought content chunks from intermediate processing steps. ([#7938](https://github.com/QwenLM/qwen-code/pull/7938)) by @ComplexSimply
- The reasonFilter setting now validates input arrays, rejects unknown reasons, and treats empty arrays as unset to ensure reliable notification routing. ([#8035](https://github.com/QwenLM/qwen-code/pull/8035)) by @yiliang114
- Fixed an issue where CJK-heavy text could cause output token limits to be exceeded, preventing API errors during generation. ([#7963](https://github.com/QwenLM/qwen-code/pull/7963)) by @zambalee
- Ensured active Todo lists persist correctly across tool turns to maintain context without interfering with user input priority. ([#7919](https://github.com/QwenLM/qwen-code/pull/7919)) by @yiliang114
- Fixed environment variable propagation to ensure skill subprocesses use the correct CLI build and model configuration. ([#7993](https://github.com/QwenLM/qwen-code/pull/7993)) by @wenshao
- Fixed the autofix loop to properly count timeouts toward failure limits and corrected status messages during handoffs. ([#8044](https://github.com/QwenLM/qwen-code/pull/8044)) by @wenshao
- Fixes takeover acknowledgments by posting confirmations directly from the command to prevent event loss and long delays. ([#8043](https://github.com/QwenLM/qwen-code/pull/8043)) by @wenshao
- Stabilizes web shell table controls by fixing column sizing, frozen-column shadows, and scroll position during row expansion. ([#8041](https://github.com/QwenLM/qwen-code/pull/8041)) by @ytahdn
- Makes the interactive read-then-write integration test deterministic by using a fake server instead of a live LLM. ([#8064](https://github.com/QwenLM/qwen-code/pull/8064)) by @qwen-code-dev-bot
- Adds a visible Queued on server status in the web shell for messages waiting in the daemon queue before execution. ([#8065](https://github.com/QwenLM/qwen-code/pull/8065)) by @wenshao
- Fixes web shell artifact previews by enabling scripts in sandboxed iframes and correctly handling binary image files. ([#8078](https://github.com/QwenLM/qwen-code/pull/8078)) by @ytahdn
- Optimized the Comment Attachment Guard to skip unnecessary runner allocation, reducing queue congestion for hosted jobs. ([#8095](https://github.com/QwenLM/qwen-code/pull/8095)) by @wenshao
- Web Shell now correctly translates legacy /skills invocations with arguments into direct skill commands. ([#8103](https://github.com/QwenLM/qwen-code/pull/8103)) by @ytahdn
- Updated the verify-pr agent to account for evidence capture costs within its execution budget to ensure images are generated. ([#8104](https://github.com/QwenLM/qwen-code/pull/8104)) by @wenshao
- Web Shell now displays a clear failure status and Retry action for prompts that fail before daemon admission. ([#8106](https://github.com/QwenLM/qwen-code/pull/8106)) by @ytahdn
- Added retry capability and in-progress states to Web Shell question submissions to prevent silent failures. ([#8096](https://github.com/QwenLM/qwen-code/pull/8096)) by @ytahdn
- Fixed Web Shell to correctly distinguish and label one-time tool approvals that also switch the session to Default mode. ([#8099](https://github.com/QwenLM/qwen-code/pull/8099)) by @ytahdn
- Autofix now posts visible notices to PRs when refusing to proceed due to round-cap limits instead of logging only. ([#8067](https://github.com/QwenLM/qwen-code/pull/8067)) by @wenshao
- Prevents loss of verified autofix results by merging concurrent pushes and retrying when the PR head moves during a long agent run. ([#8042](https://github.com/QwenLM/qwen-code/pull/8042)) by @wenshao
- Properly aborts active dynamic workflow runs during session shutdown to prevent orphaned dispatches and unnecessary token usage. ([#8107](https://github.com/QwenLM/qwen-code/pull/8107)) by @qqqys
- Stabilizes the setModel E2E test by detecting turn completion via result messages instead of counting assistant messages. ([#8075](https://github.com/QwenLM/qwen-code/pull/8075)) by @qwen-code-dev-bot
- Increases the per-turn model response timeout in multi-model E2E tests from 30s to 60s to reduce flakiness on CI. ([#8111](https://github.com/QwenLM/qwen-code/pull/8111)) by @qwen-code-dev-bot
- Prevents repeated workspace skill rescans by making status reads side-effect free and implementing generation-guarded caching with ETag support. ([#8080](https://github.com/QwenLM/qwen-code/pull/8080)) by @doudouOUC
- Daemon session maintenance now uses a writer-lease protocol to isolate transcript updates and prevent conflicts during session deletion, archiving, and cleanup operations. ([#7975](https://github.com/QwenLM/qwen-code/pull/7975)) by @doudouOUC
- Fixed a build failure by routing side-task rollback operations through the workspace session service to resolve an unbound identifier introduced by recent maintenance changes. ([#8144](https://github.com/QwenLM/qwen-code/pull/8144)) by @wenshao
- Web Shell worktree sessions now consistently execute commands in the session's effective working directory and defer MCP discovery until trusted relocation completes. ([#8068](https://github.com/QwenLM/qwen-code/pull/8068)) by @wenshao
- Permission-control E2E tests now use shared response timeouts to prevent false failures caused by slow model responses during dynamic permission mode changes. ([#8149](https://github.com/QwenLM/qwen-code/pull/8149)) by @wenshao
- Fixed a flaky end-to-end test for auto-edit permissions to ensure deterministic results without relying on live model behavior. ([#8154](https://github.com/QwenLM/qwen-code/pull/8154)) by @wenshao
- Fixed session details menus overflowing on narrow layouts and added a keyboard-accessible action to copy the full session ID. ([#8127](https://github.com/QwenLM/qwen-code/pull/8127)) by @dreamWB

#### Internal Changes

- The asyncGenerator canUseTool test now validates tool-call arguments instead of strict file content equality to stabilize assertions against model wording variations. ([#7939](https://github.com/QwenLM/qwen-code/pull/7939)) by @qwen-code-dev-bot
- Adds an isolated CI pipeline to automatically run SWE-bench benchmarks on stable Qwen Code releases. ([#7656](https://github.com/QwenLM/qwen-code/pull/7656)) by @DennisYu07
- Migrated flaky end-to-end tests to a deterministic fake server to eliminate failures caused by model output variance and latency. ([#7934](https://github.com/QwenLM/qwen-code/pull/7934)) by @yiliang114
- Expanded regression tests now verify session history pagination behavior, including active record tracking and edge cases for page-size parsing. ([#7907](https://github.com/QwenLM/qwen-code/pull/7907)) by @PratikWayase
- Opt-in daemon benchmarks now measure immediate prompt dispatch stages, including HTTP acceptance, message echo, and queue-wait durations. ([#7994](https://github.com/QwenLM/qwen-code/pull/7994)) by @doudouOUC
- Stabilizes a flaky E2E test case for subagent delegation by refining prompt instructions without changing production code. ([#8073](https://github.com/QwenLM/qwen-code/pull/8073)) by @qwen-code-dev-bot

### New Contributors

- @xianjianlf2 made their first contribution in [#8031](https://github.com/QwenLM/qwen-code/pull/8031)
- @zambalee made their first contribution in [#7963](https://github.com/QwenLM/qwen-code/pull/7963)

**Full Changelog**: https://github.com/QwenLM/qwen-code/compare/v0.21.1...v0.21.2

## [0.16.1](https://github.com/QwenLM/qwen-code/releases/tag/v0.16.1) - 2026-05-23

### Added

- telemetry: Phase 4a — TTFT capture + GenAI semconv dual-emit (#3731) ([#4417](https://github.com/QwenLM/qwen-code/pull/4417))

### Fixed

- core,cli: close tool_use↔tool_result invariant across all failure paths ([#4176](https://github.com/QwenLM/qwen-code/pull/4176))
- vscode: skip redundant tsc build in prepackage to prevent TS5055 ([#4401](https://github.com/QwenLM/qwen-code/pull/4401))
- core: preserve tab-indented notebook formatting ([#4373](https://github.com/QwenLM/qwen-code/pull/4373))
- scripts: renormalize CRLF storage for install-qwen-standalone.bat ([#4427](https://github.com/QwenLM/qwen-code/pull/4427))
- build: tree-shake React reconciler dev build to prevent PerformanceMeasure leak ([#4462](https://github.com/QwenLM/qwen-code/pull/4462))
- cli: stabilize flaky sticky-todo remeasure test ([#4416](https://github.com/QwenLM/qwen-code/pull/4416))
- cli: gate mintty OSC 8 detection on TERM_PROGRAM_VERSION ≥ 3.3 (#4420) ([#4451](https://github.com/QwenLM/qwen-code/pull/4451))
- release: move constants above entry point to avoid TDZ error ([#4398](https://github.com/QwenLM/qwen-code/pull/4398))

### Other

- chore(deps): update express from 4.21.2 to 5.2.1 ([#4458](https://github.com/QwenLM/qwen-code/pull/4458))

## [0.16.0](https://github.com/QwenLM/qwen-code/releases/tag/v0.16.0) - 2026-05-21

### Added

- cli: wrap markdown links in OSC 8 so wrapped URLs stay clickable ([#4037](https://github.com/QwenLM/qwen-code/pull/4037))
- cli: support batch deletion of sessions in /delete ([#3733](https://github.com/QwenLM/qwen-code/pull/3733))
- subagents: use fastModel for Explore subagent ([#4086](https://github.com/QwenLM/qwen-code/pull/4086))
- perf: progressive MCP availability — MCP no longer blocks first input ([#3994](https://github.com/QwenLM/qwen-code/pull/3994))
- core: strip inline media before chat compaction summary ([#4101](https://github.com/QwenLM/qwen-code/pull/4101))
- tools: add generic worktree support — EnterWorktree/ExitWorktree + Agent isolation ([#4073](https://github.com/QwenLM/qwen-code/pull/4073))
- cli: add ModelScope as a built-in third-party API provider ([#4150](https://github.com/QwenLM/qwen-code/pull/4150))
- core: add image+video support for Qwen3.6-35B-A3B quant variants ([#4106](https://github.com/QwenLM/qwen-code/pull/4106))
- hooks: Add TodoCreated and TodoCompleted hooks for todo lifecycle events ([#3378](https://github.com/QwenLM/qwen-code/pull/3378))
- hooks: add prompt hook type with LLM evaluation support ([#3388](https://github.com/QwenLM/qwen-code/pull/3388))
- core,cli: add generic atomicWriteFile, wire into Write/Edit tools, upgrade @types/node ([#4096](https://github.com/QwenLM/qwen-code/pull/4096))
- cli: warn users that rewind is disabled in IDE mode ([#4122](https://github.com/QwenLM/qwen-code/pull/4122))
- cli: argument hint + --auto completion for /rename ([#4048](https://github.com/QwenLM/qwen-code/pull/4048))
- cli: add baseline /doctor memory diagnostics ([#4180](https://github.com/QwenLM/qwen-code/pull/4180))
- cli: add session-scoped /goal command with judge-driven turn continuation ([#4123](https://github.com/QwenLM/qwen-code/pull/4123))
- rewind: add file restoration support to /rewind command ([#4064](https://github.com/QwenLM/qwen-code/pull/4064))
- skills: add /stuck diagnostic skill for frozen sessions ([#4133](https://github.com/QwenLM/qwen-code/pull/4133))
- telemetry: unify span creation paths for hierarchical trace tree ([#4126](https://github.com/QwenLM/qwen-code/pull/4126))
- cli: readline Ctrl+P/N for history and selection navigation ([#4082](https://github.com/QwenLM/qwen-code/pull/4082))
- cli: add built-in status line presets with interactive dialog ([#4120](https://github.com/QwenLM/qwen-code/pull/4120))
- cli: add fork-session resume flag ([#4159](https://github.com/QwenLM/qwen-code/pull/4159))
- telemetry: add interaction span and detailed sensitive attributes ([#4097](https://github.com/QwenLM/qwen-code/pull/4097))
- core: PR-2.5 — post-promote stream redirect + natural-exit registry settle (#3831 follow-up) ([#4102](https://github.com/QwenLM/qwen-code/pull/4102))
- cli: add configurable plansDirectory for Plan Mode ([#4062](https://github.com/QwenLM/qwen-code/pull/4062))
- cli: add structured memory diagnostics JSON ([#3785](https://github.com/QwenLM/qwen-code/pull/3785))
- core: fail impossible goals ([#4230](https://github.com/QwenLM/qwen-code/pull/4230))
- serve: add /demo debug page for qwen serve daemon ([#4132](https://github.com/QwenLM/qwen-code/pull/4132))
- worktree: Phase C — session persistence, hooksPath, Footer + WorktreeExitDialog, three-mode --resume restore ([#4174](https://github.com/QwenLM/qwen-code/pull/4174))
- core: extend cross-auth fast models to agents ([#4153](https://github.com/QwenLM/qwen-code/pull/4153))
- cli,core: add Auto approval mode with LLM classifier ([#4151](https://github.com/QwenLM/qwen-code/pull/4151))
- cli: per-turn /diff with interactive dialog ([#4277](https://github.com/QwenLM/qwen-code/pull/4277))
- cli: add session path status command ([#4124](https://github.com/QwenLM/qwen-code/pull/4124))
- core: inject git status into system prompt and refine Explore/git-log guidance ([#4110](https://github.com/QwenLM/qwen-code/pull/4110))
- core: add NotebookEdit tool for Jupyter notebooks ([#3900](https://github.com/QwenLM/qwen-code/pull/3900))
- cli: respect /editor preference in Ctrl+X external editor ([#4310](https://github.com/QwenLM/qwen-code/pull/4310))
- telemetry: Phase 2 — tool.blocked_on_user + hook spans (#3731) ([#4321](https://github.com/QwenLM/qwen-code/pull/4321))
- installer: add standalone hosted install and uninstall flow ([#3828](https://github.com/QwenLM/qwen-code/pull/3828))
- telemetry: support custom resource attributes and add metric cardinality controls ([#4367](https://github.com/QwenLM/qwen-code/pull/4367))
- skills: support priority field in SKILL.md for sorting skill display order ([#4155](https://github.com/QwenLM/qwen-code/pull/4155))

### Changed

- cli: revert dynamic slash command LLM translation ([#4145](https://github.com/QwenLM/qwen-code/pull/4145))
- core: TaskBase envelope + foreground subagent persistence ([#3970](https://github.com/QwenLM/qwen-code/pull/3970))
- auth: unify provider config in core, simplify /auth as "Connect a Provider" ([#4287](https://github.com/QwenLM/qwen-code/pull/4287))
- core: undo x-api-key + Authorization double-emit (#4342) — regresses IdeaLab-style proxies ([#4385](https://github.com/QwenLM/qwen-code/pull/4385))

### Fixed

- core: normalize cumulative OpenAI stream deltas to suffixes ([#3896](https://github.com/QwenLM/qwen-code/pull/3896))
- cli: auto-restore prompt and preserve queue on cancel ([#4023](https://github.com/QwenLM/qwen-code/pull/4023))
- core: tag subagent OpenAI JSON logs ([#4099](https://github.com/QwenLM/qwen-code/pull/4099))
- dashscope: use URL hostname check instead of regex to avoid ReDoS (CodeQL) ([#4112](https://github.com/QwenLM/qwen-code/pull/4112))
- core: improve runtime fetch options error handling and documentation ([#3997](https://github.com/QwenLM/qwen-code/pull/3997))
- telemetry: address PR #3847 review follow-ups for trace correlation ([#4058](https://github.com/QwenLM/qwen-code/pull/4058))
- search: make empty-query exit synchronous and normalize Windows Backspace ([#3981](https://github.com/QwenLM/qwen-code/pull/3981))
- anthropic: allow cache_control on tool_result blocks ([#4121](https://github.com/QwenLM/qwen-code/pull/4121))
- core: merge IDE context into user prompt ([#3980](https://github.com/QwenLM/qwen-code/pull/3980))
- cli: apply /language output to running session without restart ([#4143](https://github.com/QwenLM/qwen-code/pull/4143))
- core: correct context-usage Footer for prompt size and Anthropic caches ([#4109](https://github.com/QwenLM/qwen-code/pull/4109))
- core: support cross-auth fast side queries ([#4117](https://github.com/QwenLM/qwen-code/pull/4117))
- vscode: preserve thinking state and recover missing edit snapshots ([#4147](https://github.com/QwenLM/qwen-code/pull/4147))
- cli: handle MinTTY Ctrl+Backspace as delete-previous-word ([#4059](https://github.com/QwenLM/qwen-code/pull/4059))
- cli: preserve debug session across sandbox relaunch ([#4060](https://github.com/QwenLM/qwen-code/pull/4060))
- hooks: inject SessionStart additionalContext into chat context ([#4115](https://github.com/QwenLM/qwen-code/pull/4115))
- i18n: Correct zh-TW translations to match Traditional Chinese conventions ([#4129](https://github.com/QwenLM/qwen-code/pull/4129))
- core: refresh systemInstruction in setTools() so progressive MCP tools reach the model ([#4166](https://github.com/QwenLM/qwen-code/pull/4166))
- vscode-ide-companion: use existing editor group for diff instead of forcing a new one ([#4130](https://github.com/QwenLM/qwen-code/pull/4130))
- core: add heap-pressure auto-compaction safety net ([#4186](https://github.com/QwenLM/qwen-code/pull/4186))
- cli: pass rewind selector test props ([#4211](https://github.com/QwenLM/qwen-code/pull/4211))
- lsp: expose status and startup diagnostics ([#3649](https://github.com/QwenLM/qwen-code/pull/3649))
- rewind: restore upstream TOCTOU ordering + heal sticky failed marker ([#4216](https://github.com/QwenLM/qwen-code/pull/4216))
- test: clear boundedPromise timers to prevent unhandled rejections in abort-and-lifecycle test ([#4220](https://github.com/QwenLM/qwen-code/pull/4220))
- ui: trim background task results and show newest first (#4094) ([#4125](https://github.com/QwenLM/qwen-code/pull/4125))
- core: align shell tool description with configured shell ([#4170](https://github.com/QwenLM/qwen-code/pull/4170))
- cli: include skill base dir in slash commands ([#4224](https://github.com/QwenLM/qwen-code/pull/4224))
- cli: restore ACP prompt counter on resume ([#4233](https://github.com/QwenLM/qwen-code/pull/4233))
- core: extend DashScope provider detection with additional hostname rules ([#4157](https://github.com/QwenLM/qwen-code/pull/4157))
- core: apply tool name migrations at dispatch ([#4213](https://github.com/QwenLM/qwen-code/pull/4213))
- cli: record mid-turn queued user prompts ([#4215](https://github.com/QwenLM/qwen-code/pull/4215))
- add cache limits to prevent OOM during build/test ([#4188](https://github.com/QwenLM/qwen-code/pull/4188))
- core: preserve read-before-write state across idle microcompaction ([#4243](https://github.com/QwenLM/qwen-code/pull/4243))
- telemetry: Phase 1.5 polish — fallback order, abort-as-result, log/span consistency ([#4302](https://github.com/QwenLM/qwen-code/pull/4302))
- cli: /status preserves prior error history items (#4169) ([#4265](https://github.com/QwenLM/qwen-code/pull/4265))
- core: decouple auto-memory recall from main-agent request path ([#4172](https://github.com/QwenLM/qwen-code/pull/4172))
- core: apply defaultModalities() on env-var-only model config (#4219) ([#4262](https://github.com/QwenLM/qwen-code/pull/4262))
- cli: block Windows Tab approval-mode toggle when input has a Tab consumer ([#4308](https://github.com/QwenLM/qwen-code/pull/4308))
- core: mirror Qwen3 reasoning on outbound history ([#4294](https://github.com/QwenLM/qwen-code/pull/4294))
- test: count result messages instead of assistant messages in multi-model E2E test ([#4341](https://github.com/QwenLM/qwen-code/pull/4341))
- test: raise timeout for Windows installer end-to-end tests ([#4352](https://github.com/QwenLM/qwen-code/pull/4352))
- review: harden SKILL.md against weak-model rule skipping ([#4340](https://github.com/QwenLM/qwen-code/pull/4340))
- cli: remove QWEN_OAUTH gate from feedback dialog ([#4316](https://github.com/QwenLM/qwen-code/pull/4316))
- core: replace structuredClone with shallow copy to prevent OOM in long sessions ([#4286](https://github.com/QwenLM/qwen-code/pull/4286))
- core: align session hook matcher targets ([#4354](https://github.com/QwenLM/qwen-code/pull/4354))
- core: handle MiMo tool-result media ([#4281](https://github.com/QwenLM/qwen-code/pull/4281))
- core: deduplicate geminiChat recovery continuation text ([#3966](https://github.com/QwenLM/qwen-code/pull/3966))
- ci: resolve TS5055 release build failure since May 19 ([#4383](https://github.com/QwenLM/qwen-code/pull/4383))

### Performance

- cli: code-split lowlight to cut startup V8 parse cost ([#4070](https://github.com/QwenLM/qwen-code/pull/4070))

### Documentation

- auth: add custom API key wizard PRD ([#3583](https://github.com/QwenLM/qwen-code/pull/3583))
- user + design docs for --json-schema structured output ([#4051](https://github.com/QwenLM/qwen-code/pull/4051))

### Other

- ci(deps): bump docker/* actions to Node 24 majors (silences GitHub Node 20 deprecation warning) ([#4131](https://github.com/QwenLM/qwen-code/pull/4131))
- test(integration): pin simple-mcp-server to legacy MCP path until #4163 is fixed ([#4164](https://github.com/QwenLM/qwen-code/pull/4164))
- chore(deps): re-upgrade ink 6 → 7.0.3 (upstream Static remount fix landed) ([#4119](https://github.com/QwenLM/qwen-code/pull/4119))
- Add stop hook blocking cap ([#4208](https://github.com/QwenLM/qwen-code/pull/4208))
- [codex] Allow custom output directory for /export ([#4193](https://github.com/QwenLM/qwen-code/pull/4193))
- test(perf): skip daemon baseline harness under sandbox ([#4234](https://github.com/QwenLM/qwen-code/pull/4234))
- test: reduce wait-dependent UI test delays ([#3987](https://github.com/QwenLM/qwen-code/pull/3987))
- chore(vscode): run development ACP CLI from source ([#4283](https://github.com/QwenLM/qwen-code/pull/4283))
- Support active goal stream events and non-interactive goals ([#4273](https://github.com/QwenLM/qwen-code/pull/4273))
- Pin fetch to bundled undici for undici higher versions compatibility ([#4238](https://github.com/QwenLM/qwen-code/pull/4238))
- chore: add .github/release.yml to support skip-changelog label ([#4327](https://github.com/QwenLM/qwen-code/pull/4327))
- Expose active goal in stream JSON ([#4314](https://github.com/QwenLM/qwen-code/pull/4314))

## [0.15.11](https://github.com/QwenLM/qwen-code/releases/tag/v0.15.11) - 2026-05-13

### Added

- cli: core built-in i18n coverage ([#3871](https://github.com/QwenLM/qwen-code/pull/3871))
- core: write runtime.json sidecar for active sessions ([#3714](https://github.com/QwenLM/qwen-code/pull/3714))
- telemetry: inject traceId/spanId into debug log files for OTel correlation ([#3847](https://github.com/QwenLM/qwen-code/pull/3847))
- tools: defer low-frequency built-in tools to reduce initial prompt size ([#4022](https://github.com/QwenLM/qwen-code/pull/4022))
- installer: add standalone archive installation ([#3776](https://github.com/QwenLM/qwen-code/pull/3776))
- cli: Ctrl+B promote keybind (#3831 PR-3 of 3) ([#3969](https://github.com/QwenLM/qwen-code/pull/3969))
- cli: add --json-schema for structured output in headless mode ([#3598](https://github.com/QwenLM/qwen-code/pull/3598))
- skills: Add codegraph skill for PR review risk analysis and conflict detection ([#3910](https://github.com/QwenLM/qwen-code/pull/3910))
- tools: keep ask_user_question always-visible to surface clarification UX ([#4041](https://github.com/QwenLM/qwen-code/pull/4041))
- core: improve Anthropic proxy compatibility and enable global prompt cache scope ([#4020](https://github.com/QwenLM/qwen-code/pull/4020))
- cli: add tools.toolSearch.enabled setting for prefix-caching models ([#4069](https://github.com/QwenLM/qwen-code/pull/4069))
- core: replace fdir crawler with git ls-files + ripgrep fallback ([#3214](https://github.com/QwenLM/qwen-code/pull/3214))
- dashscope: support DASHSCOPE_PROXY_BASE_URL for prompt cache via API gateway ([#3991](https://github.com/QwenLM/qwen-code/pull/3991))
- telemetry: add hierarchical session tracing spans ([#4071](https://github.com/QwenLM/qwen-code/pull/4071))

### Changed

- cli: remove legacy `qwen auth` CLI subcommand, redirect to /auth TUI dialog ([#3959](https://github.com/QwenLM/qwen-code/pull/3959))
- core: route side-query LLM calls through runSideQuery chokepoint ([#3775](https://github.com/QwenLM/qwen-code/pull/3775))
- telemetry: remove dead useCollector setting and unreachable TelemetryTarget.QWEN ([#4061](https://github.com/QwenLM/qwen-code/pull/4061))
- deps: downgrade ink 7 → 6 to fix Static-remount TUI regression from #3860 ([#4083](https://github.com/QwenLM/qwen-code/pull/4083))

### Fixed

- cli: keep long model stats header on one line ([#4032](https://github.com/QwenLM/qwen-code/pull/4032))
- test: repair stale --json-schema integration assertion ([#4075](https://github.com/QwenLM/qwen-code/pull/4075))
- cli: improve rendering on narrow terminals ([#3968](https://github.com/QwenLM/qwen-code/pull/3968))
- channels: expand tilde in channel cwd config ([#4045](https://github.com/QwenLM/qwen-code/pull/4045))
- cli: preserve table ANSI color across wrapped lines ([#4050](https://github.com/QwenLM/qwen-code/pull/4050))
- core: log internal OpenAI JSON requests ([#4081](https://github.com/QwenLM/qwen-code/pull/4081))

### Performance

- core: bound session-list metadata reads to head/tail 64KB; pool buffer; lazy message count ([#3897](https://github.com/QwenLM/qwen-code/pull/3897))

### Documentation

- telemetry: align config and docs semantics for target, outfile, and CLI flags ([#4066](https://github.com/QwenLM/qwen-code/pull/4066))

### Other

- test: stabilize main e2e flakes ([#3992](https://github.com/QwenLM/qwen-code/pull/3992))
- ci: skip unnecessary release and SDK checks ([#3984](https://github.com/QwenLM/qwen-code/pull/3984))
- chore(deps): upgrade ink 6.2.3 → 7.0.2 + bump Node engine to 22 ([#3860](https://github.com/QwenLM/qwen-code/pull/3860))
- chore(core): runtime.json sidecar follow-ups from #3714 review ([#4030](https://github.com/QwenLM/qwen-code/pull/4030))
- Upgrade GitHub Actions for Node 24 compatibility ([#1876](https://github.com/QwenLM/qwen-code/pull/1876))
- doc[sdk-python] Expand Python SDK usage documentation ([#3995](https://github.com/QwenLM/qwen-code/pull/3995))
- ci(e2e): stabilize MCP/CLI flows and cancel stale main runs ([#4039](https://github.com/QwenLM/qwen-code/pull/4039))

## [0.15.10](https://github.com/QwenLM/qwen-code/releases/tag/v0.15.10) - 2026-05-10

### Added

- core: add reactive compression on context overflow ([#3879](https://github.com/QwenLM/qwen-code/pull/3879))
- memory: add autoSkill background project skill extraction ([#3673](https://github.com/QwenLM/qwen-code/pull/3673))
- cli: improve slash command discovery ([#3736](https://github.com/QwenLM/qwen-code/pull/3736))
- core: support QWEN_HOME env var to customize config directory ([#2953](https://github.com/QwenLM/qwen-code/pull/2953))
- vscode: add message edit/rewind and message metadata UI ([#3762](https://github.com/QwenLM/qwen-code/pull/3762))
- add /diff command and git diff statistics utility ([#3491](https://github.com/QwenLM/qwen-code/pull/3491))
- tools: add ToolSearch for on-demand loading of deferred tool schemas ([#3589](https://github.com/QwenLM/qwen-code/pull/3589))

### Fixed

- cli: validate /model command arguments ([#3963](https://github.com/QwenLM/qwen-code/pull/3963))
- core: log the OpenAI request actually sent on the wire ([#3767](https://github.com/QwenLM/qwen-code/pull/3767))
- core: drop disabled MCP server from health status registry ([#3916](https://github.com/QwenLM/qwen-code/pull/3916))
- core: filter Mistral reasoning content at request boundary ([#3882](https://github.com/QwenLM/qwen-code/pull/3882))
- cli: preserve comments and formatting in settings.json during migration write-back ([#3861](https://github.com/QwenLM/qwen-code/pull/3861))
- cli: unfreeze Ctrl+O compact-mode toggle on long conversations ([#3905](https://github.com/QwenLM/qwen-code/pull/3905))
- cli: replace clearTerminal with targeted repaint on resize ([#3967](https://github.com/QwenLM/qwen-code/pull/3967))
- core: harden reactive compression follow-ups ([#3985](https://github.com/QwenLM/qwen-code/pull/3985))
- core: throttle shell tool live text updates ([#3902](https://github.com/QwenLM/qwen-code/pull/3902))
- core: unify Edit/WriteFile prior-read with Claude Code; close #3964 + #3945 ([#4002](https://github.com/QwenLM/qwen-code/pull/4002))

### Other

- test(cli): drop wait-dependent SessionPicker search tests (closes #3977) ([#3978](https://github.com/QwenLM/qwen-code/pull/3978))
- [codex] fix monitor notifications for subagents ([#3933](https://github.com/QwenLM/qwen-code/pull/3933))
- feat(telemetry) suppress OpenTelemetry diagnostics from UI ([#3986](https://github.com/QwenLM/qwen-code/pull/3986))

## [0.15.9](https://github.com/QwenLM/qwen-code/releases/tag/v0.15.9) - 2026-05-08

### Added

- telemetry: add sensitive span attribute opt-in ([#3893](https://github.com/QwenLM/qwen-code/pull/3893))
- add commit attribution with per-file AI contribution tracking ([#3115](https://github.com/QwenLM/qwen-code/pull/3115))
- sdk-python: replace verbatim release notes inheritance with --generate-notes ([#3835](https://github.com/QwenLM/qwen-code/pull/3835))
- cli: add Idealab as third-party provider ([#3955](https://github.com/QwenLM/qwen-code/pull/3955))
- session: add /branch to fork the current conversation ([#3539](https://github.com/QwenLM/qwen-code/pull/3539))
- core: foreground → background promote integration (#3831 PR-2 of 3) ([#3894](https://github.com/QwenLM/qwen-code/pull/3894))
- cli: searchable /resume picker with focus-aware modes ([#3880](https://github.com/QwenLM/qwen-code/pull/3880))
- skills: reload slash commands when SkillManager fires change event ([#3923](https://github.com/QwenLM/qwen-code/pull/3923))

### Changed

- cli: provider-first auth registry with unified install pipeline ([#3864](https://github.com/QwenLM/qwen-code/pull/3864))

### Fixed

- core: per-agent ContentGenerator view via AsyncLocalStorage ([#3707](https://github.com/QwenLM/qwen-code/pull/3707))
- core: accept partial reads in prior-read enforcement ([#3932](https://github.com/QwenLM/qwen-code/pull/3932))
- cli,core: live-phase panel-ownership filter + post-delete statusChange emit ([#3919](https://github.com/QwenLM/qwen-code/pull/3919))
- core: close bound-tool gap on runForkedAgent's YOLO wrapper ([#3892](https://github.com/QwenLM/qwen-code/pull/3892))
- vscode: mark Qwen OAuth coder-model as Discontinued in model picker ([#3948](https://github.com/QwenLM/qwen-code/pull/3948))
- cli: show tool details in subagent approval banner ([#3956](https://github.com/QwenLM/qwen-code/pull/3956))
- cli: trim blank streaming tails from live preview ([#3965](https://github.com/QwenLM/qwen-code/pull/3965))
- core: route countSessionMessages through parseLineTolerant ([#3692](https://github.com/QwenLM/qwen-code/pull/3692))

### Other

- ci(release): keep skip-ci out of release PR titles ([#3950](https://github.com/QwenLM/qwen-code/pull/3950))
- chore: Add bilingual requirement to create-issue command ([#3952](https://github.com/QwenLM/qwen-code/pull/3952))
- [codex] Persist ACP model selection ([#3947](https://github.com/QwenLM/qwen-code/pull/3947))
- ci: reduce PR test matrix runtime ([#3962](https://github.com/QwenLM/qwen-code/pull/3962))

## [0.15.8](https://github.com/QwenLM/qwen-code/releases/tag/v0.15.8) - 2026-05-07

### Added

- web-templates: add light theme and toggle to /export HTML ([#3908](https://github.com/QwenLM/qwen-code/pull/3908))
- cli: replace inline AgentExecutionDisplay with always-on LiveAgentPanel ([#3909](https://github.com/QwenLM/qwen-code/pull/3909))

### Fixed

- skills: allow symlinks pointing outside the skills directory ([#3915](https://github.com/QwenLM/qwen-code/pull/3915))
- core: foreground agent entry lingering in status bar after completion ([#3921](https://github.com/QwenLM/qwen-code/pull/3921))
- cli: prevent ESC in background tasks dialog from cancelling running request ([#3922](https://github.com/QwenLM/qwen-code/pull/3922))
- memory: address code review feedback for auto-memory recall ([#3866](https://github.com/QwenLM/qwen-code/pull/3866))
- cli: use tmux-safe dots spinner to reduce redraw pressure ([#3903](https://github.com/QwenLM/qwen-code/pull/3903))

### Other

- test(sdk): align tool-control E2E with prior-read enforcement ([#3898](https://github.com/QwenLM/qwen-code/pull/3898))
- ci(issue-followup-bot): render bot comment newlines correctly ([#3918](https://github.com/QwenLM/qwen-code/pull/3918))
- ci(release): skip CI on the version-bump squash commit on main ([#3912](https://github.com/QwenLM/qwen-code/pull/3912))

## [0.15.7](https://github.com/QwenLM/qwen-code/releases/tag/v0.15.7) - 2026-05-07

### Added

- core: add FileReadCache and short-circuit unchanged Reads ([#3717](https://github.com/QwenLM/qwen-code/pull/3717))
- core: add shared permission flow for tool execution unification ([#3723](https://github.com/QwenLM/qwen-code/pull/3723))
- review: expand review pipeline + qwen review CLI subcommands ([#3754](https://github.com/QwenLM/qwen-code/pull/3754))
- telemetry: define HTTP OTLP endpoint behavior and signal routing ([#3779](https://github.com/QwenLM/qwen-code/pull/3779))
- core: event monitor tool with throttled stdout streaming (Phase C) ([#3684](https://github.com/QwenLM/qwen-code/pull/3684))
- cli: add MCP health pill to footer ([#3741](https://github.com/QwenLM/qwen-code/pull/3741))
- cli: wire Monitor entries into combined Background tasks dialog ([#3791](https://github.com/QwenLM/qwen-code/pull/3791))
- cli: include monitors in /tasks + add interactive-mode hint ([#3801](https://github.com/QwenLM/qwen-code/pull/3801))
- sdk-python: add PyPI release workflow ([#3685](https://github.com/QwenLM/qwen-code/pull/3685))
- core: support reasoning effort 'max' tier (DeepSeek extension) ([#3800](https://github.com/QwenLM/qwen-code/pull/3800))
- core: hint to background long-running foreground bash commands ([#3809](https://github.com/QwenLM/qwen-code/pull/3809))
- skills: parallelize loading + add path-conditional activation ([#3604](https://github.com/QwenLM/qwen-code/pull/3604))
- sdk-python: add network timeouts to release version helper ([#3833](https://github.com/QwenLM/qwen-code/pull/3833))
- cli: improve export format completion navigation ([#3701](https://github.com/QwenLM/qwen-code/pull/3701))
- cli: Add ability to switch models non-interactively from the cli ([#3783](https://github.com/QwenLM/qwen-code/pull/3783))
- weixin: add image sending support via CDN upload ([#3781](https://github.com/QwenLM/qwen-code/pull/3781))
- core,cli: surface and cancel auto-memory dream tasks ([#3836](https://github.com/QwenLM/qwen-code/pull/3836))
- cli: route foreground subagents through pill+dialog while running ([#3768](https://github.com/QwenLM/qwen-code/pull/3768))
- core: enforce prior read before Edit / WriteFile mutates a file ([#3774](https://github.com/QwenLM/qwen-code/pull/3774))
- cli: customize banner area (logo, title, hide) ([#3710](https://github.com/QwenLM/qwen-code/pull/3710))
- core: add signal.reason convention for ShellExecutionService (#3831 PR-1 of 3) ([#3842](https://github.com/QwenLM/qwen-code/pull/3842))
- cli: expand TUI markdown rendering ([#3680](https://github.com/QwenLM/qwen-code/pull/3680))

### Changed

- extract shared release helper utilities ([#3834](https://github.com/QwenLM/qwen-code/pull/3834))

### Fixed

- cli: honor proxy setting ([#3753](https://github.com/QwenLM/qwen-code/pull/3753))
- cli: restore SubAgent shortcut focus ([#3771](https://github.com/QwenLM/qwen-code/pull/3771))
- vscode-companion: align package eslint config with root and style cleanup ([#3782](https://github.com/QwenLM/qwen-code/pull/3782))
- test: restore abort-and-lifecycle stdin-close test to pre-#3723 version ([#3777](https://github.com/QwenLM/qwen-code/pull/3777))
- core: inject thinking blocks for DeepSeek anthropic-compatible provider ([#3788](https://github.com/QwenLM/qwen-code/pull/3788))
- cli: stop double-wrapping and double-printing API errors in non-interactive mode ([#3749](https://github.com/QwenLM/qwen-code/pull/3749))
- telemetry: suppress async resource attribute warning on startup ([#3807](https://github.com/QwenLM/qwen-code/pull/3807))
- core: address post-merge monitor tool and UI routing issues ([#3792](https://github.com/QwenLM/qwen-code/pull/3792))
- core: clear FileReadCache on every history rewrite path ([#3810](https://github.com/QwenLM/qwen-code/pull/3810))
- core: unescape shell-escaped file paths in Edit, WriteFile, and ReadFile tools ([#3820](https://github.com/QwenLM/qwen-code/pull/3820))
- openai: parse MiniMax thinking tags ([#3677](https://github.com/QwenLM/qwen-code/pull/3677))
- telemetry: add bounded shutdown timeout and fix service.version resource attribute ([#3813](https://github.com/QwenLM/qwen-code/pull/3813))
- acp: run auto compression before model sends ([#3698](https://github.com/QwenLM/qwen-code/pull/3698))
- core: coalesce MCP server rediscovery ([#3818](https://github.com/QwenLM/qwen-code/pull/3818))
- core: activate skills from discovered result paths ([#3852](https://github.com/QwenLM/qwen-code/pull/3852))
- core: use per-model settings for fast model side queries ([#3815](https://github.com/QwenLM/qwen-code/pull/3815))
- core: prevent auto-memory recall from blocking main request ([#3814](https://github.com/QwenLM/qwen-code/pull/3814))
- sdk-python: standardize TAG_PREFIX to include v suffix ([#3832](https://github.com/QwenLM/qwen-code/pull/3832))
- cli: prevent file paths from being treated as slash commands ([#3743](https://github.com/QwenLM/qwen-code/pull/3743))
- core: auto-compact subagent context to prevent overflow ([#3735](https://github.com/QwenLM/qwen-code/pull/3735))
- core: shrink file diff session records ([#3872](https://github.com/QwenLM/qwen-code/pull/3872))
- core: rebuild tool registry on subagent Config overrides so bound tools resolve to the subagent ([#3873](https://github.com/QwenLM/qwen-code/pull/3873))
- core: create temp dir before saving truncated shell output ([#3875](https://github.com/QwenLM/qwen-code/pull/3875))
- core: improve stream rate-limit retry handling ([#3790](https://github.com/QwenLM/qwen-code/pull/3790))
- core: address @tanzhenxin's PR-1 review notes (post-merge follow-up to #3842) ([#3886](https://github.com/QwenLM/qwen-code/pull/3886))
- core: stop per-subagent ToolRegistry on foreground-fork path ([#3887](https://github.com/QwenLM/qwen-code/pull/3887))
- cli: warn on ignored provider generation config ([#3883](https://github.com/QwenLM/qwen-code/pull/3883))

### Documentation

- core: point background-shell + monitor guidance at both /tasks and the dialog ([#3808](https://github.com/QwenLM/qwen-code/pull/3808))
- cli: document new banner customization settings ([#3885](https://github.com/QwenLM/qwen-code/pull/3885))

### Other

- chore: remove legacy Gemini workflows ([#3725](https://github.com/QwenLM/qwen-code/pull/3725))
- Add background agent resume and continuation ([#3739](https://github.com/QwenLM/qwen-code/pull/3739))
- Feat/stats model cost estimation rebase ([#3780](https://github.com/QwenLM/qwen-code/pull/3780))
- ci: add Qwen Code issue follow-up bot workflow ([#3854](https://github.com/QwenLM/qwen-code/pull/3854))

## [0.15.6](https://github.com/QwenLM/qwen-code/releases/tag/v0.15.6) - 2026-04-30

### Fixed

- memory: use project transcript path for dream ([#3722](https://github.com/QwenLM/qwen-code/pull/3722))
- cli: bound SubAgent display by visual height to prevent flicker ([#3721](https://github.com/QwenLM/qwen-code/pull/3721))
- cli: keep sticky todo panel compact ([#3647](https://github.com/QwenLM/qwen-code/pull/3647))
- core: replay DeepSeek reasoning_content on all assistant turns ([#3747](https://github.com/QwenLM/qwen-code/pull/3747))
- cli: correct model precedence — argv > settings > auth env vars ([#3645](https://github.com/QwenLM/qwen-code/pull/3645))
- core: preserve reasoning_content in rewind, compression, and merge paths (#3579) ([#3737](https://github.com/QwenLM/qwen-code/pull/3737))
- cli: persist directory add entries ([#3752](https://github.com/QwenLM/qwen-code/pull/3752))
- lsp: 修复 LSP 文档、isPathSafe 限制，并提升 LSP 工具调用率 ([#3615](https://github.com/QwenLM/qwen-code/pull/3615))
- vscode-companion: fill slash commands into input on Enter instead of auto-submitting ([#3618](https://github.com/QwenLM/qwen-code/pull/3618))
- ci: add merge-back PR for stable releases in release workflow ([#3764](https://github.com/QwenLM/qwen-code/pull/3764))

### Other

- chore(core): drop tool token usage tracking ([#3727](https://github.com/QwenLM/qwen-code/pull/3727))

## [0.15.5](https://github.com/QwenLM/qwen-code/releases/tag/v0.15.5) - 2026-04-29

### Added

- core: wire background shells into the task_stop tool ([#3687](https://github.com/QwenLM/qwen-code/pull/3687))
- skills: add tmux-real-user-testing skill for readable TUI test logs ([#3577](https://github.com/QwenLM/qwen-code/pull/3577))
- cli: wire background shells into combined Background tasks dialog ([#3720](https://github.com/QwenLM/qwen-code/pull/3720))

### Fixed

- cli: refresh static header on model switch ([#3667](https://github.com/QwenLM/qwen-code/pull/3667))
- core: inject reasoning_content on DeepSeek tool-call replays ([#3729](https://github.com/QwenLM/qwen-code/pull/3729))

### Other

- mcp config as cli ([#1279](https://github.com/QwenLM/qwen-code/pull/1279))

## [0.15.4](https://github.com/QwenLM/qwen-code/releases/tag/v0.15.4) - 2026-04-28

### Added

- Adds Catalan language support ([#3643](https://github.com/QwenLM/qwen-code/pull/3643))
- cli: add API preconnect to reduce first-call latency ([#3318](https://github.com/QwenLM/qwen-code/pull/3318))
- cli: Add argument-hint support for slash commands ([#3593](https://github.com/QwenLM/qwen-code/pull/3593))
- cli,core: LLM-generated summary labels for tool-call batches ([#3538](https://github.com/QwenLM/qwen-code/pull/3538))
- cli: add OSC notification support for iTerm2, Kitty, and Ghostty ([#3562](https://github.com/QwenLM/qwen-code/pull/3562))
- vscode: add tab dot indicator and notification system (#3106) ([#3661](https://github.com/QwenLM/qwen-code/pull/3661))
- core: model-facing agent control (task_stop, send_message, per-agent transcript) ([#3471](https://github.com/QwenLM/qwen-code/pull/3471))
- cli: background-agent UI — pill, combined dialog, detail view ([#3488](https://github.com/QwenLM/qwen-code/pull/3488))
- core: managed background shell pool with /tasks command ([#3642](https://github.com/QwenLM/qwen-code/pull/3642))

### Changed

- config: dedupe QWEN_CODE_API_TIMEOUT_MS env override logic ([#3653](https://github.com/QwenLM/qwen-code/pull/3653))

### Fixed

- vscode-companion: slash command completion not triggering after message submit ([#3609](https://github.com/QwenLM/qwen-code/pull/3609))
- cli: guard gradient rendering without colors ([#3640](https://github.com/QwenLM/qwen-code/pull/3640))
- config: support QWEN_CODE_API_TIMEOUT_MS across OAuth and non-OAuth paths ([#3629](https://github.com/QwenLM/qwen-code/pull/3629))
- cli: add API Key option to `qwen auth` interactive menu ([#3624](https://github.com/QwenLM/qwen-code/pull/3624))
- core: recover from `}{` glued records on session JSONL load (#3606) ([#3656](https://github.com/QwenLM/qwen-code/pull/3656))
- core: split tool-result media into follow-up user message for strict OpenAI compat ([#3617](https://github.com/QwenLM/qwen-code/pull/3617))
- core: handle shell line continuations in command splitting ([#3600](https://github.com/QwenLM/qwen-code/pull/3600))
- cli: recognize OpenAI-compatible providers in `qwen auth status` ([#3623](https://github.com/QwenLM/qwen-code/pull/3623))
- core,cli: stop stripping reasoning on model switch/history load ([#3682](https://github.com/QwenLM/qwen-code/pull/3682))
- ci: use squash merge for SDK release auto-merge ([#3690](https://github.com/QwenLM/qwen-code/pull/3690))
- cli: preserve description in subject-bearing thought chunks ([#3691](https://github.com/QwenLM/qwen-code/pull/3691))
- core: treat ask_user_question multiSelect as optional ([#3699](https://github.com/QwenLM/qwen-code/pull/3699))
- core: set DeepSeek V4 context to 1M and output to 384K ([#3693](https://github.com/QwenLM/qwen-code/pull/3693))
- ci: preserve preview version overrides ([#3705](https://github.com/QwenLM/qwen-code/pull/3705))

### Other

- chore(gitignore): add .codex directory ([#3665](https://github.com/QwenLM/qwen-code/pull/3665))
- Feat/openrouter auth ([#3576](https://github.com/QwenLM/qwen-code/pull/3576))
- test(cli): remove 8 flaky TUI input tests surfaced by CI history mining ([#3694](https://github.com/QwenLM/qwen-code/pull/3694))

## [0.15.3](https://github.com/QwenLM/qwen-code/releases/tag/v0.15.3) - 2026-04-26

### Added

- vscode: add native context menu copy actions for webview chat ([#3477](https://github.com/QwenLM/qwen-code/pull/3477))
- cli: add Traditional Chinese (zh-TW) as a UI language option ([#3569](https://github.com/QwenLM/qwen-code/pull/3569))
- vscode: expose /skills as slash command with secondary picker ([#2548](https://github.com/QwenLM/qwen-code/pull/2548))
- cli: add conversation rewind feature with double-ESC and /rewind command ([#3441](https://github.com/QwenLM/qwen-code/pull/3441))
- adds a Space-to-preview affordance to the /resume session picker ([#3605](https://github.com/QwenLM/qwen-code/pull/3605))
- cli: add sticky todo panel to app layouts ([#3507](https://github.com/QwenLM/qwen-code/pull/3507))

### Changed

- cli: undo OPENAI_MODEL precedence change in modelProviders lookup (#3567) ([#3633](https://github.com/QwenLM/qwen-code/pull/3633))

### Fixed

- cli: memoize useHistory() return to avoid unnecessary re-renders ([#3547](https://github.com/QwenLM/qwen-code/pull/3547))
- cli: respect OPENAI_MODEL precedence in CLI model resolution ([#3567](https://github.com/QwenLM/qwen-code/pull/3567))
- cli: add TUI flicker foundation fixes ([#3591](https://github.com/QwenLM/qwen-code/pull/3591))
- cli: drain runExitCleanup before process.exit in error handlers ([#3602](https://github.com/QwenLM/qwen-code/pull/3602))
- review: respect /language output setting for local reviews ([#3611](https://github.com/QwenLM/qwen-code/pull/3611))
- test: update rewind E2E Test 1 assertion after isRealUserTurn fix ([#3622](https://github.com/QwenLM/qwen-code/pull/3622))
- core: preserve settings-sourced apiKey when registry model envKey is absent ([#3495](https://github.com/QwenLM/qwen-code/pull/3495))
- telemetry: use safeJsonStringify in FileExporter to avoid circular reference crash ([#3630](https://github.com/QwenLM/qwen-code/pull/3630))
- core: match DeepSeek provider by model name for sglang/vllm (#3613) ([#3620](https://github.com/QwenLM/qwen-code/pull/3620))

### Performance

- core: cut runtime sync I/O on tool hot path by 91% ([#3581](https://github.com/QwenLM/qwen-code/pull/3581))

### Documentation

- github: tighten PR template validation guidance ([#3522](https://github.com/QwenLM/qwen-code/pull/3522))
- telemetry: clarify Alibaba Cloud console entry ([#3498](https://github.com/QwenLM/qwen-code/pull/3498))

### Other

- feat(SDK) Add Python SDK implementation for #3010 ([#3494](https://github.com/QwenLM/qwen-code/pull/3494))
- test(arena): cover select dialog key actions ([#3614](https://github.com/QwenLM/qwen-code/pull/3614))

## [0.15.2](https://github.com/QwenLM/qwen-code/releases/tag/v0.15.2) - 2026-04-24

### Added

- session: auto-title sessions via fast model, add /rename --auto ([#3540](https://github.com/QwenLM/qwen-code/pull/3540))
- web-search: remove built-in web_search tool, replace with MCP-based approach ([#3502](https://github.com/QwenLM/qwen-code/pull/3502))
- docs: add qwen-code skills, agents, and updated AGENTS.md ([#3575](https://github.com/QwenLM/qwen-code/pull/3575))
- vscode-companion: support /export session command ([#2592](https://github.com/QwenLM/qwen-code/pull/2592))

### Changed

- core: make OpenAI converter stateless (follow-up to #3525) ([#3550](https://github.com/QwenLM/qwen-code/pull/3550))
- vscode-ide-companion: undo #3450 split-stream timestamp sharing ([#3573](https://github.com/QwenLM/qwen-code/pull/3573))

### Fixed

- core: treat empty 'pages' parameter as unset in ReadFile ([#3559](https://github.com/QwenLM/qwen-code/pull/3559))
- i18n: sync mismatched keys between en.js and zh.js ([#3534](https://github.com/QwenLM/qwen-code/pull/3534))
- cli: remove residual blank lines after MCP init completes ([#3509](https://github.com/QwenLM/qwen-code/pull/3509))
- sdk-java: pass custom env to CLI process ([#3543](https://github.com/QwenLM/qwen-code/pull/3543))
- cli: promote resubmitted history prompt to most recent ([#3531](https://github.com/QwenLM/qwen-code/pull/3531))
- Strengthen error handling in qwenOAuth2.ts to prevent unhandled 'error' event ([#3481](https://github.com/QwenLM/qwen-code/pull/3481))
- acp: support SSE and HTTP MCP servers in ACP mode ([#3574](https://github.com/QwenLM/qwen-code/pull/3574))
- cli: run ACP Agent tool calls concurrently (#2516) ([#3463](https://github.com/QwenLM/qwen-code/pull/3463))
- cli: disable Kitty keyboard protocol on SIGINT to prevent garbled 9;5u output ([#3544](https://github.com/QwenLM/qwen-code/pull/3544))
- cli: dispatch queued slash commands through the slash path ([#3523](https://github.com/QwenLM/qwen-code/pull/3523))
- core: preserve reasoning_content during session resume and active sessions (GH#3579) ([#3590](https://github.com/QwenLM/qwen-code/pull/3590))

## [0.15.1](https://github.com/QwenLM/qwen-code/releases/tag/v0.15.1) - 2026-04-23

### Added

- cli: combine elapsed + timeout in shell time indicator ([#3512](https://github.com/QwenLM/qwen-code/pull/3512))

### Fixed

- core: scope StreamingToolCallParser per stream, not per Converter (#3516) ([#3525](https://github.com/QwenLM/qwen-code/pull/3525))
- cli: stop slash completion render loop ([#3533](https://github.com/QwenLM/qwen-code/pull/3533))

### Other

- chore: bump version to 0.15.1 ([#3541](https://github.com/QwenLM/qwen-code/pull/3541))

## [0.15.0](https://github.com/QwenLM/qwen-code/releases/tag/v0.15.0) - 2026-04-22

### Added

- acp: add complete hooks support for ACP integration ([#3248](https://github.com/QwenLM/qwen-code/pull/3248))
- optimize compact mode UX — shortcuts, settings sync, and safety ([#3100](https://github.com/QwenLM/qwen-code/pull/3100))
- hooks: Add HTTP Hook, Function Hook and Async Hook support ([#2827](https://github.com/QwenLM/qwen-code/pull/2827))
- memory: managed auto-memory and auto-dream system ([#3087](https://github.com/QwenLM/qwen-code/pull/3087))
- cli: support multi-line status line output ([#3311](https://github.com/QwenLM/qwen-code/pull/3311))
- skills: add /batch skill for parallel batch operations ([#3079](https://github.com/QwenLM/qwen-code/pull/3079))
- background subagents with headless and SDK support ([#3076](https://github.com/QwenLM/qwen-code/pull/3076))
- core: add path-based context rule injection from .qwen/rules/ ([#3339](https://github.com/QwenLM/qwen-code/pull/3339))
- cli: add dual-output sidecar mode for TUI ([#3352](https://github.com/QwenLM/qwen-code/pull/3352))
- bind `M-d` to a reasonable (Emacs-like) default ([#3358](https://github.com/QwenLM/qwen-code/pull/3358))
- core: detect tool validation retry loops and inject stop directive ([#3178](https://github.com/QwenLM/qwen-code/pull/3178))
- mcp: add OSC 52 copy hotkey for OAuth authorization URL ([#3393](https://github.com/QwenLM/qwen-code/pull/3393))
- vscode-ide-companion: add dedicated agent execution display ([#2590](https://github.com/QwenLM/qwen-code/pull/2590))
- cli: add early input capture to prevent keystroke loss during startup ([#3319](https://github.com/QwenLM/qwen-code/pull/3319))
- cli: support refreshInterval in statusLine for periodic refresh ([#3383](https://github.com/QwenLM/qwen-code/pull/3383))
- core: add dynamic swarm worker tool ([#3433](https://github.com/QwenLM/qwen-code/pull/3433))
- tools: add Markdown for Agents support to WebFetch tool ([#2734](https://github.com/QwenLM/qwen-code/pull/2734))
- core: enhanced loop detection with stagnation + validation-retry checks ([#3236](https://github.com/QwenLM/qwen-code/pull/3236))
- cli: add /doctor diagnostic command ([#3404](https://github.com/QwenLM/qwen-code/pull/3404))
- vscode-companion: enable Plan Mode toggle and approval UI ([#2551](https://github.com/QwenLM/qwen-code/pull/2551))
- cli: add session recap with /recap and auto-show on return ([#3434](https://github.com/QwenLM/qwen-code/pull/3434))
- cli: add bare startup mode ([#3448](https://github.com/QwenLM/qwen-code/pull/3448))
- vscode-ide-companion: support /insight command ([#2593](https://github.com/QwenLM/qwen-code/pull/2593))
- cli: add slashCommands.disabled setting to gate slash commands ([#3445](https://github.com/QwenLM/qwen-code/pull/3445))
- core: PDF text extraction fallback and Jupyter notebook parsing ([#3160](https://github.com/QwenLM/qwen-code/pull/3160))
- cli: add OAuth configuration flags to `mcp add` ([#3442](https://github.com/QwenLM/qwen-code/pull/3442))
- cli: add tool execution progress messages ([#3155](https://github.com/QwenLM/qwen-code/pull/3155))
- cli: make ACP message rewrite timeout configurable ([#3475](https://github.com/QwenLM/qwen-code/pull/3475))
- cli: attribute /stats rows to the originating subagent ([#3229](https://github.com/QwenLM/qwen-code/pull/3229))
- webui: render markdown in generic and web-fetch tool outputs ([#3469](https://github.com/QwenLM/qwen-code/pull/3469))
- cli: display real-time token consumption during streaming (#2742) ([#3329](https://github.com/QwenLM/qwen-code/pull/3329))
- retry: add persistent retry mode for unattended CI/CD environments ([#3080](https://github.com/QwenLM/qwen-code/pull/3080))
- vscode: replace OAuth with Coding Plan / API Key provider setup ([#3398](https://github.com/QwenLM/qwen-code/pull/3398))
- arena: add comparison summary for agent results ([#3394](https://github.com/QwenLM/qwen-code/pull/3394))
- session: add rename, delete, and auto-title generation for session ([#3093](https://github.com/QwenLM/qwen-code/pull/3093))
- cli: cap inline shell output with configurable line limit ([#3508](https://github.com/QwenLM/qwen-code/pull/3508))
- cli: auto-detect terminal theme ('auto' or unset) ([#3460](https://github.com/QwenLM/qwen-code/pull/3460))
- cli: Phase 2 — slash command multi-mode expansion, ACP fixes, and UX improvements ([#3377](https://github.com/QwenLM/qwen-code/pull/3377))

### Changed

- core: move fork subagent params from execute() to construction time ([#3255](https://github.com/QwenLM/qwen-code/pull/3255))
- cli: replace slash command whitelist with capability-based filtering (Phase 1) ([#3283](https://github.com/QwenLM/qwen-code/pull/3283))

### Fixed

- sdk: avoid leaking process exit listeners in ProcessTransport ([#3295](https://github.com/QwenLM/qwen-code/pull/3295))
- cli: prevent statusline spawn EBADF from crashing CLI (#3264) ([#3310](https://github.com/QwenLM/qwen-code/pull/3310))
- cli: remember "Start new chat session" until summary changes ([#3308](https://github.com/QwenLM/qwen-code/pull/3308))
- cli: defer update notifications until model response completes ([#3321](https://github.com/QwenLM/qwen-code/pull/3321))
- core: limit skill watcher depth to prevent FD exhaustion ([#3320](https://github.com/QwenLM/qwen-code/pull/3320))
- core: strip thinking blocks from history on model switch ([#3315](https://github.com/QwenLM/qwen-code/pull/3315))
- core: add shell argument quoting guidance to prevent special char errors ([#3327](https://github.com/QwenLM/qwen-code/pull/3327))
- cli: reduce terminal redraw cursor movement ([#3381](https://github.com/QwenLM/qwen-code/pull/3381))
- dingtalk: only suffix '(cont.)' on continuation chunks, not the first ([#2977](https://github.com/QwenLM/qwen-code/pull/2977))
- dingtalk: preserve empty text after @mention strip instead of falling back ([#2978](https://github.com/QwenLM/qwen-code/pull/2978))
- dingtalk: remove reactionContext map to stop leak on blocked messages ([#2979](https://github.com/QwenLM/qwen-code/pull/2979))
- sandbox: fall back to 'latest' tag when image name has no colon ([#2962](https://github.com/QwenLM/qwen-code/pull/2962))
- scripts: remove duplicate bundle rmSync in clean script ([#2964](https://github.com/QwenLM/qwen-code/pull/2964))
- integration-tests: honor stdinDoesNotEnd option ([#2966](https://github.com/QwenLM/qwen-code/pull/2966))
- scripts: Fix `"undefined Options: ..."` in generated JSON schema for enum settings without descriptions. ([#2963](https://github.com/QwenLM/qwen-code/pull/2963))
- text-buffer: unify offset-to-position logic ([#2969](https://github.com/QwenLM/qwen-code/pull/2969))
- weixin: check full 4-byte PNG magic signature ([#2970](https://github.com/QwenLM/qwen-code/pull/2970))
- cli: re-arm disconnected listener on rebuilt AcpBridge after crash ([#2975](https://github.com/QwenLM/qwen-code/pull/2975))
- sdk: settle pending next() promise in Stream.return() to prevent hangs ([#2981](https://github.com/QwenLM/qwen-code/pull/2981))
- cli: auto-submit on number key press in AskUserQuestionDialog ([#3407](https://github.com/QwenLM/qwen-code/pull/3407))
- tool-registry: add lazy factory registration with inflight concurrency dedup ([#3297](https://github.com/QwenLM/qwen-code/pull/3297))
- cli: wait for dual output stream shutdown ([#3416](https://github.com/QwenLM/qwen-code/pull/3416))
- build: invoke tsx directly via node --import instead of npx ([#3237](https://github.com/QwenLM/qwen-code/pull/3237))
- core: support older Git during repository initialization ([#3436](https://github.com/QwenLM/qwen-code/pull/3436))
- cli: /clear dismisses active /btw side-question dialog ([#3431](https://github.com/QwenLM/qwen-code/pull/3431))
- cli: let /btw use live conversation context ([#3429](https://github.com/QwenLM/qwen-code/pull/3429))
- display ">100%" when context usage exceeds limit ([#2766](https://github.com/QwenLM/qwen-code/pull/2766))
- ui: constrain shell output width to prevent box overflow ([#2857](https://github.com/QwenLM/qwen-code/pull/2857))
- core: remove abort listener during cleanup ([#3438](https://github.com/QwenLM/qwen-code/pull/3438))
- vscode-ide-companion: preserve split stream message ordering ([#3450](https://github.com/QwenLM/qwen-code/pull/3450))
- core: normalize Windows PATH for MCP stdio servers ([#3451](https://github.com/QwenLM/qwen-code/pull/3451))
- core: prevent malformed permission rules from becoming tool-wide catch-alls ([#3467](https://github.com/QwenLM/qwen-code/pull/3467))
- cli: pin /recap above input and align defaults with fastModel ([#3478](https://github.com/QwenLM/qwen-code/pull/3478))
- cli: rework session recap rendering and add blur threshold setting ([#3482](https://github.com/QwenLM/qwen-code/pull/3482))
- mcp: make the OAuth authorization URL clickable when wrapped ([#3489](https://github.com/QwenLM/qwen-code/pull/3489))
- core: recover from truncated tool calls via multi-turn continuation ([#3313](https://github.com/QwenLM/qwen-code/pull/3313))
- editor: detect Zed.app on macOS when CLI is not in PATH ([#3303](https://github.com/QwenLM/qwen-code/pull/3303))
- openai: when samplingParams is set, pass it through verbatim ([#3458](https://github.com/QwenLM/qwen-code/pull/3458))
- Handle missing xdg-open (ENOENT) gracefully to prevent crash ([#1675](https://github.com/QwenLM/qwen-code/pull/1675))
- core: use empty string instead of null for reasoning-only assistant content ([#3499](https://github.com/QwenLM/qwen-code/pull/3499))
- cli: inject plan/subagent/arena system reminders in ACP (#1151) ([#3479](https://github.com/QwenLM/qwen-code/pull/3479))
- core: reject truncated subagent write_file calls ([#3505](https://github.com/QwenLM/qwen-code/pull/3505))

### Performance

- vscode: fix input lag in long conversations ([#2550](https://github.com/QwenLM/qwen-code/pull/2550))

### Documentation

- fix Windows install command to work in both CMD and PowerShell ([#3252](https://github.com/QwenLM/qwen-code/pull/3252))
- update authentication methods to reflect OAuth discontinuation ([#3325](https://github.com/QwenLM/qwen-code/pull/3325))

### Other

- test(core): stabilize glob truncation tests ([#3322](https://github.com/QwenLM/qwen-code/pull/3322))
- test(integration): match new cron notification format in interactive tests ([#3402](https://github.com/QwenLM/qwen-code/pull/3402))
- Fix typo in class name ([#2189](https://github.com/QwenLM/qwen-code/pull/2189))
- test(core): update scheduler registry mock ([#3415](https://github.com/QwenLM/qwen-code/pull/3415))
- ci(stale): enable 60+30 stale/close policy for pull requests ([#3375](https://github.com/QwenLM/qwen-code/pull/3375))
- Revert "feat(core): add dynamic swarm worker tool" ([#3468](https://github.com/QwenLM/qwen-code/pull/3468))
- test(integration): switch settings-migration probe from --help to mcp list ([#3486](https://github.com/QwenLM/qwen-code/pull/3486))

## [0.14.5](https://github.com/QwenLM/qwen-code/releases/tag/v0.14.5) - 2026-04-15

### Added

- cli/sdk: expose /context usage data in non-interactive mode and SDK API ([#2916](https://github.com/QwenLM/qwen-code/pull/2916))
- cli: add startup performance profiler ([#3232](https://github.com/QwenLM/qwen-code/pull/3232))
- core: implement fork subagent for context sharing ([#2936](https://github.com/QwenLM/qwen-code/pull/2936))
- vscode-ide-companion: add /account for account display ([#2984](https://github.com/QwenLM/qwen-code/pull/2984))
- acp: LLM-based message rewrite middleware with custom prompts ([#3191](https://github.com/QwenLM/qwen-code/pull/3191))
- auth: discontinue Qwen OAuth free tier (2026-04-15 cutoff) ([#3291](https://github.com/QwenLM/qwen-code/pull/3291))

### Fixed

- core: detect rate-limit errors from streamed SSE frames ([#3246](https://github.com/QwenLM/qwen-code/pull/3246))
- vscode: limit session tab title length to prevent tab bar overflow ([#3249](https://github.com/QwenLM/qwen-code/pull/3249))
- core: respect custom Gemini baseUrl from modelProviders ([#3212](https://github.com/QwenLM/qwen-code/pull/3212))
- core: allow thought-only responses in GeminiChat stream validation ([#3251](https://github.com/QwenLM/qwen-code/pull/3251))
- cli: make /bug easier to open in terminals without hyperlink support ([#3257](https://github.com/QwenLM/qwen-code/pull/3257))
- cli: ignore literal Tab input in BaseTextInput ([#3270](https://github.com/QwenLM/qwen-code/pull/3270))
- channels/dingtalk: prioritize senderStaffId over senderId for allowedUsers matching ([#3294](https://github.com/QwenLM/qwen-code/pull/3294))
- cli: block discontinued qwen-oauth model selection in ModelDialog ([#3299](https://github.com/QwenLM/qwen-code/pull/3299))

## [0.14.4](https://github.com/QwenLM/qwen-code/releases/tag/v0.14.4) - 2026-04-13

### Added

- cli: CJK word segmentation and Ctrl+arrow navigation optimization ([#2942](https://github.com/QwenLM/qwen-code/pull/2942))
- replace text input with model picker for Fast Model in /settings ([#3120](https://github.com/QwenLM/qwen-code/pull/3120))
- show description for active setting in /settings dialog ([#3116](https://github.com/QwenLM/qwen-code/pull/3116))
- i18n: add French (fr-FR) locale support ([#3126](https://github.com/QwenLM/qwen-code/pull/3126))
- cli: queue input editing — pop queued messages for editing via ↑/ESC ([#2871](https://github.com/QwenLM/qwen-code/pull/2871))
- channels: add voice message support in TelegramAdapter ([#3150](https://github.com/QwenLM/qwen-code/pull/3150))
- cli: support tools.sandboxImage in settings ([#3146](https://github.com/QwenLM/qwen-code/pull/3146))
- cli: warn when workspace overrides global modelProviders ([#3148](https://github.com/QwenLM/qwen-code/pull/3148))
- hooks: Add StopFailure and PostCompact hook events ([#2825](https://github.com/QwenLM/qwen-code/pull/2825))
- core: intelligent tool parallelism with Kind-based batching and shell read-only detection ([#2864](https://github.com/QwenLM/qwen-code/pull/2864))
- add contextual tips system with post-response context awareness ([#2904](https://github.com/QwenLM/qwen-code/pull/2904))
- subagents: propagate approval mode to sub-agents ([#3066](https://github.com/QwenLM/qwen-code/pull/3066))
- skills: add model override support via skill frontmatter ([#2949](https://github.com/QwenLM/qwen-code/pull/2949))
- cli: support bare exit/quit commands to exit the CLI ([#3201](https://github.com/QwenLM/qwen-code/pull/3201))
- subagents: add disallowedTools field to agent definitions ([#3064](https://github.com/QwenLM/qwen-code/pull/3064))
- core: add microcompaction for idle context cleanup ([#3006](https://github.com/QwenLM/qwen-code/pull/3006))

### Changed

- merge test-utils package into core ([#3200](https://github.com/QwenLM/qwen-code/pull/3200))

### Fixed

- vscode: force fresh ACP session on new-session action ([#2874](https://github.com/QwenLM/qwen-code/pull/2874))
- cli: prioritize slash command completions ([#3104](https://github.com/QwenLM/qwen-code/pull/3104))
- cli: improve markdown table rendering in terminal ([#2914](https://github.com/QwenLM/qwen-code/pull/2914))
- prevent statusline script from corrupting settings.json ([#3091](https://github.com/QwenLM/qwen-code/pull/3091))
- cli: check NEWLINE before SUBMIT in TextInput multiline mode ([#3094](https://github.com/QwenLM/qwen-code/pull/3094))
- input: preserve tab characters in pasted content ([#3045](https://github.com/QwenLM/qwen-code/pull/3045))
- use latest assistant token count on resume instead of stale compression checkpoint ([#3109](https://github.com/QwenLM/qwen-code/pull/3109))
- upgrade normalize-package-data to 7.0.1 (fixes DEP0169 warning) ([#2865](https://github.com/QwenLM/qwen-code/pull/2865))
- core: cap recursive file crawler at 100k entries to prevent OOM ([#3138](https://github.com/QwenLM/qwen-code/pull/3138))
- channels: apply proxy settings to channel start command ([#3136](https://github.com/QwenLM/qwen-code/pull/3136))
- lazy-load channel plugins to eliminate DEP0040 startup warning ([#3134](https://github.com/QwenLM/qwen-code/pull/3134))
- core: fall back to CLI confirmation when IDE diff open fails ([#3031](https://github.com/QwenLM/qwen-code/pull/3031))
- core: handle empty OAuth refresh response body ([#3123](https://github.com/QwenLM/qwen-code/pull/3123))
- followup: fix follow-up suggestions not working on OpenAI-compatible providers ([#3151](https://github.com/QwenLM/qwen-code/pull/3151))
- cli: recover from stuck bracketed-paste mode and keep Ctrl+C reachable ([#3181](https://github.com/QwenLM/qwen-code/pull/3181))
- cli: set qwen3.5-plus as default model for Coding Plan ([#3193](https://github.com/QwenLM/qwen-code/pull/3193))
- core: respect respectGitIgnore setting in @file injection path ([#3197](https://github.com/QwenLM/qwen-code/pull/3197))
- core: show clear error when MCP server cwd does not exist ([#3192](https://github.com/QwenLM/qwen-code/pull/3192))
- cli: honor --openai-api-key in non-interactive auth validation ([#3187](https://github.com/QwenLM/qwen-code/pull/3187))
- cli: stop refilling input with prior prompt on cancel ([#3208](https://github.com/QwenLM/qwen-code/pull/3208))
- core: allow Unicode characters in agent names ([#3194](https://github.com/QwenLM/qwen-code/pull/3194))

### Documentation

- readme: Add announcement for Qwen OAuth free tier policy adjustment ([#3207](https://github.com/QwenLM/qwen-code/pull/3207))
- update quota exceeded alternatives to OpenRouter and Fireworks ([#3217](https://github.com/QwenLM/qwen-code/pull/3217))

### Other

- chore: remove legacy directories (.gcp, .aoneci, hello, .allstar) ([#3199](https://github.com/QwenLM/qwen-code/pull/3199))
- ci(release): parallelize release validation ([#3132](https://github.com/QwenLM/qwen-code/pull/3132))
- chore: bump version to 0.14.4 ([#3209](https://github.com/QwenLM/qwen-code/pull/3209))

## [0.14.3](https://github.com/QwenLM/qwen-code/releases/tag/v0.14.3) - 2026-04-10

### Added

- plan: add "Yes, restore previous mode" option when exiting plan mode ([#3008](https://github.com/QwenLM/qwen-code/pull/3008))
- review: enhance /review with deterministic analysis, autofix, and security hardening ([#2932](https://github.com/QwenLM/qwen-code/pull/2932))
- ui: add customizable status line with /statusline command ([#2923](https://github.com/QwenLM/qwen-code/pull/2923))

### Changed

- centralize IDE diff interaction in CoreToolScheduler ([#2728](https://github.com/QwenLM/qwen-code/pull/2728))
- rename verboseMode to compactMode for better UX clarity ([#3075](https://github.com/QwenLM/qwen-code/pull/3075))

### Fixed

- ui: Remove dead dirs state and unused hook parameter from InputPrompt ([#2891](https://github.com/QwenLM/qwen-code/pull/2891))
- followup: prevent tool call UI leak and Enter accept buffer race ([#2872](https://github.com/QwenLM/qwen-code/pull/2872))
- core: add getDefaultPermission and allowExternalPaths to ripGrep tool ([#2948](https://github.com/QwenLM/qwen-code/pull/2948))
- webui: fix chat input scrollbar not draggable in VS Code plugin ([#3038](https://github.com/QwenLM/qwen-code/pull/3038))
- bundle: inline tree-sitter WASM for bundled installs ([#2985](https://github.com/QwenLM/qwen-code/pull/2985))
- cli: serialize subagent confirmation focus to prevent concurrent input conflicts ([#2930](https://github.com/QwenLM/qwen-code/pull/2930))
- permissions: match env-prefixed shell commands against saved permission rules ([#2850](https://github.com/QwenLM/qwen-code/pull/2850))
- prevent Shift+Tab from accepting prompt placeholder suggestion ([#3060](https://github.com/QwenLM/qwen-code/pull/3060))
- weixin: add missing iLink headers to QR code login flow ([#3044](https://github.com/QwenLM/qwen-code/pull/3044))
- improve /model --fast description clarity ([#3077](https://github.com/QwenLM/qwen-code/pull/3077))
- cli: add 'detail' subcommand to /context command ([#3042](https://github.com/QwenLM/qwen-code/pull/3042))
- persist ProceedAlways permission outcome in compact mode ([#3069](https://github.com/QwenLM/qwen-code/pull/3069))
- add --fast hint to /model description for discoverability ([#3086](https://github.com/QwenLM/qwen-code/pull/3086))

### Other

- chore: remove outdated pr-review skill ([#3028](https://github.com/QwenLM/qwen-code/pull/3028))
- test: add tests for confirmation-bus, prompt-registry, and cli/core modules ([#2272](https://github.com/QwenLM/qwen-code/pull/2272))
- [codex] fix checkpointing init in non-repo directories ([#3041](https://github.com/QwenLM/qwen-code/pull/3041))
- chore: bump version to 0.14.3 ([#3112](https://github.com/QwenLM/qwen-code/pull/3112))

## [0.14.2](https://github.com/QwenLM/qwen-code/releases/tag/v0.14.2) - 2026-04-08

### Added

- cli: implement /plan command for plan mode ([#2921](https://github.com/QwenLM/qwen-code/pull/2921))
- core: thinking block cross-turn retention with idle cleanup ([#2897](https://github.com/QwenLM/qwen-code/pull/2897))
- core: adaptive output token escalation (8K default + 64K retry) ([#2898](https://github.com/QwenLM/qwen-code/pull/2898))
- add bugfix workflow, test-engineer agent, and debugging skills ([#2881](https://github.com/QwenLM/qwen-code/pull/2881))
- add qwen3.6-plus model to ModelStudio Coding Plan ([#3015](https://github.com/QwenLM/qwen-code/pull/3015))

### Fixed

- vscode-ide-companion: fix blank screen in VS Code 0.14.1 webview ([#2959](https://github.com/QwenLM/qwen-code/pull/2959))
- hooks: preserve null exit code from signal kills instead of collapsing to 0 ([#2976](https://github.com/QwenLM/qwen-code/pull/2976))
- cli: disable follow-up suggestions by default ([#2954](https://github.com/QwenLM/qwen-code/pull/2954))
- cli: fix csiUPrefix error in Linux/Wayland ([#2995](https://github.com/QwenLM/qwen-code/pull/2995))
- cli: sync packages/cli version and sandboxImageUri to 0.14.2 ([#3026](https://github.com/QwenLM/qwen-code/pull/3026))

### Other

- bump version to 0.14.2 ([#3020](https://github.com/QwenLM/qwen-code/pull/3020))

## [0.14.1](https://github.com/QwenLM/qwen-code/releases/tag/v0.14.1) - 2026-04-07

### Added

- cli: enhance /btw side question with improved prompt and Ctrl+C/D cancel ([#2776](https://github.com/QwenLM/qwen-code/pull/2776))
- cli, webui: add follow-up suggestions feature ([#2525](https://github.com/QwenLM/qwen-code/pull/2525))
- webui: unify remaining tool display labels ([#2595](https://github.com/QwenLM/qwen-code/pull/2595))
- allow Ctrl+Y to skip rate-limit retry delay immediately ([#2420](https://github.com/QwenLM/qwen-code/pull/2420))
- prompt: add dangerous actions behavior guidance in system prompt ([#2889](https://github.com/QwenLM/qwen-code/pull/2889))
- core: implement mid-turn queue drain for agent execution ([#2854](https://github.com/QwenLM/qwen-code/pull/2854))
- to #2767, support verbose and compact mode swither with ctrl-o ([#2770](https://github.com/QwenLM/qwen-code/pull/2770))

### Changed

- tools: remove duplicate proxy setup in WebFetchTool ([#2888](https://github.com/QwenLM/qwen-code/pull/2888))

### Fixed

- hooks: clean up abort listener in error handler ([#2841](https://github.com/QwenLM/qwen-code/pull/2841))
- cli: commit pending AI response before adding hook system message ([#2848](https://github.com/QwenLM/qwen-code/pull/2848))
- subagents: preserve session subagents during cache refresh ([#2895](https://github.com/QwenLM/qwen-code/pull/2895))
- telegram: send only failed chunk as plaintext fallback ([#2894](https://github.com/QwenLM/qwen-code/pull/2894))
- auth: only release token refresh lock if it was acquired ([#2893](https://github.com/QwenLM/qwen-code/pull/2893))
- extensions: handle individual extension update check failures ([#2892](https://github.com/QwenLM/qwen-code/pull/2892))
- mcp: clear OAuth callback timeout on all completion paths ([#2890](https://github.com/QwenLM/qwen-code/pull/2890))
- mcp: clean up directory listener on connect failure ([#2896](https://github.com/QwenLM/qwen-code/pull/2896))
- permissions: allow non-core tools to bypass coreTools allowlist ([#2843](https://github.com/QwenLM/qwen-code/pull/2843))
- prevent output-language.md from being overwritten on startup ([#2842](https://github.com/QwenLM/qwen-code/pull/2842))
- cli: restore ? shortcuts in vim normal mode ([#2884](https://github.com/QwenLM/qwen-code/pull/2884))
- cli: prevent ideCommand failure from breaking all slash commands… ([#2822](https://github.com/QwenLM/qwen-code/pull/2822))
- improve ACP connection reliability with spawn retry and auto-reconnect ([#2804](https://github.com/QwenLM/qwen-code/pull/2804))
- vscode: inherit model selection for new chat tabs ([#2802](https://github.com/QwenLM/qwen-code/pull/2802))
- hooks: parse JSON output on exit code 2 to preserve hook additionalContext ([#2815](https://github.com/QwenLM/qwen-code/pull/2815))
- cli: remove quote-based drag detection to prevent input lag ([#2837](https://github.com/QwenLM/qwen-code/pull/2837))
- cli: restore previous theme on /theme cancel (refs #2833) ([#2834](https://github.com/QwenLM/qwen-code/pull/2834))
- extensions: await async calls in extension refresh chain ([#2835](https://github.com/QwenLM/qwen-code/pull/2835))
- cli: preserve runtime-added models when saving settings ([#2455](https://github.com/QwenLM/qwen-code/pull/2455))
- tools: exit_plan_mode now exits correctly in YOLO mode ([#2586](https://github.com/QwenLM/qwen-code/pull/2586))
- vscode: remove @vscode/vsce from devDependencies to fix local build ([#2824](https://github.com/QwenLM/qwen-code/pull/2824))
- webui: remove @qwen-code/qwen-code-core dependency ([#2902](https://github.com/QwenLM/qwen-code/pull/2902))
- core: coerce stringified JSON values for anyOf/oneOf MCP tool schemas ([#2858](https://github.com/QwenLM/qwen-code/pull/2858))
- weixin: add missing iLink-App-Id and iLink-App-ClientVersion headers ([#2943](https://github.com/QwenLM/qwen-code/pull/2943))

### Other

- chore: bump version to 0.14.1 ([#2849](https://github.com/QwenLM/qwen-code/pull/2849))
- Fix Markdown table cell separator escaping in MarkdownDisplay.tsx ([#2463](https://github.com/QwenLM/qwen-code/pull/2463))
- Remove CODEOWNERS file ([#2937](https://github.com/QwenLM/qwen-code/pull/2937))

## [0.14.0](https://github.com/QwenLM/qwen-code/releases/tag/v0.14.0) - 2026-04-03

### Added

- hooks: remove experimental flag and add disabled state UI ([#2781](https://github.com/QwenLM/qwen-code/pull/2781))
- vscode: add retry logic and auto-reconnect for ACP connection ([#2666](https://github.com/QwenLM/qwen-code/pull/2666))
- add cross-provider model selection for subagents ([#2698](https://github.com/QwenLM/qwen-code/pull/2698))
- extension: Add npm registry support for extension installation ([#2719](https://github.com/QwenLM/qwen-code/pull/2719))
- cron: add in-session loop scheduling with cron tools ([#2731](https://github.com/QwenLM/qwen-code/pull/2731))
- channels: add extensible Channels platform with plugin system and Telegram/WeChat/DingTalk channels ([#2628](https://github.com/QwenLM/qwen-code/pull/2628))
- mcp: add reconnect command and implement auto-reconnect logic ([#2428](https://github.com/QwenLM/qwen-code/pull/2428))

### Changed

- ui: improve hook event handling with dedicated history items ([#2696](https://github.com/QwenLM/qwen-code/pull/2696))
- PR #2666 ACP retry/reconnect logic ([#2792](https://github.com/QwenLM/qwen-code/pull/2792))

### Fixed

- add .qwen path replacement in markdown files during extension install ([#2769](https://github.com/QwenLM/qwen-code/pull/2769))
- normalize proxy URLs to support addresses without protocol prefix ([#2745](https://github.com/QwenLM/qwen-code/pull/2745))
- make /compress handle tool-heavy conversations correctly ([#2659](https://github.com/QwenLM/qwen-code/pull/2659))
- core: robustly resolve tree-sitter WASM path for symlinked CLI installations ([#2764](https://github.com/QwenLM/qwen-code/pull/2764))
- prevent subagent telemetry from overwriting main agent footer context ([#2765](https://github.com/QwenLM/qwen-code/pull/2765))
- upgrade @lydell/node-pty to 1.2.0-beta.10 to fix PTY FD leak on macOS ([#2777](https://github.com/QwenLM/qwen-code/pull/2777))
- allow web fetch approvals in plan mode ([#2763](https://github.com/QwenLM/qwen-code/pull/2763))
- prevent orphan ACP processes on tab close and clean up MCP subprocesses on shutdown ([#2662](https://github.com/QwenLM/qwen-code/pull/2662))
- cli: enhance KeypressProvider with kitty sequence timeout manage… ([#2612](https://github.com/QwenLM/qwen-code/pull/2612))
- delete design doc ([#2789](https://github.com/QwenLM/qwen-code/pull/2789))
- resolve punycode to userland package and skip env var test in sandbox ([#2796](https://github.com/QwenLM/qwen-code/pull/2796))
- hide skills with cron allowedTools when cron is disabled ([#2811](https://github.com/QwenLM/qwen-code/pull/2811))

### Other

- Enhance /review: add verification, false positive control, and PR comments ([#2687](https://github.com/QwenLM/qwen-code/pull/2687))
- chore(channels): make plugin-example private and remove from release workflow ([#2801](https://github.com/QwenLM/qwen-code/pull/2801))
- 🎉 feat: add Qwen3.6-Plus model support ([#2820](https://github.com/QwenLM/qwen-code/pull/2820))

## [0.13.2](https://github.com/QwenLM/qwen-code/releases/tag/v0.13.2) - 2026-03-30

### Added

- add bundled qc-helper skill, qwen-code-claw reference, and README claw guide ([#2623](https://github.com/QwenLM/qwen-code/pull/2623))

### Fixed

- docs: update references from Bailian to ModelStudio in README an… ([#2714](https://github.com/QwenLM/qwen-code/pull/2714))
- shell: resolve Git Bash path for node-pty on Windows ([#2733](https://github.com/QwenLM/qwen-code/pull/2733))
- resolve /clear command and ESC key lag caused by hooks system ([#2656](https://github.com/QwenLM/qwen-code/pull/2656))
- preserve original line endings (CRLF/LF) when editing files ([#2707](https://github.com/QwenLM/qwen-code/pull/2707))
- core: resolve tree-sitter wasm path for symlinked CLI ([#2744](https://github.com/QwenLM/qwen-code/pull/2744))
- cli: prevent terminal response leakage on high-latency SSH ([#2718](https://github.com/QwenLM/qwen-code/pull/2718))
- shell: remove command substitution deny check from getDefaultPermission ([#2747](https://github.com/QwenLM/qwen-code/pull/2747))
- make list_directory integration test more deterministic ([#2752](https://github.com/QwenLM/qwen-code/pull/2752))

### Documentation

- clarify envKey usage and add env field examples ([#2715](https://github.com/QwenLM/qwen-code/pull/2715))

### Other

- chore: bump version to 0.13.1 ([#2716](https://github.com/QwenLM/qwen-code/pull/2716))
- chore: release v0.13.2 ([#2750](https://github.com/QwenLM/qwen-code/pull/2750))

## [0.13.1](https://github.com/QwenLM/qwen-code/releases/tag/v0.13.1) - 2026-03-27

### Added

- hooks: Add comprehensive hook execution telemetry ([#2421](https://github.com/QwenLM/qwen-code/pull/2421))
- hooks ui: refactor ui for Qwen Code hooks ([#2602](https://github.com/QwenLM/qwen-code/pull/2602))
- human-readable permission labels, deny rule feedback, and multi-dir search improvements ([#2637](https://github.com/QwenLM/qwen-code/pull/2637))
- auth: implement Alibaba Cloud Standard API Key support ([#2668](https://github.com/QwenLM/qwen-code/pull/2668))

### Fixed

- extensions: support non-GitHub git URLs for extension installation ([#2539](https://github.com/QwenLM/qwen-code/pull/2539))
- cli: `/memory show --project` and `--global` now display all configured context files ([#2368](https://github.com/QwenLM/qwen-code/pull/2368))
- mcp: restore trust+isTrustedFolder permission check in getDefaultPermission ([#2642](https://github.com/QwenLM/qwen-code/pull/2642))
- cli: preserve selected auth type on startup auth failure ([#2080](https://github.com/QwenLM/qwen-code/pull/2080))
- vscode-ide-companion: improve ACP error handling to prevent silent loading hangs ([#2546](https://github.com/QwenLM/qwen-code/pull/2546))
- vscode-ide-companion: silence secondary sidebar warning on older VS Code versions ([#2545](https://github.com/QwenLM/qwen-code/pull/2545))
- lsp: improve C++/Java/Python language server support ([#2547](https://github.com/QwenLM/qwen-code/pull/2547))
- vscode-ide-companion: preserve model metadata on switch ([#2591](https://github.com/QwenLM/qwen-code/pull/2591))
- windows: support git bash/MSYS2 shell detection on Windows ([#2645](https://github.com/QwenLM/qwen-code/pull/2645))
- shell: handle PTY race condition errors gracefully ([#2611](https://github.com/QwenLM/qwen-code/pull/2611))
- acp-integration/agent: clear stale subagent diff confirmation after IDE accept ([#2631](https://github.com/QwenLM/qwen-code/pull/2631))
- use config working directory for OpenAI logger path resolution in ACP mode ([#2675](https://github.com/QwenLM/qwen-code/pull/2675))
- @ file search stops working after selecting a slash command ([#2694](https://github.com/QwenLM/qwen-code/pull/2694))
- acp: align permission flow across clients ([#2690](https://github.com/QwenLM/qwen-code/pull/2690))

### Documentation

- add hooks documentation and fix JSON schema ([#2679](https://github.com/QwenLM/qwen-code/pull/2679))

### Other

- test(sdk): improve tool control docs and add pattern matching tests ([#2644](https://github.com/QwenLM/qwen-code/pull/2644))
- test(sdk): improve permission message pattern matching ([#2712](https://github.com/QwenLM/qwen-code/pull/2712))

## [0.13.0](https://github.com/QwenLM/qwen-code/releases/tag/v0.13.0) - 2026-03-23

### Added

- add system prompt customization options in SDK and CLI ([#2400](https://github.com/QwenLM/qwen-code/pull/2400))
- hooks: implement hooks extension mechanism ([#2352](https://github.com/QwenLM/qwen-code/pull/2352))
- core: execute task tools concurrently for improved performance ([#2434](https://github.com/QwenLM/qwen-code/pull/2434))
- arena: Add agent collaboration arena with multi-model competitive execution ([#1912](https://github.com/QwenLM/qwen-code/pull/1912))
- ui: Display token usage in the loading/progress indicator ([#2445](https://github.com/QwenLM/qwen-code/pull/2445))
- vscode-ide-companion: add Tab key fill-only behavior for completions ([#2431](https://github.com/QwenLM/qwen-code/pull/2431))
- add /context command to display context window token usage breakdown ([#1835](https://github.com/QwenLM/qwen-code/pull/1835))
- support skills in .agents directory and other provider directories ([#2202](https://github.com/QwenLM/qwen-code/pull/2202))
- add `auth` CLI command and Qwen Code Claw skill ([#2440](https://github.com/QwenLM/qwen-code/pull/2440))
- export: add metadata and statistics tracking ([#2328](https://github.com/QwenLM/qwen-code/pull/2328))
- hooks: Implement 10 core event hooks for session lifecycle and tool execution ([#2203](https://github.com/QwenLM/qwen-code/pull/2203))
- support permission ([#2283](https://github.com/QwenLM/qwen-code/pull/2283))
- add .agents/skills as a skill provider directory ([#2476](https://github.com/QwenLM/qwen-code/pull/2476))
- vscode-ide-companion: add image paste support ([#1978](https://github.com/QwenLM/qwen-code/pull/1978))
- storage: support configurable runtime output directory ([#2127](https://github.com/QwenLM/qwen-code/pull/2127))
- core: add Explore agent and rename TaskTool to AgentTool ([#2489](https://github.com/QwenLM/qwen-code/pull/2489))
- hooks: use extension dir files instead of tmp dir files ([#2478](https://github.com/QwenLM/qwen-code/pull/2478))
- cli: add /btw slash command for ephemeral side questions ([#2371](https://github.com/QwenLM/qwen-code/pull/2371))

### Changed

- core: improve error handling and quota detection ([#2458](https://github.com/QwenLM/qwen-code/pull/2458))
- Refactors the VS Code file completion system to use fuzzy search ([#2437](https://github.com/QwenLM/qwen-code/pull/2437))

### Fixed

- pipeline: handle duplicate finish_reason chunks from OpenRouter ([#2403](https://github.com/QwenLM/qwen-code/pull/2403))
- cli: show newest-first history for Ctrl+R command search ([#2425](https://github.com/QwenLM/qwen-code/pull/2425))
- Ensure message_start and message_stop events are paired in SDK streaming ([#2448](https://github.com/QwenLM/qwen-code/pull/2448))
- core: add truncation support for MCP tool output ([#2446](https://github.com/QwenLM/qwen-code/pull/2446))
- vscode-ide-companion: update URI handling for Windows paths ([#2457](https://github.com/QwenLM/qwen-code/pull/2457))
- test: update LoadingIndicator snapshot for correct output alignment ([#2469](https://github.com/QwenLM/qwen-code/pull/2469))
- correct token limits for MiniMax-M2.5 and GLM models ([#2470](https://github.com/QwenLM/qwen-code/pull/2470))
- update TOS link in VS Code extension README ([#2495](https://github.com/QwenLM/qwen-code/pull/2495))
- preserve modalities during OpenAI logging request conversion ([#2473](https://github.com/QwenLM/qwen-code/pull/2473))
- clean up ACP connection state when child process exits ([#2472](https://github.com/QwenLM/qwen-code/pull/2472))
- vscode-ide-companion: pass proxy configuration to CLI ([#2501](https://github.com/QwenLM/qwen-code/pull/2501))
- include bundled skills directory in published package ([#2521](https://github.com/QwenLM/qwen-code/pull/2521))
- update Discord invite link to permanent URL ([#2535](https://github.com/QwenLM/qwen-code/pull/2535))
- web-fetch: add simplified system instruction to prevent AI greeting responses ([#2610](https://github.com/QwenLM/qwen-code/pull/2610))
- hooks: terminate hook child processes when user exits CLI ([#2607](https://github.com/QwenLM/qwen-code/pull/2607))

### Documentation

- rename QWEN.md to AGENTS.md to follow community best practices ([#2527](https://github.com/QwenLM/qwen-code/pull/2527))
- add Screenshots/Video Demo section to PR template ([#2533](https://github.com/QwenLM/qwen-code/pull/2533))

### Other

- chore: bump version to 0.13.0 ([#2451](https://github.com/QwenLM/qwen-code/pull/2451))
- Fix shell permission parsing and test-created debug artifacts ([#2536](https://github.com/QwenLM/qwen-code/pull/2536))

## [0.12.6](https://github.com/QwenLM/qwen-code/releases/tag/v0.12.6) - 2026-03-17

### Fixed

- improve max_tokens handling with conservative defaults ([#2438](https://github.com/QwenLM/qwen-code/pull/2438))

### Other

- chore: bump version to 0.12.6 ([#2442](https://github.com/QwenLM/qwen-code/pull/2442))

## [0.12.5](https://github.com/QwenLM/qwen-code/releases/tag/v0.12.5) - 2026-03-16

### Fixed

- shell: resolve Windows encoding issues for non-ASCII output ([#2423](https://github.com/QwenLM/qwen-code/pull/2423))

### Other

- test(sdk): simplify integration tests for reliability ([#2410](https://github.com/QwenLM/qwen-code/pull/2410))
- chore: bump version to 0.12.5 ([#2422](https://github.com/QwenLM/qwen-code/pull/2422))

## [0.12.4](https://github.com/QwenLM/qwen-code/releases/tag/v0.12.4) - 2026-03-16

### Added

- skills: add bundled /review skill for out-of-the-box code review ([#2348](https://github.com/QwenLM/qwen-code/pull/2348))
- skills: add docs audit and update helpers ([#2397](https://github.com/QwenLM/qwen-code/pull/2397))

### Fixed

- insight: handle individual LLM failures in qualitative insights (#2341) ([#2361](https://github.com/QwenLM/qwen-code/pull/2361))
- core: add deepseek-r1 to output token limit patterns ([#2362](https://github.com/QwenLM/qwen-code/pull/2362))
- i18n: localize slash command descriptions ([#2333](https://github.com/QwenLM/qwen-code/pull/2333))
- core: guard against empty choices in convertOpenAIResponseToGemini ([#2364](https://github.com/QwenLM/qwen-code/pull/2364))
- extension: disable symlinks on Windows during git clone to fix install failure ([#2286](https://github.com/QwenLM/qwen-code/pull/2286))
- core: reject PDF files to prevent session corruption (fixes #2020) ([#2024](https://github.com/QwenLM/qwen-code/pull/2024))
- cli: allow /dev/ptmx and /dev/ttys* in macOS permissive sandbox ([#2391](https://github.com/QwenLM/qwen-code/pull/2391))
- correct hooks JSON schema type definition ([#2280](https://github.com/QwenLM/qwen-code/pull/2280))
- core: strip orphaned user entries before retry to prevent API errors ([#2367](https://github.com/QwenLM/qwen-code/pull/2367))
- core: correctly capture rapid pty outputs in interactive shell mode ([#2389](https://github.com/QwenLM/qwen-code/pull/2389))
- vscode: prevent race conditions in prompt cancellation and streaming ([#2374](https://github.com/QwenLM/qwen-code/pull/2374))
- core: improve shell tool truncation, simplify tool output handling, and remove summarization ([#2388](https://github.com/QwenLM/qwen-code/pull/2388))
- remove redundant plan files ([#2407](https://github.com/QwenLM/qwen-code/pull/2407))
- core: normalize Windows PATH-like env keys for shell execution ([#1904](https://github.com/QwenLM/qwen-code/pull/1904))
- auto-detect max_tokens from model when not set by provider ([#2356](https://github.com/QwenLM/qwen-code/pull/2356))

### Documentation

- explain Docker sandbox runtime and Java usage ([#1642](https://github.com/QwenLM/qwen-code/pull/1642))
- integration: add ACP Registry for Zed and JetBrains integration docs ([#2372](https://github.com/QwenLM/qwen-code/pull/2372))

### Other

- Docs/subagent system prompt limits ([#2001](https://github.com/QwenLM/qwen-code/pull/2001))
- Keep rejected plan content visible in plan mode ([#2157](https://github.com/QwenLM/qwen-code/pull/2157))
- chore(CODEOWNERS): remove required reviewers for vscode-ide-companion and webui packages ([#2408](https://github.com/QwenLM/qwen-code/pull/2408))
- Increase DEFAULT_OUTPUT_TOKEN_LIMIT from 8K to 16K ([#2411](https://github.com/QwenLM/qwen-code/pull/2411))

## [0.12.3](https://github.com/QwenLM/qwen-code/releases/tag/v0.12.3) - 2026-03-13

### Added

- mcp: improve OAuth auth UX - post-auth feedback, i18n, clear auth, and bug fixes ([#2327](https://github.com/QwenLM/qwen-code/pull/2327))

### Fixed

- ide: resolve IDE connection issues in some VSCode clients and optimize connection config lookup ([#2322](https://github.com/QwenLM/qwen-code/pull/2322))
- core: correct GPT-5.x input token limit to 272K ([#2345](https://github.com/QwenLM/qwen-code/pull/2345))
- shell: pass args as string on Windows to prevent quoting issues ([#2347](https://github.com/QwenLM/qwen-code/pull/2347))
- core: disable node-pty on older Windows builds with broken ConPTY ([#2349](https://github.com/QwenLM/qwen-code/pull/2349))
- improve qwen mcp add option handling for arrays ([#2245](https://github.com/QwenLM/qwen-code/pull/2245))
- cli: prevent Ctrl+F from leaking to PTY as ^F artifact ([#2350](https://github.com/QwenLM/qwen-code/pull/2350))
- core: remove duplicate exports in packages/core/src/index.ts ([#2265](https://github.com/QwenLM/qwen-code/pull/2265))
- cli: remove unused debug log session setup in loadSettings ([#2355](https://github.com/QwenLM/qwen-code/pull/2355))

### Other

- Refactors `FileSystemService` interface to use ACP-aligned request/response objects ([#2344](https://github.com/QwenLM/qwen-code/pull/2344))

## [0.12.2](https://github.com/QwenLM/qwen-code/releases/tag/v0.12.2) - 2026-03-12

### Added

- core: add truncation support to LS tool ([#2324](https://github.com/QwenLM/qwen-code/pull/2324))

### Fixed

- export command should use current session ID instead of loadLastSession ([#2268](https://github.com/QwenLM/qwen-code/pull/2268))
- webui: add Tab key support to CompletionMenu ([#2308](https://github.com/QwenLM/qwen-code/pull/2308))
- core: convert array content to string for DeepSeek API ([#2320](https://github.com/QwenLM/qwen-code/pull/2320))
- improve ACP file operation error handling ([#2298](https://github.com/QwenLM/qwen-code/pull/2298))
- remove QR code from OAuth authentication UI to prevent screen flickering ([#2315](https://github.com/QwenLM/qwen-code/pull/2315))
- clear retry error messages promptly after auto-retry succeeds ([#2326](https://github.com/QwenLM/qwen-code/pull/2326))

### Other

- chore: add yiliang114 as code owner for vscode-ide-companion and webui ([#2312](https://github.com/QwenLM/qwen-code/pull/2312))
- chore: Release v0.12.2 ([#2307](https://github.com/QwenLM/qwen-code/pull/2307))

## [0.12.1](https://github.com/QwenLM/qwen-code/releases/tag/v0.12.1) - 2026-03-11

### Added

- cli: change temporary filename prefix to qwen-edit- ([#2045](https://github.com/QwenLM/qwen-code/pull/2045))
- vscode-ide-companion: add sidebar view and multi-position chat layout ([#2188](https://github.com/QwenLM/qwen-code/pull/2188))

### Fixed

- mcp: use scopes from protected resource metadata (RFC 9728) ([#2212](https://github.com/QwenLM/qwen-code/pull/2212))
- cli: clear static error message when starting new query ([#2110](https://github.com/QwenLM/qwen-code/pull/2110))
- clean up MCP server display and add CONCAT merge strategy for mcp allowed/excluded lists ([#2219](https://github.com/QwenLM/qwen-code/pull/2219))
- hooks: Fix failing hook integration tests by updating hook scripts to create hook_invoke_count.txt ([#2230](https://github.com/QwenLM/qwen-code/pull/2230))
- hooks: Remove useless expect ([#2238](https://github.com/QwenLM/qwen-code/pull/2238))
- core: skip openDiff in YOLO mode to prevent VS Code editor from opening ([#2221](https://github.com/QwenLM/qwen-code/pull/2221))
- cli: suppress Windows pty resize race condition ([#2289](https://github.com/QwenLM/qwen-code/pull/2289))
- vscode-ide-companion: map ENOENT errors to ACP RESOURCE_NOT_FOUND in readTextFile ([#2291](https://github.com/QwenLM/qwen-code/pull/2291))

### Other

- improve readability of context compression description ([#2224](https://github.com/QwenLM/qwen-code/pull/2224))
- refactore: Start qwen after installation ([#2290](https://github.com/QwenLM/qwen-code/pull/2290))

## [0.12.0](https://github.com/QwenLM/qwen-code/releases/tag/v0.12.0) - 2026-03-09

### Added

- add tabWidth support for code highlighting and replace tabs with spaces in CodeColorizer ([#2077](https://github.com/QwenLM/qwen-code/pull/2077))
- export-html: viewer for tool call results ([#2085](https://github.com/QwenLM/qwen-code/pull/2085))
- terminal-capture: add streaming capture with GIF generation ([#2116](https://github.com/QwenLM/qwen-code/pull/2116))
- commands: add custom QC commands for GitHub workflows ([#2117](https://github.com/QwenLM/qwen-code/pull/2117))
- add support for printable CSI-u keys in KeypressContext ([#1827](https://github.com/QwenLM/qwen-code/pull/1827))
- add JSON Schema validation for VS Code settings ([#1830](https://github.com/QwenLM/qwen-code/pull/1830))
- hooks: Implement hooks system infrastructure with CLI and UI management ([#1988](https://github.com/QwenLM/qwen-code/pull/1988))
- shell: enable PTY by default and various enhancements ([#2108](https://github.com/QwenLM/qwen-code/pull/2108))
- Enhance MCP Management TUI with dynamic enable/disable and runtime updates ([#1831](https://github.com/QwenLM/qwen-code/pull/1831))
- Add interactive TUI for extension management ([#2008](https://github.com/QwenLM/qwen-code/pull/2008))
- Implement AskUserQuestionTool for interactive user queries ([#1828](https://github.com/QwenLM/qwen-code/pull/1828))

### Changed

- cli: consolidate message components and fix leading icon display issues ([#2120](https://github.com/QwenLM/qwen-code/pull/2120))
- unify sandbox configuration naming and improve telemetry config ([#1793](https://github.com/QwenLM/qwen-code/pull/1793))
- acp: migrate ACP integration to @agentclientprotocol/sdk ([#2063](https://github.com/QwenLM/qwen-code/pull/2063))

### Fixed

- cli: parse markdown command frontmatter on Windows CRLF/BOM ([#2078](https://github.com/QwenLM/qwen-code/pull/2078))
- cli: ignore stream-json input format in TTY mode to prevent hanging ([#2047](https://github.com/QwenLM/qwen-code/pull/2047))
- core: prevent duplicate function-call yields from trailing stream chunks ([#2125](https://github.com/QwenLM/qwen-code/pull/2125))
- ide: add async DNS check for host.docker.internal in container environments ([#1817](https://github.com/QwenLM/qwen-code/pull/1817))
- handle symlinks during extension installation ([#2056](https://github.com/QwenLM/qwen-code/pull/2056))
- preserve original encoding when reading/writing non-UTF-8 files ([#2073](https://github.com/QwenLM/qwen-code/pull/2073))
- install: Add tips and fix installation issues for installation scripts ([#2118](https://github.com/QwenLM/qwen-code/pull/2118))
- core: add independent retry budget for transient stream anomalies ([#2126](https://github.com/QwenLM/qwen-code/pull/2126))
- windows: resolve silent failures caused by CRLF line endings (#1868) ([#1890](https://github.com/QwenLM/qwen-code/pull/1890))
- cli: keep AGENTS.md enabled by default context reset ([#2082](https://github.com/QwenLM/qwen-code/pull/2082))
- core: remove LLM-based loop detection and enable skipLoopDetection by default ([#2092](https://github.com/QwenLM/qwen-code/pull/2092))
- keyboard: handle Kitty keypad private-use keycodes ([#2137](https://github.com/QwenLM/qwen-code/pull/2137))
- hooks: fix result aggregator for userPromptSubmit and fix enable for integration test ([#2139](https://github.com/QwenLM/qwen-code/pull/2139))
- hooks: Move enable from hooks to hookConfig and add max turns ([#2156](https://github.com/QwenLM/qwen-code/pull/2156))
- Hooks online integration test failed ([#2183](https://github.com/QwenLM/qwen-code/pull/2183))
- improve MCP Management & Extension Management TUI based on 0.12.0 feedback ([#2208](https://github.com/QwenLM/qwen-code/pull/2208))
- test: use toContain instead of toBe for file content assertion ([#2218](https://github.com/QwenLM/qwen-code/pull/2218))

### Other

- chore: bump version to 0.12.0 ([#2090](https://github.com/QwenLM/qwen-code/pull/2090))
- Refactor settings migration to sequential framework with atomic file writes ([#2037](https://github.com/QwenLM/qwen-code/pull/2037))
- chore: add @DragonnZhang to CODEOWNERS ([#2138](https://github.com/QwenLM/qwen-code/pull/2138))

## [0.11.1](https://github.com/QwenLM/qwen-code/releases/tag/v0.11.1) - 2026-03-03

### Added

- support AGENTS.md as default context file ([#2018](https://github.com/QwenLM/qwen-code/pull/2018))
- cli: add Ctrl+Y shortcut to retry failed requests ([#2011](https://github.com/QwenLM/qwen-code/pull/2011))
- cli: improve auth dialog UX with clearer three-option layout ([#2030](https://github.com/QwenLM/qwen-code/pull/2030))
- i18n: strengthen output-language.md template to enforce language compliance ([#2005](https://github.com/QwenLM/qwen-code/pull/2005))

### Changed

- core: extract single tool-call execution path ([#1999](https://github.com/QwenLM/qwen-code/pull/1999))

### Fixed

- subagent: append output-language.md to subagent system prompt and prioritize project-level settings ([#1993](https://github.com/QwenLM/qwen-code/pull/1993))
- core/rateLimit: add support for rate limit error code 1305 and custom retry error codes ([#1995](https://github.com/QwenLM/qwen-code/pull/1995))
- logging: reduce excessive streaming output in session history logs ([#2041](https://github.com/QwenLM/qwen-code/pull/2041))
- add modality defaults to prevent API errors when reading PDFs and other media ([#1982](https://github.com/QwenLM/qwen-code/pull/1982))
- detect and protect against truncated tool call output ([#2021](https://github.com/QwenLM/qwen-code/pull/2021))
- acp: add session/set_config_option method to enable config option updates from Zed UI ([#2059](https://github.com/QwenLM/qwen-code/pull/2059))
- dashscope: support subdomain URL patterns for DashScope provider detection ([#2060](https://github.com/QwenLM/qwen-code/pull/2060))

### Documentation

- update installation instructions ([#1994](https://github.com/QwenLM/qwen-code/pull/1994))

### Other

- chore: bump version to 0.11.1 ([#2026](https://github.com/QwenLM/qwen-code/pull/2026))
- Fix ACP protocol compatibility issues with Zed editor ([#2017](https://github.com/QwenLM/qwen-code/pull/2017))

## [0.11.0](https://github.com/QwenLM/qwen-code/releases/tag/v0.11.0) - 2026-02-28

### Added

- Add clipboard image support and attachment UI to CLI ([#1612](https://github.com/QwenLM/qwen-code/pull/1612))
- support MCP readOnlyHint annotation in plan mode (#1826) ([#1837](https://github.com/QwenLM/qwen-code/pull/1837))
- Add insight command for personalized programming insights ([#1593](https://github.com/QwenLM/qwen-code/pull/1593))
- auth: add automatic backup of settings.json before auth modification ([#1952](https://github.com/QwenLM/qwen-code/pull/1952))
- cli: Increase /insight feature exposure via weighted tips ([#2019](https://github.com/QwenLM/qwen-code/pull/2019))

### Fixed

- Installation script permission check for arch os and add sudo check ([#1877](https://github.com/QwenLM/qwen-code/pull/1877))
- normalize Windows paths to lowercase for case-insensitive session matching ([#1768](https://github.com/QwenLM/qwen-code/pull/1768))
- enforce plan mode restrictions in ACP sessions ([#1812](https://github.com/QwenLM/qwen-code/pull/1812))
- test: keep plan mode active during ACP integration test ([#1956](https://github.com/QwenLM/qwen-code/pull/1956))
- change workspaceFolders capability to boolean for LSP servers ([#1929](https://github.com/QwenLM/qwen-code/pull/1929))
- unblock input after ESC cancel ([#1796](https://github.com/QwenLM/qwen-code/pull/1796))

### Documentation

- enhance modelProviders documentation with comprehensive examples and behavior clarifications ([#1927](https://github.com/QwenLM/qwen-code/pull/1927))
- fix documentation errors in commands and model-providers ([#1962](https://github.com/QwenLM/qwen-code/pull/1962))

### Other

- 📸 terminal-capture: CLI Terminal Screenshot Automation ([#1840](https://github.com/QwenLM/qwen-code/pull/1840))
- chore: bump version to 0.11.0 ([#1953](https://github.com/QwenLM/qwen-code/pull/1953))
- Merge coder-model and qwen3.5-plus, remove vision auto-switching ([#1852](https://github.com/QwenLM/qwen-code/pull/1852))
- Rename GEMINI_CLI_INTEGRATION_TEST to QWEN_CODE_INTEGRATION_TEST and refactor sandbox user handling ([#1966](https://github.com/QwenLM/qwen-code/pull/1966))

## [0.10.6](https://github.com/QwenLM/qwen-code/releases/tag/v0.10.6) - 2026-02-24

### Added

- add third-party models (glm-4.7, kimi-k2.5, qwen3-coder-next) to Coding Plan ([#1907](https://github.com/QwenLM/qwen-code/pull/1907))
- runner: support auth_type for model configuration ([#1874](https://github.com/QwenLM/qwen-code/pull/1874))
- update bailian coding plan models ([#1931](https://github.com/QwenLM/qwen-code/pull/1931))

### Fixed

- fs: Improve BOM detection with length check and codePointAt ([#1857](https://github.com/QwenLM/qwen-code/pull/1857))
- update security vulnerability reporting channel ([#1921](https://github.com/QwenLM/qwen-code/pull/1921))

### Other

- chore: bump version to 0.10.5 ([#1886](https://github.com/QwenLM/qwen-code/pull/1886))
- Fix release workflows: standardize notes generation and add prerelease labels ([#1885](https://github.com/QwenLM/qwen-code/pull/1885))
- chore: exclude .qwen/commands/ and .qwen/skills/ from gitignore ([#1847](https://github.com/QwenLM/qwen-code/pull/1847))

## [0.10.5](https://github.com/QwenLM/qwen-code/releases/tag/v0.10.5) - 2026-02-18

### Added

- add qwen3.5-plus model support for Coding Plan ([#1867](https://github.com/QwenLM/qwen-code/pull/1867))

### Other

- chore: bump version to 0.10.4 ([#1864](https://github.com/QwenLM/qwen-code/pull/1864))

## [0.10.4](https://github.com/QwenLM/qwen-code/releases/tag/v0.10.4) - 2026-02-18

### Documentation

- add news banner about Qwen3.5-Plus launch ([#1854](https://github.com/QwenLM/qwen-code/pull/1854))

### Other

- Fix sandbox user permission in integration tests ([#1843](https://github.com/QwenLM/qwen-code/pull/1843))
- Add Coding Plan Global/Intl region support ([#1860](https://github.com/QwenLM/qwen-code/pull/1860))
- chore: bump version to 0.10.3 ([#1863](https://github.com/QwenLM/qwen-code/pull/1863))

## [0.10.3](https://github.com/QwenLM/qwen-code/releases/tag/v0.10.3) - 2026-02-16

### Added

- update readme ([#1853](https://github.com/QwenLM/qwen-code/pull/1853))

### Documentation

- improve settings.json configuration guide with quick setup examples ([#1850](https://github.com/QwenLM/qwen-code/pull/1850))

### Other

- chore: bump version to 0.10.2 ([#1844](https://github.com/QwenLM/qwen-code/pull/1844))

## [0.10.2](https://github.com/QwenLM/qwen-code/releases/tag/v0.10.2) - 2026-02-14

### Added

- add TPM throttling error handling with 1-minute retry delay ([#1791](https://github.com/QwenLM/qwen-code/pull/1791))

### Changed

- cli: unify Escape key handling in AppContainer ([#1824](https://github.com/QwenLM/qwen-code/pull/1824))

### Fixed

- Fix node installation permission issue in shell script ([#1819](https://github.com/QwenLM/qwen-code/pull/1819))
- prevent AbortSignal listener memory leak ([#1811](https://github.com/QwenLM/qwen-code/pull/1811))
- correct showLineNumbers default value to true ([#1813](https://github.com/QwenLM/qwen-code/pull/1813))
- support JSON Schema draft-2020-12 for MCP tools (fixes #1818) ([#1821](https://github.com/QwenLM/qwen-code/pull/1821))

### Documentation

- update authentication documentation with Coding Plan setup guide ([#1800](https://github.com/QwenLM/qwen-code/pull/1800))

### Other

- chore: bump version to 0.10.1 ([#1808](https://github.com/QwenLM/qwen-code/pull/1808))
- Add dev launch config and preserve existing NODE_OPTIONS ([#1784](https://github.com/QwenLM/qwen-code/pull/1784))
- Fix abort listener accumulation in subagent while loop ([#1825](https://github.com/QwenLM/qwen-code/pull/1825))
- Fix auth UI to use semantic theme colors and correct selection sync ([#1823](https://github.com/QwenLM/qwen-code/pull/1823))
- Add --session-id support for CLI and SDK ([#1822](https://github.com/QwenLM/qwen-code/pull/1822))

## [0.10.1](https://github.com/QwenLM/qwen-code/releases/tag/v0.10.1) - 2026-02-11

### Added

- add MCP tool progress update support in TUI and SDK mode ([#1756](https://github.com/QwenLM/qwen-code/pull/1756))
- add Coding Plan authentication mode with unified AuthDialog ([#1788](https://github.com/QwenLM/qwen-code/pull/1788))
- coding-plan: implement Coding Plan configuration management and update prompts ([#1805](https://github.com/QwenLM/qwen-code/pull/1805))

### Fixed

- Warning in installation shell script ([#1771](https://github.com/QwenLM/qwen-code/pull/1771))
- ui: resolve model not updating in top-right corner ([#1662](https://github.com/QwenLM/qwen-code/pull/1662))
- cli: use PowerShell Get-Command for Windows sandbox detection ([#1604](https://github.com/QwenLM/qwen-code/pull/1604))
- prioritize local path detection in extension installation ([#1770](https://github.com/QwenLM/qwen-code/pull/1770))
- auth-model-login-ui: prevent Enter key from triggering empty message submission ([#1773](https://github.com/QwenLM/qwen-code/pull/1773))

### Other

- Fix SDK MCP integration tests by updating hardcoded tool names to use constants ([#1769](https://github.com/QwenLM/qwen-code/pull/1769))

## [0.10.0](https://github.com/QwenLM/qwen-code/releases/tag/v0.10.0) - 2026-02-09

### Added

- query: add support for resuming sessions with session ID ([#1714](https://github.com/QwenLM/qwen-code/pull/1714))
- Remove Smart Edit tool and ClearcutLogger ([#1684](https://github.com/QwenLM/qwen-code/pull/1684))
- sdk: add resume, continue options and extend authType support ([#1726](https://github.com/QwenLM/qwen-code/pull/1726))
- debug mode output refactor — route console calls to logfile-first debugLogger ([#1610](https://github.com/QwenLM/qwen-code/pull/1610))
- paste: add large paste placeholder and fix enter-submit on macOS ([#1713](https://github.com/QwenLM/qwen-code/pull/1713))
- promote Agent Skills from experimental to stable ([#1738](https://github.com/QwenLM/qwen-code/pull/1738))
- add source information tracking in telemetry logs ([#1653](https://github.com/QwenLM/qwen-code/pull/1653))
- settings: add settings.env field for environment variable configuration ([#1751](https://github.com/QwenLM/qwen-code/pull/1751))

### Changed

- i18n: translate Agent as 智能体 ([#1718](https://github.com/QwenLM/qwen-code/pull/1718))
- remove read_many_files tool, add readManyFiles utility for user @-commands ([#1673](https://github.com/QwenLM/qwen-code/pull/1673))

### Fixed

- docker: fix build error and enable manual version builds ([#1722](https://github.com/QwenLM/qwen-code/pull/1722))
- settings: rename negative settings to positive naming (disable* -> enable*) ([#1330](https://github.com/QwenLM/qwen-code/pull/1330))
- clarify is_background parameter is required in docs and examples ([#1716](https://github.com/QwenLM/qwen-code/pull/1716))
- vscode-ide-companion: Fix UI display issues with server-side timestamp and file path extraction ([#1682](https://github.com/QwenLM/qwen-code/pull/1682))
- ui: resolve auth not updating in top-right corner ([#1670](https://github.com/QwenLM/qwen-code/pull/1670))
- use openai model instead of index=0 in acp integration test ([#1733](https://github.com/QwenLM/qwen-code/pull/1733))
- cli: route sandbox diagnostic messages to stderr ([#1735](https://github.com/QwenLM/qwen-code/pull/1735))
- cli: prevent Tab key from cycling approval mode when autocomplete is active on Windows ([#1736](https://github.com/QwenLM/qwen-code/pull/1736))
- mcp: improve MCP server management and authentication ([#1752](https://github.com/QwenLM/qwen-code/pull/1752))
- core: properly handle MCP multi-part tool results in OpenAI converter ([#1755](https://github.com/QwenLM/qwen-code/pull/1755))
- integration-tests: correct MCP tool name in simple-mcp-server test ([#1763](https://github.com/QwenLM/qwen-code/pull/1763))

### Documentation

- Update Linux/Mac installation commands in README ([#1739](https://github.com/QwenLM/qwen-code/pull/1739))

### Other

- ci(sdk-release): use stable CLI tags for SDK releases ([#1710](https://github.com/QwenLM/qwen-code/pull/1710))
- add hint for installing external source extensions ([#1694](https://github.com/QwenLM/qwen-code/pull/1694))
- Feat/javasdk alpha 202501 ([#1717](https://github.com/QwenLM/qwen-code/pull/1717))
- Add export command for session history with markdown and HTML formats ([#1515](https://github.com/QwenLM/qwen-code/pull/1515))
- Add FORK_MODE support to ProcessTransport for Electron IPC integration ([#1719](https://github.com/QwenLM/qwen-code/pull/1719))
- Fix ACP model selection to handle all configured authentication types ([#1555](https://github.com/QwenLM/qwen-code/pull/1555))
- chore: Reduce Qwen OAuth free quota from 2000 to 1000 requests per day ([#1730](https://github.com/QwenLM/qwen-code/pull/1730))
- Add CLI source selection for SDK releases and fix subagent output handler ([#1732](https://github.com/QwenLM/qwen-code/pull/1732))
- Fix CLI argument parsing for /dist/cli/cli.js entry point ([#1758](https://github.com/QwenLM/qwen-code/pull/1758))

## [0.9.1](https://github.com/QwenLM/qwen-code/releases/tag/v0.9.1) - 2026-02-05

### Added

- core: add symlink support for skill manager ([#1690](https://github.com/QwenLM/qwen-code/pull/1690))
- Preserve UTF-8 BOM when editing files ([#1680](https://github.com/QwenLM/qwen-code/pull/1680))

### Fixed

- core: properly cleanup MCP server subprocesses on exit ([#1285](https://github.com/QwenLM/qwen-code/pull/1285))
- cli: expand MCP @server: resource references ([#1531](https://github.com/QwenLM/qwen-code/pull/1531))
- core: auto-enable WebFetch and WebSearch tools in Plan mode ([#1686](https://github.com/QwenLM/qwen-code/pull/1686))
- normalize skill file content in extensions to handle BOM and CRLF ([#1667](https://github.com/QwenLM/qwen-code/pull/1667))
- ci: honor manual preview version input ([#1665](https://github.com/QwenLM/qwen-code/pull/1665))
- core: handle heredoc in command substitution guard ([#1701](https://github.com/QwenLM/qwen-code/pull/1701))
- core: Preserve trailing whitespace in newString during edits ([#1688](https://github.com/QwenLM/qwen-code/pull/1688))
- enable Shift+Tab shortcut in Windows PowerShell ([#1607](https://github.com/QwenLM/qwen-code/pull/1607))
- core: enforce tool restrictions in subagents ([#1691](https://github.com/QwenLM/qwen-code/pull/1691))

### Other

- test(cli): stabilize AuthDialog ESC assertion ([#1535](https://github.com/QwenLM/qwen-code/pull/1535))
- build: Improve build efficiency and add dev mode ([#1681](https://github.com/QwenLM/qwen-code/pull/1681))
- [AnthropicContentGenerator] optimize: ADD cache_control for system and last user text message ([#1613](https://github.com/QwenLM/qwen-code/pull/1613))

## [0.9.0](https://github.com/QwenLM/qwen-code/releases/tag/v0.9.0) - 2026-02-03

### Added

- core: improve error message when skill is invoked as tool ([#1623](https://github.com/QwenLM/qwen-code/pull/1623))
- core: improve retry logic for better 429/5xx error handling ([#1628](https://github.com/QwenLM/qwen-code/pull/1628))
- add extra_body support for OpenAI-compatible providers ([#1654](https://github.com/QwenLM/qwen-code/pull/1654))
- add multi-modal input support (image, PDF, audio) across all content generators ([#1564](https://github.com/QwenLM/qwen-code/pull/1564))
- clarify output formats for non-interactive mode ([#1579](https://github.com/QwenLM/qwen-code/pull/1579))
- add concurrent runner for batch CLI execution ([#1640](https://github.com/QwenLM/qwen-code/pull/1640))
- webui: implement unified UI architecture with shared component library ([#1543](https://github.com/QwenLM/qwen-code/pull/1543))

### Fixed

- Use resolved authType to initialize ACP agent ([#1622](https://github.com/QwenLM/qwen-code/pull/1622))
- acp: stream subagent text + reasoning chunks ([#1626](https://github.com/QwenLM/qwen-code/pull/1626))
- ensure output-language.md is created before config initialization ([#1637](https://github.com/QwenLM/qwen-code/pull/1637))
- security: prevent command injection via newline bypass in shell command validation ([#1638](https://github.com/QwenLM/qwen-code/pull/1638))
- React/React-DOM version inconsistency in package.json and lockfile ([#1659](https://github.com/QwenLM/qwen-code/pull/1659))
- core: avoid passing undici agent to Anthropic SDK ([#1663](https://github.com/QwenLM/qwen-code/pull/1663))
- vscode-ide-companion: fix race conditions and improve @ file completion search ([#1676](https://github.com/QwenLM/qwen-code/pull/1676))

### Other

- chore: bump version to 0.8.2 ([#1632](https://github.com/QwenLM/qwen-code/pull/1632))
- Add parentToolCallId and subagentType for ACP subagent tracking ([#1620](https://github.com/QwenLM/qwen-code/pull/1620))
- Fix Claude plugin resource collection to respect marketplace config ([#1639](https://github.com/QwenLM/qwen-code/pull/1639))
- Support model selection through ACP in vscode ide companion ([#1582](https://github.com/QwenLM/qwen-code/pull/1582))
- Add Zed extension for Qwen Code agent server ([#1630](https://github.com/QwenLM/qwen-code/pull/1630))
- Add experimental LSP support for code intelligence ([#1401](https://github.com/QwenLM/qwen-code/pull/1401))
- chore: bump version to 0.9.0 ([#1661](https://github.com/QwenLM/qwen-code/pull/1661))
- Add contextWindowSize Configuration Support ([#1539](https://github.com/QwenLM/qwen-code/pull/1539))

## [0.8.2](https://github.com/QwenLM/qwen-code/releases/tag/v0.8.2) - 2026-01-30

_See [GitHub release](https://github.com/QwenLM/qwen-code/releases/tag/v0.8.2) for details._

## [0.8.1](https://github.com/QwenLM/qwen-code/releases/tag/v0.8.1) - 2026-01-27

### Added

- i18n: Add Japanese language support and fix menu labels in other languages ([#1392](https://github.com/QwenLM/qwen-code/pull/1392))
- Add Portuguese (pt-BR) language support with complete translations and refactor i18n architecture for better language management. ([#1616](https://github.com/QwenLM/qwen-code/pull/1616))
- add skills and agents display to extension list with i18n support ([#1629](https://github.com/QwenLM/qwen-code/pull/1629))

### Fixed

- replace EnvHttpProxyAgent with ProxyAgent to suppress experimental warning ([#1624](https://github.com/QwenLM/qwen-code/pull/1624))

### Other

- test: improve SDK integration test reliability with createResultWaiter and ProcessTransport error handling ([#1627](https://github.com/QwenLM/qwen-code/pull/1627))
- chore: bump version to 0.8.1 ([#1631](https://github.com/QwenLM/qwen-code/pull/1631))

## [0.8.0](https://github.com/QwenLM/qwen-code/releases/tag/v0.8.0) - 2026-01-27

### Added

- cli: use dim colors for YOLO/auto-accept mode borders ([#1476](https://github.com/QwenLM/qwen-code/pull/1476))
- Redesign CLI welcome screen and settings dialog ([#1513](https://github.com/QwenLM/qwen-code/pull/1513))
- extensions: add detail command and improve extension validation ([#1580](https://github.com/QwenLM/qwen-code/pull/1580))
- add runtime-aware fetch options for Anthropic and OpenAI providers ([#1516](https://github.com/QwenLM/qwen-code/pull/1516))
- extensions: add plugin selection UI for Claude marketplace ([#1592](https://github.com/QwenLM/qwen-code/pull/1592))
- make DiffRenderer respect ui.showLineNumbers setting ([#1561](https://github.com/QwenLM/qwen-code/pull/1561))
- Implement temporary dismissal for feedback dialogs with persistent prompting ([#1590](https://github.com/QwenLM/qwen-code/pull/1590))

### Fixed

- replace spawn shell option with explicit shell args to avoid Node.js DEP0190 warning ([#1234](https://github.com/QwenLM/qwen-code/pull/1234))
- skip non-existent file imports instead of warning (ENOENT) ([#1563](https://github.com/QwenLM/qwen-code/pull/1563))
- correct schema field name for context.loadFromIncludeDirectories ([#1609](https://github.com/QwenLM/qwen-code/pull/1609))
- vscode-ide-companion: platform-specific builds with optimized VSIX packaging ([#1586](https://github.com/QwenLM/qwen-code/pull/1586))
- cli: pass paths to read_many_files in ACP ([#1614](https://github.com/QwenLM/qwen-code/pull/1614))
- Add toolName metadata for ACP tool call messages ([#1615](https://github.com/QwenLM/qwen-code/pull/1615))
- cli input stream handling and error management ([#1588](https://github.com/QwenLM/qwen-code/pull/1588))

### Documentation

- add Trendshift badge to README ([#1553](https://github.com/QwenLM/qwen-code/pull/1553))

### Other

- chore: remove tiktoken dependency and use API-reported token counts ([#1526](https://github.com/QwenLM/qwen-code/pull/1526))
- Add /bug command to non-interactive mode ([#1552](https://github.com/QwenLM/qwen-code/pull/1552))
- Feat/extension ([#1534](https://github.com/QwenLM/qwen-code/pull/1534))
- fix dependences of core pkg ([#1574](https://github.com/QwenLM/qwen-code/pull/1574))
- fix github pkg dependence ([#1576](https://github.com/QwenLM/qwen-code/pull/1576))
- fix prompts denpendence ([#1578](https://github.com/QwenLM/qwen-code/pull/1578))
- Add VSCode IDE Companion Release Workflow ([#1542](https://github.com/QwenLM/qwen-code/pull/1542))
- Update command usage in add.ts to reflect new name ([#1572](https://github.com/QwenLM/qwen-code/pull/1572))
- Security: Fix awk/sed Command Injection in READ_ONLY_ROOT_COMMANDS ([#1601](https://github.com/QwenLM/qwen-code/pull/1601))
- Simplify permission response handling and fix edit failure and VSCode diff issues ([#1581](https://github.com/QwenLM/qwen-code/pull/1581))

## [0.7.2](https://github.com/QwenLM/qwen-code/releases/tag/v0.7.2) - 2026-01-20

### Added

- cli: add settings support for experimental skills ([#1497](https://github.com/QwenLM/qwen-code/pull/1497))
- Improve QWEN. md file loading by filtering system files and limiting scope ([#1486](https://github.com/QwenLM/qwen-code/pull/1486))
- add user feedback dialog ([#1465](https://github.com/QwenLM/qwen-code/pull/1465))

### Fixed

- include --acp flag in tool exclusion check ([#1499](https://github.com/QwenLM/qwen-code/pull/1499))
- vscode-ide-companion: simplify ELECTRON_RUN_AS_NODE detection and improve README ([#1496](https://github.com/QwenLM/qwen-code/pull/1496))
- mistranslation of token ([#1508](https://github.com/QwenLM/qwen-code/pull/1508))
- unable to remove MCP server when only one element exists ([#1490](https://github.com/QwenLM/qwen-code/pull/1490))
- core: parse skills frontmatter with CRLF/BOM ([#1528](https://github.com/QwenLM/qwen-code/pull/1528))
- cli: relocate skills setting to experimental namespace ([#1538](https://github.com/QwenLM/qwen-code/pull/1538))
- acp: implement session/set_model method for JetBrains compatibility ([#1521](https://github.com/QwenLM/qwen-code/pull/1521))
- resolve arrow key navigation conflict between history and completion ([#1519](https://github.com/QwenLM/qwen-code/pull/1519))
- cli: isolate modelConfigUtils tests from system env vars ([#1545](https://github.com/QwenLM/qwen-code/pull/1545))
- acp: propagate ENOENT errors correctly and centralize error codes ([#1550](https://github.com/QwenLM/qwen-code/pull/1550))
- Update Qwen OAuth model information ([#1548](https://github.com/QwenLM/qwen-code/pull/1548))

### Documentation

- auth: add Coding Plan documentation ([#1509](https://github.com/QwenLM/qwen-code/pull/1509))

### Other

- Fix credential management and authentication flows with improved generation config preservation ([#1510](https://github.com/QwenLM/qwen-code/pull/1510))

## [0.7.1](https://github.com/QwenLM/qwen-code/releases/tag/v0.7.1) - 2026-01-14

### Fixed

- docs ([#1485](https://github.com/QwenLM/qwen-code/pull/1485))

### Other

- Reduce slow quit by trimming skills watchers ([#1489](https://github.com/QwenLM/qwen-code/pull/1489))
- Fix timing issue in LoggingContentGenerator initialization ([#1492](https://github.com/QwenLM/qwen-code/pull/1492))
- chore: bump version to 0.7.1 ([#1494](https://github.com/QwenLM/qwen-code/pull/1494))

## [0.7.0](https://github.com/QwenLM/qwen-code/releases/tag/v0.7.0) - 2026-01-14

### Added

- Modify the selection order of user Settings and workspace Settings ([#1433](https://github.com/QwenLM/qwen-code/pull/1433))
- multi-provider models config support ([#1291](https://github.com/QwenLM/qwen-code/pull/1291))
- skills: add experimental /skills command + hot reload ([#1436](https://github.com/QwenLM/qwen-code/pull/1436))
- shell: add optional timeout for foreground commands ([#1469](https://github.com/QwenLM/qwen-code/pull/1469))
- Customizing the sandbox environment ([#1473](https://github.com/QwenLM/qwen-code/pull/1473))

### Changed

- convert IDE context from JSON to plain text format ([#1424](https://github.com/QwenLM/qwen-code/pull/1424))

### Fixed

- core: ensure OAuth URL always displayed in headless mode ([#1426](https://github.com/QwenLM/qwen-code/pull/1426))
- multi provider cold start issue ([#1439](https://github.com/QwenLM/qwen-code/pull/1439))
- cli: /memory show respects context.fileName ([#1428](https://github.com/QwenLM/qwen-code/pull/1428))
- resolve external editor launch failure on macOS and Windows ([#1351](https://github.com/QwenLM/qwen-code/pull/1351))
- core: handle missing delta in OpenAI stream chunks ([#1448](https://github.com/QwenLM/qwen-code/pull/1448))
- cli: default sandbox UID/GID mapping on Linux ([#1453](https://github.com/QwenLM/qwen-code/pull/1453))
- shell: prevent console window flash on Windows for foreground tasks ([#1464](https://github.com/QwenLM/qwen-code/pull/1464))
- cli: warn on deprecated/unknown settings keys ([#1427](https://github.com/QwenLM/qwen-code/pull/1427))
- core: improve OAuth fetch-failed diagnostics ([#1457](https://github.com/QwenLM/qwen-code/pull/1457))
- SDK release workflow and stability improvements ([#1462](https://github.com/QwenLM/qwen-code/pull/1462))
- vscode-ide-companion: Fix cross-platform CLI terminal execution ([#1474](https://github.com/QwenLM/qwen-code/pull/1474))
- cli: improve error message display for object errors ([#1386](https://github.com/QwenLM/qwen-code/pull/1386))
- Improve qwen-oauth fallback message display ([#1480](https://github.com/QwenLM/qwen-code/pull/1480))
- docs errors and add community contacts ([#1484](https://github.com/QwenLM/qwen-code/pull/1484))

### Documentation

- vscode-ide-companion: update vscode extension readme ([#1472](https://github.com/QwenLM/qwen-code/pull/1472))
- add integration guide for JetBrains IDEs ([#1411](https://github.com/QwenLM/qwen-code/pull/1411))

### Other

- chore: bump version to 0.7.0 ([#1434](https://github.com/QwenLM/qwen-code/pull/1434))
- Support Jupyter Notebook (.ipynb) File Code Selection ([#1460](https://github.com/QwenLM/qwen-code/pull/1460))
- Feature/add custom headers support ([#1447](https://github.com/QwenLM/qwen-code/pull/1447))
- Fix auth type switching and model persistence issues ([#1478](https://github.com/QwenLM/qwen-code/pull/1478))
- Skip flaky permission control test ([#1482](https://github.com/QwenLM/qwen-code/pull/1482))

## [0.6.2](https://github.com/QwenLM/qwen-code/releases/tag/v0.6.2) - 2026-01-12

_See [GitHub release](https://github.com/QwenLM/qwen-code/releases/tag/v0.6.2) for details._

## [0.6.1](https://github.com/QwenLM/qwen-code/releases/tag/v0.6.1) - 2026-01-07

### Added

- i18n: auto-detect LLM output language from system locale ([#1247](https://github.com/QwenLM/qwen-code/pull/1247))
- i18n: update Russian translation with new strings ([#1293](https://github.com/QwenLM/qwen-code/pull/1293))
- i18n: add German language support ([#1378](https://github.com/QwenLM/qwen-code/pull/1378))
- graduate `--experimental-acp` to stable `--acp` flag ([#1355](https://github.com/QwenLM/qwen-code/pull/1355))
- cli: add direct argument support for /approval-mode command ([#1391](https://github.com/QwenLM/qwen-code/pull/1391))
- Optimize the issue where an error message indicating unfriendli… ([#1282](https://github.com/QwenLM/qwen-code/pull/1282))

### Fixed

- core: coerce string boolean values in schema validation ([#1284](https://github.com/QwenLM/qwen-code/pull/1284))
- cli: skip update check when disableUpdateNag is true ([#1397](https://github.com/QwenLM/qwen-code/pull/1397))
- improve tool execution feedback in non-interactive mode ([#1383](https://github.com/QwenLM/qwen-code/pull/1383))
- exit with non-zero code on API errors in text mode ([#1376](https://github.com/QwenLM/qwen-code/pull/1376))
- preserve whitespace in thinking content for stream-json output format ([#1365](https://github.com/QwenLM/qwen-code/pull/1365))
- improve windows background process handling and cleanup ([#1146](https://github.com/QwenLM/qwen-code/pull/1146))
- cli,core: honor `tools.core` / `tools.allowed` in non-interactive runs ([#1406](https://github.com/QwenLM/qwen-code/pull/1406))
- core: don’t force reasoning/topP defaults for OpenAI-compatible APIs ([#1415](https://github.com/QwenLM/qwen-code/pull/1415))

### Documentation

- add AionUi to ecosystem section ([#1360](https://github.com/QwenLM/qwen-code/pull/1360))

### Other

- Fix multi-language and documentation related issues. ([#1332](https://github.com/QwenLM/qwen-code/pull/1332))
- support merge ChatCompletionContentPart && add filterEmptyMessages ([#1288](https://github.com/QwenLM/qwen-code/pull/1288))
- Feat/javasdk ([#1412](https://github.com/QwenLM/qwen-code/pull/1412))
- Doc/qwencode java ([#1414](https://github.com/QwenLM/qwen-code/pull/1414))
- Fix resume command broken after new chat ([#1374](https://github.com/QwenLM/qwen-code/pull/1374))
- chore: bump version to 0.6.1 ([#1423](https://github.com/QwenLM/qwen-code/pull/1423))
- [OpenaiContentGenerate] convertOpenAIResponseToGemini record thoughtsTokenCount ([#1393](https://github.com/QwenLM/qwen-code/pull/1393))

## [0.6.0](https://github.com/QwenLM/qwen-code/releases/tag/v0.6.0) - 2025-12-26

### Added

- add a link to Gemini CLI Desktop for Qwen Code users who prefer desktop UIs ([#286](https://github.com/QwenLM/qwen-code/pull/286))
- add Anthropic provider, normalize auth/env config, and centralize logging ([#1331](https://github.com/QwenLM/qwen-code/pull/1331))
- vscode-ide-companion: in/output part in the bash toolcall can be clicked to open a temporary file ([#1345](https://github.com/QwenLM/qwen-code/pull/1345))
- support /compress and /summary commands for non-interactive & ACP ([#1322](https://github.com/QwenLM/qwen-code/pull/1322))

### Fixed

- cli path parsing issue in Windows ([#1321](https://github.com/QwenLM/qwen-code/pull/1321))
- mcp: update OAuth client name for Figma MCP server compatibility ([#1302](https://github.com/QwenLM/qwen-code/pull/1302))

### Documentation

- readme: clarify value props, usage modes ([#1312](https://github.com/QwenLM/qwen-code/pull/1312))

### Other

- Add Gemini provider, remove legacy Google OAuth, and tune generation … ([#1297](https://github.com/QwenLM/qwen-code/pull/1297))
- Add experimental Skills feature ([#1314](https://github.com/QwenLM/qwen-code/pull/1314))
- chore: revert sdk-typescript version to 0.1.0 and update release workflow ([#1325](https://github.com/QwenLM/qwen-code/pull/1325))
- Follow up on pr #1331 ([#1340](https://github.com/QwenLM/qwen-code/pull/1340))
- fix one flaky integration test ([#1343](https://github.com/QwenLM/qwen-code/pull/1343))
- Enhance VS Code extension description with download link ([#1341](https://github.com/QwenLM/qwen-code/pull/1341))
- fix one flaky integration test ([#1349](https://github.com/QwenLM/qwen-code/pull/1349))
- chore: improve release-sdk workflow ([#1334](https://github.com/QwenLM/qwen-code/pull/1334))
- context left on vscode ide companion ([#1327](https://github.com/QwenLM/qwen-code/pull/1327))

## [0.5.2](https://github.com/QwenLM/qwen-code/releases/tag/v0.5.2) - 2025-12-22

### Other

- pump version to 0.6.0 ([#1309](https://github.com/QwenLM/qwen-code/pull/1309))
- Improve robustness of getProcessInfo with try-catch and empty output fallback ([#1310](https://github.com/QwenLM/qwen-code/pull/1310))
- fix e2e workflow ([#1311](https://github.com/QwenLM/qwen-code/pull/1311))

## [0.5.1](https://github.com/QwenLM/qwen-code/releases/tag/v0.5.1) - 2025-12-19

### Added

- expose gitCoAuthor setting in settings.json and document it ([#1228](https://github.com/QwenLM/qwen-code/pull/1228))
- ui: add /resume slash command to switch between sessions ([#1239](https://github.com/QwenLM/qwen-code/pull/1239))

### Fixed

- handle case-insensitive path comparison in glob tool on Windows ([#1174](https://github.com/QwenLM/qwen-code/pull/1174))
- ide: rename Gemini references to Qwen and fix IDE connection path ([#1205](https://github.com/QwenLM/qwen-code/pull/1205))
- add configurable OpenAPI 3.0 schema compliance for Gemini compatibility (#1186) ([#1214](https://github.com/QwenLM/qwen-code/pull/1214))
- cli: handle PAT tokens and credentials in git remote URL parsing ([#1225](https://github.com/QwenLM/qwen-code/pull/1225))
- cli: add -r and -C aliases for --resume and --continue options ([#1286](https://github.com/QwenLM/qwen-code/pull/1286))
- default values of sampling params ([#1269](https://github.com/QwenLM/qwen-code/pull/1269))
- vscode-ide-companion: Optimize stream termination handling and fix style layering issues ([#1261](https://github.com/QwenLM/qwen-code/pull/1261))
- optimize windows process tree retrieval to prevent hang ([#1231](https://github.com/QwenLM/qwen-code/pull/1231))

### Documentation

- add comprehensive MCP Quick Start guides and examples ([#796](https://github.com/QwenLM/qwen-code/pull/796))
- restructure docs to follow the Claude Code organization ([#1260](https://github.com/QwenLM/qwen-code/pull/1260))

### Other

- Add chat recording toggle (CLI + settings) and disable recording in tests ([#1254](https://github.com/QwenLM/qwen-code/pull/1254))
- pump version to 0.5.1 ([#1259](https://github.com/QwenLM/qwen-code/pull/1259))
- remove one flaky integration test ([#1275](https://github.com/QwenLM/qwen-code/pull/1275))
- docs：Fix the errors in the document ([#1266](https://github.com/QwenLM/qwen-code/pull/1266))
- Bundle CLI into SDK package and separate CLI & SDK E2E tests ([#1265](https://github.com/QwenLM/qwen-code/pull/1265))
- chore(vscode-ide-companion): update vscode engine version from ^1.99.0 to ^1.85.0 ([#1262](https://github.com/QwenLM/qwen-code/pull/1262))
- IDE companion discovery: switch to ~/.qwen/ide lock files ([#1257](https://github.com/QwenLM/qwen-code/pull/1257))

## [0.5.0](https://github.com/QwenLM/qwen-code/releases/tag/v0.5.0) - 2025-12-13

### Added

- i18n: add Russian language support ([#1238](https://github.com/QwenLM/qwen-code/pull/1238))
- show session resume command on exit ([#1219](https://github.com/QwenLM/qwen-code/pull/1219))
- add terminal bell setting to enable/disable audio notifications ([#1194](https://github.com/QwenLM/qwen-code/pull/1194))

### Changed

- vscode-ide-companion: optimize CLI detection and version management ([#1248](https://github.com/QwenLM/qwen-code/pull/1248))

### Fixed

- remove redundant if-check and add tests for OpenAI converter ([#1235](https://github.com/QwenLM/qwen-code/pull/1235))
- vscode-ide-companion: improve cross-platform compatibility in prepackage script ([#1249](https://github.com/QwenLM/qwen-code/pull/1249))

### Other

- test(cli): add tests for /language command and fix LLM output language parsing ([#1236](https://github.com/QwenLM/qwen-code/pull/1236))
- Add ACP authenticate update message ([#1240](https://github.com/QwenLM/qwen-code/pull/1240))
- Remove obsolete “corgi mode” ([#1245](https://github.com/QwenLM/qwen-code/pull/1245))
- Fix/vscode ide companion completion menu content ([#1243](https://github.com/QwenLM/qwen-code/pull/1243))
- Bundle CLI into VSCode release package ([#1246](https://github.com/QwenLM/qwen-code/pull/1246))

## [0.4.1](https://github.com/QwenLM/qwen-code/releases/tag/v0.4.1) - 2025-12-12

### Added

- ui: remove vertical borders from input prompt for easier copy/paste ([#1191](https://github.com/QwenLM/qwen-code/pull/1191))
- VSCode Extension Implementation ([#1059](https://github.com/QwenLM/qwen-code/pull/1059))
- update references from Gemini to Qwen in setup commands and gitignore handling ([#1156](https://github.com/QwenLM/qwen-code/pull/1156))
- Add channel field support for client identification ([#1226](https://github.com/QwenLM/qwen-code/pull/1226))

### Fixed

- prefer UTF-8 encoding for shell output on Windows when detected ([#1157](https://github.com/QwenLM/qwen-code/pull/1157))
- update vulnerable dependencies (glob, jws, tar, js-yaml) ([#1189](https://github.com/QwenLM/qwen-code/pull/1189))
- 修复在docker环境中无法连接ide的问题 ([#1230](https://github.com/QwenLM/qwen-code/pull/1230))
- vscode-ide-companion/auth: deduplicate concurrent authentication calls ([#1223](https://github.com/QwenLM/qwen-code/pull/1223))

### Other

- pump versionm to 0.4.1 ([#1177](https://github.com/QwenLM/qwen-code/pull/1177))
- Feat/acp usage metadata ([#1176](https://github.com/QwenLM/qwen-code/pull/1176))
- pump version to 0.5.0 ([#1233](https://github.com/QwenLM/qwen-code/pull/1233))

## [0.4.0](https://github.com/QwenLM/qwen-code/releases/tag/v0.4.0) - 2025-12-06

### Added

- basic TypeScript SDK ([#1103](https://github.com/QwenLM/qwen-code/pull/1103))

### Fixed

- shell-utils: resolve command detection on Ubuntu by using shell for builtins ([#1123](https://github.com/QwenLM/qwen-code/pull/1123))
- update timeout settings and default logging level in SDK ([#1165](https://github.com/QwenLM/qwen-code/pull/1165))

### Other

- Session-Level Conversation History Management ([#1113](https://github.com/QwenLM/qwen-code/pull/1113))
- pump version to 0.4.0 ([#1132](https://github.com/QwenLM/qwen-code/pull/1132))
- skip one flaky integration test ([#1137](https://github.com/QwenLM/qwen-code/pull/1137))
- Skip acp integration test in sandbox environment ([#1141](https://github.com/QwenLM/qwen-code/pull/1141))
- test: skip qwen-oauth test in containerized environments ([#1150](https://github.com/QwenLM/qwen-code/pull/1150))
- Remove `/quit-confirm` flow ([#1148](https://github.com/QwenLM/qwen-code/pull/1148))
- DeepSeek V3.2 Thinking Mode Integration ([#1134](https://github.com/QwenLM/qwen-code/pull/1134))
- Custom tools support via SDK controlled MCP servers ([#1147](https://github.com/QwenLM/qwen-code/pull/1147))
- test: separating integration tests for the CLI and SDK ([#1161](https://github.com/QwenLM/qwen-code/pull/1161))
- test: skip unstable e2e test ([#1166](https://github.com/QwenLM/qwen-code/pull/1166))

## [0.3.0](https://github.com/QwenLM/qwen-code/releases/tag/v0.3.0) - 2025-11-28

### Added

- i18n: Add Internationalization Support for UI and LLM Output ([#1058](https://github.com/QwenLM/qwen-code/pull/1058))

### Fixed

- ci: remove non-existent label from release failure issue creation ([#1097](https://github.com/QwenLM/qwen-code/pull/1097))
- reset authType settings ([#1091](https://github.com/QwenLM/qwen-code/pull/1091))

### Other

- Headless enhancement: add  `stream-json` as `input-format`/`output-format` to support programmatically use ([#926](https://github.com/QwenLM/qwen-code/pull/926))
- chore: pump version to 0.3.0 ([#1085](https://github.com/QwenLM/qwen-code/pull/1085))
- Improve Usage Statistics by Moving Key Snapshot Fields into Properties ([#1090](https://github.com/QwenLM/qwen-code/pull/1090))

## [0.2.3](https://github.com/QwenLM/qwen-code/releases/tag/v0.2.3) - 2025-11-20

### Changed

- auth: enhance useAuthCommand to include history management … ([#1077](https://github.com/QwenLM/qwen-code/pull/1077))

### Fixed

- character encoding corruption when executing the /copy command on Windows. ([#1069](https://github.com/QwenLM/qwen-code/pull/1069))
- remove broken link ([#1074](https://github.com/QwenLM/qwen-code/pull/1074))

### Other

- chore: pump version to 0.2.3 ([#1073](https://github.com/QwenLM/qwen-code/pull/1073))
- Disable Prompt Completion Feature ([#1076](https://github.com/QwenLM/qwen-code/pull/1076))
- Replace spawn with execFile for memory-safe command execution ([#1068](https://github.com/QwenLM/qwen-code/pull/1068))

## [0.2.2](https://github.com/QwenLM/qwen-code/releases/tag/v0.2.2) - 2025-11-19

### Added

- openApi configurable window ([#1019](https://github.com/QwenLM/qwen-code/pull/1019))
- add support for alternative cached_tokens format in OpenAI conv… ([#1035](https://github.com/QwenLM/qwen-code/pull/1035))
- add support for Trae editor ([#1037](https://github.com/QwenLM/qwen-code/pull/1037))

### Changed

- auth: save authType after successfully authenticated ([#1036](https://github.com/QwenLM/qwen-code/pull/1036))

### Fixed

- core: add modelscope provider to handle stream_options ([#848](https://github.com/QwenLM/qwen-code/pull/848))
- Improve ripgrep binary detection and cross-platform compatibility ([#1060](https://github.com/QwenLM/qwen-code/pull/1060))
- skip problematic integration test ([#1065](https://github.com/QwenLM/qwen-code/pull/1065))

### Other

- chore: pump version to 0.2.2 ([#1027](https://github.com/QwenLM/qwen-code/pull/1027))
- 🎯 Enhance QwenLogger with OS Platform and Version Metadata ([#1053](https://github.com/QwenLM/qwen-code/pull/1053))
- Add Terminal Attention Notifications for User Alerts ([#1052](https://github.com/QwenLM/qwen-code/pull/1052))
- Add (limited) slash command support for ACP integration. ([#1020](https://github.com/QwenLM/qwen-code/pull/1020))
- Fix integration tests ([#1062](https://github.com/QwenLM/qwen-code/pull/1062))

## [0.2.1](https://github.com/QwenLM/qwen-code/releases/tag/v0.2.1) - 2025-11-13

### Added

- enhance zed integration with TodoWriteTool and TaskTool support ([#992](https://github.com/QwenLM/qwen-code/pull/992))

### Fixed

- Stream parsing for Windows Zed integration ([#996](https://github.com/QwenLM/qwen-code/pull/996))
- print request errors for logging only in debug mode ([#1006](https://github.com/QwenLM/qwen-code/pull/1006))

### Other

- chore: pump version to 0.2.1 ([#1005](https://github.com/QwenLM/qwen-code/pull/1005))
- 🔧 Refactor: Standardize Tool Naming and Configuration System ([#1004](https://github.com/QwenLM/qwen-code/pull/1004))
- Fix incorrect tools list format in subagent template documentation ([#1026](https://github.com/QwenLM/qwen-code/pull/1026))
- 🎯 PR: Improve Edit Tool Reliability with Fuzzy Matching Pipeline ([#1025](https://github.com/QwenLM/qwen-code/pull/1025))
- Add Interactive Approval Mode Dialog ([#1012](https://github.com/QwenLM/qwen-code/pull/1012))
- Change deepseek token limits regex patterns for deepseek-chat ([#817](https://github.com/QwenLM/qwen-code/pull/817))

## [0.2.0](https://github.com/QwenLM/qwen-code/releases/tag/v0.2.0) - 2025-11-07

### Added

- Simplify and Improve Search Tools (glob, grep, ripgrep) ([#969](https://github.com/QwenLM/qwen-code/pull/969))

### Changed

- Unifying the system information display between `/about` and `/bug` commands ([#977](https://github.com/QwenLM/qwen-code/pull/977))

### Fixed

- VSCode detection null check and debug message optimization ([#983](https://github.com/QwenLM/qwen-code/pull/983))

### Other

- chore: pump version to 0.1.5 ([#974](https://github.com/QwenLM/qwen-code/pull/974))
- 🎯 Feature: Customizable Model Training and Tool Output Management ([#981](https://github.com/QwenLM/qwen-code/pull/981))
- chore: pump version to 0.2.0 ([#991](https://github.com/QwenLM/qwen-code/pull/991))

## [0.1.5](https://github.com/QwenLM/qwen-code/releases/tag/v0.1.5) - 2025-11-07

### Added

- Simplify and Improve Search Tools (glob, grep, ripgrep) ([#969](https://github.com/QwenLM/qwen-code/pull/969))

### Changed

- Unifying the system information display between `/about` and `/bug` commands ([#977](https://github.com/QwenLM/qwen-code/pull/977))

### Fixed

- VSCode detection null check and debug message optimization ([#983](https://github.com/QwenLM/qwen-code/pull/983))

### Other

- chore: pump version to 0.1.5 ([#974](https://github.com/QwenLM/qwen-code/pull/974))
- 🎯 Feature: Customizable Model Training and Tool Output Management ([#981](https://github.com/QwenLM/qwen-code/pull/981))
- chore: pump version to 0.2.0 ([#991](https://github.com/QwenLM/qwen-code/pull/991))

## [0.1.4](https://github.com/QwenLM/qwen-code/releases/tag/v0.1.4) - 2025-11-05

### Added

- support for custom OpenAI logging directory configuration ([#972](https://github.com/QwenLM/qwen-code/pull/972))

### Fixed

- handle AbortError gracefully when loading commands ([#936](https://github.com/QwenLM/qwen-code/pull/936))

### Other

- chore: pump version to 0.1.4 ([#962](https://github.com/QwenLM/qwen-code/pull/962))
- chore: Web Search Tool Refactoring with Multi-Provider Support ([#885](https://github.com/QwenLM/qwen-code/pull/885))
- Fix kimi2 token limits ([#970](https://github.com/QwenLM/qwen-code/pull/970))

## [0.1.3](https://github.com/QwenLM/qwen-code/releases/tag/v0.1.3) - 2025-11-04

### Fixed

- Include macOS Seatbelt Sandbox Files in NPM Package ([#949](https://github.com/QwenLM/qwen-code/pull/949))

### Other

- chore: pump version to 0.1.3 ([#939](https://github.com/QwenLM/qwen-code/pull/939))
- 🐛 Fix: `/ide install` command fails on Windows ([#957](https://github.com/QwenLM/qwen-code/pull/957))
- Fix unhandled promise rejection on connecting to VSCode companion ([#958](https://github.com/QwenLM/qwen-code/pull/958))

## [0.1.2](https://github.com/QwenLM/qwen-code/releases/tag/v0.1.2) - 2025-10-31

### Fixed

- Use runtime session ID in /bug command ([#927](https://github.com/QwenLM/qwen-code/pull/927))
- update tool name from Gemini to Qwen Code in ToolsList component… ([#933](https://github.com/QwenLM/qwen-code/pull/933))
- settings: add version field to prevent partial migration corruption ([#937](https://github.com/QwenLM/qwen-code/pull/937))

### Other

- chore: pump version to v0.1.2 ([#907](https://github.com/QwenLM/qwen-code/pull/907))
- fixbug: fix qwen help des ([#915](https://github.com/QwenLM/qwen-code/pull/915))
- 🔍 Refactor and Enhance Ripgrep Tool ([#930](https://github.com/QwenLM/qwen-code/pull/930))
- change Launch Gemini CLI to Qwen Code CLI in help information ([#929](https://github.com/QwenLM/qwen-code/pull/929))
- Fix Chat Compression System Instruction and Empty Summary Edge Case ([#935](https://github.com/QwenLM/qwen-code/pull/935))

## [0.1.1](https://github.com/QwenLM/qwen-code/releases/tag/v0.1.1) - 2025-10-29

### Fixed

- e2e test ([#905](https://github.com/QwenLM/qwen-code/pull/905))

### Other

- chore: pump version to 0.1.1 ([#883](https://github.com/QwenLM/qwen-code/pull/883))
- fix input filter ([#892](https://github.com/QwenLM/qwen-code/pull/892))
- 🐛 Bug Fixes Release v0.1.1 ([#898](https://github.com/QwenLM/qwen-code/pull/898))
- [to #12345678] docs: update excludeTools documentation in extensions … ([#904](https://github.com/QwenLM/qwen-code/pull/904))

## [0.1.0](https://github.com/QwenLM/qwen-code/releases/tag/v0.1.0) - 2025-10-27

### Fixed

- Invalid Tool Calls Due to Improper Request Cancellation ([#790](https://github.com/QwenLM/qwen-code/pull/790))
- remove unavailable options ([#685](https://github.com/QwenLM/qwen-code/pull/685))
- token limits for qwen3-max ([#724](https://github.com/QwenLM/qwen-code/pull/724))
- add missing trace info and cancellation events ([#791](https://github.com/QwenLM/qwen-code/pull/791))
- unable to quit when auth dialog is opened ([#804](https://github.com/QwenLM/qwen-code/pull/804))

### Documentation

- add /model command documentation ([#872](https://github.com/QwenLM/qwen-code/pull/872))

### Other

- chore: remove default topp & temperature value ([#785](https://github.com/QwenLM/qwen-code/pull/785))
- Fix and update the token limits handling ([#754](https://github.com/QwenLM/qwen-code/pull/754))
- chore: re-organize labels for better triage results ([#819](https://github.com/QwenLM/qwen-code/pull/819))
- Sync upstream Gemini-CLI v0.8.2 ([#838](https://github.com/QwenLM/qwen-code/pull/838))
- chore: Adjusted docs directory structure ([#864](https://github.com/QwenLM/qwen-code/pull/864))
- 📦 Release qwen-code CLI as a Standalone Bundled Package ([#866](https://github.com/QwenLM/qwen-code/pull/866))
- Standardize Tool Output Format for Better LLM Communication ([#881](https://github.com/QwenLM/qwen-code/pull/881))

## [0.0.14](https://github.com/QwenLM/qwen-code/releases/tag/v0.0.14) - 2025-09-29

### Added

- Implement Plan Mode for Safe Code Planning ([#658](https://github.com/QwenLM/qwen-code/pull/658))
- Add Qwen3-VL-Plus token limits (256K input, 32K output) ([#720](https://github.com/QwenLM/qwen-code/pull/720))

### Fixed

- TaskTool Dynamic Updates ([#697](https://github.com/QwenLM/qwen-code/pull/697))

### Other

- chore: bump version to 0.0.13 ([#695](https://github.com/QwenLM/qwen-code/pull/695))
- 🐛 Remove unreliable editCorrector that injects extra escape characters ([#713](https://github.com/QwenLM/qwen-code/pull/713))
- Fix/qwen3 vl plus highres ([#721](https://github.com/QwenLM/qwen-code/pull/721))
- 🚀 feat: DashScope cache control enhancement ([#735](https://github.com/QwenLM/qwen-code/pull/735))

## [0.0.13](https://github.com/QwenLM/qwen-code/releases/tag/v0.0.13) - 2025-09-24

### Added

- add OpenAI and Qwen OAuth auth support to Zed ACP integration ([#678](https://github.com/QwenLM/qwen-code/pull/678))
- add yolo mode support to auto vision model switch ([#652](https://github.com/QwenLM/qwen-code/pull/652))

### Fixed

- output token limit for qwen ([#664](https://github.com/QwenLM/qwen-code/pull/664))
- auth hang when select qwen-oauth in Zed ([#684](https://github.com/QwenLM/qwen-code/pull/684))
- ripgrep load issue ([#676](https://github.com/QwenLM/qwen-code/pull/676))

### Other

- chore: bump version to 0.0.12 ([#662](https://github.com/QwenLM/qwen-code/pull/662))
- 🐛 Fix: Resolve Markdown list display issues on Windows ([#693](https://github.com/QwenLM/qwen-code/pull/693))

## [0.0.12](https://github.com/QwenLM/qwen-code/releases/tag/v0.0.12) - 2025-09-19

### Added

- Enhance /init command with confirmation prompt ([#624](https://github.com/QwenLM/qwen-code/pull/624))

### Fixed

- Windows Multi-line Paste Handling with Debounced Data Processing ([#627](https://github.com/QwenLM/qwen-code/pull/627))
- subagent system improvements and UI fixes ([#638](https://github.com/QwenLM/qwen-code/pull/638))
- reset is_background ([#644](https://github.com/QwenLM/qwen-code/pull/644))
- switch system prompt to avoid malformed tool_calls ([#650](https://github.com/QwenLM/qwen-code/pull/650))
- missing tool call chunks for openai logging ([#657](https://github.com/QwenLM/qwen-code/pull/657))
- arrow keys on windows ([#661](https://github.com/QwenLM/qwen-code/pull/661))

### Other

- chore: bump version to 0.0.11 ([#622](https://github.com/QwenLM/qwen-code/pull/622))
- Add `skipLoopDetection` Configuration Option ([#610](https://github.com/QwenLM/qwen-code/pull/610))
- Chore/sync gemini cli v0.3.4 ([#605](https://github.com/QwenLM/qwen-code/pull/605))
- Enable tool call type coersion ([#477](https://github.com/QwenLM/qwen-code/pull/477))
- Vision model support for Qwen-OAuth ([#525](https://github.com/QwenLM/qwen-code/pull/525))

## [0.0.11](https://github.com/QwenLM/qwen-code/releases/tag/v0.0.11) - 2025-09-12

### Added

- Update the multilingual documentation links in the README ([#536](https://github.com/QwenLM/qwen-code/pull/536))
- Add Welcome Back Dialog, Project Summary, and Enhanced Quit Options ([#553](https://github.com/QwenLM/qwen-code/pull/553))
- Replace all Gemini CLI brand references with Qwen Code. ([#588](https://github.com/QwenLM/qwen-code/pull/588))

### Changed

- cli: update OpenAI API key prompt with Bailian URL ([#50](https://github.com/QwenLM/qwen-code/pull/50))
- openaiContentGenerator ([#501](https://github.com/QwenLM/qwen-code/pull/501))

### Fixed

- update OpenAIKeyPrompt test to expect Alibaba Cloud API URL ([#560](https://github.com/QwenLM/qwen-code/pull/560))
- resolve EditTool naming inconsistency causing agent confusion loops ([#513](https://github.com/QwenLM/qwen-code/pull/513))
- unexpected re-auth when auth-token is expired ([#549](https://github.com/QwenLM/qwen-code/pull/549))
- relax chunk validation to avoid unnecessary retry ([#584](https://github.com/QwenLM/qwen-code/pull/584))
- clear saved creds when switching authType ([#587](https://github.com/QwenLM/qwen-code/pull/587))
- tool calls ui issues ([#590](https://github.com/QwenLM/qwen-code/pull/590))

### Other

- chore: add configurable cache control ([#498](https://github.com/QwenLM/qwen-code/pull/498))
- chore: pump version to 0.0.10 ([#502](https://github.com/QwenLM/qwen-code/pull/502))
- Terminal Bench Integration Test ([#521](https://github.com/QwenLM/qwen-code/pull/521))
- Fix E2E caused by Terminal Bench test ([#529](https://github.com/QwenLM/qwen-code/pull/529))
- Re-implement tokenLimits class to make it work correctly for Qwen and… ([#542](https://github.com/QwenLM/qwen-code/pull/542))
- Fix packages/cli/src/config/config.test.ts ([#562](https://github.com/QwenLM/qwen-code/pull/562))
- 🎯 Subagents Feature ([#573](https://github.com/QwenLM/qwen-code/pull/573))
- Make the ReadManyFiles tool share the "DEFAULT_MAX_LINES_TEXT_FILE" limit across files. ([#563](https://github.com/QwenLM/qwen-code/pull/563))
- Fix performance issues with SharedTokenManager causing 20-minute delays ([#586](https://github.com/QwenLM/qwen-code/pull/586))

## [0.0.10](https://github.com/QwenLM/qwen-code/releases/tag/v0.0.10) - 2025-09-02

### Documentation

- Add homebrew install ([#474](https://github.com/QwenLM/qwen-code/pull/474))

### Other

- chore: bump version to 0.0.9 ([#468](https://github.com/QwenLM/qwen-code/pull/468))
- 🚀 Add Todo Write Tool for Task Management and Progress Tracking ([#478](https://github.com/QwenLM/qwen-code/pull/478))
- # 🚀 Sync Gemini CLI v0.2.1 - Major Feature Update ([#483](https://github.com/QwenLM/qwen-code/pull/483))

## [0.0.9](https://github.com/QwenLM/qwen-code/releases/tag/v0.0.9) - 2025-08-27

### Added

- update /docs link ([#438](https://github.com/QwenLM/qwen-code/pull/438))

### Fixed

- add explicit is_background param for shell tool ([#445](https://github.com/QwenLM/qwen-code/pull/445))
- sync token among multiple qwen sessions ([#443](https://github.com/QwenLM/qwen-code/pull/443))
- ambiguous literals ([#461](https://github.com/QwenLM/qwen-code/pull/461))

### Other

- chore: pump version to 0.0.8 ([#421](https://github.com/QwenLM/qwen-code/pull/421))
- Sync upstream gemini-cli v0.1.21 ([#398](https://github.com/QwenLM/qwen-code/pull/398))
- Fix GitHub Workflows Configuration Issues ([#451](https://github.com/QwenLM/qwen-code/pull/451))
- Fix parallel tool use ([#400](https://github.com/QwenLM/qwen-code/pull/400))
- Fix race condition in submitQuery preventing tool response continuations ([#458](https://github.com/QwenLM/qwen-code/pull/458))
- use sub-command to switch between project and global memory ops ([#450](https://github.com/QwenLM/qwen-code/pull/450))
- 🔧 Miscellaneous Improvements and Refactoring ([#466](https://github.com/QwenLM/qwen-code/pull/466))

## [0.0.8](https://github.com/QwenLM/qwen-code/releases/tag/v0.0.8) - 2025-08-22

### Added

- use .geminiignore in grep tool ([#349](https://github.com/QwenLM/qwen-code/pull/349))
- Add deterministic cache control ([#411](https://github.com/QwenLM/qwen-code/pull/411))

### Fixed

- revert trimEnd on LLM response content ([#397](https://github.com/QwenLM/qwen-code/pull/397))
- Critical Issues in v0.0.8-nightly.7 ([#419](https://github.com/QwenLM/qwen-code/pull/419))

### Documentation

- Update security policy with Alibaba contact information ([#390](https://github.com/QwenLM/qwen-code/pull/390))

### Other

- Chore/release 0.0.7 ([#343](https://github.com/QwenLM/qwen-code/pull/343))
- support: project/global save location option. ([#368](https://github.com/QwenLM/qwen-code/pull/368))
- doc: Add links to translated README versions ([#171](https://github.com/QwenLM/qwen-code/pull/171))
- Sync upstream gemini-cli v0.1.19 ([#364](https://github.com/QwenLM/qwen-code/pull/364))
- 🚀 Enhance Release Notes Generation with Previous Tag Detection ([#394](https://github.com/QwenLM/qwen-code/pull/394))
- Update Documentation Branding from Gemini CLI to Qwen Code ([#391](https://github.com/QwenLM/qwen-code/pull/391))
- Fix prompt re-submission ([#392](https://github.com/QwenLM/qwen-code/pull/392))
- Fix GitHub Workflows for Issue Triage ([#396](https://github.com/QwenLM/qwen-code/pull/396))
- Limit grep result ([#407](https://github.com/QwenLM/qwen-code/pull/407))

## [0.0.7](https://github.com/QwenLM/qwen-code/releases/tag/v0.0.7) - 2025-08-15

### Added

- sandbox: add GHA to build sandbox image ([#262](https://github.com/QwenLM/qwen-code/pull/262))
- prevent concurrent query submissions in useGeminiStream hook ([#322](https://github.com/QwenLM/qwen-code/pull/322))
- refactor web-fetch tool to remove google genai dependency ([#340](https://github.com/QwenLM/qwen-code/pull/340))

### Fixed

- qwen logger exit handler setup ([#325](https://github.com/QwenLM/qwen-code/pull/325))
- seperate static QR code and dynamic spin components ([#327](https://github.com/QwenLM/qwen-code/pull/327))
- OpenAI tools ([#328](https://github.com/QwenLM/qwen-code/pull/328))
- custom API's trailing space and empty tool id issues ([#326](https://github.com/QwenLM/qwen-code/pull/326))

### Other

- chore: add api request logger ([#313](https://github.com/QwenLM/qwen-code/pull/313))
- Sync with upstream gemini-cli v0.1.18 ([#309](https://github.com/QwenLM/qwen-code/pull/309))
- chore: bump version to 0.0.6 ([#323](https://github.com/QwenLM/qwen-code/pull/323))
- Migrate web search from Google/Gemini to Tavily API ([#329](https://github.com/QwenLM/qwen-code/pull/329))
- Update qwen-code-pr-review.yml ([#342](https://github.com/QwenLM/qwen-code/pull/342))

## [0.0.6](https://github.com/QwenLM/qwen-code/releases/tag/v0.0.6) - 2025-08-12

### Added

- add usage statistics logging for Qwen integration ([#284](https://github.com/QwenLM/qwen-code/pull/284))

### Fixed

- rename make run-npx from gemini to qwen ([#242](https://github.com/QwenLM/qwen-code/pull/242))
- terminal flicker when waiting for login ([#248](https://github.com/QwenLM/qwen-code/pull/248))
- openaiContentGenerator ([#283](https://github.com/QwenLM/qwen-code/pull/283))
- 🐛 fix EPERM error when run `qwen --sandbox` in macOS ([#293](https://github.com/QwenLM/qwen-code/pull/293))

### Other

- rename GEMINI.md to QWEN.md across the codebase ([#235](https://github.com/QwenLM/qwen-code/pull/235))
- Fix README.md: Replace /status command with /stats command in documen… ([#266](https://github.com/QwenLM/qwen-code/pull/266))
- Make `/init` respect configured context filename and align docs with QWEN.md ([#274](https://github.com/QwenLM/qwen-code/pull/274))
- chore: adjust workflow to run PR review ([#297](https://github.com/QwenLM/qwen-code/pull/297))
- Chore/pkg version ([#298](https://github.com/QwenLM/qwen-code/pull/298))

## [0.0.5](https://github.com/QwenLM/qwen-code/releases/tag/v0.0.5) - 2025-08-08

### Added

- Add systemPromptMappings Configuration Feature ([#108](https://github.com/QwenLM/qwen-code/pull/108))
- update /bug command to point to Qwen-Code repo ([#154](https://github.com/QwenLM/qwen-code/pull/154))
- add qwencoder as co-author ([#207](https://github.com/QwenLM/qwen-code/pull/207))
- oauth: add Qwen OAuth integration ([#225](https://github.com/QwenLM/qwen-code/pull/225))

### Fixed

- resolve RadioButtonSelect array bounds crash and auth dialog navigation ([#46](https://github.com/QwenLM/qwen-code/pull/46))
- streaming token usage ([#102](https://github.com/QwenLM/qwen-code/pull/102))
- Enhanced OpenAI Usage Logging and Response Metadata Handling ([#141](https://github.com/QwenLM/qwen-code/pull/141))

### Other

- pre-release: fix ci ([#1](https://github.com/QwenLM/qwen-code/pull/1))
- fix login preflight & sync with npm version ([#55](https://github.com/QwenLM/qwen-code/pull/55))
- add star history ([#109](https://github.com/QwenLM/qwen-code/pull/109))
- update: add info about modelscope-api ([#116](https://github.com/QwenLM/qwen-code/pull/116))
- Fix Default Model Configuration and Fallback Behavior ([#142](https://github.com/QwenLM/qwen-code/pull/142))
- Update: shrink/hard constrained token usage ([#136](https://github.com/QwenLM/qwen-code/pull/136))
- Fix E2E ([#156](https://github.com/QwenLM/qwen-code/pull/156))
- Fix Sandbox docker mode ([#160](https://github.com/QwenLM/qwen-code/pull/160))
- Support openrouter ([#162](https://github.com/QwenLM/qwen-code/pull/162))
- Update: add telemetry service ([#161](https://github.com/QwenLM/qwen-code/pull/161))
- Update README.md to clarify the requirement for using Modelscope inference API ([#131](https://github.com/QwenLM/qwen-code/pull/131))
- fix config ([#163](https://github.com/QwenLM/qwen-code/pull/163))
- fix release workflow ([#172](https://github.com/QwenLM/qwen-code/pull/172))
- sync gemini cli 0.1.15 ([#175](https://github.com/QwenLM/qwen-code/pull/175))
- fix e2e ([#185](https://github.com/QwenLM/qwen-code/pull/185))
- fix system md ([#189](https://github.com/QwenLM/qwen-code/pull/189))
- sync gemini cli 0.1.17 ([#206](https://github.com/QwenLM/qwen-code/pull/206))
- chore: remove google registry ([#227](https://github.com/QwenLM/qwen-code/pull/227))

## [0.0.4](https://github.com/QwenLM/qwen-code/releases/tag/v0.0.4) - 2025-08-03

### Other

- sync gemini cli 0.1.15 ([#175](https://github.com/QwenLM/qwen-code/pull/175))
- fix e2e ([#185](https://github.com/QwenLM/qwen-code/pull/185))
- fix system md ([#189](https://github.com/QwenLM/qwen-code/pull/189))

## [0.0.2](https://github.com/QwenLM/qwen-code/releases/tag/v0.0.2) - 2025-08-01

_See [GitHub release](https://github.com/QwenLM/qwen-code/releases/tag/v0.0.2) for details._
