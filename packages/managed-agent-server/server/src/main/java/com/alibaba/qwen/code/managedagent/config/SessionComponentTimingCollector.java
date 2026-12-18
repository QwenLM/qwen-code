package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellComponentTimingGroup;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellComponentTimingPhase;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellComponentTimingSlowCall;

import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicLong;

/**
 * Process-local bounded ring-buffer collector for per-session inter-component span timings.
 * Strictly isolated by {@code (tenantId, sessionId)} with bounded session LRU, per-session sample
 * capacity, and top slow-call retention.
 */
public final class SessionComponentTimingCollector {
    public static final int DEFAULT_MAX_SESSIONS = 256;
    public static final int DEFAULT_MAX_SAMPLES_PER_SESSION = 200;
    public static final int DEFAULT_MAX_SLOW_CALLS = 20;

    static final String GROUP_HARNESS = "harness";
    static final String GROUP_RUNTIME_WORKER = "runtime_worker";
    static final String GROUP_SESSION_STORE = "session_store";
    static final String GROUP_CLIENT_FILES = "client_files";
    static final String GROUP_EVENT_DISPATCH = "event_dispatch";

    private static final List<String> GROUP_ORDER = List.of(
            GROUP_HARNESS,
            GROUP_RUNTIME_WORKER,
            GROUP_SESSION_STORE,
            GROUP_CLIENT_FILES,
            GROUP_EVENT_DISPATCH);

    private static final List<String> PHASE_ORDER = List.of(
            "claim_wait_ms",
            "enqueue_ms",
            "queue_wait_ms",
            "execution_ms",
            "provision_ms",
            "prepare_ms",
            "dns_ms",
            "connect_ms",
            "tls_ms",
            "response_headers_ms",
            "response_body_ms",
            "ssh_connection_ms",
            "ssh_forward_ms");

    private static final Map<String, String> SPAN_TO_GROUP = Map.ofEntries(
            Map.entry("managed_agent.turn.claim_wait", GROUP_HARNESS),
            Map.entry("managed_agent.harness.exchange", GROUP_HARNESS),
            Map.entry("managed_agent.runtime.provision", GROUP_RUNTIME_WORKER),
            Map.entry("managed_agent.runtime.worker_call", GROUP_RUNTIME_WORKER),
            Map.entry("managed_agent.runtime.ssh.resolve_endpoint", GROUP_RUNTIME_WORKER),
            Map.entry("managed_agent.runtime.observation_pull", GROUP_RUNTIME_WORKER),
            Map.entry("managed_agent.package.prepare", GROUP_RUNTIME_WORKER),
            Map.entry("managed_agent.child_workspace.git", GROUP_RUNTIME_WORKER),
            Map.entry("managed_agent.session_store.commit", GROUP_SESSION_STORE),
            Map.entry("managed_agent.artifact.read", GROUP_SESSION_STORE),
            Map.entry("managed_agent.publication.upload", GROUP_SESSION_STORE),
            Map.entry("managed_agent.publication.verify", GROUP_SESSION_STORE),
            Map.entry("managed_agent.client_files.relay", GROUP_CLIENT_FILES),
            Map.entry("managed_agent.event_transport.publish", GROUP_EVENT_DISPATCH),
            Map.entry("managed_agent.event_transport.consume", GROUP_EVENT_DISPATCH),
            Map.entry("managed_agent.turn.admit", GROUP_EVENT_DISPATCH),
            Map.entry("managed_agent.turn.dispatch", GROUP_EVENT_DISPATCH),
            Map.entry("managed_agent.turn.wake", GROUP_EVENT_DISPATCH),
            Map.entry("managed_agent.turn.recover", GROUP_EVENT_DISPATCH),
            Map.entry("managed_agent.side_query.execute", GROUP_EVENT_DISPATCH),
            Map.entry("managed_agent.operation.execute", GROUP_EVENT_DISPATCH));

    private static final Comparator<WebShellComponentTimingSlowCall> SLOW_CALL_ORDER =
            Comparator.comparingLong(WebShellComponentTimingSlowCall::durationMs).reversed()
                    .thenComparing(Comparator.comparingLong(WebShellComponentTimingSlowCall::startedAt).reversed())
                    .thenComparing(WebShellComponentTimingSlowCall::spanName);

    private final int maxSessions;
    private final int maxSamplesPerSession;
    private final int maxSlowCalls;
    private final ConcurrentHashMap<SessionKey, SessionBucket> sessions = new ConcurrentHashMap<>();
    private final AtomicLong accessSequence = new AtomicLong();
    private final Object evictionLock = new Object();

    public SessionComponentTimingCollector() {
        this(DEFAULT_MAX_SESSIONS, DEFAULT_MAX_SAMPLES_PER_SESSION, DEFAULT_MAX_SLOW_CALLS);
    }

    public SessionComponentTimingCollector(int maxSessions, int maxSamplesPerSession, int maxSlowCalls) {
        if (maxSessions <= 0) {
            throw new IllegalArgumentException("maxSessions must be positive");
        }
        if (maxSamplesPerSession <= 0) {
            throw new IllegalArgumentException("maxSamplesPerSession must be positive");
        }
        if (maxSlowCalls <= 0) {
            throw new IllegalArgumentException("maxSlowCalls must be positive");
        }
        this.maxSessions = maxSessions;
        this.maxSamplesPerSession = maxSamplesPerSession;
        this.maxSlowCalls = maxSlowCalls;
    }

    public static String groupForSpan(String spanName) {
        if (spanName == null || spanName.isEmpty()) {
            return null;
        }
        return SPAN_TO_GROUP.get(spanName);
    }

    public void record(Sample sample) {
        if (sample == null || sample.tenantId() == null || sample.tenantId().isBlank()
                || sample.sessionId() == null || sample.sessionId().isBlank()) {
            return;
        }
        String groupId = groupForSpan(sample.spanName());
        if (groupId == null) {
            return;
        }
        SessionKey key = new SessionKey(sample.tenantId(), sample.sessionId());
        long seq = accessSequence.incrementAndGet();
        boolean[] created = new boolean[1];
        SessionBucket bucket = sessions.computeIfAbsent(key, ignored -> {
            created[0] = true;
            return new SessionBucket(maxSamplesPerSession, maxSlowCalls, seq);
        });
        bucket.record(groupId, sample, seq);
        if (created[0] && sessions.size() > maxSessions) {
            evictOverflow();
        }
    }

    public Snapshot snapshot(String tenantId, String sessionId) {
        if (tenantId == null || tenantId.isBlank() || sessionId == null || sessionId.isBlank()) {
            return Snapshot.empty();
        }
        SessionBucket bucket = sessions.get(new SessionKey(tenantId, sessionId));
        if (bucket == null) {
            return Snapshot.empty();
        }
        return bucket.snapshot(accessSequence.incrementAndGet());
    }

    int trackedSessionCount() {
        return sessions.size();
    }

    int retainedSampleCount(String tenantId, String sessionId) {
        SessionBucket bucket = sessions.get(new SessionKey(tenantId, sessionId));
        return bucket == null ? 0 : bucket.retainedSampleCount();
    }

    private void evictOverflow() {
        synchronized (evictionLock) {
            while (sessions.size() > maxSessions) {
                SessionKey oldestKey = null;
                SessionBucket oldestBucket = null;
                long oldestSeq = Long.MAX_VALUE;
                for (Map.Entry<SessionKey, SessionBucket> entry : sessions.entrySet()) {
                    long seq = entry.getValue().lastAccessSeq();
                    if (seq < oldestSeq) {
                        oldestSeq = seq;
                        oldestKey = entry.getKey();
                        oldestBucket = entry.getValue();
                    }
                }
                if (oldestKey == null) {
                    return;
                }
                sessions.remove(oldestKey, oldestBucket);
            }
        }
    }

    public record Sample(
            String tenantId,
            String sessionId,
            String turnId,
            String spanName,
            String route,
            long startedAt,
            long finishedAt,
            long durationMs,
            String outcome,
            boolean error,
            String traceId,
            Map<String, Long> phasesMs) {
        public Sample {
            durationMs = Math.max(0L, durationMs);
            finishedAt = Math.max(startedAt, finishedAt);
            outcome = (outcome == null || outcome.isBlank()) ? (error ? "error" : "ok") : outcome;
            phasesMs = copyPhases(phasesMs);
        }
    }

    public record Snapshot(
            boolean recorded,
            Long capturedSince,
            Long updatedAt,
            boolean truncated,
            List<WebShellComponentTimingGroup> groups,
            List<WebShellComponentTimingSlowCall> slowCalls) {
        public Snapshot {
            groups = groups == null ? List.of() : List.copyOf(groups);
            slowCalls = slowCalls == null ? List.of() : List.copyOf(slowCalls);
        }

        public static Snapshot empty() {
            return new Snapshot(false, null, null, false, List.of(), List.of());
        }
    }

    private record SessionKey(String tenantId, String sessionId) {
        private SessionKey {
            Objects.requireNonNull(tenantId, "tenantId");
            Objects.requireNonNull(sessionId, "sessionId");
        }
    }

    private static final class SessionBucket {
        private final Sample[] ring;
        private final int maxSlowCalls;
        private final Map<String, GroupAccumulator> groups = new LinkedHashMap<>();
        private final List<WebShellComponentTimingSlowCall> slowCalls;
        private volatile long lastAccessSeq;
        private int writeIndex;
        private int retainedCount;
        private boolean truncated;
        private Long capturedSince;
        private Long updatedAt;

        private SessionBucket(int maxSamples, int maxSlowCalls, long initialSeq) {
            this.ring = new Sample[maxSamples];
            this.maxSlowCalls = maxSlowCalls;
            this.slowCalls = new ArrayList<>(maxSlowCalls + 1);
            this.lastAccessSeq = initialSeq;
        }

        private long lastAccessSeq() {
            return lastAccessSeq;
        }

        private synchronized int retainedSampleCount() {
            return retainedCount;
        }

        private synchronized void record(String groupId, Sample sample, long seq) {
            this.lastAccessSeq = seq;
            if (retainedCount == ring.length) {
                truncated = true;
            } else {
                retainedCount++;
            }
            ring[writeIndex] = sample;
            writeIndex = (writeIndex + 1) % ring.length;

            if (capturedSince == null || sample.startedAt() < capturedSince) {
                capturedSince = sample.startedAt();
            }
            if (updatedAt == null || sample.finishedAt() > updatedAt) {
                updatedAt = sample.finishedAt();
            }

            groups.computeIfAbsent(groupId, GroupAccumulator::new).add(sample);

            WebShellComponentTimingSlowCall candidate = new WebShellComponentTimingSlowCall(
                    sample.spanName(),
                    groupId,
                    sample.route(),
                    sample.startedAt(),
                    sample.durationMs(),
                    sample.outcome(),
                    sample.traceId(),
                    sample.turnId(),
                    sample.phasesMs());
            insertSlowCall(candidate);
        }

        private void insertSlowCall(WebShellComponentTimingSlowCall candidate) {
            if (slowCalls.size() == maxSlowCalls
                    && SLOW_CALL_ORDER.compare(candidate, slowCalls.get(maxSlowCalls - 1)) >= 0) {
                return;
            }
            int pos = 0;
            while (pos < slowCalls.size() && SLOW_CALL_ORDER.compare(slowCalls.get(pos), candidate) <= 0) {
                pos++;
            }
            slowCalls.add(pos, candidate);
            if (slowCalls.size() > maxSlowCalls) {
                slowCalls.remove(slowCalls.size() - 1);
            }
        }

        private synchronized Snapshot snapshot(long seq) {
            this.lastAccessSeq = seq;
            if (capturedSince == null) {
                return Snapshot.empty();
            }
            List<WebShellComponentTimingGroup> groupViews = new ArrayList<>(groups.size());
            for (String groupId : GROUP_ORDER) {
                GroupAccumulator acc = groups.get(groupId);
                if (acc != null && acc.count > 0) {
                    groupViews.add(acc.toView());
                }
            }
            return new Snapshot(
                    true,
                    capturedSince,
                    updatedAt,
                    truncated,
                    List.copyOf(groupViews),
                    List.copyOf(slowCalls));
        }
    }

    private static final class GroupAccumulator {
        private final String id;
        private long count;
        private long errorCount;
        private long totalMs;
        private long maxMs;
        private final Map<String, PhaseAccumulator> phases = new LinkedHashMap<>();

        private GroupAccumulator(String id) {
            this.id = id;
        }

        private void add(Sample sample) {
            count++;
            if (sample.error()) {
                errorCount++;
            }
            totalMs += sample.durationMs();
            if (sample.durationMs() > maxMs) {
                maxMs = sample.durationMs();
            }
            for (Map.Entry<String, Long> entry : sample.phasesMs().entrySet()) {
                long value = entry.getValue();
                if (value >= 0L) {
                    phases.computeIfAbsent(entry.getKey(), PhaseAccumulator::new).add(value);
                }
            }
        }

        private WebShellComponentTimingGroup toView() {
            List<WebShellComponentTimingPhase> phaseViews = new ArrayList<>(phases.size());
            for (String key : PHASE_ORDER) {
                PhaseAccumulator acc = phases.get(key);
                if (acc != null && acc.count > 0) {
                    phaseViews.add(acc.toView());
                }
            }
            for (Map.Entry<String, PhaseAccumulator> entry : phases.entrySet()) {
                if (!PHASE_ORDER.contains(entry.getKey()) && entry.getValue().count > 0) {
                    phaseViews.add(entry.getValue().toView());
                }
            }
            return new WebShellComponentTimingGroup(
                    id,
                    count,
                    errorCount,
                    totalMs,
                    maxMs,
                    List.copyOf(phaseViews));
        }
    }

    private static final class PhaseAccumulator {
        private final String key;
        private long count;
        private long totalMs;
        private long maxMs;

        private PhaseAccumulator(String key) {
            this.key = key;
        }

        private void add(long value) {
            count++;
            totalMs += value;
            if (value > maxMs) {
                maxMs = value;
            }
        }

        private WebShellComponentTimingPhase toView() {
            return new WebShellComponentTimingPhase(key, count, totalMs, maxMs);
        }
    }

    private static Map<String, Long> copyPhases(Map<String, Long> input) {
        if (input == null || input.isEmpty()) {
            return Map.of();
        }
        Map<String, Long> clean = new LinkedHashMap<>();
        for (Map.Entry<String, Long> entry : input.entrySet()) {
            if (entry.getKey() != null && entry.getValue() != null && entry.getValue() >= 0L) {
                clean.put(entry.getKey(), entry.getValue());
            }
        }
        return clean.isEmpty() ? Map.of() : Collections.unmodifiableMap(clean);
    }
}
