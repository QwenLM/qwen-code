package com.alibaba.qwen.code.runtimebroker.adapter;

import javax.net.ssl.SSLSession;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpHeaders;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.atomic.AtomicLong;

/**
 * Minimal HTTP exchange seam for {@link HttpRuntimeTransport}, allowing adapters
 * to report observed per-request transport phase timings without coupling
 * {@code runtime-http} to a third-party HTTP client library.
 */
@FunctionalInterface
public interface WorkerHttpAdapter {
    CompletableFuture<HttpResponse<HttpRuntimeTransport.BoundedBody>> sendAsync(
            HttpRequest request,
            int responseLimit,
            PhaseObserver phases);

    default boolean followsRedirects() {
        return false;
    }

    /** Receives observed per-exchange transport phase durations in nanoseconds. */
    interface PhaseObserver {
        PhaseObserver NOOP = new PhaseObserver() {
            @Override
            public void recordDns(long durationNanos) {
            }

            @Override
            public void recordConnect(long durationNanos) {
            }

            @Override
            public void recordTls(long durationNanos) {
            }

            @Override
            public void recordResponseHeaders(long durationNanos) {
            }

            @Override
            public void recordResponseBody(long durationNanos) {
            }
        };

        void recordDns(long durationNanos);

        void recordConnect(long durationNanos);

        void recordTls(long durationNanos);

        void recordResponseHeaders(long durationNanos);

        void recordResponseBody(long durationNanos);
    }

    static WorkerHttpAdapter fromHttpClient(HttpClient client) {
        Objects.requireNonNull(client, "client is required");
        return new WorkerHttpAdapter() {
            @Override
            public CompletableFuture<HttpResponse<HttpRuntimeTransport.BoundedBody>> sendAsync(
                    HttpRequest request,
                    int responseLimit,
                    PhaseObserver phases) {
                PhaseObserver observer = phases == null ? PhaseObserver.NOOP : phases;
                long sendStartedAt = System.nanoTime();
                AtomicLong headersReceivedAt = new AtomicLong(-1L);
                return client.sendAsync(request, info -> {
                    long now = System.nanoTime();
                    if (headersReceivedAt.compareAndSet(-1L, now)) {
                        observer.recordResponseHeaders(Math.max(0L, now - sendStartedAt));
                    }
                    return new HttpRuntimeTransport.BoundedBodySubscriber(responseLimit, () -> {
                        long headersAt = headersReceivedAt.get();
                        if (headersAt >= 0L) {
                            observer.recordResponseBody(Math.max(0L, System.nanoTime() - headersAt));
                        }
                    });
                });
            }

            @Override
            public boolean followsRedirects() {
                return client.followRedirects() != HttpClient.Redirect.NEVER;
            }
        };
    }

    static HttpResponse<HttpRuntimeTransport.BoundedBody> response(
            HttpRequest request,
            int statusCode,
            Map<String, List<String>> headers,
            byte[] body,
            boolean overflow) {
        Objects.requireNonNull(request, "request is required");
        HttpHeaders resolvedHeaders = HttpHeaders.of(
                headers == null ? Map.of() : headers, (name, value) -> true);
        return new SimpleResponse(request, statusCode, resolvedHeaders,
                HttpRuntimeTransport.BoundedBody.of(body, overflow));
    }

    final class SimpleResponse implements HttpResponse<HttpRuntimeTransport.BoundedBody> {
        private final HttpRequest request;
        private final int statusCode;
        private final HttpHeaders headers;
        private final HttpRuntimeTransport.BoundedBody body;

        private SimpleResponse(HttpRequest request, int statusCode, HttpHeaders headers,
                HttpRuntimeTransport.BoundedBody body) {
            this.request = request;
            this.statusCode = statusCode;
            this.headers = headers;
            this.body = body;
        }

        @Override
        public int statusCode() {
            return statusCode;
        }

        @Override
        public HttpRequest request() {
            return request;
        }

        @Override
        public Optional<HttpResponse<HttpRuntimeTransport.BoundedBody>> previousResponse() {
            return Optional.empty();
        }

        @Override
        public HttpHeaders headers() {
            return headers;
        }

        @Override
        public HttpRuntimeTransport.BoundedBody body() {
            return body;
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
}
