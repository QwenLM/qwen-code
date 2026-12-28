# Diff-scoped production folder-shape guardrail

[English](2026-12-17-folder-shape-guardrail.md) | [简体中文](2026-12-17-folder-shape-guardrail.zh-CN.md)

## Status and scope

- Status: Implemented in advisory CI mode (`--strict` blocking opt-in available on the CLI). Full TypeScript CI runs `Check production folder shape` in `Lint & Static` immediately after `Check TypeScript file sizes` (after checkout and Node setup, before dependency installation) on `pull_request` runs only. Java-only changes skip this check.
- Date: 2026-12-17
- Scope: production `.ts` and `.tsx` sources under the shared `SOURCE_ROOTS` defined in `scripts/ts-file-size-ratchet.mjs` (`packages/core/src`, `packages/cli/src`, `packages/web-shell/client`, `packages/acp-bridge/src`, `packages/sdk-protocol/src`, `packages/sdk-typescript/src`, `packages/serve/src`, `packages/settings/src`, and `packages/channels/*/src`), reusing `isMeasuredProductionFile` for identical exclusions.

## Problem and current state

The existing file-size guard (`scripts/ts-file-size-ratchet.mjs`) prevents single production files from growing past 5,000 lines, but does not govern **directory breadth** or **flat prefix clustering**. When contributors split oversized modules or add new features without introducing focused subfolders, flat directories accumulate dozens or hundreds of sibling files sharing the same kebab-case prefix.

A baseline scan of the repository at `d05f710ba2e6` (`node scripts/check-folder-shape.mjs --report --json`, ~0.2 s) measured **4,885** production TS/TSX files across **283** directories:

- **30** directories exceed `SOFT_DIR_FILES = 40` production files (**26** exceed `HARD_DIR_FILES = 60`, **4** sit in the 41–60 band).
- **73** non-redundant kebab-case prefix families appear across those directories.

Largest flat directories at baseline:

| Directory                                       | Production files | Severity        |
| ----------------------------------------------- | ---------------: | --------------- |
| `packages/cli/src/serve/`                       |              350 | `HARD` (`> 60`) |
| `packages/core/src/utils/`                      |              172 | `HARD` (`> 60`) |
| `packages/core/src/services/`                   |              128 | `HARD` (`> 60`) |
| `packages/web-shell/client/components/managed/` |              121 | `HARD` (`> 60`) |
| `packages/web-shell/client/components/`         |              120 | `HARD` (`> 60`) |
| `packages/core/src/tools/`                      |              115 | `HARD` (`> 60`) |
| `packages/cli/src/serve/routes/`                |              110 | `HARD` (`> 60`) |
| `packages/cli/src/ui/hooks/`                    |              110 | `HARD` (`> 60`) |
| `packages/web-shell/client/utils/`              |              101 | `HARD` (`> 60`) |
| `packages/cli/src/ui/opentui/`                  |               99 | `HARD` (`> 60`) |

Largest prefix families at baseline include `packages/cli/src/serve/hosted-*` (91 files), `packages/cli/src/serve/managed-*` (89), `packages/core/src/services/session-*` (51), `packages/cli/src/serve/routes/workspace-*` (39), `packages/cli/src/serve/workspace-*` (26), `packages/cli/src/serve/routes/session-*` (26, anchored by `session.ts`), `packages/cli/src/serve/channel-*` (20), `packages/core/src/agents/runtime/workflow-*` (18), `packages/core/src/tools/mcp-*` (18), and `packages/cli/src/serve/daemon-*` (17).

Without an automated diff-scoped guardrail, every split of a large file risks deepening the same flat directories instead of forming cohesive domain folders.

## Goals and non-goals

Goals:

- Surface directory-breadth growth (`> 40` soft target, `> 60` hard ceiling) and kebab-case prefix-family clustering strictly on directories where the current PR has a **net addition** of production TS/TSX files (`added > deleted`).
- Keep pre-existing wide directories on `main` completely quiet on unrelated PRs, edits to existing files, deletions, and same-directory renames.
- Roll out in **advisory-only** mode in CI first (never blocking PRs during rollout), while providing `--strict` with the existing `large-file-approved` label bypass for future hard-gate graduation.
- Stay zero-dependency (`node:*` builtins + `./ts-file-size-ratchet.mjs`) so the check runs in `Lint & Static` before `npm ci` / `pnpm install`.
- Provide a fast (`< 2 s`) read-only `--report` / `--report --json` inventory for repo hygiene and migration tracking.

Non-goals:

- Reorganizing or moving any existing production files in `packages/core`, `packages/cli`, `packages/web-shell`, or other packages in this change.
- Duplicating per-file line-count checks (owned by `scripts/ts-file-size-ratchet.mjs`) or test-file size checks (owned by `.github/scripts/check-test-file-size.mjs`).
- Enforcing blocking failures on `pull_request` before observing advisory signal quality in CI.

## Design

Implement `scripts/check-folder-shape.mjs` alongside an npm script (`npm run check:folder-shape`) and a `Lint & Static` workflow step (`Check production folder shape`), sharing merge-base resolution, scope predicates, annotation escaping, and GitHub API helpers from `scripts/ts-file-size-ratchet.mjs`.

### 1. Diff-scoped net-addition model

- **Authoritative merge base**: reuses `withMergeBaseDiff` from `scripts/ts-file-size-ratchet.mjs`. In CI (when `GITHUB_TOKEN` and `GITHUB_REPOSITORY` are set), it queries the GitHub Compare API for `merge_base_commit.sha` first (percent-encoding revisions), fetches only that commit at `--depth=1 --filter=blob:none` if absent locally, retries `git diff` under partial-clone config when a prior step left a blobless base, and unsets `remote.origin.partialclonefilter` in `finally`. Local invocations fall back to `git merge-base`, and invocations without `BASE_SHA` / `--base` inspect working-tree changes plus untracked files against `HEAD`.
- **Net-added directory filter**: parses `git diff --name-status --no-renames -z` with `parseNameStatusZ` (preserving literal POSIX backslashes and supporting 3-field `R*`/`C*` records if injected). Only in-scope production `.ts`/`.tsx` files are counted. A directory is evaluated only if `addedFiles.length > deletedFiles.length`:
  - Editing existing files, adding only tests/declarations/fixtures, deleting files, or performing a same-directory rename (`-1` + `+1` = net `0`) skips the directory completely.
  - Moving a file into a different directory (`-1` in source, `+1` in destination) evaluates only the destination directory.
- **Authoritative directory listing**:
  - In diff mode (`--base` / `BASE_SHA`), file counts come from `git ls-tree -z <headSha> -- <dir>/`, not the working tree, so passing a historical `--head` measures that exact commit.
  - `parseLsTreeZ` accepts only regular-file blobs (`100644` / `100755`) and excludes symlinks (`120000`), trees (`040000`), and gitlinks (`160000`), matching `fs.Dirent.isFile()` in working-tree and `--report` modes.
  - Added paths are intersected with `filesAfter` before final net-add evaluation so committed or untracked symlinks never trip breadth limits. Deleted paths are equally intersected with the merge base revision's regular-file listing, and git typechange (`T`) records feed both sides before their respective intersections, so deleting a symlink never cancels adding a regular file and both directions of regular/symlink replacement are accounted for by actual regular-file counts.

### 2. Breadth and prefix-family rules

| Rule                     | Threshold                                                                                                                        | Default CI mode                             | `--strict` mode                             | Bypass                                                                        |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- | ------------------------------------------- | ----------------------------------------------------------------------------- |
| Soft directory breadth   | `> 40` files (`SOFT_DIR_FILES`) in a net-added directory                                                                         | `::warning` + summary `Advisory` (exit `0`) | `::warning` + summary `Advisory` (exit `0`) | N/A                                                                           |
| Hard directory breadth   | `> 60` files (`HARD_DIR_FILES`) in a net-added directory                                                                         | `::warning` + summary `Advisory` (exit `0`) | `::error` + summary `Blocked` (exit `1`)    | `large-file-approved` label downgrades to `::warning` / `Bypassed` (exit `0`) |
| Anchored prefix family   | `<prefix>.ts(x)` + `>= 3` `<prefix>-*.ts(x)` (`ANCHORED_PREFIX_MIN_SIBLINGS`), touched by an added file in a net-added directory | `::warning` + summary `Advisory` (exit `0`) | `::warning` + summary `Advisory` (exit `0`) | N/A                                                                           |
| Unanchored prefix family | `>= 4` `<prefix>-*.ts(x)` (`UNANCHORED_PREFIX_MIN_SIBLINGS`), touched by an added file in a net-added directory                  | `::warning` + summary `Advisory` (exit `0`) | `::warning` + summary `Advisory` (exit `0`) | N/A                                                                           |

Prefix-family noise controls:

- **Prefix syntax**: kebab-case leading token matching `/^[a-z][a-z0-9]+$/` (minimum two characters; rejects single-letter prefixes such as `a-foo.ts`, double dashes `foo--bar.ts`, and PascalCase filenames).
- **Generic prefixes excluded**: `GENERIC_PREFIXES` (`use`, `get`, `set`, `index`, `is`, `has`, `create`, `make`, `default`, `common`, `shared`, `base`).
- **Directory-context deduplication**: skips prefixes matching the enclosing directory's tokens (or the parent directory name when the leaf is `src`), including singular/plural variants (`s`, `es`, `y`/`ies`), hyphenated segments, and camelCase segments. This eliminates redundant suggestions such as `goals/goal/`, `hooks/hook/`, `tools/tool/`, `event-inbox/event/`, `cdp-tunnel/cdp/`, `openaiResponsesContentGenerator/responses/`, and `channels/dws/src/dws/`.
- **Tightest shared kebab prefix**: when all members of a detected family share additional valid kebab segments (for example `pr-watch-config.ts`, `pr-watch-deps.ts`, `pr-watch-drain.ts`, `pr-watch-hosts.ts`), the suggestion tightens to the longest common prefix (`pr-watch/` rather than `pr/`, `gen-ai/` rather than `gen/`, `sub-session/` rather than `sub/`), re-checking the anchor/sibling threshold so anchor-only collisions cannot slip under the minimum sibling count.

### 3. Output safety, CLI contract, and CI wiring

- **Safe output formatting**:
  - GitHub Actions workflow commands (`::warning`, `::error`) escape `%`, `\r`, `\n`, and property separators (`:`, `,`) via `escapeAnnotation` / `escapeAnnotationProp`.
  - `GITHUB_STEP_SUMMARY` Markdown table cells use `formatMarkdownCodeCell`, escaping `|`, `\r`, and `\n` and dynamically sizing backtick fences so unusual directory names cannot corrupt table columns or inject lines.
- **CLI flags**: `--base <ref>` / `--base=<ref>`, `--head <ref>` / `--head=<ref>`, `--strict`, `--json`, `--report`. Missing flag values, flag-like values starting with `-`, unknown arguments, `--head` without `--base`/`BASE_SHA`, and `--report` combined with `--base`, `--head`, or `--strict` fail explicitly with exit `1` instead of silently swallowing the flag. In `--json` mode, early-exit diagnostic lines (usage errors, fail-or-warn degradation, skip returns) and PR-label lookup warnings go to stderr while stdout always receives one JSON document with the same exit code.
- **CI integration (`.github/workflows/ci.yml`)**:
  - Step `Check production folder shape` runs `node scripts/check-folder-shape.mjs` immediately after `Check TypeScript file sizes` inside `lint_and_static`, before `Install dependencies`.
  - Gated identically to `Check TypeScript file sizes`: `skip_ci != 'true' && github.event_name == 'pull_request' && ci_profile == 'full' && scripts_unit != 'true'`, with `GITHUB_TOKEN`, `BASE_SHA`, `HEAD_SHA`, and `PR_NUMBER`.
  - Pinned by `scripts/tests/ci-platform-lanes.test.js` (`FULL_PAYLOAD`, step ordering, env wiring, `LOAD_BEARING_RUN`, and `PROFILE_GATES`).

## Constraints and risks

- **Advisory degradation vs. strict fail-closed**: in default advisory mode, missing `BASE_SHA` on CI diff events (`pull_request`, `merge_group`, `push`) or transient git/Compare API failures emit `::warning` and exit `0` so advisory rollouts never stall CI; under `--strict`, those same conditions emit `::error` and exit `1`. A failed PR-label lookup under `--strict` logs a warning (on stderr in `--json` mode) and leaves `bypassed = false` (fail-closed).
- **Pre-existing wide directories**: 26 directories already exceed 60 files. Diff-scoped net-add filtering guarantees unrelated PRs stay silent, while PRs adding new files to those 26 directories receive advisory guidance rather than surprise hard blocks until the team decides to enable `--strict`.
- **Cross-directory moves vs. in-place renames**: because `git diff --no-renames` splits a move into `D` + `A`, a pure refactor moving files from one directory into a new smaller subfolder sees `netAdded <= 0` in the old directory and `netAdded > 0` in the new subfolder (which is green unless the new subfolder itself exceeds 40 files or creates a nested prefix family).
- **Single-directory scope**: prefix-family detection evaluates each directory independently; cross-directory naming conventions are outside scope.

## Validation plan and acceptance criteria

1. **Unit & git integration tests**: `scripts/tests/check-folder-shape.test.js` and its sibling `scripts/tests/check-folder-shape.edge.test.js` (both under 1,000 lines) cover prefix extraction, anchored/unanchored families, directory-context deduplication, multi-segment common prefix tightening, threshold boundaries (`SOFT_DIR_FILES` / `HARD_DIR_FILES`), `parseLsTreeZ` regular-blob filtering (excluding `120000` symlinks), `parseNameStatusZ` (`R`/`C`/`T`/POSIX backslashes), Markdown table cell escaping, workflow-command annotation escaping, circular-symlink traversal safety, `ENOTDIR` working-tree resilience, partial-clone `ls-tree` retry, green/soft/hard/bypass/prefix-family flows in a real temporary git repo, same-dir rename under `diff.renames=copies`, cross-directory moves, copy, delete, shrinking directories, typechanges, symlink deletion/addition accounting, deleted-tracked-symlink re-creation as an untracked regular file, same-path untracked re-creation, spaces, detached HEAD, empty diff, shallow clone with missing base commit, Compare API merge-base divergence and empty payload, `--base=`/`--head=` forms, `--head`/`--report` conflict rejection, env-driven measurement, missing `BASE_SHA` across CI events, zero SHA, `--json` early-exit stdout purity, API/label failure degradation, malformed CLI flags, report-mode wide-directory classification and prefix-family ordering/top-30 cap, and live `--report`/`--report --json` performance (`< 2 s` each). `scripts/tests/ts-file-size-ratchet.test.js` covers flag-shaped Compare API merge-base rejection and Compare API revision percent-encoding; `scripts/tests/check-folder-shape.report.test.js` covers structured `--report` scan failures.
2. **CI contract & workflow size checks**:
   - `scripts/tests/ci-platform-lanes.test.js` pins the new step's order, gate, environment variables, and command.
   - `bash .github/scripts/check-workflow-size.sh` passes within the workflow size ratchet allowance.
3. **Static checks**: `oxlint`, `eslint`, and `prettier --check` pass with 0 warnings and 0 errors on all added/modified files.
4. **Live repo report**: `node scripts/check-folder-shape.mjs --report` exits `0` in `< 2 s` and reports accurate breadth and prefix-family inventories.

## Follow-up

- Observe advisory warning volume and false-positive rate across PRs over 2–4 weeks; refine `GENERIC_PREFIXES` or directory-context matching if new noisy patterns emerge.
- Once top offender directories (`packages/cli/src/serve/`, `packages/core/src/utils/`, `packages/core/src/services/`, etc.) have active split plans or maintainer sign-off, decide whether to switch the CI step to `node scripts/check-folder-shape.mjs --strict` for the `> 60` hard ceiling.
- Optionally track `--report --json` counts alongside `ts-file-size-ratchet.mjs --report` in a scheduled non-blocking hygiene summary.

Related design: [TypeScript production file-size guard](2026-12-03-ts-file-size-ratchet.md).
