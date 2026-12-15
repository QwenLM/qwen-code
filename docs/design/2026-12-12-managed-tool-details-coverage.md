# Managed tool details for every recorded tool

[English](2026-12-12-managed-tool-details-coverage.md) | [简体中文](2026-12-12-managed-tool-details-coverage.zh-CN.md)

Status: Implemented (PR 3 of QwenLM/qwen-code#20045), 2026-12-12.

## Problem and current state

`POST /api/agent/web-shell/v1/tool-details/get` ([original design](2026-10-19-managed-inline-tool-details.md)) reads a settled tool call's saved arguments and result from private committed history, on demand, for an authorized Session/Workspace reader. It supports only `read_file` and `run_shell_command`. Every other recorded call returns `404 tool_details_not_found`, including Hosted MCP calls (recorded as `mcp_<32 hex>`), file writes and edits, web fetches, skills and child agents. A diagnostic consumer therefore cannot read a failed or denied MCP call's arguments or error text, even though they are stored durably.

The response also leaves several conditions implicit:

- `input: null` can mean the call was not found, its arguments exceeded the 4 KiB display budget, or its arguments were not an object.
- `output` joins recorded output and error text, so a consumer cannot tell an error from an output.
- A result the Harness recorded with its output omitted (`outputOmitted`, because it exceeded the durable Session limit), or truncated upstream (`outputTruncated`), looks like an ordinary result.
- Media parts of a result are dropped without notice.
- When the call has no recorded result (for example, a Turn interrupted mid-call), the reader keeps scanning older history after it has already found the call, until the 512-transaction or 8 MiB budget ends. A long Session can turn that into `413 tool_details_limit` even though the call itself was found.

## Goals and scope

### Goals

- Return bounded details for every recorded tool call, matched exactly as today by Session, Workspace, Turn prompt, call ID and recorded tool name.
- Return a separate bounded error preview alongside the existing combined `output`.
- Make unavailable, omitted and truncated data explicit with closed status fields.
- Return an answer as soon as the call is found instead of scanning further back.
- Keep authorization, cache headers, bounds and the ReadFile/Shell behavior unchanged.

### Out of scope

- Web Shell rendering. When this change landed, Managed cards loaded details only for ReadFile and Shell. Wiring generic and MCP cards to this read was a separate client change, since made in [Managed Web Shell cards for every recorded tool](2026-12-13-managed-web-shell-tool-details.md).
- Media, raw capture traversal, output artifacts and `resultDisplay` structures other than the existing version-1 Shell display.
- Readable MCP server or tool names. Item 1 of #20045 already exports them on tool spans; this route returns the recorded call name as stored.
- New indexes, schema changes, public event backfill and reconstructing pruned history.

## Design

### Tool coverage

Drop the `read_file` / `run_shell_command` allowlist. Any `tool_call` Item whose attributes carry a nonempty tool name and call ID is readable. Matching is unchanged: the committed assistant `functionCall` and `tool_result` `functionResponse` must have the same call ID and name, and the record's `daemonPromptId` must equal the Item's Turn prompt. Hosted MCP calls match by their recorded `mcp_<hash>` name because the Harness lifecycle feed takes the Item name and call ID from the same committed records.

### Input

- ReadFile and Shell keep their allowlisted scalar fields (`file_path`, `path`; `command`, `directory`, `timeout`).
- Every other tool returns the recorded argument object unchanged when its compact JSON is at most 4 KiB. Committed `functionCall.args` hold only the arguments the model or client sent; Harness routing data (MCP server ID, grants, operation IDs) is stored elsewhere and never appears in them.
- `inputStatus` states the outcome: `available` (input returned), `too_large` (the call was found but the display arguments exceed 4 KiB; `input` is `null`) or `unavailable` (no matching call with object arguments in the bounded history; `input` is `null`).

### Result

- `output` keeps its meaning for older clients: recorded output and error text joined, bounded to 8 KiB and 200 lines, `null` when no text is recorded.
- New `error` holds the recorded `response.error` text alone, bounded separately to 8 KiB and 200 lines, or `null`.
- `resultStatus` states the outcome: `available` (a matching result was found), `omitted` (a matching result was found but the Harness recorded `outputOmitted: true`; `output` and `error` carry only what was recorded, such as the omission notice) or `unavailable` (no matching result in the bounded history).
- `truncated` becomes true when the route shortened `output` or `error`, or when the recorded result reports upstream shortening (`previewTruncated`, `capture.previewTruncated` or `outputTruncated`).
- New `mediaOmitted` is true when the matching result carried `inlineData` or `fileData` parts, which this route never returns.
- Only these string and boolean fields are read from `response`. Other recorded fields, such as `runtimeError`, `capture` references and `manifestRef`, never leave the route.
- `shellResult` is unchanged.

### Scan

The reader walks committed journal transactions from the newest relevant one backwards, and a call is always committed before its result. Once the matching call has been seen, the reader finishes the current transaction, whose later lines can still hold the result, and stops. The Harness commits each call's result exactly once, so the first matching result the scan meets is the one returned. A call without a result now answers with `resultStatus: unavailable` instead of using up the budget. The 512-transaction and 8 MiB bounds, the digest checks, chunked and packed message reads, and the starting-point rules are unchanged. The route still answers `404 tool_details_not_found` when neither the call nor its result is found, and `413 tool_details_limit` when the budget runs out before the call is reached. An Item whose call is no longer in retained history therefore still uses the full bounded budget, as ReadFile and Shell Items already did; Hosted takes each Item's name and call ID from the committed records themselves, so a retained call always matches.

### Authorization

There is no change to authorization. The service requires a trusted actor and current Session visibility plus a Workspace read grant, rechecks both after the read, refuses Sessions without a Workspace or in `DELETING`, and responds with `Cache-Control: private, no-store`. The SQL lookup is scoped to the requested tenant, Session and Item, so an Item from another Session is not found. The reader uses only committed SQL history and resources, never a live Harness, so archived Sessions and Sessions restored or reattached after a Harness restart follow the same rules.

Widening the read to every tool applies the existing policy from the original design to more data: any authorized Session/Workspace reader may read bounded saved tool text, without a feature switch, and that text is not redacted automatically. A maintainer must confirm this before approval.

### Contract

Contract version `1.142.0` adds four fields to `WebShellToolDetails`, all present in every response:

| Field          | Type                                        | Meaning                                  |
| -------------- | ------------------------------------------- | ---------------------------------------- |
| `inputStatus`  | `available` \| `too_large` \| `unavailable` | Whether `input` holds the recorded input |
| `resultStatus` | `available` \| `omitted` \| `unavailable`   | Whether a matching result was recorded   |
| `error`        | string or `null`                            | Bounded recorded error text              |
| `mediaOmitted` | boolean                                     | The result's media parts were left out   |

Existing fields keep their names, types and meanings; the `input` and `truncated` descriptions are widened as described above. Web Shell types are regenerated from the contract. The Web Shell client reads `inputStatus`, `resultStatus` and `mediaOmitted` and shows them as notes ([Managed Web Shell cards for every recorded tool](2026-12-13-managed-web-shell-tool-details.md)); it does not read `error`.

## Files affected

- `JdbcManagedToolDetailsStore` (persistence): coverage, statuses, error preview, early stop.
- `ApiModels.WebShellToolDetails` (contracts): new fields.
- OpenAPI contract and regenerated `packages/web-shell/client/components/managed/generated/managed-agent-api.ts`.
- `packages/web-shell/client/e2e/web-shell.managed-progress.spec.ts`: its typed tool-details fixtures gain the new fields.
- `ManagedArtifactApiIntegrationTest` (H2, also run on MySQL by `ManagedToolDetailsMySqlIT`): new and updated cases.
- `packages/managed-agent-server/README.md`: the On-demand tool details section.

## Validation and acceptance

- A Hosted MCP call recorded as `mcp_<hash>` returns its arguments, output, `inputStatus: available` and `resultStatus: available`.
- A denied call recorded with `executionStatus: not_started` returns its error text in both `error` and `output`.
- A call without a recorded result returns `resultStatus: unavailable` and its input, without scanning older history: an oversized older journal row that used to cause `413` no longer does.
- Arguments over 4 KiB return `inputStatus: too_large`; an `outputOmitted` result returns `resultStatus: omitted`; an `outputTruncated` result sets `truncated`; media parts set `mediaOmitted`; private response fields do not appear.
- An Item requested under another readable Session in the same Workspace returns `404`. Missing actors, other tenants, revoked grants and `DELETING` Sessions keep their existing refusals.
- Existing ReadFile/Shell cases pass unchanged, apart from the new fields.
- `ManagedAgentApiContractTest` and `SurfaceRegistryGateTest` pass, responses validate against the contract, and the Web Shell typecheck passes after regeneration.

## Open questions

- Should Managed Web Shell generic and MCP cards load these details on expansion? Answered: yes, for every card that lacks them; see [Managed Web Shell cards for every recorded tool](2026-12-13-managed-web-shell-tool-details.md).
