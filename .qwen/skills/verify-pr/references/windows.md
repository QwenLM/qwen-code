# Windows-specific verification recipe

Read this before scoping a PR whose claim depends on Windows behavior. Check
the current workflow triggers and the scheduled Windows job log before relying
on any coverage assumption.

## CI coverage and real A/B probes

- PR CI does not run Windows tests: `test_windows` runs on `merge_group`,
  schedule and dispatch only, and the merge queue is not enabled. Before
  accepting or refuting a Windows-only claim, read the scheduled run's Windows
  job log by test name.
- For a real A/B, push a probe branch to a fork running `windows-2022`, and ask
  the maintainer first.
  - Bundle the harness with esbuild and keep `node-pty` external.
  - Count processes by parent PID.
  - `delete process.env.MSYSTEM` to get a real `cmd.exe` arm. The Actions bash
    step exports `MSYSTEM=MINGW64`, so the Shell tool takes the Git Bash path
    (#12815, #12818).

## Measured Windows tooling behavior

- node-pty under ConPTY treats an argument that both starts and ends with a
  double quote as already quoted, so `"<exe>" … "<arg>"` becomes a bash syntax
  error under Git Bash (#12818).
- Environment-name lookup on Windows folds ASCII case only, unlike JS
  `toUpperCase`, and an empty name fails spawn with EINVAL (#12934).
