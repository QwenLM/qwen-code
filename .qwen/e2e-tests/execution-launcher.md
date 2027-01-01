# Linux execution launcher acceptance plan

Use a disposable Linux service installation with a trusted launcher that drops
to an unprivileged account, a root-owned fixture directory and a writable output
directory. Use synthetic fixture data and record owners, modes and file hashes.

1. Build with `npm run build -- --cli-only && npm run bundle`. Verify the
   unconfigured CLI and Serve can launch commands and edit files normally.
2. Start a fresh Serve process with the absolute launcher path in
   `QWEN_CODE_EXECUTION_LAUNCHER`. Confirm the service retains its identity and
   the PTY, pipe, background shell, hook and stdio MCP fixture observe the
   configured worker identity. Confirm that spaces and empty argv survive.
3. Read a fixture. Attempt local edits and writes to the protected copy, then
   verify its content, owner and mode. Create a nested output with write_file,
   edit it, and verify a subsequent command reads and updates it. Confirm
   an in-place sed edit and edit an existing notebook. Verify that both
   operations respect the worker identity on protected and writable fixtures.
4. Update extension settings and project dotenv, reload, and verify host launcher
   selection remains unchanged. Run a managed extension upgrade and verify that
   new files are readable and remain protected.
5. Repeat with an unavailable launcher. Expect errors and unchanged files.
   Restore the unset environment and check ordinary operation again.

Do not treat a mocked identity or an unavailable Linux host as a passing
deployment test.
