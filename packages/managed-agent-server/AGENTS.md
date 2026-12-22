# Managed Agent Server

These instructions apply to this directory and its descendants. They supplement
the [repository AGENTS.md](../../AGENTS.md); its simplicity, design,
self-audit, and PR requirements still apply. When changing another module,
also read the instructions that apply there.

## Scope and Architecture

This is the standalone Spring Boot control plane for the Hosted Harness. Keep
DataWorks and other product-specific integrations outside this module. Preserve
the ownership boundary between control-plane lifecycle state, Runtime Broker
execution bindings, and Hosted Harness execution:

- The reactor builds thirteen production modules, the `server-local` slim
  packaging module, plus unpublished `verification`; preserve the dependency and
  package-ownership matrix in the
  [README module table](README.md#maven-modules-and-java-packages) and
  `ModuleArchitectureTest` (each production Java package belongs to one module;
  `contracts` and `runtime-*` stay free of Spring and SQL; `control-plane` stays
  free of SQL; only `adapters` depends directly on the Java SDK, OSS, or
  RocketMQ).
- Keep `com.alibaba.qwen.code.runtimebroker.managedworkspace` on the JDK alone.
  Treat caller-supplied Workspace IDs and directories as untrusted input: keep
  working-directory checks lexical, never fall back to a default Workspace or
  launch directory on explicit selection, keep missing/foreign/unreadable
  Workspaces on one throw site, and expose only `WorkspaceException` status,
  code, and message without stack traces or cross-tenant existence leaks.
- Never silently fall back to in-memory state on a JDBC failure, and never treat
  a persisted `READY` binding as proof that its Runtime process is alive.
- `ClassSizeRatchetTest` caps production class sizes in `persistence` and
  `runtime-broker` (`>= 800` lines must be pinned in
  `verification/src/test/resources/class-size-ratchet.properties`). Ratchet
  ceilings only go down: split growing classes instead of raising limits, and
  lower or remove pins when classes shrink or move.

Use the [README](README.md) for setup, authentication, deployment, and test
profiles. Keep detailed operational procedures there rather than duplicating
them here.

## Java Conventions and Protocol Invariants

- Use short type names with explicit `import` statements across production
  sources; keep fully qualified names only when a short name would collide.
- Prefer JDK APIs and declared Apache Commons libraries over new generic
  helpers. Use `org.apache.commons.lang3.StringUtils` for null-safe blank checks
  and truncation (`StringUtils.isNumeric` accepts Unicode digits, so keep
  ASCII-only protocol checks such as `[1-9][0-9]*` explicit).
- Declare directly used libraries in the consuming module's POM and let the
  parent/Spring Boot manage versions rather than relying on transitive SDK
  dependencies. Use bounded, named executors for platform thread pools and named
  virtual-thread factories.
- Reuse configured `ObjectMapper` instances and inject Spring components rather
  than constructing them per call. Keep protocol JSON configuration fixed so
  application-wide mapper settings cannot alter stored bytes or digests.
- Server configuration properties use Lombok through the `server` POM's
  annotation processor: keep accessors with normalization, defensive copying, or
  fallback logic explicit, and keep Lombok out of runtime/executable JARs. Mark
  nested settings classes declared outside `ManagedAgentProperties` with
  `@NestedConfigurationProperty` so Spring configuration metadata includes them.
- Closed domain records that cross wire, storage, or digest boundaries must
  project through explicit wire maps (`wireValue()` / `toWire()`), never default
  record serialization. Redact secrets and tokens in `toString()`, and never
  enable Jackson default typing or fastjson2 AutoType.
- Use Commons Codec `DigestUtils` (`getSha256Digest()` for incremental SHA-256)
  and a fresh `HmacUtils` instance per HMAC call. Preserve UTF-8 encoding,
  digest prefixes, streaming limits, heartbeat checks, length-prefixed inputs,
  JSON canonicalization, constant-time comparisons, and exception mappings.

## Build and Verification

The repository's General workflow delegates Java-only verification to this
file. The policy below governs this module's local verification, including
invoked skills, subagents, automations, and PR follow-ups. Reference this
section instead of copying its rules into prompts or monitoring skills such as
`babysit-pr`. Changes in other packages still follow their applicable root and
module rules, including the root build/typecheck requirement for cross-language
changes.

### Local validation scope and budget

1. **Select by changed behavior and reuse valid evidence.** Cover the current
   increment and affected callers, contracts, and consumers. Do not repeat a
   passing check while its tested source, dependencies, toolchain, generated
   inputs, and configuration remain unchanged; record the command, tested state,
   and outcome, and preserve failed attempts (an isolated pass does not clear an
   unexplained wider failure).
2. **Preflight before running.** Verify toolchain versions, prerequisites, and
   service configuration before expensive tests, and fix environment mismatches
   before retrying.
3. **Share one 10-minute local budget.** Unless the user explicitly sets another
   budget, spend at most 10 minutes per requested change on this module's local
   verification (including prerequisite builds, tests, and retries across
   subagents and review rounds; a new SHA or continuation message does not reset
   it). Bound command timeouts to the remaining budget. At exhaustion, stop
   local checks, clean up task-owned resources, and record incomplete checks for
   CI. This budget does not waive checks required for other changed packages.
4. **Keep full gates in CI and expand only with evidence.** Local runs target
   focused regressions and the minimum real integration path; expand only for a
   concrete failure, changed shared contract, or specific unresolved risk within
   budget. Self-audit verifies evidence validity without automatically rerunning
   it. Report local passes, failures, skips, and pending CI gates separately,
   and keep acceptance pending until required CI gates pass.

### Maven and MySQL checks

Use JDK 21 and Maven 3.8.9+ from this directory (reactor parent). Checkstyle and
SpotBugs apply to every production module. Test and aggregate coverage reports
live under `verification/target`; executable artifacts live under `server/target`
and `server-local/target`. Never install or publish `verification`.

Install a matching build of the sibling Java SDK once into a task-isolated
`-Dmaven.repo.local` (shared across install and subsequent Maven commands, e.g.
via `MAVEN_ARGS`) so another checkout's same-version artifact cannot leak in:

```bash
mvn -f ../sdk-java/qwencode/pom.xml -DskipTests -Dgpg.skip=true -Dmaven.javadoc.skip=true install
```

Maven does not build JavaScript prerequisites (setup time counts toward the
local budget):

- Cross-language interop tests (e.g., `HttpRuntimeTransportTest`,
  `SshRuntimeInteropTest`, `tool-v3-interop-server.mjs`) load
  `packages/core/dist` and `packages/cli/dist` (`npm run build`).
- Real-process Worker and `Hosted*` tests load `dist/cli.js` via
  `qwen.cli.entry` (`npm run build && npm run bundle`).

For local Java changes, run focused tests and **both** Checkstyle executions
(default [qwen-code-checks.xml](../sdk-java/qwencode/qwen-code-checks.xml)
excludes `com.alibaba.qwen.code.runtimebroker.**`, which is checked separately
against [checkstyle.xml](../sdk-java/qwencode/checkstyle.xml)):

```bash
mvn -pl verification -am -Dtest=ChangedClassTest -Dsurefire.failIfNoSpecifiedTests=false test
mvn checkstyle:check checkstyle:check@runtime-broker-checkstyle
```

Include `ModuleArchitectureTest` when changing imports across modules or
packages, and `ClassSizeRatchetTest` when touching `persistence` or
`runtime-broker`. Do not follow a focused pass with unconditional local
`mvn verify` (run `mvn compile spotbugs:check` when a focused static SpotBugs
check is needed); justify any new `spotbugs-excludes.xml` entry in the PR and
never disable a gate to pass verification.

SQL, transaction, concurrency, or recovery changes require real MySQL 8.4
evidence; Hosted execution or failure-recovery changes require the relevant
real-process path locally and full Hosted/fault profiles in CI. Test profiles
live in [verification/pom.xml](verification/pom.xml); see the README,
[sdk-java.yml](../../.github/workflows/sdk-java.yml), and
[managed-agent-gate.yml](../../.github/workflows/managed-agent-gate.yml) for
parameters. Select focused `mysql-integration` Failsafe cases without rerunning
the default Surefire H2 suite:

```bash
mvn -Pmysql-integration -Dqwen.ci.mysql-integration-only=true -Dit.test=ChangedMySqlIT \
  -Dmysql.url='jdbc:mysql://127.0.0.1:3306/managed_agent_test?createDatabaseIfNotExist=true&allowPublicKeyRetrieval=true&useSSL=false' \
  -Dmysql.user=root -Dmysql.password=... verify
```

H2 tests alone do not establish MySQL or process-recovery behavior. If the
required real path cannot run locally within budget, record it as pending CI
rather than substituting H2 or claiming acceptance.

Before MySQL tests, verify MySQL 8.4, task-owned credentials/permissions, and
required server settings (`max_allowed_packet >= 134217728` for large-object
cases; `--transaction-isolation=READ-COMMITTED` so raw test connections satisfy
the session isolation contract; Linux CI uses `--innodb-use-native-aio=0` and
`--skip-log-bin`;
multi-fork runs require one MySQL instance per fork to isolate server-wide
deadlock counters). Hand-started instances must follow the
[disposable MySQL safety procedure](README.md#disposable-mysql-safety): capped
output, paired start/stop with `--pid-file`, and a fail-closed presence check
before datadir removal.

For shared-contract or TypeScript-consumer changes — including edits under
`contracts/` or `verification/src/test/resources/` (such as OpenAPI specs or
`capability-parity` fixtures read directly by TypeScript suites) — also run the
root build/typecheck and affected consumer tests. Even Java-only changes run
`scripts/tests` meta-tests in CI; run `npm run test:scripts:unit` from the
repository root when touching POMs, configuration descriptions, launchers,
distribution templates, or module docs. Documentation-only changes need
formatting and reference checks and do not invalidate unchanged Java evidence.
Keep every module's `target/` excluded from Git, ESLint, and Prettier when
adding modules.

## Code Review

- Preserve each changed route's tenant isolation, actor checks, Workspace
  grants, and internal credentials. A tenant header alone must not authorize
  protected Workspace or artifact access; preserve loopback and
  signed-authentication boundaries.
- Keep admitted operations and recovery decisions durable in SQL. Preserve
  pull-only Harness scheduling and work-poll boot-lease renewal/writer bounds
  (push-launch is retired). Verify retry idempotency, writer lease/generation
  checks, and cross-replica coordination via SQL and `EventTransport` (with
  RocketMQ soft-degrade and bounded producer retries — never rely on
  single-node in-memory authority); preserve retryable HTTP 503
  `tenant_guard_contended` semantics under contention.
- Server and Broker share the
  [V1 schema baseline](persistence/src/main/resources/db/managed-schema/V1__managed_schema.sql),
  pinned by `ManagedSchema.FROZEN_V1_SHA256` (enforced at migration discovery
  before fresh initialization or Flyway baseline); the loader folds ordered
  `V2+` Flyway SQL migrations on top of it. Do not edit `V1__managed_schema.sql`
  or any already-committed `V2+` migration in place — modifying a shipped
  migration breaks Flyway checksum validation for existing `qwen serve --managed`
  local H2 and MySQL catalogs, and PR CI enforces immutability
  (`scripts/check-immutable-managed-schema.js`). Add a new incremental
  `V<next>__<description>.sql` migration whose Flyway version sorts strictly
  after the highest shipped migration instead (an intentional pre-GA breaking
  reset requires a maintainer to apply the `breaking-managed-schema-reset` PR
  label — adding or removing that label automatically re-evaluates the PR's
  `Lint & Static` gate on the same SHA — re-pin `FROZEN_V1_SHA256` if V1
  changes, and document the reset in release notes). Keep DDL conventions (no foreign
  keys, `is_*` unsigned boolean columns, unsigned nonnegative counters/versions,
  `pk_`/`uk_`/`idx_` naming, strict MySQL `sql_mode`) and `ManagedSchemaContract`
  validation synchronized across Server and Broker. Preserve fail-closed refusal
  of legacy, partial, foreign, history-only, tampered-V1, and unsupported future
  catalogs; do not revive archived migrations or use Flyway repair/history edits
  to bypass that refusal.
- Older builds start without migrating on a database whose newer migrations
  are all named `V<n>__compat_<description>.sql`; any unmarked one keeps the
  future-catalog refusal. Mark a migration only when every build that ran before
  it still runs after it: it only adds tables, nullable or defaulted columns, or
  non-unique indexes; it adds no `UNIQUE` key or CHECK on existing columns; older
  builds can safely ignore what the newer build writes (fence columns, for
  example, disqualify it); and the newer build accepts rows older builds write
  with the new columns at NULL or their defaults. Never rename an applied
  migration to add or remove the marker. See the
  [compatible migrations design](../../docs/design/2026-12-21-managed-schema-compatible-migrations.md).
- Public, WebShell, and ACP API changes must keep the
  [OpenAPI contract](contracts/src/main/resources/openapi/managed-agent-public-api.openapi.json),
  mapped HTTP/WebSocket routes, `SurfaceRegistry`, `capability-parity` fixtures
  (`verification/src/test/resources/capability-parity/`), and contract tests
  (`ManagedAgentApiContractTest`, `SurfaceRegistryGateTest`) consistent.
  Regenerate WebShell types from the repository root with
  `npm run generate:managed-agent-api --workspace=packages/web-shell` instead of
  hand-editing generated types.
- Changes to `qwen.managed-agent.*` settings (`ManagedAgentProperties` or
  `application.yml`) must keep
  [configuration-descriptions.json](configuration-descriptions.json) and the
  generated English/Chinese configuration reference docs in sync: clean-compile
  `server` so Spring configuration metadata refreshes, then run
  `node scripts/generate-managed-agent-configuration-reference.mjs` (CI verifies
  with `--check`).
- Cross-language protocol edits must update shared fixtures and conformance
  tests together using independently computed expected digests:
  - Workspace directory or `ContextBinding` encoding changes:
    `packages/cli/src/serve/managed-workspace-binding.ts`,
    `packages/cli/src/serve/contracts/managed-workspace-binding-v1.fixtures.json`,
    `packages/cli/src/serve/contracts/managed-context-v1.fixtures.json`, and
    `ManagedContextEnvelopeConformanceTest` (keep unpaired-surrogate `\uXXXX`
    escapes intact; do not rewrite those fixture files with `jq` or Go
    `encoding/json`).
  - `managed-tool-result/1` or Tool v3 route changes:
    `packages/core/src/managed-runtime/managed-tool-result.ts`,
    `packages/core/src/managed-runtime/contracts/managed-tool-result-v1.schema.json`,
    `packages/core/src/managed-runtime/contracts/managed-tool-result-v1.fixtures.json`,
    and `ManagedToolResultConformanceTest` (Tool v3 clients must refuse v2
    answers and never retry refused v3 calls via v2).
- Fault-gate tests (`-Pfault-gates` and `Hosted*FaultGatesIT`) inject faults
  only through external boundaries (network, database link, process table);
  never add fault-injection hooks to production code.
