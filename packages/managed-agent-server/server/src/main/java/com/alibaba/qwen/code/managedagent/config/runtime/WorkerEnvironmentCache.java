package com.alibaba.qwen.code.managedagent.config.runtime;

import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;

import java.net.URI;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.Function;
import java.util.function.Predicate;

/**
 * Bounded lease-scoped cache and single-flight deduplicator for live Worker
 * environment observations. Entries are served and stored only while the
 * owning Runtime Broker holds a freshly confirmed, usable live binding for
 * the exact lease; cold, draining, replaced, or failing bindings always probe
 * live with no last-known fallback.
 */
final class WorkerEnvironmentCache {
    static final int MAX_ENTRIES = 1024;

    private final Predicate<RuntimeBindingRecord> liveWarmCheck;
    private final Function<RuntimeBindingRecord, CompletionStage<Map<String, String>>> probe;
    private final Duration freshness;
    private final Clock clock;
    private final ConcurrentHashMap<LeaseKey, CachedObservation> cache = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<LeaseKey, CompletableFuture<Map<String, String>>> inFlight =
            new ConcurrentHashMap<>();

    WorkerEnvironmentCache(
            Predicate<RuntimeBindingRecord> liveWarmCheck,
            Function<RuntimeBindingRecord, CompletionStage<Map<String, String>>> probe,
            Duration freshness,
            Clock clock) {
        this.liveWarmCheck = Objects.requireNonNull(liveWarmCheck, "liveWarmCheck");
        this.probe = Objects.requireNonNull(probe, "probe");
        this.freshness = Objects.requireNonNull(freshness, "freshness");
        this.clock = Objects.requireNonNull(clock, "clock");
        if (freshness.isNegative()) {
            throw new IllegalArgumentException("freshness must not be negative");
        }
    }

    Map<String, String> observe(RuntimeBindingRecord binding) {
        if (binding == null) {
            return Map.of();
        }
        LeaseKey key = LeaseKey.tryOf(binding);
        if (key == null) {
            return joinProbe(binding);
        }
        if (!isCandidate(binding)) {
            cache.remove(key);
            return joinProbe(binding);
        }
        if (isWarm(binding)) {
            CachedObservation cached = cache.get(key);
            if (cached != null) {
                if (isFresh(cached.observedAt(), clock.instant())) {
                    return cached.labels();
                }
                cache.remove(key, cached);
            }
        } else {
            cache.remove(key);
        }
        return observeSingleFlight(key, binding).join();
    }

    void invalidateLease(String leaseId) {
        if (leaseId == null || leaseId.isEmpty()) {
            return;
        }
        cache.keySet().removeIf(key -> leaseId.equals(key.leaseId()));
    }

    void clear() {
        cache.clear();
    }

    private CompletableFuture<Map<String, String>> observeSingleFlight(
            LeaseKey key, RuntimeBindingRecord binding) {
        CompletableFuture<Map<String, String>> created = new CompletableFuture<>();
        CompletableFuture<Map<String, String>> existing = inFlight.putIfAbsent(key, created);
        if (existing != null) {
            return existing;
        }
        Instant startedAt = clock.instant();
        try {
            CompletionStage<Map<String, String>> stage = probe.apply(binding);
            if (stage == null) {
                inFlight.remove(key, created);
                cache.remove(key);
                created.complete(Map.of());
                return created;
            }
            stage.whenComplete((labels, error) -> completeProbe(
                    key, binding, startedAt, created, labels, error));
        } catch (Throwable failure) {
            inFlight.remove(key, created);
            cache.remove(key);
            created.completeExceptionally(unwrap(failure));
        }
        return created;
    }

    private void completeProbe(
            LeaseKey key,
            RuntimeBindingRecord binding,
            Instant startedAt,
            CompletableFuture<Map<String, String>> created,
            Map<String, String> labels,
            Throwable error) {
        inFlight.remove(key, created);
        try {
            if (error != null) {
                cache.remove(key);
                created.completeExceptionally(unwrap(error));
                return;
            }
            Map<String, String> normalized = labels == null || labels.isEmpty()
                    ? Map.of() : Map.copyOf(labels);
            if (!normalized.isEmpty() && isCandidate(binding)
                    && isFresh(startedAt, clock.instant()) && isWarm(binding)) {
                store(key, new CachedObservation(normalized, startedAt));
            } else {
                cache.remove(key);
            }
            created.complete(normalized);
        } catch (Throwable callbackFailure) {
            cache.remove(key);
            created.completeExceptionally(unwrap(callbackFailure));
        }
    }

    private void store(LeaseKey key, CachedObservation observation) {
        if (cache.size() >= MAX_ENTRIES && !cache.containsKey(key)) {
            Instant now = clock.instant();
            cache.entrySet().removeIf(entry -> !isFresh(entry.getValue().observedAt(), now));
            if (cache.size() >= MAX_ENTRIES) {
                var iterator = cache.keySet().iterator();
                if (iterator.hasNext()) {
                    cache.remove(iterator.next());
                }
            }
        }
        cache.put(key, observation);
    }

    private Map<String, String> joinProbe(RuntimeBindingRecord binding) {
        CompletionStage<Map<String, String>> stage = probe.apply(binding);
        if (stage == null) {
            return Map.of();
        }
        Map<String, String> labels = stage.toCompletableFuture().join();
        return labels == null || labels.isEmpty() ? Map.of() : Map.copyOf(labels);
    }

    private boolean isWarm(RuntimeBindingRecord binding) {
        if (freshness.isZero()) {
            return false;
        }
        try {
            return liveWarmCheck.test(binding);
        } catch (RuntimeException ignored) {
            return false;
        }
    }

    private boolean isFresh(Instant observedAt, Instant now) {
        Duration elapsed = Duration.between(observedAt, now);
        return !elapsed.isNegative() && elapsed.compareTo(freshness) < 0;
    }

    private static boolean isCandidate(RuntimeBindingRecord binding) {
        return binding.getState() == RuntimeBindingRecord.State.READY
                && !binding.isDrainRequested();
    }

    private static Throwable unwrap(Throwable error) {
        Throwable current = error;
        while (current instanceof CompletionException && current.getCause() != null) {
            current = current.getCause();
        }
        return current;
    }

    private record CachedObservation(Map<String, String> labels, Instant observedAt) {
        private CachedObservation {
            labels = Map.copyOf(labels);
        }
    }

    private record LeaseKey(
            String bindingId,
            long generation,
            String runtimeInstanceId,
            URI endpoint,
            String token,
            String leaseId,
            long epoch) {
        static LeaseKey tryOf(RuntimeBindingRecord binding) {
            RuntimeLease lease = binding.getLease();
            if (lease == null || binding.getBindingId() == null
                    || lease.getRuntimeInstanceId() == null || lease.getEndpoint() == null
                    || lease.getToken() == null || lease.getLeaseId() == null) {
                return null;
            }
            return new LeaseKey(
                    binding.getBindingId(),
                    binding.getGeneration(),
                    lease.getRuntimeInstanceId(),
                    lease.getEndpoint(),
                    lease.getToken(),
                    lease.getLeaseId(),
                    lease.getEpoch());
        }

        @Override
        public String toString() {
            return "LeaseKey[bindingId=" + bindingId + ", generation=" + generation
                    + ", runtimeInstanceId=" + runtimeInstanceId + ", endpoint=" + endpoint
                    + ", leaseId=" + leaseId + ", epoch=" + epoch + "]";
        }
    }
}
