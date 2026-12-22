# Build-Time Manifest for Bundled Skills

[English](2026-12-22-bundled-skills-manifest.md) | [简体中文](2026-12-22-bundled-skills-manifest.zh-CN.md)

Status: Implemented in PR #21717 (Part of #21701)

Date: 2026-12-22

## Problem

The repository ships 16 bundled skills under `packages/core/src/skills/bundled/`
totaling about 667 KB of Markdown. Previously, every cold bundled-skill
discovery scanned the directory, read every full `SKILL.md` file, split and
YAML-parsed its frontmatter, and validated the configuration—even when the
session never invoked a bundled skill. The metadata required for listing is
less than 1% of the shipped body size.

## Goals and Non-Goals

Goals:

- Pre-parse bundled skill metadata during build/bundling so runtime cold
  discovery does not read all bundled `SKILL.md` bodies or parse YAML.
- Preserve all existing semantics: safe mode, precedence
  (`project > user > extension > bundled`), dynamic/extension skills,
  `getBundledGeneratedUiSkillsDir()`, directory-scan fallback, parse errors,
  and directory-scan visibility rules (including missing `SKILL.md` files).
- Load a bundled skill's full body only when that skill is actually invoked,
  read, or referenced during session history restore.
- Keep build-time and runtime parsing aligned and pinned by parity tests.

Non-goals:

- Changing model catalogs, converters, daemon polling, or web-shell behavior.
- Capturing whole-CLI startup acceptance metrics (ready-to-type, first-request,
  process-tree CPU, and RSS) in this slice; those remain tracked by #21701.
- Writing generated manifest files into the source tree.

## Manifest Contract and Build-Time Generation

The build writes `bundled-skills-manifest.json` beside the copied runtime
bundled directory in two outputs:

- `packages/core/dist/src/skills/bundled/bundled-skills-manifest.json` via
  `scripts/copy_files.js`
- `dist/bundled/bundled-skills-manifest.json` via
  `scripts/copy_bundle_assets.js`

The manifest is small (roughly 6.6 KiB for the shipped set) and contains:

```json
{
  "version": 1,
  "skills": [
    {
      "dirName": "code-review",
      "relativeFilePath": "code-review/SKILL.md",
      "name": "...",
      "description": "...",
      "allowedTools": ["..."],
      "model": "...",
      "hooks": {},
      "userInvocable": true,
      "argumentHint": "...",
      "whenToUse": "...",
      "paths": ["..."],
      "priority": 10,
      "warnings": ["Skill body is empty"]
    }
  ],
  "parseErrors": [
    {
      "relativeFilePath": "broken/SKILL.md",
      "message": "Failed to parse skill file: ...",
      "code": "PARSE_ERROR"
    }
  ]
}
```

Generation rules:

- Entries are sorted deterministically by directory name and store only
  relative paths; the runtime binds absolute `filePath` and `skillRoot` under
  the actual installation directory.
- `scripts/copy_bundle_assets.js` implements a self-contained frontmatter
  parser mirroring `SkillManager.parseSkillContent` and
  `packages/core/src/skills/skill-manager.ts` validation. Because build scripts
  may run before compiled TypeScript exists, the mirror is intentionally local
  and held in sync by parity tests.
- Validation warnings such as an empty skill body are carried in `warnings`.
- Hook values that fall outside the strict manifest schema are normalized or
  omitted at generation time (unknown `shell` values normalize to the runtime's
  `bash` behavior; non-finite `timeout`, non-string metadata, non-string
  header/env entries, and invalid matcher/URL/command hooks are dropped) so
  one malformed hook cannot invalidate the whole manifest.
- Temporary installer remnants (`.backup-<pid>-<timestamp>`,
  `.installing-<pid>-<timestamp>`) are skipped; symlinked skill directories are
  followed when resolving `SKILL.md`.
- `DESIGN.md` files and retired `browser-use` / `computer-use` directories are
  excluded from copied runtime skill outputs just as before.

## Runtime Discovery, Validation, and Fallback

`SkillManager.loadSkillsFromDir(dir, 'bundled', ...)` first attempts
`tryLoadBundledSkillsFromManifest`:

1. Observe the manifest path for the session-scoped workspace discovery cache
   before reading it, then read `bundled-skills-manifest.json`.
2. Strictly validate the manifest: version must equal `1`; every entry must
   have a safe single-segment `dirName`, matching `relativeFilePath`
   (`<dirName>/SKILL.md`), valid skill name, non-blank description, valid
   optional fields (`allowedTools`, `model`, `hooks`, boolean flags, `paths`,
   finite `priority`), no duplicate `dirName`, and valid error codes/paths.
3. For each manifest entry, observe and `fs.access(..., R_OK)` its `SKILL.md` path.
   Missing files (`ENOENT`) are silently skipped like directory discovery;
   unreadable files or other access errors record a `FILE_ERROR` in
   `parseErrors`, notify `onDiscoveryError`, and skip the entry so completeness
   flags match directory scanning.
4. Replay manifest `parseErrors` with runtime-bound paths, log entry `warnings`,
   and materialize `SkillConfig` objects without reading bodies or parsing YAML.

When the manifest is absent, malformed, version-mismatched, or structurally
invalid, discovery falls back seamlessly to the original directory scan. In
development mode (running from TypeScript source without a generated manifest),
directory scanning is always used.

Installed content integrity trade-off: manifest discovery intentionally never
reads `SKILL.md` content, so a present, readable file whose content later
becomes unreadable or loses its frontmatter fence is still listed from the
manifest with clean discovery flags until a body read occurs; sync and async
loaders then throw a typed `SkillError` and record `parseErrors` (cleared after
successful recovery). If content keeps its frontmatter fence, lazy extraction
returns the body without YAML parsing, so edited frontmatter is not
re-validated against the manifest metadata (which stays authoritative until the
install is rebuilt). Directory-scan fallback parses content during discovery
and omits corrupt files there. This trade-off is required to preserve
zero-body-read cold discovery.

## Lazy Body Loading, Error Semantics, and Cache Isolation

Materialized bundled skills expose `body` through a lazy accessor backed by a
`WeakMap` state:

- Async loading (`ensureSkillBodyLoaded`, used by `loadSkill` /
  `loadSkillForRuntime`) reads the single `SKILL.md` file, extracts the trimmed
  body after the frontmatter fence without YAML parsing, deduplicates concurrent
  in-flight reads, and caches the concrete body string.
- Synchronous legacy readers invoke the lazy getter on first access and cache
  the concrete body. Successful loads clear any previously recorded
  `parseErrors` entry for that file.
- On read or parse failure, both sync and async paths throw a typed `SkillError`
  (`FILE_ERROR` or `PARSE_ERROR`) instead of returning an empty string, and
  report the failure via mutable `state.onLoadError`.
- `loadSkill` / `loadSkillForRuntime` propagate that `SkillError` for a matched
  skill instead of returning `null`, so `SkillTool` reports the load failure
  and never falls back to executing a same-named non-skill command; a genuine
  command-only lookup still executes normally.
- `SkillManager.listSkillsAtLevel` binds both success and error callbacks for
  the accessing manager onto every skills returned for the bundled level,
  including clones from the session-scoped workspace discovery cache.
- `cloneSkillConfig` drops creator callbacks so cached snapshots and cloned
  skills never retain or report to an earlier manager.
- If an async read is in flight when the body is overridden or read
  synchronously, the in-flight result does not overwrite the materialized body.

## Consumer Integration and Parity Boundaries

- `SkillTool.refreshSkills` handles a body read failure per loaded skill
  (logging and invalidating only that skill) so one damaged bundled file cannot
  clear the session's other available skills.
- `SkillTool.restoreLoadedSkillsFromHistory` computes expected skill outputs
  lazily on first history reference and skips unreadable skills, avoiding eager
  reads of all cached bundled bodies and preventing resume failure on damaged
  installs.
- `BundledSkillLoader` reads the skill body before applying side effects
  (`allowedTools` allow rules, hooks, workflow/tool activation) and returns an
  error message if the body cannot be loaded, so side effects are not leaked.
- Directory-scan parity invariants are pinned by tests covering all shipped
  skills, optional frontmatter fields, hook subfields and `onFailure` values,
  line endings/BOM, fallback YAML parsing, parse-error messages and paths,
  missing files, warning replay, and cache observation/invalidation.

## Compatibility, Constraints, and Risks

- No breaking changes: source-mode development falls back to directory scanning;
  synchronous legacy consumers remain compatible through lazy caching.
- Manifest validation failures fail closed to full directory scanning rather
  than exposing partial metadata.
- Build-time and runtime parsers must stay in sync. Any new `SKILL.md`
  frontmatter field, `HookEventName`, or `HookOnFailure` value must update
  `scripts/copy_bundle_assets.js`,
  `packages/core/src/skills/bundled-skills-manifest.ts`, and parity fixtures.
- Existence/readability validation performs one `fs.access(..., R_OK)` and cache
  observation per entry during manifest discovery; it never reads `SKILL.md`
  bodies. See the installed content integrity trade-off above for corrupt
  frontmatter handling.
- Whole-CLI startup acceptance metrics for #21701 are deferred and tracked in
  the parent issue rather than claimed by this slice.

## Validation Plan and Acceptance Criteria

- Manifest hit cold discovery reads only the manifest (plus per-entry existence
  checks), performs zero directory scans, zero `SKILL.md` body reads, and zero
  YAML parses.
- Loading all 16 shipped bundled skills on demand reads each file once with zero
  YAML parses and deep-equals full directory scanning field-for-field.
- Missing, corrupt, or version-mismatched manifests fall back to directory
  scanning with matching skills, warnings, and parse errors.
- Damaged installed skills surface typed `SkillError` failures and populate
  `parseErrors`; subsequent successful loads clear the recorded error.
- Session-scoped discovery cache invalidates on manifest rewrites (including
  corrupt-to-valid repair), observes manifest changes around reads, and
  attributes clone failures to the accessing manager.
- Bilingual build/runtime parity tests pass across all shipped and synthetic
  fixtures.

## Open Questions

- None for this slice. Follow-up work tracked under #21701 covers end-to-end
  cold-start acceptance metrics and broader startup optimizations.
