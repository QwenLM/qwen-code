# Web Shell Chinese Coverage Sweep

[English](web-shell-zh-coverage.md) | [简体中文](web-shell-zh-coverage.zh-CN.md)

Status: implemented in this change (2026-11-30), based on `origin/main`
`baf5cefce09`. An earlier implementation on the `x1` base `5248472ff66` is
preserved on the local branch `feat/web-shell-zh-coverage-x1-base`; this
version ports the sweep to main's split per-language catalogs and extends it
to `zh-TW`.

## Problem statement

The Web Shell UI ships four languages (`en`, `zh-CN`, `zh-TW`, `ru`). An
audit found user-visible surfaces that still render English when the UI
language is `zh-CN` (and, for the same keys, `zh-TW`):

1. Components with hardcoded English JSX text, `aria-label`, `title`, or
   template-literal attributes that never call `t()`.
2. Catalog entries whose Chinese value was left identical to the English
   copy, or missing entirely (falling back to EN at lookup time).

## Current state (audit method and results)

The audit ran against `baf5cefce09` with three probes:

- **Catalog key diff**: evaluated the EN table (`i18n.tsx`, 5424 keys) and
  the standalone `ZH` table (`i18n-zh-cn.ts`, 5778 keys). Unlike the x1
  monolith, main's ZH does not spread EN, so missing entries are real:
  3 keys absent from ZH (`sidebar.gitCloneJobGone`,
  `channels.editor.field.github.prCommentWatch` and its `.description`),
  74 keys with identical EN/ZH values, and 86 ZH string values containing no
  CJK characters (catching case-only fall-throughs such as
  `workflow.metric.tokens` EN "tokens" / ZH "Tokens"). `zh-TW`
  (`i18n-zh-tw.ts`) was checked key by key against the same list; it already
  translated the clone-job and PR-comment-watch copy but shared the
  remaining gaps. Each candidate was triaged against its consumers and the
  existing terminology conventions of each variant.
- **Settings coverage**: the settings rows served by `GET /workspace/settings`
  are covered by the existing `settings.*` overrides; no change needed.
- **AST scan**: parsed every production `.tsx`/`.ts` under `client/`
  (excluding tests and `e2e/`) for English JSX text, literal and template
  attributes (`aria-label`, `placeholder`, `title`, `alt`), and
  `new Error('…')` literals: 87 findings, of which the user-visible subset
  matches the x1 audit site for site.

Independent copy tables (`StandaloneAuth`, `RootErrorFallback`,
`conversation-search-i18n`) already carry complete Chinese copy.

## Goals

- Every user-visible surface listed in the findings ledger renders Chinese
  under `zh-CN` and `zh-TW`.
- English copy stays byte-identical (this is a coverage fix, not a copy
  rewrite).
- Guard the fixed entries with content-pinned tests (including main's
  simplified-only-glyph guard for `zh-TW`) so a silent fallback to English
  cannot regress unnoticed.

## Scope boundaries (kept untranslated, with rationale)

- **Technical terms consistent with existing conventions**: MCP, API, PID,
  CPU, RSS, Daemon, Hooks, Memory, Skills (product feature name), Base URL,
  API Key, Bearer token, Shell, Git, Cron, `tok/s`, Esc, `/btw`, `stdio`,
  Streamable HTTP, macOS, Windows, approval-mode names (`plan`, `yolo`, …),
  URL/identifier example placeholders, the `fork` agent tag, and the
  `Juust Relax` minigame brand. The catalogs already keep these terms
  (e.g. `daemon.title` = "Daemon 状态", `workspaceHooks.loading` = "正在加载
  hooks…").
- **Module-local term conventions**: `worktree` (`gitWorktrees.*`), `tokens`
  (`daemon.usage.*`), `MCP servers` / `Skills` (`extensions.manage.*`),
  `Agent` / `Runtime` (`collab.*`), `MCP server` (`managed.install.*`, e.g.
  `managed.install.serverName` = "MCP server 名称", so `managed.install.url`
  stays), credential field names (Bot ID, Bot Secret, WebSocket URL, App ID,
  App Secret), and `DashScope Realtime API Key`.
- **`contextUsage.tokens` ("tokens")**: a unit suffix consistent with the
  "Token 使用量" convention.
- **Internal invariant errors** (`identity mismatch`, protocol validation,
  etc.): developer-facing; the UI catches them and shows translated status
  keys.
- **`memory.lastDream`**: dead key with no production consumer.
- **Managed session export HTML** (`managed-session-export.tsx`): a
  standalone document generator with its own English copy system. Localizing
  the exported document is a separate feature (export language policy
  undecided); recorded as a follow-up.
- **`ru` partial-catalog policy (#13391) unchanged**: new keys fall back to
  EN for `ru`, pinned by a test.

## Proposed changes

### A. Untranslated catalog entries (value fixes, EN untouched)

zh-CN (`i18n-zh-cn.ts`) — 3 missing entries added, 8 values fixed:

| Key                                                       | New zh-CN value                                                                                                                                |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `sidebar.gitCloneJobGone`                                 | 该克隆任务已不可用，无法确认其结果。请检查工作区列表或目标是否存在，然后再尝试克隆。                                                           |
| `channels.editor.field.github.prCommentWatch`             | PR 评论监视                                                                                                                                    |
| `channels.editor.field.github.prCommentWatch.description` | 轮询绑定 PR 上同账号的会话评论与行内评审评论，并把每条新评论投递给未发布它的每个绑定会话。默认开启；关闭即禁用。需开启「投递到 PR 绑定会话」。 |
| `about.noProxy`                                           | 无代理                                                                                                                                         |
| `about.noSandbox`                                         | 无沙箱                                                                                                                                         |
| `sidebar.liveVoicePending`                                | 语音聊天                                                                                                                                       |
| `workflow.history.agents`                                 | 智能体                                                                                                                                         |
| `workflow.metric.agents`                                  | 智能体                                                                                                                                         |
| `workflow.metric.tokens`                                  | Token 数                                                                                                                                       |
| `tasks.detail.tokenCount`                                 | Token 数                                                                                                                                       |
| `goals.budget.tokens`                                     | Token 数                                                                                                                                       |

zh-TW (`i18n-zh-tw.ts`) — 1 missing entry added, 6 values fixed, using the
variant's own conventions (`智慧體`, `Token 數`, `無代理`/`無沙箱`):
`goals.budget.tokens` (added), `about.noProxy`, `about.noSandbox`,
`workflow.history.agents`, `workflow.metric.agents`, `workflow.metric.tokens`,
`tasks.detail.tokenCount`. The clone-job, PR-comment-watch, and voice-chat
copy was already translated in zh-TW and is untouched.

The `prCommentWatch` wording follows the sibling fields' established terms
(`prWatchEvents` = "PR 状态监视事件", `deliverToBoundSessions` = "投递到 PR
绑定会话"). The existing `goals.budget.tokens` full-string pin in
`i18n.test.ts` encoded the untranslated zh-CN value "Tokens"; it is updated
to the new translation, keeping the pin's purpose (a wrong or missing
translation still reds). The sibling budget rows (轮数 / 活跃时长) and the ru
value (Токены) were already translated, so the EN fall-through was the
outlier.

### B. Hardcoded component strings wired to `t()`

New key pairs added to EN (`i18n.tsx`), zh-CN (`i18n-zh-cn.ts`), and zh-TW
(`i18n-zh-tw.ts`):

- `artifact.detailTitle`, `artifact.automationSnapshot`,
  `artifact.field.{type,storage,status,source,size,created,updated,tool,toolCall}`,
  `artifact.descriptionSection`, `artifact.detailsSection`,
  `artifact.locationSection`, `artifact.{automationId,schedule,timezone,nextRun}`,
  `artifact.{loading,notFound,loadingImage}`,
  `artifact.{noFileChanges,noDiff,diffUnavailable,directoryUnsupported,badge}`,
  `artifact.closeTab` (vars: `title`), `artifact.closeTabTitle`,
  `artifact.downloadFile` (vars: `name`), `artifact.previewTitle` (vars: `path`)
  — consumed by `ArtifactPanel.tsx` and `DocxPreview.tsx`.
- `common.rightPanel` — `App.tsx` drawer `DrawerTitle` (sr-only) and
  `ArtifactPanel.tsx` panel/tablist `aria-label`.
- `files.previewFailed`, `files.previewAttachmentFailed` — `App.tsx`
  `formatError` fallbacks for the preview toasts (EN/ZH in
  `files-messages.ts`, zh-TW inline in `i18n-zh-tw.ts`).
- `dialog.close` — `ui/dialog.tsx`: the `DialogContent` sr-only close label
  now defaults to the catalog value while keeping the existing `closeLabel`
  prop override, and the `DialogFooter` close button uses it.
- `breadcrumb.label`, `breadcrumb.more` — `ui/breadcrumb.tsx`.
- `at.previousTab`, `at.nextTab` — `AtMentionPanel.tsx`.
- `composer.removeTag` (vars: `name`), `composer.removeImage` —
  `ChatEditor.tsx` (`TopComposerTag` gains `useI18n`; the main editor already
  has it).
- `diff.fileDiff` — `messages/tools/DiffView.tsx` (gains `useI18n`).

Reused existing keys:

- `common.loading` — `ui/spinner.tsx` aria-label. Spinner renders in
  `StandaloneAuth` **outside** the `I18nProvider`, where the default context
  returns the raw key; the component keeps the English literal when the
  lookup returns the key itself.
- `common.download` — ArtifactPanel download `title`.
- `attachment.loadingPreview`, `attachment.loadingFile` — ArtifactPanel
  HTML/Markdown/file preview loading states (existing translated keys).
- `workflow.title` — ChatEditor workflow chips (4 sites) and AddMenu
  workflow menu items (2 sites).
- `scheduledTasks.prompt` — ArtifactPanel scheduled-task "Prompt" section
  title. The adjacent `Cron` label stays literal (technical term, consistent
  with `scheduledTasks.cron` = "Cron 表达式").

### B2. Export renderer size budget

The export renderer bundles the whole i18n table, so the new keys grow it:
the sweep tree measured **2,169,180 injected JS bytes** (+4,034 over the
recorded 2,165,146 baseline). Following the single-source convention in
`packages/web-templates/src/export-html/build.mjs`,
`MEASURED_DOCUMENT_RUNTIME_BYTES` moved to that measurement with the cause
commented. Merging main through `245d03863f1` (model-defaults settings rows,
sidebar-entry toggles, generated-ui revisions) re-measured the merged tree
at **2,169,496** (+316); merging again through `c1a4b414294`
(keyboard-aware mobile dialogs #18706, Responses/Gemini multimodal
#18523/#18522) re-measured at **2,169,654** (+158). After the spinner key
and the 24 localized protocol-value keys across three locales, the merged
tree measures **2,172,195** (+2,541). The constant follows the latest
measurement; the derived warning/ceiling are 2,172,908 / 2,173,908.

### B3. Local-time display for artifact timestamps

The detail panel previously rendered the daemon's raw ISO 8601 UTC strings
verbatim (`2026-08-13T06:13:59.048Z`) — the only surface in the app that did
not format timestamps. Created/Updated and the automation snapshot's
`nextRunAt` now render in the viewer's local time through the existing
`formatTimestamp` helper (same house format as message timestamps), while
the raw ISO string stays available as the value's hover `title` for precise
cross-checking. An unparseable value falls back to the raw string. The
`Field` primitive gains an optional `title` prop; `metadataField` gains a
`timestamp` flag used only by `nextRunAt`.

### B4. Localized protocol values and the spinner's stable English name

The verification round found two consistency gaps. The detail panel mixed
Chinese labels with raw daemon identifiers (`类型 link`,
`存储 external_url`, `状态 available`, `来源 tool`), and the spinner's
English accessible name had moved from the pre-existing `Loading` to the
shared `common.loading` value `Loading...`, while the no-provider fallback
still returned `Loading`. Closed protocol sets (`kind`, `storage`, `source`,
`status`) now resolve through `artifact.value.<group>.<value>` catalog keys;
unknown protocol values pass through verbatim. The English values are the
original protocol tokens, so rendered English is byte-identical to before.
The spinner reads a dedicated `spinner.label` key whose English value is
`Loading`, restoring the pre-existing name both inside and outside the
provider; a test pins the two mounts to the same value. The parity guard
asserts invariance explicitly for protocol tokens and acronyms that
deliberately stay identical across locales (HTML, Markdown, PDF, Word,
Excel, PowerPoint, CSV) rather than requiring a different translation.

### C. Files affected

- `packages/web-shell/client/i18n.tsx` (EN keys)
- `packages/web-shell/client/i18n-zh-cn.ts` (ZH keys + 11 value changes)
- `packages/web-shell/client/i18n-zh-tw.ts` (TW keys + 7 value changes)
- `packages/web-shell/client/i18n.test.ts` (content pins + parity)
- `packages/web-shell/client/App.tsx`
- `packages/web-shell/client/components/artifacts/ArtifactPanel.tsx`
- `packages/web-shell/client/components/artifacts/DocxPreview.tsx`
- `packages/web-shell/client/components/artifacts/files-messages.ts`
- `packages/web-shell/client/components/ChatEditor.tsx`
- `packages/web-shell/client/components/composer/AddMenu.tsx`
- `packages/web-shell/client/components/AtMentionPanel.tsx`
- `packages/web-shell/client/components/messages/tools/DiffView.tsx`
- `packages/web-shell/client/components/ui/dialog.tsx`
- `packages/web-shell/client/components/ui/spinner.tsx`
- `packages/web-shell/client/components/ui/breadcrumb.tsx`
- Component tests next to the changed sources.
- `packages/web-shell/client/e2e/web-shell.artifact-detail-i18n.spec.ts` (new
  real-browser guard: artifact detail panel copy in `en` and `zh-CN` against
  the mock daemon).
- `packages/web-templates/src/export-html/build.mjs` (measured constant +
  comment).

## Design decisions and rationale

1. **Reuse over new keys** where an existing key carries the same string.
   New keys follow the existing per-surface namespaces.
2. **EN copy stays byte-identical.** The sweep only adds Chinese values and
   wires existing EN strings through `t()`.
3. **zh-TW ships with the sweep** because main's zh-TW is a full standalone
   catalog; adding keys only to zh-CN would create the same gap for zh-TW
   users. Values follow the variant's conventions and pass the
   simplified-only-glyph guard.
4. **Out-of-provider guard only where a real consumer exists** (Spinner in
   StandaloneAuth). Dialog/breadcrumb consumers render inside the provider.
5. **Export document deferred** rather than silently half-localized.

## Constraints

- `ru` keeps the partial-catalog fallback; no ru translations are added.
- No new dependencies; no changes to the language resolution chain.

## Validation plan

- Unit: `i18n.test.ts` content pins for the fixed values in both variants,
  parity for every new key (EN + zh-CN + zh-TW present and distinct, zh-TW
  glyph guard, ru EN fallback); component tests render the changed surfaces
  under `I18nProvider language="zh-CN"` and assert the Chinese copy, plus EN
  unchanged where pinned.
- `npm run build && npm run typecheck`, focused vitest runs for every changed
  test file, the full web-shell suite, lint/format on the diff.
- Real-browser sanity: the new e2e guard renders the artifact detail panel
  in `en` and `zh-CN` against the mock daemon.

## Acceptance criteria

- All ledger surfaces render Chinese under `zh-CN` and `zh-TW`; EN output
  unchanged.
- New pins fail if a Chinese value silently falls back to EN.
- Build, typecheck, focused tests, lint, and format pass.

## Open questions / follow-ups

- Localize the managed session export document (needs a language-policy
  decision).
- Language detection gaps (`zh-HK`/`zh-MO` browser tags) and the partial `ru`
  catalog remain separate improvement directions.
- Review follow-ups (triage on this PR, non-blocking): convert the
  `Breadcrumb` primitives to `forwardRef` per the Web Shell primitive
  convention (pre-existing, untouched here); the `Spinner` out-of-provider
  sentinel compares against the catalog key echoed by the default context,
  not against the EN value, so a future EN copy change cannot misroute the
  fallback — kept as is.
