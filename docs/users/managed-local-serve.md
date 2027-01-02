# Run Managed Sessions locally

[English](managed-local-serve.md) | [简体中文](managed-local-serve.zh-CN.md)

For encrypted snapshots and disaster recovery, see [Offline Managed H2](./backup-recovery.md#offline-managed-h2).

Managed local uses a persistent embedded H2 database by default, and also supports
connecting to an existing local or remote MySQL 8+ database when configured
explicitly. With local Java 21 installed,
the first Managed launch downloads the matching Java server JAR automatically.
It reuses the Node executable running Qwen,
its Hosted Harness, native worker entry and production WebShell. By default, users do not need to install
MySQL, Docker, Maven, or systemd. An optional preinstalled bundled runtime includes
Java; the default download and lightweight edition require local Java 21.

This mode is experimental. The implementation supports native macOS and Linux
on arm64 and x64. Platform acceptance results are recorded separately; providing
a packaging target does not establish that platform has passed E2E validation.
Managed runtime archives are built explicitly as described below; ordinary CLI
packages do not contain the Java payload. An optional complete Managed
standalone archive bundles all components.

## Start and stop

Use a Qwen version that includes Managed local support. Older releases need a
CLI upgrade; installing the runtime alone cannot add the launcher. Install Java 21
and set `JAVA_HOME` to its home, or put its executable on PATH, then run:

```sh
qwen serve --managed --open
```

Before creating application data or starting services, Qwen checks Java 21 and
downloads `qwen-managed-agent-server-<runtime-version>.jar` plus its checksum
from the official Aliyun OSS release mirror, with the same GitHub Release as
fallback. It verifies the checksum and installs a complete runtime atomically
under `<Qwen home>/managed-runtime/<runtime-version>/<platform>-<arch>/`; the
runtime version comes from the release-pinned manifest (it defaults to the CLI
version and can be reused across CLI releases). Later launches reuse that cache
without networking. Ordinary Qwen commands do not download it.
Only the service JAR is downloaded; Qwen does not install Java or run Maven.
If the matching release is unavailable or a download fails, no application data
or service children are created. Retry later or preinstall a matching runtime.

For offline use or bundled Java, obtain a matching
`qwen-code-managed-runtime-<platform>-<arch>.tar.gz` and its `.sha256` file from
your distribution builder. Verify and extract it before starting:

```sh
shasum -a 256 -c qwen-code-managed-runtime-darwin-arm64.tar.gz.sha256
mkdir -p "${QWEN_HOME:-$HOME/.qwen}"
tar -xzf qwen-code-managed-runtime-darwin-arm64.tar.gz -C "${QWEN_HOME:-$HOME/.qwen}"
qwen serve --managed --open
```

The archive installs under
`<Qwen home>/managed-runtime/<runtime-version>/<platform>-<arch>/`. Qwen
discovers the directory for its pinned runtime version and platform
automatically. The runtime
does not include another Node, CLI, Harness, worker or WebShell installation.

For a smaller offline payload, choose `qwen-code-managed-runtime-lite-<platform>-<arch>.tar.gz`
and verify/extract it in the same way. It contains only the server JAR and
manifest. Install one edition in a fresh version/target directory; do not
overlay lightweight and bundled archives. The lightweight launcher uses
`JAVA_HOME/bin/java` when JAVA_HOME is nonempty, otherwise the first executable
`java` on PATH. It requires Java 21 specifically and checks the executable
before creating application state. An incorrect JAVA_HOME is an error even if
PATH contains another working Java. For example:

```sh
JAVA_HOME=/absolute/java-21-home qwen serve --managed --open
```

On macOS, JAVA_HOME typically ends in `Contents/Home`. Missing or incompatible
Java produces an installation/configuration error before downloading the JAR; Qwen does not download Java.
The bundled edition always uses its own Java and does not fall back to the
machine's Java if its payload is damaged.

The optional complete `qwen-code-managed-local-<target>.tar.gz` archive
(native macOS/Linux) also works: extract it and run
`./qwen-code/bin/qwen serve --managed --open`.

The front-door daemon binds to `127.0.0.1:4170` by default. Use `--port 0` for
an available port, or select a fixed port. Keep the terminal open; Ctrl+C shuts
down the ordinary daemon, Java service, and Harness. systemd is optional for
operator-managed deployments and is not used by this command.
An occupied public port follows the ordinary daemon's bounded nearby-port
retry; use the browser address printed by the launcher.

### Front-door daemon options (remote bind, HTTPS, auth, workspaces, tuning)

Existing `qwen serve` front-door invocations can add `--managed` directly without
an external reverse proxy. For example:

```sh
QWEN_SERVER_TOKEN=your-frontdoor-token \
qwen serve --managed \
  --hostname 0.0.0.0 \
  --port 4170 \
  --tls-cert /path/to/cert.pem \
  --tls-key /path/to/key.pem \
  --allow-origin https://app.example \
  --workspace /path/to/primary-repo \
  --workspace /path/to/secondary-repo \
  --max-sessions 64 \
  --memory-budget-mb 8192 \
  --managed-approval-mode auto-edit
```

- **Network & TLS**: `--hostname` (including non-loopback `0.0.0.0`, LAN IPs, or
  `::`), `--tls-cert`, `--tls-key`, and `--allow-origin` apply **only** to the
  fused front-door listener. The Java control plane, Hosted Harness, and embedded
  Runtime Broker always stay pinned to `127.0.0.1` loopback.
- **Authentication**: Front-door bearer token precedence is `--token` >
  non-empty `QWEN_SERVER_TOKEN` > persisted `publicToken` in `state.json`.
  Overriding the front-door token never modifies `state.json`. Whether bound to
  loopback or a remote interface, the fused front door always enforces
  `requireAuth: true` (`--no-require-auth` is rejected). Java signing keys and
  internal credentials never leave the front door.
- **Multi-workspace**: `--workspace` (repeatable; first is primary, default
  `process.cwd()`) registers Local Daemon workspaces only. Managed Workspaces
  never auto-import `--workspace` on their own; add existing directories to
  Managed explicitly from the UI, or pass `--channel` to bind each selected
  channel's directory on demand.
- **Front-door tuning**: Common daemon options such as `--event-ring-size`,
  `--event-ring-max-bytes`, `--compacted-replay-max-bytes`,
  `--max-journal-events`, `--max-journal-bytes`, `--max-sessions`,
  `--max-total-sessions`, `--max-sessions-per-child`,
  `--max-pending-prompts-per-session`, `--max-connections`,
  `--max-sse-connections`, `--load-admission` / `--no-load-admission`,
  `--memory-budget-mb`, `--memory-pressure-mode`, `--child-heap-mode`,
  `--initialize-timeout-ms`, `--session-restore-timeout-ms`,
  `--session-reap-interval-ms`, `--session-idle-timeout-ms`,
  `--session-prompt-settled-close-grace-ms`, `--writer-idle-timeout-ms`,
  `--channel-idle-timeout-ms`, `--prompt-deadline-ms`,
  `--permission-response-timeout-ms`, `--openai-logging-dir`,
  `--conversations-dir`, `--scratch-root`, `--mcp-client-budget`, `--mcp-budget-mode`,
  `--rate-limit*`, and `--token-qr` / `--no-token-qr` forward to the front-door
  daemon. Tuning bounds, hostname syntax, and TLS certificate/key readability are
  validated before the state directory is locked or private services are spawned.
- **Managed channels**: `--channel <name>` (repeatable) and `--channel all`
  supervise configured `settings.json` channels on the Managed path (both in
  dual-track `--managed` and `--managed --managed-only`). Each channel runs as a
  child `qwen channel managed <name>` process connected to a private loopback
  internal listener, binds its canonical directory to a Managed Workspace on
  demand (explicit channel `cwd` or `--workspace` fails closed if outside
  Managed local-import roots; implicit launch directories fall back to the
  default Managed Workspace), and is never forwarded to the legacy Local Daemon
  front door.
- **Approval mode**: `--managed-approval-mode` configures the deployment default
  for Managed Hosted Sessions (`default` or `auto-edit`, default `default`).
  Because Managed local enables Hosted Workspace Shell, `yolo` is rejected as a
  deployment default; select Full Access (`yolo`) per session in WebShell when
  needed.
- **Rejected conflicting modes**: `--profile`, `--no-web`, `--no-require-auth`,
  `--no-http-bridge`, `--managed-web-config`, `--oauth-config`,
  `--experimental-paired-engines`, `--managed-runtime-broker-*`, `--local-control`,
  `--join`, `--agent-host-*`, and `--enable-session-shell` cannot be
  combined with `--managed`.

### Pure Managed local mode (`--managed-only`)

If you want Managed Local to replace the legacy Node Daemon instead of running
both tracks side by side, pass `--managed-only` together with `--managed`:

```sh
qwen serve --managed --managed-only --open
```

- **Path selection**: `--workspace` rejects leading or trailing whitespace and paths where collapsing `..` across a symlink would select a different directory. Spaces inside a quoted path such as `--workspace "/projects/my repo"` are fine.
- **In-place updates**: Before stopping the running service, the launcher rechecks all explicit directories. If a directory has moved, restore it and retry the update or start manually with the new path.
- **Reuse**: Repeating the same canonical path with `--workspace` reuses its CLI registration in the same local catalog. An independently created Web Shell workspace can have its own ID for the same directory.
- **When to use it**: Recommended when you want a single-track Managed-only
  WebShell with lower memory footprint, no legacy `WorkspaceRegistry`, no legacy
  ACP bridge, and no `~/.qwen/projects` JSONL scanning.
- **Difference from dual-track `--managed`**:
  - Starts a lightweight pure Managed local gateway instead of the full Node
    Local Daemon (`Mode: managed-only (no legacy local daemon)`).
  - WebShell renders the Managed-only navigation surface and includes a compact
    **Local service status** icon button in the sidebar to inspect Java
    readiness, Hosted Harness health, H2/MySQL storage, durable workers, lease
    takeover, and redacted tail logs (external `--managed-web-config` gateways
    do not expose local diagnostics).
  - Keeps `qwen daemon` discovery and health/status probe compatibility
    (`/health`, `/daemon/status`, and `managedLocal.managedOnly: true` in the
    discovery record).
- **Existing projects**: `qwen serve --managed --managed-only --workspace /repo/a --workspace /repo/b` registers or reuses each existing absolute directory alongside the default Workspace. Repeating a path is safe. Do not nest directories or specify a symlink. Admission failure stops startup; earlier registrations may persist. Omitting `--workspace` does not import the launch directory. No session history is migrated. Channels without `cwd` still use the default Workspace. For background use, run `qwen daemon start --managed --managed-only --workspace /repo/a --workspace /repo/b`. The daemon keeps the caller's working directory. `qwen daemon restart` replays only recorded explicit directories, never the internal storage root from older records. If the final preflight finds a missing or redirected path, the running daemon stays up. Keep directories unchanged until restart finishes; preflight does not lock them.
- **Supported flags**: `--managed`, `--managed-only`, `--workspace`, `--managed-data-dir`,
  `--managed-approval-mode`, `--managed-db-url`, `--managed-db-username`,
  `--managed-db-password`, `--managed-db-password-file`, `--channel`, `--port`,
  `--hostname`, `--tls-cert`, `--tls-key`,
  `--allow-origin`, `--token`, `--require-auth`, `--web`, `--open`,
  `--no-open`, `--open-with-auth`, `--no-open-with-auth`, `--token-qr`, and
  `--no-token-qr`. Passing `--managed-only` without `--managed` fails
  immediately, and legacy Local Daemon flags (`--conversations-dir`, `--scratch-root`,
  `--openai-logging-dir`, `--max-sessions`,
  `--event-ring-*`, `--memory-budget-mb`, `--rate-limit*`, etc.) are rejected
  fail-closed because no legacy Local Daemon is started.

In contrast, `qwen serve --managed` starts both the ordinary daemon and Managed Agent. The same
WebShell lists ordinary and Managed workspaces and sessions together under Workspaces, with a Managed label on Managed workspaces and no execution-mode tabs. New session follows the selected workspace or conversation. Local sessions use
the configured `--workspace` directories (or launch directory when omitted), while Managed sessions use their
application-created Workspaces or explicitly imported local projects. Both use
the same authenticated browser origin;
you do not need a second daemon command or browser page.

In **Add workspace**, choose **Local (daemon)** or **Managed (Managed Agent)**
before submitting. The choice defaults to the current conversation's service.
Workspace rows and **New session** show that service, and new sessions inherit the
selected workspace. The daemon's existing SSH workspace support remains
available; Managed SSH registration is not integrated into this shared dialog.

The terminal prints a browser URL with a token fragment. Treat it as a password
for the front door. The browser uses the token to authenticate every API request;
Java signing keys and internal credentials never reach the browser. For remote
binds (`--hostname 0.0.0.0`), pair with `--tls-cert` and `--tls-key` for HTTPS /
WSS so credentials stay encrypted on the wire and browser secure-context APIs
work. For a headless machine, omit `--open` and open the printed URL manually
(or pass `--open-with-auth` to print the fragment URL).

The full shell's Mobile access / Local Control pairing listener (`--local-control`)
is not integrated with Managed boot and remains rejected with `--managed`. To
reach the unified page from another device, bind the primary front door directly
with `--hostname` and `--tls-cert`/`--tls-key`; the ordinary daemon retains its
existing Local Control behavior.

The Harness uses normal Qwen model configuration and provider credentials.
Configure a model using the usual Qwen CLI setup before sending your first
prompt. Files and Shell default to the `default` approval mode (configurable to
`auto-edit` via `--managed-approval-mode auto-edit`); the Managed UI asks for
approval before an action that requires it.

A shell-capable Managed Session also offers **Terminal**. The browser obtains
a one-time ticket and connects through the same authenticated local front
door. This is a human shell, not a model tool: an authorized operator can run
arbitrary commands as the server OS account without per-command model
approval. The local worker has no container isolation, so the launcher is only
for operators you trust with that account. This local launcher always enables
Terminal and provides no opt-out. The remaining local control is who can reach
the printed page and its bearer token, not whether Terminal is enabled. Shell
approval for model actions is not terminal authorization.

After a restart, continuing an existing Session may wait for its previous SQL
writer lease to expire (60 seconds by default). Keep the original data directory
and retry after that interval; restarting processes does not clear ownership.

### Cross-Workspace delegation (off by default)

Before enabling delegation, open a Session in the default Workspace and in each imported Workspace. Check that each runs in the intended project directory and can read a known file from that project. If an imported Workspace uses the default root instead, keep delegation off. Every server and Hosted Harness must support `cross-workspace-delegation/1`.

Ordinary Sessions alone do not verify delegated creation. Before rollout, test the server in isolation: delegate to an imported Workspace and confirm that a **new** target Session starts in the selected project, not its parent. Replay and follow-ups preserve the existing directory.

For `qwen serve --managed`, the launcher ignores the standalone server setting `QWEN_MANAGED_AGENT_CROSS_WORKSPACE_DELEGATION_ENABLED`. Set the managed-local variable in the launch shell. Values from `.env` and `settings.env` are ignored.

```sh
QWEN_MANAGED_LOCAL_CROSS_WORKSPACE_DELEGATION_ENABLED=true qwen serve --managed --managed-only
```

The same prefix works with `qwen serve --managed`, `qwen daemon start --managed` and `qwen daemon restart --port <port>`. Only the exact value `true` in the launch environment enables it. To turn it off, restart with `false` or unset the variable. Work that already has a target Turn can finish. The server refuses new delegations and follow-ups, including retries still waiting for a target Turn.

An eligible public Shell root Session in a LOCAL Workspace can use `create_sub_session` with a different `workspace` ID and `prompt`; add `sessionId` to send a new turn to an existing Session. An EXTERNAL foreground Shell cannot initiate it. Access and approval checks still apply. Everyone who can read the source Session can read the result.

### Delegate to a new worktree in the same LOCAL Workspace

This is off by default. With a matching server and Hosted Harness supporting `same-workspace-worktree-delegation/1`, opt in from the operator's shell:

```sh
QWEN_MANAGED_LOCAL_SAME_WORKSPACE_WORKTREE_DELEGATION_ENABLED=true qwen serve --managed --managed-only
```

The same prefix works for `qwen serve --managed`, `qwen daemon start --managed` and `qwen daemon restart --port <port>`. Only exact `true` counts; workspace settings, `.env` and `settings.env` cannot opt in. Unset it before restarting to disable it. In-place updates and rollbacks keep the original decision. This does not change cross-Workspace delegation, external Shell or terminal access.

Use an eligible public Shell root Session in a registered LOCAL Workspace on a non-Windows host. The Git repository must be below the storage root, not the root itself. Call `create_sub_session` with `{"isolation":"worktree","prompt":"Run the tests"}`. It returns without waiting and starts from committed HEAD, not uncommitted edits. Existing private checkouts, recursive delegation, continuation, stacking and shared-directory fallback are not supported.

### Updating from Web Shell

Both dual-track (`qwen serve --managed`) and pure (`qwen serve --managed --managed-only`)
local instances support Web Shell one-click updates (and manual check/prepare
from the Daemon Status or Local Service Status dialog) on supported managed npm
and standard standalone CLI installations:

- Clicking **Update** in the Web Shell sidebar gracefully shuts down the front
  door, managed channels, Hosted Harness, and Java control plane, releases the
  data-directory lock, and replaces the launcher process in place via `execve`
  (preserving the PID, bound port, bearer token, the opt-in `--save-token`
  sidecar, and MySQL credentials while stripping one-shot flags such as
  `--open` and `--reset-local-storage`).
- When the new version starts, it resolves/downloads the matching server JAR via
  `managed-runtime-manifest.json`; builds without a pinned server checksum can
  fall back to a compatible cached runtime if unpublished or offline (this still
  requires local Java 21), while
  pinned releases fail closed. It then takes a pre-upgrade H2 snapshot and runs
  Flyway migrations before Web Shell reloads automatically.
- Supported Managed bundles and installations with bundled Java can prepare
  updates without system Java. If no complete archive is listed, Qwen copies
  the current Java 21 runtime and verifies the matching server JAR before activation.
- With an eligible `QWEN_MANAGED_LOCAL_RUNTIME_DIR`, confirm adoption in the
  update menu to use a versioned Qwen cache for this path. The original directory
  is not overwritten. Confirm restart separately. Fixed launchers and unsupported
  paths still require manual updates.
- External `--managed-web-config` gateways never expose local self-update
  endpoints or controls.

### Background lifecycle with `qwen daemon`

Instead of keeping a foreground terminal open, you can run and manage a local
Managed Agent instance in the background with `qwen daemon`:

```sh
# Start in the background and wait until ready (loopback uses state.json token by default)
qwen daemon start --managed --wait

# Optional custom data directory, approval mode, and external MySQL configuration
qwen daemon start --managed \
  --managed-data-dir /absolute/private/data \
  --managed-approval-mode auto-edit \
  --managed-db-url 'jdbc:mysql://127.0.0.1:3306/qwen_managed_agent?useSSL=false&allowPublicKeyRetrieval=true' \
  --managed-db-username qwen_managed \
  --managed-db-password-file /absolute/path/mysql.pw \
  --port 4170 \
  --wait

# Inspect running daemons ([managed-local] or [managed-local:only], --detail shows db=h2|mysql(...), full metadata in --json)
qwen daemon status
qwen daemon status --detail
qwen daemon status --json

# Tail or follow front-door, Java server, or Hosted Harness logs
qwen daemon logs --port 4170 --source daemon --follow
qwen daemon logs --port 4170 --source server --lines 100
qwen daemon logs --port 4170 --source harness --follow

# Gracefully stop (75s graceful window covering front door + sequential Harness & Java shutdown)
qwen daemon stop --port 4170

# Restart in place, replaying recorded port, hostname, data dir, approval mode, and workspaces
# (MySQL instances require --managed-db-* flags, QWEN_MANAGED_LOCAL_DB_*, or managed.database settings matching the bound target)
qwen daemon restart --port 4170
```

- **Authentication**: On loopback (`127.0.0.1`, `::1`, `localhost`), `qwen daemon start --managed`
  and `qwen daemon restart` allow omitting `--token` / `QWEN_SERVER_TOKEN` and
  reuse the persisted `publicToken` in `state.json`. On non-loopback binds
  (`--hostname 0.0.0.0`, etc.), an explicit `--token` or `QWEN_SERVER_TOKEN` is
  still required. Passing `--save-token` always requires an explicit token.
- **Database configuration and hygiene**: Both `qwen daemon start --managed`
  and `qwen daemon restart` accept `--managed-db-url`, `--managed-db-username`,
  `--managed-db-password`, and `--managed-db-password-file` (relative password
  file paths are resolved against the caller's working directory, and CLI
  `--managed-db-password` is forwarded to the detached child via
  `QWEN_MANAGED_LOCAL_DB_PASSWORD` instead of child `argv` while emitting a
  process-list warning). A relative `managed.database.passwordFile` in settings
  resolves against the detached instance's working directory (the primary
  `--workspace` for dual-track, or the caller directory for `--managed-only`);
  prefer absolute paths. Host `QWEN_MANAGED_LOCAL_DB_*` variables are preserved
  into the detached Managed process, while parent session and private
  attribution markers are stripped.
- **Safety guards**: Discovery records store only non-secret database metadata
  (`databaseEngine`, sanitized `databaseTarget`, and whether a password was set)
  and never store tokens, signing keys, or database credentials.
  `daemon start --managed` validates MySQL configuration before spawning and
  refuses to spawn a second instance against an already-active `dataDirectory`.
  `daemon restart` verifies MySQL configuration, target compatibility, password
  protection, and read-only storage metadata/directory compatibility before
  stopping the live daemon (so a MySQL daemon is never stopped when replacement
  credentials are missing, point to a different catalog, an empty password would
  replace a password-protected instance, a pre-upgrade record whose MySQL
  binding is only on disk would restart with an omitted password rather than an
  explicit empty password source, the recorded data directory is a symlink or
  non-directory, the resolved password contains NUL bytes, or its recorded
  storage metadata is corrupt or belongs to H2), refuses HTTPS instances,
  refuses self-terminating restarts invoked from inside a shell hosted by that
  daemon, and does not replay `--allow-origin` or `--channel` (`daemon start`
  does not support `--channel`). `daemon logs --source server|harness` rejects
  symlinked directories or log files.

## Workspaces and persistent data

The default private data directory is `<Qwen home>/managed-local`, normally
`~/.qwen/managed-local`. Override it with:

```sh
qwen serve --managed --managed-data-dir /absolute/private/data --open
```

The directory must be outside every project Git worktree (`~/` paths are
expanded against your home directory), cannot be your home or Qwen home
directory itself, cannot be inside a `.git` metadata directory, and must not
contain the platform path-list separator (`:` on POSIX, `;` on Windows). If
your home directory itself (`~/.git`) or a non-symlink `~/.qwen` (`~/.qwen/.git`)
contains Git metadata—for example a dotfiles repository—an untracked data
directory beneath it is allowed and automatically isolated with a private
`.gitignore` (`*`) and `GIT_CEILING_DIRECTORIES`; data tracked in the index,
`HEAD`, any branch, tag, or remote ref, reachable history, or pseudo-refs (for
example, a path `git reset --hard` could restore) and project repositories
remain rejected. Removing current tracking does not erase reachable history;
if the path was ever committed there, rewrite that history or choose a
different data directory. One launcher
may use it at a time; Java also holds an exclusive database file lock. Private
service ports and credentials remain stable across restarts. A private port
occupied by another application causes startup to fail; choose a different
fresh data directory or stop the conflicting service rather than editing
persisted facts.

Startup creates an application-owned default Workspace and its OWNER grant
through the existing idempotent Workspace API. To use an existing local project,
open **Workspace → Choose existing directory**, browse or enter its absolute
path, then add the folder. The service grants OWNER access and keeps existing files in place. New tasks start in the selected project. New imports are shared external directories: independent local installations can import the same project without transferring its parent or replacing an existing global storage marker. The parent remains the shared navigation and worktree-layout boundary within each installation. You can also create an empty Workspace.

In dual-track mode, the launch directory (or any `--workspace` directories passed on the command
line) remains available to Local sessions only and is not imported into Managed
storage automatically unless `--channel` binds a channel to that directory;
otherwise select local projects for Managed explicitly in the UI.
New import metadata is private to the installation under `runtime/imported-projects/<storage ID>/.qwen-managed-storage.json`; preserve it with the complete Managed data directory. Existing imports and application-owned storage retain their earlier marker contract; do not edit, delete, stash or commit those markers. Imported project files stay outside the private Managed data directory and require their own backup.

Shared projects allow the same editing conflicts as independent terminals. Use independent worktrees to isolate edits. Whole-storage migration, physical recovery and exclusive file-history rewind are unavailable for new shared imports; recovery of this installation's own Runtime processes remains available. Earlier imports are not converted automatically. See the [shared-project design](../design/2026-10-28-managed-local-shared-projects.md).

Local session history continues to use ordinary Qwen storage. It is separate
from the Managed data directory and is not included in a Managed-only backup.

Preserve the complete data directory together, including `state.json`,
`database/` (H2 mode), `runtime/`, `worker-home/`, and `workspaces/`. Settle or cancel
active work, close its Sessions, then stop the application before making a
filesystem backup. Durable original workers can outlive a control-plane exit;
confirm all Workspace writers have stopped. An unknown execution needs the
existing original-owner recovery procedure before an offline backup.
Credentials, database, worker history and Workspace identity belong to the same
installation. Restoring only a subset
can close recovery admission. Startup does not recreate a missing marker or
replace corrupt credentials. Service diagnostics are in `logs/`.

## Use an external or local MySQL database (optional)

By default `qwen serve --managed` stores control-plane state in the embedded H2
file database under `<dataDir>/database/managed.mv.db`. To use an existing local,
Docker, LAN, or cloud MySQL 8+ instance instead, prepare a dedicated empty
application database and user first:

```sql
CREATE DATABASE qwen_managed_agent
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_0900_ai_ci;
CREATE USER 'qwen_managed'@'%' IDENTIFIED BY 'replace-with-strong-password';
GRANT ALL PRIVILEGES ON qwen_managed_agent.* TO 'qwen_managed'@'%';
GRANT SELECT ON performance_schema.user_variables_by_thread TO 'qwen_managed'@'%';
FLUSH PRIVILEGES;
```

Then start `qwen serve --managed` with a **dedicated `--managed-data-dir`** (do
not reuse a data directory previously initialized for H2 or a different MySQL
catalog). Both loopback and remote `jdbc:mysql://` / `jdbc:mysql+srv://` URLs
are supported; the Java control plane still binds only to `127.0.0.1` with
signed authentication and local-process workers, and automatically configures
`STRICT_TRANS_TABLES`, `READ COMMITTED`, bounded timeouts, and Connector/J
statement caching.

### Configuration sources and precedence

Precedence is **CLI flags > dedicated environment variables > `~/.qwen/settings.json` (`managed.database`) > embedded H2**.
Ambient `SPRING_DATASOURCE_*` environment variables on the host continue to be
scrubbed so unrelated Spring projects never redirect Managed local storage.

1. **CLI flags + environment variable (recommended for one-off or scripted runs)**:

   ```sh
   QWEN_MANAGED_LOCAL_DB_PASSWORD='replace-with-strong-password' \
   qwen serve --managed \
     --managed-data-dir ~/.qwen/managed-local-mysql \
     --managed-db-url 'jdbc:mysql://127.0.0.1:3306/qwen_managed_agent?useSSL=false&allowPublicKeyRetrieval=true' \
     --managed-db-username qwen_managed \
     --open
   ```

   Or load the password from an owner-only (`chmod 600`) file with
   `--managed-db-password-file /path/to/mysql.pw` (or
   `QWEN_MANAGED_LOCAL_DB_PASSWORD_FILE`). `--managed-db-password` is also
   supported, but emits a stderr warning because CLI arguments are visible in
   process listings.

2. **Dedicated environment variables**:
   - `QWEN_MANAGED_LOCAL_DB_URL`
   - `QWEN_MANAGED_LOCAL_DB_USERNAME`
   - `QWEN_MANAGED_LOCAL_DB_PASSWORD` (mutually exclusive with `*_FILE`)
   - `QWEN_MANAGED_LOCAL_DB_PASSWORD_FILE`

3. **Operator settings (`~/.qwen/settings.json`)**:

   ```json
   {
     "managed": {
       "database": {
         "url": "jdbc:mysql://127.0.0.1:3306/qwen_managed_agent",
         "username": "qwen_managed",
         "passwordEnv": "MY_MYSQL_PASSWORD"
       }
     }
   }
   ```

   `managed.database` supports `url`, `username`, and one mutually exclusive
   password source (`passwordEnv`, `passwordFile`, or `password`). Like
   `managed.javaHome`, `managed.database` is restricted to User/System scopes
   and ignored when set in a repository's `.qwen/settings.json`.

### Guardrails and backups in MySQL mode

- **Credentials must not be embedded in the JDBC URL**: `userinfo@host` and
  `user=`/`password=` query parameters are rejected; pass credentials via the
  dedicated username/password options instead.
- **No H2/MySQL mixing in one data directory**: `storage-meta.json` records the
  bound database engine and sanitized target (`mysql://host:port/database`).
  Attempting to reopen an H2 directory in MySQL mode, reopen a MySQL directory
  in H2 mode, or switch MySQL catalogs in the same `--managed-data-dir` fails
  closed so workspaces, `state.json`, and durable workers stay consistent.
- **Backups and schema upgrades**: Flyway automatically initializes an empty
  catalog and applies incremental schema upgrades on startup (a downgrade starts
  only when every newer migration is marked compatible). Automatic H2 file
  snapshots are skipped in MySQL mode; back up the MySQL catalog with
  `mysqldump` alongside the Managed data directory.
- **No automatic H2 → MySQL migration**: Existing H2 data stays untouched in
  its own data directory; MySQL starts against its own catalog and data
  directory.

macOS supports native workers and same-boot durable adoption. Trusted whole-host
reboot recovery remains disabled in the local launcher. Unknown tool outcomes
retain existing original-owner recovery rules and are never blindly replayed.
This mode does not add automatic login-time startup or prevent laptop sleep.

## Build a distribution

These commands are for release builders, not end users. Build the CLI and Java
server from the same checkout with Node 22+, Java 21, and Maven 3.8.9+:

```sh
corepack pnpm install --frozen-lockfile
npm run build
npm run typecheck
npm run bundle
npm run prepare:package
mvn -f packages/sdk-java/qwencode/pom.xml -DskipTests -Dgpg.skip=true install
mvn -f packages/managed-agent-server/pom.xml verify
npm run package:managed-runtime -- \
  --target darwin-arm64 \
  --server-jar packages/managed-agent-server/server-local/target/qwen-managed-agent-server-local-0.1.0-alpha-exec.jar \
  --jre-home /verified/java-21-home \
  --out-dir /output/managed-runtime
```

The runtime builder only needs the matching server JAR, Java runtime and CLI
version from this checkout. It does not require built CLI assets or a Node
archive. By default it writes to
`packages/managed-agent-server/server/target/managed-runtime`, outside the CLI's
`dist/` assets. It emits the runtime archive and a per-archive `.sha256` file. The
normal CLI is built/released separately.

Build the lightweight runtime using the same server JAR with `--without-jre`
instead of `--jre-home`:

```sh
npm run package:managed-runtime -- \
  --target darwin-arm64 \
  --server-jar packages/managed-agent-server/server-local/target/qwen-managed-agent-server-local-0.1.0-alpha-exec.jar \
  --without-jre \
  --out-dir /output/managed-runtime
```

This emits `qwen-code-managed-runtime-lite-darwin-arm64.tar.gz` and its checksum.
The lightweight builder needs no Java input. For an optional complete distribution:

```sh
npm run package:standalone -- \
  --target darwin-arm64 \
  --node-archive /verified/node-v22-darwin-arm64.tar.gz \
  --managed-server-jar packages/managed-agent-server/server-local/target/qwen-managed-agent-server-local-0.1.0-alpha-exec.jar \
  --managed-jre-home /verified/java-21-home \
  --out-dir /output/managed-local
```

Use the complete extracted runtime home containing `bin/java`, `lib/modules`,
`release`, and `legal/`. A macOS JRE may place this under `Contents/Home`.
The builder checks Java major version, OS and architecture, includes its
licenses, and records the server SHA-256, CLI version, and pinned runtime
version in the payload manifest. The complete standalone uses `lib/managed-runtime/` and
emits `SHA256SUMS`. Verify publisher checksums of runtime inputs before building.
Windows and Bun managed execution is refused; the launcher requires Node 22+.

For an explicit runtime location,
`QWEN_MANAGED_LOCAL_RUNTIME_DIR=/absolute/managed-runtime` points the local
CLI directly at a directory containing `manifest.json` and `server.jar`
(plus `jre/` for the bundled edition).
It takes precedence over the colocated payload and versioned Qwen-home install.
An existing colocated payload takes precedence over the Qwen-home install.
A selected invalid or incomplete payload is never replaced by a different one.
A missing explicitly selected payload, mismatched runtime target version or
platform, wrong Java major version, or server checksum mismatch fails before
children start, except that an explicitly adopted path can cold-start from its
bound versioned cache even when the original operator directory is unavailable.
Only a missing default cache triggers JAR installation; existing damaged
payloads are not replaced. Maven is never run during application startup.

## Publish the first-use JAR

The `Release Managed server runtime` workflow builds from an already published
CLI release tag, using the SDK and server from that exact source revision. A
manual run must be dispatched from `main` and defaults to a dry run. It verifies
the CLI and Java module, builds the `central-release` profile, and retains the
JAR and checksum as workflow artifacts without changing public repositories.
The workflow selects the `-exec.jar` build output when present and falls back to
the main JAR for older tags; the public versioned JAR name stays unchanged.

After verifying the dry run, release operators can run the same tag with
`dry_run=false` through the protected `production-release` environment. The
workflow sets the server artifact version to the CLI version, publishes
the verified executable JAR plus its `.sha256` through that GitHub Release and the
existing versioned OSS mirror, and checks both public download channels against
the staged bytes. Existing assets are compared byte-for-byte and never replaced
with different content. Published CLI release events also run this workflow
automatically.

Runtime distribution requires the existing OSS upload credentials and GitHub
release access. It does not need Central publishing credentials or a GPG private
key, and does not check, publish or wait for the server coordinate on Central.
Maven still builds and fully verifies the SDK and server, including normal
dependency resolution. The existing `central-release` profile can
be used separately for signed Maven publication when required; that operation
does not gate runtime delivery.

The CLI downloads from OSS/GitHub, not Maven Central. It does not resolve the
SDK as a separate user dependency: the executable server JAR includes its Java
dependencies. Runtime assets must exist for the release-pinned runtime version
before the first-use download succeeds; later CLI releases can reuse that
version and its published assets. This PR's local validation does not publish
those assets or bypass the production release environment.

See the bilingual [design](../design/2026-10-20-managed-local-serve.md), the
[pure Managed local mode design](../design/2026-12-18-managed-local-managed-only.md),
and the [Web Shell one-click update design](../design/2026-12-22-managed-local-web-update.md)
for ownership boundaries and validation criteria, and the
[Java server reference](../../packages/managed-agent-server/README.md) for
operator-oriented MySQL deployments.
