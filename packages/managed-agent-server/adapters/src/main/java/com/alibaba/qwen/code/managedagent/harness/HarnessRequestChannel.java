package com.alibaba.qwen.code.managedagent.harness;

import com.alibaba.qwen.code.managedagent.contracts.harness.HolderRequestCredentials;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedMetrics;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TraceContext;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TurnPhaseTimingCollector;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Holder;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Placement;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Exchange;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Outcome;

import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLParameters;
import javax.net.ssl.SSLSession;

import java.io.IOException;
import java.net.Authenticator;
import java.net.CookieHandler;
import java.net.ProxySelector;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpHeaders;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.net.http.HttpTimeoutException;
import java.nio.ByteBuffer;
import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executor;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Flow;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.BooleanSupplier;
import java.util.function.Supplier;
import java.util.regex.Pattern;

/**
 * The SDK transport for one pull holder process: each exchange becomes a request item in SQL, which the holder
 * receives in its own work poll and answers on the reply route. An exchange is queued on the Session its path
 * names; one whose path names none, such as capability negotiation or a create, is queued on the Session of the
 * call that makes it.
 */
final class HarnessRequestChannel extends HttpClient {
    // A negotiation also ends when a poll records the holder's document, which no tick reads.
    private static final long NEGOTIATION_RECHECK_NANOS = TimeUnit.MILLISECONDS.toNanos(100);
    private static final Duration DEFAULT_TIMEOUT = Duration.ofSeconds(30);
    private static final Pattern SESSION_PATH = Pattern.compile("^/session/([^/]+)(?:/.*)?$");
    private static final String CAPABILITIES = "/capabilities";
    private static final List<RouteTemplate> ROUTE_TEMPLATES = List.of(
            "/capabilities",
            "/session",
            "/side-queries",
            "/side-queries/:id/status",
            "/side-queries/:id/cancel",
            "/internal/hosted-harness/v1/instance",
            "/internal/hosted-harness/v1/instance:drain",
            "/internal/hosted-harness/v1/managed-packages/prepare",
            "/internal/hosted-harness/v1/managed-packages/inspect",
            "/internal/hosted-harness/v1/managed-packages/preview",
            "/internal/hosted-harness/v1/managed-packages/:id/archive",
            "/internal/hosted-harness/v1/managed-packages/:id",
            "/session/:id",
            "/session/:id/load",
            "/session/:id/prompt",
            "/session/:id/cancel",
            "/session/:id/user-messages:send-now",
            "/session/:id/status",
            "/session/:id/events/push",
            "/session/:id/transcript",
            "/session/:id/lifecycle",
            "/session/:id/detach",
            "/session/:id/title",
            "/session/:id/heartbeat",
            "/session/:id/ownership:release",
            "/session/:id/managed-runtime/continue",
            "/session/:id/managed-runtime/cancel",
            "/session/:id/recovery/recheck",
            "/session/:id/actions/:requestId/resolve",
            "/session/:id/client-files",
            "/session/:id/context/compress",
            "/session/:id/context/compressions/:operationId",
            "/session/:id/automations/operations",
            "/session/:id/children/operations",
            "/session/:id/messages/operations",
            "/session/:id/channels/operations",
            "/session/:id/hooks/operations",
            "/session/:id/hooks/operations/:operationId",
            "/session/:id/hooks/operations/:operationId/cancel",
            "/session/:id/hooks/registrations",
            "/session/:id/mcp/management",
            "/session/:id/mcp/management/operations/:operationId",
            "/session/:id/mcp-catalog",
            "/session/:id/mcp/configurations",
            "/session/:id/mcp/operations",
            "/session/:id/mcp/operations/:operationId",
            "/session/:id/mcp/operations/:operationId/cancel",
            "/session/:id/extensions/management",
            "/session/:id/extensions/management/operations/:operationId",
            "/session/:id/extensions/management/operations/:operationId/continue",
            "/session/:id/extensions/management/operations/:operationId/recover-previous",
            "/session/:id/extensions/skills/candidates",
            "/session/:id/extensions/skills/snapshot",
            "/session/:id/extensions/skills/archives/:preparationId",
            "/session/:id/files/history",
            "/session/:id/files/rewind")
            .stream().map(RouteTemplate::of).toList();
    private static final String ATTR_ENQUEUE_MS = "managed_agent.harness.exchange.enqueue_ms";
    private static final String ATTR_QUEUE_WAIT_MS = "managed_agent.harness.exchange.queue_wait_ms";
    private static final String ATTR_EXECUTION_MS = "managed_agent.harness.exchange.execution_ms";
    private static final String ATTR_QUEUE_OUTCOME = "managed_agent.harness.exchange.queue_outcome";
    private static final String ATTR_EXECUTION_OUTCOME = "managed_agent.harness.exchange.execution_outcome";
    private static final BooleanSupplier UNLEASED = () -> false;
    // The headers the Harness routes read; the holder supplies its own credential.
    private static final Set<String> HEADERS = Set.of("accept", "accept-encoding", "content-type",
            "x-qwen-harness-protocol-version", "x-qwen-harness-boot-id", "x-qwen-client-id",
            TraceContext.TRACEPARENT, TraceContext.TRACESTATE);

    private final String instanceId;
    private final String bootId;
    private final HarnessPlacementStore placements;
    private final HarnessRequestStore requests;
    private final HolderWaits waits;
    private final Runnable queued;
    private final Supplier<byte[]> capabilities;
    private final ManagedTracer tracer;
    private final ManagedMetrics metrics;
    private final ExecutorService waiters = Executors.newThreadPerTaskExecutor(
            Thread.ofVirtual().name("managed-harness-request-channel-", 0).factory());
    private final ThreadLocal<String> session = new ThreadLocal<>();
    private final ThreadLocal<Long> deadline = new ThreadLocal<>();
    private final ThreadLocal<BooleanSupplier> lease = ThreadLocal.withInitial(() -> UNLEASED);

    HarnessRequestChannel(String instanceId, String bootId, HarnessPlacementStore placements,
            HarnessRequestStore requests, HolderWaits waits, Runnable queued, Supplier<byte[]> capabilities) {
        this(instanceId, bootId, placements, requests, waits, queued, capabilities,
                ManagedTracer.NOOP, ManagedMetrics.NOOP);
    }

    HarnessRequestChannel(String instanceId, String bootId, HarnessPlacementStore placements,
            HarnessRequestStore requests, HolderWaits waits, Runnable queued, Supplier<byte[]> capabilities,
            ManagedTracer tracer) {
        this(instanceId, bootId, placements, requests, waits, queued, capabilities, tracer, ManagedMetrics.NOOP);
    }

    HarnessRequestChannel(String instanceId, String bootId, HarnessPlacementStore placements,
            HarnessRequestStore requests, HolderWaits waits, Runnable queued, Supplier<byte[]> capabilities,
            ManagedTracer tracer, ManagedMetrics metrics) {
        this.instanceId = instanceId;
        this.bootId = bootId;
        this.placements = placements;
        this.requests = requests;
        this.waits = waits;
        this.queued = queued;
        this.capabilities = capabilities;
        this.tracer = tracer == null ? ManagedTracer.NOOP : tracer;
        this.metrics = metrics == null ? ManagedMetrics.NOOP : metrics;
    }

    /** Runs an action whose exchanges without a Session in their path are queued on this Session. */
    <T> T forSession(String sessionId, Supplier<T> action) {
        String previous = session.get();
        session.set(sessionId);
        try {
            return action.get();
        } finally {
            if (previous == null) {
                session.remove();
            } else {
                session.set(previous);
            }
        }
    }

    <T> T beforeDeadline(long deadlineNanos, Supplier<T> action) {
        deadline.set(deadlineNanos);
        try {
            return action.get();
        } finally {
            deadline.remove();
        }
    }

    /** Runs an action whose exchanges keep waiting for the holder's poll for as long as {@code leased} holds. */
    <T> T whileLeased(BooleanSupplier leased, Supplier<T> action) {
        lease.set(leased);
        try {
            return action.get();
        } finally {
            lease.remove();
        }
    }

    @Override
    public <T> HttpResponse<T> send(HttpRequest request, HttpResponse.BodyHandler<T> handler)
            throws IOException, InterruptedException {
        return exchange(request, handler, session.get(), deadline.get(), lease.get());
    }

    @Override
    public <T> CompletableFuture<HttpResponse<T>> sendAsync(HttpRequest request,
            HttpResponse.BodyHandler<T> handler) {
        String context = session.get();
        Long deadlineNanos = deadline.get();
        BooleanSupplier leased = lease.get();
        Supplier<HttpResponse<T>> task = () -> {
            try {
                return exchange(request, handler, context, deadlineNanos, leased);
            } catch (IOException | InterruptedException failure) {
                throw new CompletionException(failure);
            }
        };
        return CompletableFuture.supplyAsync(tracer.wrap(task), waiters);
    }

    @Override
    public <T> CompletableFuture<HttpResponse<T>> sendAsync(HttpRequest request,
            HttpResponse.BodyHandler<T> handler, HttpResponse.PushPromiseHandler<T> pushPromises) {
        return sendAsync(request, handler);
    }

    @Override
    public void close() {
        waiters.shutdownNow();
    }

    private <T> HttpResponse<T> exchange(HttpRequest request, HttpResponse.BodyHandler<T> handler, String context,
            Long deadlineNanos, BooleanSupplier leased) throws IOException, InterruptedException {
        if (request.headers().allValues("Accept").stream().anyMatch(value -> value.contains("text/event-stream"))) {
            throw new IOException("The holder channel carries no streaming exchange");
        }
        boolean negotiation = "GET".equals(request.method()) && CAPABILITIES.equals(request.uri().getPath());
        byte[] polled = negotiation ? capabilities.get() : null;
        if (polled != null) {
            // The holder sent this document in a recent poll; no request item has to reach it first.
            return response(request, new HarnessRequestStore.Reply(200,
                    Map.of("content-type", "application/json"), polled), handler);
        }
        var path = SESSION_PATH.matcher(request.uri().getPath());
        String sessionId = path.matches() ? path.group(1) : context;
        if (sessionId == null) {
            throw new IOException("The holder channel carries only Session exchanges");
        }
        Placement placement = placements.placementOf(instanceId, bootId, sessionId);
        if (placement == null) {
            throw changed();
        }
        Map<String, String> headers = new LinkedHashMap<>();
        request.headers().map().forEach((name, values) -> {
            String lower = name.toLowerCase(Locale.ROOT);
            if (HEADERS.contains(lower) && !values.isEmpty()) {
                headers.put(name, values.getFirst());
            }
        });
        String rawPath = request.uri().getRawPath();
        String query = request.uri().getRawQuery();
        String canonicalRoute = canonicalHarnessRoute(rawPath);
        boolean turnStart = "POST".equals(request.method())
                && rawPath.startsWith("/session/") && rawPath.endsWith("/prompt");
        try (var span = tracer.spanBuilder("managed_agent.harness.exchange")
                .kind(ManagedTracer.SpanKind.CLIENT)
                .attribute("http.request.method", request.method())
                .attribute("http.route", canonicalRoute)
                .attribute("session.id", sessionId)
                .attribute("managed_agent.tenant_id", placement.tenantId())
                .attribute("managed_agent.placement_epoch", placement.epoch())
                .attribute("managed_agent.harness.instance_id", instanceId)
                .attribute("managed_agent.harness.boot_id", bootId)
                .attribute("managed_agent.harness.turn_start", turnStart)
                .start()) {
            try {
                span.traceContext().ifPresent(trace -> {
                    headers.keySet().removeIf(key -> TraceContext.TRACEPARENT.equalsIgnoreCase(key)
                            || TraceContext.TRACESTATE.equalsIgnoreCase(key));
                    tracer.inject(trace, headers::put);
                });
                var exchange = new Exchange(request.method(), rawPath + (query == null ? "" : "?" + query),
                        headers, HolderRequestCredentials.strip(rawPath, body(request)));
                Duration timeout = request.timeout().orElse(DEFAULT_TIMEOUT);
                if (deadlineNanos != null) {
                    long remaining = TimeUnit.NANOSECONDS.toMillis(deadlineNanos - System.nanoTime());
                    if (remaining <= 0) {
                        var timeoutError = new HttpTimeoutException("The Turn's dispatch deadline has passed");
                        span.setAttribute("managed_agent.outcome", "dispatch_deadline");
                        span.recordSafeError(timeoutError);
                        throw timeoutError;
                    }
                    timeout = Duration.ofMillis(Math.min(timeout.toMillis(), remaining));
                }
                String requestId = UUID.randomUUID().toString();
                span.setAttribute("managed_agent.request_id", requestId);
                long enqueuedAt = System.nanoTime();
                long[] observedDeliveredAt = {-1L};
                try {
                    requests.enqueue(placement, requestId, exchange, timeout.toMillis());
                } finally {
                    span.setAttribute(ATTR_ENQUEUE_MS, toMillis(System.nanoTime() - enqueuedAt));
                }
                queued.run();
                Wait wait;
                try {
                    wait = await(placement, requestId, timeout, negotiation, deadlineNanos, leased,
                            observedDeliveredAt);
                } catch (InterruptedException interrupted) {
                    long finishedAt = System.nanoTime();
                    if (observedDeliveredAt[0] >= 0) {
                        long queueWaitNanos = Math.max(0L, observedDeliveredAt[0] - enqueuedAt);
                        long executionNanos = Math.max(0L, finishedAt - observedDeliveredAt[0]);
                        metrics.recordHarnessExchangeQueueWait(canonicalRoute, "delivered", queueWaitNanos);
                        metrics.recordHarnessExchangeExecution(canonicalRoute, "interrupted", executionNanos);
                        span.setAttribute(ATTR_QUEUE_OUTCOME, "delivered");
                        span.setAttribute(ATTR_QUEUE_WAIT_MS, toMillis(queueWaitNanos));
                        span.setAttribute(ATTR_EXECUTION_OUTCOME, "interrupted");
                        span.setAttribute(ATTR_EXECUTION_MS, toMillis(executionNanos));
                    } else {
                        long queueWaitNanos = Math.max(0L, finishedAt - enqueuedAt);
                        metrics.recordHarnessExchangeQueueWait(canonicalRoute, "interrupted", queueWaitNanos);
                        span.setAttribute(ATTR_QUEUE_OUTCOME, "interrupted");
                        span.setAttribute(ATTR_QUEUE_WAIT_MS, toMillis(queueWaitNanos));
                    }
                    span.setAttribute("managed_agent.outcome", "interrupted");
                    span.recordSafeError(interrupted);
                    throw interrupted;
                }
                long finishedAt = System.nanoTime();
                if (wait.document() != null) {
                    long queueWaitNanos = Math.max(0L, finishedAt - enqueuedAt);
                    metrics.recordHarnessExchangeQueueWait(canonicalRoute, "negotiated", queueWaitNanos);
                    span.setAttribute(ATTR_QUEUE_OUTCOME, "negotiated");
                    span.setAttribute(ATTR_QUEUE_WAIT_MS, toMillis(queueWaitNanos));
                    span.setAttribute("http.response.status_code", 200);
                    span.setAttribute("managed_agent.outcome", "negotiated");
                    return response(request, new HarnessRequestStore.Reply(200,
                            Map.of("content-type", "application/json"), wait.document()), handler);
                }
                span.setAttribute("managed_agent.harness.delivered", wait.outcome().delivered());
                if (wait.outcome().state() == HarnessRequestStore.State.ANSWERED) {
                    int status = wait.outcome().reply().status();
                    String execOutcome = status >= 500 ? "server_error" : (status >= 400 ? "client_error" : "ok");
                    recordExchangeDurations(span, canonicalRoute, wait.outcome(), "delivered", execOutcome,
                            enqueuedAt, observedDeliveredAt[0], finishedAt);
                    span.setAttribute("http.response.status_code", status);
                    span.setAttribute("managed_agent.outcome", execOutcome);
                    if (status >= 500) {
                        String code = "harness_http_" + status;
                        span.setAttribute("managed_agent.error_code", code);
                        span.setError(code, null);
                    }
                    return response(request, wait.outcome().reply(), handler);
                }
                if (!wait.timedOut() && !wait.outcome().delivered()) {
                    // A takeover expired it before any poll received it, so it never ran.
                    recordExchangeDurations(span, canonicalRoute, wait.outcome(), "holder_changed", null,
                            enqueuedAt, observedDeliveredAt[0], finishedAt);
                    span.setAttribute("managed_agent.outcome", "holder_changed");
                    var changed = changed();
                    span.recordSafeError(changed);
                    throw changed;
                }
                String failOutcome = wait.holderLost() ? "holder_changed"
                        : (wait.timedOut() ? "timed_out" : "expired");
                span.setAttribute("managed_agent.outcome", failOutcome);
                if (wait.outcome() == GONE && observedDeliveredAt[0] < 0) {
                    long queueWaitNanos = Math.max(0L, finishedAt - enqueuedAt);
                    metrics.recordHarnessExchangeQueueWait(canonicalRoute, failOutcome, queueWaitNanos);
                    span.setAttribute(ATTR_QUEUE_OUTCOME, failOutcome);
                    long queueWaitMillis = toMillis(queueWaitNanos);
                    span.setAttribute(ATTR_QUEUE_WAIT_MS, queueWaitMillis);
                    TurnPhaseTimingCollector.recordHarnessExchange(queueWaitMillis, null);
                } else if (wait.outcome().delivered()) {
                    recordExchangeDurations(span, canonicalRoute, wait.outcome(), "delivered", failOutcome,
                            enqueuedAt, observedDeliveredAt[0], finishedAt);
                } else {
                    recordExchangeDurations(span, canonicalRoute, wait.outcome(), failOutcome, null,
                            enqueuedAt, observedDeliveredAt[0], finishedAt);
                }
                var unknown = new HttpTimeoutException("The holder answered no reply; its outcome is unknown");
                span.recordSafeError(unknown);
                throw unknown;
            } catch (IOException | RuntimeException error) {
                span.recordSafeError(error);
                throw error;
            }
        }
    }

    private void recordExchangeDurations(ManagedTracer.SpanHandle span, String route, Outcome outcome,
            String queueOutcome, String executionOutcome, long enqueuedAt, long observedDeliveredAt, long finishedAt) {
        span.setAttribute(ATTR_QUEUE_OUTCOME, queueOutcome);
        Long recordedQueueWaitMs = null;
        if (outcome.queueWaitMillis() != null) {
            long queueWaitMillis = Math.max(0L, outcome.queueWaitMillis());
            metrics.recordHarnessExchangeQueueWait(route, queueOutcome, TimeUnit.MILLISECONDS.toNanos(queueWaitMillis));
            span.setAttribute(ATTR_QUEUE_WAIT_MS, queueWaitMillis);
            recordedQueueWaitMs = queueWaitMillis;
        } else if (observedDeliveredAt >= 0) {
            long queueWaitNanos = Math.max(0L, observedDeliveredAt - enqueuedAt);
            metrics.recordHarnessExchangeQueueWait(route, queueOutcome, queueWaitNanos);
            long queueWaitMillis = toMillis(queueWaitNanos);
            span.setAttribute(ATTR_QUEUE_WAIT_MS, queueWaitMillis);
            recordedQueueWaitMs = queueWaitMillis;
        } else if (executionOutcome == null) {
            long queueWaitNanos = Math.max(0L, finishedAt - enqueuedAt);
            metrics.recordHarnessExchangeQueueWait(route, queueOutcome, queueWaitNanos);
            long queueWaitMillis = toMillis(queueWaitNanos);
            span.setAttribute(ATTR_QUEUE_WAIT_MS, queueWaitMillis);
            recordedQueueWaitMs = queueWaitMillis;
        }
        Long recordedExecutionMs = null;
        if (executionOutcome != null) {
            span.setAttribute(ATTR_EXECUTION_OUTCOME, executionOutcome);
            if (outcome.executionMillis() != null) {
                long executionMillis = Math.max(0L, outcome.executionMillis());
                metrics.recordHarnessExchangeExecution(route, executionOutcome,
                        TimeUnit.MILLISECONDS.toNanos(executionMillis));
                span.setAttribute(ATTR_EXECUTION_MS, executionMillis);
                recordedExecutionMs = executionMillis;
            } else if (observedDeliveredAt >= 0) {
                long executionNanos = Math.max(0L, finishedAt - observedDeliveredAt);
                metrics.recordHarnessExchangeExecution(route, executionOutcome, executionNanos);
                long executionMillis = toMillis(executionNanos);
                span.setAttribute(ATTR_EXECUTION_MS, executionMillis);
                recordedExecutionMs = executionMillis;
            } else {
                long fallbackNanos = Math.max(0L, finishedAt - enqueuedAt);
                metrics.recordHarnessExchangeExecution(route, executionOutcome, fallbackNanos);
                recordedExecutionMs = toMillis(fallbackNanos);
            }
        }
        TurnPhaseTimingCollector.recordHarnessExchange(recordedQueueWaitMs, recordedExecutionMs);
    }

    private static long toMillis(long nanos) {
        return TimeUnit.NANOSECONDS.toMillis(Math.max(0L, nanos));
    }

    static List<String> routeTemplates() {
        return ROUTE_TEMPLATES.stream().map(RouteTemplate::route).toList();
    }

    static String canonicalHarnessRoute(String rawPath) {
        if (rawPath == null || rawPath.isEmpty()) {
            return "";
        }
        String path = rawPath.length() > 1 && rawPath.endsWith("/")
                ? rawPath.substring(0, rawPath.length() - 1) : rawPath;
        String[] segments = path.split("/", -1);
        for (RouteTemplate template : ROUTE_TEMPLATES) {
            if (template.matches(segments)) {
                return template.route();
            }
        }
        return SESSION_PATH.matcher(path).matches() ? "/session/:id/*" : "/*";
    }

    private record RouteTemplate(String route, String[] segments) {
        private static RouteTemplate of(String route) {
            return new RouteTemplate(route, route.split("/", -1));
        }

        private boolean matches(String[] actual) {
            if (actual.length != segments.length) {
                return false;
            }
            for (int i = 0; i < segments.length; i++) {
                String expected = segments[i];
                if (expected.startsWith(":")) {
                    if (actual[i].isEmpty()) {
                        return false;
                    }
                } else if (!expected.equals(actual[i])) {
                    return false;
                }
            }
            return true;
        }
    }

    /** {@code document}: the holder's polled capabilities, which answered a negotiation instead of the item. */
    private record Wait(Outcome outcome, boolean timedOut, boolean holderLost, byte[] document) {
    }

    private static final Outcome GONE = new Outcome(HarnessRequestStore.State.EXPIRED, true, null);
    private static final Outcome QUEUED = new Outcome(HarnessRequestStore.State.PENDING, false, null);

    /**
     * Waits for the answer while this holder keeps live ownership of the Session, never giving up on a live holder
     * before the item's stored deadline: its queued bound, which a leased caller renews while the holder stays live,
     * and from its delivery the holder's time to answer. A hand-off still stops at its dispatch deadline. Once SQL
     * shows the holder lost ownership, or on timeout, the item is closed so no later poll delivers or answers it.
     */
    private Wait await(Placement placement, String requestId, Duration timeout, boolean negotiation,
            Long dispatchDeadline, BooleanSupplier leased, long[] observedDeliveredAt) throws InterruptedException {
        String tenant = placement.tenantId();
        String sessionId = placement.sessionId();
        long timeoutNanos = timeout.toNanos();
        long deadline = System.nanoTime() + timeoutNanos;
        boolean delivered = false;
        boolean refused = false;
        boolean checkHolder = false;
        // Just queued, or just renewed, it is pending and undelivered, so that pass needs no read.
        boolean queuedItem = true;
        try (var signal = waits.item(tenant, requestId, sessionId)) {
            while (true) {
                Outcome outcome = queuedItem ? QUEUED : requests.find(tenant, requestId);
                queuedItem = false;
                if (outcome == null) {
                    // Session retirement removed the item, so whether the holder ran it is unknown.
                    return new Wait(GONE, false, false, null);
                }
                if (outcome.state() == HarnessRequestStore.State.ANSWERED
                        || outcome.state() == HarnessRequestStore.State.EXPIRED) {
                    return new Wait(outcome, false, false, null);
                }
                byte[] document = negotiation ? capabilities.get() : null;
                if (document != null) {
                    // The holder's poll reached this instance after the item was queued. Its poll cannot deliver
                    // the item while building a claim needs this negotiation, so the document answers instead.
                    requests.close(tenant, requestId);
                    return new Wait(null, false, false, document);
                }
                long now = System.nanoTime();
                if (outcome.delivered() != delivered) {
                    // A delivery restarted the stored deadline up to one wait before this read, and a return to the
                    // queue kept it. A dead holder's open poll also takes items, so waiting longer delays the retry.
                    delivered = outcome.delivered();
                    if (delivered) {
                        observedDeliveredAt[0] = now;
                    } else {
                        observedDeliveredAt[0] = -1L;
                    }
                    long remainingMillis = requests.remainingMillis(tenant, requestId);
                    now = System.nanoTime();
                    deadline = now + TimeUnit.MILLISECONDS.toNanos(remainingMillis);
                    refused = false;
                }
                boolean renewing = !delivered && leased.getAsBoolean();
                boolean dueToRenew = renewing && deadline - now < timeoutNanos / 2;
                if (checkHolder || dueToRenew) {
                    checkHolder = false;
                    if (!stillHolds(placement)) {
                        // A holder whose claim reservation or writer lease lapsed can neither renew nor commit;
                        // close now so the caller retries and records the demand a successor claims.
                        Outcome closed = requests.close(tenant, requestId);
                        return new Wait(closed == null ? GONE : closed, true, true, null);
                    }
                }
                if (dueToRenew) {
                    if (requests.extendQueued(tenant, requestId)) {
                        deadline = System.nanoTime() + timeoutNanos;
                        refused = false;
                        queuedItem = true;
                        continue;
                    } else if (!refused) {
                        // A poll took the item and may have returned it since, or it lapsed; the next read tells.
                        refused = true;
                        continue;
                    } else {
                        // Refused again while it is still pending: it lapsed.
                        deadline = now;
                    }
                }
                long end = dispatchDeadline == null ? deadline : Math.min(deadline, dispatchDeadline);
                long remaining = end - System.nanoTime();
                if (remaining <= 0) {
                    Outcome closed = requests.close(tenant, requestId);
                    return new Wait(closed == null ? GONE : closed, true, false, null);
                }
                long wait = renewing ? Math.min(remaining, deadline - timeoutNanos / 2 - now) : remaining;
                boolean woken = signal.await(negotiation ? Math.min(wait, NEGOTIATION_RECHECK_NANOS) : wait);
                // Negotiation polls in-memory capabilities every 100 ms; skip per-recheck holder reads unless woken.
                checkHolder = woken || !negotiation;
            }
        } catch (InterruptedException interrupted) {
            requests.close(tenant, requestId);
            throw interrupted;
        }
    }

    private boolean stillHolds(Placement placement) {
        Holder holder = placements.holder(placement.tenantId(), placement.sessionId());
        Placement current = holder.placement();
        return holder.pullHeld() && holder.live()
                && current != null
                && !"RELEASED".equals(current.state())
                && instanceId.equals(current.instanceId())
                && bootId.equals(current.bootId())
                && current.epoch() == placement.epoch();
    }

    private static <T> HttpResponse<T> response(HttpRequest request, HarnessRequestStore.Reply reply,
            HttpResponse.BodyHandler<T> handler) throws IOException {
        Map<String, List<String>> headers = new LinkedHashMap<>();
        reply.headers().forEach((name, value) -> headers.put(name, List.of(value)));
        var info = new Info(reply.status(), HttpHeaders.of(headers, (name, value) -> true));
        HttpResponse.BodySubscriber<T> subscriber = handler.apply(info);
        byte[] body = reply.body() == null ? new byte[0] : reply.body();
        subscriber.onSubscribe(new Flow.Subscription() {
            private final AtomicBoolean done = new AtomicBoolean();

            @Override
            public void request(long n) {
                if (n <= 0 || !done.compareAndSet(false, true)) {
                    return;
                }
                if (body.length > 0) {
                    subscriber.onNext(List.of(ByteBuffer.wrap(body)));
                }
                subscriber.onComplete();
            }

            @Override
            public void cancel() {
                done.set(true);
            }
        });
        try {
            return new Response<>(request, info, subscriber.getBody().toCompletableFuture().get());
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw new IOException(interrupted);
        } catch (ExecutionException failure) {
            throw failure.getCause() instanceof IOException io ? io : new IOException(failure.getCause());
        }
    }

    private static byte[] body(HttpRequest request) throws IOException {
        var publisher = request.bodyPublisher();
        if (publisher.isEmpty() || publisher.get().contentLength() == 0) {
            return null;
        }
        HttpResponse.BodySubscriber<byte[]> collector = HttpResponse.BodySubscribers.ofByteArray();
        publisher.get().subscribe(new Flow.Subscriber<>() {
            @Override
            public void onSubscribe(Flow.Subscription subscription) {
                collector.onSubscribe(subscription);
            }

            @Override
            public void onNext(ByteBuffer item) {
                collector.onNext(List.of(item));
            }

            @Override
            public void onError(Throwable failure) {
                collector.onError(failure);
            }

            @Override
            public void onComplete() {
                collector.onComplete();
            }
        });
        try {
            return collector.getBody().toCompletableFuture().get();
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw new IOException(interrupted);
        } catch (ExecutionException failure) {
            throw new IOException(failure.getCause());
        }
    }

    private static ManagedAgentException changed() {
        return new ManagedAgentException(409, "harness_placement_changed",
                "The Harness ownership boundary refused this operation.");
    }

    private record Info(int statusCode, HttpHeaders headers) implements HttpResponse.ResponseInfo {
        @Override
        public HttpClient.Version version() {
            return HttpClient.Version.HTTP_1_1;
        }
    }

    private record Response<T>(HttpRequest request, Info info, T body) implements HttpResponse<T> {
        @Override
        public int statusCode() {
            return info.statusCode();
        }

        @Override
        public Optional<HttpResponse<T>> previousResponse() {
            return Optional.empty();
        }

        @Override
        public HttpHeaders headers() {
            return info.headers();
        }

        @Override
        public Optional<SSLSession> sslSession() {
            return Optional.empty();
        }

        @Override
        public URI uri() {
            return request.uri();
        }

        @Override
        public HttpClient.Version version() {
            return HttpClient.Version.HTTP_1_1;
        }
    }

    @Override
    public Optional<CookieHandler> cookieHandler() {
        return Optional.empty();
    }

    @Override
    public Optional<Duration> connectTimeout() {
        return Optional.empty();
    }

    @Override
    public Redirect followRedirects() {
        return Redirect.NEVER;
    }

    @Override
    public Optional<ProxySelector> proxy() {
        return Optional.empty();
    }

    @Override
    public SSLContext sslContext() {
        return null;
    }

    @Override
    public SSLParameters sslParameters() {
        return new SSLParameters();
    }

    @Override
    public Optional<Authenticator> authenticator() {
        return Optional.empty();
    }

    @Override
    public Version version() {
        return Version.HTTP_1_1;
    }

    @Override
    public Optional<Executor> executor() {
        return Optional.of(waiters);
    }
}
