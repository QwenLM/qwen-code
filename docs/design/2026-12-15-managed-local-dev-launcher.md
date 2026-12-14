# Local Managed Agent Zero-Friction Setup, `managed.javaHome`, and Release Diagnostics

[English](2026-12-15-managed-local-dev-launcher.md) | [简体中文](2026-12-15-managed-local-dev-launcher.zh-CN.md)

Status: Proposed (Slice P1-3 of Local Managed Agent Dogfooding)

## Problem and Motivation

Starting local Managed Agent (`qwen serve --managed`) from a source checkout or
on a newly released CLI version whose server JAR has not been published yet
currently hits three friction points:

1. **Multi-step manual assembly from source**: Developers must manually install
   the sibling Java SDK (`packages/sdk-java/qwencode`) into the local Maven
   repository to prevent stale same-version artifacts in `~/.m2`, package
   `packages/managed-agent-server` (`server` `-exec.jar`), build and bundle the
   Node CLI (`dist/cli.js`), stage a version-matched `managed-runtime` directory
   with `manifest.json` and SHA-256 digest via `scripts/managed-local-package.js`,
   and finally invoke `node dist/cli.js serve --managed` with both `JAVA_HOME`
   and `QWEN_MANAGED_LOCAL_RUNTIME_DIR`.
2. **Multi-JDK workstations and opaque diagnostics**: `resolveSystemJava()` only
   reads `JAVA_HOME` and `PATH`, has no persistent user/system setting, and
   collapses a wrong Java major version (for example default JDK 27 on a host
   that also has JDK 21 installed) into `"Could not verify Java 21 at <path>"`
   without reporting the detected version or actionable setup commands.
   Similarly, when a release version's server JAR is not yet published (OSS
   HTTP 403 / GitHub Release HTTP 404, as observed on `v0.30.0`), the download
   error does not distinguish an unpublished release from a network outage or
   point developers to `npm run dev:managed-local` /
   `QWEN_MANAGED_LOCAL_RUNTIME_DIR`.
3. **Silent release-workflow failures blocking published JARs**: Inspection of
   recent `release-managed-runtime.yml` runs on `QwenLM/qwen-code` shows
   consecutive failures across `v0.29.7`–`v0.30.0` from two concrete root
   causes:
   - `v0.29.7`–`v0.29.10` failed in `Verify the executable JAR and publication
profile` (`mvn clean verify -Pcentral-release`) because
     `packages/managed-agent-server/contracts/src/main/java/com/alibaba/qwen/code/runtimebroker/BrokerValues.java:113`
     contained unescaped `<=128` in Javadoc (`error: malformed HTML`).
   - `v0.30.0` failed in `Verify and install the SDK from the same source` on
     `ubuntu-latest` because tag-scoped runs start with a cold Maven cache and
     Maven Resolver's default retry handler (`count=3`, 5 concurrent threads)
     exhausted in ~65 seconds against Maven Central `HTTP 429 Too Many
Requests`.

## Goals

- Provide a single command, `npm run dev:managed-local`
  (`scripts/managed-local-dev.mjs`), that discovers Java 21, incrementally
  builds only stale Java/JS artifacts, stages a version- and SHA-256-matched
  lite `managed-runtime` payload via `scripts/managed-local-package.js`, and
  launches `node dist/cli.js serve --managed` with passthrough CLI flags.
- Add an optional `managed.javaHome` setting restricted to operator-owned
  scopes (`User`, `System`, `SystemDefaults`), never honoring workspace
  settings.
- Improve `resolveSystemJava()` and `installManagedLocalRuntime()` diagnostics
  to report exact detected Java versions, clearly separate unpublished releases
  (HTTP 403/404) from network/mirror failures and integrity failures, and point
  users/developers to concrete remedies.
- Fix both verified root causes behind the recent `release-managed-runtime.yml`
  missing-JAR incidents without disabling any test or Javadoc gate, and pin the
  hardening in workflow meta-tests.

## Non-Goals / Slice Boundaries

To avoid colliding with sibling dogfooding slices, this change strictly does
**not** modify:

- `packages/cli/src/serve/managed-local-serve.ts` (Slices P1-1 / P1-2)
- `packages/cli/src/commands/serve.ts` (Slice P1-2)
- `packages/cli/src/serve/managed-local-models.ts` (Slice P2-1)
- `packages/managed-agent-server/persistence/src/main/resources/db/managed-schema/V1__managed_schema.sql`
  (Slice P2-2)
- `packages/web-shell/**` (Slices P1-4 / P2-3)

## Design

### 1. `managed.javaHome` Setting Schema and Trust Boundary

- Define `MANAGED_SETTINGS_SCHEMA` in a dedicated module
  `packages/cli/src/config/managed-settings-schema.ts` and attach
  `managed: MANAGED_SETTINGS_SCHEMA` in `packages/cli/src/config/settingsSchema.ts`
  (keeping `settingsSchema.ts` net line growth well within the 5,000-line
  production file-size ratchet).
- Add `{ section: 'managed', key: 'javaHome' }` to
  `WORKSPACE_RESTRICTED_SETTINGS` in `packages/cli/src/config/settingsUtils.ts`.
  This single list drives:
  - merge-time stripping of workspace `managed.javaHome` values;
  - user-facing warnings when a workspace file attempts to set it;
  - TUI dialog filtering for Workspace scope;
  - daemon workspace-settings write rejection (`workspace_restricted_setting`).
- Regenerate `packages/vscode-ide-companion/schemas/settings.schema.json` via
  `npm run generate:settings-schema`.

### 2. Runtime Java 21 Resolution and Download Diagnostics

#### `packages/cli/src/serve/managed-local-runtime.ts`

`resolveSystemJava()` enforces the following deterministic precedence:

1. **Explicit `JAVA_HOME` environment variable** (highest priority). If set and
   missing `bin/java`, unexecutable, or not Java 21, fail immediately without
   silently falling back to settings or `PATH`.
2. **Operator settings `managed.javaHome`**. Loaded via
   `loadSettings(process.cwd(), { consumeCorruptionEnvVars: false, skipLoadEnvironment: true, skipWorkspaceSettings: true, workspaceTrusted: false })`,
   so only `SystemDefaults -> User -> System` scopes are read and workspace
   files are never consulted. Leading `~` / `~/` expands to `os.homedir()`.
   Whitespace-only strings are treated as unset; non-string or invalid
   configured paths fail fast and explicitly attribute the source to
   `managed.javaHome`.
3. **First executable `java` on `PATH`**. Empty `PATH` segments are skipped so
   the current working directory is never probed accidentally.

Version verification runs `<java> -XshowSettings:properties -version` (bounded
by the existing 10 s timeout and 64 KiB buffer):

- If the command fails/times out or omits `java.specification.version`, report
  `Could not verify Java 21 at <java> (from <source>).`
- If `java.specification.version` parses to a value other than `21` (for
  example `27`), report `Found Java <detected> at <java> (from <source>), but
Java 21 is required.`
- Every failure appends actionable guidance naming `JAVA_HOME=/path/to/jdk-21`,
  `"managed.javaHome"` in `~/.qwen/settings.json`, and putting Java 21 first on
  `PATH`.
- `process.env` reads inside `managed-local-runtime.ts` stay strictly at the
  existing allowlisted counts (`JAVA_HOME: 1`, `PATH: 1`,
  `QWEN_MANAGED_LOCAL_RUNTIME_DIR: 1`) verified by `process-env-guard.test.ts`.

Missing or invalid runtime directory errors also include `npm run
dev:managed-local` alongside `QWEN_MANAGED_LOCAL_RUNTIME_DIR`.

#### `packages/cli/src/serve/managed-local-download.ts`

Classify each mirror failure into one of three categories:

- `not_published`: HTTP `403` or `404` (OSS returns `403` or `404` for
  unpublished objects; GitHub Releases returns `404`).
- `network`: non-403/404 HTTP status (`429`, `5xx`, etc.), fetch transport
  failure, or timeout.
- `integrity`: invalid checksum file, SHA-256 mismatch, non-JAR magic header,
  or size-limit exceeded.

When all mirrors fail, emit a tailored message:

- All `not_published`: explicitly state that release artifacts for `v<version>`
  are not published yet on the download mirrors, and suggest waiting for
  publication, setting `QWEN_MANAGED_LOCAL_RUNTIME_DIR`, or running
  `npm run dev:managed-local` from a source checkout.
- All `network`: state a network or mirror error, suggest checking network /
  proxy settings, preinstalling a matching archive for offline use, setting
  `QWEN_MANAGED_LOCAL_RUNTIME_DIR`, or running `npm run dev:managed-local`.
- Mixed `not_published` + `network`: state both observations clearly so an
  offline mirror is not misdiagnosed as an unpublished release (or vice versa).
- Any `integrity` failure without pure unavailability/network cause: state
  artifact verification failure and offer the same local overrides.

### 3. One-Command Local Development Launcher (`npm run dev:managed-local`)

Added as `"dev:managed-local": "node scripts/managed-local-dev.mjs"` in root
`package.json`.

#### CLI Interface

Launcher-specific flags (before `--`):

- `--java-home <dir>` / `--java-home=<dir>`: Explicit Java 21 home (fail-fast
  if invalid or not Java 21; never falls back).
- `--skip-java-build`: Skip SDK and server Maven builds; require an existing
  `packages/managed-agent-server/server/target/qwen-managed-agent-server-<ver>-exec.jar`.
- `--skip-js-build`: Skip JS `npm run build` and `npm run bundle`; require an
  existing `dist/cli.js`.
- `--runtime-dir <dir>` / `--runtime-dir=<dir>`: Override the staged runtime
  cache directory (default:
  `.qwen/managed-local-dev/managed-runtime/<cliVersion>/<target>`).
- `--dry-run` / `--prepare-only`: Complete Java 21 discovery, incremental
  builds, and runtime staging, print the resolved launch plan, and exit 0
  without starting the long-running server.
- `--help` / `-h`: Print launcher usage and exit 0.

All other arguments (and everything after `--`) are forwarded verbatim to
`node dist/cli.js serve --managed ...` (e.g., `--port 4180`,
`--managed-data-dir /tmp/managed-dev`, `--open`).

#### Java 21 Discovery Order

Every candidate is authoritatively validated via
`<home>/bin/java -XshowSettings:properties -version` asserting
`java.specification.version = 21`:

1. `--java-home` (strict fail-fast on mismatch or missing binary).
2. `JAVA_HOME` (if non-21, warn and continue probing remaining candidates).
3. `managed.javaHome` from operator settings (`System` > `User` >
   `SystemDefaults`, ignoring workspace settings, supporting JSONC and `~`).
4. Executables along `PATH` (resolving symlinks to their enclosing JDK home).
5. Common multi-JDK installation directories (with a fast `release` file
   pre-filter to avoid spawning unrelated binaries):
   - `$HOME/opt`, `$HOME/.sdkman/candidates/java`, `$HOME/.jenv/versions`,
     `$HOME/.asdf/installs/java`, `$HOME/.mise/installs/java`, `$HOME/.jdks`
   - `/usr/lib/jvm`, `/usr/java`, `/opt/java`, `/opt`
   - On macOS: `/usr/libexec/java_home -v 21`,
     `/Library/Java/JavaVirtualMachines/*/Contents/Home`,
     `$HOME/Library/Java/JavaVirtualMachines/*/Contents/Home`,
     `/opt/homebrew/opt/openjdk@21`, `/usr/local/opt/openjdk@21`

If no Java 21 is found, the error summarizes all probed candidates and their
detected versions.

#### Incremental Build & Runtime Staging

1. **Java SDK (`packages/sdk-java/qwencode`)**:
   - Parse project `<version>` from `packages/sdk-java/qwencode/pom.xml`
     (stripping XML comments and `<parent>` blocks).
   - Compare source tree mtime (`pom.xml`, `src/`) and local repository artifact
     `qwencode-sdk-<ver>.jar` against a worktree-scoped stamp file
     (`.qwen/managed-local-dev/sdk-java-stamp.json`). Recording the worktree
     root and installed artifact mtime guarantees that a stale same-version JAR
     installed by another worktree into `~/.m2` triggers a fresh install.
   - When stale (and `--skip-java-build` is not set), run
     `mvn --batch-mode --no-transfer-progress -f packages/sdk-java/qwencode/pom.xml install -DskipTests -Dgpg.skip=true -Dmaven.javadoc.skip=true`
     with the discovered `JAVA_HOME`.
2. **Managed Agent Server (`packages/managed-agent-server`)**:
   - Parse project `<version>` from `packages/managed-agent-server/pom.xml`
     (after stripping `<parent>` so Spring Boot's version is never matched).
   - Target artifact:
     `packages/managed-agent-server/server/target/qwen-managed-agent-server-<ver>-exec.jar`.
   - Rebuild when the JAR is missing, the sibling SDK was just reinstalled, or
     any POM/source file under `packages/managed-agent-server` (excluding
     `target/` and `verification/`) or shared runtime contracts under
     `packages/core/src/managed-runtime/contracts` is newer than the JAR,
     running
     `mvn --batch-mode --no-transfer-progress -f packages/managed-agent-server/pom.xml -pl server -am package -DskipTests -Dcheckstyle.skip=true -Dspotbugs.skip=true`.
3. **CLI JS Bundle (`dist/cli.js`)**:
   - When `--skip-js-build` is not set, build (`npm run build -- --cli-only` +
     `npm run bundle`) if `dist/cli.js` is missing or older than root
     `package.json`, `esbuild.config.js`, `scripts/copy_bundle_assets.js`,
     `packages/cli`, or any workspace package in the CLI dependency closure
     (transitively resolved from `packages/cli/package.json`, plus the
     `--cli-only` extras; excluding `*.test.*`/`*.spec.*`/`__tests__`/`e2e`/
     `generated`/`junit.xml`).
4. **Runtime Directory Staging**:
   - Read current CLI version from root `package.json`.
   - Reuse existing `runtimeDir` when `manifest.json` matches `cliVersion`,
     `target`, `javaSource: 'system'`, and the SHA-256 of the built `-exec.jar`
     and `server.jar` matches `serverSha256`.
   - Otherwise stage into a temporary sibling directory using
     `copyManagedLocalRuntime({ destination, serverJar, version, target, runtime: 'node' })`
     from `scripts/managed-local-package.js` and swap into place. To prevent
     accidental data loss from a mistyped `--runtime-dir`, replacing an existing
     non-empty directory without `manifest.json` (or a non-directory path) is
     refused.
5. **Launch**:
   - Spawn `node dist/cli.js serve --managed ...passthroughArgs` with
     `JAVA_HOME` and `QWEN_MANAGED_LOCAL_RUNTIME_DIR` set and `stdio: 'inherit'`,
     forwarding `SIGINT`/`SIGTERM` and propagating exit status.

### 4. Release Workflow Root-Cause Fixes

1. **Fix Javadoc HTML error in `BrokerValues.java:113`**:
   Escape `binding id (<=128)` as `binding id ({@code <=128})` (matching line
   80 of the same file) so `mvn clean verify -Pcentral-release` passes
   `maven-javadoc-plugin:jar` without disabling the Javadoc gate.
2. **Harden `.github/workflows/release-managed-runtime.yml` against Maven
   Central 429 rate-limiting on cold caches**:
   Add `MAVEN_ARGS` to `jobs.release.env`:
   ```yaml
   MAVEN_ARGS: '-Daether.connector.basic.threads=2 -Daether.connector.http.retryHandler.count=6 -Daether.connector.http.retryHandler.interval=10000 -Daether.connector.http.retryHandler.intervalMax=60000 -Daether.connector.http.retryHandler.serviceUnavailable=429,503'
   ```
   - Reduces burst concurrency on tag-scoped cold-cache runs from 5 to 2
     connections.
   - Expands HTTP 429/503 retry coverage across transient rate-limit windows
     (~5 minutes of backoff instead of ~35 seconds).
   - Keeps official Maven Central resolution, preserves `ubuntu-latest`, keeps
     every test and Javadoc gate intact, avoids mentioning
     `repo.maven.apache.org`, and stays well under the workflow-size growth
     allowance.
3. **Update workflow meta-tests**:
   Add a contract assertion in `scripts/tests/managed-runtime-release.test.js`
   pinning the `jobs.release.env.MAVEN_ARGS` 429/503 retry and concurrency
   settings.

## Acceptance Criteria

1. `npm run generate:settings-schema` produces a clean, committed
   `packages/vscode-ide-companion/schemas/settings.schema.json` with
   `managed.javaHome`.
2. Workspace `managed.javaHome` is stripped, warned, and rejected by workspace
   settings write guards; `User` and `System` scopes are honored when
   `JAVA_HOME` is unset, while `JAVA_HOME` remains strictly authoritative.
3. On a machine whose default `PATH` points to JDK 27 with JDK 21 installed at
   `~/opt/jdk-21.0.9+10`:
   - `resolveSystemJava()` with unset `JAVA_HOME` and unset `managed.javaHome`
     reports `Found Java 27 at ... (from PATH), but Java 21 is required` with
     `JAVA_HOME` / `managed.javaHome` instructions.
   - `npm run dev:managed-local -- --dry-run` automatically discovers JDK 21,
     assembles a version- and SHA-256-matched `managed-runtime` directory, and
     passes `resolveManagedLocalRuntime()` verification.
4. `installManagedLocalRuntime()` distinguishes HTTP 403/404 unpublished
   releases from network/timeout failures and suggests
   `npm run dev:managed-local` and `QWEN_MANAGED_LOCAL_RUNTIME_DIR`.
5. `mvn -f packages/managed-agent-server/pom.xml package -Pcentral-release
-DskipTests -Dgpg.skip=true` passes `maven-javadoc-plugin:jar` across all
   modules with zero Javadoc errors.
6. `npm run build && npm run typecheck`, `check:serve-boundary`,
   `check:serve-fast-path-bundle`, `ts-file-size-ratchet`, and all targeted
   CLI/scripts unit and workflow meta-tests pass.
