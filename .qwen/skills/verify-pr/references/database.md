# Database-backed PR verification recipe

Read this before scoping any PR whose claims depend on a real database engine —
SQL grammar, indexes or collations, transactions, row/gap locking, deadlock
handling, database-clock leases, schema validation or migrations, crash
recovery, or backup/upgrade tooling. Re-measure engine versions, startup flags
and workflow commands against the base revision rather than relying on cached
assumptions.

## Where each step can run

- **CI verify lane (`qwen-triage.yml`).** The `node:22-bookworm` verify
  container carries no database service. Even when `QWEN_VERIFY_JAVA=1`
  provisions JDK 21 and Maven, there is no MySQL or other external database
  daemon in that container. An embedded or in-memory substitute (such as H2 in
  compatibility mode) is a fast secondary signal only; per SKILL.md's runtime
  rule, it never establishes claims that depend on the real engine. Record the
  owning CI workflow, job and profile under _Not covered_, and when the
  real-engine behaviour is the PR's central claim, emit `inconclusive` — never
  `merge-ready`.
- **Database CI lanes.** Discover every database-backed job triggered by the
  diff from the **base** revision's workflow filters and scope scripts
  (`git show <base>:<workflow-or-script>`). Check whether each lane ran on the
  head under test and cite its workflow and job name when listing gaps.
- **Local rounds and isolation boundaries.** Untrusted PR code (tests,
  fixtures, build plugins, migration scripts) must never connect to a shared
  developer database, a non-disposable catalog, or a host daemon holding
  credentials. Choose one of two boundary topologies and record it in
  `boundary.json` and the report's `**Boundary.**` line:
  1. **Isolated sidecar on a private `--internal` container network
     (preferred).** Create a per-round internal bridge network
     (`docker network create --internal qwen-verify-db-<n>-<id>`) with no
     outbound routing. Attach a disposable database container (pinned to CI's
     engine version, datadir on `tmpfs`, no host port published unless a
     trusted host check needs it) and the credential-free PR test container to
     that network; reach the database by its container name on the internal
     network. Never use `--network host`, never mount host DB client configs
     (`~/.my.cnf`, `~/.pgpass`, `settings.xml`), and never pass the Docker
     socket into the PR container.
     Note: Docker's `--internal` blocks off-subnet `FORWARD` traffic, not
     packets aimed at the host's own bridge gateway (`INPUT`). Keep host
     services bound to `127.0.0.1` (or block bridge-interface `INPUT`), and
     keep any model-turn container separate from a `--network none` or
     DB-only battery container.
  2. **Private database process inside an approved VM or waived host
     boundary.** Required when the harness itself spawns a local database
     binary (for example `mysqld --no-defaults --initialize-insecure`) or
     needs Linux host features a plain container lacks (such as a delegated
     cgroup v2 subtree). Obtain the preflight `vm` or `waived` execution
     approval first (`verify-pr-prepare.mjs --execution vm|host ...`); never
     fall back to the host silently.

## Engine parity and preflight

Before running any assertion, query the live database and record the exact
runtime tuple in the round's raw logs and report:

- **Engine and exact version.** Run the engine's version query (for example
  `SELECT VERSION()`). Pin the sidecar image to the version CI runs; if a
  local binary differs in major or minor version, record the deviation
  explicitly.
- **Startup flags and storage.** Mount the datadir on `tmpfs` (or a private
  scratch directory for a local process) and match CI's server flags — for
  example disabling native AIO on shared Linux hosts so concurrent runs do not
  exhaust host `fs.aio-max-nr`, and disabling binary logging when no replica
  or replication claim is under test.
- **Session/global parameters and strict modes.** Match CI's payload limits,
  transaction isolation, charset/collation and strict SQL modes before opening
  the first application connection. When verifying leases, TTLs or database
  timestamps, test with skewed JVM/client versus database timezones instead of
  assuming UTC everywhere.
- **Grants and client host matching.** Root-only runs miss privilege bugs.
  When verifying startup preflight, schema admission or production deployment
  wiring, test with the documented non-root application user and minimal
  grants. Official database container images often enable `skip-name-resolve`,
  so `'user'@'localhost'` never matches TCP clients over a container network —
  grant for the container-visible client host or `'%'` inside the private
  network.
- **Fail-loud readiness probe.** Never sleep blindly or ignore probe output.
  In every wait loop, capture the probe's stderr/stdout, check that the
  container or process is still running on each iteration, and print server
  logs on early exit or timeout — a broken probe command or invalid flag is
  otherwise indistinguishable from a slow boot.

## Isolation across arms, forks, and scenarios

- **Fresh database per arm and per destructive scenario.** Base, head and
  trial-merge arms must never share a catalog or tables. When a module edits a
  baseline schema in place rather than adding numbered migrations, base and
  head can hold incompatible tables under the same schema version: create a
  fresh catalog (or a fresh sidecar container) for each arm.
- **Separate instances for server-global state.** Separate schemas inside one
  server do **not** isolate server-global counters or state (such as InnoDB
  deadlock counters, global system variables, or crash/restart tests). Give
  every parallel test fork and every server-level fault test its own database
  instance.
- **Trial-merge schema drift.** Always inspect SQL changes landed on the
  target branch since merge-base (`git diff <merge-base> <target> -- '*.sql'`)
  and run the repository's schema/migration validators on the trial-merge tree
  before running the head arm against that schema.
- **Upgrade, rollback and mixed-version arms.** When the PR alters persisted
  schema, row encoding or state shared by separately deployed components, run
  a dedicated upgrade arm on its own disposable database: seed real state with
  base, run head in place over that same database, then test rollback and
  re-upgrade when the contract claims reversibility. Keep this database
  separate from the fresh-install A/B.
- **Mutation runs.** Point the mutation matrix at its own disposable database
  (and its own build/dependency tree, per SKILL.md's rig hygiene). A mutant
  that leaves partial rows, stray tables or held locks must never contaminate
  an A/B measurement arm.

## Disposable server safety and teardown

- **Sidecar containers.** Name every container and internal network with the
  PR number and a per-round suffix (`qwen-verify-db-<n>-<id>`). Tear down both
  in an `EXIT` trap (`docker rm -f ...; docker network rm ...`) so a failed or
  timed-out round leaves no running server or orphaned tmpfs mount.
- **Direct local server processes** (inside an approved VM/waived boundary):
  1. **Cap runaway logs.** Start the server under `ulimit -f` sized well above
     the expected datadir (for example `ulimit -f 8388608` — 8 GiB in bash's
     1024-byte blocks) and pass an explicit `--log-error=<path>`. A leaked
     MySQL 8 process whose datadir was removed loops on `MY-012894` and can
     fill a volume within hours.
  2. **Pair start and stop with `--pid-file=`.** `exec` the server in a
     subshell so `$!` is the server PID, shut it down gracefully in an `EXIT`
     trap, and send `kill -9` only if that exact PID is still alive.
  3. **Fail closed before deleting the datadir.** Read the PID from the pid
     file; if the file is missing, empty, or `kill -0 "$PID"` succeeds, refuse
     to remove the datadir.

## Managed Agent Server (`packages/managed-agent-server/`) on MySQL 8.4

This section instantiates the generic rules above for Managed Agent's MySQL
profiles. `packages/managed-agent-server/AGENTS.md` governs local validation
scope and budget (default 10 minutes unless explicitly lifted by the
maintainer); cite the governing budget in the report.

### Prerequisites per arm

1. **Java toolchain.** JDK 21 and Maven 3.8.9+ (CI pins Temurin 21 and Maven
   3.9.11).
2. **Sibling SDK install.** `packages/sdk-java/qwencode` is a separate Maven
   project with a fixed (non-SNAPSHOT) version; running `mvn -pl ... -am` in
   `packages/managed-agent-server` does **not** rebuild it. Install that arm's
   SDK into an arm-private `-Dmaven.repo.local` before compiling or testing
   Managed Agent:

   ```bash
   mvn --batch-mode --no-transfer-progress \
     -Dmaven.repo.local="$ARM_M2" \
     -f packages/sdk-java/qwencode/pom.xml \
     -DskipTests -Dgpg.skip=true -Dmaven.javadoc.skip=true install
   ```

3. **Bundled CLI (for Hosted and failover arms).** Profiles that launch the
   Hosted Harness (`hosted-harness-mysql`, `hosted-harness-gates`,
   `o4-mysql-gates`, `hosted-failover-e2e`) require a freshly built and
   bundled `dist/cli.js` (`npm run build && npm run bundle`) for that arm;
   native CSI conformance cases also load built `packages/core/dist` and
   `packages/cli/dist`. Record the bundle SHA-256 alongside the test logs and
   pass `-Dnode.executable="$(command -v node)"` and
   `-Dqwen.cli.entry="<arm-tree>/dist/cli.js"`.

### CI-aligned MySQL 8.4 sidecar setup

MySQL 8.4 is the supported database family (`sdk-java.yml` pins `mysql:8.4.6`;
MariaDB no longer has a CI lane or an ongoing compatibility guarantee). Start
one sidecar per arm — or one per fork when running multi-fork lock tests — on
the round's `--internal` network, with paired teardown and a fail-loud
readiness probe:

```bash
set -euo pipefail
NET="qwen-verify-db-${PR}-${ROUND_ID}"
DB="qwen-verify-mysql-${PR}-${ROUND_ID}-arm1"
PROBE_OUT="$(mktemp)"
trap 'rm -f "$PROBE_OUT"; docker rm -f "$DB" >/dev/null 2>&1 || true; docker network rm "$NET" >/dev/null 2>&1 || true' EXIT

docker network create --internal "$NET"
docker run --detach --name "$DB" --network "$NET" \
  --mount type=tmpfs,destination=/var/lib/mysql \
  --env MYSQL_ROOT_PASSWORD='verify-fixture' \
  mysql:8.4.6 --innodb-use-native-aio=0 --skip-log-bin

for attempt in $(seq 1 60); do
  if docker exec -e MYSQL_PWD=verify-fixture "$DB" \
    mysqladmin ping --host=127.0.0.1 --user=root --silent >"$PROBE_OUT" 2>&1; then
    break
  fi
  if [ "$(docker inspect --format '{{.State.Running}}' "$DB" 2>/dev/null || echo false)" != "true" ] || [ "$attempt" -eq 60 ]; then
    docker logs "$DB" >&2 || true
    echo "MySQL readiness failed (attempt $attempt): $(cat "$PROBE_OUT")" >&2
    exit 1
  fi
  sleep 2
done
```

Apply CI's global packet budget before opening the first JDBC connection
(large-object fixtures hex-encode 32 MiB payloads into ~67 MiB statements):

```bash
docker exec "$DB" sh -c 'MYSQL_PWD=verify-fixture mysql --user=root --execute="
  SELECT VERSION();
  SET GLOBAL max_allowed_packet=134217728;
  SELECT @@GLOBAL.max_allowed_packet;
"'
```

Additional Managed Agent engine requirements to verify when relevant:

- **Strict SQL mode.** Managed connection pools enable `STRICT_TRANS_TABLES`
  on every physical connection and schema admission refuses non-strict
  connections; verify custom DataSource paths preserve strict mode.
- **Non-root grants.** When testing the runtime `qwen` user (rather than
  `root`), grant `SELECT ON performance_schema.user_variables_by_thread` in
  addition to schema privileges, or Flyway's boot probe fails with
  `ERROR 1142`.
- **Schema baseline and pre-created catalogs.** Managed Agent currently edits
  its shared `packages/managed-agent-server/persistence/src/main/resources/db/managed-schema/V1__managed_schema.sql`
  baseline in place rather than adding V2+ migrations, so recreate a fresh
  database per arm and whenever the baseline changes. O4 checks
  (`qwen.o4.mysql.url`) reject `createDatabaseIfNotExist`, and admission/O4
  gates reject leftover `fg*_fire` tables: pre-create a fresh catalog
  (`CREATE DATABASE qwen_o4_ci;` / `CREATE DATABASE qwen_admission_ci;`)
  before launching those profiles.

### Choosing focused profiles locally

Select the affected `-Dit.test=<Class>` cases locally and leave full
unfiltered profiles (plus `scripts/check-failsafe-reports.js` completeness
guards) to `sdk-java.yml`:

| Profile / Command                                    | What it proves                                                                      | Extra runtime requirements                                                                                                                                                                                                                                        |
| :--------------------------------------------------- | :---------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `-Pmysql-integration`                                | SQL, transactions, InnoDB locking, writer leases, schema validation, crash/takeover | Multi-fork (`-Dmysql.integration.forks=2`) requires a distinct MySQL instance per fork (`-Dmysql.url.1`, `-Dmysql.url.2`) to isolate InnoDB deadlock counters; `max_allowed_packet >= 134217728`.                                                                 |
| `-Phosted-harness-mysql`                             | End-to-end Spring + MySQL + Hosted Harness + native worker fault gates              | Single fork, exclusive DB ownership (clears `ma_` tables between top-level classes), bundled `dist/cli.js`; hook-cancellation cases (`HostedExtensionsIT` / FG8) also need a Linux delegated cgroup v2 root (`QWEN_MANAGED_HOOK_CGROUP_ROOT` with `cgroup.kill`). |
| `-Phosted-harness-gates`                             | Hosted admission witness gates                                                      | Fresh pre-created DB (no leftover `fg*_fire` tables) + bundled `dist/cli.js`.                                                                                                                                                                                     |
| `-Po4-mysql-gates`                                   | O4 filesystem process and capacity gates                                            | Fresh pre-created DB, `-Dqwen.o4.mysql.url` (no `createDatabaseIfNotExist`), `-Dqwen.o4.mysql.user`, `QWEN_O4_MYSQL_PASSWORD`, bundled `dist/cli.js`.                                                                                                             |
| `-Pevent-transport-multi-node-gates`                 | Multi-node event transport with MySQL + broker                                      | MySQL 8.4 **plus** RocketMQ 5.5.1. If RocketMQ is absent locally, record under _Not covered_.                                                                                                                                                                     |
| `npm run test:e2e:managed-*` (`hosted-failover-e2e`) | Packaged server JAR + bundled CLI + private `mysqld` failover E2E                   | Built server JAR (`mvn -DskipTests package`), bundled `dist/cli.js`, and local `mysqld`/`mysql` binaries (see `integration-tests/helpers/provider-media-mysql.mjs` for the paired private-process lifecycle).                                                     |

Example focused invocation from a credential-free test container attached to
`$NET` (reaching the sidecar via container DNS `$DB:3306`):

```bash
mvn --batch-mode --no-transfer-progress \
  -Dmaven.repo.local="$ARM_M2" \
  -f packages/managed-agent-server/pom.xml \
  -Pmysql-integration \
  -Dit.test=ChangedMySqlIT \
  -Dmysql.url="jdbc:mysql://${DB}:3306/managed_agent_test?createDatabaseIfNotExist=true&allowPublicKeyRetrieval=true&useSSL=false" \
  -Dmysql.user=root \
  -Dmysql.password=verify-fixture \
  verify checkstyle:check
```

When a prerequisite is missing locally (for example cgroup v2 delegation on
macOS or unprivileged containers, or RocketMQ 5.5.1), record the exact skipped
profile and owning `sdk-java.yml` job under _Not covered_ rather than
weakening assertions or substituting H2.
