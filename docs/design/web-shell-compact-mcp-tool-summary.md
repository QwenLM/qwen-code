# Compact MCP Tool Call Summary Rows

[English](web-shell-compact-mcp-tool-summary.md) | [简体中文](web-shell-compact-mcp-tool-summary.zh-CN.md)

Status: Implemented in `packages/web-shell` (frontend-first phase, Aone #90662162)

## Problem & Current State

In Web Shell transcripts, MCP tool calls currently fall through `TOOL_DISPLAY_NAMES` to their raw wire name (for example `mcp__browser__new_page` or `mcp__browser__evaluate_script`). Core's `DiscoveredMCPTool` also builds `title` as `${serverToolName} (${serverName} MCP Server): ${jsonArgs}`. Together this produces single-line headers that repeat the tool name, append the MCP server suffix, and expose raw JSON arguments such as full search URLs, timeouts, and multiline JavaScript.

Additionally, collapsed `ToolGroup` summary rows did not surface failure state for MCP tools, hid their expand chevron until hover (`opacity: 0`), and rendered generic terminal icons for `mcp__browser__*` calls.

## Goals

- Keep collapsed MCP tool-call rows concise, muted relative to assistant prose, and scannable across both live and historical sessions.
- Never guess business intent by regex-scraping JavaScript source, HTML, Markdown, or free-text tool output.
- Preserve the original wire tool name, redacted arguments, and recorded output inside the expanded `ToolExpandedCard`.
- Keep the status indicator and expand chevron visible and free of horizontal overflow in both wide and narrow (right-panel-open) layouts.

## Scope Boundaries

**In scope:**

- Structured MCP summary resolution (`P1` explicit fields, `P2` deterministic browser mappings, `P3` unified MCP fallback).
- Collapsed failure indicator and error tint for MCP summary rows.
- Muted expand chevrons for interactive summary and tool rows.
- Browser/globe icon for `mcp__browser__*` and `mcp__chrome-devtools__*` tool rows.
- Carrying MCP cancellation from the CLI through the Serve ACP emitter and SDK normalizer to Web Shell.
- Suppressing duplicated auto-generated `(server MCP Server): {...}` detail strings inside expanded cards.

**Out of scope:**

- Changing core tool execution, MCP server schemas, or redaction rules.
- Changing `McpApp` auto-expand / `display: none` preservation behavior or host remote-browser takeover cards.
- Changing `getToolDescription`, `getEmptyMcpToolTitleDescription`, `TOOL_DISPLAY_NAMES`, `ToolHeaderKind`, or built-in `Shell` collapsed failure summary behavior.
- Thinking row chevron behavior.

## Proposed Solution (Codex-Inspired Structured Sources)

Instead of parsing prose or scraping script text in the browser, `formatMcpToolSummary` derives summaries purely from persisted structured fields in strict priority order:

1. **P1 — Explicit semantic labels**: Read `args.title` or `args.description` (control-character sanitized and collapsed to one line). Failure and cancellation wrap the explicit phrase with localized status wording. This aligns with Codex's `arguments.title` convention for REPL/computer tools and is already ready if future MCP schemas supply `title`.
2. **P2 — Deterministic browser MCP actions (`mcp__browser__*` and `mcp__chrome-devtools__*`)**:
   - Open/navigation actions (`new_page`, `navigate_page`, `open_page`, `goto`): prefer structured `rawOutput.pageTitle` or `rawOutput.title` (object fields only; never regex-scraped from text), then fall back to `new URL(args.url).hostname` (stripping leading `www.`, accepting only `http:`/`https:`), then generic page wording.
   - Script execution (`evaluate_script`, `execute_script`, `run_script`): always render a generic script action without inspecting `args.function`.
   - Common browser actions (`click`, `fill`, `take_screenshot`, `take_snapshot`, `wait_for`, `close_page`, `list_pages`, `select_page`): render concise localized action phrases by phase (`running`, `completed`, `failed`, `cancelled`).
3. **P3 — Unified MCP fallback**: For other `mcp__<server>__<tool>` calls whose `title` is empty or auto-generated (`mcp__...`, JSON dump, or `tool (server MCP Server): ...`), render `Calling/Called/Failed/Cancelled <server>.<tool>` (recovering un-truncated names from the `MCP Server` title when available). Meaningful prose `tool.title` values (such as `Inspect check runs`) and `mcp__generated-ui__generated_ui_show` return `null` so existing rendering stays intact.

## UI, State, and Responsive Behavior

- **No double prefix**: `formatToolGroupSummary`, `SingleToolSummary`, and `formatSingleToolSummary` use `formatMcpToolSummary.text` directly because it already carries tense/phase wording.
- **Four phases**: Running keeps the shimmer animation; completed stays muted; failed renders `StatusIcon` (`iconError`) and error text color in both collapsed `ToolGroup` buttons and expanded `ToolLine` rows; cancelled renders muted cancelled wording.
- **Expanded card fidelity**: Expanding any MCP row keeps `ToolExpandedCard`'s `title` set to the original `displayName` (for example `mcp__browser__evaluate_script`) and displays `GenericToolDetails` (`Arguments` and `Result`) with existing daemon redaction intact. Auto-generated MCP title strings are omitted from `expandedCardDetail` to avoid duplication.
- **Long summaries in `ToolLine`**: `descExpandable` is disabled for MCP summary rows so summaries longer than 60 characters are never dropped from the header when expanded.
- **Cancellation**: Live execution and record replay mark cancelled MCP results with ACP `_meta.wasCancelled`. Replay reads the persisted `toolCallResult.status`. The SDK restores cancellation independently of prompt cancellation ordering and ignores tool-supplied status fields. Older wire events without the flag may still show a failure.
- **Summary limit**: Explicit labels and structured page titles show up to 120 characters. Expanded details retain the redacted payload.
- **Narrow panes & chevrons**: Both `.groupWrap` and `.chatSummary` constrain width. Only `.chatSummary` sets `overflow: hidden;`. `.chatSummaryInline .lineArg` uses `flex: 0 1 auto;`, and `.chatChevronRight` / `.lineChevronRight` use `opacity: 0.55` at rest (lifting to `1` on hover/focus/expanded) so the chevron hugs short text and stays visible during ellipsis truncation.

## Constraints & Risks

- **Compatibility risk**: Existing tests pin `getToolDescription`, `TOOL_DISPLAY_NAMES` drift against core, `Shell` collapsed failure summaries, and `McpApp` iframe preservation. Keeping the new helpers additive and gating collapsed failure display on `singleMcpSummary?.phase === 'failed'` isolates the blast radius.
- **Structured title availability**: Until the browser MCP server emits `args.title` or structured `rawOutput.pageTitle`, `new_page` displays the hostname (e.g. `so.m.jd.com`). This trades semantic richness for deterministic consistency across live and historical transcripts.

## Validation Plan & Acceptance Criteria

1. Continuous `new_page` (long query URL + `timeout`) and `evaluate_script` (multiline JS) calls display short single-line summaries across running, completed, failed, and cancelled states in both `zh-CN` and `en`, with no duplicated tool names, MCP server suffixes, raw JSON, query strings, or script bodies.
2. Clicking a summary row or chevron opens the full original tool name, redacted arguments, and result without duplicating the auto-generated `(browser MCP Server): {...}` title line; clicking again collapses back to the short summary.
3. Wide and narrow panes truncate long summaries with ellipsis while keeping status and expand chevrons visible and avoiding horizontal scrollbars; live and historical items share identical pure derivation.
4. `McpApp`, tool execution, redaction, and non-MCP tool behavior remain unchanged.

## Verification

- `packages/web-shell/client/i18n.tool-summary.test.ts` (EN/ZH parity for all `toolSummary.*` keys)
- `packages/web-shell/client/components/messages/toolFormatting.mcp-summary.test.ts`
- `packages/web-shell/client/components/messages/ToolGroup.mcp-summary.test.tsx`
- `packages/sdk-typescript/test/daemon-ui-transcript.test.ts`
- `packages/web-shell/client/components/messages/toolFormatting.drift.test.ts`
- `packages/web-shell/client/components/messages/ToolGroup.test.tsx`
- `packages/web-shell/client/components/messages/ToolApproval.test.tsx`
- `packages/web-shell/client/components/artifacts/TurnCallsPanel.test.tsx`
- `npm run build && npm run typecheck && npm run lint`
