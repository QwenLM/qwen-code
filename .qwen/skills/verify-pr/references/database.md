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
     covered_. Because the host-created seed and battery containers are separate
     from the step-3 round container and cannot read its container-local nonce,
     register the round under `--execution host` or `--execution vm` using the
     full prepare invocation in SKILL.md's _Local invocation_ section (supplying
     `--round`, `--context-out`, `--trust-pr-head` or
     `--approval ... --state-root ...`, plus `--attestation` for `vm`, and a
     `--reason` naming the seed container and its mirror-egress network
     alongside the sidecar image, battery image, and `--internal` DB network)
     **before** running the seed or battery (a round already registered
     `container` must re-register with `--execution host|vm`, tear down the old
     round container/proxy per SKILL.md step 5, and keep prepare's approved
     `boundary.json` — never declare `mode:"container"` for a host-created
     battery). On the host, have the arm's setup script create a dedicated
     per-arm internal bridge network
     (`docker network create --internal qwen-verify-db-<n>-<id>-<arm>`) with no
     outbound routing and fresh per-arm random passwords (do not pre-create
     that network by hand — setup refuses pre-existing networks so a name
     collision never tears down another live arm); two live arms (such as
     `base` and `head`) must never share an internal network or a password.
     Attach only that arm's disposable database sidecar(s) (pinned to CI's
     engine version, no host port published unless a trusted host check needs
     it) and its credential-free PR test container to that network, reaching the
     database by container name over internal DNS. Never use `--network host`,
     never bind-mount the host PR tree read-write into the seed or battery
     container (deliver the sanitized tree by **copy-in** via `docker cp` so
     in-boundary writes stay inside the container), never mount host DB client
     configs (`~/.my.cnf`, `~/.pgpass`, `settings.xml`), and never pass the
     Docker socket into the PR container. Seed offline build and dependency
     caches **inside a credential-free seed container** into an empty per-arm
     directory (sanitized PR copy delivered by copy-in, dedicated mirror-only
     seed network that is never the `--internal` database network, never running
     PR build tools, `npm ci`, or `pnpm install` directly against a PR tree on
     the host — even `--frozen-lockfile --ignore-scripts` still executes a PR
     tree's `.pnpmfile.mjs` hooks on the host; run JS dependency fetches inside
     a credential-free `node:22-bookworm` JS boundary with an allowlisted
     registry — never inside the Maven seed container, which ships no Node
     runtime, and widening the Maven seed network for npm requires
     `credentialFree: false` — or restrict any pre-containerisation install
     strictly to the trusted base tree when the diff does not touch
     `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `.npmrc`,
     `.pnpmfile.*` or `patches/**`), strip mutable resolver state, reject
     escaping symlinks, write a provenance marker (`seed.json`) recording
     observed checks and the concrete image digest, and mount the seeded
     repository **read-only** into the offline PR test container attached to the
     `--internal` network. Record prepare's approved execution mode alongside
     the seed container/network, sidecar image, battery image, and `--internal`
     network in `**Boundary.**`.
     Note on host bridge gateway: Docker's `--internal` blocks off-subnet
     `FORWARD` traffic, not packets aimed at the host's own bridge gateway
     (`INPUT`). Keep host services bound to `127.0.0.1` (or block
     bridge-interface `INPUT`), keep any model-turn container separate from a
     `--network none` or DB-only battery container, and do not leave a
     bridge-bound model-credential proxy reachable while the battery runs.
     Note on storage lifetime: an in-memory `tmpfs` datadir is valid **only for
     single-lifetime arms** where the database container is never restarted
     mid-run. For any server-restart or crash-recovery arm, use a disposable
     per-arm named volume (removed in teardown) or Topology 2's private scratch
     directory, pass persistent server flags so runtime limits survive restart,
     and assert that seeded schema and rows survive the restart before trusting
     the recovery result.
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
  `fs.aio-max-nr`, disabling binary logging or replication archiving when no
  replication claim is under test, and passing payload/packet limits as server
  startup flags so restart arms do not silently revert to engine defaults.
- **Session/global parameters and strict modes.** Match CI's payload limits,
  transaction isolation, charset/collation and strict SQL modes before opening
  the first application connection, and verify them on every database instance
  in a multi-fork arm. When verifying leases, TTLs or database timestamps, test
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
  container whose startup logs must survive early exit; let teardown remove it
  after dumping logs.

## Isolation across arms, forks, and scenarios

- **Fresh database and isolated network per arm.** Base, head and trial-merge
  arms must never share a catalog, server, credential or `--internal` network.
  When a module edits a baseline schema in place rather than adding numbered
  migrations, base and head can hold incompatible tables under the same schema
  version: create a fresh catalog (or fresh sidecar container(s)) for each arm.
- **Separate instances for server-global state.** Separate schemas inside one
  server do **not** isolate server-global counters or state (such as deadlock
  counters, global system variables, or crash/restart tests). Give every
  parallel test fork and every server-level fault test its own database
  instance, and run readiness, parameter verification and teardown across the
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

- **Sidecar containers and volumes.** Name every per-arm network
  (`qwen-verify-db-<n>-<id>-<arm>`), every sidecar container, and every
  disposable named volume with the PR number, per-round suffix, arm label and
  fork index. Separate setup from teardown so a successful setup persists its
  generated coordinates and credentials to an explicit `0600` state file inside
  the round's scratch directory and leaves the sidecars running for the workload
  (cleaning up only resources created by that run on setup error or
  `INT`/`TERM` via `trap 'exit 130' INT; trap 'exit 143' TERM`). After the
  workload finishes, invoke the standalone teardown script (preserving any
  non-zero workload exit code if called from an `EXIT` trap) to remove every
  container, remove every disposable named volume **without silencing errors**,
  and remove the network **without silencing errors** — on failure, print
  inspect output to stderr and exit non-zero.
- **Direct local server processes** (inside an approved `vm`/`waived` boundary):
  1. **Cap runaway logs (`ulimit -f`).** Set `RLIMIT_FSIZE` well above the
     expected datadir size and direct server diagnostics to a dedicated engine
     error-log file so a leaked process cannot fill the volume. Note the shell
     block-size trap: `ulimit -f` counts 1024-byte blocks in `bash`, whereas
     `dash` (POSIX `/bin/sh`) counts 512-byte blocks — `ulimit -f 8388608` caps
     files at 8 GiB in `bash` but only 4 GiB in `dash`, which can kill a
     legitimate database file growth with `SIGXFSZ`.
  2. **Pair start and stop with a PID file, start-time identity, and
     `INT`/`TERM`/`EXIT` traps.** `exec` the server binary in a subshell so `$!`
     is the server PID, record its start time (for example `/proc/$PID/stat`
     field 22 `starttime` on Linux) alongside the PID, trap `INT` and `TERM` to
     exit so the `EXIT` trap always runs (even under `dash`), shut the server
     down gracefully first, and send `kill -9` only after confirming the PID
     still names the server you started (matching the recorded `starttime`, so a
     recycled PID cannot kill a sibling arm's server).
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

#### Java toolchain

JDK 21 and Maven 3.9.11 (pin `maven:3.9.11-eclipse-temurin-21` — or by image
digest when recording the round's runtime — rather than a rolling `maven:3.9`
alias).

#### Sibling SDK install and seed-container reactor warm-up into `$ARM_M2`

`packages/sdk-java/qwencode` is a separate Maven project with a fixed
(non-SNAPSHOT) version; running `mvn -pl ... -am` in
`packages/managed-agent-server` does **not** rebuild it. Per
`docs/design/2026-11-14-verify-pr-java-container-recipe.md`, **no host step
runs a Maven goal against the PR's POMs** (`-DskipTests` does not stop plugins
bound to `compile` or `process-classes`), the sanitized PR tree reaches the seed
container by **copy-in** (`docker create` + `docker cp` + `docker start -a -i`,
never a writable `-v "${ARM_TREE}:/work"` bind mount, so in-boundary writes stay
inside the container), every re-seed starts from an **empty** arm-private
`$ARM_M2` directory, and the seed container mounts a credential-free
`SEED_SETTINGS` Maven `settings.xml` with `<mirrorOf>*</mirrorOf>` on a
dedicated per-arm seed network `SEED_NET` (`qwen-verify-seed-<n>-<id>-<arm>`,
which must **not** be a Docker built-in network such as `host`/`bridge`/`none`
and must **not** be the `--internal` database network because it must reach the
allowlisted mirror). To produce a valid `credentialFree: true` boundary seed
that `run-db-workload.sh` accepts, pre-create a firewall-restricted mirror-only
network on the host and pass `SEED_NET_PRECREATED=1 SEED_NET=<network>
SEED_EGRESS_ATTESTATION="<rule summary>"`. Leaving `SEED_NET_PRECREATED=0`
(default) creates a plain script-labelled bridge for local smoke-seeding only
(removing it on exit) and writes `credentialFree: false`, which
`run-db-workload.sh` refuses so an unfirewalled seed cannot silently feed a
boundary round. Before exit, strip the complete mutable-resolver-state set
(`_remote.repositories`, `*.lastUpdated`, `resolver-status.properties`,
`maven-metadata-*.xml*`, `*.part`, `*.part.lock`, `*.tmp`) so negative-cache
entries never ride into the read-only offline battery, refuse any symlinks in
`$ARM_M2`, and write the `seed.json` provenance marker recording the resolved
image digest (`@sha256:...`), `arm`, and observed checks. Save this block as a
standalone script (for example `seed-db.sh`) and run it as a child process.
Swap `-Pmysql-integration` for the target profile when warming another profile,
and run containerized Maven steps as a non-root UID
(`--user "$(id -u):$(id -g)" -e HOME=/tmp -e MAVEN_CONFIG=/tmp/.m2`) so
`$ARM_M2` stays removable by the host user:

```bash
set -euo pipefail
PR="${PR:?set PR to the PR number}"
ROUND_ID="${ROUND_ID:?set ROUND_ID to a unique per-round suffix}"
ARM="${ARM:?set ARM to a per-arm label such as base or head}"
ARM_TREE="${ARM_TREE:?set ARM_TREE to the sanitized arm checkout}"
ARM_M2="${ARM_M2:?set ARM_M2 to an empty absolute arm-private Maven repository path}"
SEED_SETTINGS="${SEED_SETTINGS:?set SEED_SETTINGS to an absolute credential-free settings.xml with <mirrorOf>*</mirrorOf>}"
SEED_NET="${SEED_NET:-qwen-verify-seed-${PR}-${ROUND_ID}-${ARM}}"
SEED_NET_PRECREATED="${SEED_NET_PRECREATED:-0}"
SEED_EGRESS_ATTESTATION="${SEED_EGRESS_ATTESTATION:-}"

case "$ARM" in
  ''|*[!A-Za-z0-9._-]*) echo "ARM must match [A-Za-z0-9._-]+" >&2; exit 2 ;;
esac
case "$SEED_NET" in
  host|bridge|none|default) echo "Refusing built-in Docker network as SEED_NET: $SEED_NET" >&2; exit 2 ;;
esac
if [[ "$SEED_EGRESS_ATTESTATION" =~ [^A-Za-z0-9._:/=,+@\ -] ]]; then
  echo "SEED_EGRESS_ATTESTATION contains unsupported characters" >&2
  exit 2
fi
while [ "$ARM_TREE" != "/" ] && [ "${ARM_TREE%/}" != "$ARM_TREE" ]; do
  ARM_TREE="${ARM_TREE%/}"
done
if [ "$ARM_TREE" = "/" ] || [ ! -d "$ARM_TREE" ] || [ -L "$ARM_TREE" ]; then
  echo "ARM_TREE must be an existing non-symlink directory: $ARM_TREE" >&2
  exit 2
fi
case "$SEED_SETTINGS" in
  /*) ;;
  *) echo "SEED_SETTINGS must be an absolute path: $SEED_SETTINGS" >&2; exit 2 ;;
esac
if [ ! -f "$SEED_SETTINGS" ] || [ -L "$SEED_SETTINGS" ]; then
  echo "SEED_SETTINGS must be an existing regular file: $SEED_SETTINGS" >&2
  exit 2
fi
python3 - "$SEED_SETTINGS" <<'PY'
import sys
import xml.etree.ElementTree as ET
from urllib.parse import urlsplit

path = sys.argv[1]
with open(path, "rb") as fh:
    raw = fh.read()
try:
    text_xml = raw.decode("utf-8")
except UnicodeDecodeError:
    print("Refusing non-UTF-8 SEED_SETTINGS: " + path, file=sys.stderr)
    sys.exit(2)
if "<!DOCTYPE" in text_xml.upper() or "<!ENTITY" in text_xml.upper():
    print("Refusing SEED_SETTINGS with DTD/ENTITY declarations: " + path, file=sys.stderr)
    sys.exit(2)
try:
    root = ET.fromstring(text_xml)
except ET.ParseError as exc:
    print("Invalid XML in SEED_SETTINGS (" + path + "): " + str(exc), file=sys.stderr)
    sys.exit(2)

def local(tag):
    return tag.rsplit("}", 1)[-1].lower()

if local(root.tag) != "settings":
    print("SEED_SETTINGS root element must be <settings>: " + path, file=sys.stderr)
    sys.exit(2)

forbidden = {"server", "servers", "proxy", "proxies", "password", "passphrase", "privatekey", "username"}
for el in root.iter():
    name = local(el.tag)
    if name in forbidden and (name not in {"servers", "proxies"} or len(list(el)) > 0):
        print("Refusing SEED_SETTINGS carrying credentials, server, or proxy blocks: " + path, file=sys.stderr)
        sys.exit(2)
    if name == "url":
        text = (el.text or "").strip()
        u = urlsplit(text)
        if (
            "${" in text
            or any(c.isspace() for c in text)
            or u.scheme not in ("http", "https")
            or not u.hostname
            or u.username is not None
            or u.password is not None
            or "@" in u.netloc
            or u.query
            or u.fragment
        ):
            print("Refusing SEED_SETTINGS <url> with embedded credentials, query/fragment, interpolation, or invalid host: " + path, file=sys.stderr)
            sys.exit(2)

mirrors = [m for ch in root if local(ch.tag) == "mirrors" for m in ch if local(m.tag) == "mirror"]
if len(mirrors) != 1:
    print("SEED_SETTINGS must define exactly one active <mirror>: " + path, file=sys.stderr)
    sys.exit(2)
mirror_of = [(c.text or "").strip() for c in mirrors[0] if local(c.tag) == "mirrorof"]
mirror_urls = [(c.text or "").strip() for c in mirrors[0] if local(c.tag) == "url"]
if mirror_of != ["*"] or len(mirror_urls) != 1:
    print("SEED_SETTINGS must redirect all repositories with <mirrorOf>*</mirrorOf>: " + path, file=sys.stderr)
    sys.exit(2)
PY
case "$ARM_M2" in
  /*) ;;
  *) echo "ARM_M2 must be an absolute path: $ARM_M2" >&2; exit 2 ;;
esac
while [ "$ARM_M2" != "/" ] && [ "${ARM_M2%/}" != "$ARM_M2" ]; do
  ARM_M2="${ARM_M2%/}"
done
if [ "$ARM_M2" = "/" ] || [ -L "$ARM_M2" ] || { [ -e "$ARM_M2" ] && [ ! -d "$ARM_M2" ]; }; then
  echo "Refusing symlink or non-directory ARM_M2: $ARM_M2" >&2
  exit 2
fi
if [ -d "$ARM_M2" ] && [ -n "$(ls -A "$ARM_M2")" ]; then
  echo "Refusing non-empty ARM_M2 ($ARM_M2): remove it before re-seeding" >&2
  exit 2
fi

SEED_IMAGE_DIGEST="$(docker image inspect --format '{{index .RepoDigests 0}}' maven:3.9.11-eclipse-temurin-21 2>/dev/null || true)"
if ! [[ "$SEED_IMAGE_DIGEST" =~ @sha256:[0-9a-f]{64}$ ]]; then
  echo "Refusing seed without a resolved @sha256 digest for maven:3.9.11-eclipse-temurin-21 (pull the image first)" >&2
  exit 2
fi

RUN_OWNER="$$-$(openssl rand -hex 8)"
SEED_CID="qwen-verify-seed-ctr-${PR}-${ROUND_ID}-${ARM}"
SEED_CTR_CREATED=0
SEED_NET_CREATED=0
seed_cleanup() {
  local status=$?
  local rc=0
  if [ "$SEED_CTR_CREATED" -eq 1 ] && [ "$(docker inspect --format '{{index .Config.Labels "qwen-verify-owner"}}' "$SEED_CID" 2>/dev/null || true)" = "$RUN_OWNER" ]; then
    docker rm -f "$SEED_CID" >/dev/null 2>&1 || rc=1
  fi
  if [ "$SEED_NET_CREATED" -eq 1 ] && [ "$(docker network inspect --format '{{index .Labels "qwen-verify-owner"}}' "$SEED_NET" 2>/dev/null || true)" = "$RUN_OWNER" ]; then
    if ! docker network rm "$SEED_NET" >/dev/null; then
      docker network inspect --format '{{json .Containers}}' "$SEED_NET" >&2 || true
      rc=1
    fi
  fi
  if [ "$status" -eq 0 ] && [ "$rc" -ne 0 ]; then
    exit "$rc"
  fi
  return "$status"
}
trap seed_cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if docker inspect "$SEED_CID" >/dev/null 2>&1; then
  echo "Refusing pre-existing seed container: $SEED_CID" >&2
  exit 2
fi

if [ "$SEED_NET_PRECREATED" = "1" ]; then
  if ! docker network inspect "$SEED_NET" >/dev/null 2>&1; then
    echo "Pre-created seed network does not exist: $SEED_NET" >&2
    exit 2
  fi
  if [ "$(docker network inspect --format '{{index .Labels "qwen-verify-seed"}}' "$SEED_NET" 2>/dev/null || true)" = "1" ]; then
    echo "Refusing script-created plain bridge under SEED_NET_PRECREATED=1: $SEED_NET" >&2
    exit 2
  fi
else
  if docker network inspect "$SEED_NET" >/dev/null 2>&1; then
    echo "Refusing pre-existing seed network: $SEED_NET" >&2
    exit 2
  fi
  # Dedicated mirror-egress seed network (never the --internal DB network);
  # pass SEED_NET_PRECREATED=1 with an operator firewall-restricted network
  # and SEED_EGRESS_ATTESTATION to earn credentialFree:true in seed.json.
  SEED_NET_CREATED=1
  docker network create --label qwen-verify-seed=1 --label "qwen-verify-owner=${RUN_OWNER}" "$SEED_NET" >/dev/null
fi

mkdir -p "$ARM_M2"
SEED_CTR_CREATED=1
docker create --name "$SEED_CID" --label "qwen-verify-owner=${RUN_OWNER}" -i --network "$SEED_NET" \
  --user "$(id -u):$(id -g)" -e HOME=/tmp -e MAVEN_CONFIG=/tmp/.m2 \
  -v "${ARM_M2}:/m2" \
  -v "${SEED_SETTINGS}:/seed-settings.xml:ro" \
  "$SEED_IMAGE_DIGEST" bash -s >/dev/null
docker cp "$ARM_TREE" "${SEED_CID}:/work"
docker start -a -i "$SEED_CID" <<'SEED'
set -euo pipefail
cd /work
mvn --batch-mode --no-transfer-progress \
  -s /seed-settings.xml \
  -Dmaven.repo.local=/m2 \
  -f packages/sdk-java/qwencode/pom.xml \
  -DskipTests -Dgpg.skip=true -Dmaven.javadoc.skip=true install

mvn --batch-mode --no-transfer-progress \
  -s /seed-settings.xml \
  -Dmaven.repo.local=/m2 \
  -f packages/managed-agent-server/pom.xml \
  -Pmysql-integration \
  -DskipTests -DskipITs install checkstyle:check

FAILSAFE_VER="$(sed -n 's/.*<maven-failsafe-plugin\.version>\([^<]*\)<\/maven-failsafe-plugin\.version>.*/\1/p' packages/managed-agent-server/pom.xml | head -n 1)"
mvn --batch-mode --no-transfer-progress \
  -s /seed-settings.xml \
  -Dmaven.repo.local=/m2 \
  -f packages/managed-agent-server/pom.xml \
  -N dependency:get \
  -Dartifact="org.apache.maven.surefire:surefire-junit-platform:${FAILSAFE_VER:?missing maven-failsafe-plugin.version}"

find /m2 \( \
  -name '_remote.repositories' \
  -o -name '*.lastUpdated' \
  -o -name 'resolver-status.properties' \
  -o -name 'maven-metadata-*.xml*' \
  -o -name '*.part' \
  -o -name '*.part.lock' \
  -o -name '*.tmp' \
\) -delete
SEED

if [ -n "$(find "$ARM_M2" -type l -print | sed -n '1p')" ]; then
  echo "Refusing symlinks left inside ARM_M2 ($ARM_M2)" >&2
  exit 2
fi

if [ "$SEED_NET_PRECREATED" = "1" ] && [ -n "$SEED_EGRESS_ATTESTATION" ]; then
  CREDENTIAL_FREE="true"
  EGRESS_RECORD="$SEED_EGRESS_ATTESTATION"
else
  CREDENTIAL_FREE="false"
  EGRESS_RECORD="unverified (plain docker network create)"
fi

(
  umask 077
  set -C
  cat > "${ARM_M2}/seed.json" <<JSON
{"credentialFree":${CREDENTIAL_FREE},"arm":"${ARM}","image":"${SEED_IMAGE_DIGEST}","gate":null,"attestation":{"settings":"verified <mirrorOf>*</mirrorOf>, no credential blocks","egress":"${EGRESS_RECORD}"}}
JSON
)
```

#### Bundled CLI (for Hosted, multi-node event transport, and failover arms)

The `hosted-harness-mysql`, `hosted-harness-gates`, and
`event-transport-multi-node-gates` Maven profiles — and the
`hosted-failover-e2e` CI job — require a freshly built and bundled `dist/cli.js`
built inside a credential-free `node:22-bookworm` JS container boundary
(`npm run build && npm run bundle`, never running `pnpm install` — even with
`--frozen-lockfile --ignore-scripts`, which still executes a PR tree's
`.pnpmfile.mjs` hooks — or PR `prepare`/`postinstall` scripts on the host; run
JS dependency fetches inside the credential-free `node:22-bookworm` JS boundary
with an allowlisted npm registry — never inside the Maven seed container, which
ships no Node runtime, and widening `SEED_NET` for npm requires
`credentialFree: false` — or restrict any pre-containerisation install strictly
to the trusted base tree when the diff does not touch `package.json`,
`pnpm-lock.yaml`, `pnpm-workspace.yaml`, `.npmrc`, `.pnpmfile.*`, or
`patches/**`).
Note that `-Po4-mysql-gates`'s Maven gates do **not** require `dist/cli.js`
(though its post-run `scripts/check-failsafe-reports.js` completeness guard
still needs a Node 22 runtime against the copied-out reports). Native CSI
conformance cases also load built `packages/core/dist` and `packages/cli/dist`.
Both `-Dnode.executable` and `-Dqwen.cli.entry` must resolve **inside the
container that runs Maven**: the stock `maven:3.9.11-eclipse-temurin-21` image
ships no Node runtime, so Hosted and event-transport battery containers either
bind-mount a Node 22 binary (passing the in-container path to
`-Dnode.executable`) and pass `-Dqwen.cli.entry=/work/dist/cli.js`, or use a
combined JDK 21 + Node 22 image. Record the `dist/cli.js` SHA-256 alongside the
test logs.

### CI-aligned MySQL 8.4 sidecar setup and teardown (host-side, per arm)

MySQL 8.4 is the supported database family (`sdk-java.yml` pins `mysql:8.4.6`;
MariaDB no longer has a CI lane or an ongoing compatibility guarantee). Setup
and teardown are separate blocks so the sidecars stay alive across the workload
step and only clean up resources **created by this run** on setup failure or
interrupt (refusing pre-existing containers, networks, volumes or state files so
a name collision never tears down another live arm, and recording each
non-pre-existing network, volume, and container name into its cleanup list
**before** invoking `docker create` / `docker volume create` /
`docker network create` — then calling `docker start` — so an interrupt or
failure mid-create or mid-start still cleans up every resource created by this
run). Save the setup block as a standalone script (for example `setup-db.sh`)
and run it as a child process (`bash setup-db.sh`) — never `source` it into a
caller shell, because its `set -euo pipefail` and `trap cleanup_on_error EXIT`
would replace the caller's `EXIT` teardown trap. Setup creates a dedicated
per-arm `--internal` network, generates unconditional per-arm random passwords,
passes `--max-allowed-packet=134217728` as a persistent server startup flag (so
it survives `docker restart` on named-volume arms), creates the CI-required
catalogs (`managed_agent_test`, `hosted_harness_test`, `event_transport_test`,
`qwen_admission_ci`, `qwen_o4_gate`) and non-root accounts (`qwen` and
`o4_user`, followed by `ALTER USER` so credentials always match), and persists
all handoff variables — including `DB_HOSTS`, per-fork `DB_HOST_1`…`DB_HOST_N`,
`DB_PASSWORD`, `QWEN_DB_PASSWORD`, and `QWEN_O4_MYSQL_PASSWORD` — to an explicit
`0600` `$STATE_FILE` inside the round's scratch directory:

```bash
set -euo pipefail
PR="${PR:?set PR to the PR number}"
ROUND_ID="${ROUND_ID:?set ROUND_ID to a unique per-round suffix}"
ARM="${ARM:?set ARM to a per-arm label such as base or head}"
ARM_M2="${ARM_M2:?set ARM_M2 to the seeded arm-private Maven repository path}"
STATE_FILE="${STATE_FILE:?set STATE_FILE under the round scratch directory}"
FORKS="${FORKS:-1}"
STORAGE_MODE="${STORAGE_MODE:-tmpfs}"

case "$ARM" in
  ''|*[!A-Za-z0-9._-]*) echo "ARM must match [A-Za-z0-9._-]+" >&2; exit 2 ;;
esac
case "$FORKS" in
  ''|*[!0-9]*|0*) echo "FORKS must be a positive integer" >&2; exit 2 ;;
esac
case "$STORAGE_MODE" in
  tmpfs|volume) ;;
  *) echo "STORAGE_MODE must be tmpfs or volume" >&2; exit 2 ;;
esac
if [ -e "$STATE_FILE" ] || [ -L "$STATE_FILE" ]; then
  echo "Refusing pre-existing or symlink STATE_FILE: $STATE_FILE" >&2
  exit 2
fi

NET="qwen-verify-db-${PR}-${ROUND_ID}-${ARM}"
if docker network inspect "$NET" >/dev/null 2>&1; then
  echo "Refusing pre-existing network (possible live arm collision): $NET" >&2
  exit 2
fi
for fork in $(seq 1 "$FORKS"); do
  c="qwen-verify-mysql-${PR}-${ROUND_ID}-${ARM}-f${fork}"
  if docker inspect "$c" >/dev/null 2>&1; then
    echo "Refusing pre-existing container: $c" >&2
    exit 2
  fi
  if [ "$STORAGE_MODE" = "volume" ]; then
    v="qwen-verify-mysql-vol-${PR}-${ROUND_ID}-${ARM}-f${fork}"
    if docker volume inspect "$v" >/dev/null 2>&1; then
      echo "Refusing pre-existing volume: $v" >&2
      exit 2
    fi
  fi
done

RUN_OWNER="$$-$(openssl rand -hex 8)"
DB_PASSWORD="$(openssl rand -hex 16)"
QWEN_DB_PASSWORD="$(openssl rand -hex 16)"
QWEN_O4_MYSQL_PASSWORD="$(openssl rand -hex 16)"
DB_HOST="qwen-verify-mysql-${PR}-${ROUND_ID}-${ARM}-f1"
PROBE_OUT="$(mktemp "${TMPDIR:-/tmp}/qwen-verify-probe.XXXXXX")"
CONTAINERS=()
VOLUMES=()
NET_CREATED=0
STATE_WRITTEN=0
SETUP_OK=0

cleanup_on_error() {
  local status=$?
  rm -f "$PROBE_OUT"
  if [ "$SETUP_OK" -eq 1 ]; then
    return "$status"
  fi
  if [ "$STATE_WRITTEN" -eq 1 ]; then
    rm -f "$STATE_FILE"
  fi
  if [ "${#CONTAINERS[@]}" -gt 0 ]; then
    for c in "${CONTAINERS[@]}"; do
      if [ "$(docker inspect --format '{{index .Config.Labels "qwen-verify-owner"}}' "$c" 2>/dev/null || true)" = "$RUN_OWNER" ]; then
        docker rm -f "$c" >/dev/null 2>&1 || true
      fi
    done
  fi
  if [ "${#VOLUMES[@]}" -gt 0 ]; then
    for v in "${VOLUMES[@]}"; do
      if [ "$(docker volume inspect --format '{{index .Labels "qwen-verify-owner"}}' "$v" 2>/dev/null || true)" = "$RUN_OWNER" ]; then
        docker volume rm "$v" >/dev/null 2>&1 || true
      fi
    done
  fi
  if [ "$NET_CREATED" -eq 1 ] && [ "$(docker network inspect --format '{{index .Labels "qwen-verify-owner"}}' "$NET" 2>/dev/null || true)" = "$RUN_OWNER" ]; then
    docker network rm "$NET" >/dev/null 2>&1 || true
  fi
  return "$status"
}
trap cleanup_on_error EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

NET_CREATED=1
docker network create --internal --label "qwen-verify-owner=${RUN_OWNER}" "$NET"
for fork in $(seq 1 "$FORKS"); do
  c="qwen-verify-mysql-${PR}-${ROUND_ID}-${ARM}-f${fork}"
  if [ "$STORAGE_MODE" = "volume" ]; then
    v="qwen-verify-mysql-vol-${PR}-${ROUND_ID}-${ARM}-f${fork}"
    VOLUMES+=("$v")
    docker volume create --label "qwen-verify-owner=${RUN_OWNER}" "$v" >/dev/null
    mount_arg="type=volume,src=${v},dst=/var/lib/mysql"
  else
    mount_arg="type=tmpfs,destination=/var/lib/mysql"
  fi
  CONTAINERS+=("$c")
  docker create --name "$c" --label "qwen-verify-owner=${RUN_OWNER}" --network "$NET" \
    --mount "$mount_arg" \
    --env MYSQL_ROOT_PASSWORD="$DB_PASSWORD" \
    mysql:8.4.6 --innodb-use-native-aio=0 --skip-log-bin \
    --max-allowed-packet=134217728 >/dev/null
  docker start "$c" >/dev/null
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

  docker exec -i -e MYSQL_PWD="$DB_PASSWORD" "$c" mysql --user=root <<SQL
SELECT VERSION();
SELECT @@GLOBAL.max_allowed_packet;
CREATE DATABASE IF NOT EXISTS managed_agent_test;
CREATE DATABASE IF NOT EXISTS hosted_harness_test;
CREATE DATABASE IF NOT EXISTS event_transport_test;
CREATE DATABASE IF NOT EXISTS qwen_admission_ci;
CREATE DATABASE IF NOT EXISTS qwen_o4_gate;
CREATE USER IF NOT EXISTS 'qwen'@'%' IDENTIFIED BY '${QWEN_DB_PASSWORD}';
ALTER USER 'qwen'@'%' IDENTIFIED BY '${QWEN_DB_PASSWORD}';
GRANT ALL PRIVILEGES ON managed_agent_test.* TO 'qwen'@'%';
GRANT ALL PRIVILEGES ON hosted_harness_test.* TO 'qwen'@'%';
GRANT ALL PRIVILEGES ON event_transport_test.* TO 'qwen'@'%';
GRANT ALL PRIVILEGES ON qwen_admission_ci.* TO 'qwen'@'%';
GRANT SELECT ON performance_schema.user_variables_by_thread TO 'qwen'@'%';
CREATE USER IF NOT EXISTS 'o4_user'@'%' IDENTIFIED BY '${QWEN_O4_MYSQL_PASSWORD}';
ALTER USER 'o4_user'@'%' IDENTIFIED BY '${QWEN_O4_MYSQL_PASSWORD}';
GRANT ALL PRIVILEGES ON \`qwen_o4_%\`.* TO 'o4_user'@'%';
GRANT SELECT ON performance_schema.data_lock_waits TO 'o4_user'@'%';
GRANT SELECT ON performance_schema.data_locks TO 'o4_user'@'%';
GRANT SELECT ON performance_schema.threads TO 'o4_user'@'%';
FLUSH PRIVILEGES;
SQL
done

(
  umask 077
  set -C
  {
    printf 'ARM=%q\n' "$ARM"
    printf 'NET=%q\n' "$NET"
    printf 'ARM_M2=%q\n' "$ARM_M2"
    printf 'DB_HOST=%q\n' "$DB_HOST"
    printf 'DB_PASSWORD=%q\n' "$DB_PASSWORD"
    printf 'QWEN_DB_PASSWORD=%q\n' "$QWEN_DB_PASSWORD"
    printf 'QWEN_O4_MYSQL_PASSWORD=%q\n' "$QWEN_O4_MYSQL_PASSWORD"
    for i in "${!CONTAINERS[@]}"; do
      printf 'DB_HOST_%d=%q\n' "$((i + 1))" "${CONTAINERS[$i]}"
    done
    printf 'DB_HOSTS=('
    for c in "${CONTAINERS[@]}"; do printf ' %q' "$c"; done
    printf ' )\n'
    printf 'CONTAINERS=('
    for c in "${CONTAINERS[@]}"; do printf ' %q' "$c"; done
    printf ' )\n'
    printf 'VOLUMES=('
    if [ "${#VOLUMES[@]}" -gt 0 ]; then
      for v in "${VOLUMES[@]}"; do printf ' %q' "$v"; done
    fi
    printf ' )\n'
  } > "$STATE_FILE"
)
STATE_WRITTEN=1
SETUP_OK=1
echo "DB sidecar ready: STATE_FILE=$STATE_FILE NET=$NET DB_HOST=$DB_HOST"
```

**Restart / crash-recovery caveat.** `STORAGE_MODE=tmpfs`
(`--mount type=tmpfs,destination=/var/lib/mysql`) applies to **single-lifetime**
arms only (matching CI, which never restarts the sidecar mid-run).
`docker restart` discards `tmpfs` and re-initialises an empty datadir; for any
arm that restarts or crashes the MySQL server itself, set `STORAGE_MODE=volume`
(or use Topology 2's private `mysqld` scratch directory), keep
`--max-allowed-packet=134217728` on the server command line so the packet budget
survives restart, and assert that seeded schema and rows survive the restart
before trusting the recovery claim.

After the workload completes, invoke the dedicated teardown script (save it as a
standalone file such as `teardown-db.sh` rather than sourcing `exit "$rc"`
inline inside a caller's `EXIT` trap, which would mask a failing workload exit
code with `0`; from a caller's `EXIT` trap use
`trap 'wrc=$?; STATE_FILE="$STATE_FILE" bash teardown-db.sh || [ "$wrc" -ne 0 ] || wrc=$?; exit "$wrc"' EXIT`):

```bash
set -euo pipefail
STATE_FILE="${STATE_FILE:?set STATE_FILE to the 0600 env file written by setup}"
# shellcheck source=/dev/null
source "$STATE_FILE"

rc=0
for wc in $(docker ps -aq --filter "label=qwen-verify-work-net=${NET}" 2>/dev/null || true); do
  if [ -n "$wc" ]; then
    docker rm -f "$wc" >/dev/null 2>&1 || rc=1
  fi
done
if [ "${#CONTAINERS[@]}" -gt 0 ]; then
  for c in "${CONTAINERS[@]}"; do
    if docker inspect "$c" >/dev/null 2>&1; then
      docker rm -f "$c" >/dev/null 2>&1 || rc=1
    fi
  done
fi
if [ "${#VOLUMES[@]}" -gt 0 ]; then
  for v in "${VOLUMES[@]}"; do
    if docker volume inspect "$v" >/dev/null 2>&1; then
      if ! docker volume rm "$v" >/dev/null; then
        docker volume inspect "$v" >&2 || true
        rc=1
      fi
    fi
  done
fi
if docker network inspect "$NET" >/dev/null 2>&1; then
  if ! docker network rm "$NET" >/dev/null; then
    docker network inspect --format '{{json .Containers}}' "$NET" >&2 || true
    rc=1
  fi
fi
if [ "$rc" -eq 0 ]; then
  rm -f "$STATE_FILE"
fi
exit "$rc"
```

Additional Managed Agent engine requirements to verify when relevant:

- **Strict SQL mode.** Managed connection pools enable `STRICT_TRANS_TABLES` on
  every physical connection and schema admission refuses non-strict connections;
  verify custom DataSource paths preserve strict mode.
- **Non-root grants.**
  - Runtime `qwen` app user: grant
    `SELECT ON performance_schema.user_variables_by_thread` in addition to
    schema privileges, or the managed-agent preflight (`--check`,
    `ManagedAgentPreflight`) reports
    `database: performance_schema grant missing (1142)`.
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
    (`fg8b_fire`, `fg9b_fire`, `fg10c_fire`, `fg11b_fire`);
    `HostedMySqlIsolationExtension` truncates only `ma_`-prefixed tables while
    `ManagedSchema.validate` requires exact table-set equality, so if a Hosted
    IT is killed before cleanup, a stray `fg*_fire` table fails schema
    validation on subsequent runs. Keep `-Phosted-harness-gates` on its own
    fresh pre-created catalog (CI creates `qwen_admission_ci`), and after any
    killed Hosted IT on `hosted_harness_test` either drop leftover fault-gate
    tables before re-running
    (`docker exec -e MYSQL_PWD="$DB_PASSWORD" "$DB_HOST" mysql --user=root hosted_harness_test -e 'DROP TABLE IF EXISTS fg8b_fire, fg9b_fire, fg10c_fire, fg11b_fire'`)
    or tear down and re-setup the sidecar for a fresh datadir.
  - O4 (`-Po4-mysql-gates`): `O4MySqlDatabase` connects to an existing dedicated
    `/qwen_o4_[a-zA-Z0-9_]+` catalog (for example
    `CREATE DATABASE qwen_o4_gate;`; CI creates `qwen_o4_ci`) with only six
    allowlisted JDBC query options (`allowPublicKeyRetrieval`, `useSSL`,
    `sslMode`, `characterEncoding`, `connectTimeout`, `socketTimeout` —
    rejecting `createDatabaseIfNotExist`), then creates and drops a fresh random
    `qwen_o4_<uuid>` database per case. `O4MySqlDatabase` skips via
    `Assumptions.assumeTrue` only when `-Dqwen.o4.mysql.url` is absent and
    `qwen.o4.required` is unset; with `-Dqwen.o4.mysql.url` configured the gates
    run normally even outside `-Po4-mysql-gates`, while the `-Po4-mysql-gates`
    profile sets `qwen.o4.required=true` so an absent URL becomes a hard failure
    in `validateUrl`.

### Choosing profiles and gate commands locally

For `-Pmysql-integration` and `-Phosted-harness-mysql`, select the affected
`-Dit.test=<Class>` cases locally and leave full unfiltered runs (plus
`scripts/check-failsafe-reports.js` completeness guards) to `sdk-java.yml`.
**Exception for gate profiles** (`-Po4-mysql-gates`, `-Phosted-harness-gates`,
`-Pevent-transport-multi-node-gates`): preserve the unfiltered three-stage
copy-in gate contract without `-Dit.test` selectors — (1) run the unfiltered
Maven gate profile inside `$WORK_CID` capturing its exit code without aborting
before copy-out, (2) **before** the workload container's `EXIT` trap removes
`$WORK_CID` (on both passing and failing runs, so a failing gate keeps its
reports), ensure the target parent exists
(`mkdir -p "${ARM_TREE}/packages/managed-agent-server/verification/target"`),
refuse or remove any pre-existing `target/failsafe-reports`, copy
`failsafe-reports` to its explicit non-trailing-slash directory path
(`docker cp "${WORK_CID}:/work/packages/managed-agent-server/verification/target/failsafe-reports" "${ARM_TREE}/packages/managed-agent-server/verification/target/failsafe-reports"`),
and refuse any symlinks inside the copied-out directory, and (3) run
`node scripts/check-failsafe-reports.js <family> "${ARM_TREE}/packages/managed-agent-server"`
using a Node 22 runtime (on the host or in a separate read-only Node container);
any filtered or skipped gate run must be recorded as _Not covered_.

| Profile / Job Command                                                                                                                                                         | What it proves                                                                      | Extra runtime requirements                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `-Pmysql-integration`                                                                                                                                                         | SQL, transactions, InnoDB locking, writer leases, schema validation, crash/takeover | Multi-fork (`-Dmysql.integration.forks=2`) requires a distinct MySQL instance per fork (`-Dmysql.url.1="jdbc:mysql://${DB_HOST_1}:3306/..."`, `-Dmysql.url.2="jdbc:mysql://${DB_HOST_2}:3306/..."`) to isolate InnoDB deadlock counters; `max_allowed_packet >= 134217728` on every instance.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `-Phosted-harness-mysql`                                                                                                                                                      | End-to-end Spring + MySQL + Hosted Harness + native worker fault gates              | Single fork, fresh pre-created catalog `hosted_harness_test` with exclusive DB ownership (clears `ma_` tables between top-level classes; fault-gate ITs write `fg*_fire` tables), bundled `dist/cli.js` + Node 22 inside the Maven container; hook-cancellation and hosted-extension cases that read `QWEN_MANAGED_HOOK_CGROUP_ROOT` (including `HostedHookCancelFaultGatesIT` / FG13d and `HostedExtensionsIT`) hard-assert a Linux delegated cgroup v2 root with `cgroup.kill`, whereas the FG8 `monitor_run` fault gates (`HostedMonitorRunFaultGatesIT`) tolerate a non-cgroup host by settling `start_failed`/`not_started_proven`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `-Phosted-harness-gates`                                                                                                                                                      | Hosted admission witness gates                                                      | Fresh pre-created catalog `qwen_admission_ci` (clean of any leftover `fg*_fire` tables from killed Hosted ITs), `-Dmysql.url="jdbc:mysql://${DB_HOST}:3306/qwen_admission_ci?allowPublicKeyRetrieval=true&useSSL=false"` and `-Dmysql.user` (hard-asserted by `HostedRecoveryWedgeGate`), plus `-Dmysql.password` (defaults to `""` and fails later at MySQL authentication if omitted), bundled `dist/cli.js` + Node 22 inside the Maven container, unfiltered run + `REPORTS_OUT="${ARM_TREE}/packages/managed-agent-server/verification/target"` copy-out before `$WORK_CID` teardown + `node scripts/check-failsafe-reports.js hosted-gates "${ARM_TREE}/packages/managed-agent-server"`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `-Po4-mysql-gates`                                                                                                                                                            | O4 filesystem process and capacity gates                                            | Existing dedicated `/qwen_o4_[a-zA-Z0-9_]+` catalog (`qwen_o4_gate` / `qwen_o4_ci`), `-Dqwen.o4.mysql.url` (no `createDatabaseIfNotExist`), `-Dqwen.o4.mysql.user` (`o4_user` with DDL `CREATE`/`DROP DATABASE`, `qwen_o4_%` schema privileges, and `SELECT` on `performance_schema.data_lock_waits`, `data_locks`, `threads`), `QWEN_O4_MYSQL_PASSWORD`, `qwen.o4.required=true` (set by profile), unfiltered run + `REPORTS_OUT="${ARM_TREE}/packages/managed-agent-server/verification/target"` copy-out before `$WORK_CID` teardown + `node scripts/check-failsafe-reports.js o4-mysql "${ARM_TREE}/packages/managed-agent-server"`. The Maven gates do not need `dist/cli.js`, though the post-run completeness guard still requires a Node 22 runtime.                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `-Pevent-transport-multi-node-gates`                                                                                                                                          | Multi-node event transport with MySQL + broker                                      | Fresh pre-created catalog `event_transport_test`, MySQL 8.4 **plus** RocketMQ 5.5.1 (locally via `scripts/rocketmq-lite-broker.sh` — note its unauthenticated proxy/HA bind-address warning), `-Dmysql.url="jdbc:mysql://${DB_HOST}:3306/event_transport_test?allowPublicKeyRetrieval=true&useSSL=false"` and `-Dmysql.user` (hard-asserted alongside `qwen.cli.entry` and `qwen.gate.rocketmq.*` in `EventTransportMultiNodeGate` `@BeforeAll` — hard-fails rather than skipping), plus `-Dmysql.password` (not asserted in `@BeforeAll`; fails later at MySQL authentication if omitted), bundled `dist/cli.js` + Node 22 inside the Maven container, `-Dnode.executable`, `-Dqwen.cli.entry`, `-Dqwen.gate.rocketmq.endpoints`, `-Dqwen.gate.rocketmq.topic`, `-Dqwen.gate.rocketmq.work-dir`, `-Dgc.mq.endpoints`, `-Dgc.mq.topic`, `-Dgc.mq.group` (CI also passes `-Dqwen.gate.faketime.library`), unfiltered run + `REPORTS_OUT="${ARM_TREE}/packages/managed-agent-server/verification/target"` copy-out before `$WORK_CID` teardown + `node scripts/check-failsafe-reports.js event-transport-multi-node "${ARM_TREE}/packages/managed-agent-server"`. If RocketMQ is absent locally, record under _Not covered_. |
| `hosted-failover-e2e` CI job (`npm run test:e2e:managed-session-failover`, `npm run test:e2e:managed-inflight-failover`, `npm run test:e2e:managed-continuation-failover`, …) | Packaged server JAR + bundled CLI + private `mysqld` failover E2E                   | Run concrete script names (`npm run` does not expand globs; check `hosted-failover-e2e` in `.github/workflows/sdk-java.yml` for the full arm list and never report one script as full failover coverage). Requires the arm's server JAR built inside the credential-free container (`mvn -o --batch-mode --no-transfer-progress -Dmaven.repo.local=/m2 -f packages/managed-agent-server/pom.xml -DskipTests package`), bundled `dist/cli.js`, and local `java` (21), `mysqld`, `mysql`, and `mysqladmin` binaries (hard-required at load time by `scripts/run-managed-agent-server-e2e.ts`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

Example focused offline workload sourcing `$STATE_FILE`, checking `seed.json`
for `credentialFree: true`, an `arm` matching `$STATE_FILE`'s `ARM`, and a
pinned `@sha256` `image` matching the local `maven:3.9.11-eclipse-temurin-21`
digest (running `$WORK_CID` from that exact digest and labelling it with
`qwen-verify-work-net=$NET` so teardown also reaps hard-killed workload
containers), copying `$ARM_TREE` into the credential-free non-root container
(no writable host bind mount) attached to `$NET` with read-only `$ARM_M2`
(`/m2:ro`), optionally copying `failsafe-reports` out to
`"${REPORTS_OUT}/failsafe-reports"` before `$WORK_CID` is deleted (on both
passing and failing runs — for gate completeness checks, set
`REPORTS_OUT="${ARM_TREE}/packages/managed-agent-server/verification/target"` so
`scripts/check-failsafe-reports.js` reads the exact directory it expects), and
forwarding all three generated credentials (`QWEN_DB_PASSWORD` for the `qwen`
app user, `DB_PASSWORD` for `root`, and `QWEN_O4_MYSQL_PASSWORD` for `o4_user`)
plus fork hosts (`DB_HOST`, `DB_HOST_1`, and for `FORKS=2` pass
`-e DB_HOST_2="$DB_HOST_2"` alongside `-Dmysql.integration.forks=2`,
`-Dmysql.url.1="jdbc:mysql://${DB_HOST_1}:3306/..."`, and
`-Dmysql.url.2="jdbc:mysql://${DB_HOST_2}:3306/..."`). Save this block as a
standalone script (for example `run-db-workload.sh`) and run it as a child
process. The example connects as non-root `qwen` for single-catalog Spring Boot
/ preflight ITs (for example `ManagedMcpSettingsMySqlIT`); switch to
`-Dmysql.user=root -Dmysql.password="$DB_PASSWORD"` for `-Pmysql-integration`
classes that dynamically create isolated per-case databases (such as
`IsolatedManagedSchemaMySqlTestDatabase` / `schema32_case_*`), require
`createDatabaseIfNotExist`, or query `performance_schema.data_lock_waits` lock
probes:

```bash
set -euo pipefail
STATE_FILE="${STATE_FILE:?set STATE_FILE to the 0600 env file written by setup}"
ARM_TREE="${ARM_TREE:?set ARM_TREE to the sanitized arm checkout}"
REPORTS_OUT="${REPORTS_OUT:-}"
# shellcheck source=/dev/null
source "$STATE_FILE"

while [ "$ARM_TREE" != "/" ] && [ "${ARM_TREE%/}" != "$ARM_TREE" ]; do
  ARM_TREE="${ARM_TREE%/}"
done
if [ "$ARM_TREE" = "/" ] || [ ! -d "$ARM_TREE" ] || [ -L "$ARM_TREE" ]; then
  echo "ARM_TREE must be an existing non-symlink directory: $ARM_TREE" >&2
  exit 2
fi
case "$ARM_M2" in
  /*) ;;
  *) echo "ARM_M2 must be an absolute path: $ARM_M2" >&2; exit 2 ;;
esac
while [ "$ARM_M2" != "/" ] && [ "${ARM_M2%/}" != "$ARM_M2" ]; do
  ARM_M2="${ARM_M2%/}"
done
if [ "$ARM_M2" = "/" ] || [ -L "$ARM_M2" ] || [ ! -f "${ARM_M2}/seed.json" ] || [ -L "${ARM_M2}/seed.json" ]; then
  echo "Refusing unseeded ARM_M2 ($ARM_M2): missing seed.json marker" >&2
  exit 2
fi
WORK_IMAGE_DIGEST="$(python3 - "${ARM_M2}/seed.json" "${ARM:-}" <<'PY'
import json
import re
import sys

path, expected_arm = sys.argv[1], sys.argv[2]
try:
    with open(path, encoding="utf-8") as fh:
        d = json.load(fh)
except Exception:
    print("Refusing non-credentialFree seed in ARM_M2 (invalid seed.json): " + path, file=sys.stderr)
    sys.exit(2)
if not isinstance(d, dict) or d.get("credentialFree") is not True:
    print("Refusing non-credentialFree seed in ARM_M2: see " + path, file=sys.stderr)
    sys.exit(2)
if not expected_arm or d.get("arm") != expected_arm:
    print("Refusing cross-arm seed in ARM_M2: expected arm=" + expected_arm + ", got " + repr(d.get("arm")), file=sys.stderr)
    sys.exit(2)
img = d.get("image")
if not isinstance(img, str) or not re.search(r"@sha256:[0-9a-f]{64}$", img):
    print("Refusing seed without pinned @sha256 image digest: " + path, file=sys.stderr)
    sys.exit(2)
print(img)
PY
)"
if [ -n "$REPORTS_OUT" ]; then
  while [ "$REPORTS_OUT" != "/" ] && [ "${REPORTS_OUT%/}" != "$REPORTS_OUT" ]; do
    REPORTS_OUT="${REPORTS_OUT%/}"
  done
  if [ "$REPORTS_OUT" = "/" ] || [ -L "$REPORTS_OUT" ] || { [ -e "$REPORTS_OUT" ] && [ ! -d "$REPORTS_OUT" ]; } || [ -e "${REPORTS_OUT}/failsafe-reports" ] || [ -L "${REPORTS_OUT}/failsafe-reports" ]; then
    echo "Refusing symlink, non-directory, or pre-existing failsafe-reports under REPORTS_OUT: $REPORTS_OUT" >&2
    exit 2
  fi
fi
LOCAL_WORK_DIGEST="$(docker image inspect --format '{{index .RepoDigests 0}}' maven:3.9.11-eclipse-temurin-21 2>/dev/null || true)"
if [ "$LOCAL_WORK_DIGEST" != "$WORK_IMAGE_DIGEST" ]; then
  echo "Refusing workload image digest drift: seed.json=$WORK_IMAGE_DIGEST, local maven:3.9.11-eclipse-temurin-21=$LOCAL_WORK_DIGEST" >&2
  exit 2
fi

RUN_OWNER="$$-$(openssl rand -hex 8)"
WORK_CID="qwen-verify-work-${NET}-$$"
WORK_CTR_CREATED=0
work_cleanup() {
  if [ "$WORK_CTR_CREATED" -eq 1 ] && [ "$(docker inspect --format '{{index .Config.Labels "qwen-verify-owner"}}' "$WORK_CID" 2>/dev/null || true)" = "$RUN_OWNER" ]; then
    docker rm -f "$WORK_CID" >/dev/null 2>&1 || true
  fi
}
trap work_cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if docker inspect "$WORK_CID" >/dev/null 2>&1; then
  echo "Refusing pre-existing workload container: $WORK_CID" >&2
  exit 2
fi

WORK_CTR_CREATED=1
docker create --name "$WORK_CID" \
  --label "qwen-verify-owner=${RUN_OWNER}" \
  --label "qwen-verify-work-net=${NET}" \
  -i --network "$NET" \
  --user "$(id -u):$(id -g)" -e HOME=/tmp -e MAVEN_CONFIG=/tmp/.m2 \
  -v "${ARM_M2}:/m2:ro" \
  -e DB_HOST="$DB_HOST" \
  -e DB_HOST_1="$DB_HOST_1" \
  -e DB_PASSWORD="$DB_PASSWORD" \
  -e QWEN_DB_PASSWORD="$QWEN_DB_PASSWORD" \
  -e QWEN_O4_MYSQL_PASSWORD="$QWEN_O4_MYSQL_PASSWORD" \
  "$WORK_IMAGE_DIGEST" bash -s >/dev/null
docker cp "$ARM_TREE" "${WORK_CID}:/work"

set +e
docker start -a -i "$WORK_CID" <<'WORKLOAD'
set -euo pipefail
cd /work
mvn -o --batch-mode --no-transfer-progress \
  -Dmaven.repo.local=/m2 \
  -f packages/managed-agent-server/pom.xml \
  -pl verification \
  -Pmysql-integration \
  -Dit.test=ChangedMySqlIT \
  -Dmysql.url="jdbc:mysql://${DB_HOST}:3306/managed_agent_test?allowPublicKeyRetrieval=true&useSSL=false" \
  -Dmysql.user=qwen \
  -Dmysql.password="$QWEN_DB_PASSWORD" \
  test-compile failsafe:integration-test failsafe:verify checkstyle:check
WORKLOAD
wrc=$?
set -e

if [ -n "$REPORTS_OUT" ]; then
  mkdir -p "$REPORTS_OUT"
  if docker cp "${WORK_CID}:/work/packages/managed-agent-server/verification/target/failsafe-reports" "${REPORTS_OUT}/failsafe-reports"; then
    if [ -n "$(find "${REPORTS_OUT}/failsafe-reports" -type l -print | sed -n '1p')" ]; then
      rm -rf "${REPORTS_OUT}/failsafe-reports"
      echo "Refusing symlinks copied out in failsafe-reports (${REPORTS_OUT}/failsafe-reports)" >&2
      exit 2
    fi
  elif [ "$wrc" -eq 0 ]; then
    echo "Failed to copy failsafe-reports out of ${WORK_CID}" >&2
    exit 1
  else
    echo "No failsafe-reports produced before workload failed (exit ${wrc})" >&2
  fi
fi
exit "$wrc"
```

Invoking `test-compile failsafe:integration-test failsafe:verify` on
`-pl verification` skips surefire's ~490 H2 unit tests (which
`-Pmysql-integration` otherwise runs with `reuseForks=false`) while running the
selected MySQL IT against the read-only seeded `$ARM_M2` modules. When a
prerequisite is missing locally (for example no Node 22 runtime in the Maven
container, cgroup v2 delegation on macOS or unprivileged containers, or
RocketMQ 5.5.1), record the exact skipped profile and owning `sdk-java.yml` job
under _Not covered_ rather than weakening assertions or substituting H2.
