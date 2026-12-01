# Managed Agent business acceptance example

[English](2026-11-26-managed-agent-extension-loading-example.md) | [简体中文](2026-11-26-managed-agent-extension-loading-example.zh-CN.md)

> **Status:** All three primary lanes and all four auxiliary local/inline scenarios now pass end-to-end on this Docker host:
> - `external-files`: passed (9.41s, 2 Sessions × 2 Turns, resident external Worker + close/delete) under `.qwen/e2e-tests/managed-agent-example/qwen-ma-example-13326-778574/`;
> - `external-shell`: passed (15.52s, 2 isolated Sessions × 2 Turns with approval-gated foreground `run_shell_command`, `tool-publication`, file bytes, and drained close/delete) under `.qwen/e2e-tests/managed-agent-example/qwen-ma-example-650-784695/`;
> - `packaged-skill-suite`: passed (5.08s, pre-registered `AgentDefinition` on upstream `#18114` external Workspace Worker in `developer-process-group` mode, real `ManagedExtensionSource` compilation, explicit version upgrade `1.1.0`, idempotency conflict refusal, active native pins, real direct Skill, Suite Skill, and stdio MCP calls inside `external-worker-1`, idempotent replay, and full close/delete) under `.qwen/e2e-tests/managed-agent-example/qwen-ma-example-19614-794742/`;
> - Auxiliary local/inline suite (`single-session`, `skill-loading`, `agent-definition`, `harness-tools`): all 4 passed under `.qwen/e2e-tests/managed-agent-example/qwen-ma-example-7167-800095/`.
>
> `external-shell` now runs directly on `dev/managed-agent` (following #18829, with post-review ownership hardening tracked in PR #18850), while `packaged-skill-suite` currently depends on PR #18847 (Fixes #18833, pinned `AgentDefinition` admission, shared `workspace` isolation, and MCP close recovery on external extension workers). `developer-process-group` on external Workers supervises registered process groups without requiring Linux cgroup v2 (`cgroup.kill`); it does not establish `linux-cgroup` process-tree isolation, and full standalone-image acceptance (`EXAMPLE_BUILD=1`) and required CI profiles remain separate acceptance gates.

## Objective

The example is a small Spring Boot consumer of `qwen-managed-agent-spring-boot-starter`, not a replacement control plane or a UI. It gives an embedding business host a repeatable acceptance suite before integration, with no MQ, OSS or external model credential required.

The required primary coverage has three deliberately separate deployment profiles:

1. `external-files`: `external-workspace` plus `hosted-workspace-external-files/1`, an independently running official Workspace worker, real file reads and writes, and observed close/drain/cleanup for two Sessions and two Turns per Session;
2. `external-shell`: `external-workspace` (`session` isolation) plus `hosted-workspace-external-shell/1` and `tool-publication` backed by a local `ToolPublicationObjectStore` SPI bean, proving approval-gated foreground `run_shell_command`, file reads/writes, stdout publication, and sequential handoff across two isolated external Worker sessions;
3. `packaged-skill-suite`: `external-workspace` plus `hosted-workspace-shell/1` in `developer-process-group` mode (`#18114`), real `ManagedExtensionSource` compilation, explicit package-version selection, exact native Package Pins and digests, pre-registered `AgentDefinition`, activated direct Skill, Suite Skill, and deployment stdio MCP running inside the external Worker container, idempotent source reuse, conflict handling, and clean v2 close/delete.

The auxiliary local scenarios retain an inline Skill, a pinned MCP revision and `run_shell_command`. That is the actual Hosted Shell tool name, not `execute_shell_command`; inline or local evidence never substitutes for any primary lane. Each profile uses `PRE_REGISTERED` Definition input: none activates an opaque whole-Agent bundle or a `ManagedAgentDefinitionSource`.

## Deployment and ownership

The application explicitly imports `ManagedAgentConfiguration` and `ManagedAgentWebConfiguration`, while depending on the starter module. It needs public Session and internal Hosted connections, and therefore deliberately goes beyond the starter's controller-free auto-configuration. Host application components live under the example package only.

The default Definition chooses `hosted-workspace-shell/1`, `native-proof` and one `example-mcp`/`example-proof` revision. It uses `PRE_REGISTERED`; no `ManagedAgentDefinitionSource` or opaque whole-Agent bootstrap bundle exists. `example.extensions-enabled=false` disables packaged Managed extension execution, and the default Session omits `extensionPins`.

Maven supplies the Spring Boot application and Local Runtime provider. Docker Compose creates a fresh MySQL 8.4 instance, the Java application, a real Hosted Harness and worker, and a deterministic model for each run. Ports have deliberately separate ownership:

- public Spring HTTP and its host loopback-only publication on 18080;
- a separate Spring internal connector on loopback 4181, used by the Session Store and Runtime Broker;
- a Hosted listener sharing the application's network namespace.

The latest Broker routes no longer own port 4182. A public non-loopback bind with the Broker enabled requires the separate internal connector; importing only public Web configuration without Managed properties is not a complete application.

Trusted actor headers, fixed Workspace grants and fixture keys are development inputs, not a production identity or storage design.

## Execution model

`ExampleDefinitionPreparation` creates and reads back an exact pre-registered Definition. Its sample diagnostic endpoint exposes that returned record and optional package Pins, but is not a business API replacement. The black-box scenarios use the public Session API for creation, event queries, permission responses and lifecycle operations.

Execution follows this chain:

```text
business Session creation
  -> Managed Agent durable definition and Workspace binding
  -> real Hosted Harness
  -> Runtime Broker / local worker
  -> deterministic model supplies tool-call requests
  -> Hosted and Runtime execute the requested tools
```

The model determines which tool calls the test exercises, but never invents successful execution evidence. Runtime returns Skill bodies and MCP results; Workspace reads and file bytes prove file/Shell execution. The tests do not measure whether a live model intelligently selects a tool.

For external files, the application registers an exact tenant-bound provider/physical-storage identity and materializes its Workspace. The stock external Runtime provider receives the Broker's boot document, writes a private registration journal, and launches `node /app/dist/cli.js managed-runtime-worker --container-boot <boot.json> --port 43190`. Its `storageRef` is SHA-256 over key-sorted JSON of the exact provider, physical key and revision tuple. The bootstrap directory and Workspace are owner-only. Native `read_file`/`write_file` completion is checked against files read independently from the external worker container, not against the model's text.

The official worker also owns port 43191 for publication. The development Provider therefore listens on 43192 and is exposed to the Broker through a separate HTTP reverse-proxy container on 43191. This solves a real listener conflict without replacing the native runtime or its attestation. The internal HTTP override is confined to the ephemeral Compose network and does not establish a production security posture. The fixture does not prove restart continuity, a production storage provider, or clustered failover.

## Acceptance evidence

| Scenario           | Required proof                                                                                                                                                                                                                                                                                                              |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `single-session`   | Definition readback, Workspace binding, one real model text request, one persisted `turn.completed`, idempotent create replay, close/delete and authenticated 404 readback.                                                                                                                                                 |
| `skill-loading`    | Actual `skill` invocation of `native-proof`, body containing `EXAMPLE_NATIVE_SKILL_LOADED`, completed tool event and final `EXAMPLE_NATIVE_SKILL_TURN_OK`.                                                                                                                                                                  |
| `agent-definition` | Inline Skill plus the pinned stdio MCP. Real `resources/list`, `prompts/list` and `tools/list` discovery, one `tools/call` for `example-proof` and the exact payload/result. The model-visible wrapper name is a hash; its declaration resolves to `example-mcp` and `example-proof`, not a guessed substring in the alias. |
| `harness-tools`    | `write_file` produces a named Workspace file; `read_file` returns its actual content; `run_shell_command` yields the required stdout and writes another file whose bytes are checked independently through the example container. Permission operations reach `completed` with a `decided` resolution.                      |

All scenarios require idempotent creation replay, no duplicate work on replay, and confirmed close/delete cleanup. Reports and JUnit files live under `.qwen/e2e-tests/managed-agent-example/<run>/<scenario>/`. `check-report.py` fails if any required evidence is missing, the JUnit case is skipped or failing, or cleanup is not confirmed.

Tool observations are deduplicated by `tool_call_id` because later model requests include the earlier assistant tool calls in history. This does not collapse different invocation IDs or conceal model retries: the driver still requires the exact model request count, and MCP observations must show exactly one invocation. Assertions are recorded only after their evidence exists; the full model requests and MCP log are retained on failure as well.

## Fast development feedback

Use from the repository root:

```bash
MAVEN_REPO_LOCAL=/tmp/qwen-managed-example-m2 \
  bash packages/managed-agent-server/verification/example-e2e/run-single-session.sh
```

`EXAMPLE_SCENARIO` selects one scenario for diagnosis. The Model bundle and Example JAR are regenerated per invocation, with fresh surrounding containers and no full image rebuild. JAR/bundle/model artifacts are mounted from the current filesystem and Compose uses `--no-build` by default. Dependencies are cached in task-owned directories.

After a branch update or shared Java/CLI source change, `EXAMPLE_BUILD_JAVA=1` and `EXAMPLE_BUILD_CLI=1` explicitly refresh those artifacts. A dependency cache or an existing bundle does not itself establish source freshness; developers must not infer it from a subsequent green run. A source-content fingerprint refreshes changed JavaScript inputs automatically; Java, `packages/managed-agent-server` and `packages/sdk-java` do not cause unrelated CLI rebuilds. The asset-copy configuration does not consume these Java projects. Normal focused iterations reuse those artifacts rather than rebuilding the complete CLI each time.

An incomplete MCP fixture caused the most important misleading failure. It received `resources/list` but supported only initialization, tools and ping; its unhandled exception killed the child. Higher layers then reported `managed_mcp_binding_conflict` and retried until the model timeout. The corrected fixture implements empty resources/prompts collections and records future uncaught fixture failures in its evidence file. No core error was weakened or hidden.

## Packaged extension lane

`ManagedExtensionSource` is an application-owned SPI with `id=example`. It has one exact Skill and one exact Extension/Suite reference, checks tenant, actor and Workspace ownership, and returns real archive handles, SHA-256 digests and input streams. It does not return a native Pin or a fabricated activation receipt. MCP remains a deployment-owned stdio definition and an exact Definition pin, not a fictitious third source kind.

When `EXAMPLE_EXTENSIONS_ENABLED=1`, `ExampleDefinitionPreparation` imports each raw archive through `ManagedExtensionPackageService.importSource()` with a stable idempotency key. Hosted compiles the source into immutable native packages. The example returns those exact pins to its driver, which sends them in the Session's `extensionPins` field.

The black-box driver also uses the public `source-imports` route. Replaying the original request must return the settled original package without reopening its source. Importing the direct Skill at explicit source revision `1.1.0` must produce a higher package revision, which is what the Session pins; an unrelated reference under the original idempotency key must be rejected with `idempotency_conflict`, not replace the first operation. Compare the activated extension snapshot exactly with those selected IDs, revisions and digests.

On the external extension Worker runtime, `packaged-skill-suite` additionally proves:

1. `/v1/agents/sessions/{id}/extensions` reaches an active revision containing both precise IDs, package revisions and digests for the pre-registered `AgentDefinition`;
2. `direct-proof:direct-proof` returns `EXAMPLE_DIRECT_SKILL_LOADED`;
3. `example-suite:suite-proof` returns `EXAMPLE_SUITE_SKILL_LOADED`;
4. real MCP discovery and one actual `tools/call` execute inside the `external-worker-1` container and return the required evidence;
5. the original sources are not opened again during execution;
6. the Turn finishes and idempotent replay and v2 close/delete cleanup succeed.

The package profile uses upstream `#18114` external Workspace extension execution: `external-workspace` provisioner, `hosted-workspace-shell/1`, `developer-process-group` mode, `tool-publication`, an absolute extension cache directory, and an independent `external-worker` container (`init: true` so the worker never runs with PGID 1) carrying `QWEN_MANAGED_MCP_CONFIG`. This allows business hosts on Linux environments without host cgroup v2 (`cgroup.kill`) to adopt packaged extensions without weakening Local Linux `linux-cgroup` enforcement.

## Remaining boundaries

The legacy local/inline baseline proves one pre-registered Agent per Session and one deterministic Turn per scenario, not the primary lanes. `external-files` proves two Sessions with two Turns each, a shared worker that remains resident after retirement, completed lifecycle receipts and disposal of its temporary Compose environment. As the [official external-Workspace design](2026-10-25-external-hosted-workspace.md#close-and-ownership) states, retirement need not terminate the worker process; SIGTERM or a crash is not drain evidence. `external-shell` proves two `session`-isolated external Worker lifecycles with foreground Shell approval, publication, and sequential handoff. `packaged-skill-suite` proves pre-registered `AgentDefinition` packaged Skill/Suite/MCP execution and v2 close/delete on an external Worker in `developer-process-group` mode; it does not claim `linux-cgroup` process-tree isolation or public child Agents on external Workers. Live model/provider authentication, production storage credentials, concurrent load, clustered failover, full standalone image rebuilds (`EXAMPLE_BUILD=1`), arbitrary Script assets inside extensions and all required CI profiles remain separate acceptance work; an auxiliary or development-mode green result does not substitute for any of them.
