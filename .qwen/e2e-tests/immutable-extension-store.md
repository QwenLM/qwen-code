# Immutable store startup and update

Use disposable home and workspace directories and an unprivileged test account. Use a local fixture extension and a loopback model. Never target live user settings.

1. With no launch flag, install the fixture and run `qwen extensions list`. Start Serve, open a session, confirm the fixture loads and stop Serve. Save a copy of the initialized tree.
2. On a fresh writable copy, put `QWEN_CODE_IMMUTABLE_EXTENSION_STORE=1` in each of the home, home/.qwen and custom QWEN_HOME dotenv files separately. Restart the CLI and Serve between trials. Verify a normal extension install still works. Repeat for workspace settings.
3. Mount the saved copy read-only with matching paths and a private writable runtime directory. Export the flag at launch. Set it to 0 in the home dotenv file. In both CLI and Serve confirm the fixture loads, a store mutation fails and the snapshot digest stays unchanged.
4. Stop all readers. Repeat on a separate incomplete snapshot with a pending transaction. Expect rejection without repair. Stop the daemon and remove the test mounts and fixtures.
