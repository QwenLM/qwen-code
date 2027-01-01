package com.alibaba.qwen.code.runtimebroker.http;

import com.alibaba.qwen.code.managedagent.repository.ChildResultRelayStore;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TraceContext;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.workspace.runtime.WorkerEnvironmentRouting;
import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.ExecutionReconciliation;
import com.alibaba.qwen.code.runtimebroker.HarnessOwnership;
import com.alibaba.qwen.code.runtimebroker.JsonCodec;
import com.alibaba.qwen.code.runtimebroker.ManagedCheckpointHistory;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.protocol.ProviderRuntimeProtocol;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import org.apache.commons.lang3.StringUtils;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URI;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Function;

/**
 * Private HTTP face of the merged Runtime Broker for a Hosted Harness.
 *
 * <p>Immediate raw-tool dispatch and durable raw-tool or provider dispatch
 * share the original execution journal. Operator resolution is unavailable.
 * Progress streaming is also unavailable: the GET-execution {@code afterSeq}
 * parameter is validated but never honored, and every status answers an empty
 * {@code progress} list with {@code firstAvailableSeq} equal to
 * {@code lastSeq}.
 */
final class RuntimeBrokerHttpProtocol implements AutoCloseable {
    static final String ROUTE_PREFIX = "/internal/runtime-broker/v1";
    /** The routes that admit or start a tool call; reads and controls of one are ordinary requests. */
    private static final Set<String> EXECUTION_ROUTES = Set.of(ROUTE_PREFIX + "/executions",
            ROUTE_PREFIX + "/executions:prepare", ROUTE_PREFIX + "/executions/{id}:start");
    private static final int MAXIMUM_REQUEST_BYTES = 8 * 1024 * 1024;
    private static final int MAXIMUM_HTTP_THREADS = 32;
    private static final int MAXIMUM_QUEUED_REQUESTS = 64;
    private final RuntimeBrokerService service;
    private final byte[] authorization;
    private final ExecutorService executor;
    /** Optional Worker observation must not spend the request pool's threads. */
    private final ExecutorService environmentExecutor;
    private final ChildResultRelayStore childRelays;
    private final ManagedTracer tracer;
    private final ConcurrentHashMap<BrokerHttpExchange, TracedExchange> activeExchanges =
            new ConcurrentHashMap<>();

    private final WorkerEnvironmentRouting environments;

    RuntimeBrokerHttpProtocol(String token, RuntimeBrokerService service,
            ChildResultRelayStore childRelays, ManagedTracer tracer) {
        this(token, service, childRelays, tracer, null);
    }

    RuntimeBrokerHttpProtocol(String token, RuntimeBrokerService service,
            ChildResultRelayStore childRelays, ManagedTracer tracer, WorkerEnvironmentRouting environments) {
        this.environments = environments;
        if (service == null) {
            throw new IllegalArgumentException("service is required");
        }
        this.authorization = ("Bearer " + BrokerValues.requireId(token, "token"))
                .getBytes(StandardCharsets.UTF_8);
        this.service = service;
        this.childRelays = childRelays;
        this.tracer = tracer == null ? ManagedTracer.NOOP : tracer;
        this.executor = new ThreadPoolExecutor(MAXIMUM_HTTP_THREADS, MAXIMUM_HTTP_THREADS,
                0, TimeUnit.SECONDS, new ArrayBlockingQueue<>(MAXIMUM_QUEUED_REQUESTS),
                Thread.ofPlatform().daemon().name("runtime-broker-http-", 0).factory(),
                new ThreadPoolExecutor.AbortPolicy());
        this.environmentExecutor = new ThreadPoolExecutor(4, 4, 0, TimeUnit.SECONDS,
                new ArrayBlockingQueue<>(16),
                Thread.ofPlatform().daemon().name("runtime-broker-env-", 0).factory(),
                new ThreadPoolExecutor.AbortPolicy());
    }

    void accept(BrokerHttpExchange exchange) {
        String route = requestRoute(exchange);
        String spanName = spanName(exchange.getRequestMethod(), route);
        TraceContext current = tracer.currentContext().orElse(null);
        TraceContext parent = current != null
                ? current : tracer.extract(exchange::getRequestHeader);
        ManagedTracer.SpanHandle span = tracer.spanBuilder(spanName)
                .kind(current != null
                        ? ManagedTracer.SpanKind.INTERNAL
                        : ManagedTracer.SpanKind.SERVER)
                .parent(parent)
                .attribute("http.request.method", exchange.getRequestMethod())
                .attribute("http.route", route)
                .attribute("managed_agent.surface", "internal")
                .startDetached();
        span.traceContext().ifPresent(trace -> exchange.setResponseHeader("X-Trace-Id", trace.traceId()));
        TracedExchange traced = new TracedExchange(exchange, span, activeExchanges);
        activeExchanges.put(exchange, traced);
        try {
            executor.execute(() -> {
                try (var ignored = span.makeCurrent()) {
                    handle(traced);
                }
            });
        } catch (RejectedExecutionException rejected) {
            sendError(traced, new RuntimeBrokerException(503,
                    "runtime_broker_overloaded",
                    "Runtime Broker request capacity is exhausted.", true));
        }
    }

    void unavailableExchange(BrokerHttpExchange exchange) {
        TracedExchange traced = activeExchanges.get(exchange);
        unavailable(traced != null ? traced : exchange);
    }

    static void unavailable(BrokerHttpExchange exchange) {
        try {
            sendError(exchange, new RuntimeBrokerException(503,
                    "runtime_broker_unavailable",
                    "Runtime Broker is shutting down.", true));
        } catch (IllegalStateException ignored) {
            // Tomcat can recycle a response before the broker drains its remaining exchanges.
        }
    }

    @Override
    public void close() {
        executor.shutdownNow();
        environmentExecutor.shutdownNow();
        for (TracedExchange traced : activeExchanges.values()) {
            unavailable(traced);
        }
    }

    private void handle(BrokerHttpExchange exchange) {
        try {
            authorize(exchange);
            String path = exchange.getRequestURI().getRawPath();
            if (!path.startsWith(ROUTE_PREFIX)) {
                throw notFound();
            }
            String relative = path.substring(ROUTE_PREFIX.length());
            if ("POST".equals(exchange.getRequestMethod()) && relative.startsWith("/harness-sessions/")
                    && relative.endsWith("/extensions/control")) {
                String sessionId = pathId(relative.substring("/harness-sessions/".length(),
                        relative.length() - "/extensions/control".length()));
                Map<String, Object> body = requestBody(exchange, "extension metadata control");
                requireProtocol(body);
                JsonCodec.requiredString(body, "requestId", "extension metadata control");
                if (!sessionId.equals(JsonCodec.requiredString(body, "harnessSessionId", "extension metadata control"))
                        || lifecycleAuthority(exchange) != null
                        || !Set.of("protocolVersion", "requestId", "harnessSessionId", "operation",
                                "expectedRuntimeBindingId", "expectedRuntimeGeneration").containsAll(body.keySet())
                        || body.containsKey("expectedRuntimeBindingId") != body.containsKey("expectedRuntimeGeneration")) {
                    throw new IllegalArgumentException("Invalid extension metadata control");
                }
                String binding = body.containsKey("expectedRuntimeBindingId")
                        ? JsonCodec.requiredString(body, "expectedRuntimeBindingId", "extension metadata control") : null;
                Long generation = body.containsKey("expectedRuntimeGeneration")
                        ? Long.parseLong(JsonCodec.requiredString(body, "expectedRuntimeGeneration", "extension metadata control")) : null;
                exchange.setResponseHeader("Cache-Control", "no-store");
                complete(exchange, service.extensionControl(sessionId, binding, generation,
                        requiredObject(body, "operation", "extension metadata control")), result -> result);
                return;
            }
            if ("POST".equals(exchange.getRequestMethod()) && relative.startsWith("/harness-sessions/")
                    && relative.endsWith("/staged-deliveries/list")) {
                String harnessSessionId = pathId(relative.substring("/harness-sessions/".length(),
                        relative.length() - "/staged-deliveries/list".length()));
                Map<String, Object> body = requestBody(exchange, "staged deliveries list request");
                requireProtocol(body);
                JsonCodec.requiredString(body, "requestId", "staged deliveries list request");
                String bodySessionId = JsonCodec.requiredString(
                        body, "harnessSessionId", "staged deliveries list request");
                if (!harnessSessionId.equals(bodySessionId)
                        || !Set.of("protocolVersion", "requestId", "harnessSessionId",
                                "writerId", "writerGeneration").containsAll(body.keySet())) {
                    throw new RuntimeBrokerException(400, "runtime_request_invalid",
                            "staged deliveries list request is invalid", false);
                }
                String writerId = JsonCodec.requiredString(body, "writerId", "staged deliveries list request");
                Object rawGeneration = body.get("writerGeneration");
                if (!(rawGeneration instanceof Number genNumber) || genNumber.longValue() < 1) {
                    throw new RuntimeBrokerException(400, "runtime_request_invalid",
                            "writerGeneration must be a positive integer", false);
                }
                complete(exchange, service.listStagedDeliveries(
                        harnessSessionId, writerId, genNumber.longValue(), lifecycleAuthority(exchange)), staged -> {
                            Map<String, Object> response = new LinkedHashMap<>();
                            response.put("protocolVersion", 1);
                            response.put("harnessSessionId", harnessSessionId);
                            response.put("entries", staged.entries());
                            response.put("givenUp", staged.givenUp());
                            return response;
                        });
                return;
            }
            if ("POST".equals(exchange.getRequestMethod()) && relative.startsWith("/harness-sessions/")
                    && relative.endsWith("/staged-deliveries/acknowledge")) {
                String harnessSessionId = pathId(relative.substring("/harness-sessions/".length(),
                        relative.length() - "/staged-deliveries/acknowledge".length()));
                Map<String, Object> body = requestBody(exchange, "staged deliveries acknowledge request");
                requireProtocol(body);
                JsonCodec.requiredString(body, "requestId", "staged deliveries acknowledge request");
                String bodySessionId = JsonCodec.requiredString(
                        body, "harnessSessionId", "staged deliveries acknowledge request");
                if (!harnessSessionId.equals(bodySessionId)
                        || !Set.of("protocolVersion", "requestId", "harnessSessionId", "writerId",
                                "writerGeneration", "executionCallId", "throughSeq").containsAll(body.keySet())) {
                    throw new RuntimeBrokerException(400, "runtime_request_invalid",
                            "staged deliveries acknowledge request is invalid", false);
                }
                String writerId = JsonCodec.requiredString(
                        body, "writerId", "staged deliveries acknowledge request");
                String executionCallId = JsonCodec.requiredString(
                        body, "executionCallId", "staged deliveries acknowledge request");
                Object rawGeneration = body.get("writerGeneration");
                Object rawThrough = body.get("throughSeq");
                if (!(rawGeneration instanceof Number genNumber) || genNumber.longValue() < 1
                        || !(rawThrough instanceof Number seqNumber) || seqNumber.longValue() < 0) {
                    throw new RuntimeBrokerException(400, "runtime_request_invalid",
                            "writerGeneration and throughSeq must be valid integers", false);
                }
                complete(exchange, service.acknowledgeStagedDeliveries(
                        harnessSessionId, writerId, genNumber.longValue(), executionCallId, seqNumber.longValue(),
                        lifecycleAuthority(exchange)),
                        ignored -> {
                            Map<String, Object> response = new LinkedHashMap<>();
                            response.put("protocolVersion", 1);
                            response.put("harnessSessionId", harnessSessionId);
                            response.put("acknowledged", true);
                            return response;
                        });
                return;
            }
            if ("POST".equals(exchange.getRequestMethod()) && relative.startsWith("/harness-sessions/")
                    && relative.endsWith("/mcp-definitions")) {
                String sessionId = pathId(relative.substring("/harness-sessions/".length(),
                        relative.length() - "/mcp-definitions".length()));
                Map<String, Object> body = requestBody(exchange, "MCP definitions request");
                requireProtocol(body);
                JsonCodec.requiredString(body, "requestId", "MCP definitions request");
                if (!sessionId.equals(JsonCodec.requiredString(body, "harnessSessionId", "MCP definitions request"))
                        || lifecycleAuthority(exchange) != null
                        || !Set.of("protocolVersion", "requestId", "harnessSessionId", "runtimeSessionId").containsAll(body.keySet())) {
                    throw new IllegalArgumentException("Invalid MCP definitions request");
                }
                String runtimeSessionId = body.containsKey("runtimeSessionId")
                        ? JsonCodec.requiredString(body, "runtimeSessionId", "MCP definitions request") : null;
                exchange.setResponseHeader("Cache-Control", "no-store");
                complete(exchange, service.mcpDefinitions(sessionId, runtimeSessionId), definitions -> Map.of(
                        "protocolVersion", 1, "harnessSessionId", sessionId, "servers", definitions));
                return;
            }
            int ownedExecution = relative.indexOf("/executions/");
            if ("GET".equals(exchange.getRequestMethod()) && relative.startsWith("/harness-sessions/")
                    && ownedExecution > 0) {
                String sessionId = pathId(relative.substring("/harness-sessions/".length(), ownedExecution));
                String executionCallId = pathId(relative.substring(ownedExecution + "/executions/".length()));
                Map<String, String> query = query(exchange.getRequestURI());
                String requestId = requireQuery(query, "requestId");
                if (!sessionId.equals(requireQuery(query, "harnessSessionId"))) {
                    throw new IllegalArgumentException("Invalid execution owner request");
                }
                enrichSpan(exchange, sessionId, null, executionCallId, requestId, null, null, null);
                complete(exchange, service.executionOwner(sessionId, executionCallId), owner -> Map.of(
                        "protocolVersion", 1, "harnessSessionId", sessionId,
                        "executionCallId", executionCallId, "runtimeSessionId", owner));
                return;
            }
            if ("POST".equals(exchange.getRequestMethod())
                    && "/runtimes:capabilities".equals(relative)) {
                Map<String, Object> body = requestBody(exchange, "capabilities request");
                requireProtocol(body);
                String requestId = JsonCodec.requiredString(body, "requestId", "capabilities request");
                String sessionId = JsonCodec.requiredString(body, "harnessSessionId", "capabilities request");
                enrichSpan(exchange, sessionId, null, null, requestId, null, null, null);
                if (!body.keySet().equals(Set.of("protocolVersion", "requestId", "harnessSessionId"))) {
                    throw new IllegalArgumentException("Invalid capabilities request");
                }
                complete(exchange, service.capabilitiesContext(sessionId, lifecycleAuthority(exchange)), value -> {
                    var scope = value.scope();
                    Map<String, Object> result = new LinkedHashMap<>(Map.of(
                            "protocolVersion", 1, "harnessSessionId", sessionId,
                            "scope", Map.of("tenantId", scope.getTenantId(), "workspaceId", scope.getWorkspaceId(),
                                    "workspaceGeneration", scope.getWorkspaceGeneration(),
                                    "isolationClass", scope.getIsolationClass(), "capabilityDigest", scope.getCapabilityDigest())));
                    if (value.workspaceContext() != null) {
                        var context = value.workspaceContext();
                        result.put("workspaceContext", Map.of("cwdRelative", context.cwdRelative(),
                                "contextRevision", context.contextRevision(), "projectRelative", context.projectRelative()));
                    }
                    result.put("grepSupported", value.grepSupported());
                    return result;
                });
                return;
            }
            if ("POST".equals(exchange.getRequestMethod()) && "/runtimes:confirm-child-dispatch".equals(relative)) {
                if (childRelays == null) {
                    throw new RuntimeBrokerException(503, "runtime_broker_unavailable",
                            "Child dispatch relay is unavailable.", false);
                }
                Map<String, Object> body = requestBody(exchange, "child dispatch request");
                requireProtocol(body);
                JsonCodec.requiredString(body, "requestId", "child dispatch request");
                String child = JsonCodec.requiredString(body, "harnessSessionId", "child dispatch request");
                String prompt = JsonCodec.requiredString(body, "childPromptId", "child dispatch request");
                String bindingId = JsonCodec.requiredString(body, "expectedBindingId", "child dispatch request");
                String generation = JsonCodec.requiredString(body, "expectedGeneration", "child dispatch request");
                if (lifecycleAuthority(exchange) != null) {
                    throw new IllegalArgumentException("Invalid child dispatch authority");
                }
                complete(exchange, service.selectedBinding(child, bindingId, Long.parseLong(generation), null)
                        .thenApplyAsync(binding -> {
                            if (!HarnessOwnership.sharesRuntimeSessions(binding.getRequest())) {
                                throw new IllegalArgumentException("Expected a shared child Runtime");
                            }
                            var scope = binding.getRequest().getScope();
                            try {
                                childRelays.recordDispatchRuntime(scope.getTenantId(), child, prompt,
                                        scope.getWorkspaceId(), Long.parseLong(scope.getWorkspaceGeneration()),
                                        new ChildResultRelayStore.DispatchRuntime(
                                                binding.getBindingId(), binding.getGeneration()));
                            } catch (IllegalStateException error) {
                                throw new RuntimeBrokerException(409, "runtime_session_conflict",
                                        error.getMessage(), false, error);
                            }
                            return Map.of("protocolVersion", 1, "harnessSessionId", child, "childPromptId", prompt,
                                    "bindingId", bindingId, "generation", generation);
                        }, executor), Function.identity());
                return;
            }
            if ("POST".equals(exchange.getRequestMethod())
                    && "/runtimes:warm".equals(relative)) {
                Map<String, Object> body = requestBody(exchange, "warm request");
                requireProtocol(body);
                String requestId = JsonCodec.requiredString(body, "requestId", "warm request");
                String sessionId = JsonCodec.requiredString(body, "harnessSessionId", "warm request");
                enrichSpan(exchange, sessionId, null, null, requestId, null, null, null);
                complete(exchange, service.warm(sessionId, lifecycleAuthority(exchange)).thenCompose(record -> {
                    var scope = record.getRequest().getScope();
                    Map<String, Object> reply = new LinkedHashMap<>();
                    reply.put("protocolVersion", 1);
                    reply.put("harnessSessionId", sessionId);
                    reply.put("ready", true);
                    reply.put("scope", Map.of("tenantId", scope.getTenantId(), "workspaceId", scope.getWorkspaceId(),
                            "workspaceGeneration", scope.getWorkspaceGeneration(), "isolationClass", scope.getIsolationClass(),
                            "capabilityDigest", scope.getCapabilityDigest()));
                    reply.put("runtime", Map.of("bindingId", record.getBindingId(), "generation", Long.toString(record.getGeneration()),
                            "provisionerKind", record.getRequest().getProvisionerKind()));
                    if (environments == null) {
                        return CompletableFuture.completedFuture(reply);
                    }
                    try {
                        return CompletableFuture.supplyAsync(() -> environments.warmed(sessionId, record),
                                environmentExecutor)
                                .handle((labels, error) -> {
                                    if (error == null && !labels.isEmpty()) {
                                        reply.put("workerEnvironment", labels);
                                    }
                                    return reply;
                                });
                    } catch (RejectedExecutionException overloaded) {
                        return CompletableFuture.completedFuture(reply);
                    }
                }), Function.identity());
                return;
            }
            if ("POST".equals(exchange.getRequestMethod()) && "/runtimes:authorize-lifecycle".equals(relative)) {
                Map<String, Object> body = requestBody(exchange, "lifecycle authorization");
                requireProtocol(body);
                String sessionId = JsonCodec.requiredString(body, "harnessSessionId", "lifecycle authorization");
                String runtimeSessionId = JsonCodec.requiredString(body, "runtimeSessionId", "lifecycle authorization");
                enrichSpan(exchange, sessionId, runtimeSessionId, null, null, null, null, null);
                complete(exchange, service.authorizeLifecycle(sessionId, lifecycleAuthority(exchange)),
                        ignored -> envelope(sessionId, runtimeSessionId, "authorized", true));
                return;
            }
            if ("POST".equals(exchange.getRequestMethod())
                    && "/tool-sessions:acquire".equals(relative)) {
                acquire(exchange);
                return;
            }
            // Read-only: a reloaded Harness asks which of this Session's
            // Runtime Sessions a live hold row still pins, to restore the
            // close's drain obligation after a restart (#13930 R1-2).
            if ("POST".equals(exchange.getRequestMethod())
                    && "/tool-sessions:active-holds".equals(relative)) {
                Map<String, Object> body = requestBody(exchange, "active holds request");
                requireProtocol(body);
                String sessionId = JsonCodec.requiredString(body, "harnessSessionId", "active holds request");
                enrichSpan(exchange, sessionId, null, null, null, null, null, null);
                complete(exchange, service.listActiveHoldRuntimeSessionIds(sessionId),
                        ids -> Map.of("protocolVersion", 1, "harnessSessionId", sessionId,
                                "heldRuntimeSessionIds", ids));
                return;
            }
            if ("POST".equals(exchange.getRequestMethod())
                    && "/executions:prepare".equals(relative)) {
                executionRequest(exchange, true);
                return;
            }
            if ("POST".equals(exchange.getRequestMethod()) && "/executions:read-batch".equals(relative)) {
                readBatch(exchange);
                return;
            }
            if ("POST".equals(exchange.getRequestMethod())
                    && "/executions".equals(relative)) {
                executionRequest(exchange, false);
                return;
            }
            if (relative.startsWith("/tool-sessions/")) {
                toolSession(exchange, relative.substring(
                        "/tool-sessions/".length()));
                return;
            }
            if (relative.startsWith("/executions/")) {
                execution(exchange, relative.substring("/executions/"
                        .length()));
                return;
            }
            throw notFound();
        } catch (Throwable error) {
            sendError(exchange, error);
        }
    }

    private static RuntimeLifecycleAuthority lifecycleAuthority(BrokerHttpExchange exchange) {
        String operation = exchange.getRequestHeader(RuntimeLifecycleAuthority.OPERATION_HEADER);
        String generation = exchange.getRequestHeader(RuntimeLifecycleAuthority.GENERATION_HEADER);
        if (operation == null && generation == null) {
            return null;
        }
        try {
            return new RuntimeLifecycleAuthority(operation, Long.parseLong(generation));
        } catch (RuntimeException error) {
            throw new RuntimeBrokerException(400, "runtime_lifecycle_authority_invalid", "Invalid lifecycle authority", false);
        }
    }

    private void acquire(BrokerHttpExchange exchange) throws IOException {
        Map<String, Object> body = requestBody(exchange, "acquire request");
        requireProtocol(body);
        String requestId = JsonCodec.requiredString(body, "requestId", "acquire request");
        String harnessSessionId = JsonCodec.requiredString(body,
                "harnessSessionId", "acquire request");
        String runtimeSessionId = JsonCodec.requiredString(body,
                "runtimeSessionId", "acquire request");
        enrichSpan(exchange, harnessSessionId, runtimeSessionId, null, requestId, null, null, null);
        String turnKind = JsonCodec.requiredString(body, "turnKind",
                "acquire request");
        String mountClaimId = body.containsKey("mountClaimId")
                ? JsonCodec.requiredString(body, "mountClaimId", "acquire request") : null;
        CompletionStage<RuntimeSessionRecord> acquisition;
        if (body.containsKey("expectedBindingId") != body.containsKey("expectedGeneration")
                || body.containsKey("recoveryBindingId") != body.containsKey("recoveryGeneration")
                || body.containsKey("expectedBindingId") && body.containsKey("recoveryBindingId")) {
            throw new IllegalArgumentException("Invalid Runtime acquisition selector");
        }
        if (body.containsKey("recoveryBindingId")) {
            acquisition = service.acquireRecovery(harnessSessionId, runtimeSessionId,
                    JsonCodec.requiredString(body, "recoveryBindingId", "acquire request"),
                    Long.parseLong(JsonCodec.requiredString(body, "recoveryGeneration", "acquire request")),
                    lifecycleAuthority(exchange), mountClaimId);
        } else if (body.containsKey("expectedBindingId")) {
            acquisition = service.acquirePinned(harnessSessionId, runtimeSessionId, turnKind,
                    lifecycleAuthority(exchange), mountClaimId, JsonCodec.requiredString(body, "expectedBindingId", "acquire request"),
                    Long.parseLong(JsonCodec.requiredString(body, "expectedGeneration", "acquire request")));
        } else {
            acquisition = service.acquire(harnessSessionId, runtimeSessionId, turnKind,
                    lifecycleAuthority(exchange), mountClaimId);
        }
        complete(exchange, acquisition, record -> {
            Map<String, Object> response = new LinkedHashMap<>(envelope(harnessSessionId,
                    runtimeSessionId, "acquired", true));
            RuntimeScope scope = record.getSession().getScope();
            var savedScope = new LinkedHashMap<String, Object>(Map.of("tenantId", scope.getTenantId(),
                    "workspaceId", scope.getWorkspaceId(), "workspaceGeneration", scope.getWorkspaceGeneration(),
                    "isolationClass", scope.getIsolationClass(),
                    "capabilityDigest", scope.getCapabilityDigest()));
            response.put("scope", savedScope);
            response.put("runtime", Map.of("bindingId", record.getBindingId(),
                    "generation", Long.toString(record.getRuntimeGeneration()),
                    "provisionerKind", service.runtimeProvisionerKind(record)));
            if (service.mcpParkable(record)) {
                response.put("mcpParkable", true);
            }
            if (service.admitsBackgroundWork(record)) {
                response.put("backgroundWork", true);
            }
            return response;
        });
    }

    private void toolSession(BrokerHttpExchange exchange, String suffix)
            throws IOException {
        if ("POST".equals(exchange.getRequestMethod()) && suffix.endsWith(":publisher")) {
            String runtimeSessionId = pathId(suffix.substring(0, suffix.length() - ":publisher".length()));
            Map<String, Object> body = requestBody(exchange, "publisher request");
            requireProtocol(body);
            String requestId = JsonCodec.requiredString(body, "requestId", "publisher request");
            String harnessSessionId = JsonCodec.requiredString(body, "harnessSessionId", "publisher request");
            enrichSpan(exchange, harnessSessionId, runtimeSessionId, null, requestId, null, null, null);
            if (!runtimeSessionId.equals(JsonCodec.requiredString(body, "runtimeSessionId", "publisher request"))) {
                throw new RuntimeBrokerException(409, "runtime_session_conflict", "Runtime Session identity differs", false);
            }
            Long writerGeneration = null;
            Object rawGeneration = body.get("writerGeneration");
            if (rawGeneration != null) {
                if (!(rawGeneration instanceof Number generationNumber)
                        || generationNumber.longValue() < 1) {
                    throw new RuntimeBrokerException(400, "managed_runtime_attestation_invalid",
                            "writerGeneration must be a positive integer", false);
                }
                writerGeneration = generationNumber.longValue();
            }
            complete(exchange, service.installPublisher(harnessSessionId, runtimeSessionId,
                    requiredObject(body, "publisher", "publisher request"), writerGeneration), result -> {
                        Map<String, Object> response = envelope(harnessSessionId, runtimeSessionId,
                                "installed", result.get("installed"));
                        response.put("bindingGeneration", result.get("bindingGeneration"));
                        if (result.get("observation") != null) {
                            response.put("observation", result.get("observation"));
                        }
                        if (result.get("observedRuns") != null) {
                            response.put("observedRuns", result.get("observedRuns"));
                        }
                        return response;
                    });
            return;
        }
        if ("POST".equals(exchange.getRequestMethod())
                && suffix.endsWith("/publisher/detach")) {
            String runtimeSessionId = pathId(suffix.substring(0,
                    suffix.length() - "/publisher/detach".length()));
            Map<String, Object> body = requestBody(exchange, "publisher detach request");
            requireProtocol(body);
            String requestId = JsonCodec.requiredString(body, "requestId", "publisher detach request");
            if (lifecycleAuthority(exchange) != null
                    || !Set.of("protocolVersion", "requestId", "harnessSessionId", "runtimeSessionId",
                            "writerGeneration", "appliedThrough").containsAll(body.keySet())) {
                throw new RuntimeBrokerException(400, "runtime_request_invalid",
                        "publisher detach request is invalid", false);
            }
            String harnessSessionId = JsonCodec.requiredString(body, "harnessSessionId", "publisher detach request");
            enrichSpan(exchange, harnessSessionId, runtimeSessionId, null, requestId, null, null, null);
            if (body.containsKey("runtimeSessionId")
                    && !runtimeSessionId.equals(JsonCodec.requiredString(
                            body, "runtimeSessionId", "publisher detach request"))) {
                throw new RuntimeBrokerException(409, "runtime_session_conflict", "Runtime Session identity differs", false);
            }
            Long writerGeneration = null;
            Object rawGeneration = body.get("writerGeneration");
            if (rawGeneration != null) {
                if (!(rawGeneration instanceof Number generationNumber)
                        || generationNumber.longValue() < 1) {
                    throw new RuntimeBrokerException(400, "managed_runtime_attestation_invalid",
                            "writerGeneration must be a positive integer", false);
                }
                writerGeneration = generationNumber.longValue();
            }
            Map<String, Long> appliedThrough = new LinkedHashMap<>();
            Object rawApplied = body.get("appliedThrough");
            if (rawApplied instanceof Map<?, ?> appliedMap) {
                for (Map.Entry<?, ?> item : appliedMap.entrySet()) {
                    if (item.getKey() instanceof String callId && item.getValue() instanceof Number seq
                            && seq.longValue() >= 0) {
                        appliedThrough.put(callId, seq.longValue());
                    }
                }
            }
            complete(exchange, service.detachPublisher(
                    harnessSessionId, runtimeSessionId, writerGeneration, appliedThrough),
                    ignored -> envelope(harnessSessionId, runtimeSessionId, "detached", true));
            return;
        }
        if ("POST".equals(exchange.getRequestMethod())
                && suffix.endsWith("/control")) {
            String runtimeSessionId = pathId(suffix.substring(0,
                    suffix.length() - "/control".length()));
            Map<String, Object> body = requestBody(exchange,
                    "control request");
            requireProtocol(body);
            String requestId = JsonCodec.requiredString(body, "requestId", "control request");
            String harnessSessionId = JsonCodec.requiredString(body,
                    "harnessSessionId", "control request");
            enrichSpan(exchange, harnessSessionId, runtimeSessionId, null, requestId, null, null, null);
            Map<String, Object> operation = requiredObject(body, "operation",
                    "control request");
            complete(exchange, service.control(harnessSessionId,
                    runtimeSessionId, operation, lifecycleAuthority(exchange)), result -> envelope(
                            harnessSessionId, runtimeSessionId, "result",
                            result));
            return;
        }
        if ("POST".equals(exchange.getRequestMethod())
                && suffix.endsWith(":release")) {
            String runtimeSessionId = pathId(suffix.substring(0,
                    suffix.length() - ":release".length()));
            Map<String, Object> body = requestBody(exchange,
                    "release request");
            requireProtocol(body);
            String requestId = JsonCodec.requiredString(body, "requestId", "release request");
            String harnessSessionId = JsonCodec.requiredString(body,
                    "harnessSessionId", "release request");
            enrichSpan(exchange, harnessSessionId, runtimeSessionId, null, requestId, null, null, null);
            boolean drain = Boolean.TRUE.equals(body.get("drain"));
            CompletionStage<Boolean> release = body.containsKey("cleanupBindingId")
                    ? service.releaseOriginal(harnessSessionId, runtimeSessionId,
                            JsonCodec.requiredString(body, "cleanupBindingId", "release request"),
                            Long.parseLong(JsonCodec.requiredString(body, "cleanupGeneration", "release request")), lifecycleAuthority(exchange), drain)
                    : service.release(harnessSessionId, runtimeSessionId, drain, lifecycleAuthority(exchange));
            complete(exchange, release, released -> envelope(harnessSessionId,
                            runtimeSessionId, "released", released));
            return;
        }
        if ("POST".equals(exchange.getRequestMethod()) && suffix.endsWith(":drain")) {
            String runtimeSessionId = pathId(suffix.substring(0, suffix.length() - ":drain".length()));
            Map<String, Object> body = requestBody(exchange, "drain request");
            requireProtocol(body);
            JsonCodec.requiredString(body, "requestId", "drain request");
            String harnessSessionId = JsonCodec.requiredString(body, "harnessSessionId", "drain request");
            if (!runtimeSessionId.equals(JsonCodec.requiredString(body, "runtimeSessionId", "drain request"))) {
                throw new RuntimeBrokerException(409, "runtime_session_conflict", "Runtime Session identity differs", false);
            }
            String claim = JsonCodec.requiredString(body, "mountClaimId", "drain request");
            complete(exchange, service.drain(harnessSessionId, runtimeSessionId, claim, lifecycleAuthority(exchange)),
                    drained -> envelope(harnessSessionId, runtimeSessionId, "drained", drained));
            return;
        }
        if ("POST".equals(exchange.getRequestMethod())
                && suffix.endsWith(":release-mount")) {
            String runtimeSessionId = pathId(suffix.substring(0,
                    suffix.length() - ":release-mount".length()));
            Map<String, Object> body = requestBody(exchange,
                    "mount release request");
            requireProtocol(body);
            String requestId = JsonCodec.requiredString(body, "requestId",
                    "mount release request");
            String harnessSessionId = JsonCodec.requiredString(body,
                    "harnessSessionId", "mount release request");
            enrichSpan(exchange, harnessSessionId, runtimeSessionId, null, requestId, null, null, null);
            String mountClaimId = JsonCodec.requiredString(body,
                    "mountClaimId", "mount release request");
            complete(exchange, service.releaseMount(harnessSessionId,
                    runtimeSessionId, mountClaimId, lifecycleAuthority(exchange)),
                    released -> envelope(harnessSessionId, runtimeSessionId,
                            "mountReleased", released));
            return;
        }
        throw notFound();
    }

    private void executionRequest(BrokerHttpExchange exchange, boolean prepare) throws IOException {
        Map<String, Object> body = requestBody(exchange, "execution request", prepare);
        requireProtocol(body);
        String requestId = JsonCodec.requiredString(body, "requestId", "execution request");
        String idempotencyKey = JsonCodec.requiredString(body,
                "idempotencyKey", "execution request");
        String harnessSessionId = JsonCodec.requiredString(body,
                "harnessSessionId", "execution request");
        String runtimeSessionId = JsonCodec.requiredString(body,
                "runtimeSessionId", "execution request");
        String turnId = JsonCodec.requiredString(body, "turnId", "execution request");
        String callId = JsonCodec.requiredString(body, "toolCallId", "execution request");
        String digest = JsonCodec.requiredString(body, "requestDigest", "execution request");
        Map<String, Object> reference = requiredObject(body, "reference", "execution request");
        enrichSpan(exchange, harnessSessionId, runtimeSessionId, null, requestId, turnId, callId, reference);
        if (body.containsKey("toolProtocol")
                && (!prepare || !"v3".equals(body.get("toolProtocol")))) {
            throw new RuntimeBrokerException(400, "runtime_reference_invalid",
                    "Unsupported execution protocol selection", false);
        }
        if (prepare) {
            Set<String> preparedFields = new LinkedHashSet<>(Set.of("protocolVersion", "requestId",
                    "idempotencyKey", "harnessSessionId", "runtimeSessionId", "turnId", "toolCallId",
                    "requestDigest", "reference"));
            if (body.containsKey("toolProtocol")) {
                preparedFields.add("toolProtocol");
                preparedFields.add("publicationId");
            }
            if (body.containsKey("inputBytesBase64") || body.containsKey("toolDefinitionBytesBase64")) {
                throw new RuntimeBrokerException(400, "runtime_broker_csi_removed",
                        "Private CSI allocation is no longer supported", false);
            }
            if (!body.keySet().equals(preparedFields)) {
                throw new RuntimeBrokerException(400, "runtime_broker_invalid_request",
                        "Prepared execution fields are invalid.", false);
            }
        }
        if (prepare && (!runtimeSessionId.equals(reference.get("sessionId"))
                || !turnId.equals(reference.get("promptId"))
                || !callId.equals(reference.get("callId"))
                || (!"v3".equals(body.get("toolProtocol"))
                        && !digest.equals(reference.get("argsDigest"))))) {
            throw new RuntimeBrokerException(409, "runtime_reference_conflict",
                    "Execution envelope differs from its reference", false);
        }
        complete(exchange, prepare
                        ? service.prepareExecution(harnessSessionId, runtimeSessionId, idempotencyKey,
                        reference, "v3".equals(body.get("toolProtocol")) ? digest : null,
                        "v3".equals(body.get("toolProtocol"))
                                ? JsonCodec.requiredString(body, "publicationId", "execution request") : null)
                        : service.createExecution(harnessSessionId, runtimeSessionId, idempotencyKey, reference),
                record -> {
                    enrichSpanFromRecord(exchange, record);
                    return executionEnvelope(harnessSessionId, runtimeSessionId, record);
                });
    }

    private void readBatch(BrokerHttpExchange exchange) throws IOException {
        throw new RuntimeBrokerException(501, "runtime_broker_csi_removed",
                "CSI batch read is no longer supported", false);
    }

    private void execution(BrokerHttpExchange exchange, String suffix)
            throws IOException {
        if ("POST".equals(exchange.getRequestMethod()) && suffix.endsWith(":acknowledge")) {
            String executionCallId = pathId(suffix.substring(0, suffix.length() - ":acknowledge".length()));
            Map<String, Object> body = requestBody(exchange, "acknowledge request");
            requireProtocol(body);
            String requestId = JsonCodec.requiredString(body, "requestId", "acknowledge request");
            String harnessSessionId = JsonCodec.requiredString(body, "harnessSessionId", "acknowledge request");
            String runtimeSessionId = JsonCodec.requiredString(body, "runtimeSessionId", "acknowledge request");
            enrichSpan(exchange, harnessSessionId, runtimeSessionId, executionCallId, requestId, null, null, null);
            complete(exchange, service.acknowledgeExecution(harnessSessionId, runtimeSessionId, executionCallId,
                    requiredObject(body, "receipt", "acknowledge request")), result -> {
                        Map<String, Object> response = envelope(harnessSessionId, runtimeSessionId,
                                "executionCallId", executionCallId);
                        response.put("status", result);
                        response.put("acknowledged", true);
                        return response;
                    });
            return;
        }
        if ("POST".equals(exchange.getRequestMethod())
                && suffix.endsWith(":start")) {
            String executionCallId = pathId(suffix.substring(0, suffix.length() - ":start".length()));
            Map<String, Object> body = requestBody(exchange, "start request");
            requireProtocol(body);
            Set<String> fields = new LinkedHashSet<>(List.of("protocolVersion", "requestId",
                    "harnessSessionId", "runtimeSessionId"));
            if (body.containsKey("payloadJson")) {
                fields.add("payloadJson");
                // A publication grant travels only with a raw-tool payload.
                if (body.containsKey("publicationId")) {
                    fields.add("publicationId");
                }
                if (body.containsKey("publicationToken")) {
                    fields.add("publicationToken");
                }
            }
            if (!body.keySet().equals(fields)) {
                throw new RuntimeBrokerException(400, "runtime_broker_invalid_request",
                        "Start request fields are invalid.", false);
            }
            String requestId = JsonCodec.requiredString(body, "requestId", "start request");
            String harnessSessionId = JsonCodec.requiredString(body, "harnessSessionId", "start request");
            String runtimeSessionId = JsonCodec.requiredString(body, "runtimeSessionId", "start request");
            enrichSpan(exchange, harnessSessionId, runtimeSessionId, executionCallId, requestId, null, null, null);
            if (body.containsKey("payloadJson") && !(body.get("payloadJson") instanceof String)) {
                throw new RuntimeBrokerException(400, "runtime_payload_invalid", "payloadJson must be a string", false);
            }
            complete(exchange, (body.containsKey("payloadJson")
                            ? service.startExecution(harnessSessionId, runtimeSessionId, executionCallId,
                                    (String) body.get("payloadJson"),
                                    body.get("publicationId") instanceof String publicationId ? publicationId : null,
                                    body.get("publicationToken") instanceof String publicationToken
                                            ? publicationToken : null)
                            : service.startExecution(harnessSessionId, runtimeSessionId, executionCallId))
                    .thenComposeAsync(record -> observe(harnessSessionId, runtimeSessionId, record, false, false),
                            spanExecutor(exchange)),
                    observation -> {
                        enrichSpanFromRecord(exchange, observation.getRecord());
                        return observedExecutionEnvelope(harnessSessionId, runtimeSessionId, observation);
                    });
            return;
        }
        if ("POST".equals(exchange.getRequestMethod())
                && suffix.endsWith(":cancel")) {
            String executionCallId = pathId(suffix.substring(0,
                    suffix.length() - ":cancel".length()));
            Map<String, Object> body = requestBody(exchange,
                    "cancel request");
            requireProtocol(body);
            String requestId = JsonCodec.requiredString(body, "requestId", "cancel request");
            String harnessSessionId = JsonCodec.requiredString(body,
                    "harnessSessionId", "cancel request");
            String runtimeSessionId = JsonCodec.requiredString(body,
                    "runtimeSessionId", "cancel request");
            enrichSpan(exchange, harnessSessionId, runtimeSessionId, executionCallId, requestId, null, null, null);
            complete(exchange, service.cancelExecution(harnessSessionId, runtimeSessionId, executionCallId)
                    .thenComposeAsync(record -> observe(harnessSessionId, runtimeSessionId, record, false, false),
                            spanExecutor(exchange)),
                    observation -> {
                        enrichSpanFromRecord(exchange, observation.getRecord());
                        return observedExecutionEnvelope(harnessSessionId, runtimeSessionId, observation);
                    });
            return;
        }
        if ("POST".equals(exchange.getRequestMethod())
                && suffix.endsWith(":resolve")) {
            throw unsupported();
        }
        if ("GET".equals(exchange.getRequestMethod())
                && suffix.indexOf('/') < 0) {
            String executionCallId = pathId(suffix);
            Map<String, String> query = query(exchange.getRequestURI());
            String requestId = requireQuery(query, "requestId");
            String harnessSessionId = requireQuery(query, "harnessSessionId");
            String runtimeSessionId = requireQuery(query, "runtimeSessionId");
            enrichSpan(exchange, harnessSessionId, runtimeSessionId, executionCallId, requestId, null, null, null);
            if (query.containsKey("afterSeq")) {
                parseSequence(query.get("afterSeq"));
            }
            String reconcile = query.getOrDefault("reconcile", "false");
            if (!"true".equals(reconcile) && !"false".equals(reconcile)) {
                throw new RuntimeBrokerException(400, "runtime_broker_invalid_request",
                        "reconcile must be true or false.", false);
            }
            complete(exchange, service.getExecution(harnessSessionId, runtimeSessionId, executionCallId)
                    .thenComposeAsync(record -> observe(harnessSessionId, runtimeSessionId, record,
                            Boolean.parseBoolean(reconcile), true), spanExecutor(exchange)),
                    observation -> {
                        enrichSpanFromRecord(exchange, observation.getRecord());
                        Map<String, Object> response = observedExecutionEnvelope(harnessSessionId, runtimeSessionId, observation);
                        if (service.isResumable(observation.getRecord())) {
                            response.put("resumable", true);
                        }
                        return response;
                    });
            return;
        }
        throw notFound();
    }

    private CompletionStage<ExecutionReconciliation> observe(String harnessSessionId,
            String runtimeSessionId, ToolExecutionRecord record,
            boolean reconcile, boolean coolable) {
        // A lost dispatch is asked of the original Runtime when it can answer;
        // a tool v2 reference keeps its UNKNOWN unless reconciliation is requested.
        if (record.getState() != ToolExecutionRecord.State.UNKNOWN
                || (!reconcile && !record.observableAfterLoss())) {
            return CompletableFuture.completedFuture(new ExecutionReconciliation(record,
                    ExecutionReconciliation.Outcome.IN_FLIGHT, null));
        }
        // An explicit reconcile asks the Runtime every time, and a mutation's
        // own response never serves the cooldown cache; only pure polling
        // reuses a cooled answer.
        CompletionStage<ExecutionReconciliation> observation =
                reconcile || !coolable
                        ? service.reconcileExecution(harnessSessionId,
                                runtimeSessionId, record.getExecutionCallId())
                        : service.observeExecution(harnessSessionId,
                                runtimeSessionId, record.getExecutionCallId());
        if (reconcile) {
            return observation;
        }
        // The automatic ask is best-effort: when the original Runtime cannot be asked
        // or cannot answer, whatever the reason, the record's own UNKNOWN
        // stands rather than the error of the attempt.
        return observation.handle((reconciled, error) -> {
            if (error == null) {
                return reconciled;
            }
            Throwable cause = unwrap(error);
            if (cause instanceof Error) {
                throw new CompletionException(cause);
            }
            return new ExecutionReconciliation(record,
                    ExecutionReconciliation.Outcome.IN_FLIGHT, null);
        });
    }

    private static Map<String, Object> observedExecutionEnvelope(String harnessSessionId,
            String runtimeSessionId, ExecutionReconciliation observation) {
        ToolExecutionRecord record = observation.getRecord();
        String state = observation.getRuntimeState();
        // A provider call the worker still holds as prepared was never
        // started, and nothing dispatches it a second time: it stays UNKNOWN
        // for the caller, who would otherwise wait for it for ever.
        boolean neverStarted = "prepared".equals(state)
                && ProviderRuntimeProtocol.isReference(record.getReference());
        if (record.getState() == ToolExecutionRecord.State.UNKNOWN && !neverStarted
                && ("prepared".equals(state) || "executing".equals(state)
                    || "cancel_requested".equals(state))) {
            Map<String, Object> response = envelope(harnessSessionId, runtimeSessionId,
                    "executionCallId", record.getExecutionCallId());
            Map<String, Object> observedStatus = status(record);
            observedStatus.put("state", state);
            observedStatus.put("cancelRequested", record.isCancelRequested() || "cancel_requested".equals(state));
            response.put("status", observedStatus);
            return response;
        }
        return executionEnvelope(harnessSessionId, runtimeSessionId, record);
    }

    private void authorize(BrokerHttpExchange exchange) {
        String supplied = exchange.getRequestHeader("Authorization");
        if (!RuntimeBrokerAuthenticationFilter.authorized(authorization,
                supplied)) {
            throw new RuntimeBrokerException(401,
                    "runtime_broker_unauthorized",
                    "Runtime Broker authentication failed.", false);
        }
    }

    private static RuntimeBrokerException unsupported() {
        return new RuntimeBrokerException(501,
                "runtime_broker_operation_unsupported",
                "Operator resolution is not implemented.",
                false);
    }

    private static void requireProtocol(Map<String, Object> body) {
        if (!Long.valueOf(1L).equals(
                BrokerValues.exactLong(body.get("protocolVersion")))) {
            throw new RuntimeBrokerException(409,
                    "runtime_broker_protocol_conflict",
                    "Runtime Broker protocol version changed.", false);
        }
    }

    private static Map<String, Object> requiredObject(
            Map<String, Object> body, String field, String context) {
        Object value = body.get(field);
        if (!(value instanceof Map)) {
            throw new RuntimeBrokerException(400,
                    "runtime_broker_invalid_request",
                    context + "." + field + " must be an object.", false);
        }
        @SuppressWarnings("unchecked")
        Map<String, Object> object = (Map<String, Object>) value;
        return object;
    }

    private static Map<String, Object> requestBody(BrokerHttpExchange exchange,
            String context) throws IOException {
        return requestBody(exchange, context, false);
    }

    private static Map<String, Object> requestBody(BrokerHttpExchange exchange,
            String context, boolean strict) throws IOException {
        String rawLength = exchange.getRequestHeader(
                "Content-Length");
        if (rawLength != null) {
            int contentLength;
            try {
                contentLength = Integer.parseInt(rawLength);
            } catch (NumberFormatException exception) {
                throw new RuntimeBrokerException(400,
                        "runtime_broker_invalid_request",
                        "Content-Length is invalid.", false);
            }
            if (contentLength < 0 || contentLength > MAXIMUM_REQUEST_BYTES) {
                throw tooLarge();
            }
        }
        byte[] bytes;
        try (InputStream input = exchange.getRequestBody()) {
            bytes = input.readNBytes(MAXIMUM_REQUEST_BYTES + 1);
        }
        if (bytes.length > MAXIMUM_REQUEST_BYTES) {
            throw tooLarge();
        }
        Map<String, Object> body = JsonCodec.parseObject(bytes, context);
        if (strict && (!"execution request".equals(context)
                || body.containsKey("inputBytesBase64") || body.containsKey("toolDefinitionBytesBase64"))) {
            try {
                ManagedCheckpointHistory.readObject(bytes);
            } catch (RuntimeException invalid) {
                throw new RuntimeBrokerException(400, "runtime_broker_invalid_request", "Execution JSON is invalid", false);
            }
        }
        return body;
    }

    private static RuntimeBrokerException tooLarge() {
        return new RuntimeBrokerException(413,
                "runtime_broker_request_too_large",
                "Runtime Broker request exceeded its limit.", false);
    }

    private static RuntimeBrokerException notFound() {
        return new RuntimeBrokerException(404,
                "runtime_broker_route_not_found",
                "Runtime Broker route was not found.", false);
    }

    private static String pathId(String raw) {
        String decoded = URLDecoder.decode(raw, StandardCharsets.UTF_8);
        if (decoded.indexOf('/') >= 0) {
            throw notFound();
        }
        return BrokerValues.requireId(decoded, "path id");
    }

    private static Map<String, String> query(URI uri) {
        Map<String, String> result = new LinkedHashMap<>();
        String raw = uri.getRawQuery();
        if (raw == null || raw.isEmpty()) {
            return result;
        }
        for (String pair : raw.split("&", -1)) {
            int separator = pair.indexOf('=');
            String key = URLDecoder.decode(separator < 0 ? pair
                    : pair.substring(0, separator), StandardCharsets.UTF_8);
            String value = URLDecoder.decode(separator < 0 ? ""
                    : pair.substring(separator + 1), StandardCharsets.UTF_8);
            if (result.putIfAbsent(key, value) != null) {
                throw new RuntimeBrokerException(400,
                        "runtime_broker_invalid_request",
                        "Runtime Broker query contains duplicate fields.",
                        false);
            }
        }
        return result;
    }

    private static String requireQuery(Map<String, String> query,
            String field) {
        String value = query.get(field);
        try {
            return BrokerValues.requireId(value, field);
        } catch (IllegalArgumentException exception) {
            throw new RuntimeBrokerException(400,
                    "runtime_broker_invalid_request",
                    "Runtime Broker query is incomplete.", false);
        }
    }

    private static long parseSequence(String raw) {
        try {
            long value = Long.parseLong(raw);
            if (value < 0) {
                throw new NumberFormatException();
            }
            return value;
        } catch (NumberFormatException exception) {
            throw new RuntimeBrokerException(400,
                    "runtime_broker_invalid_request",
                    "afterSeq must be a non-negative integer.", false);
        }
    }

    private static Map<String, Object> envelope(String harnessSessionId,
            String runtimeSessionId, String field, Object value) {
        Map<String, Object> response = new LinkedHashMap<>();
        response.put("protocolVersion", 1);
        response.put("harnessSessionId", harnessSessionId);
        response.put("runtimeSessionId", runtimeSessionId);
        response.put(field, value);
        return response;
    }

    private static Map<String, Object> executionEnvelope(
            String harnessSessionId, String runtimeSessionId,
            ToolExecutionRecord record) {
        if (record.getState() == ToolExecutionRecord.State.ABANDONED) {
            throw new RuntimeBrokerException(409, "runtime_broker_execution_unknown",
                    "Runtime execution outcome is permanently unknown.", false, null,
                    Map.of("terminal", true, "reason", record.getAbandonmentReason(),
                            "executionCallId", record.getExecutionCallId()));
        }
        if (record.getState() == ToolExecutionRecord.State.UNKNOWN) {
            throw new RuntimeBrokerException(409,
                    "runtime_broker_execution_unknown",
                    "Runtime execution outcome is unknown.", false);
        }
        Map<String, Object> response = envelope(harnessSessionId,
                runtimeSessionId, "executionCallId",
                record.getExecutionCallId());
        response.put("status", status(record));
        response.put("runtimeBindingId", record.getBindingId());
        response.put("bindingGeneration", Long.toString(record.getRuntimeGeneration()));
        return response;
    }

    private static Map<String, Object> status(ToolExecutionRecord record) {
        Map<String, Object> status = new LinkedHashMap<>();
        status.put("state", wireState(record.getState()));
        status.put("cancelRequested", record.isCancelRequested());
        status.put("lastSeq", record.getLastSequence());
        boolean gap = record.getLastSequence() > 0;
        status.put("firstAvailableSeq", gap ? record.getLastSequence() : 0L);
        status.put("progressGap", gap);
        status.put("progress", List.of());
        if (record.isSettled()) {
            status.put("result", record.resultForWire());
        }
        return status;
    }

    // Package-private for the H0c contract test, which pins this mapping to
    // the wire statuses the Harness replays.
    static String wireState(ToolExecutionRecord.State state) {
        switch (state) {
            case PREPARED:
                return "prepared";
            case CANCEL_REQUESTED:
                return "cancel_requested";
            case SETTLED:
                return "settled";
            case DISPATCHING:
            case EXECUTING:
            case UNKNOWN:
            default:
                return "executing";
        }
    }

    private static <T> void complete(BrokerHttpExchange exchange,
            CompletionStage<T> operation,
            Function<T, Map<String, Object>> response) {
        operation.whenComplete((value, error) -> {
            if (error != null) {
                sendError(exchange, error);
                return;
            }
            try {
                sendJson(exchange, 200, response.apply(value));
            } catch (Throwable failure) {
                sendError(exchange, failure);
            }
        });
    }

    private static void sendError(BrokerHttpExchange exchange, Throwable error) {
        Throwable actual = unwrap(error);
        RuntimeBrokerException failure;
        if (actual instanceof RuntimeBrokerException brokerFailure) {
            failure = brokerFailure;
        } else if (actual instanceof ManagedAgentException managedFailure
                && managedFailure.getStatus() == 503
                && "tenant_guard_contended".equals(managedFailure.getCode())) {
            String message = managedFailure.getMessage();
            failure = new RuntimeBrokerException(503,
                    "tenant_guard_contended",
                    StringUtils.isBlank(message)
                            ? "Tenant guard is contended; retry." : message,
                    true, managedFailure, managedFailure.getDetails());
        } else if (actual instanceof RejectedExecutionException) {
            failure = new RuntimeBrokerException(503,
                    "runtime_broker_overloaded",
                    "Runtime Broker request capacity is exhausted.", true);
        } else if (actual instanceof IllegalArgumentException) {
            failure = new RuntimeBrokerException(400,
                    "runtime_broker_invalid_request",
                    "Runtime Broker request is invalid.", false);
        } else if (actual instanceof IllegalStateException
                && "Runtime Broker is closed".equals(actual.getMessage())) {
            failure = new RuntimeBrokerException(503,
                    "runtime_broker_closed",
                    "Runtime Broker is closed.", false);
        } else {
            if (exchange instanceof TracedExchange traced) {
                try (var ignored = traced.makeCurrent()) {
                    System.getLogger(RuntimeBrokerHttpProtocol.class.getName()).log(
                            System.Logger.Level.ERROR, "Unexpected Runtime Broker operation failure.", actual);
                }
            } else {
                System.getLogger(RuntimeBrokerHttpProtocol.class.getName()).log(
                        System.Logger.Level.ERROR, "Unexpected Runtime Broker operation failure.", actual);
            }
            failure = new RuntimeBrokerException(500,
                    "runtime_broker_internal_error",
                    "Runtime Broker operation failed.", false);
        }
        if (exchange instanceof TracedExchange traced) {
            traced.recordFailure(failure, actual);
        }
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("error", failure.getMessage());
        body.put("code", failure.getCode());
        body.put("retryable", failure.isRetryable());
        if (!failure.getDetails().isEmpty()) {
            body.put("details", failure.getDetails());
        }
        try {
            sendJson(exchange, failure.getStatusCode(), body);
        } catch (IOException ignored) {
            exchange.close();
        }
    }

    private static Throwable unwrap(Throwable error) {
        Throwable current = error;
        while (current instanceof CompletionException
                && current.getCause() != null) {
            current = current.getCause();
        }
        return current;
    }

    private static void sendJson(BrokerHttpExchange exchange, int status,
            Map<String, Object> body) throws IOException {
        byte[] bytes = JsonCodec.encode(body);
        try {
            exchange.setResponseHeader("Content-Type",
                    "application/json; charset=utf-8");
            exchange.sendResponseHeaders(status, bytes.length);
            try (OutputStream output = exchange.getResponseBody()) {
                output.write(bytes);
            }
        } finally {
            exchange.close();
        }
    }

    static String spanName(String method, String route) {
        return "POST".equals(method) && EXECUTION_ROUTES.contains(route)
                ? "managed_agent.runtime.tool_execute"
                : "managed_agent.runtime.broker_request";
    }

    /** A malformed URI only loses its route label here; handle() authorizes and answers the request. */
    private static String requestRoute(BrokerHttpExchange exchange) {
        try {
            return classifyRoute(exchange.getRequestURI().getRawPath());
        } catch (IllegalArgumentException malformed) {
            return classifyRoute(null);
        }
    }

    static String classifyRoute(String rawPath) {
        if (rawPath == null || !rawPath.startsWith(ROUTE_PREFIX)) {
            return ROUTE_PREFIX + "/*";
        }
        String relative = rawPath.substring(ROUTE_PREFIX.length());
        if ("/executions".equals(relative)
                || "/executions:prepare".equals(relative)
                || "/executions:read-batch".equals(relative)
                || "/tool-sessions:acquire".equals(relative)
                || "/tool-sessions:active-holds".equals(relative)
                || "/runtimes:warm".equals(relative)
                || "/runtimes:capabilities".equals(relative)
                || "/runtimes:authorize-lifecycle".equals(relative)
                || "/runtimes:confirm-child-dispatch".equals(relative)) {
            return ROUTE_PREFIX + relative;
        }
        if (relative.startsWith("/executions/")) {
            String suffix = relative.substring("/executions/".length());
            if (suffix.endsWith(":start")) {
                return ROUTE_PREFIX + "/executions/{id}:start";
            }
            if (suffix.endsWith(":cancel")) {
                return ROUTE_PREFIX + "/executions/{id}:cancel";
            }
            if (suffix.endsWith(":acknowledge")) {
                return ROUTE_PREFIX + "/executions/{id}:acknowledge";
            }
            if (suffix.endsWith(":resolve")) {
                return ROUTE_PREFIX + "/executions/{id}:resolve";
            }
            return ROUTE_PREFIX + "/executions/{id}";
        }
        if (relative.startsWith("/tool-sessions/")) {
            String suffix = relative.substring("/tool-sessions/".length());
            if (suffix.endsWith(":publisher")) {
                return ROUTE_PREFIX + "/tool-sessions/{id}:publisher";
            }
            if (suffix.endsWith("/publisher/detach")) {
                return ROUTE_PREFIX + "/tool-sessions/{id}/publisher/detach";
            }
            if (suffix.endsWith("/control")) {
                return ROUTE_PREFIX + "/tool-sessions/{id}/control";
            }
            if (suffix.endsWith(":drain")) {
                return ROUTE_PREFIX + "/tool-sessions/{id}:drain";
            }
            if (suffix.endsWith(":release-mount")) {
                return ROUTE_PREFIX + "/tool-sessions/{id}:release-mount";
            }
            if (suffix.endsWith(":release")) {
                return ROUTE_PREFIX + "/tool-sessions/{id}:release";
            }
            return ROUTE_PREFIX + "/tool-sessions/{id}";
        }
        if (relative.startsWith("/harness-sessions/")) {
            if (relative.endsWith("/extensions/control")) {
                return ROUTE_PREFIX + "/harness-sessions/{id}/extensions/control";
            }
            if (relative.endsWith("/staged-deliveries/list")) {
                return ROUTE_PREFIX + "/harness-sessions/{id}/staged-deliveries/list";
            }
            if (relative.endsWith("/staged-deliveries/acknowledge")) {
                return ROUTE_PREFIX + "/harness-sessions/{id}/staged-deliveries/acknowledge";
            }
            if (relative.endsWith("/mcp-definitions")) {
                return ROUTE_PREFIX + "/harness-sessions/{id}/mcp-definitions";
            }
            if (relative.contains("/executions/")) {
                return ROUTE_PREFIX + "/harness-sessions/{id}/executions/{id}";
            }
        }
        return ROUTE_PREFIX + "/*";
    }

    private static java.util.concurrent.Executor spanExecutor(BrokerHttpExchange exchange) {
        if (exchange instanceof TracedExchange traced) {
            return task -> {
                try (var ignored = traced.makeCurrent()) {
                    task.run();
                }
            };
        }
        return Runnable::run;
    }

    private static void enrichSpan(
            BrokerHttpExchange exchange,
            String harnessSessionId,
            String runtimeSessionId,
            String executionCallId,
            String requestId,
            String turnId,
            String toolCallId,
            Map<String, Object> reference) {
        if (!(exchange instanceof TracedExchange traced)) {
            return;
        }
        traced.setAttribute("session.id", harnessSessionId);
        traced.setAttribute("managed_agent.runtime.session_id", runtimeSessionId);
        traced.setAttribute("managed_agent.execution_call_id", executionCallId);
        traced.setAttribute("managed_agent.request_id", requestId);
        traced.setAttribute("managed_agent.turn_id", turnId);
        traced.setAttribute("tool.call_id", toolCallId);
        if (reference != null) {
            Object toolName = reference.get("toolName");
            if (!(toolName instanceof String name) || name.isBlank()) {
                toolName = reference.get("name");
            }
            if (toolName instanceof String name && !name.isBlank()) {
                String trimmed = name.trim();
                traced.setAttribute("gen_ai.tool.name",
                        trimmed.length() > 128 ? trimmed.substring(0, 128) : trimmed);
            }
        }
    }

    private static void enrichSpanFromRecord(BrokerHttpExchange exchange, ToolExecutionRecord record) {
        if (!(exchange instanceof TracedExchange traced) || record == null) {
            return;
        }
        traced.setAttribute("managed_agent.execution_call_id", record.getExecutionCallId());
        traced.setAttribute("managed_agent.runtime.binding_id", record.getBindingId());
        traced.setAttribute("managed_agent.runtime.generation", record.getRuntimeGeneration());
    }

    private static final class TracedExchange implements BrokerHttpExchange {
        private final BrokerHttpExchange delegate;
        private final ManagedTracer.SpanHandle span;
        private final ConcurrentHashMap<BrokerHttpExchange, TracedExchange> activeExchanges;
        private final AtomicBoolean ended = new AtomicBoolean();

        private TracedExchange(
                BrokerHttpExchange delegate,
                ManagedTracer.SpanHandle span,
                ConcurrentHashMap<BrokerHttpExchange, TracedExchange> activeExchanges) {
            this.delegate = delegate;
            this.span = span;
            this.activeExchanges = activeExchanges;
        }

        ManagedTracer.Scope makeCurrent() {
            return ended.get() ? () -> {} : span.makeCurrent();
        }

        void setAttribute(String key, String value) {
            if (!ended.get() && value != null && !value.isBlank()) {
                span.setAttribute(key, value);
            }
        }

        void setAttribute(String key, long value) {
            if (!ended.get()) {
                span.setAttribute(key, value);
            }
        }

        void recordFailure(RuntimeBrokerException failure, Throwable actual) {
            if (!ended.get()) {
                if (failure != null && failure.getCode() != null && !failure.getCode().isBlank()) {
                    span.setAttribute("managed_agent.error_code", failure.getCode());
                }
                if (failure != null && failure.getStatusCode() >= 500) {
                    span.recordSafeError(actual != null ? actual : failure);
                    if (failure.getCode() != null && !failure.getCode().isBlank()) {
                        span.setAttribute("managed_agent.error_code", failure.getCode());
                    }
                }
            }
        }

        @Override
        public URI getRequestURI() {
            return delegate.getRequestURI();
        }

        @Override
        public String getRequestMethod() {
            return delegate.getRequestMethod();
        }

        @Override
        public String getRequestHeader(String name) {
            return delegate.getRequestHeader(name);
        }

        @Override
        public void setResponseHeader(String name, String value) {
            delegate.setResponseHeader(name, value);
        }

        @Override
        public InputStream getRequestBody() throws IOException {
            return delegate.getRequestBody();
        }

        @Override
        public OutputStream getResponseBody() throws IOException {
            return delegate.getResponseBody();
        }

        @Override
        public void sendResponseHeaders(int status, long contentLength) throws IOException {
            if (!ended.get()) {
                span.setAttribute("http.response.status_code", (long) status);
            }
            delegate.sendResponseHeaders(status, contentLength);
        }

        @Override
        public void close() {
            activeExchanges.remove(delegate, this);
            if (ended.compareAndSet(false, true)) {
                span.end();
            }
            delegate.close();
        }
    }
}
