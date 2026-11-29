# Database-backed PR verification recipe

Read this before scoping any PR whose claims depend on a real database engine —
SQL grammar, indexes or collations, transactions, row/gap locking, deadlock
handling, database-clock leases, schema validation or migrations, crash
recovery, or backup/upgrade tooling. Re-measure engine versions, startup flags
and workflow commands against the base revision rather than relying on cached
assumptions.

## Where each step can run

- **CI verify lane (`qwen-triage.yml`).** The `node:22-bookworm` verify
  container carries no database service and no container runtime (`docker`,
  `mysql`, `mysqld` are absent, and `java`/`mvn` are absent unless
  `QWEN_VERIFY_JAVA=1` provisions JDK 21 and Maven for a Java diff). Stop at
  recording real-engine profiles under _Not covered_ rather than debugging
  absent tools. An embedded or in-memory substitute (such as H2 in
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
  credentials. Record the database topology in the report's `**Boundary.**`
  line and the round's raw logs only — **never edit `boundary.json`** (for
  `vm`/`waived` rounds `verify-pr-prepare.mjs` writes `boundary.json` and
  `scripts/verify-pr-check.mjs` enforces deep equality against the host-held
  `executionApproval`; for the container recipe the host teardown step writes
  `boundary.json`). Choose one of two boundary topologies:
  1. **Isolated sidecar on a per-arm private `--internal` container network
     (preferred, host-side operator setup).** All `docker network`, `docker run`
     and attach commands run **on the host outside the boundary container** — a
     round already running inside a `node:22-bookworm` container has no `docker`
     CLI or Docker socket and must record real-engine profiles under _Not
     covered_. On the host, create a dedicated per-arm internal bridge network
     (`docker network create --internal qwen-verify-db-<n>-<id>-<arm>`) with no
     outbound routing and a fresh per-arm random password; two live arms (such
     as `base` and `head`) must never share an internal network. Attach only
     that arm's disposable database sidecar(s) (pinned to CI's engine version,
     no host port published unless a trusted host check needs it) and its
     credential-free PR test container to that network, reaching the database by
     container name over internal DNS. Never use `--network host`, never mount
     host DB client configs (`~/.my.cnf`, `~/.pgpass`, `settings.xml`), and
     never pass the Docker socket into the PR container. Pre-warm offline build
     and dependency caches on the host before attaching the PR test container to
     the `--internal` network, then run the in-container build offline.
     Note on host bridge gateway: Docker's `--internal` blocks off-subnet
     `FORWARD` traffic, not packets aimed at the host's own bridge gateway
     (`INPUT`). Keep host services bound to `127.0.0.1` (or block
     bridge-interface `INPUT`), and keep any model-turn container separate from
     a `--network none` or DB-only battery container.
     Note on storage lifetime: an in-memory `tmpfs` datadir is valid **only for
     single-lifetime arms** where the database container is never restarted
     mid-run. For any server-restart or crash-recovery arm, use a disposable
     per-arm named volume (or Topology 2's private scratch directory) and assert
     that seeded schema and rows survive the restart before trusting the
     recovery result.
  2. **Private database process inside an approved VM or waived host
     boundary.** Required when the harness itself spawns a local database binary
     or needs Linux host features a plain container lacks (such as a delegated
     cgroup v2 subtree). Obtain the preflight `vm` or `waived` execution
     approval first (`verify-pr-prepare.mjs --execution vm|host ...`); never
     fall back to the host silently.

## Engine parity and preflight

Before running any assertion, query the live database and record the exact
runtime tuple in the round's raw logs and report:

- **Engine and exact version.** Run the engine's version query (for example
  `SELECT VERSION()`). Pin the sidecar image to the version CI runs; if a local
  binary differs in major or minor version, record the deviation explicitly.
- **Startup flags and storage.** Use a disposable `tmpfs` datadir for
  single-lifetime arms (or a disposable per-arm named volume / scratch directory
  for server-restart arms) and match CI's server flags — for example disabling
  native AIO on shared Linux hosts so concurrent runs do not exhaust host
  `fs.aio-max-nr`, and disabling binary logging or replication archiving when no
  replication claim is under test.
- **Session/global parameters and strict modes.** Match CI's payload limits,
  transaction isolation, charset/collation and strict SQL modes before opening
  the first application connection, and apply them to every database instance in
  a multi-fork arm. When verifying leases, TTLs or database timestamps, test
  with skewed client versus database timezones instead of assuming UTC
  everywhere.
- **Grants and client host matching.** Root-only runs miss privilege bugs. When
  verifying startup preflight, schema admission or production deployment wiring,
  test with the documented non-root application user and minimal grants.
  Official database container images often enable `skip-name-resolve`, so
  `'user'@'localhost'` never matches TCP clients over a container network —
  grant for the container-visible client host or `'%'` inside the private
  network.
- **Fail-loud readiness probe.** Never sleep blindly or ignore probe output. In
  every wait loop, capture the probe's stderr/stdout, check that the container
  or process is still running on each iteration, and print server logs on early
  exit or timeout — a broken probe command or invalid flag is otherwise
  indistinguishable from a slow boot. Never pass `--rm` on a detached sidecar
  container whose startup logs must survive early exit; let the teardown trap
  remove it after dumping logs.

## Isolation across arms, forks, and scenarios

- **Fresh database and isolated network per arm.** Base, head and trial-merge
  arms must never share a catalog, server or `--internal` network. When a module
  edits a baseline schema in place rather than adding numbered migrations, base
  and head can hold incompatible tables under the same schema version: create a
  fresh catalog (or fresh sidecar container(s)) for each arm.
- **Separate instances for server-global state.** Separate schemas inside one
  server do **not** isolate server-global counters or state (such as deadlock
  counters, global system variables, or crash/restart tests). Give every
  parallel test fork and every server-level fault test its own database
  instance, and run readiness, global parameter warm-up and teardown across the
  full instance list.
- **Trial-merge schema drift.** Always inspect SQL changes landed on the target
  branch since merge-base (`git diff <merge-base> <target> -- '*.sql'`) and run
  the repository's schema/migration validators on the trial-merge tree before
  running the head arm against that schema.
- **Upgrade, rollback and mixed-version arms.** When the PR alters persisted
  schema, row encoding or state shared by separately deployed components, run a
  dedicated upgrade arm on its own disposable database: seed real state with
  base, run head in place over that same database, then test rollback and
  re-upgrade when the contract claims reversibility. Keep this database separate
  from the fresh-install A/B.
- **Mutation runs.** Point the mutation matrix at its own disposable database
  (and its own build/dependency tree, per SKILL.md's rig hygiene). A mutant that
  leaves partial rows, stray tables or held locks must never contaminate an A/B
  measurement arm.

## Disposable server safety and teardown

- **Sidecar containers.** Name every per-arm network
  (`qwen-verify-db-<n>-<id>-<arm>`) and every sidecar container with the PR
  number, per-round suffix, arm label and fork index. Record all started
  container names in a single list, trap `INT`/`TERM` to exit cleanly so
  interrupted shells run the `EXIT` trap (`trap 'exit 130' INT; trap 'exit 143'
TERM`), remove every container in the list, and then remove the network
  **without silencing errors** — if `docker network rm` fails, print the
  attached endpoints from `docker network inspect` to stderr and return non-zero.
- **Direct local server processes** (inside an approved `vm`/`waived` boundary):
  1. **Cap runaway logs (`ulimit -f`).** Set `RLIMIT_FSIZE` well above the
     expected datadir size and direct server diagnostics to a dedicated engine
     error-log file so a leaked process cannot fill the volume. Note the shell
     block-size trap: `ulimit -f` counts 1024-byte blocks in `bash`, whereas
     `dash` (POSIX `/bin/sh`) counts 512-byte blocks — `ulimit -f 8388608` caps
     files at 8 GiB in `bash` but only 4 GiB in `dash`, which can kill a
     legitimate database file growth with `SIGXFSZ`.
  2. **Pair start and stop with a PID file and `INT`/`TERM`/`EXIT` traps.**
     `exec` the server binary in a subshell so `$!` is the server PID, trap
     `INT` and `TERM` to exit so the `EXIT` trap always runs (even under
     `dash`), shut the server down gracefully first, and send `kill -9` only if
     that exact PID is still alive.
  3. **Fail closed before deleting the datadir.** Read the PID from the pid
     file; if the file is missing, empty, or `kill -0 "$PID"` succeeds, refuse
     to remove the datadir. Do not treat `pgrep -f` alone as a presence check,
     and re-check the child PID after any wrapper termination.

## Managed Agent Server (`packages/managed-agent-server/`) on MySQL 8.4

This section instantiates the generic rules above for Managed Agent's MySQL 8.4
profiles. Read `packages/managed-agent-server/AGENTS.md` (which governs the
10-minute local validation budget unless explicitly lifted by the maintainer,
H2 non-equivalence, and the `.github/workflows/sdk-java.yml` profile index) and
`packages/managed-agent-server/README.md#disposable-mysql-safety` (mandatory for
hand-started `mysqld` instances, covering the MySQL 8 `MY-012894` runaway
redo-log loop, `--pid-file`, `--log-error` and canonical bash snippet). Cite the
governing budget in the report.

### Prerequisites per arm

1. **Java toolchain.** JDK 21 and Maven 3.8.9+ (CI pins Temurin 21 and Maven
   3.9.11).
2. **Sibling SDK install and host-side reactor warm-up into `$ARM_M2`.**
   `packages/sdk-java/qwencode` is a separate Maven project with a fixed
   (non-SNAPSHOT) version; running `mvn -pl ... -am` in
   `packages/managed-agent-server` does **not** rebuild it. On the host (before
   attaching the test container to the `--internal` network), install that arm's
   SDK into an arm-private `-Dmaven.repo.local="$ARM_M2"` and warm the Managed
   Agent reactor modules, dependencies and plugins into the same `$ARM_M2` (swap
   `-Pmysql-integration` for the target profile when warming another profile) so
   in-container Maven runs cleanly offline (`-o`). Run containerized Maven steps
   as a non-root UID (for example `--user "$(id -u):$(id -g)" -e HOME=/tmp`) so
   bind-mounted `target/` outputs and `$ARM_M2` stay removable by the host user:

   ```bash
   mvn --batch-mode --no-transfer-progress \
     -Dmaven.repo.local="$ARM_M2" \
     -f packages/sdk-java/qwencode/pom.xml \
     -DskipTests -Dgpg.skip=true -Dmaven.javadoc.skip=true install

   mvn --batch-mode --no-transfer-progress \
     -Dmaven.repo.local="$ARM_M2" \
     -f packages/managed-agent-server/pom.xml \
     -Pmysql-integration \
     -DskipTests -DskipITs install checkstyle:check
   ```

3. **Bundled CLI (for Hosted, multi-node event transport, and failover arms).**
   The `hosted-harness-mysql`, `hosted-harness-gates`, and
   `event-transport-multi-node-gates` Maven profiles — and the
   `hosted-failover-e2e` CI job — require a freshly built and bundled
   `dist/cli.js` (`npm run build && npm run bundle`) for that arm (note:
   `-Po4-mysql-gates` does **not** require `dist/cli.js`). Native CSI
   conformance cases also load built `packages/core/dist` and
   `packages/cli/dist`. Record the bundle SHA-256 alongside the test logs and
   pass `-Dnode.executable="$(command -v node)"` and
   `-Dqwen.cli.entry="<arm-tree>/dist/cli.js"`.

### CI-aligned MySQL 8.4 sidecar setup (host-side, per arm)

MySQL 8.4 is the supported database family (`sdk-java.yml` pins `mysql:8.4.6`;
MariaDB no longer has a CI lane or an ongoing compatibility guarantee). On the
host, start a dedicated per-arm `--internal` network and one sidecar per fork
(for single-lifetime arms), warming `max_allowed_packet=134217728` and tearing
down every instance cleanly:

```bash
set -euo pipefail
PR="${PR:?set PR to the PR number}"
ROUND_ID="${ROUND_ID:?set ROUND_ID to a unique per-round suffix}"
ARM="${ARM:?set ARM to a per-arm label such as base or head}"
FORKS="${FORKS:-1}"
DB_PASSWORD="${DB_PASSWORD:-$(openssl rand -hex 16)}"

NET="qwen-verify-db-${PR}-${ROUND_ID}-${ARM}"
PROBE_OUT="$(mktemp)"
CONTAINERS=()

cleanup() {
  local status=$?
  local rc=0
  rm -f "$PROBE_OUT"
  if [ "${#CONTAINERS[@]}" -gt 0 ]; then
    for c in "${CONTAINERS[@]}"; do
      docker rm -f "$c" >/dev/null 2>&1 || rc=1
    done
  fi
  if docker network inspect "$NET" >/dev/null 2>&1; then
    if ! docker network rm "$NET" >/dev/null; then
      docker network inspect --format '{{json .Containers}}' "$NET" >&2 || true
      rc=1
    fi
  fi
  if [ "$status" -eq 0 ] && [ "$rc" -ne 0 ]; then
    exit "$rc"
  fi
  return "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

docker network create --internal "$NET"
for fork in $(seq 1 "$FORKS"); do
  c="qwen-verify-mysql-${PR}-${ROUND_ID}-${ARM}-f${fork}"
  CONTAINERS+=("$c")
  docker run --detach --name "$c" --network "$NET" \
    --mount type=tmpfs,destination=/var/lib/mysql \
    --env MYSQL_ROOT_PASSWORD="$DB_PASSWORD" \
    mysql:8.4.6 --innodb-use-native-aio=0 --skip-log-bin
done

for c in "${CONTAINERS[@]}"; do
  for attempt in $(seq 1 60); do
    if docker exec -e MYSQL_PWD="$DB_PASSWORD" "$c" \
      mysqladmin ping --host=127.0.0.1 --user=root --silent >"$PROBE_OUT" 2>&1; then
      break
    fi
    if [ "$(docker inspect --format '{{.State.Running}}' "$c" 2>/dev/null || echo false)" != "true" ] || [ "$attempt" -eq 60 ]; then
      docker logs "$c" >&2 || true
      echo "MySQL readiness failed for $c (attempt $attempt): $(cat "$PROBE_OUT")" >&2
      exit 1
    fi
    sleep 2
  done

  docker exec -e MYSQL_PWD="$DB_PASSWORD" "$c" mysql --user=root --execute="
    SELECT VERSION();
    SET GLOBAL max_allowed_packet=134217728;
    SELECT @@GLOBAL.max_allowed_packet;
  "
done
```

**Restart / crash-recovery caveat.** `--mount type=tmpfs,destination=/var/lib/mysql`
applies to **single-lifetime** arms only (matching CI, which never restarts the
sidecar mid-run). `docker restart` discards `tmpfs` and re-initialises an empty
datadir; for any arm that restarts or crashes the MySQL server itself, use a
disposable per-arm Docker named volume (`--mount type=volume,src=...,dst=/var/lib/mysql`)
or Topology 2's private `mysqld` scratch directory, and assert that seeded
schema and rows survive the restart before trusting the recovery claim.

Additional Managed Agent engine requirements to verify when relevant:

- **Strict SQL mode.** Managed connection pools enable `STRICT_TRANS_TABLES` on
  every physical connection and schema admission refuses non-strict connections;
  verify custom DataSource paths preserve strict mode.
- **Non-root grants.**
  - Runtime `qwen` app user: grant `SELECT ON performance_schema.user_variables_by_thread`
    in addition to schema privileges, or Flyway's boot probe fails with
    `ERROR 1142`.
  - O4 test user (`-Dqwen.o4.mysql.user`): per
    `docs/design/managed-tool-output-retention-operations.md`, grant
    `CREATE`/`DROP DATABASE` and schema privileges on generated `qwen_o4_%`
    catalogs (for example ``GRANT ALL PRIVILEGES ON `qwen_o4_%`.*``) plus
    `SELECT` on `performance_schema.data_lock_waits`,
    `performance_schema.data_locks` and `performance_schema.threads`.
- **Schema baseline and catalog ownership.**
  - Managed Agent currently edits its shared
    `packages/managed-agent-server/persistence/src/main/resources/db/managed-schema/V1__managed_schema.sql`
    baseline in place rather than adding V2+ migrations, so recreate a fresh
    database per arm and whenever the baseline changes.
  - Hosted fault-gate ITs (`-Phosted-harness-mysql`) create `fg*_fire` tables
    (`fg8b_fire`, `fg9b_fire`, `fg10c_fire`, `fg11b_fire`); if a Hosted IT is
    killed before cleanup, a stray `fg*_fire` table fails schema validation, so
    `-Phosted-harness-gates` boots on its own fresh pre-created catalog (CI
    creates `qwen_admission_ci`).
  - O4 (`-Po4-mysql-gates`): `O4MySqlDatabase` connects to an existing dedicated
    `/qwen_o4_[a-zA-Z0-9_]+` catalog (for example `CREATE DATABASE qwen_o4_gate;`;
    CI creates `qwen_o4_ci`) with only six allowlisted JDBC query options
    (`allowPublicKeyRetrieval`, `useSSL`, `sslMode`, `characterEncoding`,
    `connectTimeout`, `socketTimeout` — rejecting `createDatabaseIfNotExist`),
    then creates and drops a fresh random `qwen_o4_<uuid>` database per case.
    The `-Po4-mysql-gates` profile sets `qwen.o4.required=true`; running
    `O4MySqlGate` outside that profile without `-Dqwen.o4.required=true` skips
    silently via `Assumptions.assumeTrue`.

### Choosing profiles and gate commands locally

For `-Pmysql-integration` and `-Phosted-harness-mysql`, select the affected
`-Dit.test=<Class>` cases locally and leave full unfiltered runs (plus
`scripts/check-failsafe-reports.js` completeness guards) to `sdk-java.yml`.
**Exception for gate profiles** (`-Po4-mysql-gates`, `-Phosted-harness-gates`,
`-Pevent-transport-multi-node-gates`): preserve the unfiltered two-stage
contract (`mvn ... && node scripts/check-failsafe-reports.js <family>
packages/managed-agent-server`) without `-Dit.test` selectors; any filtered or
skipped gate run must be recorded as _Not covered_.

| Profile / Job Command                                                                                                                                                         | What it proves                                                                      | Extra runtime requirements                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `-Pmysql-integration`                                                                                                                                                         | SQL, transactions, InnoDB locking, writer leases, schema validation, crash/takeover | Multi-fork (`-Dmysql.integration.forks=2`) requires a distinct MySQL instance per fork (`-Dmysql.url.1`, `-Dmysql.url.2`) to isolate InnoDB deadlock counters; `max_allowed_packet >= 134217728` on every instance.                                                                                                                                                                                                                                                                                                                                                                                           |
| `-Phosted-harness-mysql`                                                                                                                                                      | End-to-end Spring + MySQL + Hosted Harness + native worker fault gates              | Single fork, exclusive DB ownership (clears `ma_` tables between top-level classes; fault-gate ITs write `fg*_fire` tables), bundled `dist/cli.js`; hook-cancellation cases (`HostedExtensionsIT` / FG8) also need a Linux delegated cgroup v2 root (`QWEN_MANAGED_HOOK_CGROUP_ROOT` with `cgroup.kill`).                                                                                                                                                                                                                                                                                                     |
| `-Phosted-harness-gates`                                                                                                                                                      | Hosted admission witness gates                                                      | Fresh pre-created catalog (clean of any leftover `fg*_fire` tables from killed Hosted ITs), bundled `dist/cli.js`, unfiltered two-stage run followed by `node scripts/check-failsafe-reports.js hosted-gates packages/managed-agent-server`.                                                                                                                                                                                                                                                                                                                                                                  |
| `-Po4-mysql-gates`                                                                                                                                                            | O4 filesystem process and capacity gates                                            | Existing dedicated `/qwen_o4_[a-zA-Z0-9_]+` catalog, `-Dqwen.o4.mysql.url` (no `createDatabaseIfNotExist`), `-Dqwen.o4.mysql.user` (DDL `CREATE`/`DROP DATABASE` + `SELECT` on `performance_schema.data_lock_waits`, `data_locks`, `threads`), `QWEN_O4_MYSQL_PASSWORD`, `qwen.o4.required=true` (set by profile), unfiltered two-stage run `&& node scripts/check-failsafe-reports.js o4-mysql packages/managed-agent-server`. Does not need `dist/cli.js`.                                                                                                                                                  |
| `-Pevent-transport-multi-node-gates`                                                                                                                                          | Multi-node event transport with MySQL + broker                                      | MySQL 8.4 **plus** RocketMQ 5.5.1 (locally via `scripts/rocketmq-lite-broker.sh` — note its unauthenticated proxy/HA bind-address warning), bundled `dist/cli.js`, `-Dnode.executable`, `-Dqwen.cli.entry`, `-Dqwen.gate.rocketmq.endpoints`, `-Dqwen.gate.rocketmq.topic`, `-Dqwen.gate.rocketmq.work-dir`, `-Dgc.mq.endpoints`, `-Dgc.mq.topic`, `-Dgc.mq.group` (CI also passes `-Dqwen.gate.faketime.library`), unfiltered two-stage run `&& node scripts/check-failsafe-reports.js event-transport-multi-node packages/managed-agent-server`. If RocketMQ is absent locally, record under _Not covered_. |
| `hosted-failover-e2e` CI job (`npm run test:e2e:managed-session-failover`, `npm run test:e2e:managed-inflight-failover`, `npm run test:e2e:managed-continuation-failover`, …) | Packaged server JAR + bundled CLI + private `mysqld` failover E2E                   | Run concrete script names (`npm run` does not expand globs; check `hosted-failover-e2e` in `.github/workflows/sdk-java.yml` for the full arm list and never report one script as full failover coverage). Requires the arm's server JAR built with `mvn --batch-mode --no-transfer-progress -Dmaven.repo.local="$ARM_M2" -f packages/managed-agent-server/pom.xml -DskipTests package`, bundled `dist/cli.js`, and local `mysqld`/`mysql` binaries (see `integration-tests/helpers/provider-media-mysql.mjs`).                                                                                                |

Example focused offline invocation from a credential-free test container
attached to `$NET` with `$ARM_M2` mounted (reaching fork 1 via container DNS
`${DB_HOST}:3306`):

```bash
mvn -o --batch-mode --no-transfer-progress \
  -Dmaven.repo.local="$ARM_M2" \
  -f packages/managed-agent-server/pom.xml \
  -pl verification \
  -Pmysql-integration \
  -Dit.test=ChangedMySqlIT \
  -Dmysql.url="jdbc:mysql://${DB_HOST}:3306/managed_agent_test?createDatabaseIfNotExist=true&allowPublicKeyRetrieval=true&useSSL=false" \
  -Dmysql.user=root \
  -Dmysql.password="$DB_PASSWORD" \
  test-compile failsafe:integration-test failsafe:verify checkstyle:check
```

Invoking `test-compile failsafe:integration-test failsafe:verify` on
`-pl verification` skips surefire's ~490 H2 unit tests (which
`-Pmysql-integration` otherwise runs with `reuseForks=false`) while running the
selected MySQL IT against the warmed `$ARM_M2` modules. When a prerequisite is
missing locally (for example cgroup v2 delegation on macOS or unprivileged
containers, or RocketMQ 5.5.1), record the exact skipped profile and owning
`sdk-java.yml` job under _Not covered_ rather than weakening assertions or
substituting H2.
