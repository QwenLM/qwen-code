# Embedded ACP output discovery

Run each group in a fresh temporary workspace. No model credentials or UI are required.

1. Run `qwen --version` and `qwen --help` on the baseline. No CLI discovery option should be present. Repeat with the built CLI. This checks only the CLI surface.
2. In an embedded bridge, start sessions A and B in the same workspace. Write a CSV from a foreground script beneath `reports/<sessionId>/`. With no option or with discovery disabled, expect no automatic registration.
3. Set `artifactDiscovery: { enabled: true, directory: 'reports' }`. Seed an old file before dispatch. Write one new file under each session directory while A runs. Only A's new file should appear on A's turn. Repeat an idle turn, then change that file. Check stable identity and no idle references.
4. Register a file explicitly before the turn completes. Its title should survive, with one entry. Remove it and change the bytes on another turn. It should stay removed. Try an external symlink and cancellation. Neither should publish an artifact.
5. Repeat with only `enabled: true`. Expect `artifacts/<sessionId>/`. With an exclusive workspace, set `scope: 'workspace'` and expect `artifacts/`. Attach another session to that workspace during a prompt. Both sessions should skip workspace discovery while sharing the root.
6. Run `cd packages/acp-bridge && npm test -- src/session/output-discovery.test.ts` for automated coverage. Dispose bridges and remove temporary workspaces.

## Local results

On macOS with Node 24.15.0, the global CLI (0.25.3) and local bundle (0.32.0) showed no discovery flag. The compiled bridge used an in-memory agent and a Python script writing real CSV files. Disabled discovery yielded no entries, default enabled discovery returned only `artifacts/s1/report.csv` and exclusive workspace mode returned `artifacts/report.csv`. Both enabled runs associated the output with turn `first`. No real model, Windows or Linux run was performed locally.
