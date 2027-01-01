# Managed Agent Skill `allowedTools`

[English](2026-12-04-managed-skill-allowed-tools.md) | [简体中文](2026-12-04-managed-skill-allowed-tools.zh-CN.md)

Status: implemented for PR 2 / Issue #19157 (locally verified across Core, Hosted Harness, WebShell generated types, and focused Java tests; full CI gates pending).

## Problem and baseline behavior

Local Qwen Code Skills declare optional `allowedTools` rules in `SKILL.md` frontmatter (for example `Bash(git status)`). When invoked locally, `applySkillAllowedTools` registers session-scoped allow rules so matching calls to already-available tools run without repeated confirmation, with project-level Skills gated on explicit folder trust.

In Managed Agent today:

1. `parseManagedSkillContent` rejects both `allowedTools` and `allowed-tools` with `Managed Skill field <key> is unsupported.`, causing extension/Skill package imports, Runtime Skill snapshots, and `defaultSkillPins` Agent initialization to fail before Turn 1.
2. `ManagedPackageSkill`, `managedSkillCatalogEntry`, and `HostedSkillCatalog` drop permission declarations, and Hosted Skills only return instruction text.
3. The Hosted surface has no folder-trust signal, `ma_extension_package` does not store the publisher actor identity, and there is no control-plane permission policy SPI or durable Skill activation record.

## Goals and scope boundaries

### In scope (PR 2 / Issue #19157)

- Support `allowedTools` (YAML string array) in published Managed extension/Skill packages (standalone Skill imports, multi-Skill extension archives, external `source-imports` / `defaultSkillPins`, and Runtime Skill snapshots).
- Align `allowed-tools` with the local Qwen Code daemon: ignore `allowed-tools` without error and without granting any permissions (`docs/users/features/skills.md`).
- Establish the reusable extension permission foundation shared with follow-up Issues #19164 (MCP `trust`) and #19165 (extension subagent `approvalMode`):
  - Persist immutable `publisher_actor_id` and extensible `permission_declarations_json` on `ma_extension_package` (in place in `V1__managed_schema.sql`).
  - Introduce the pluggable `ManagedExtensionPermissionPolicy` SPI in `managed-agent-server` `contracts` with a default fail-closed `@ConditionalOnMissingBean` implementation backed by `ManagedAgentProperties.Extensions`.
- Enable the reserved `skill_activation` durable domain (`MANAGED_SESSION_ENABLED_DOMAINS` + `MANAGED_SESSION_ENVELOPE_DOMAINS`) to bind activated Skill grants to the Session and exact published Skill revision (`extensionId`, `packageRevision`, `packageDigest`).
- Re-verify active grants against current policy on cold reconnect, extension configuration changes, and new Turns; preserve only grants still authorized by policy and drop revoked grants.
- Surface refused grants (`{ rule, reason }` attached to the Skill entry, plus the Skill name in `skill` tool results) in package preview/inspection, Skill tool results, and `GET /v1/agents/sessions/{sessionId}/resources` (plus its WebShell query twin).
- Negotiate the `skill-allowed-tools/1` Hosted Harness capability.

### Out of scope

- Static `AgentDefinition.skills` and unversioned inline Session-create `skills` (remain instruction-only).
- Public REST CRUD endpoints (`GET/PUT .../skill-policy`), `ma_workspace` policy JSON columns, and WebShell policy-editing UI (can be layered onto `ManagedExtensionPermissionPolicy` later without changing runtime protocols).
- Skill `hooks`, `paths`, `arguments`, `args-file`, non-`inherit` `model` overrides, and interactive approval requests on the `skill` tool itself (`HOSTED_SKILL_APPROVAL_REFUSAL` remains intact).
- MCP `description`/`discoveryTimeoutMs`/`trust` (#19164) and extension subagent `approvalMode` (#19165) runtime implementations (handled in separate PRs reusing this foundation).

## Rule syntax and validation split

Both sides validate at their own trust boundaries using shared bounds:

- **Skill package compile & import (`packages/core` / Hosted package preparation / Runtime Skill source)**:
  - `parseManagedSkillContent` parses `allowedTools` via `parseManagedSkillAllowedTools` (array of strings) and ignores `allowed-tools`.
  - Structural & syntactic checks enforced at compile time:
    - Array of trimmed, non-empty, control-character-free, unique strings (an empty array `[]` normalizes to omitted).
    - At most 32 rules per Skill, at most 512 UTF-8 bytes per rule, and at most 8192 UTF-8 bytes of compact JSON per Skill.
    - Each rule must parse cleanly via Core `parseRule(rule)` (`!parsed.invalid`; e.g., rejects unbalanced parentheses).
  - Syntactically valid local rules outside Hosted `permission-rules/1` (such as file-path specifiers `Edit(src/**)` or custom predicates) are **accepted at import** so local Skills do not block Agent initialization, and are explicitly refused at policy evaluation with `rule_unsupported`.
- **Policy evaluation & runtime enforcement (`packages/managed-agent-server` + Hosted Harness)**:
  - Only portable rules accepted by `HostedPermissionRules.validRule` / `managed-permission-rules.ts` (`permission-rules/1`: tool names/aliases, `mcp__*`, Shell/Monitor command globs, `WebFetch(domain:...)`) are eligible for auto-approval.
  - Non-portable rules are never granted and are always reported as `refusedGrants` with `reason = "rule_unsupported"`.
  - Policy configuration rules (`skill-grant-allowed-rules` / `skill-grant-denied-rules`) are strictly validated against `HostedPermissionRules` (plus `"*"` for the allow list) at startup.

## Security model: publisher authorization and `ManagedExtensionPermissionPolicy`

Hosted Skills have no folder-trust signal, so every Hosted Skill grant is **default-deny (fail-closed)** and gated on control-plane policy rather than `SkillLevel`.

### Publisher provenance (`ma_extension_package`)

Add two nullable columns in `V1__managed_schema.sql`:

- `publisher_actor_id VARCHAR(36) NULL`: raw actor identity recorded on every package publication (`publish`, `importPackage`, `importSource`, Runtime Skill snapshot import). Legacy/null rows fail closed as unauthorized.
- `permission_declarations_json LONGTEXT NULL`: versioned JSON (`{"schemaVersion":1,"skills":{"<qualifiedSkillName>":["Bash(git status)"]}}`) captured at preparation/publication and extensible for follow-up MCP/subagent declarations.

### SPI and default configuration

`ManagedExtensionPermissionPolicy` in `packages/managed-agent-server/contracts`:

- `boolean isSkillAllowedToolsEnabled()` — shared gate queried by both capability checks and policy evaluation (defaults to `false`).
- `String version(String tenantId, String workspaceId)` — stable fingerprint that changes when workspace policy changes.
- `SkillGrantDecision evaluateSkillAllowedTools(Context context, Pin pin, Publisher publisher, String skillName, List<String> requestedRules)` — returns `policyVersion`, `permittedRules`, and `refusedGrants` (`{ rule, reason }`).

Closed refusal reason vocabulary:

| Reason                   | Meaning                                                                                                                                                        |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `policy_disabled`        | Deployment switch `skill-allowed-tools-enabled` is off or workspace policy disables Skill grants.                                                              |
| `publisher_unauthorized` | Publisher actor or external `ManagedExtensionSource` provider is not authorized by policy, or the actor no longer holds Workspace `OPERATOR` / `OWNER` access. |
| `rule_unsupported`       | Rule is syntactically valid locally but outside Hosted `permission-rules/1` (e.g., file-path specifier).                                                       |
| `dangerous_rule_refused` | Rule is refused under wildcard `*` (all shell/monitor rules plus `Agent`, `Skill`, and `Exec` require explicit allowlist entries).                             |
| `rule_not_permitted`     | Portable rule is denied by policy or omitted from the policy allowlist.                                                                                        |

Default `@ConditionalOnMissingBean` implementation reads `ManagedAgentProperties.Extensions` (following the exact empty / exact / `*` convention of `allowed-actors`):

- `qwen.managed-agent.extensions.skill-allowed-tools-enabled` (default `false`)
- `qwen.managed-agent.extensions.skill-grant-allowed-actors` (default empty; exact actor IDs or `*`; always re-verifies current `WorkspaceAccess >= OPERATOR` for the publisher on the target Workspace)
- `qwen.managed-agent.extensions.skill-grant-allowed-sources` (default empty; exact `ManagedExtensionSource.id()` or `*`, authoritative for `source_json`-bound packages)
- `qwen.managed-agent.extensions.skill-grant-allowed-rules` (default empty; exact `permission-rules/1` rules or `*` for non-shell, non-dangerous rules; shell, monitor, `Agent`, `Skill`, and `Exec` rules always require explicit entries)
- `qwen.managed-agent.extensions.skill-grant-denied-rules` (default empty; exact `permission-rules/1` rules; takes precedence over `allowed-rules`)

Embedding products replace `ManagedExtensionPermissionPolicy` with a custom Spring Bean backed by their own workspace policy store without modifying core execution or Harness protocols.

## Runtime attachment, precedence, and activation lifecycle

### Where grants attach

Skill grants **never** mutate `ma_session.permission_rules_json` or `approvalRevision`. Instead, the Hosted Harness keeps an independent session-scoped **active Skill grants** layer derived from:

`committed skill_activation entries ∩ active extensionBundle package pins ∩ current control-plane skillGrantAuthorization`

### Precedence (highest to lowest)

1. **Tool availability & execution boundaries**: `toolProfile` advertised tools, extension-agent `allowedToolNames`, `disallowedTools`, and Plan Mode read-only restrictions. Skill grants are strictly additive auto-approval and never expose unavailable or disallowed tools.
2. **`PreToolUse` Hook `deny` / `block` / `stop`** (and `updatedInput` mutation evaluated on final inputs).
3. **Session `permissionRules.deny`** (and Workspace policy `deny`) — overrides Skill grants even in `yolo` mode.
4. **Explicit confirmation requirements (`humanOnly`)**: `ask_user_question`, Plan Mode `exit_plan_mode`, `PreToolUse` Hook `ask`, and Session `permissionRules.ask` — never waived by Skill grants.
5. **Session `permissionRules.allow`**.
6. **Active policy-authorized Skill `allowedTools` grants** — evaluated via `evaluateHostedPermissionRules` (`PermissionManager` with `getShellExecutionSandbox: () => true`, preserving conservative compound Shell command splitting). In `auto` mode, rules matching Core `isDangerousAllowRule` (bare `Bash`, interpreter wildcards like `Bash(python *)`, `Agent`, `Skill`) are excluded so they cannot bypass the `auto` classifier.
7. **Approval mode defaults** (`PREAPPROVED_TOOLS`, `auto-edit`, `yolo`) and the **`auto` classifier**.
8. **Durable human approval `Action`**.

### Sequential invocation ordering & pure-Skill batch

Hosted Skills already run exclusively in pure-Skill batches (`HOSTED_SKILL_BATCH_REFUSAL` rejects mixed batches):

- Before the Skill is invoked, its rules are inactive; `git status` follows normal approval.
- When the model calls `skill({ skill })` or the user triggers `/<skill>`, validation and `PreToolUse` Hooks run first (PreToolUse `ask` still returns `HOSTED_SKILL_APPROVAL_REFUSAL`).
- Before committing the Skill `tool_result`, the Harness commits an idempotent `skill_activation` domain record containing the Skill's revision pin, `promptId`, `callId`, `policyVersion` (diagnostic/audit metadata only — runtime enforcement always re-intersects committed activations with live `permittedRules` from `/skill-grants:query`), `requestedRules`, `grantedRules`, and `refusedGrants`.
- Subsequent tool batches observe the committed grants; matching calls (e.g., `git status`) auto-approve, while non-matching calls (`git push`) and partially matching compound commands (`git status && rm -rf /`) follow normal approval.

## Durability, revision binding, and reconnect re-verification

### `skill_activation` domain

Enable `skill_activation` in `MANAGED_SESSION_ENABLED_DOMAINS` and `MANAGED_SESSION_ENVELOPE_DOMAINS` using `commitDomainRecord` (`managed-skill_activation`, `formatVersion: 1`):

```json
{
  "kind": "hosted-skill-activations",
  "formatVersion": 1,
  "activations": [
    {
      "skillName": "review-status:review-status",
      "extensionId": "ext_...",
      "packageRevision": 1,
      "packageDigest": "<64-hex>",
      "promptId": "<uuid>",
      "callId": "<call-id>",
      "policyVersion": "...",
      "requestedRules": ["Bash(git status)"],
      "grantedRules": ["Bash(git status)"],
      "refusedGrants": []
    }
  ]
}
```

`JdbcManagedExtensionRecordStore` projects the latest `skill_activation` head into `ma_session_record` (`domain = 'skill_activation', record_id = 'latest'`) and retains its `ma_resource_ref` so journal compaction never collects the active grant state.

### Writer-authenticated policy query (`/skill-grants:query`)

Add an internal writer-authenticated endpoint alongside `/approval:query`:

- `POST /internal/managed-session-store/v1/sessions/{sessionId}/skill-grants:query`
- Verifies writer lease/generation via `AuthorizeLifecycleRequest`.
- Deduplicates the requested package pins (or falls back to the Session's active `config_install` bundle pins), looks up each pin's `publisher_actor_id`, `source_json`, and `permission_declarations_json` from `ma_extension_package` in the Session's `(tenant, workspace)` scope (falling back to the active bundle's verified `contributionsRef` for pre-compiled direct publishes), and evaluates declared Skill `allowedTools` through `ManagedExtensionPermissionPolicy`.
- Returns `{ policyVersion, skills: [{ skillName, extensionId, packageRevision, packageDigest, permittedRules, refusedGrants }] }`.

### Reconnect, upgrade, and isolation guarantees

- **Cold reconnect / suspension resume / new Turn**: Harness restores `authority.domainRecord('skill_activation')` and refreshes `/skill-grants:query`. Active grants are intersected with both the active `extensionBundle` pins and the fresh `permittedRules`. Revoked rules are immediately dropped.
- **Extension upgrade or uninstall**: When `config_install` advances to a new `packageRevision` / `packageDigest` or removes the extension, old `skill_activation` entries no longer match the active pin and become inactive; the new revision must be invoked explicitly.
- **Crash recovery**: `hosted-runtime-recovery.ts` reads any already-committed `skill_activation` entry for `promptId:callId` deterministically so recovery never mints unrecorded grants.
- **Session isolation**: Separate Sessions have isolated journals and `skill_activation` heads; delegated child Sessions do not inherit parent Skill grants.

## User-visible refusal diagnostics

Refused grants carry `{ rule, reason }` under each Skill entry (alongside the Skill's `name` / `extensionId` / `packageRevision`) and are exposed through existing read and execution surfaces:

1. **Import preview & package inspection**: `POST .../extensions/imports/preview` and `GET .../extensions/{id}/packages/{rev}/inspection` include each Skill's declared `allowedTools` and policy-evaluated `refusedGrants`.
2. **Skill invocation result**: When a Skill has refused grants, the `skill` `tool_result` includes a concise refusal summary naming the Skill, each refused rule, and its reason code.
3. **Session resources read model**: `GET /v1/agents/sessions/{sessionId}/resources` (and `POST /api/agent/web-shell/v1/session-resources/query`) projects each Skill's `allowedTools`, live `activeGrants`, and `refusedGrants` by combining the committed `skill_activation` head with live `ManagedExtensionPermissionPolicy` evaluation (accurate even while the Session is suspended).

## Capability negotiation and compatibility

- Advertise `skill-allowed-tools/1` in `hosted-harness-contract.ts` and `HarnessFeature.SKILL_ALLOWED_TOOLS` (requiring `SESSION_EXTENSIONS`).
- Older Harnesses without `skill-allowed-tools/1` reject `allowedTools` at package preparation and are refused (`409 unsupported_feature`) if an already-published package with `allowedTools` is selected during Session creation or extension apply while `skill-allowed-tools-enabled` is active.
- `V1__managed_schema.sql` is edited in place per repository first-release schema policy (no V2 migration).

## Validation plan and acceptance criteria

1. **Baseline**: Confirm local `qwen` CLI accepts `allowedTools: ["Bash(git status)"]` while ignoring `allowed-tools`, and Hosted preparation previously rejected `allowedTools`.
2. **Core & CLI unit tests**:
   - `parseManagedSkillContent`, `compileManagedExtensionPackage`, `prepareManagedPackageImport`, `ManagedRuntimeSkillSources`: valid `allowedTools`, ignored `allowed-tools`, malformed syntax rejection, non-portable local rules accepted for policy refusal.
   - `HostedSkillCatalog`, `HostedWorkspaceToolTurn`, `HostedRuntimeRecovery`, `hosted-harness-session`: before-invocation approval, after-invocation auto-approval for `Bash(git status)`, normal approval outside the rule and for compound commands, precedence over/under `disallowedTools`, `permissionRules.deny`, `permissionRules.ask`, `PreToolUse` deny/ask, `ask_user_question`, Plan Mode, and `auto` mode dangerous rules.
   - Reconnect/cold open with tightened policy drops revoked rules while keeping still-authorized ones; package revision change invalidates old grants; separate Sessions remain isolated.
3. **Java unit/H2 & contract tests** (within the module's 10-minute local budget):
   - `ManagedExtensionPermissionPolicy` default implementation and custom policy Bean tests.
   - `JdbcExtensionPackageRepository` / `ManagedExtensionPackageService` publisher persistence and preview/inspection `refusedGrants`.
   - `ManagedSessionStoreController` `/skill-grants:query` authorization & evaluation, `JdbcManagedExtensionRecordStore` `skill_activation` projection, and `ManagedSessionResourcesService` active/refused grant projection.
   - `ManagedSchemaTest`, `ManagedAgentApiContractTest`, `SurfaceRegistryGateTest`, and `checkstyle:check`.
4. **Acceptance criteria**:
   - An authorized `review-status` Skill with `allowedTools: ["Bash(git status)"]` imports, activates, and auto-approves `git status` after invocation while enforcing normal approval before invocation and outside the rule.
   - Unauthorized publishers or disallowed rules cannot grant auto-approval, and users can identify the Skill and refused rule in preview/inspection, tool results, and Session resources.
   - Reconnecting to the same Session and revision preserves only grants still authorized by policy; separate Sessions and changed revisions do not inherit grants.
   - Tool availability, `disallowedTools`, explicit confirmations, and deny rules always outrank Skill grants.

## Open questions

None blocking PR 2. Follow-up PRs will extend `ManagedExtensionPermissionPolicy` and `permission_declarations_json` for MCP `trust` (#19164) and extension subagent `approvalMode` (#19165), and optionally add a SQL-backed policy management UI/API if self-service workspace policy editing is needed later.
