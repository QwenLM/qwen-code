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
- Need no daemon or SDK change.

## Non-goals

- Changing `/stats` in the Web Shell or the TUI. Its Performance section still adds the time of tools that wrap nested runs; see Follow-up.
- Wall-clock attribution (what share of the session's elapsed time each part took).
- Per-agent time. The stats snapshot has none.

## Design

The panel is renamed "Usage & Time" (zh-CN "用量与耗时") and has a hero row and three sections, in this order: Tokens, Model performance, Time. Each section follows the same pattern: a title, one composition bar with a legend, then rows ranked by share. Each row shows a name, a gray caption, a value, a percentage and a thin share bar.

### Hero

Three figures, one per section: total tokens, output speed with the average first-token time as its caption, and total time (API plus tool time). Output speed is the session-wide rate across timed requests, as the old overview computed it, and is omitted when no request was timed. The refresh button and the "Updated" time sit above them.

The session success rate is not shown. Failures matter per model, so each model's row in Model performance carries its own success count and level icon.

### Tokens

- The bar splits the session's tokens into cache hits, uncached input and output. The legend gives each count, the cache rate and reasoning.
- A "By model / By agent" toggle switches the rows. It is shown only when the snapshot carries per-agent sources. It is a two-button `aria-pressed` group, like the speed/first-token toggle in the trend.
- Model rows show the model's cache rate as the caption. Agent rows show the agent type when it differs from the name. Main Agent comes first and is derived as before: session totals minus every source, normalized and floored at zero.
- Opening a row shows its input (with cache rate), cached count, output and reasoning. Rows are `<details>` elements, so they work with the keyboard and need no tooltip.

### Time

- The bar splits time into API and tools.
  - API time is the sum of every model's `api.totalLatencyMs`.
  - Tool time is the sum of `tools.byName[*].durationMs`, without the `agent`, `workflow` and `advisor` tools.
- The section header shows the total.
- The rows rank model requests and tools together by duration, so the single largest cost is always first. Model rows keep their model color and a round swatch. Tool rows use a neutral color and a square swatch.
- Tool rows show their call count, plus a warning-colored failure count when there are failures. Opening a tool row shows the wire name, average duration and successes.
- The five longest rows show first. A "Show N more · duration" button reveals the rest.
- When any of those three tools ran, a note gives their call count and duration and says why they are not added.

### Model performance

- One row per model, with the success count (`38/38`) and a level icon in the header.
- The timing grid shows output speed, first token, generation and average latency, under the same rules as before. It shows only what the daemon reports.
- Failure kinds stay visible whenever there are failures.
- A "Speed spread and trend" disclosure, closed by default, shows each model's speed spread and the existing trend chart.

### Why nested-run tools are excluded

Three facts hold in core telemetry:

- A subagent's model requests are recorded with its `subagent_name` and added to the model totals, so they are already in API time.
- A subagent's tool calls go through `CoreToolScheduler` with the parent session id, so they are already in tool time.
- The `agent` tool's own duration spans the whole subagent run.

Adding all three counts subagent work twice. In a session with 7m 30s of API time, 4m 00s of tool time and a 3m 20s subagent run, the tool share would read 49% instead of 35%. The same holds for two other tools:

- A foreground `workflow` call waits for its run, whose agents report their own requests and tool calls.
- `advisor` runs one forked model request, recorded under the `advisor` source.

`tool_call` is not excluded, because the scheduler runs and records the underlying tool itself. A tool that runs in the background returns quickly, so excluding it loses almost nothing.

### Why the denominator is API plus tools

The percentages use API time plus tool time as 100%, the same base as `/stats`. Session duration is not used, for two reasons:

- Parallel tool calls and subagents make the summed time exceed the elapsed time.
- Elapsed time includes time spent waiting for the user.

The header therefore says "11m 30s total" rather than a share of the session.

## Legacy daemons

- Without `tools.byName`, tool time falls back to `tools.totalDurationMs`, which still includes subagent runs. The time rows then list only models.
- Without `sources`, the By model / By agent toggle is not shown.
- Without timing samples, the speed disclosure is not shown.
- An older daemon's generation-window speed rule applies unchanged.

## What moved

| Before                                           | After                                                                 |
| ------------------------------------------------ | --------------------------------------------------------------------- |
| Overview input with cache, output with reasoning | Token bar and legend                                                  |
| Overview success rate                            | Removed; per-model successes in Model performance                     |
| Overview session output speed and first token    | Hero; per-model values in Model performance                           |
| Speed trend section                              | Inside "Speed spread and trend", closed by default                    |
| Model share bar and legend                       | Token rows (By model)                                                 |
| Model card timing grid                           | Model performance rows                                                |
| Model card speed spread                          | Inside "Speed spread and trend"                                       |
| Model card failure kinds                         | Model performance rows, only when present                             |
| Model card input/output, reasoning tooltip       | Token row details                                                     |
| By agent section                                 | Token rows (By agent)                                                 |
| Tools section (calls, success rate, average)     | Time rows: total, calls, failures; details show average and successes |
| "No tool calls yet" message                      | Removed; the tool share reads 0                                       |
| —                                                | API vs tool time bar (new)                                            |

The session-wide success rate was dropped on purpose: a failure is worth acting on only when you know which model failed, and the per-model counts show that.

## Constraints and risks

- An open panel tab restored from saved layout keeps the title it was saved with until it is opened again. This already applies to a language switch.
- The name and the open-panel label change, so tests and e2e selectors that used "Token Usage" and "Session token usage" are updated in this change.

## Validation

- Unit tests (`TokenUsagePanel.test.tsx`) cover:
  - the hero, the token split, model and agent rows, and the legacy normalization cases;
  - the time ranking, the subagent exclusion, missing per-tool details, zero time and the "show more" button;
  - the timing grid, success levels, colors and the speed disclosure;
  - the unchanged polling, error and session-mismatch behavior.
- The Playwright smoke spec (`web-shell.token-usage.spec.ts`) checks rendered values, color consistency between the sections, contrast, focus rings and no horizontal overflow. It runs at 1200 px and 390 px, in English and Chinese, and in light and dark themes, and at the minimum panel width.

## Acceptance criteria

- Opening the panel shows total tokens, output speed, total time and the API vs tool time split, with nothing expanded.
- The tool share leaves out the `agent`, `workflow` and `advisor` tools, and a note explains this when any of them ran.
- Each figure appears once. Every figure from the old panel is reachable, except the session-wide success rate.
- The panel fits the minimum panel width without horizontal overflow.

## Follow-up

- Align `/stats` Performance (Web Shell and TUI) with the same exclusion.
