package com.alibaba.qwen.code.runtimebroker.adapter;

import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.RelayResponse;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.spi.PersonalWorkerRelayPort;

import java.io.ByteArrayOutputStream;
import java.net.URI;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Duration;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executor;
import java.util.concurrent.Executors;
import java.util.concurrent.Flow;

/**
 * {@link WorkerHttpAdapter} that intercepts synthetic
 * {@code *.personal-worker.invalid} runtime origins and forwards the exact
 * HTTP exchange over {@link PersonalWorkerRelayPort}, while delegating all
 * other origins to the standard HTTP client adapter.
 */
public final class PersonalWorkerHttpAdapter implements WorkerHttpAdapter, AutoCloseable {
    public static final String HOST_SUFFIX = ".personal-worker.invalid";
    private static final Duration DEFAULT_TIMEOUT = Duration.ofSeconds(60);

    private final WorkerHttpAdapter fallback;
    private final PersonalWorkerRelayPort relay;
    private final ConcurrentHashMap<String, Route> routes = new ConcurrentHashMap<>();
    private final java.util.concurrent.ExecutorService executor;

    public record Route(
            String tenantId,
            String nodeId,
            String bindingId,
            long runtimeGeneration,
            String runtimeInstanceId) {}

    public PersonalWorkerHttpAdapter(WorkerHttpAdapter fallback, PersonalWorkerRelayPort relay) {
        this.fallback = Objects.requireNonNull(fallback, "fallback");
        this.relay = Objects.requireNonNull(relay, "relay");
        this.executor = Executors.newVirtualThreadPerTaskExecutor();
    }

    public static URI syntheticOrigin(String runtimeInstanceId) {
        String source = runtimeInstanceId == null ? "" : runtimeInstanceId;
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            String hex =
                    HexFormat.of()
                            .formatHex(digest.digest(source.getBytes(StandardCharsets.UTF_8)))
                            .substring(0, 24);
            return URI.create("http://pw-" + hex + HOST_SUFFIX);
        } catch (NoSuchAlgorithmException error) {
            throw new IllegalStateException("SHA-256 is unavailable", error);
        }
    }

    public void registerRoute(URI origin, Route route) {
        if (origin == null || origin.getHost() == null || route == null) {
            return;
        }
        routes.put(origin.getHost().toLowerCase(Locale.ROOT), route);
    }

    public void unregisterRoute(URI origin) {
        if (origin == null || origin.getHost() == null) {
            return;
        }
        routes.remove(origin.getHost().toLowerCase(Locale.ROOT));
    }

    @Override
    public boolean followsRedirects() {
        return fallback.followsRedirects();
    }

    @Override
    public CompletableFuture<HttpResponse<HttpRuntimeTransport.BoundedBody>> sendAsync(
            HttpRequest request, int responseLimit, PhaseObserver phases) {
        String host = request.uri() == null ? null : request.uri().getHost();
        if (host == null || !host.toLowerCase(Locale.ROOT).endsWith(HOST_SUFFIX)) {
            return fallback.sendAsync(request, responseLimit, phases);
        }
        Route route = routes.get(host.toLowerCase(Locale.ROOT));
        if (route == null) {
            return CompletableFuture.failedFuture(
                    new RuntimeBrokerException(
                            503,
                            "personal_worker_route_unavailable",
                            "Personal worker route is not registered on this Broker.",
                            true));
        }
        return readBodyAsync(request)
                .thenComposeAsync(
                        bodyBytes -> forwardViaRelay(request, route, bodyBytes, responseLimit),
                        (Executor) executor);
    }

    private CompletableFuture<HttpResponse<HttpRuntimeTransport.BoundedBody>> forwardViaRelay(
            HttpRequest request, Route route, byte[] bodyBytes, int responseLimit) {
        try {
            Map<String, String> headers = new LinkedHashMap<>();
            request.headers()
                    .map()
                    .forEach(
                            (name, values) -> {
                                if (values != null && !values.isEmpty()) {
                                    headers.put(name, String.join(", ", values));
                                }
                            });
            headers.put("X-Qwen-Personal-Runtime-Instance", route.runtimeInstanceId());
            String path = request.uri().getRawPath();
            if (request.uri().getRawQuery() != null && !request.uri().getRawQuery().isEmpty()) {
                path = path + "?" + request.uri().getRawQuery();
            }
            String bodyText =
                    bodyBytes.length == 0 ? null : new String(bodyBytes, StandardCharsets.UTF_8);
            Duration timeout = request.timeout().orElse(DEFAULT_TIMEOUT);
            RelayResponse reply =
                    relay.send(
                            route.tenantId(),
                            route.nodeId(),
                            route.bindingId(),
                            route.runtimeGeneration(),
                            PersonalWorkerModels.KIND_RUNTIME_HTTP,
                            request.method(),
                            path,
                            headers,
                            bodyText,
                            timeout);
            byte[] responseBytes =
                    reply.body() == null
                            ? new byte[0]
                            : reply.body().getBytes(StandardCharsets.UTF_8);
            boolean overflow = responseLimit > 0 && responseBytes.length > responseLimit;
            if (overflow) {
                byte[] truncated = new byte[responseLimit];
                System.arraycopy(responseBytes, 0, truncated, 0, responseLimit);
                responseBytes = truncated;
            }
            Map<String, List<String>> responseHeaders = new LinkedHashMap<>();
            if (reply.headers() != null) {
                reply.headers().forEach((k, v) -> responseHeaders.put(k, List.of(v)));
            }
            return CompletableFuture.completedFuture(
                    WorkerHttpAdapter.response(
                            request, reply.status(), responseHeaders, responseBytes, overflow));
        } catch (RuntimeException error) {
            return CompletableFuture.failedFuture(error);
        }
    }

    private static CompletableFuture<byte[]> readBodyAsync(HttpRequest request) {
        var publisherOpt = request.bodyPublisher();
        if (publisherOpt.isEmpty()) {
            return CompletableFuture.completedFuture(new byte[0]);
        }
        CompletableFuture<byte[]> future = new CompletableFuture<>();
        ByteArrayOutputStream buffer = new ByteArrayOutputStream();
        publisherOpt
                .get()
                .subscribe(
                        new Flow.Subscriber<>() {
                            @Override
                            public void onSubscribe(Flow.Subscription subscription) {
                                subscription.request(Long.MAX_VALUE);
                            }

                            @Override
                            public void onNext(ByteBuffer item) {
                                byte[] chunk = new byte[item.remaining()];
                                item.get(chunk);
                                buffer.write(chunk, 0, chunk.length);
                            }

                            @Override
                            public void onError(Throwable throwable) {
                                future.completeExceptionally(throwable);
                            }

                            @Override
                            public void onComplete() {
                                future.complete(buffer.toByteArray());
                            }
                        });
        return future;
    }

    @Override
    public void close() {
        executor.shutdownNow();
        routes.clear();
    }
}
