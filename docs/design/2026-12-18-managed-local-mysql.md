# MySQL Support for Managed Agent Local Mode (`qwen serve --managed`)

[English](2026-12-18-managed-local-mysql.md) | [简体中文](2026-12-18-managed-local-mysql.zh-CN.md)

Status: Implemented. Date: 2026-12-18.

## Problem and Current State

`qwen serve --managed` starts the fused local daemon, Managed Agent Java control
plane (`managed-local` Spring profile), and Hosted Harness in a single command.
Today its control-plane database is unconditionally pinned to an embedded H2
file database (`<dataDir>/database/managed.mv.db`), enforced across three
layers:

1. **CLI flag surface**: `SUPPORTED_MANAGED_LOCAL_FLAGS` exposes no database
   configuration options, and operator settings under `managed.*` only include
   `managed.javaHome`.
2. **Launcher environment scrub**: `managedLocalJavaEnvironment()` scrubs
   ambient `SPRING_*` environment variables so unrelated host configuration
   cannot redirect local persistence.
3. **Java `managed-local` profile**: `ManagedLocalConfiguration` rejects any
   `spring.datasource.url` that does not byte-match the private H2 file URL,
   hardcodes `org.h2.Driver`, and creates `<dataDir>/database/`. In addition,
   CLI pre-upgrade backup (`managed-local-storage-doctor.ts`), failure
   diagnostics, and the WebShell local ops card (`ManagedLocalOpsCard.tsx`)
   assume H2 file storage.

Meanwhile, the packaged `qwen-managed-agent-server` executable JAR already ships
`com.mysql:mysql-connector-j`, `org.flywaydb:flyway-mysql`, `Druid`,
`ManagedDataSourceDefaults.applyMySqlDefaults(...)`, and the full Flyway +
`ManagedSchema` validation pipeline for MySQL 8. Operators who want to back
`qwen serve --managed` with an existing local, Docker, LAN, or cloud MySQL
instance currently cannot do so without switching to the full multi-process
reference deployment.

## Goals and Scope

### In Scope

1. **Explicit MySQL configuration across CLI, environment, and operator
   settings** (without lifting the ambient `SPRING_*` scrub):
   - CLI options (require `--managed`): `--managed-db-url`,
     `--managed-db-username`, `--managed-db-password`,
     `--managed-db-password-file`.
   - Dedicated environment variables: `QWEN_MANAGED_LOCAL_DB_URL`,
     `QWEN_MANAGED_LOCAL_DB_USERNAME`, `QWEN_MANAGED_LOCAL_DB_PASSWORD`,
     `QWEN_MANAGED_LOCAL_DB_PASSWORD_FILE`.
   - Operator settings under `managed.database` (`url`, `username`, `password`,
     `passwordEnv`, `passwordFile`), restricted to User / System /
     SystemDefaults scopes and stripped from Workspace settings just like
     `managed.javaHome`.
2. **Java `managed-local` profile support for MySQL**:
   - Allow `ManagedLocalConfiguration` to configure either the private H2 file
     database (unchanged default) or a validated MySQL JDBC URL
     (`jdbc:mysql://...` or `jdbc:mysql+srv://...`, local or remote).
   - Apply `ManagedDataSourceDefaults.applyMySqlDefaults(...)` so MySQL
     connections automatically receive `STRICT_TRANS_TABLES`, `READ COMMITTED`,
     bounded timeouts, and Connector/J statement caching.
   - Preserve all local security invariants: loopback HTTP listeners, signed
     auth, private `local-process` workspaces/runtime under `<dataDir>`, H2
     console disabled, driver pinning, and fail-closed rejection of embedded
     URL credentials, system catalogs, and unsafe Connector/J parameters.
3. **End-to-end local lifecycle adaptation**:
   - Prevent silent cross-backend or cross-catalog reuse of the same
     `--managed-data-dir` by recording `databaseEngine` and sanitized
     `databaseTarget` in `storage-meta.json` and refusing mismatches fail-closed.
   - Skip H2 file creation and H2 pre-upgrade file snapshots in MySQL mode while
     providing MySQL-aware startup failure diagnosis and secret redaction.
   - Expose optional `databaseEngine` and sanitized `databaseTarget` in
     `/managed/local/ops/status` and render MySQL accurately in
     `ManagedLocalOpsCard` without displaying `H2 database: 0 B`.
4. **Documentation and verification**:
   - Update English and Chinese user docs (`docs/users/managed-local-serve*.md`,
     `docs/users/qwen-serve-config*.md`), regenerate `settings.schema.json`,
     and verify with Java unit tests, CLI/settings/WebShell unit tests, and
     real database end-to-end startup verification.

### Out of Scope

- Migrating existing H2 data to MySQL (users start MySQL with a fresh catalog
  and dedicated `--managed-data-dir`).
- Installing, starting, stopping, or backing up `mysqld` automatically (users
  connect to an existing MySQL server and manage MySQL backups with standard
  tools such as `mysqldump`).
- Multi-writer or multi-control-plane sharing of a single `--managed-data-dir`
  or single MySQL catalog across multiple `qwen serve --managed` instances.
- Relaxing `managed-local` loopback listener, signed auth, or private local
  workspace invariants.

## Design Decisions and Rationale

### 1. Configuration Surface and Precedence

Precedence is strictly **CLI flags > dedicated environment variables > operator
settings (`System` > `User` > `SystemDefaults`) > default embedded H2**.

- **Ambient `SPRING_*` remains scrubbed**: `managedLocalJavaEnvironment()`
  continues stripping `SPRING_*`, `SERVER_*`, `MANAGEMENT_*`,
  `JAVA_TOOL_OPTIONS`, `JDK_JAVA_OPTIONS`, `_JAVA_OPTIONS`, `QWEN_HOSTED_*`,
  `QWEN_SERVER_TOKEN`, non-telemetry `QWEN_MANAGED_AGENT_*`, and
  `QWEN_MANAGED_LOCAL_DB_*` before injecting only the resolved
  `SPRING_DATASOURCE_*` values for MySQL mode. This guarantees that shell
  exports left over from other Spring projects never hijack local Managed
  storage.
- **Harness environment hygiene**: `QWEN_MANAGED_LOCAL_DB_*` and
  `SPRING_DATASOURCE_*` are stripped from the Hosted Harness child environment
  because the Harness persists through the control plane's HTTP Session Store
  and never needs database credentials. When `managed.database.passwordEnv` is
  configured, the resolver always reports that variable name even if a
  higher-priority CLI/env/file password wins; the launcher deletes that variable
  plus `QWEN_MANAGED_LOCAL_DB_*` and `SPRING_DATASOURCE_*` from the launcher's
  environment before spawning any child, so the fused local daemon, Java,
  Harness, Runtime workers, and local ACP/Workspace shells never inherit
  database credentials. The daemon also applies the same key exclusion to
  effective runtime environment snapshots after loading env files and after
  reloading overrides and scrubs the reloaded process environment, so a home or
  workspace `.env` cannot reintroduce a configured password into local ACP. The
  ACP and Hosted Harness children also receive a marker carrying the exclusion
  spec (prefixes plus the configured `passwordEnv` name, even when a CLI
  password won), and settings environment loading and reloading skip those
  keys and the marker itself, so the children cannot restore them during ACP or
  Harness startup or later workspace-settings reloads.
- **No silent fallback to H2 on partial config**: Providing any username or
  password option/env/setting without a database URL fails fast before touching
  `<dataDir>`, preventing accidental writes into H2 when the operator intended
  MySQL.
- **Password handling**:
  - Within each layer, conflicting password sources are rejected (CLI:
    `--managed-db-password` vs `--managed-db-password-file`; Env:
    `QWEN_MANAGED_LOCAL_DB_PASSWORD` vs `QWEN_MANAGED_LOCAL_DB_PASSWORD_FILE`;
    Settings: `password` vs `passwordEnv` vs `passwordFile`).
  - Passing `--managed-db-password` emits a stderr process-list visibility
    warning (matching `--token`) without echoing the password.
  - Password files must be regular non-symlink files (`<= 16 KiB`) with
    owner-only permissions on POSIX (`(mode & 0o077) === 0`); only a single
    trailing `\r?\n` is stripped.
  - When `managed.database.passwordEnv` is configured, the referenced
    environment variable must be defined (fail-closed if unset).
  - An explicitly empty password (`""`) or omitted password across all layers
    resolves to `""` to support passwordless local development MySQL setups.
    The resolver also reports whether any password source was configured
    (including an explicitly empty one), so restart guards can distinguish an
    explicit passwordless choice from an omitted password.
  - The final resolved password is validated in the shared resolver before
    returning: NUL bytes (`\0`) are rejected with an error that omits the
    password contents (covering password files such as UTF-16LE content, CLI,
    env, and settings), so both start preflight and the restart guard fail
    before spawning or stopping anything.
  - Any non-empty resolved password is added to `localOps.redactedSecrets` and
    startup failure diagnosis redaction so logs and diagnostics never leak it;
    configured passwords shorter than eight characters are redacted as
    standalone tokens in the ops log reader.

### 2. URL Validation and Java `ManagedLocalConfiguration`

Both the CLI (`managed-local-database.ts`) and Java
(`ManagedLocalConfiguration.java`) enforce the same fail-closed MySQL URL rules:

- Allowed schemes: `jdbc:mysql://` and `jdbc:mysql+srv://` (both loopback and
  remote hosts supported; no whitespace or control characters).
- Authority must be non-empty and must not contain `userinfo@`.
- Path must specify a non-empty database/catalog name and must not target MySQL
  system catalogs (`mysql`, `sys`, `information_schema`, `performance_schema`).
  After percent-decoding, the catalog must not contain `/`, `?`, `#`, whitespace,
  or control characters (including C1 `0x7f–0x9f`), so a sanitized
  `databaseTarget` never carries query or fragment delimiters.
- Query parameters (checked case-insensitively on both raw and percent-decoded
  names) must not embed credentials (`user`, `password`) or unsafe Connector/J
  class-loading / deserialization / local-file parameters (`autoDeserialize`,
  `queryInterceptors`, `statementInterceptors`, `allowLoadLocalInfile`,
  `allowUrlInLocalInfile`, `allowLoadLocalInfileInPath`, `socketFactory`,
  `authenticationPlugins`, `defaultAuthenticationPlugin`,
  `authenticationWebAuthnCallbackHandler`,
  `authenticationOpenidConnectCallbackHandler`, `logger`,
  `profilerEventHandler`, `clientInfoProvider`, `serverConfigCacheFactory`,
  `parseInfoCacheFactory`, `queryInfoCacheFactory`, `exceptionInterceptors`,
  `connectionLifecycleInterceptors`, `propertiesTransform`,
  `loadBalanceExceptionChecker`, `loadBalanceStrategy`,
  `ha.loadBalanceStrategy`, `haLoadBalanceStrategy`,
  `serverRSAPublicKeyFile`, `trustCertificateKeyStoreUrl`,
  `clientCertificateKeyStoreUrl`, `ociConfigFile`, `idTokenFile`, the nth-factor
  credential properties `password1`, `password2`, `password3`, the named-pipe
  local-file properties `protocol`, `path`, `namedPipePath`, and the
  target-changing properties `host`, `port`, `dbname`, `address`, `dnsSrv`). Both
  copies of the denylist are pinned to one shared fixture,
  `packages/managed-agent-server/verification/src/test/resources/managed-local/mysql-disallowed-query-params.txt`;
  the CLI and Java test suites each assert set equality with it and that every
  entry is rejected, so the two copies cannot drift silently.
- A raw `+` in the catalog path is rejected on both sides because Connector/J
  decodes it as a space while a literal plus is written `%2B`; the Java test
  suite parses accepted URLs with Connector/J's own `ConnectionUrl` and asserts
  the resolved host, port, and database match the validated target.
- Raw URLs containing an unresolved Spring placeholder (`${...}`) are rejected
  before storage state is opened, so Spring's environment binding cannot expand
  a different catalog than the target bound to the data directory. A Java
  profile test covers the Spring environment-to-DataSource binding step and the
  raw-property check rejects such placeholders in the winning datasource source.
- Percent-decoding in the catalog and query parameter names is strict UTF-8 on
  both sides: malformed, overlong, truncated, or surrogate UTF-8 byte sequences
  are rejected instead of being replaced, matching `decodeURIComponent`.
- `application-managed-local.yml` drops its hardcoded `driver-class-name` and
  replaces the `qwen` username (also the MySQL default inherited from
  `application.yml`) with an explicit blank username; `ManagedLocalConfiguration`
  applies the `qwen` / empty-password H2 credentials only in the H2 branch, so a
  MySQL URL supplied without a username fails fast instead of authenticating as
  `qwen`. It pins
  `org.h2.Driver` for the exact private H2
  file URL and `com.mysql.cj.jdbc.Driver` for validated MySQL URLs, refusing
  any mismatched explicit `spring.datasource.driver-class-name`.
- MySQL pools call `ManagedDataSourceDefaults.applyMySqlDefaults(dataSource)`
  (extended to recognize `jdbc:mysql+srv:` alongside `jdbc:mysql:` and
  `jdbc:mariadb:` to match `MySqlStatementCache.fillDefaults`).
- In MySQL mode, `ManagedLocalConfiguration` validates and creates `runtime`,
  `workspaces`, and `legacy` (`0700`, non-symlink) without creating
  `<dataDir>/database/`.

### 3. Data Directory Backend Binding (`storage-meta.json`)

Each `--managed-data-dir` holds installation-scoped identity (`state.json` with
`installationId` = `tenantId`, signing keys, private ports), durable worker
ledgers (`runtime/`), and application workspaces (`workspaces/`). Mixing H2 and
MySQL or switching between distinct MySQL catalogs in the same data directory
would orphan workspaces and confuse durable worker recovery.

`ManagedLocalStorageMeta` gains optional `databaseEngine` (`'h2' | 'mysql'`)
and sanitized `databaseTarget` (e.g. `mysql://127.0.0.1:3306/qwen_managed_agent`,
never containing credentials or query parameters):

- Starting in **MySQL mode** fails closed if `<dataDir>/database/` already
  contains H2 files, or if `storage-meta.json` records `databaseEngine: 'h2'`,
  or if `storage-meta.json` records a different `databaseTarget`. The
  `databaseEngine` and `databaseTarget` binding is atomically persisted before
  Java starts, and startup fails if that binding cannot be written, so a MySQL
  installation cannot serve without a durable binding. Metadata recording
  `databaseEngine: "mysql"` without a nonblank `databaseTarget` is rejected
  before any binding is rewritten, while legacy H2 metadata without an engine
  field remains supported.
- Starting in **H2 mode** fails closed if `storage-meta.json` records
  `databaseEngine: 'mysql'`, or if the metadata is corrupt and no embedded H2
  database files exist to establish ownership; existing legacy H2 files keep
  the pre-upgrade backup recovery path.
- Existing H2 directories without `databaseEngine` in `storage-meta.json`
  continue opening in H2 mode seamlessly and record `databaseEngine: 'h2'` on
  next healthy startup.
- In MySQL mode, H2 pre-upgrade file snapshots are skipped; after Java passes
  readiness `storage-meta.json` records `lastSuccessfulCliVersion`,
  `lastSuccessfulRuntimeFingerprint`, and `lastSuccessfulStartupAt`.

### 4. Failure Diagnosis and Local Ops Visibility

- `diagnoseManagedLocalStartupFailure` accepts `databaseEngine`,
  `databaseTarget`, and `redactedSecrets`:
  - Shared Flyway/schema failure classes render MySQL-appropriate titles and
    non-H2 recovery guidance when `databaseEngine === 'mysql'`.
  - Adds MySQL-specific classes: `mysql-connection-failed`,
    `mysql-auth-failed`, `mysql-catalog-invalid`, and
    `mysql-session-requirements`.
  - Redacts any exact secrets before returning diagnostic excerpts.
- `ManagedLocalOpsStatusResponse['storage']` adds optional `databaseEngine` and
  `databaseTarget`. In MySQL mode `databaseBytes` is `null` (not `0`), and
  `ManagedLocalOpsCard` displays `Database: MySQL (<target>)` instead of
  `H2 database: 0 B`.

## Constraints and Risks

- **Workspace trust boundary**: `managed.database` is added to
  `WORKSPACE_RESTRICTED_SETTINGS` and loaded with `skipWorkspaceSettings: true`,
  `workspaceTrusted: false` so untrusted repositories can never point local
  Managed at an attacker-controlled MySQL server or probe arbitrary env vars
  via `passwordEnv` / local files via `passwordFile`.
- **MySQL 8 privileges and Flyway boot probe**: Users must create the target
  catalog and grant privileges on it plus `SELECT` on
  `performance_schema.user_variables_by_thread` (matching existing
  `packages/managed-agent-server/README.md` guidance). Diagnosis detects
  missing catalog/privilege errors and surfaces the exact grant guidance.
- **No automatic schema downgrade**: Existing Flyway + `ManagedSchema`
  fail-closed validation applies identically to MySQL catalogs.

## Validation Plan and Acceptance Criteria

1. **Java verification**:
   - `ManagedLocalConfigurationTest` passes for default H2, MySQL URL binding
     with `ManagedDataSourceDefaults` (init SQLs, timeouts, statement cache),
     `jdbc:mysql+srv://`, and fail-closed rejection of invalid schemes,
     modified H2 URLs, embedded credentials, system catalogs, dangerous
     Connector/J parameters, mismatched driver class, blank username, H2
     console enabled, and non-loopback listeners.
   - `mvn -f packages/managed-agent-server/pom.xml` checkstyle, SpotBugs, and
     targeted unit tests pass.
2. **Settings, CLI, SDK, WebShell verification**:
   - `managed.database` schema and workspace-stripping tests pass; regenerated
     `packages/vscode-ide-companion/schemas/settings.schema.json` is clean.
   - `managed-local-database.test.ts` covers precedence (`cli > env > settings`),
     URL validation, password file permissions/symlinks/newline handling,
     `passwordEnv`, mutual exclusion, and partial-config rejection.
   - `serve.test.ts`, `fast-path.test.ts`,
     `managed-local-frontdoor-options.test.ts`, `managed-local-serve.test.ts`,
     `managed-local-state.test.ts`, `managed-local-storage-doctor.test.ts`,
     `managed-local-diagnostics.test.ts`, and `ManagedLocalOpsCard.test.tsx`
     all pass.
   - `npm run build`, `npm run typecheck`, `npm run lint`, and web-templates
     export budget checks pass.
3. **Real database E2E verification**:
   - Start a disposable local MySQL-compatible server, boot the built
     `qwen serve --managed` stack against it, verify Java readiness, Flyway
     migration, default workspace creation, `/managed/local/ops/status`
     reporting `databaseEngine: 'mysql'` and `databaseBytes: null`, and verify
     refusal when attempting to reopen the same data directory in H2 mode.
