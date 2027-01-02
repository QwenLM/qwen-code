# Managed Agent on Kubernetes

[English](README.md) | [简体中文](README.zh-CN.md)

This experimental Helm chart installs a signed Managed Agent API Deployment
(`server.replicas`, default `1`) and a separate pull-only Hosted Harness
Deployment (`harness.replicas`, default `2`) connected over an internal
ClusterIP HTTPS Service, plus MySQL 8.4 with a persistent volume. One Helm
command installs the stack after you provide images and model configuration. The
default supports text Sessions and independent horizontal scaling of API and
Harness Pods. Optional settings add trusted single-node Workspace files and
foreground Shell (which keeps the server single-replica with `Recreate`), and a
Managed WebShell gateway sidecar. K2 CSI provisioning remains a separate
deployment.

## Prerequisites

- Kubernetes 1.28 or newer, Helm 3.18 or newer, kubectl, and a namespace in which
  you may create workloads, Services, ConfigMaps, Secrets and PVCs.
- A default StorageClass supporting ReadWriteOnce, or an explicit
  `mysql.storage.className`. The default database volume requests 10 GiB.
- A container builder and registry reachable from the cluster. Both application
  images must come from the same reviewed source revision and match the nodes'
  CPU architecture. Publicly published Managed Agent images are not assumed.
- An OpenAI-compatible model endpoint, model ID and API key.

Each server Pod requests 250m CPU and 512 MiB memory (plus 100m CPU and 128 MiB
when WebShell is enabled), each Harness Pod requests 250m CPU and 512 MiB
memory, and MySQL requests 250m CPU and 512 MiB memory (1000m CPU and 2 GiB
total at the default 1 server + 2 Harness + 1 MySQL layout). Resource requests
and limits are configurable in [values.yaml](chart/values.yaml). The workloads
require no Kubernetes API permissions and do not mount a service-account token.

## Build the images

Run from the repository root. Replace the registry and select the platform of
your cluster; the example builds for Linux amd64:

```bash
QWEN_K8S_REV=$(git rev-parse HEAD)
QWEN_K8S_REGISTRY=registry.example.com/team
docker buildx build --platform linux/amd64 --push \
  -f packages/managed-agent-server/Dockerfile \
  -t "$QWEN_K8S_REGISTRY/managed-agent:$QWEN_K8S_REV" .
docker buildx build --platform linux/amd64 --push \
  -f Dockerfile \
  -t "$QWEN_K8S_REGISTRY/qwen-cli:$QWEN_K8S_REV" .
```

Prepare a deployment values file outside the checkout. Use the actual image
references above, preferably immutable registry digests:

```yaml
server:
  image: registry.example.com/team/managed-agent@sha256:<server-digest>
  replicas: 1
harness:
  image: registry.example.com/team/qwen-cli@sha256:<cli-digest>
  replicas: 2
model:
  id: <provider-model-id>
  baseUrl: https://provider.example/v1
```

For a private registry, add `imagePullSecrets: [{name: registry-credentials}]`
and create that registry Secret in the deployment namespace before installation.
Use the same source revision for both images on every upgrade.

For LOCAL Workspace tools, build a third image from those exact two images. It
combines the Java JAR/JRE with the CLI image's Node.js, bundled worker and Linux
filesystem tools. Use matching CPU architectures for all three:

```bash
docker buildx build --platform linux/amd64 --push \
  -f deploy/kubernetes/runtime.Dockerfile \
  --build-arg SERVER_IMAGE="$QWEN_K8S_REGISTRY/managed-agent:$QWEN_K8S_REV" \
  --build-arg HARNESS_IMAGE="$QWEN_K8S_REGISTRY/qwen-cli:$QWEN_K8S_REV" \
  -t "$QWEN_K8S_REGISTRY/managed-agent-runtime:$QWEN_K8S_REV" .
```

The runtime image checks `java`, `node`, the bundled CLI entry and native `stat`
during its build. `server.image` selects this combined image when tools are
enabled. The default text-only mode continues to use the smaller Java image.
WebShell uses the matching CLI image, including its built static assets and
`qwen serve --managed-web-config` command.

## Install

Store the model API key in a private file, without shell quotes, and restrict its
permissions to 0600. Then run from the repository root:

```bash
helm upgrade --install managed-agent deploy/kubernetes/chart \
  --namespace qwen-managed-agent --create-namespace \
  --values /private/managed-agent-values.yaml \
  --set-file model.apiKey=/private/model-api-key \
  --wait --timeout 15m
```

The chart creates independent random signing, Session Store, Harness and database
credentials in `<release>-keys` on the first install. That Secret is retained on
uninstall and reused on subsequent installs and upgrades. Enabling an optional
component adds only its missing keys; disabling it retains every existing key.
An upgrade with a missing managed credential Secret fails, as does a reinstall
with a retained database PVC but no Secret; restore the original Secret instead
of generating new database passwords or journal keys. On an existing release,
`model.apiKey` is ignored: rotate the Secret's `model-api-key` explicitly and
restart the Harness Deployment
(`kubectl -n qwen-managed-agent rollout restart deployment/managed-agent-harness`).

Helm stores managed Secret data in its release metadata. To manage credentials
separately, set `credentials.existingSecret` and omit `model.apiKey`. The Secret
must already exist in the release namespace and contain all of these keys:

| Key                         | Value                                                                                                      |
| --------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `auth-signing-key`          | At least 32 UTF-8 bytes                                                                                    |
| `session-store-binding-key` | Independent key, at least 32 UTF-8 bytes                                                                   |
| `harness-token`             | Private bearer token shared by Java and Harness                                                            |
| `capability-digest`         | `sha256:` followed by 64 lowercase hexadecimal digits                                                      |
| `mysql-password`            | Application database password                                                                              |
| `mysql-root-password`       | MySQL initialization root password                                                                         |
| `model-api-key`             | Provider API key                                                                                           |
| `runtime-broker-token`      | Required with `runtime.enabled`; private Broker bearer token                                               |
| `runtime-credential-key`    | Required with `runtime.enabled`; base64 encoding of 32 random bytes                                        |
| `web-token`                 | Required with `web.enabled`; non-empty independent browser bearer token, different from `auth-signing-key` |

The Runtime credential key ID is fixed to `kubernetes-v1`; preserve that key for
every retained binding. When connected to the cluster, Helm validates an existing
external Secret's required keys. Offline `helm template` cannot inspect that
Secret; Kubernetes still requires every referenced key before starting a
container. Never replace a missing credential on a retained deployment with a
new random value. If a retained Runtime PVC exists but its Runtime keys are
missing, enabling the managed Runtime also refuses generation and requires the
original Secret.

Changing database Secret values alone does not change MySQL accounts in an
existing volume. Coordinate database password rotation separately. MySQL's
initialization grants the application user its database privileges and SELECT on
`performance_schema.user_variables_by_thread`, required by Flyway's boot probe.

### Internal HTTPS (default) and optional HTTP topology

By default (`internalTls.enabled: true`), on first install (or first live upgrade
from a pre-split single-Pod release), the chart creates and retains
`<release>-internal-tls`
(`type: kubernetes.io/tls`, `helm.sh/resource-policy: keep`) containing a
self-signed 10-year internal CA (`ca.crt`) and a 365-day leaf server certificate
(`tls.crt`, `tls.key`) valid for `<release>-internal`,
`<release>-internal.<namespace>`, `<release>-internal.<namespace>.svc`, and
`<release>-internal.<namespace>.svc.cluster.local`. Subsequent upgrades preserve
that Secret verbatim and fail closed if `<release>-internal-tls` cannot be read
on an already-split release or during offline GitOps rendering, preventing
accidental CA rotation. For production deployments and offline GitOps pipelines,
set `internalTls.existingSecret` to a Secret managed externally (for example, by
cert-manager) in the release namespace containing `ca.crt`, `tls.crt`, and
`tls.key` matching those DNS SANs. Server Pods mount only `tls.crt` and
`tls.key` and load them via Spring Boot's PEM SSL bundle
(`reload-on-update=true`); Harness Pods mount only `ca.crt` via
`NODE_EXTRA_CA_CERTS`, record a `checksum/internal-tls-ca` Pod annotation on
cluster-connected upgrades so CA updates roll `<release>-harness` automatically,
and never see the TLS private key or server database/auth secrets.

If your cluster already terminates transport security on a service mesh or runs
on a trusted private network without LOCAL Runtime tools, you may opt into
internal plaintext HTTP by setting `internalTls.enabled: false`. That skips
creating or mounting any internal TLS Secret, switches `<release>-internal:8081`
to `http://<release>-internal:8081`, and injects
`QWEN_MANAGED_AGENT_SESSION_STORE_ALLOW_INSECURE_HTTP=true` on server Pods and
`QWEN_MANAGED_HARNESS_WORK_ALLOW_INSECURE_HTTP=true` on Harness Pods. The chart
fails closed if `internalTls.enabled: false` is combined with
`internalTls.existingSecret` or with `runtime.enabled: true` (the Managed
Runtime Broker client requires HTTPS outside loopback).

All default-enabled internal routes require token or HMAC authentication; if you
manually enable optional channel adapter internal routes
(`/internal/managed-channels/v1/**`, disabled by default and not exposed in
chart values), enforce Kubernetes `NetworkPolicy` isolation or internal mTLS
first because `<release>-internal:8081` is cluster-reachable.

- Public ClusterIP Service `<release>` exposes only the signed public API on
  port `8080` (plus `4171` when `web.enabled` is true) and routes only to ready
  server Pods.
- Internal ClusterIP Service `<release>-internal` exposes port `8081` over
  server-authenticated HTTPS with `publishNotReadyAddresses: true`, targeting
  the `<release>` server Deployment. Publishing not-ready endpoints breaks the
  empty-catalog cold-start cycle so Harness Pods can deliver their first
  work-poll and record the shared SQL Hosted Harness contract before server
  Pods' `harnessContract` readiness indicator turns `UP`.
- Server Pods bind `0.0.0.0:8081` and pass
  `QWEN_MANAGED_AGENT_SESSION_STORE_BASE_URL=https://<release>-internal:8081`.
- Harness Pods run in a separate `<release>-harness` Deployment without opening
  any local HTTP listener, derive `QWEN_HOSTED_HARNESS_INSTANCE_ID` from their
  Kubernetes Pod name (`metadata.name`), poll
  `QWEN_MANAGED_HARNESS_WORK_URL=https://<release>-internal:8081`, report
  startup/liveness/readiness through
  `$QWEN_RUNTIME_DIR/hosted-harness-health.json`, and gracefully drain held
  Sessions on `SIGTERM`. When `runtime.enabled` is true, Harness Pods also
  receive `QWEN_MANAGED_RUNTIME_BROKER_URL=https://<release>-internal:8081` and
  `QWEN_MANAGED_RUNTIME_BROKER_TOKEN`; when false, they receive neither,
  preserving text-only Sessions.

The Harness pool has no static members. Work pull, first placement and event
ingest are enabled, and SQL wake dispatch enables placement release after clean
suspension. Because server and Harness run in separate Deployments, restarting a
Harness Pod never removes API endpoints from the public Service. A Turn that no
Harness claims fails with `hosted_harness_capacity_unavailable` after the
120-second claim deadline. Package preparation is unavailable in this mode.
There is no unauthenticated public bind, LoadBalancer or Ingress. Remote clients
use a separately configured TLS ingress or trusted gateway while retaining API
signatures; tenant and actor headers alone do not authenticate a caller.

### Scaling and operational limits

In default text-only mode, both `<release>` and `<release>-harness` use
`RollingUpdate` (`maxSurge: 1`, `maxUnavailable: 0`) and can be scaled
independently via `server.replicas` and `harness.replicas`.

- **Initial boot on an empty database**: keep `server.replicas: 1` for the first
  install against a brand-new database so one server Pod runs Flyway V1 cleanly
  without concurrent-bootstrap restarts, then scale `server.replicas` up once
  ready.
- **Bundled MySQL capacity**: the bundled MySQL 8.4 StatefulSet defaults to
  `max_connections=151`, while each server Pod's Druid pool defaults to
  `max-active=20` (roughly up to 6 server replicas against bundled MySQL before
  raising `max_connections` or migrating to a dedicated external MySQL
  instance).
- **Harness resident Sessions**: `harness.maxSessions` (empty by default) sets
  `QWEN_HOSTED_HARNESS_MAX_SESSIONS` on Harness Pods. A Pod that holds or is
  opening that many Sessions claims no more, and keeps serving the ones it
  holds. Empty leaves only the limit of eight concurrent cold opens, so one busy
  Pod can keep claiming until it runs out of memory. Idle Sessions are suspended
  after about 10 minutes, so the limit mainly bounds bursts. A Session's memory
  grows with its history, and each Pod's message-body cache can take up to
  256 MiB, so leave room for both within `harness.resources.limits.memory`. When
  every Pod is at its limit, a Turn that needs a claim fails with
  `hosted_harness_capacity_unavailable` after the 120-second claim deadline.
- **Harness shutdown time**: `harness.drainTimeoutSeconds` (empty by default)
  sets `QWEN_HOSTED_HARNESS_DRAIN_TIMEOUT_MS` on Harness Pods. A stopping Pod
  claims no more Sessions and hands its Sessions over, then exits as soon as
  that is done. A running Turn first finishes its current step, one model reply
  and the tools it asked for, and goes on in another Pod. A Turn with background
  work stays until it ends, and so does one that waits for the user unless
  `server.actionParking` is on. The setting is the longest all this may take;
  empty keeps the Harness default of 45 seconds. The chart sets the Pod's
  `terminationGracePeriodSeconds` 15 seconds longer. A model reply still running
  at the limit is cut off, and another Pod requests it again once the 60-second
  leases lapse. The first reply of a Turn is not requested
  again if the Session has Hooks or MCP servers. With MCP servers alone the Turn
  ends with the partial reply and the stop reason `harness_interruption`. With
  Hooks it stops as `recovery_blocked` and the Session takes no further messages
  until the Turn is cancelled. Raise the setting if single steps often run longer
  than 45 seconds. Stopping Pods then keep their memory for longer, and a node
  drain or an autoscaler may still enforce a shorter limit of its own.
- **Waiting Turns**: `server.actionParking` (`false` by default) lets a Turn that
  waits for an approval or an answer leave its Harness Pod. It sets
  `QWEN_MANAGED_AGENT_ACTION_PARKING_ENABLED` and
  `QWEN_MANAGED_AGENT_MCP_PARKING_ENABLED`. Such a Turn leaves at once when its Pod
  stops, and otherwise after 60 seconds; the answer starts it again in any Pod.
  Without it, one open approval holds a stopping Pod for the whole shutdown time.
  The measurements for turning it on by default are tracked in
  [#20037](https://github.com/QwenLM/qwen-code/issues/20037).
- **Turn time limits**: `server.approvalTimeoutSeconds` (1 to 86400) sets
  `QWEN_MANAGED_AGENT_APPROVAL_TIMEOUT`, how long an approval or a question waits
  for the user before it expires. `server.turnDeadlineSeconds` (1 to 2147483)
  sets `QWEN_MANAGED_AGENT_HARNESS_TURN_DEADLINE`, how long a Turn may take in
  all. Both are empty by default, which keeps the server defaults of 10 minutes
  and 30 minutes. The time a Turn waits for the user counts towards its deadline,
  so set the deadline well above the approval timeout. A longer deadline also
  means that a Turn whose model stream stalls can run for longer unless somebody
  cancels it. A Session keeps the approval timeout it was created with; the
  deadline applies to each new Turn.
- **Internal CA rotation**: server Pods hot-reload `tls.crt`/`tls.key` in place
  via Spring Boot's SSL bundle file watcher (`reload-on-update=true`). Because
  Node.js reads `NODE_EXTRA_CA_CERTS` at process start, rotating the internal CA
  requires a two-step rollout: bundle both old and new CAs into `ca.crt` and
  roll `<release>-harness`, swap `tls.crt`/`tls.key` to a leaf signed by the new
  CA, then remove the old CA from `ca.crt` and roll `<release>-harness` again.

## Enable trusted single-node Workspace tools

This option runs the current LOCAL process Runtime on one explicitly trusted
node. The node must provide its real, nonempty `/etc/machine-id`, Linux process
and namespace identity, and persistent storage with reliable directory birth
times. The chart mounts that machine ID read-only into the server. It does not
manufacture host identity, request privileged containers, or delegate cgroups.
Clusters whose policy rejects this hostPath must keep this option disabled.

Add these values, using the combined image above and the exact Kubernetes Node
name from your approved execution host:

```yaml
server:
  image: registry.example.com/team/managed-agent-runtime@sha256:<runtime-digest>
  replicas: 1
runtime:
  enabled: true
  nodeName: <trusted-node-name>
  storage:
    workspaceSize: 10Gi
    stateSize: 1Gi
    className: <qualified-storage-class>
```

Because LOCAL Runtime is pinned to one node and ReadWriteOnce PVCs,
`runtime.enabled: true` requires `server.replicas: 1` (the chart fails closed
for any other value) and switches the server Deployment strategy to `Recreate`.
The separate `<release>-harness` Deployment continues to use `RollingUpdate`,
has no node affinity or Runtime PVC mounts, and can scale independently while
calling the single server Pod's Runtime Broker over
`https://<release>-internal:8081`.

Node affinity pins server scheduling to that exact node while allowing the
scheduler to bind WaitForFirstConsumer volumes. The chart retains two PVCs:
`/workspaces` for created Workspaces, and `/runtime-data` for private state and
Runtime home. The legacy cwd remains `/workspace`. The launcher creates
owner-private state and home child directories, restores their 0700 directory
and 0600 file permissions, and refuses symlinks, unsupported entries and
different owners. Kubelet uses `fsGroupChangePolicy: OnRootMismatch` to avoid
widening retained records on every mount. SQL, both PVCs, the credential Secret,
node identity and original file identities form one deployment; copying PVC
contents to another host is not takeover authority.

After installation, send a signed
`POST /api/agent/web-shell/v1/workspaces/create` with
`{"displayName":"Project","idempotencyKey":"<unique-key>"}`. The existing API
creates a directory, verifies and registers its physical storage, and grants
OWNER to the authenticated tenant/actor. Use the returned `workspaceId` in a
Session creation request's `workspace.workspace_id`; do not manually populate
registration or ownership rows. The WebShell option below offers this same flow.

This mode enables files, foreground Shell, durable Session isolation and verified
Workspace recovery with `default` asking approval. Under that policy, Shell
commands require an approval response; child agents and tool publication remain
off. Background Shell, Monitor, command Hooks and arbitrary escaped processes
are outside this mode's acceptance. The tools execute with the server account's
filesystem permissions and can reach paths outside the Workspace; use trusted
workloads. No object-storage account is needed for the foreground Shell receipt
path.

Close every tool Session and confirm physical close, sealed journals and clear
storage/Runtime holders before any planned Pod replacement or Helm upgrade. Keep
those checks as an explicit operational gate; the chart does not drain Sessions
automatically. A new Pod has different PID/time namespaces and cannot adopt the
old LOCAL worker merely because its node and PVC are unchanged. After a clean
rollout, create a new Session on the retained Workspace. An unexpected worker or
Pod loss must retain its uncertain effects and admission fences; neither retries
nor removing SQL rows authorizes replay or fabricated cleanup.

## Enable Managed WebShell

The optional gateway serves only the Managed UI and signs its Java requests as
one fixed trusted tenant/actor. It does not create a multi-user authentication
system. Enable it independently (including with `server.replicas > 1`), or
together with LOCAL tools:

```yaml
web:
  enabled: true
  tenantId: <trusted-tenant-id>
  actorId: <trusted-actor-id>
```

An empty `web.image` reuses `harness.image`. The gateway runs as a stateless
sidecar in the `<release>` server Deployment (terminal tickets live in SQL), has
its own home and temporary directory, receives only the browser token and a
read-only signing-key file, and reads no model API key, internal TLS key, or
Runtime/Workspace volume. Its configuration contains the loopback Java URL
(`http://127.0.0.1:8080`), fixed tenant/actor and signing-key file path;
browser-supplied identity headers do not select the caller. Ordinary daemon
Sessions, filesystem, Shell, settings, MCP, ACP and WebSocket routes are closed.

Forward the browser port:

```bash
kubectl -n qwen-managed-agent port-forward service/managed-agent 4171:4171
```

Open [the local WebShell](http://127.0.0.1:4171/) and authenticate with the
Secret's independent `web-token`. Keep the signing key server-side. When LOCAL
tools are enabled, create/select a Workspace and complete approvals through the
Managed UI. For an external TLS ingress, configure the exact browser origin in
`web.allowOrigins`, for example `[https://agent.example.com]`; the chart itself
does not create an ingress.

## Enable external RocketMQ EventTransport (optional)

For multi-replica control-plane deployments (`server.replicas > 1`), you can
optionally connect server Pods to an external RocketMQ 5.5.0+ broker with
LiteTopic support (`enableLmq=true`, `enableMultiDispatch=true`, and the RocksDB
message store). EventTransport
accelerates cross-replica cold Session wakes (`wake.requested`) and message
materialization notices (`public_event`). MySQL remains the durable source of
truth for every commit, and cross-replica SSE streaming continues to use SQL
tail polling (`EventTailPoller`). The chart connects only to an external broker
and does not deploy RocketMQ itself.

Before enabling `eventTransport.enabled: true`, pre-create the LITE parent topic
and all three LITE consumer groups on the RocketMQ cluster (adjust names if you
override the defaults in [values.yaml](chart/values.yaml)):

```bash
mqadmin updateTopic -c <cluster> -t qwen-managed-events -a +message.type=LITE
mqadmin updateSubGroup -c <cluster> -g qwen-managed-journal-capability-probe -o true --attributes +lite.bind.topic=qwen-managed-events
mqadmin updateSubGroup -c <cluster> -g qwen-managed-wake-bootstrap -o true --attributes +lite.bind.topic=qwen-managed-events
mqadmin updateSubGroup -c <cluster> -g qwen-managed-session-owner -o true --attributes +lite.bind.topic=qwen-managed-events
```

If the RocketMQ proxy requires ACL authentication (for example, a managed cloud
RocketMQ instance), create a Secret in the release namespace containing
`access-key` and `secret-key` instead of placing credentials in `values.yaml`:

```bash
kubectl -n qwen-managed-agent create secret generic rocketmq-acl \
  --from-literal=access-key=<rocketmq-access-key> \
  --from-literal=secret-key=<rocketmq-secret-key>
```

Rotating `access-key` or `secret-key` in `eventTransport.existingSecret` takes
effect only after restarting the server Deployment
(`kubectl -n qwen-managed-agent rollout restart deployment/managed-agent`),
because Kubernetes reads `secretKeyRef` environment variables at container
start.

Enable EventTransport in your values file (start with `server.replicas: 1` for
the initial empty-database Flyway V1 install, then scale `server.replicas` to
`2` or more once ready):

```yaml
server:
  # Keep 1 for the initial empty-database Flyway V1 install, then scale to 2+ once Ready.
  replicas: 1
harness:
  replicas: 2
eventTransport:
  enabled: true
  endpoints: rocketmq-proxy.messaging.svc.cluster.local:8081
  topic: qwen-managed-events
  # Optional RocketMQ 5.x namespace (e.g., an Aliyun RocketMQ instance namespace).
  namespace: ''
  # TLS is enabled by default; set false only for plaintext internal proxies on trusted networks.
  sslEnabled: true
  # Optional existing Secret with access-key and secret-key (uncomment only after creating it).
  # existingSecret: rocketmq-acl
  # Optional sharding and bounded producer retry buffer defaults:
  wakeBootstrapShards: 16
  producerRetryBufferCapacity: 1024
```

Set `eventTransport.existingSecret` only after creating that Secret, omit it
when the proxy does not require ACL, and remove it if you later set
`eventTransport.enabled: false`. When connected to the cluster, Helm checks that `eventTransport.existingSecret`
contains both `access-key` and `secret-key`; offline `helm template` cannot
inspect external Secrets, and Kubernetes still requires both keys before
starting the `server` container.

- **Container isolation**: `QWEN_MANAGED_AGENT_EVENT_TRANSPORT_*` environment
  variables and ACL `secretKeyRef` references are injected only into the
  `server` container — never into the `web` sidecar or `<release>-harness` Pods.
- **Wake-bootstrap sharding and broker client expiry**: `eventTransport.wakeBootstrapShards`
  (`1..256`, default `16`) partitions `wake.requested` notices across
  `<wakeBootstrapLiteTopic>-0` .. `-(N-1)` (`1` uses the bare base name). Both
  Helm rendering and server startup reject any combination whose longest derived
  LiteTopic name exceeds RocketMQ's 64-character limit. If a server Pod crashes
  while holding an unacknowledged wake, only its shard waits on the RocketMQ
  broker's dead-client expiry (`channelExpiredTimeout`, 2 minutes by default;
  shorten it on self-managed brokers if tighter single-shard redelivery is
  needed, while SQL `WakeRecovery` continues to recover pending wakes every 2 s).
- **Bounded producer retry buffer**: `eventTransport.producerRetryBufferCapacity`
  (`0..65536`, default `1024`; `0` disables buffering) retains pending sends
  (each sharded `wake.requested` occupies two entries: the Session LiteTopic and
  its bootstrap shard) while the broker is degraded or transiently failing,
  draining asynchronously with probe-first backoff (1 s → 15 s) on recovery.
  Actuator's optional `eventTransport` health details expose `bufferedEnvelopes`
  and `droppedEnvelopes` (all envelopes abandoned without delivery: overflow,
  permanent 4xx refusals/build errors, `capacity = 0` drops, and shutdown
  discards).
- **Soft-degrade startup and readiness isolation**: `eventTransport` is
  intentionally excluded from `MANAGEMENT_ENDPOINT_HEALTH_GROUP_READINESS_INCLUDE`
  (`readinessState,db,harnessContract`). If the RocketMQ proxy is unreachable
  during a Pod start or rolling upgrade, the server Pod still boots cleanly in
  soft-degraded mode (logging `event-transport broker unreachable at ...` and
  reporting `DEGRADED` on the optional `eventTransport` Actuator health
  component while `/actuator/health` stays HTTP 200), continues serving Turns
  via SQL fallback, and reconnects automatically in the background after
  re-running capability probes once the broker returns. A reachable broker that
  refuses LiteTopics, the LITE topic type, or the required LITE groups still
  fails Pod startup fast.

To verify multi-replica EventTransport behavior in a real cluster:

1. Deploy with `server.replicas: 2`, `harness.replicas: 2`, and
   `eventTransport.enabled: true`, verify `smoke.mjs` completes across server
   Pods, and confirm server logs report clean startup with no EventTransport
   warnings (or inspect `/actuator/health` via `port-forward` if health details
   are enabled).
2. Verify broker-outage resilience and retry-buffer draining by blocking server
   Pod egress to the RocketMQ proxy (for example with a temporary
   `NetworkPolicy`), running
   `kubectl -n qwen-managed-agent rollout restart deployment/managed-agent`,
   confirming new server Pods become `Ready` with
   `event-transport broker unreachable` in server logs while `smoke.mjs` still
   completes Turns and buffers notices (`bufferedEnvelopes > 0`), then removing
   the egress block and confirming server logs report
   `event-transport connected to broker` and `bufferedEnvelopes` drains to `0`
   without restarting Pods.
3. Verify wake-bootstrap shard isolation by killing one server Pod while
   submitting new Sessions; confirm unrelated Sessions routed to other shards
   continue activating promptly on surviving Pods without waiting for RocketMQ
   dead-client expiry.

## Verify a Session

Forward the API in one terminal:

```bash
kubectl -n qwen-managed-agent port-forward service/managed-agent 8080:8080
```

In another terminal, export the signing key to a private temporary file and run
the signed smoke client. With an operator-managed Secret, replace the Secret
name below:

```bash
umask 077
QWEN_K8S_KEY_FILE=$(mktemp)
kubectl -n qwen-managed-agent get secret managed-agent-keys \
  -o jsonpath='{.data.auth-signing-key}' | openssl base64 -d -A > "$QWEN_K8S_KEY_FILE"
node deploy/kubernetes/smoke.mjs --key-file "$QWEN_K8S_KEY_FILE"
```

The smoke requires Node.js 22 or newer. It checks rejection of unsigned requests,
creates a Session, submits a unique text marker, waits for a completed model Turn,
verifies assistant history and closes the Session. Success prints Session and
Turn IDs as JSON. It makes a real provider call using the configured account.
On failure it reports the Session ID and leaves that Session for inspection; it
does not replay an uncertain input. Logs can be read with
`kubectl -n qwen-managed-agent logs deployment/managed-agent -c server` for the
API server and
`kubectl -n qwen-managed-agent logs deployment/managed-agent-harness -c harness`
for the Harness Pods. The default timeout is 120 seconds and can be overridden
with `--timeout-ms`.

To check idle persistence, first run the smoke with `--keep-session`. Record its
Session ID, restart the server and/or Harness Deployments, then resume the smoke
using that ID:

```bash
kubectl -n qwen-managed-agent rollout restart deployment/managed-agent deployment/managed-agent-harness
kubectl -n qwen-managed-agent rollout status deployment/managed-agent --timeout=10m
kubectl -n qwen-managed-agent rollout status deployment/managed-agent-harness --timeout=10m
node deploy/kubernetes/smoke.mjs --key-file "$QWEN_K8S_KEY_FILE" --session-id <session-id>
```

After a Harness restart, a new Turn may wait for the previous 60-second writer
lease and automatic retries before it can run. Increase `--timeout-ms` if the
model also needs a longer response window. This verifies retained history and a
new Turn after an idle restart. It does not verify arbitrary interrupted-Turn
recovery, multi-replica HA or CSI ownership recovery. After the final smoke,
remove the temporary key with `rm "$QWEN_K8S_KEY_FILE"`.

## Upgrade and uninstall

Stop new admissions, settle active work, and back up MySQL plus the complete
credential Secret before changing versions. With LOCAL tools, first close every
tool Session and confirm all physical holders are clear as described above.
Retain the namespace, release name, MySQL and optional Runtime/Workspace PVCs
and credentials. Repeat the installation command with matching new images and
run the Session smoke before restoring traffic. In default text-only mode, both
`<release>` and `<release>-harness` roll with `RollingUpdate` (`maxSurge: 1`,
`maxUnavailable: 0`). When `runtime.enabled` is true, the server Deployment
remains single-replica with `Recreate`, so server upgrades have downtime.

When upgrading from a pre-split single-Pod loopback release, upgrade the chart
together with matching server and Harness images (the server image must include
internal TLS and the shared SQL Hosted Harness contract). The `<release>` server
Deployment keeps its original name and immutable `app.kubernetes.io/component:
application` selector so Helm updates it in place while creating
`<release>-harness`, `<release>-internal`, and `<release>-internal-tls`
(preserving `<release>-keys`). During the one-time cutover, the old single-Pod
Harness containers stop as the new server and Harness Deployments start; their
writer leases lapse within 60 seconds and the new Harness Pods claim active
Sessions over `https://<release>-internal:8081`.

Upgrade a release whose Harnesses still use the dedicated Broker URL
`http://127.0.0.1:4182` with the new chart and matching server and Harness
images together. The new template replaces that value with the shared internal
HTTPS origin `https://<release>-internal:8081`. A rollback to the
dedicated-listener release must restore its previous chart and matched images
together, including the old 4182 URL; do not combine shared-listener Harness
configuration with an older dedicated-listener server.

An upgrade from a release with static pool members switches to pull-only mode.
Writer leases lapse within 60 seconds; a Session an old member held records
claim demand on its next call, and a new Harness claims it once the lease has
lapsed. Later upgrades follow the same path: claim reservations lapse within 30
seconds, and recorded demand persists across restarts. Once a Harness claims
Sessions, their writer credentials include its instance ID and the placement
epoch. Fix a defect in a pull-only release by rolling forward. To return to a
release with static members or the unpooled connector, restore a matching
pre-upgrade database and application backup before accepting writes.

Do not use `--atomic` or automatically roll back a schema-changing upgrade.
Flyway migrations run before readiness; an older binary is not guaranteed to
accept the new schema. Fix forward, or restore the matching database and
application backup before accepting writes. Current pre-release development
builds may change the canonical V1 baseline in place; those incompatible catalogs
require a fresh database, not an in-place Helm upgrade. Preserve historical data
with its matching application version.

```bash
helm uninstall managed-agent --namespace qwen-managed-agent
```

Uninstall retains the managed credential Secret, managed internal TLS Secret,
StatefulSet PVC and optional Runtime/Workspace PVCs. Delete none while history
is needed; permanent data removal is a separate explicit operation. Changing the
namespace or release name creates a different deployment.

## Validation boundary

Run `helm lint` with deployment inputs and
`node --test deploy/kubernetes/*.test.mjs` from the repository root.
`HELM_BIN=/absolute/path/to/helm` selects a Helm executable outside PATH. The
tests render the chart, validate the generated X.509 internal TLS certificates
and SANs, exercise credential and TLS Secret reuse with a controlled Kubernetes
API peer, and verify the signed smoke protocol with a controlled HTTP peer.
These are not real-cluster acceptance.

Record image builds, installation, real MySQL, provider calls, multi-replica
rollouts, and restart results for each target cluster. ACK, node failure, CSI,
physical retirement, multi-replica HA, and production acceptance remain separate
gates. The optional trusted LOCAL mode is separate from the former
[K2 resident deployment](../../packages/sdk-java/managed-kubernetes-archive/deploy/k2-resident/README.md)
(archived out of `managed-agent-server`), which required qualified CSI identities
and did not support Shell. The chart does not enable K2. Design:
[English](../../docs/design/2026-10-24-managed-agent-kubernetes.md) |
[简体中文](../../docs/design/2026-10-24-managed-agent-kubernetes.zh-CN.md);
tools and WebShell:
[English](../../docs/design/2026-10-25-managed-agent-kubernetes-tools.md) |
[简体中文](../../docs/design/2026-10-25-managed-agent-kubernetes-tools.zh-CN.md).
Harness pool design:
[English](../../docs/design/2026-11-26-managed-agent-helm-harness-pool.md) |
[简体中文](../../docs/design/2026-11-26-managed-agent-helm-harness-pool.zh-CN.md);
pull-only mode:
[English](../../docs/design/2026-11-30-managed-harness-pull-zero-push-launch.md) |
[简体中文](../../docs/design/2026-11-30-managed-harness-pull-zero-push-launch.zh-CN.md);
unified Pull (P6):
[English](../../docs/design/2026-12-02-managed-harness-pull-remove-push.md) |
[简体中文](../../docs/design/2026-12-02-managed-harness-pull-remove-push.zh-CN.md);
multi-replica Helm chart:
[English](../../docs/design/2026-12-03-managed-agent-helm-multi-replica.md) |
[简体中文](../../docs/design/2026-12-03-managed-agent-helm-multi-replica.zh-CN.md);
EventTransport soft-degrade startup:
[English](../../docs/design/2026-12-12-managed-agent-event-transport-soft-degrade.md) |
[简体中文](../../docs/design/2026-12-12-managed-agent-event-transport-soft-degrade.zh-CN.md);
Helm EventTransport integration:
[English](../../docs/design/2026-12-12-managed-agent-event-transport-helm.md) |
[简体中文](../../docs/design/2026-12-12-managed-agent-event-transport-helm.zh-CN.md).
