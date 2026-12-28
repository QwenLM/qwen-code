# Managed Agent consumer acceptance example

A thin Spring Boot consumer of `qwen-managed-agent-spring-boot-starter`, exercised through MySQL, Docker Compose, the public Session API, and a real Hosted Harness and Runtime. It has no UI, MQ, OSS service, business-specific transport, or whole-Agent bundle. It is an acceptance harness, not another control plane.

Design: [English](../../../docs/design/2026-11-26-managed-agent-extension-loading-example.md) · [简体中文](../../../docs/design/2026-11-26-managed-agent-extension-loading-example.zh-CN.md).

## Acceptance lanes

The three primary lanes are independent deployment profiles of this one application:

- **external-files**: pre-registered external Workspace registration and authorization, `external-workspace`, and `hosted-workspace-external-files/1`. An independent container starts the official Runtime worker; the test reads actual bytes from that container's Workspace filesystem after `write_file` and `read_file`.
- **external-shell**: pre-registered external Workspace registration and authorization with `session` isolation, `external-workspace`, `hosted-workspace-external-shell/1`, and `tool-publication` backed by a local `ToolPublicationObjectStore` SPI bean. Two isolated Runtime worker containers (`external-worker` and `external-worker-2`) share the Workspace volume sequentially; each Session executes `write_file`, `read_file`, and approval-gated foreground `run_shell_command` across two Turns, verifying stdout publication, distinct worker endpoints sharing the exact `storageRef`, and worker filesystem bytes (including reading Session 1's files directly from `external-worker-2` after handoff) before drained close/delete.
- **packaged-skill-suite**: pre-registered `AgentDefinition` (`hosted-workspace-shell/1`) running on upstream `#18114` external Workspace extension execution (`external-workspace`, `developer-process-group`, `tool-publication`, and an independent `external-worker` container with `init: true`). A host-owned `ManagedExtensionSource` supplies one direct Skill archive and one Suite archive compiled by the actual Harness and selected with native Package Pins. Activation must return the exact ID, package revision, package digest, and settings revision submitted by the consumer; the test verifies real direct Skill, Suite Skill, and stdio MCP execution inside `external-worker-1`, records `source-observations.open` immediately after the explicit `1.1.0` upgrade (confirming `+1`) and again after session execution (confirming delta `0`), and completes v2 close/delete cleanup.

The ordinary local Shell, inline Skill, and stdio MCP scenarios are auxiliary regression coverage. They cannot substitute for any primary lane.

## Scope, build ownership, and credentials

- **Manual acceptance only**: This Docker Compose harness is not wired into PR CI workflows (`ci.yml` / `sdk-java.yml`) because it requires Docker Compose, MySQL 8.4, and a built CLI bundle. It is executed manually by integrating business hosts and Managed Agent maintainers when validating starter adoption or external-worker behavior.
- **Standalone consumer POM**: `packages/managed-agent-server/example/pom.xml` is deliberately excluded from the parent `packages/managed-agent-server/pom.xml` reactor so it consumes `qwen-managed-agent-spring-boot-starter` as an independent downstream application rather than a sibling internal module. To build and run its static gates explicitly after installing the parent reactor (`mvn -pl '!verification' -DskipTests install`), run `mvn -f packages/managed-agent-server/example/pom.xml package checkstyle:check spotbugs:check`.
- **Development-only local secrets and endpoints**: All MySQL credentials, binding keys, provider/harness/broker tokens, and model URLs in `application.yml` and `compose*.yaml` are throwaway local development fixtures bound to loopback or ephemeral Compose-private networks. Nothing defaults to a real external model API, storage service, or production provider endpoint.

All three primary lanes (`external-files`, `external-shell`, `packaged-skill-suite`) and all four auxiliary local/inline scenarios run on Linux Docker Compose without requiring host cgroup v2 (`cgroup.kill`) because `packaged-skill-suite` uses external Worker `developer-process-group` execution (`#18114`, `#18844`, and `#18847`). That profile supervises registered process groups and does not replace `linux-cgroup` process-tree isolation or full standalone-image (`EXAMPLE_BUILD=1`) CI acceptance.

## Run from the repository root

Use a task-owned Maven cache. The default path is `.qwen/managed-agent-dev/maven`; another absolute path can be supplied through `MAVEN_REPO_LOCAL`.

```bash
EXAMPLE_SCENARIO=external-files \
MAVEN_REPO_LOCAL=/tmp/qwen-managed-example-m2 \
  bash packages/managed-agent-server/verification/example-e2e/run-single-session.sh
```

```bash
EXAMPLE_SCENARIO=external-shell \
MAVEN_REPO_LOCAL=/tmp/qwen-managed-example-m2 \
  bash packages/managed-agent-server/verification/example-e2e/run-single-session.sh
```

```bash
EXAMPLE_SCENARIO=packaged-skill-suite \
MAVEN_REPO_LOCAL=/tmp/qwen-managed-example-m2 \
  bash packages/managed-agent-server/verification/example-e2e/run-single-session.sh
```

The `packaged-skill-suite` command uses `compose.packaged-skill-suite.yaml` to run upstream `#18114` external Workspace extension execution (`external-workspace` + `hosted-workspace-shell/1` + `developer-process-group` + `tool-publication` + `external-worker` with `init: true` and `QWEN_MANAGED_MCP_CONFIG`). It requires no host cgroup v2 delegation while leaving Local Linux `linux-cgroup` rules untouched.

Other scenarios can be selected with `EXAMPLE_SCENARIO=single-session`, `skill-loading`, `agent-definition`, or `harness-tools`; omitting the variable runs those four auxiliary scenarios. The legacy `extension-loading` name with `EXAMPLE_EXTENSIONS_ENABLED=1` is also accepted, but the current package lane and report are named `packaged-skill-suite`.

Reports and JUnit XML are written under `.qwen/e2e-tests/managed-agent-example/<run>/<scenario>/`. `check-report.py` requires the scenario-specific evidence, one non-skipped passing test, and confirmed cleanup. Failure reports retain available model calls, public Session events, storage/Provider observations, and source import results.

## External Workspace deployment

The application registers a tenant-bound provider and physical storage identity through `ExternalStorageRegistrationStore`, then materializes the Workspace with `ExternalWorkspaceMaterializationStore`. It does not register this Workspace as a local directory mount or call the local execution authority. Selecting `external-workspace` as the Runtime provisioner delegates the actual placement to the stock `qwen-managed-agent-runtime-external` provider.

The `external-worker` container owns the storage and private bootstrap volumes. Initialization gives those volumes to the unprivileged `node` account and uses `0700`; boot and registration files use `0600`. The Provider writes the Broker-issued boot and its private registration journal, then starts the official command:

```text
node /app/dist/cli.js managed-runtime-worker --container-boot <boot.json> --port 43190
```

The worker uses the stock v3 attestation and managed-context routes and the stock `43191` publication listener. The Provider itself listens on `43192` in the same container, and a separate reverse-proxy container exposes it to the Broker on `43191`; this prevents a real port collision between Provider and worker publication. The proxy forwards ordinary HTTP, including its authentication header; it does not simulate tool outcomes, attestations, or storage evidence. A production provider outside that worker container does not require this development-only proxy arrangement.

The storage evidence contains exactly `storageRef`, `mountRoot`, and `continuity`. `storageRef` is SHA-256 over canonical, key-sorted JSON for `providerId`, `physicalKey`, and `registrationRevision`; JSON insertion order is not interchangeable with canonical ordering.

The Session Store and internal Broker listener run on `http://127.0.0.1:4181` inside the shared `example`/`harness` container namespace (`network_mode: service:example`), while `http://example:4181` serves tool publication across the Compose-private bridge network. `QWEN_MANAGED_RUNTIME_BROKER_REQUIRE_TLS=false` applies only to this throwaway private network, not to remote production deployments. The public listener is published only on host loopback port 18080. Fixture actor grants and credentials are test inputs rather than an authentication design.

The scenario submits Public Session input, then uses `POST /v1/agents/sessions/{sessionId}/user-messages` with `action=submit` for the second Turn. Two distinct Sessions each complete two real write/read Turns. Every Turn has its own marker, tool-call IDs, and event cursor; old events and tool results cannot satisfy a later assertion. Independent throughputs read the expected file from the worker container and the driver proves that both Sessions reuse the same registered worker. The report records create replay returning the original Session without another model request and captures both public close/delete operation lifecycles.

Native retirement seals managed writing and retires execution resources; it does not require the worker's HTTP process to exit. Accordingly, the scenario verifies the completed public close/delete workflow while allowing the shared worker to remain resident. It never treats a SIGTERM or a dead process as drain proof. Cleanup stops the disposable Compose services, closes their children, and removes all project volumes, including the external overlay volumes. Actual provider restart, physical-storage failover, and multi-node clustering are separate acceptance work.

## Packaged Skill and Suite deployment

`ExampleExtensionSource` checks tenant, actor, and Workspace ownership. It resolves exact source references to real archive paths and SHA-256 digests, then streams the archives. It never returns a native Pin or an activation receipt of its own.

Startup imports both raw archives through `ManagedExtensionPackageService.importSource()` and selects those native Pins. The scenario additionally uses the public `POST /v1/agents/workspaces/{workspaceId}/extensions/source-imports` route to:

1. replay the original request without opening the source again;
2. import the direct Skill at the explicit `1.1.0` source revision and submit its higher package revision;
3. attempt a different reference under the original idempotency key, requiring `idempotency_conflict` rather than a replaced operation.

The Session extension snapshot must match both selected Pin records exactly. Model-visible calls must load both `direct-proof:direct-proof` and `example-suite:suite-proof`, and their returned content must contain `EXAMPLE_DIRECT_SKILL_LOADED` and `EXAMPLE_SUITE_SKILL_LOADED`. The package profile does not enable an inline Skill to stand in for these calls. It also invokes a separate, deployment-owned stdio MCP fixture inside `external-worker-1` and retains the actual request record. Finally, the original Source counters must remain unchanged during native package execution, and v2 Session close/delete cleanup must finish.

Local Linux execution retains its `linux-cgroup` contract; this example instead adopts upstream `#18114` external Workspace extension execution (`developer-process-group`) on an independent external Worker container (`init: true` so the worker never starts at PGID 1). A successfully compiled source archive alone is only preparation, never proof of activation or execution.

## Fast development preparation

The runner creates a fresh Compose project and removes its containers and all named volumes, including overlay volumes, on exit. Temporary sessions are closed and explicitly deleted. It uses `--no-build` and mounts the current Example JAR, CLI bundle, model fixture, Provider, and source archives. Java builds, Node builds, MySQL, Harness, Provider, and tool execution all run in containers.

A source-content fingerprint rebuilds the CLI when its actual JavaScript dependencies change. Java, `packages/managed-agent-server`, and `packages/sdk-java` changes do not trigger an unrelated CLI rebuild. The first refresh takes several minutes on this machine; unchanged iterative runs take seconds rather than rebuilding the whole JavaScript tree. `EXAMPLE_BUILD_JAVA=1` and `EXAMPLE_BUILD_CLI=1` explicitly refresh those artifacts after branch changes or known shared-source changes. An existing cache is not by itself proof of freshness.

Additional options:

- `EXAMPLE_MAVEN_OFFLINE=0`: allow Maven to download missing dependencies;
- `NPM_REGISTRY`: choose an npm-compatible registry for the containerized install;
- `EXAMPLE_BUILD=1`: build a complete image instead of using the development artifact mounts; this is a separate packaging check, not an assertion made by every development run. A complete standalone image rebuild is **not** marked accepted by development-mode runs; those green reports use current artifact mounts with the actual stock Harness and Runtime rather than substituting for the separate full-image check. See the bilingual design for the distinction.

## Boundaries

The deterministic model chooses requested tool calls; it never executes them or invents successful results. These scenarios do not verify autonomous model decisions, a live model credential, production authentication, remote MCP credentials, physical storage credentials, provider restart continuity, or clustered failover. The example imports `ManagedAgentConfiguration` and `ManagedAgentWebConfiguration` deliberately: public Session routes and the required internal listener consume services rather than replacing them. Full CI and supported-host execution remain required for capabilities that cannot be established locally.
