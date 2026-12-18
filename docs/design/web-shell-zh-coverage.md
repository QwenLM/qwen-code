# Web Shell Chinese Coverage Sweep

[English](web-shell-zh-coverage.md) | [简体中文](web-shell-zh-coverage.zh-CN.md)

Status: implemented in this change (2026-11-30), based on `origin/main`
`baf5cefce09`. An earlier implementation on the `x1` base `5248472ff66` is
preserved on the local branch `feat/web-shell-zh-coverage-x1-base`; this
version ports the sweep to main's split per-language catalogs and extends it
to `zh-TW`.

## Problem statement

The Web Shell UI ships five languages (`en`, `zh-CN`, `zh-TW`, `ru`, `ar` —
Arabic and RTL support landed on main through #17437 while this change was
in review). An audit found user-visible surfaces that still render English
when the UI language is `zh-CN` (and, for the same keys, `zh-TW`):

1. Components with hardcoded English JSX text, `aria-label`, `title`, or
   template-literal attributes that never call `t()`.
2. Catalog entries whose Chinese value was left identical to the English
   copy, or missing entirely (falling back to EN at lookup time).

## Current state (audit method and results)

The audit ran against `baf5cefce09` with three probes:

- **Catalog key diff**: evaluated the EN table (`i18n.tsx`) against each
  shipped standalone catalog (`i18n-zh-cn.ts` and `i18n-zh-tw.ts`). Unlike
  the x1 monolith, main's catalogs do not spread EN, so missing entries are
  real:
  - At base `baf5cefce09`, `zh-CN` was missing 3 EN keys
    (`sidebar.gitCloneJobGone`,
    `channels.editor.field.github.prCommentWatch` and its `.description`),
    had 74 keys with identical EN/ZH values, and 86 ZH string values
    containing no CJK characters (catching case-only fall-throughs such as
    `workflow.metric.tokens` EN "tokens" / ZH "Tokens").
  - Diffing EN's full key set against `zh-TW` on the merged `a1903ea1e4f`
    tree measures **130** pre-existing EN keys absent from `i18n-zh-tw.ts`
    (unchanged from the earlier `2d52a618f92` measurement; primarily
    `hooks.*` 38, `changeOverview.*` 15, `mcpApp.*` 12, `sidebar.*` 11,
    `branchPicker.*` 10, `tasks.*` 8, `channels.*` 8, `send.*` 7, `pdf.*` 7).
    `zh-CN` has zero missing keys on the same tree. `zh-TW` is therefore a
    mostly-complete standalone catalog with a standing backlog, not a
    100%-complete one. This PR ships complete `zh-TW` parity for every new
    key it introduces and fixes the 7 matching value gaps from the zh-CN
    sweep (it already translated the clone-job, PR-comment-watch, and
    voice-chat copy); completing the 130 pre-existing `zh-TW` backlog keys
    is queued as a follow-up alongside `ru`.
  - Going forward, the audit method diffs EN's key set against **each**
    shipped catalog (not only `zh-CN`) before triaging candidates.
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
- **Language-neutral glyphs and the `mermaid` brand**: `mermaid.label` is
  the diagram library's name, and `mermaid.viewCode` / `viewDiagram` /
  `zoomIn` / `zoomOut` / `zoomReset` are symbol-only button glyphs (`</>`,
  `⊞`, `+`, `−`, `↺`) that carry no words to translate. The prose keys in
  the same namespace (`mermaid.rendering`, `mermaid.errorLabel`) are
  translated.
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
  EN for `ru`, pinned by a test. The `ar` catalog added by #17437 follows the
  same rule for this change's new keys: no Arabic translations are added, and
  main's Arabic parity guards are scoped to their own key lists, so they do
  not cover these keys.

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
| `workflow.metric.tokens`                                  | Token                                                                                                                                          |
| `tasks.detail.tokenCount`                                 | Token 数                                                                                                                                       |
| `goals.budget.tokens`                                     | Token 数                                                                                                                                       |

zh-TW (`i18n-zh-tw.ts`) — 1 missing entry added, 6 values fixed, using the
variant's own conventions (`智慧體`, `Token 數`, `Token`, `無代理`/`無沙箱`):
`goals.budget.tokens` (added), `about.noProxy`, `about.noSandbox`,
`workflow.history.agents`, `workflow.metric.agents`, `workflow.metric.tokens`
(`Token` — unit suffix rendered directly after a numeral in
`WorkflowExecutionView`, matching zh-CN so it reads `1.2k Token` rather than
`1.2k Token 數`), `tasks.detail.tokenCount`. The clone-job, PR-comment-watch,
and voice-chat copy was already translated in zh-TW and is untouched.

In `workflow-mode-messages.ts` (composer-only), `ZH.label` and `ZH_TW.label`
are updated from `'Workflow 模式'` to `'工作流模式'` so that the visible
button text (`工作流`) is a substring of the control's accessible name
(`工作流模式`) across the chip, switch, and both composer menu layouts
(matching EN `'Workflow'` inside `'Workflow mode'`).

The `prCommentWatch` wording follows the sibling fields' established terms
(`prWatchEvents` = "PR 状态监视事件", `deliverToBoundSessions` = "投递到 PR
绑定会话"). The existing `goals.budget.tokens` full-string pin in
`i18n.test.ts` encoded the untranslated zh-CN value "Tokens"; it is updated
to the new translation, keeping the pin's purpose (a wrong or missing
translation still reds). The sibling budget rows (轮数 / 活跃时长) and the ru
value (Токены) were already translated, so the EN fall-through was the
outlier.

### B. Hardcoded component strings wired to `t()`

71 new catalog keys added to EN (`i18n.tsx`), zh-CN (`i18n-zh-cn.ts`), and
zh-TW (`i18n-zh-tw.ts`) — 42 UI-string keys (40 in the main tables + 2
`files.*` keys) and 29 protocol-value keys (`artifact.value.*`, §B4):

- `artifact.detailTitle`, `artifact.automationSnapshot`,
  `artifact.field.{type,storage,status,source,size,created,updated,tool,toolCall}`,
  `artifact.descriptionSection`, `artifact.detailsSection`,
  `artifact.locationSection`, `artifact.{automationId,schedule,timezone,nextRun}`,
  `artifact.{loading,notFound,loadingImage}`,
  `artifact.{noFileChanges,noDiff,diffUnavailable,directoryUnsupported,badge}`,
  `artifact.closeTab` (vars: `title`), `artifact.closeTabTitle`,
  `artifact.downloadFile` (vars: `name`), `artifact.previewTitle` (vars: `path`)
  — consumed by `ArtifactPanel.tsx` and `DocxPreview.tsx`. In
  `RenderedHtmlPreview`, the preview body cache (`artifactUtils.ts`) is keyed
  only on the raw HTML content and wrapped with the localized `title` in
  `useMemo`, so switching UI language updates the iframe titles without
  blanking the preview or refetching megabyte-scale export renderer assets.
- `common.rightPanel` — `App.tsx` drawer `DrawerTitle` (sr-only), `App.tsx`
  fullscreen surface `aria-label`, and `ArtifactPanel.tsx` panel/tablist
  `aria-label`.
- `spinner.label` — `ui/spinner.tsx` `aria-label` (EN `Loading`, zh-CN
  `加载中...`, zh-TW `載入中…`). Spinner renders in `StandaloneAuth`
  **outside** the `I18nProvider`, where the default context echoes the raw
  key; the component checks `label === 'spinner.label'` and keeps `Loading`,
  so the English accessible name is identical inside and outside the provider
  (§B4).
- `files.previewFailed`, `files.previewAttachmentFailed` — `App.tsx` and
  `ChatPane.tsx` `formatError` / `reportError` fallbacks for the preview
  toasts (EN/ZH in `files-messages.ts`, zh-TW inline in `i18n-zh-tw.ts`).
- `dialog.close` — `ui/dialog.tsx`: the `DialogContent` sr-only close label
  now defaults to the catalog value while keeping the existing `closeLabel`
  prop override, and the `DialogFooter` close button uses it.
- `breadcrumb.label`, `breadcrumb.more` — `ui/breadcrumb.tsx`.
- `at.previousTab`, `at.nextTab` — `AtMentionPanel.tsx`.
- `composer.removeTag` (vars: `name`), `composer.removeImage` —
  `ChatEditor.tsx` (`TopComposerTag` gains `useI18n`; the main editor already
  has it) and `useComposerCore.ts` (inline CodeMirror `ComposerTagWidget`
  remove button, refreshed on language switch via a dedicated state field and
  included in `ComposerTagWidget.eq`).
- `diff.fileDiff` — `messages/tools/DiffView.tsx` (gains `useI18n`).

Reused existing keys:

- `common.download` — ArtifactPanel download `title`.
- `attachment.loadingPreview`, `attachment.loadingFile` — ArtifactPanel
  HTML/Markdown/file preview loading states (existing translated keys).
- `workflow.title` — ChatEditor workflow chips (4 sites) and AddMenu
  workflow menu items (2 sites).
- `scheduledTasks.prompt` — ArtifactPanel scheduled-task "Prompt" section
  title. The adjacent `Cron` label stays literal (technical term, consistent
  with `scheduledTasks.cron` = "Cron 表达式").

### B2. Export renderer size budget

The export renderer bundles the whole i18n table, so the new keys grow it.
The sweep adds **71** catalog keys across EN, zh-CN, and zh-TW (42 UI-string
keys — 40 in the main tables including `spinner.label` plus 2 `files.*`
keys — and **29** `artifact.value.*` protocol-value keys: 19 kind + 4
storage + 3 source + 3 status) plus 11 zh-CN and 7 zh-TW value fixes. None
of its component code reaches the document entry beyond the inlined
catalog, and it adds no CSS.

Measured with full `npm run build` runs (a `web-templates`-only build
consumes a stale `packages/web-shell/dist/transcript.js` and under-reports):

| main merged   | base build | this PR merged | delta  | component CSS        |
| ------------- | ---------- | -------------- | ------ | -------------------- |
| `a1903ea1e4f` | 2,222,432  | 2,228,352      | +5,920 | 1,928,350 both sides |
| `e0c2dafde0a` | —          | **2,185,419**  | —      | 1,930,296            |

The base figure comes from a separate worktree checked out at that commit
with its own install, so the +5,920 is a same-environment A/B rather than a
difference against a recorded constant. Main's recorded `2,222,055` at the
time was measured earlier at `deed9f31837`, 377 bytes below its own tip.

The second row is lower because main landed a `__QWEN_HTML_EXPORT__`
compile-time define that lets the document bundle drop enhanced tables
(`Markdown.tsx`), shrinking it by roughly 43 KB — more than this sweep
adds. **This PR therefore does not touch
`packages/web-templates/src/export-html/build.mjs` at all**: main's
`MEASURED_DOCUMENT_RUNTIME_BYTES = 2_234_476` (derived warning/ceiling
`2,235,189` / `2,236,189`, +713 / +1,713 house margins) already covers the
merged tree, and the gate passes unchanged. Lowering main's ratchet to this
PR's measurement would be an unrelated budget change, so it is left alone.

### B3. Local-time display for artifact timestamps

The detail panel previously rendered the daemon's raw ISO 8601 UTC strings
verbatim (`2026-08-13T06:13:59.048Z`) — the only surface in the app that did
not format timestamps. Record timestamps (`Created` / `Updated`) now render
in the viewer's local time with the **full date always included**
(`yyyy-MM-dd HH:mm:ss`, never truncated to bare `HH:mm:ss` on the current day
because touch devices cannot hover), keeping the raw ISO string as the hover
`title`. For automation snapshots, `nextRunAt` sits next to the snapshot's
`timezone` row: it formats in `metadata.timezone` via `Intl.DateTimeFormat`
when that IANA timezone is valid so both rows agree regardless of the
viewer's local zone, and appends an explicit `UTC±HH:MM` offset to local
time when `metadata.timezone` is absent or invalid. An unparseable value
falls back to the raw string. Chat timestamps' `formatTimestamp` same-day
branch is untouched. The `Field` primitive gains an optional `title` prop;
`metadataField` gains `timestamp` and `timeZone` arguments used only by
`nextRunAt`.

### B4. Localized protocol values and the spinner's stable English name

The verification and review rounds found two consistency gaps. The detail
panel mixed Chinese labels with raw daemon identifiers (`类型 link`,
`存储 external_url`, `状态 available`, `来源 tool`), and the spinner's
English accessible name had moved from the pre-existing `Loading` to the
shared `common.loading` value `Loading...`, while the no-provider fallback
still returned `Loading`. Closed protocol sets (`kind`: 19 entries covering
both `artifactKindLabel` outputs and lowercase `image`/`video`/`audio` for
unlisted extensions; `storage`: 4; `source`: 3, with `hook` translated to
`钩子` / `掛鉤`; `status`: 3 — **29** `artifact.value.*` keys per locale)
now resolve through `artifact.value.<group>.<value>` catalog keys; unknown
protocol values pass through verbatim. In zh-TW, `artifact.value.kind.file`
uses `檔案` (matching `files.title`) while `Document` keeps `文件`, so the
two remain distinct. The English values are the original protocol tokens, so
rendered English is byte-identical to before. The spinner reads a dedicated
`spinner.label` key whose English value is `Loading`, restoring the
pre-existing name both inside and outside the provider; a test pins the two
mounts to the same value. The parity guard asserts invariance explicitly for
protocol tokens and acronyms that deliberately stay identical across locales
(HTML, Markdown, PDF, Word, Excel, PowerPoint, CSV) rather than requiring a
different translation.

### C. Files affected

- `packages/web-shell/client/i18n.tsx` (71 EN keys; 2 in `files-messages.ts`)
- `packages/web-shell/client/i18n-zh-cn.ts` (ZH keys + 11 value changes)
- `packages/web-shell/client/i18n-zh-tw.ts` (TW keys + 7 value changes)
- `packages/web-shell/client/i18n.test.ts` (content pins + parity)
- `packages/web-shell/client/App.tsx`
- `packages/web-shell/client/components/ChatPane.tsx`
- `packages/web-shell/client/components/artifacts/ArtifactPanel.tsx`
- `packages/web-shell/client/components/artifacts/artifactUtils.ts`
- `packages/web-shell/client/components/artifacts/DocxPreview.tsx`
- `packages/web-shell/client/components/artifacts/files-messages.ts`
- `packages/web-shell/client/components/ChatEditor.tsx`
- `packages/web-shell/client/hooks/useComposerCore.ts`
- `packages/web-shell/client/components/workflow-mode-messages.ts`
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

## Design decisions and rationale

1. **Reuse over new keys** where an existing key carries the same string.
   New keys follow the existing per-surface namespaces.
2. **EN copy stays byte-identical.** The sweep only adds Chinese values and
   wires existing EN strings through `t()`.
3. **zh-TW parity for all touched keys**: main's zh-TW is a standalone
   catalog (currently 130 pre-existing EN keys behind EN); adding keys only
   to zh-CN would widen that gap for zh-TW users. Values follow the variant's
   conventions (`檔案` for file, `文件` for Document, `掛鉤` for hook, etc.)
   and pass the simplified-only-glyph guard.
4. **Out-of-provider guard only where a real consumer exists** (Spinner in
   StandaloneAuth). Dialog/breadcrumb consumers render inside the provider.
5. **Export document deferred** rather than silently half-localized.

## Constraints

- `ru` and `ar` keep the partial-catalog fallback for this change's new keys;
  no ru or Arabic translations are added.
- No new dependencies; no changes to the language resolution chain.

## Validation plan

- Unit: `i18n.test.ts` content pins for the fixed values in both variants,
  parity for all 71 new keys (EN + zh-CN + zh-TW present and distinct except
  the 7 invariant acronyms, zh-TW glyph guard, ru EN fallback); component
  tests render the changed surfaces under `I18nProvider language="zh-CN"` and
  assert the Chinese copy, field label→value pairs, language-switch preview
  cache reuse, same-day/timezone timestamps, inline tag remove-label refresh,
  and EN unchanged where pinned.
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
- Complete the **130 pre-existing `zh-TW` backlog keys** (hooks 38,
  changeOverview 15, mcpApp 12, sidebar 11, branchPicker 10, tasks 8,
  channels 8, send 7, pdf 7, etc.) alongside the partial `ru` catalog and
  language detection gaps (`zh-HK`/`zh-MO` browser tags).
- Review follow-ups (triage on this PR, non-blocking): convert the
  `Breadcrumb` primitives to `forwardRef` per the Web Shell primitive
  convention (pre-existing, untouched here); the `Spinner` out-of-provider
  sentinel compares against the catalog key echoed by the default context
  (`'spinner.label'`), not against the EN value, so a future EN copy change
  cannot misroute the fallback — kept as is.
