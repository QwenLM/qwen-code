# Embedded ACP output discovery

Run each group in a fresh temporary workspace. No model credentials or UI are required.

1. Run `qwen --version` and `qwen --help` on the baseline. No CLI discovery option should be present. Repeat with the built CLI. This checks only the CLI surface.
2. In an embedded bridge, start sessions A and B in the same workspace. Write a CSV from a foreground script beneath `reports/<sessionId>/`. With no option or with discovery disabled, expect no automatic registration.
3. Set `artifactDiscovery: { enabled: true, directory: 'reports' }`. Seed an old file before dispatch. Write one new file under each session directory while A runs. Only A's new file should appear on A's turn. Repeat an idle turn, then change that file. Check stable identity and no idle references.
4. Register a file explicitly before the turn completes. Its title should survive, with one entry. Remove it and change the bytes on another turn. It should stay removed. Try an external symlink and cancellation. Neither should publish an artifact.
5. Run `cd packages/acp-bridge && npm test -- src/session/output-discovery.test.ts` for automated coverage. Dispose bridges and remove temporary workspaces.

## Local results

On macOS with Node 24.15.0, the global CLI (0.25.3) and local bundle (0.32.0) showed no discovery flag. All 11 targeted cases passed using an in-memory ACP agent and real temporary directories. The complete bridge suite passed 3,965 tests with two skipped. A separate compiled bridge smoke test ran Python to create two CSVs in sibling session directories. Discovery off returned no entries. Discovery on returned only `reports/s1/report.csv` for turn `first`. No real model, Windows or Linux run was performed locally.
