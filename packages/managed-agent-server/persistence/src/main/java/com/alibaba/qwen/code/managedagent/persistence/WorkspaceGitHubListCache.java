package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitHubExecutor.ListOptions;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitHubExecutor.PreviewScope;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.runtimebroker.JsonCodec;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;

import java.time.Duration;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.function.LongSupplier;
import java.util.function.Predicate;
import java.util.function.Supplier;

import static com.alibaba.qwen.code.managedagent.persistence.GitHubListResult.unavailable;

final class WorkspaceGitHubListCache implements AutoCloseable {
    static final long REQUEST_BUDGET_MS = 29_750;
    // 26s child cap inside the shared request budget; child budget is computed as remaining minus CHILD_RESERVE_MS.
    private static final long MAX_CHILD_BUDGET_MS = 26_000;
    // Below a 5s child budget Node startup plus a query round-trip cannot complete; refuse without eviction.
    private static final long MIN_CHILD_BUDGET_MS = 5_000;
    // Reserve after child return: 5.25s post-fetch probe cap + verify/publish slack; must exceed IDENTITY_RESERVE_MS.
    private static final long CHILD_RESERVE_MS = 7_500;
    // Reserve from deadline for a bounded probe wait: 5.25s probe run cap + 1.25s verify/publish margin.
    private static final long IDENTITY_RESERVE_MS = 6_500;
    record Owner(String tenant, String actor, WorkspaceSelection workspace) { }
    private record Key(Owner owner, PreviewScope scope) { }
    private record Entry(String id, GitHubListResult result, long start, int bytes, long generation) { }
    private long sequence;

    private final class Flight {
        private final long generation = ++sequence;
        private Future<Entry> task;
        private int readers = 1;
        private int followers;
        private boolean timeout;
        private final List<GitHubListResult.Proof> observed = new ArrayList<>();
        private GitHubListResult.Proof proof;
    }

    private final ExecutorService tasks = Executors.newThreadPerTaskExecutor(Thread.ofVirtual().name("github-pr-list-", 0).factory());
    private final Semaphore remote;
    private final Semaphore automatic = new Semaphore(1);
    private final Semaphore queue = new Semaphore(9);
    private final Semaphore probe = new Semaphore(1, true);
    private final LongSupplier clock;
    private final LinkedHashMap<Key, Entry> entries = new LinkedHashMap<>(128, 0.75f, true);
    private final Map<Key, Flight> flights = new HashMap<>();
    private final Map<Key, Long> cooldown = new HashMap<>();
    private int followers;
    private int bytes;

    WorkspaceGitHubListCache(Semaphore remote, LongSupplier clock) {
        this.remote = remote;
        this.clock = clock;
    }

    static Duration listChildTimeout(long deadline) {
        long budgetMs = TimeUnit.NANOSECONDS.toMillis(deadline - System.nanoTime()) - CHILD_RESERVE_MS;
        if (budgetMs < MIN_CHILD_BUDGET_MS) {
            throw busy();
        }
        return Duration.ofMillis(Math.min(MAX_CHILD_BUDGET_MS, budgetMs));
    }

    Map<String, Object> request(long deadline, Supplier<Map<String, Object>> read) {
        Future<Map<String, Object>> task = tasks.submit(read::get);
        try {
            return task.get(Math.max(1, TimeUnit.NANOSECONDS.toMillis(deadline - System.nanoTime())),
                    TimeUnit.MILLISECONDS);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw busy();
        } catch (TimeoutException expired) {
            throw busy();
        } catch (ExecutionException failure) {
            throw failure.getCause() instanceof RuntimeException cause ? cause : unavailable();
        } finally {
            task.cancel(true);
        }
    }

    private String identity(Supplier<String> read, long deadline) {
        if (!queue.tryAcquire()) {
            throw busy();
        }
        try {
            long waitMs = TimeUnit.NANOSECONDS.toMillis(deadline - System.nanoTime()) - IDENTITY_RESERVE_MS;
            boolean locked = false;
            try {
                locked = waitMs > 0 && probe.tryAcquire(waitMs, TimeUnit.MILLISECONDS);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
            if (!locked) {
                throw busy();
            }
            try {
                return read.get();
            } finally {
                probe.release();
            }
        } finally {
            queue.release();
        }
    }

    private static boolean invalidatesIdentity(RuntimeException failure) {
        // Process/transport failures (child timeout or identity probe failure) do not prove identity changed.
        return !(failure instanceof RuntimeBrokerException)
                && !Thread.currentThread().isInterrupted()
                && !(failure instanceof ManagedAgentException error && "workspace_files_busy".equals(error.getCode()));
    }

    Map<String, Object> read(Owner owner, ListOptions options, String revision, String generation,
            Supplier<String> local, Runnable verify, Supplier<Map<String, Object>> fetch,
            Supplier<Map<String, Object>> live, long deadline) {
        String git = null;
        try {
            git = identity(local, deadline);
            verify.run();
        } catch (RuntimeException failure) {
            if (invalidatesIdentity(failure)) {
                synchronized (this) {
                    invalidate(k -> k.owner().equals(owner) && k.scope().revision().equals(revision)
                            && k.scope().credentialGeneration().equals(generation));
                }
            }
            // An unavailable initial probe process falls back live without evicting warm entries.
            if (git == null && failure instanceof RuntimeBrokerException) {
                return live.get();
            }
            throw failure;
        }
        var key = new Key(owner, new PreviewScope(revision, git, generation));
        Flight flight;
        boolean leader;
        synchronized (this) {
            invalidate(k -> k.owner().equals(owner) && !k.equals(key));
            Entry entry = current(key);
            if (entry != null && !options.refresh() && (!options.revalidate() || !entry.id().equals(options.ifEntryId())
                    || retry(key) > 0)) {
                return response(key, entry, false, false, options);
            }
            flight = flights.get(key);
            leader = flight == null;
            if (leader) {
                flight = start(key, options.revalidate(), local, verify, fetch, deadline);
            } else if (flight.followers >= 8 || followers >= 32) {
                throw busy();
            } else {
                flight.followers++;
                flight.readers++;
                followers++;
            }
        }
        try {
            Entry entry = flight.task.get();
            if (!leader) {
                if (!entry.result().reusable()) {
                    // Non-reusable rows belong only to the initiator; each waiter runs its own live read.
                    Map<String, Object> uncached = live.get();
                    if (!git.equals(identity(local, deadline))) {
                        throw unavailable();
                    }
                    verify.run();
                    return uncached;
                }
                try {
                    if (!git.equals(identity(local, deadline))) {
                        throw unavailable();
                    }
                    verify.run();
                } catch (RuntimeException failure) {
                    synchronized (this) {
                        if (invalidatesIdentity(failure) && entries.get(key) == entry) {
                            evict(key);
                        }
                    }
                    throw failure;
                }
            }
            synchronized (this) {
                if (!entry.result().reusable() && leader) {
                    if (!flights.remove(key, flight) || Thread.currentThread().isInterrupted()) {
                        throw unavailable();
                    }
                    return entry.result().data();
                }
                if (current(key) != entry) {
                    throw unavailable();
                }
                return response(key, entry, true, flight.timeout, options);
            }
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw busy();
        } catch (ExecutionException failure) {
            throw failure.getCause() instanceof RuntimeException cause ? cause : unavailable();
        } finally {
            synchronized (this) {
                if (!leader) {
                    flight.followers--;
                    followers--;
                }
                if (--flight.readers == 0) {
                    flights.remove(key, flight);
                    flight.task.cancel(true);
                }
            }
        }
    }

    private Flight start(Key key, boolean auto, Supplier<String> local, Runnable verify, Supplier<Map<String, Object>> fetch, long deadline) {
        Flight flight = new Flight();
        flights.put(key, flight);
        flight.task = tasks.submit(() -> {
            boolean acquired = false;
            boolean published = false;
            RuntimeException failure = null;
            try {
                if (auto && !automatic.tryAcquire()) {
                    throw busy();
                }
                long start = clock.getAsLong();
                GitHubListResult result;
                try {
                    acquired = remote.tryAcquire();
                    if (!acquired) {
                        throw busy();
                    }
                    result = GitHubListResult.verified(fetch.get(), key.scope().gitIdentity());
                    if (result.repositoryId() != null) {
                        observe(key, flight, result.proof());
                    }
                } finally {
                    if (acquired) {
                        remote.release();
                    }
                    if (auto) {
                        automatic.release();
                    }
                }
                if (!key.scope().gitIdentity().equals(identity(local, deadline))) {
                    throw unavailable();
                }
                verify.run();
                Entry entry = publish(key, flight, result, start);
                published = true;
                return entry;
            } catch (RuntimeException error) {
                failure = error;
                throw error;
            } finally {
                synchronized (this) {
                    if (!published && flights.remove(key, flight) && acquired
                            && (failure == null || invalidatesIdentity(failure))) {
                        evict(key);
                    }
                }
            }
        });
        return flight;
    }

    private synchronized void observe(Key key, Flight flight, GitHubListResult.Proof proof) {
        boolean detached = flights.get(key) != flight;
        if (proof.reusable() && (detached || flight.observed.size() >= 128
                || flight.observed.stream().anyMatch(other -> other.revokes(proof)))) {
            throw unavailable();
        }
        flight.proof = proof;
        for (var item : List.copyOf(entries.entrySet())) {
            if (detached && item.getValue().generation() > flight.generation) {
                continue;
            }
            if (proof.revokes(item.getValue().result().proof()) || !proof.reusable() && key.equals(item.getKey())) {
                evict(item.getKey());
            }
        }
        // Cold reads only learn the repository ID on completion. Fence them without keeping a global history.
        flights.values().removeIf(other -> {
            if (other == flight || detached && other.generation > flight.generation) {
                return false;
            }
            if (other.proof != null) {
                return proof.revokes(other.proof);
            }
            if (other.observed.size() < 128) {
                other.observed.add(proof);
            }
            return false;
        });
        if (detached) {
            throw unavailable();
        }
    }

    private synchronized Entry publish(Key key, Flight flight, GitHubListResult result, long start) {
        if (flights.get(key) != flight || Thread.currentThread().isInterrupted()) {
            throw unavailable();
        }
        // Uncached private rows need the flight as a revocation fence until leader delivery.
        if (result.reusable() || result.data() == null) {
            flights.remove(key);
        }
        if (result.data() == null) {
            Entry entry = current(key);
            if (entry == null || flight.proof != null && !flight.proof.equals(entry.result().proof())) {
                evict(key);
                throw unavailable();
            }
            cooldown.put(key, clock.getAsLong() + TimeUnit.SECONDS.toNanos(30));
            flight.timeout = true;
            return entry;
        }
        evict(key);
        if (!result.reusable()) {
            return new Entry(null, result, start, 0, flight.generation);
        }
        var owner = key.owner();
        var scope = key.scope();
        int size = JsonCodec.encode(List.of(owner.tenant(), owner.actor(), owner.workspace().workspaceId(),
                owner.workspace().cwdRelative(), scope.revision(), scope.gitIdentity(), scope.credentialGeneration(),
                result.repositoryName(), result.repositoryId(), result.data())).length;
        Entry entry = new Entry(UUID.randomUUID().toString(), result, start, size, flight.generation);
        entries.put(key, entry);
        bytes += size;
        while (entries.size() > 128 || bytes > 16 * 1024 * 1024) {
            evict(entries.firstEntry().getKey());
        }
        return entry;
    }

    private Entry current(Key key) {
        Entry entry = entries.get(key);
        if (entry != null && remaining(entry) <= 0) {
            evict(key);
            return null;
        }
        return entry;
    }

    private long remaining(Entry entry) {
        return TimeUnit.NANOSECONDS.toMillis(TimeUnit.SECONDS.toNanos(600) - (clock.getAsLong() - entry.start()));
    }

    private long retry(Key key) {
        Long end = cooldown.get(key);
        return end == null ? 0 : Math.max(0, TimeUnit.NANOSECONDS.toMillis(end - clock.getAsLong()));
    }

    private Map<String, Object> response(Key key, Entry entry, boolean live, boolean timeout, ListOptions options) {
        long left = remaining(entry);
        long delay = Math.min(left, retry(key));
        if (left <= 0 || Thread.currentThread().isInterrupted()) {
            throw unavailable();
        }
        if (timeout) {
            if (!entry.id().equals(options.ifEntryId())) {
                throw unavailable();
            }
            return Map.of("kind", "revalidationTimeout", "retainEntryId", entry.id(), "remainingMs", left, "retryAfterMs", delay);
        }
        var response = new LinkedHashMap<>(entry.result().data());
        response.put("entryId", entry.id());
        response.put("remainingMs", left);
        String state = live ? "live" : left > 540000 ? "fresh" : "stale";
        response.put("cacheState", state);
        if ("stale".equals(state) && delay > 0) {
            response.put("retryAfterMs", delay);
        }
        return response;
    }

    synchronized void revoke(String tenant, String actor, String workspace) {
        invalidate(k -> k.owner().tenant().equals(tenant) && (actor == null || k.owner().actor().equals(actor))
                && k.owner().workspace().workspaceId().equals(workspace));
    }

    private void invalidate(Predicate<Key> match) {
        flights.keySet().removeIf(match);
        for (Key key : List.copyOf(entries.keySet())) {
            if (match.test(key)) {
                flights.remove(key);
                evict(key);
            }
        }
    }

    private void evict(Key key) {
        Entry previous = entries.remove(key);
        if (previous != null) {
            bytes -= previous.bytes();
            cooldown.remove(key);
        }
    }

    private static ManagedAgentException busy() {
        return new ManagedAgentException(503, "workspace_files_busy", "GitHub access is busy; try again.");
    }

    @Override
    public synchronized void close() {
        tasks.shutdownNow();
        flights.clear();
        entries.clear();
        cooldown.clear();
    }
}
