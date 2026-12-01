# Web Shell Usage & Time Panel

[English](2026-11-30-web-shell-usage-and-time-panel.md) | [简体中文](2026-11-30-web-shell-usage-and-time-panel.zh-CN.md)

Status: implemented in this change.

## Problem

The Web Shell session panel that was titled "Token Usage" did not show where a session's time went. `/stats` shows API time against tool time, but the panel did not. Users had to leave the panel to answer "is this session slow because of the model or because of tools?".

The panel itself had also grown by accretion:

- The overview mixed two token figures with two model-health figures in a 2×2 grid, with no clear lead.
- Model share was drawn twice: a stacked bar and a share bar on every model card.
- Every model card repeated six timing figures, a speed spread, token details and a share bar. A session with several models became a long column of dense cards.
- The input, cache, output and reasoning split sat behind a hover tooltip.
- "By agent" and "Tools" were collapsed sections at the bottom. The tool list was sorted by call count, not by cost.

## Goals

- Show API time against tool time without any expanding.
- Organize the panel around three questions: how many tokens, where did the time go, and how well did the models run.
- Show each figure once, and keep the resting state calm.
- Lose no information the panel showed before.
- Preserve existing stats fields. Add optional timing fields for tool calls whose overlap is measured.

## Non-goals

- Changing `/stats` in the Web Shell or the TUI. Its Performance section still adds the time of tools that wrap nested runs; see Follow-up.
- Wall-clock attribution (what share of the session's elapsed time each part took).
- Per-agent time. The stats snapshot has none.

## Design

The panel is renamed "Usage & Time" (zh-CN "用量与耗时") and has two parts: headline figures on top, and five collapsible boards below, each its own card, ordered Tokens, Time, Models, Tools and Speed trend. The figures answer the common questions without a click; the boards hold the detail.

Every board is a `<details>` element. Tokens starts open and the others start collapsed, until the user changes that. Tokens and Time show their composition bars, and the collapsed Time header labels both shares. Models shows the model count and the request outcome, Tools shows total and unsuccessful calls, and Speed trend shows the number of timed requests. Several boards can be open at once, and the open set is remembered in `localStorage`. Tokens and Time each show a legend and ranked rows when open. Each ranked row shows a name, a gray caption, a value, a percentage and a thin share bar.

### Hero

The hero is a grid of figure tiles: total tokens (full width), cache hit rate, API plus attributed tool time, output speed, and average first-token time. The panel labels the time figure "Attributed time" when part of the tool time cannot be assigned. Output speed uses the session-wide rate across timed requests; it and the first-token figure are omitted when no request was timed. The refresh button and the "Updated" time sit above them.

The session success rate is not a headline figure. The Models board summary states the request outcome, and each model's row carries its own success count and level icon.

### Tokens

- The board summary is the token bar; the open board starts with the session's total input. The bar splits the session's tokens into cache hits, uncached input and output. The legend gives each count, the cache rate and reasoning.
- A "By model / By agent" toggle switches the rows. It is shown only when the snapshot carries per-agent sources. It is a two-button `aria-pressed` group, like the speed/first-token toggle in the trend.
- Model rows show the model's cache rate as the caption. Agent rows show the agent type when it differs from the name. Main Agent comes first and is derived as before: session totals minus every source, normalized and floored at zero.
- Opening a row shows its input (with cache rate), cached count, output and reasoning. Rows are `<details>` elements, so they work with the keyboard and need no tooltip.

### Time

- The bar splits attributed time into API and tools.
  - API time is the sum of every model's `api.totalLatencyMs`.
  - Ordinary tools contribute their recorded call duration, including any wait for approval, minus prompt hook and AUTO classifier time already recorded as API latency. Calls that wrap nested runs contribute the non-overlapping part of their measured execution.
- The board summary is the time bar; the open board starts with the total.
- The rows rank model requests and tools together by duration, so the single largest cost is always first. Model rows keep their model color and a round swatch. Tool rows use a neutral color and a square swatch.
- Tool rows show their call count and highlight unsuccessful calls, including cancellations. Opening a tool row shows the wire name, average recorded call duration and successes.
- The five longest rows show first. A "Show N more · duration" button reveals the rest.
- "Excluded tool time" shows known overlap and unallocated time separately. Expanding it shows each affected tool's call count, unsuccessful calls and average recorded call duration. A note explains that tool durations include time spent waiting for approval.

### Models

- One row per model, with the success count (`38/38`) and a level icon in the header.
- The timing grid shows output speed, first token, generation and average latency, under the same rules as before. It shows only what the daemon reports.
- Failure kinds stay visible whenever there are failures.

### Tools

- Tools are ranked by call count. Each row shows the average recorded duration, total and unsuccessful calls, and share of all calls. The Time board ranks the same tools by duration.
- Shown only when the daemon reports per-tool details.

### Speed trend

- The summary shows all timed requests. The existing speed-over-time chart and each model's speed spread use retained samples.
- The body is rendered only while the board is open, because the chart measures its own width.
- Shown only when the daemon reports timing samples or recent failures.

### How nested tool time is attributed

The optional `tools.byName[*].timing` fields describe measured parts of a tool call. `attributedMs` is measured time outside overlap. `overlapMs` is the portion also recorded for nested tools or API requests. The remaining wrapper time, including outer approval waits and hooks, stays unallocated. The raw duration and call counts are retained for diagnostics.

- A foreground external agent contributes the time spent running the external executor. The surrounding agent hooks and approval wait stay unallocated. Any prompt hook requests are still counted by the API metrics.
- A native `agent`, `workflow` or `advisor` call can include model requests and tool calls that appear independently. Without measured overlap, its wrapper duration stays visible as unallocated. The API and tool rows still include any independently recorded work.
- The shared scheduler and legacy ACP Code Mode paths subtract the union of recorded child tool and prompt hook API intervals within the parent `exec` execution window. The shared scheduler leaves any remaining nested `PostToolBatch` hook time unallocated. An `exec` call without child tool calls contributes its full measured execution window.
- Prompt hooks and AUTO classifier requests can overlap a tool's raw duration, including for tools nested in `exec`. The Time board counts the overlap under API. A permission notification hook can outlast its tool, so only the part inside the tool call counts as overlap. Session replay restores classifier metrics with the owning call and turn. Deleting a native subagent's launch turn also removes its classifier metrics, including those of its descendants. The saved metrics omit the classifier reply and provider error text.

### Why the denominator is API plus tools

The percentages use API time plus attributed tool time as 100%. The two displayed shares are rounded together to one decimal place and sum to 100% when the denominator is positive. Parallel tools and subagents can push the sum above the elapsed time, which also includes periods spent waiting for the user.

The open Time board shows "11m 30s total" when all measured time is assigned, or "11m 30s attributed" when it is accompanied by unallocated tool time.

## Legacy daemons

- Without per-call overlap timing, legacy wrapper durations are shown as unallocated and ordinary tools keep their recorded durations. The historical `task` name follows the `agent` rules and keeps its original name in the details.
- Without `tools.byName`, the daemon's aggregate tool duration is shown as unallocated and the ranked rows list only models.
- Without `sources`, the By model / By agent toggle is not shown.
- Without timing samples, the speed disclosure is not shown.
- An older daemon's generation-window speed rule applies unchanged.

## What moved

| Before                                           | After                                              |
| ------------------------------------------------ | -------------------------------------------------- |
| Overview input with cache, output with reasoning | Cache hit figure; Tokens board bar and legend      |
| Overview success rate                            | Models board summary; per-model successes inside   |
| Overview session output speed and first token    | Hero figures; per-model values in the Models board |
| Speed trend section                              | Speed trend board                                  |
| Model share bar and legend                       | Token rows (By model)                              |
| Model card timing grid                           | Model performance rows                             |
| Model card speed spread                          | Speed trend board                                  |
| Model card failure kinds                         | Model performance rows, only when present          |
| Model card input/output, reasoning tooltip       | Token row details                                  |
| By agent section                                 | Token rows (By agent)                              |
| Tools section (calls, success rate, average)     | Tools board; Time rows and excluded tool details   |
| "No tool calls yet" message                      | Removed; the tool share reads 0                    |
| —                                                | API vs tool time bar (new)                         |

The session-wide success rate percentage was dropped on purpose: a failure is worth acting on only when you know which model failed. The Models board summary still says how many requests failed.

## Constraints and risks

- An open panel tab restored from saved layout keeps the title it was saved with until it is opened again. This already applies to a language switch.
- The name and the open-panel label change, so tests and e2e selectors that used "Token Usage" and "Session token usage" are updated in this change.

## Validation

- Unit tests (`TokenUsagePanel.test.tsx`) cover:
  - the hero figures, the board order, summaries and remembered open state, the token split, model and agent rows, and the legacy normalization cases;
  - the time ranking, measured and unallocated wrapper time, missing per-tool details, zero time, complementary legend shares and the "show more" button;
  - the timing grid, success levels, colors, the Tools board and the lazily rendered Speed trend board;
  - the unchanged polling, error and session-mismatch behavior.
- The Playwright smoke spec (`web-shell.token-usage.spec.ts`) checks the visible input total, attributed tool time, excluded tool details, and the approval note. It also checks color consistency between sections, contrast, focus rings and horizontal overflow at 1200 px, 390 px and the minimum panel width, in English and Chinese and in light and dark themes.

## Acceptance criteria

- Opening the panel shows total tokens, cache hit rate, time, output speed and first-token time as figures, the token detail in the open Tokens board, and the API vs tool time split as a bar on the collapsed Time board, with nothing clicked.
- The tool share includes measured external executor time and measured `exec` execution time after subtracting child overlap. The panel labels partial totals and shows overlap and unallocated time for each affected tool on demand. When the attributed total is positive, the displayed API and tool percentages add up to 100%.
- Every figure from the old panel is reachable, except the session-wide success rate percentage.
- The panel fits the minimum panel width without horizontal overflow.

## Follow-up

- Align `/stats` Performance (Web Shell and TUI) with the same attribution.
