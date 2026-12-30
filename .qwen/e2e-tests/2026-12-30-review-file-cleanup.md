# File review cleanup (#10057)

Use a disposable Git repository and an isolated home on a test host with no active review sessions. Use the CLI and bundled skill from the same build. Do not post reviews.

1. Create untracked files `src/foo`, `src/foo-bar` and `src/foobar`. Capture each with `review capture-local --file <path> --out .qwen/tmp/file-review-<id>-plan.json` using a distinct id and a test model identity.
2. Keep the two adjacent reviews alive. Alongside each diff and cache candidate, write synthetic findings, composed and stop JSON using the plan's `tmpTarget` in `qwen-review-<tmpTarget>-<suffix>`. Snapshot their bytes. Leave the cleanup process's run id unset.
3. Run `review cleanup src_foo --file` twice. Only the first review's five files should disappear. Both neighbors must retain all five files byte for byte. Before the fix, use `target` for the filenames and omit `--file`. The dash neighbor also loses all five.
4. Repeat with a 55-character stem and the same stem extended to 65 characters. Check that the longer name keeps its digest and survives. Check that the parent accepts the child's matching verdict and rejects a different run id.
5. For files named `local`, `pr` and `pr-42`, seed ordinary local and PR side files and a synthetic PR lease. Capture and clean each file with `--file`. All ordinary files and the lease must survive.
6. Promote a pre-upgrade cache, edit the file, then capture using the new CLI with `--cache .qwen/review-cache`. Confirm that the edit is incremental, that the cache path is unchanged and that cleanup leaves the cache intact.
