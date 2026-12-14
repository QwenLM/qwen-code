# Managed Agent Extension `skillStates` Defaults

[English](2026-12-14-managed-extension-skill-states.md) | [简体中文](2026-12-14-managed-extension-skill-states.zh-CN.md)

Status: implemented for Issue #19277 (verified with `npm run build`, `npm run typecheck`, ESLint/Oxlint/Prettier, and targeted Core/CLI unit tests).

## Problem and baseline behavior

Native Qwen extension manifests (`qwen-extension.json`) support an optional `skillStates: Record<string, boolean>` map that declares whether each bundled Skill is enabled by default (`docs/design/extension-resource-state.md`). The local Qwen Code daemon parses `skillStates` via `parseSkillStates` (normalizing keys with `trim().toLowerCase()`, validating names with `validateSkillName`, requiring boolean values, and using safe own-property lookups), matches against each Skill's authored `SKILL.md` name, and hides default-off Skills from both model invocation and direct user invocation unless overridden.

In Managed Agent today:

1. `compileManagedExtensionPackage` (`packages/core/src/extension/managed-package.ts`) neither validates nor applies `config['skillStates']`, so every compiled Skill is projected into `contributions.skills`.
2. `extensionSkillCatalog` (`packages/cli/src/serve/hosted-harness-session/configuration-routes.ts`) loads every Skill in `contributions.skills` into `HostedSkillCatalog`, exposing default-off Skills to model `<available_skills>` prompts, the `skill` tool `enum`, direct user `/name` invocations, and `validationError` checks.
3. Control-plane read models (`ManagedSessionResourcesService`, `ManagedSkillCatalogService`, and `ManagedSkillGrantAuthorizer`) read `contributions.skills` / `inspection.skills` directly, so default-off Skills also leak into WebShell `/` autocomplete, Session resource diagnostics, and `allowedTools` permission extraction.

## Goals and scope boundaries

### In scope

- **Shared `skillStates` validation and resolution (`packages/core/src/extension/skill-states.ts`)**:
  - Extract `parseSkillStates` from `extensionManager.ts` into a shared helper alongside `resolveSkillDefaultEnabled` so the local daemon and Managed package compiler enforce identical parsing, normalization (`trim().toLowerCase()`), `validateSkillName` validation, strict boolean value checks, and own-property lookups (`Object.hasOwn`, handling prototype-named Skills such as `__proto__` and `constructor`).
- **Native-manifest scoping and compile-time filtering (`packages/core/src/extension/managed-package.ts`)**:
  - Keep `skillStates` scoped to native `qwen-extension.json` manifests (ignoring `skillStates` in non-native manifest conversion paths so `gemini-extension.json`, `.claude-plugin/plugin.json`, `.qoder-plugin/plugin.json`, and `plugin.json` match daemon behavior).
  - Validate `config['skillStates']` when present and reject invalid shapes, keys, or non-boolean values with `ManagedPackageCompatibilityError`.
  - Allow valid keys in `skillStates` that do not match any discovered `SKILL.md` (matching daemon behavior).
  - Parse every discovered `SKILL.md` first via `parseManagedSkillContent`, enforce duplicate identity checks and the 256-Skill package catalog limit across all discovered Skills, and then match each Skill's authored `skill.name` (before `qualifySkillName`) against `skillStates`.
  - Omit Skills whose resolved default is `false` from `contributions.skills`. Retain Skills whose default is `true` or omitted, and preserve byte-identical output for manifests without `skillStates` or with `{}`.
  - Determine whether `manifest.components` includes `'skills'` from the discovered Skill count (`discoveredSkillNames.size > 0`) rather than the filtered active count (`contributions.skills.length`). This preserves exact `publishedManifest` equality for previously published packages whose Skills are all default-off (`managed-context-worker.ts` and `ManagedExtensionPackageService.inspection`) and avoids misclassifying an `mcp` + all-default-off-`skills` extension as an editable MCP-only package in WebShell.
- **Automatic downstream propagation without protocol changes**:
  - Because `contributions.skills` carries only default-enabled Skills, `HostedSkillCatalog` (model instructions, `skill` tool declaration, `/name` invocation parsing, and `validationError` enforcement), Session cold reload (`session-open.ts`), child extension Sessions, package preview/inspection (`managed-package-import.ts`), `ManagedSessionResourcesService`, `ManagedSkillCatalogService`, and `ManagedSkillGrantAuthorizer` all exclude default-off Skills consistently with zero Java, OpenAPI, database, or WebShell wire changes.
  - Because `prepareManagedExtensionPackage` keeps the original `qwen-extension.json` (including `skillStates`) and all `skills/*/SKILL.md` files intact inside `package.tar.gz`, future workspace- or session-level override support can recompile from the existing archive without republishing packages.

### Out of scope

- Workspace-level or Session-level `skillStates` overrides and override management APIs/UI (tracked separately).
- Retroactively rewriting `managed-extension-contributions` snapshots already committed to active Sessions before this change (re-applying extension configuration picks up the new compiler output).
- Exposing disabled Skills as separate diagnostic/inspection entries in OpenAPI or WebShell.
- Adding a separate `HarnessFeature` capability gate (default-off `skillStates` only narrows the active Skill catalog and introduces no new wire or privilege protocol).

## Design decisions, constraints, and risks

- **Compile-time filtering vs. carrying `defaultEnabled` in `contributions.skills`**: Filtering in `compileManagedExtensionPackage` keeps `contributions.skills` as the single source of truth across TypeScript and Java without cross-language deployment skew or storing unused Skill bodies in per-Session durable contributions (bounded at 2 MiB per package). Keeping `manifest.components` anchored on `discoveredSkillNames.size > 0` eliminates the backwards-compatibility risk for already-published all-disabled packages.
- **Rolling Worker upgrade during an in-flight `prepare`**: If a Runtime Worker prepares an extension with `skillStates: { ...: false }` on an older build, restarts onto the new build, and replays the same `prepare` `operationId`, `ManagedExtensionRuntime.prepare` detects the `contributions` change and fails closed with `Prepared extension package drifted.`, matching prior compiler updates (`allowedTools`, `maxTurns`).
- **Passive archive files**: Matching the local daemon, `skillStates: false` disables Skill discovery and invocation but does not delete `skills/<dir>/SKILL.md` from `package.tar.gz`.

## Validation plan and acceptance criteria

1. **Core package compilation & import unit tests** (`packages/core/src/extension/managed-package.test.ts`, `packages/core/src/extension/managed-package-import.test.ts`):
   - Manifest declaring `available: true`, `opt-in: false`, plus an unlisted `implicit` Skill projects only `available` and `implicit` into `contributions.skills` and `inspection.skills`.
   - Omitted `skillStates` and `{}` preserve existing default-enabled behavior.
   - Case/whitespace normalization (`" Opt-In ": false`), colon-containing authored names (`ns:opt-in`), prototype keys (`__proto__`, `constructor`), and `prepareManagedExtensionPackage` archive round-trips work identically to the daemon.
   - Packages where all Skills default to `false` produce empty `contributions.skills` while keeping `'skills'` in `manifest.components`.
   - Invalid `skillStates` (`null`, arrays, non-boolean values, invalid Skill names) throw `ManagedPackageCompatibilityError`; unused valid keys are ignored; duplicate Skill names and unsupported Skill frontmatter in default-off Skills are still rejected.
   - `allowedTools` on default-off Skills are omitted from `inspection.skills`.
2. **Hosted Session apply & reload tests** (`packages/cli/src/serve/hosted-harness-session.skill-states.test.ts`):
   - Applying an extension with `available: true`, `opt-in: false`, and an unlisted `implicit` Skill exposes `available` and `implicit` while excluding `opt-in` from model tool declarations, `<available_skills>` instructions, model `skill` tool execution, and direct user `/name` invocation.
   - Reloading the Session from durable storage preserves the exact same availability and refusal behavior for both model and direct user invocation.
3. **Verification gates**:
   - `npm run build`, `npm run typecheck`, `npm run lint`, and targeted vitest suites in `packages/core` and `packages/cli`.
