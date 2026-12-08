# Triage Draft Guard: Delegated Validation Behind a Pre-Agent Trust Boundary

[English](2026-12-02-triage-draft-guard.md) | [简体中文](2026-12-02-triage-draft-guard.zh-CN.md)

- Status: implemented
- Date: 2026-12-02
- Scope: `.github/workflows/qwen-triage.yml` (triage + publish-triage lanes), `.github/scripts/triage-publish.mjs` (`--validate-only` arm), `.qwen/skills/triage/SKILL.md`, workflow pin tests

## Problem statement

In run [46774186209](https://github.com/QwenLM/qwen-code/actions/runs/46774186209) (PR #18914) the triage agent finished a full review but wrote every draft to `/__w/temp/triage-drafts` instead of the injected `QWEN_TRIAGE_DRAFT_DIR` (`/__w/_temp/triage-drafts`) — a one-character path typo in its `write_file` calls. `Upload triage drafts` only warned `No files were found` (`if-no-files-found: warn` + `continue-on-error`), the triage job stayed green, and the red landed in `publish-triage` ("The triage agent succeeded but produced no drafts") — one job away from the cause, with nothing in the failing job pointing at the agent's mistake.

The guard reds that shape inside the triage job. Two constraints shape the design:

1. **It must not re-state the publisher's contract.** A bash re-implementation of `validateDrafts` drifted in both directions (false-red on `./`-prefixed and internally-normalizing references; false-green on pretty-printed JSON and body-less `upsert-comment`). The guard delegates to the publisher's own validator instead.
2. **It must not execute agent-controlled bytes as root.** The triage job hands the workspace (including `.git`) to the agent user; the guard runs as root. Any validator extracted at guard time from the agent-owned object store is forgeable.

## Threat model

- **Forged loose object.** `git show` does not verify loose-object hashes. After `Prepare agent context` chowns `$GITHUB_WORKSPACE` (including `.git`) to `node`, a steered agent can overwrite the loose object for the committed `triage-publish.mjs`; `git show` returns the payload, and a root guard would execute it. The payload can daemonise (Sanitize kills only `node`-user processes) and read the write PAT from the later `Finalize` step's environment in the same container.
- **Staged-directory rename.** `$RUNNER_TEMP` is uid 1000 mode 755 on the ECS pool and the agent is uid 1000. A 0700 root-owned directory _inside_ `$RUNNER_TEMP` protects its contents but not its name: `rename(2)`/`unlink(2)` need write permission on the **parent**, never the entry. The agent can rename the staged directory aside and recreate the same name with its own `triage-publish.mjs`. This is the same defence `/flake-gate` documents (`GATE_HOME=/flake-gate` at the container root).

## Design

### Pre-agent staging at the container root

`Stage triage validator` runs **before** `Prepare agent context` chowns the workspace, from the pristine checkout:

```bash
VDIR=/triage-validator
rm -rf -- "$VDIR"
install -d -m 0700 -o root -g root "$VDIR"
for f in triage-publish.mjs assign-issue-owner.mjs triage-draft-guard.sh; do
  git show "${GITHUB_SHA}:.github/scripts/$f" > "$VDIR/$f"
done
chmod 400 "$VDIR/triage-publish.mjs" "$VDIR/assign-issue-owner.mjs" "$VDIR/triage-draft-guard.sh"
```

`/` is root:root 755 in the container — the agent can neither create, unlink, nor rename entries there, so the home is outside PR-controlled reach by construction, with no TOCTOU window to re-check. `rm -rf` first: a retried job on a warm image must not adopt an earlier tree. The guard step is a thin `bash "$VALIDATOR_DIR/triage-draft-guard.sh"`; that staged body (kept out of the workflow YAML to stay under the size gate) runs the presence/taint/kind checks and then `node "$VALIDATOR_DIR/triage-publish.mjs" --validate-only`, never the object store.

### Delegation, not re-statement

`triage-publish.mjs` gains a `--validate-only --target-kind <pr|issue>` arm that runs the same `validateDrafts` the publish path uses, with no GitHub reads and no writes. The guard calls it; action-level validation (markers, fields, size caps) stays with the publisher. `--target-kind` comes from the event expression; `workflow_dispatch` resolves it with a read-only `gh api` GET using `GH_TOKEN: secrets.GITHUB_TOKEN` (the `secrets.GITHUB_TOKEN` spelling, not `github.token`, because the token-isolation sweep in `.github/scripts/qwen-triage-workflow.test.mjs` reserves the literal `github.token` substring for the three PAT-fallback write steps). A failing lookup routes through `|| KIND=''` to an explicit `Triage target unresolved` annotation rather than aborting at the assignment under `set -e`.

### Ordering contracts

Step order in the triage job: `Check triage response` → `Sanitize triage drafts` → `Verify triage drafts` → `Finalize triage status comment` → `Upload triage drafts` → `Restore workspace ownership after agent`.

- **Sanitize before the guard**: the guard validates exactly what `upload-artifact` carries (symlinks and other non-regular files already stripped), not the pre-transport directory. Sanitize keeps its `always()` + exit-0-after-taint-drop behaviour; it publishes `dropped=tainted` so the guard names that cause distinctly instead of misattributing it to a path typo.
- **Guard before Finalize**: a guard failure makes `job.status=failure`, so the lifecycle comment reads "ended early", not "finished".
- **`success()` on the guard** mirrors the publisher's `TRIAGE_RESULT=success` gate; a failed/timed-out agent still uploads whatever it drafted via the `always()` steps.
- **`drafts_verdict` output** (`steps.drafts.outcome`) feeds the publish gate: `TRIAGE_RESULT=success` OR `drafts_verdict=failure` takes the produced-no-drafts **error** arm; the early-ended **warning** arm stays for a guard that never ran (`skipped` on timeout/cancel).

### Transport faithfulness

- `Upload triage drafts` sets `include-hidden-files: true` so a `bodies/.stage-1.md` the guard accepted is carried.
- Both the guard and the publish step run `mkdir -p …/bodies 2>/dev/null || true` before validating/publishing: `upload-artifact` carries files, not empty directories, so a body-less set (`labels`/`close-*`) downloads without `bodies/`. `|| true` keeps a `bodies` entry that is a file/symlink reaching `validateDrafts`' precise fail-closed diagnosis instead of dying at `mkdir` under `set -e`.
- `Restore workspace ownership after agent` (always()) runs `rm -rf /triage-validator` on every outcome, including a skipped guard.

### Skill path rules

`DRAFT_DIR` is shell-local to the setup fence; every `run_shell_command` is a fresh shell. The fence prints `DRAFT_DIR=<path>` itself; absolute-path tools (`write_file`, `edit`) copy that printed string verbatim, and shell appends re-state the path as their own statement before the redirect (`DRAFT_DIR=/…/triage-drafts; jq -cn … >> "$DRAFT_DIR/actions.jsonl"`). A prefix assignment (`DRAFT_DIR=… jq … >> "$DRAFT_DIR/…"`) does not work: bash expands the redirect before applying the prefix, so it writes to `/actions.jsonl`.

## Verification

`scripts/tests/qwen-triage-workflow.test.js` (`triage draft presence guard`) replays the real staging→sanitize→guard sequence against a real git fixture, including a forged-loose-object case (payload not executed), a dispatch gh-shim token gate, the taint-drop and transport shapes, and the container-root home pins. `triage-publish.test.js` pins the `--validate-only` arm. The node `--test` twin's token-isolation sweep stays green.

## Residual boundaries

- The staged validator runs as root but only reads drafts and validates (no network, no writes), from a pristine pre-agent copy the agent cannot touch.
- The documented Duplicate Guard no-op exit keeps its pre-existing run-level outcome; the guard names it as a possible cause.
- `qwen-triage.yml` is near the workflow-size absolute gate; detailed rationale lives here rather than in YAML comments to reclaim headroom.
