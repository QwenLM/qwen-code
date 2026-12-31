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

Classify each mirror failure into one of five categories:

- `not_published`: HTTP `404`.
- `forbidden`: HTTP `403` (OSS returns `403` for unpublished objects, whereas
  GitHub Releases or a corporate proxy returns `403` on access/rate-limit
  refusal).
- `network`: other non-OK HTTP status (`429`, `5xx`, etc.), fetch transport
  failure, stream truncation, or timeout.
- `integrity`: invalid checksum file, SHA-256 mismatch, non-JAR magic header,
  or size-limit exceeded.
- `local`: local filesystem failures (`mkdtemp`, stream write `ENOSPC`/
  `EACCES`/`EROFS`, `readFile`, `open`, `writeFile`, `rename`), breaking out of
  the mirror loop immediately rather than retrying a full/unwritable disk.

When installation fails, emit a tailored message:

- Any `local` failure: state a local filesystem error and instruct the user to
  check free disk space and directory permissions at the target directory (or
  set `QWEN_MANAGED_LOCAL_RUNTIME_DIR`).
- Any `integrity` failure: state artifact verification failure and offer local
  overrides.
- Unpublished (`allUnpublished`: at least one mirror returned `404` and every
  mirror returned `404` or OSS `403`): explicitly state that release artifacts
  for `v<version>` are not published yet on the download mirrors, and suggest
  waiting for publication, setting `QWEN_MANAGED_LOCAL_RUNTIME_DIR`, or running
  `npm run dev:managed-local` from a source checkout.
- Both mirrors `403` (no `404`): do **not** claim the release is unpublished;
  state HTTP `403` likely indicates a proxy/firewall refusal, rate limit, or
  restricted mirror access (while noting OSS may also return 403 before
  publication) and include network/proxy guidance.
- All `network`: state a network or mirror error, suggest checking network /
  proxy settings, preinstalling a matching archive for offline use, setting
  `QWEN_MANAGED_LOCAL_RUNTIME_DIR`, or running `npm run dev:managed-local`.
- Mixed `not_published` + `network` or `forbidden` + `network`: state both
  observations clearly without mislabeling a `403` as "not found".

### 3. One-Command Local Development Launcher (`npm run dev:managed-local`)

Added as `"dev:managed-local": "node scripts/managed-local-dev.mjs"` in root
`package.json`.

#### CLI Interface

Launcher-specific flags (before `--`):

- `--java-home <dir>` / `--java-home=<dir>`: Explicit Java 21 home (fail-fast
  if invalid or not Java 21; never falls back).
- `--skip-java-build`: Skip SDK and server Maven builds; require an existing
  `packages/managed-agent-server/server-local/target/qwen-managed-agent-server-local-<ver>-exec.jar`.
- `--skip-js-build`: Skip the delegated Managed JS/Web Shell build; require an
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
   `SystemDefaults`, ignoring workspace settings, supporting JSONC, `$VAR`/
   `${VAR}` expansion matching core's `resolveEnvVarsInString` with home `.env`
   fallback and secret-var exclusions, and `~` expansion; rejecting non-string
   values).
4. Executables along `PATH` (skipping empty segments so `<cwd>/java` is never
   probed; resolving symlinks to their enclosing JDK home).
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
     (stripping XML comments and non-project nested blocks such as `<parent>`,
     `<dependencies>`, `<build>`, `<profiles>`, `<properties>`; failing closed
     on unresolved `${...}` placeholders or invalid coordinates).
   - Resolve the effective local Maven repository (`QWEN_MANAGED_MAVEN_REPO_LOCAL` override > `-Dmaven.repo.local` from
     `MAVEN_ARGS` > `MAVEN_OPTS` > `<localRepository>` in Maven settings >
     `~/.m2/repository`), expand a leading `~` in the override, and compare
     source tree mtime (`pom.xml`, `src/`) and
     the resolved `qwencode-sdk-<ver>.jar` against a worktree-scoped stamp file
     (`.qwen/managed-local-dev/sdk-java-stamp.json`, recording `repoRoot`,
     `sdkVersion`, `m2RepoDir`, and `m2JarMtimeMs`). The resolved path is
     passed explicitly via `-Dmaven.repo.local` so lookup and install never
     diverge. This prevents both stale cross-worktree `~/.m2` artifacts and
     unnecessary rebuilds when contributors use `-Dmaven.repo.local`.
   - When stale (and `--skip-java-build` is not set), run
     `mvn --batch-mode --no-transfer-progress -f packages/sdk-java/qwencode/pom.xml clean install -DskipTests -Dgpg.skip=true -Dmaven.javadoc.skip=true`
     with the discovered `JAVA_HOME`.
2. **Managed Agent Server (`packages/managed-agent-server`)**:
   - Parse project `<version>` from `packages/managed-agent-server/pom.xml`
     (failing closed on unresolved placeholders or child POMs without a direct
     project `<version>`).
   - Target artifact:
     `packages/managed-agent-server/server-local/target/qwen-managed-agent-server-local-<ver>-exec.jar`.
   - Rebuild when the JAR is missing, the sibling SDK was just reinstalled, or
     any POM/source file under `packages/managed-agent-server` (excluding
     `target/`, `verification/`, and `distribution/`) or shared runtime
     contracts under `packages/core/src/managed-runtime/contracts` is newer
     than the JAR, running
     `mvn --batch-mode --no-transfer-progress -f packages/managed-agent-server/pom.xml -pl server-local -am -Pmanaged-local-aot clean package -DskipTests -Dcheckstyle.skip=true -Dspotbugs.skip=true`.
3. **CLI JS Bundle (`dist/cli.js`)**:
   - Unless `--skip-js-build` is set, the launcher requires both `index.html` and `assets/` in either `dist/web-shell` or `packages/web-shell/dist`. An incomplete UI in both locations triggers the delegated build even if `dist/cli.js` is fresh. If the build stamp identifies the current CLI as a `--no-web` bundle, the launcher asks the build to recheck Web Shell inputs even when UI files exist. This keeps a newer CLI timestamp from masking an earlier UI edit.
   - When `--skip-js-build` is not set, build (`npm run build -- --managed --no-java`) if `dist/cli.js` is missing or older than the shared global build inputs (`GLOBAL_BUILD_INPUT_PATHS`: root `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `tsconfig.json`, `.npmrc`, `.pnpmfile.mjs`, `esbuild.config.js`, managed build recipe scripts, and `patches`), the OpenAPI spec (`packages/managed-agent-server/contracts/src/main/resources/openapi/managed-agent-public-api.openapi.json`), the runner inputs in `CLI_RUNNER_INPUT_PATHS` (`fleet.mjs` and `manager.mjs` under `scripts/ci/ephemeral-runner/`), bundle extras (`scripts/esbuild-shims.js`, `scripts/copy_bundle_assets.js`, `integrations/external-context/src`, `docs/users`), `packages/cli`, or any workspace package in the CLI dependency closure (transitively resolved from `packages/cli/package.json`, plus the `worker-gateway` / `generated-ui` extras; excluding `*.test.*`/`*.spec.*`/`__tests__`/`e2e`/`generated`/`junit.xml`). Incremental reuse and stage skipping are governed by the Managed build stamps in `.qwen/cache/managed-build-stamps.json`; the launcher samples the watched-source mtime before delegating (clamped to the build start) and records that baseline in `.qwen/managed-local-dev/js-build-stamp.json` after a successful pass, so content-identical touches converge even when `npm run bundle` skips rewriting `dist/cli.js`, while mid-build saves and future-dated sources still trigger a rebuild.
   - The launcher ignores TypeScript cache files (`*.tsbuildinfo`). It checks directory timestamps under `docs/users` to detect deleted or renamed documents. If the entire directory disappears, the launcher requests a rebuild when `dist/bundled/qc-helper/docs` still contains files.
4. **Runtime Directory Staging**:
   - Resolve `cliVersion` with the spawned CLI's exact precedence
     (`env.CLI_VERSION || package.json.version`), so the staged manifest always
     matches `getCliVersion()`.
   - Reuse existing `runtimeDir` when it is a recognizable managed-runtime
     payload whose `manifest.json` matches `cliVersion`, `target`,
     `javaSource: 'system'`, and the SHA-256 of `server.jar` matches the built
     `-exec.jar`.
   - Otherwise stage into a temporary sibling directory using
     `copyManagedLocalRuntime({ destination, serverJar, version, target, runtime: 'node' })`
     from `scripts/managed-local-package.js` and swap into place. To prevent
     accidental data loss from a mistyped `--runtime-dir`, refuse filesystem
     roots, `repoRoot`/`homeDir` and any of their ancestors (checked after
     canonicalizing symlinks), non-directory/broken-symlink paths, and any
     existing non-empty directory that is not strictly a previously staged
     managed-runtime payload (`manifest.json` with `schemaVersion: 1` +
     `server.jar`, and no unexpected extra entries).
5. **Launch**:
   - `runManagedLocalDev` is `async` so all pre-launch validation failures are
     caught by the CLI entry block and formatted cleanly as
     `[dev:managed-local] Error: ...` without raw stack frames.
   - Spawn `node dist/cli.js serve --managed ...passthroughArgs` with
     `JAVA_HOME` and `QWEN_MANAGED_LOCAL_RUNTIME_DIR` set and `stdio: 'inherit'`,
     forwarding `SIGINT`/`SIGTERM` and propagating exit status.

### 4. Release Workflow Root-Cause Fixes

1. **Fix Javadoc HTML error in `BrokerValues.java:113` and enforce Javadoc in PR CI**:
   - Escape `binding id (<=128)` as `binding id ({@code <=128})` (matching line
     80 of the same file) so `mvn clean verify -Pcentral-release` passes
     `maven-javadoc-plugin:jar` without disabling the Javadoc gate.
   - Add a `Verify Managed Agent Server Javadoc` step in
     `.github/workflows/sdk-java.yml` (`jobs.test`, Linux + Java 21) running
     `mvn --batch-mode --no-transfer-progress -pl '!verification' -Pcentral-release -DskipTests -Dgpg.skip=true -Dcheckstyle.skip=true package`
     so malformed Javadoc HTML is caught at PR time rather than on release tags.
2. **Harden `.github/workflows/release-managed-runtime.yml` against Maven
   Central 429 rate-limiting on cold caches**:
   Define `MAVEN_RETRY_FLAGS` in `jobs.release.env` and pass it explicitly on
   every `mvn` command line (alongside logging `mvn --version`):
   ```yaml
   MAVEN_RETRY_FLAGS: '-Daether.connector.basic.threads=2 -Daether.connector.http.retryHandler.count=8 -Daether.connector.http.retryHandler.interval=10000 -Daether.connector.http.retryHandler.serviceUnavailable=429,502,503,504'
   ```
   - Works on all Maven versions without depending on `MAVEN_ARGS`, and prints
     `mvn --version` in the log so the active Maven/Resolver version is
     observable.
   - Reduces burst concurrency on tag-scoped cold-cache runs from 5 to 2
     connections.
   - Extends linear HTTP retry backoff to 360 s (`10+20+30+40+50+60+70+80 =
360 s`, 6 minutes, vs. ~30 s default) while keeping Resolver's 300 000 ms
     default `intervalMax` so long `Retry-After` headers are honored instead of
     aborting retries.
   - Explicitly covers `429,502,503,504` (widening Resolver 1.9's `429,503`
     default while preserving Resolver 2.0's `429,502,503,504` default).
   - Keeps official Maven Central resolution, preserves `ubuntu-latest`, keeps
     every test and Javadoc gate intact, avoids mentioning
     `repo.maven.apache.org`, and stays well under the workflow-size growth
     allowance.
3. **Update workflow meta-tests**:
   Pin `MAVEN_RETRY_FLAGS` on every release `mvn` step, `mvn --version`
   logging, and the PR-time `Verify Managed Agent Server Javadoc` step in
   `scripts/tests/managed-runtime-release.test.js` (and keep `sdk-java.yml`
   Maven-step counts synchronized in `scripts/tests/sdk-java-workflow.test.js`).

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
