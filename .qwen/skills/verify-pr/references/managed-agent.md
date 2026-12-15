# Managed Agent / Hosted stack verification recipe

Read this before scoping a PR that touches the Managed Agent / Hosted stack:
`packages/managed-agent-server/`, `packages/sdk-java/`, the runtime broker,
the worker, or the MySQL/MariaDB persistence and lifecycle paths. These are
measured maintainer-verification recipes; re-measure anything your round
depends on, and record the actual command, image, and execution boundary in the
report.

## Build and artifact identity

- After installing `runtime-broker`, build `managed-agent-server` with
  `clean package`. Before probing, check that the class inside
  `BOOT-INF/lib/*runtime-broker*.jar` carries a string only the new head has.
  A plain `package` kept the old broker inside the fat jar (#12868 round 5).
- `target/classes` can keep a migration from an earlier head, so run `clean`
  when switching heads (#13550 round 10, #12848 round 6).
- Use a private Maven local repository per arm. Concurrent builds install
  SNAPSHOTs into the shared `~/.m2` (#12816, #12888).
- The first build after new Maven plugins land on `main` needs network access
  (SpotBugs, Druid).

## Running the stack locally

- On macOS, start the server with
  `--qwen.managed-agent.runtime-broker.durable-local-process=false --qwen.managed-agent.runtime-broker.trusted-local-reboot-recovery=false`.
- Restart the whole stack rather than the server alone. Leave three seconds or
  more after a turn starts before restarting, unless the writer latch is under
  test (#13163 rounds 3–5).
- Linux-only durable paths need Docker with `--init` and
  `-v /etc/machine-id:/etc/machine-id:ro`, a kernel 5.6 or newer, and
  `exec java` in wrappers (#13344).
- The official temurin image ships a 0-byte `/etc/machine-id` (#13211).
- Keep workspace, mount, runtime-state and harness-home paths stable per
  database across restarts. The workspace id derives from the path, and
  per-run temp directories produced a false “upgrade regression” (#13217).
- After a restart, the first turn waits out the killed Harness's 60 s writer
  lease on both arms, so use a control arm before reporting latency.

## Taps and fault injection

- Tap or fault-inject the broker→worker hop with
  `-Dhttp.proxyHost=<loopback> -Dhttp.proxyPort=<p> -Dhttp.nonProxyHosts=`.
  The empty value is what routes loopback traffic through the proxy. Keep a
  JSONL ledger per request and drop/delay hooks (#12868, #13163 round 7).
- A MySQL protocol relay can log and hold individual statements without taking
  locks. Strip Connector/J's query-attribute prefix before matching (#13087).
- For opaque `400 invalid_request` or broker `500` with no log, enable
  `ExceptionHandlerExceptionResolver=DEBUG`. Failing that, attach a small JDI
  exception tap (#12894) or record `jdk.JavaExceptionThrow` with JFR (#13099).
- Freeze a server's database clock per pooled connection with
  `--spring.datasource.hikari.connection-init-sql=SET timestamp=<unix>` (#13192).
- Step only the JVM wall clock with libfaketime (#13554).
- Run with JVM time zone different from the database time zone at least once
  (#12945, #13192).
- A fake OSS endpoint needs a hosts file, a private trust store and a cleared
  JVM proxy. JDKs on macOS inherit the system proxy and sent the SDK toward the
  real endpoint (#12894).

## Databases

- Run integration tests on MySQL 8.4 **and** on the MariaDB image CI uses. H2
  hides collation, PAD SPACE, isolation-level, CHECK-exception and
  fractional-second differences (#12692, #13497, #13214, #13544, #13642).
- Test InnoDB lock ordering deterministically:
  - have a holder take the row lock;
  - start the writer, then the reader;
  - poll `information_schema.innodb_trx` for `LOCK WAIT`, no faster than about
    every 150 ms;
  - count deadlocks via `innodb_metrics`, not the error log (#13214).
- Count statements per arm with a dedicated DB user or `general_log`, and
  `EXPLAIN` the SQL the service actually sent (#12709, #13129).
- Keep concurrent turns below the core count unless virtual-thread pinning is
  under test. Diagnose wedges with `jcmd Thread.dump_to_file`, using one fresh
  JVM per wedge probe (#13365, #13388).

## Contracts implemented in both TypeScript and Java

- Feed the same JSON text to both strict readers and report disagreement counts
  per arm. Seed from every fixture × path × value pool, and sweep every BMP code
  point per string field. #13505 found 785 disagreements in 573,903 rows; a
  later sweep found U+2028/U+2029 handling differences.
