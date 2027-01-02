package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.harness.HolderRequestCredentials;
import com.alibaba.qwen.code.managedagent.contracts.harness.PackagePreparationLinks;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsAuditPort;
import com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ActionParkingMetrics;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionKey;
import com.alibaba.qwen.code.managedagent.repository.HarnessBootLeaseStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Candidate;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Claim;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.DemandMark;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Placement;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Request;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.fasterxml.jackson.annotation.JsonIgnoreProperties;
import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.JsonNode;
import jakarta.annotation.PreDestroy;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.context.SmartLifecycle;
import org.springframework.lang.Nullable;
import org.springframework.stereotype.Service;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Deque;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import java.util.concurrent.locks.ReentrantLock;
import java.util.function.LongSupplier;

/**
 * Work pull: hands released or never-placed Sessions to the Harness poller that claims them, and delivers its
 * held Sessions' requests.
 */
@Service
@ConditionalOnProperty(prefix = "qwen.managed-agent.session-store", name = "enabled", havingValue = "true")
public class HarnessWorkPoll implements SmartLifecycle {
    public static final long MAX_WAIT_MILLIS = 20_000;
    // The tick wakes a waiter as soon as it has work; a waiter still checks this often on its own, which covers
    // what no tick reads, such as a writer lease that lapses under recorded demand.
    private static final long RECHECK_MILLIS = 5_000;
    // A request queued on another instance waits for this instance's tick, so the pending-request read runs every
    // tick; claim demand and unaddressed preparations, which are rarer and costlier to read, run every 250 ms.
    private static final long TICK_MILLIS = 10;
    private static final int DEMAND_TICKS = 25;
    // After a failed delivery attempt, back off tick-driven retries to the 250 ms cadence so a failing store
    // or credential dependency does not spin deliver/undeliver writes and warnings every 10 ms.
    private static final long DELIVERY_FAILURE_BACKOFF_NANOS = TimeUnit.MILLISECONDS.toNanos(
            TICK_MILLIS * DEMAND_TICKS);
    private static final int MAX_SLOTS = 100;
    private static final int MAX_REQUESTS = 32;
    private static final long MAX_REQUEST_BYTES = 16L << 20;
    private static final int MAX_PREPARATIONS = 8;
    private static final int MAX_IMPORTS = 4;
    private static final int MAX_CAPABILITIES_BYTES = 64 << 10;
    // The capacity of the MEDIUMBLOB column reply_body.
    private static final int MAX_REPLY_BODY_BYTES = 16_777_215;
    private static final int MAX_SUSPENSION_ENTRIES = 64;
    private static final int MAX_REFUSAL_REASON_LENGTH = 64;
    private static final List<String> REQUIRED_FEATURES = List.of("work-pull/1", "harness-pool-owner/1",
            "harness-instance-lifecycle/1", "holder-channel/1", "event-ingest/1", "first-placement/1");
    private static final String BOOT_LEASE_FEATURE = "boot-lease/1";
    // A boot lease lapses only after 60 s without a write, so a write skipped within this window hides no lapse.
    static final long BOOT_RENEW_NANOS = TimeUnit.SECONDS.toNanos(15);
    // A held poll may belong to a process that has since crashed, and a claim made on it would wait out its
    // reservation. Only a poll's first check, or a check this soon after the poll arrived, reserves claims.
    // A Harness waits this out before it exits (CLAIM_WINDOW_MS in hosted-harness-work-poll.ts).
    private static final long CLAIM_FRESH_NANOS = TimeUnit.SECONDS.toNanos(2);
    private static final Set<String> SKIPPED_CLAIMS = Set.of("harness_owner_still_live",
            "harness_placement_changed", "harness_placement_not_admitted", "session_not_found",
            "harness_session_scope_ambiguous", "workspace_lifecycle_claim_fenced", "tenant_guard_contended");
    private static final Logger LOG = LoggerFactory.getLogger(HarnessWorkPoll.class);

    private final HarnessPlacementStore placements;
    private final HarnessRequestStore requests;
    private final HarnessBootLeaseStore boots;
    private final HarnessConnector harness;
    private final ManagedAgentSettings settings;
    private final WriterCredentialPolicy credentials;
    private final HolderRequestCredentials bodyCredentials;
    private final LongSupplier nanoClock;
    private final ConcurrentMap<ProcessKey, Waiter> waiters = new ConcurrentHashMap<>();
    private final ConcurrentMap<ProcessKey, Waiter> inFlight = new ConcurrentHashMap<>();
    // Processes whose check was skipped while another ran; that one checks the current waiter again when it ends.
    private final Set<ProcessKey> missed = ConcurrentHashMap.newKeySet();
    private final AtomicBoolean wakePending = new AtomicBoolean();
    // The boots whose lease this instance last wrote, when, and the epoch the write left.
    private final ConcurrentMap<String, BootRenewal> bootRenewals = new ConcurrentHashMap<>();
    // One poll of this instance claims at a time, so the others never build loads for and queue on the same candidates.
    private final ReentrantLock claiming = new ReentrantLock();
    // Tenants waiting for a claim, the longest unserved first; guarded by claiming.
    private final Set<String> rotation = new LinkedHashSet<>();
    // A poll skipped its claims while another claimed; that one wakes every poll again when it ends.
    private final AtomicBoolean claimsSkipped = new AtomicBoolean();
    private final AtomicBoolean running = new AtomicBoolean(true);
    private DemandMark demand;
    private int ticks;
    private volatile PackagePreparationLinks links;
    private volatile SessionImportWorkSource sessionImports;
    private volatile ActionParkingMetrics actionParkingMetrics = ActionParkingMetrics.NOOP;
    private volatile ManagedOpsAuditPort opsAuditPort;

    @Autowired(required = false)
    public void configureOpsAuditPort(ManagedOpsAuditPort opsAuditPort) {
        this.opsAuditPort = opsAuditPort;
    }
    private final ScheduledExecutorService poller = Executors.newSingleThreadScheduledExecutor(runnable -> {
        Thread thread = new Thread(runnable, "managed-harness-work-poll");
        thread.setDaemon(true);
        return thread;
    });
    // Every check runs here, never on the single poller thread, so a store read that blocks holds up neither the
    // tick nor another poll's check.
    private final ExecutorService attempts = Executors.newThreadPerTaskExecutor(
            Thread.ofVirtual().name("managed-harness-work-attempt-", 0).factory());

    @JsonIgnoreProperties(ignoreUnknown = true)
    public record SuspensionReport(
            long cleanSuspensions,
            long revertedAttempts,
            long eligibilityFailures,
            long blockedTeardowns,
            long reconciledGates,
            long openBusyRefusals,
            long coldOpens,
            Map<String, Long> parkRefusals,
            List<Long> approvalColdOpenStoreSamplesMs,
            List<Long> approvalColdOpenTotalSamplesMs,
            List<Long> approvalRecoveryStartSamplesMs) {
        public SuspensionReport {
            parkRefusals = parkRefusals == null
                    ? Map.of() : Collections.unmodifiableMap(new LinkedHashMap<>(parkRefusals));
            approvalColdOpenStoreSamplesMs = approvalColdOpenStoreSamplesMs == null
                    ? List.of() : Collections.unmodifiableList(new ArrayList<>(approvalColdOpenStoreSamplesMs));
            approvalColdOpenTotalSamplesMs = approvalColdOpenTotalSamplesMs == null
                    ? List.of() : Collections.unmodifiableList(new ArrayList<>(approvalColdOpenTotalSamplesMs));
            approvalRecoveryStartSamplesMs = approvalRecoveryStartSamplesMs == null
                    ? List.of() : Collections.unmodifiableList(new ArrayList<>(approvalRecoveryStartSamplesMs));
        }

        ActionParkingMetrics.HarnessSuspensionDelta toDelta() {
            return new ActionParkingMetrics.HarnessSuspensionDelta(
                    cleanSuspensions, revertedAttempts, eligibilityFailures, blockedTeardowns,
                    reconciledGates, openBusyRefusals, coldOpens, parkRefusals,
                    approvalColdOpenStoreSamplesMs, approvalColdOpenTotalSamplesMs,
                    approvalRecoveryStartSamplesMs);
        }
    }

    /**
     * {@code capabilities} is the poller's own capabilities document.
     * {@code preparationSlots}: how many package preparations it can take now.
     * {@code freeImportSlots}: how many cloud JSONL Session imports it can take now; null when unsupported.
     * {@code startedClaims}: its claims whose load it has started; null from a Harness that sends none.
     * {@code turnSlots}: how many more Turns it can start now; null from a Harness without a Turn limit, which
     * receives its prompts as they come.
     * {@code suspension}: optional unacknowledged suspension deltas and reopen latency samples from the poller.
     */
    @JsonIgnoreProperties(ignoreUnknown = true)
    public record Poll(String instanceId, String bootId, String capabilityDigest, List<String> features,
            int freeSlots, long waitMillis, JsonNode capabilities, int preparationSlots,
            List<StartedClaim> startedClaims, Integer turnSlots, SuspensionReport suspension,
            Integer freeImportSlots) {
        public Poll(String instanceId, String bootId, String capabilityDigest, List<String> features,
                int freeSlots, long waitMillis) {
            this(instanceId, bootId, capabilityDigest, features, freeSlots, waitMillis, null, 0, null, null, null,
                    null);
        }

        public Poll(String instanceId, String bootId, String capabilityDigest, List<String> features,
                int freeSlots, long waitMillis, JsonNode capabilities) {
            this(instanceId, bootId, capabilityDigest, features, freeSlots, waitMillis, capabilities, 0, null, null,
                    null, null);
        }

        public Poll(String instanceId, String bootId, String capabilityDigest, List<String> features,
                int freeSlots, long waitMillis, JsonNode capabilities, int preparationSlots) {
            this(instanceId, bootId, capabilityDigest, features, freeSlots, waitMillis, capabilities,
                    preparationSlots, null, null, null, null);
        }

        public Poll(String instanceId, String bootId, String capabilityDigest, List<String> features,
                int freeSlots, long waitMillis, JsonNode capabilities, int preparationSlots,
                List<StartedClaim> startedClaims) {
            this(instanceId, bootId, capabilityDigest, features, freeSlots, waitMillis, capabilities,
                    preparationSlots, startedClaims, null, null, null);
        }

        public Poll(String instanceId, String bootId, String capabilityDigest, List<String> features,
                int freeSlots, long waitMillis, JsonNode capabilities, int preparationSlots,
                List<StartedClaim> startedClaims, Integer turnSlots) {
            this(instanceId, bootId, capabilityDigest, features, freeSlots, waitMillis, capabilities,
                    preparationSlots, startedClaims, turnSlots, null, null);
        }

        public Poll(String instanceId, String bootId, String capabilityDigest, List<String> features,
                int freeSlots, long waitMillis, JsonNode capabilities, int preparationSlots,
                List<StartedClaim> startedClaims, Integer turnSlots, SuspensionReport suspension) {
            this(instanceId, bootId, capabilityDigest, features, freeSlots, waitMillis, capabilities,
                    preparationSlots, startedClaims, turnSlots, suspension, null);
        }
    }

    @JsonIgnoreProperties(ignoreUnknown = true)
    public record StartedClaim(String tenantId, String sessionId, long placementEpoch) {
    }

    /**
     * A null {@code load} is a placement-only claim of a Session without a managed head, or of one pending close,
     * archive or delete, which its lifecycle operation loads through the claimer's poll.
     */
    public record ClaimOffer(String tenantId, String sessionId, long placementEpoch, long reservedUntil,
            Map<String, Object> load) {
    }

    /**
     * {@code answer}: whether the offers answer a poll at once; a placement-only re-offer alone does not, nor one
     * whose load the poller has started.
     */
    private record Offers(List<ClaimOffer> claims, boolean answer) {
        static final Offers NONE = new Offers(List.of(), false);
        // Ends an older poll with no claims, so a live process polls again at once and claims on that poll.
        static final Offers HAND_BACK = new Offers(List.of(), true);
    }

    /** {@code sessionId} is null for Session-free work, such as a package preparation. */
    public record RequestItem(String requestId, String tenantId, String sessionId, long placementEpoch,
            String method, String path, Map<String, String> headers, byte[] body, long deadline) {
    }

    /** {@code bootLeaseEpoch}: the boot's lease epoch, for a poller that negotiated {@code boot-lease/1}. */
    public record Reply(List<ClaimOffer> claims, List<RequestItem> requests,
            @JsonInclude(JsonInclude.Include.NON_NULL) Long bootLeaseEpoch) {
        public static final Reply EMPTY = new Reply(List.of(), List.of());

        public Reply(List<ClaimOffer> claims, List<RequestItem> requests) {
            this(claims, requests, null);
        }

        Reply withBootLeaseEpoch(long epoch) {
            return new Reply(claims, requests, epoch);
        }
    }

    @JsonIgnoreProperties(ignoreUnknown = true)
    public record RequestReply(String tenantId, String instanceId, String bootId, int status,
            Map<String, String> headers, byte[] body) {
    }

    /** A claim the poller's own load refused before it acquired a writer. */
    @JsonIgnoreProperties(ignoreUnknown = true)
    public record ClaimRefusal(String tenantId, String sessionId, long placementEpoch, String instanceId,
            String bootId) {
    }

    private record ProcessKey(String instanceId, String bootId) {
    }

    private record Waiter(ProcessKey key, Poll poll, long deadline, long arrived, AtomicBoolean checked,
            AtomicBoolean refresh, AtomicLong deliveryRetryAfter, CompletableFuture<Reply> reply) {
    }

    private record BootRenewal(long at, long epoch) {
    }

    @Autowired
    public HarnessWorkPoll(HarnessPlacementStore placements, HarnessRequestStore requests, HarnessBootLeaseStore boots,
            HarnessConnector harness, ManagedAgentSettings settings) {
        this(placements, requests, boots, harness, settings, System::nanoTime);
    }

    HarnessWorkPoll(HarnessPlacementStore placements, HarnessRequestStore requests, HarnessBootLeaseStore boots,
            HarnessConnector harness, ManagedAgentSettings settings, LongSupplier nanoClock) {
        this.nanoClock = nanoClock;
        this.placements = placements;
        this.requests = requests;
        this.boots = boots;
        this.harness = harness;
        this.settings = settings;
        this.credentials = new WriterCredentialPolicy(settings);
        this.bodyCredentials = new HolderRequestCredentials(credentials, settings.getHarness().getToken());
        harness.onClaimDemand(this::wake);
        harness.onRequestQueued(this::wake);
        poller.scheduleWithFixedDelay(this::tick, TICK_MILLIS, TICK_MILLIS, TimeUnit.MILLISECONDS);
    }

    /** Delivers package preparations with signed links to their objects; without it no poller receives one. */
    @Autowired(required = false)
    public void usePackagePreparationLinks(ToolPublicationObjectStore objects) {
        links = new PackagePreparationLinks(objects);
    }

    /** Delivers cloud JSONL Session imports to pollers advertising {@code hosted-session-import/1}. */
    @Autowired(required = false)
    public void useSessionImports(SessionImportWorkSource value) {
        this.sessionImports = value;
        if (value != null) {
            value.onWakeRequested(this::wake);
        }
    }

    @Autowired(required = false)
    public void configureActionParkingMetrics(ActionParkingMetrics value) {
        this.actionParkingMetrics = value == null ? ActionParkingMetrics.NOOP : value;
    }

    @Override
    public void start() {
        running.set(true);
    }

    @Override
    public void stop() {
        if (!running.compareAndSet(true, false)) {
            return;
        }
        releaseOpenWaiters();
    }

    @Override
    public boolean isRunning() {
        return running.get();
    }

    @Override
    public int getPhase() {
        // Stop before WebServerGracefulShutdownLifecycle (DEFAULT_PHASE - 1024) so idle long-poll
        // requests complete immediately instead of stalling Tomcat graceful shutdown up to 20 s.
        return SmartLifecycle.DEFAULT_PHASE;
    }

    private void releaseOpenWaiters() {
        for (Map.Entry<ProcessKey, Waiter> entry : waiters.entrySet()) {
            if (waiters.remove(entry.getKey(), entry.getValue())) {
                entry.getValue().reply().complete(Reply.EMPTY);
            }
        }
    }

    @PreDestroy
    void shutdown() {
        stop();
        poller.shutdownNow();
        attempts.shutdownNow();
    }

    /** Answers with claims at once when there are any, otherwise when one appears or the wait elapses. */
    public CompletableFuture<Reply> poll(String token, Poll poll) {
        byte[] capabilities = authenticate(token, poll);
        if (!running.get()) {
            return CompletableFuture.completedFuture(Reply.EMPTY);
        }
        harness.recordHolderPoller(poll.instanceId(), poll.bootId(), capabilities);
        Long bootEpoch = poll.features().contains(BOOT_LEASE_FEATURE) ? renewBootLease(poll) : null;
        if (poll.suspension() != null) {
            try {
                actionParkingMetrics.recordHarnessSuspension(poll.suspension().toDelta());
            } catch (RuntimeException error) {
                LOG.warn("Action parking metrics failed on work poll", error);
            }
        }
        long wait = Math.min(Math.max(poll.waitMillis(), 0), MAX_WAIT_MILLIS);
        var key = new ProcessKey(poll.instanceId(), poll.bootId());
        var reply = new CompletableFuture<Reply>();
        // Positive deadlines do not depend on saturated workers; zero-wait polls still get one offer attempt.
        // A reservation committed after the timeout remains re-offerable on the next poll.
        if (wait > 0) {
            reply.completeOnTimeout(Reply.EMPTY, wait, TimeUnit.MILLISECONDS);
        }
        long arrived = nanoClock.getAsLong();
        var waiter = new Waiter(key, poll, System.currentTimeMillis() + wait, arrived,
                new AtomicBoolean(), new AtomicBoolean(), new AtomicLong(arrived), reply);
        // One open poll per process: a newer poll supersedes an older one, whose caller has given up,
        // so the same reserved claim is never offered twice and free slots are never counted twice.
        Waiter older = waiters.put(key, waiter);
        if (older != null) {
            older.reply().complete(Reply.EMPTY);
        }
        if (!running.get()) {
            if (waiters.remove(key, waiter)) {
                waiter.reply().complete(Reply.EMPTY);
            }
            return bootEpoch == null ? waiter.reply()
                    : waiter.reply().thenApply(answer -> answer.withBootLeaseEpoch(bootEpoch));
        }
        submitAttempt(() -> attempt(waiter));
        return bootEpoch == null ? waiter.reply()
                : waiter.reply().thenApply(answer -> answer.withBootLeaseEpoch(bootEpoch));
    }

    private long renewBootLease(Poll poll) {
        long now = System.nanoTime();
        BootRenewal last = bootRenewals.get(poll.bootId());
        if (last != null && now - last.at() < BOOT_RENEW_NANOS) {
            return last.epoch();
        }
        long epoch = boots.renew(poll.bootId(), poll.instanceId());
        bootRenewals.values().removeIf(renewal -> now - renewal.at() >= BOOT_RENEW_NANOS);
        bootRenewals.put(poll.bootId(), new BootRenewal(now, epoch));
        return epoch;
    }

    /** Records the holder's reply to a request it received in a poll; a request no longer open refuses it. */
    public void reply(String token, String requestId, RequestReply reply) {
        authenticate(token, reply.instanceId(), reply.bootId(), true);
        if (reply.status() < 100 || reply.status() > 599
                || reply.body() != null && reply.body().length > MAX_REPLY_BODY_BYTES) {
            throw new ManagedAgentException(400, "harness_request_reply_invalid", "The Harness request reply is invalid.");
        }
        SessionImportWorkSource imports = this.sessionImports;
        if (imports != null && imports.onDispatchReply(reply.tenantId(), requestId,
                reply.instanceId(), reply.bootId(), reply.status(), reply.body())) {
            Waiter waiting = waiters.get(new ProcessKey(reply.instanceId(), reply.bootId()));
            if (waiting != null && Integer.valueOf(0).equals(waiting.poll().freeImportSlots())
                    && waiting.poll().features().contains(SessionImportWorkSource.FEATURE)
                    && waiting.refresh().compareAndSet(false, true)) {
                submitAttempt(() -> check(waiting));
            }
            return;
        }
        var answer = new HarnessRequestStore.Reply(reply.status(),
                reply.headers() == null ? Map.of() : reply.headers(), reply.body());
        if (!requests.reply(reply.tenantId(), requestId, reply.bootId(), answer)) {
            throw new ManagedAgentException(409, "harness_request_not_open",
                    "The Harness request no longer accepts this reply.");
        }
        harness.requestAnswered(reply.tenantId(), requestId);
        // A poller suppresses preparationSlots to 0 while any earlier request is unanswered;
        // once a reply lands, release that parked poll through check() so the next poll can
        // advertise freed preparation slots immediately instead of waiting out the 20s long poll.
        Waiter waiting = waiters.get(new ProcessKey(reply.instanceId(), reply.bootId()));
        if (links != null && waiting != null && waiting.poll().preparationSlots() == 0
                && waiting.poll().features().contains(PackagePreparationLinks.FEATURE)
                && waiting.refresh().compareAndSet(false, true)) {
            submitAttempt(() -> check(waiting));
        }
    }

    /**
     * Lapses a claim its poller refused, so another poller can claim the Session at once; a refusal of a claim
     * already consumed, lapsed or superseded changes nothing. Each instance's tick then sees the demand unreserved.
     */
    public void abandon(String token, ClaimRefusal refusal) {
        authenticate(token, refusal.instanceId(), refusal.bootId(), true);
        if (placements.abandonClaim(refusal.tenantId(), refusal.sessionId(), refusal.instanceId(), refusal.bootId(),
                refusal.placementEpoch())) {
            LOG.info("work poll abandoned a refused claim tenant={} session={} epoch={} instance={}",
                    refusal.tenantId(), refusal.sessionId(), refusal.placementEpoch(), refusal.instanceId());
        }
    }

    private byte[] authenticate(String token, Poll poll) {
        var expected = settings.getHarness();
        byte[] capabilities = poll.capabilities() != null && poll.capabilities().isObject()
                ? poll.capabilities().toString().getBytes(StandardCharsets.UTF_8) : null;
        authenticate(token, poll.instanceId(), poll.bootId(),
                expected.getCapabilityDigest().equals(poll.capabilityDigest())
                        && poll.features() != null && poll.features().containsAll(REQUIRED_FEATURES)
                        && poll.freeSlots() >= 0 && poll.freeSlots() <= MAX_SLOTS
                        && poll.preparationSlots() >= 0 && poll.preparationSlots() <= MAX_SLOTS
                        && (poll.freeImportSlots() == null
                                || poll.freeImportSlots() >= 0 && poll.freeImportSlots() <= MAX_SLOTS)
                        && (poll.startedClaims() == null || poll.startedClaims().size() <= MAX_SLOTS)
                        && (poll.turnSlots() == null || poll.turnSlots() >= 0 && poll.turnSlots() <= MAX_SLOTS)
                        && validSuspension(poll.suspension())
                        && capabilities != null && capabilities.length <= MAX_CAPABILITIES_BYTES);
        return capabilities;
    }

    private static boolean validSuspension(SuspensionReport report) {
        if (report == null) {
            return true;
        }
        if (report.cleanSuspensions() < 0 || report.revertedAttempts() < 0
                || report.eligibilityFailures() < 0 || report.blockedTeardowns() < 0
                || report.reconciledGates() < 0 || report.openBusyRefusals() < 0
                || report.coldOpens() < 0) {
            return false;
        }
        if (report.parkRefusals().size() > MAX_SUSPENSION_ENTRIES) {
            return false;
        }
        for (var entry : report.parkRefusals().entrySet()) {
            String key = entry.getKey();
            Long count = entry.getValue();
            if (key == null || key.isBlank() || key.length() > MAX_REFUSAL_REASON_LENGTH
                    || count == null || count < 0) {
                return false;
            }
        }
        return validSamples(report.approvalColdOpenStoreSamplesMs())
                && validSamples(report.approvalColdOpenTotalSamplesMs())
                && validSamples(report.approvalRecoveryStartSamplesMs());
    }

    private static boolean validSamples(List<Long> samples) {
        if (samples.size() > MAX_SUSPENSION_ENTRIES) {
            return false;
        }
        for (Long sample : samples) {
            if (sample == null || sample < 0) {
                return false;
            }
        }
        return true;
    }

    private void authenticate(String token, String instanceId, String bootId, boolean valid) {
        var expected = settings.getHarness();
        valid = valid && token != null && !expected.getToken().isBlank()
                && MessageDigest.isEqual(token.getBytes(StandardCharsets.UTF_8),
                        expected.getToken().getBytes(StandardCharsets.UTF_8));
        try {
            BrokerValues.requireInstanceId(instanceId, "instanceId");
            BrokerValues.requireShortId(bootId, "bootId");
        } catch (IllegalArgumentException invalid) {
            valid = false;
        }
        if (!valid) {
            throw new ManagedAgentException(403, "harness_work_poller_refused", "The Harness work poller was refused.");
        }
    }

    private void submitAttempt(Runnable task) {
        try {
            attempts.execute(task);
        } catch (RejectedExecutionException ignored) {
            // Shutting down; open waiters are already completed or cancelled.
        }
    }

    private void wake() {
        // One pending sweep at a time; it only adds checks, so each waiter's recheck chain stays single.
        if (wakePending.compareAndSet(false, true)) {
            submitAttempt(() -> {
                wakePending.set(false);
                waiters.values().forEach(waiter -> submitAttempt(() -> check(waiter)));
            });
        }
    }

    /** Checks only the open poll of the boot a request was queued for, since no other poll can deliver it. */
    private void wake(String bootId) {
        for (Waiter waiter : waiters.values()) {
            if (waiter.key().bootId().equals(bootId)) {
                submitAttempt(() -> check(waiter));
            }
        }
    }

    /**
     * Wakes the waiters with work, while any poll is open: one query finds the boots among them with a pending
     * item, other than a Turn start for a boot that reported no free Turn slot, and every 250 ms one reads the
     * unreserved claim demand, whose change wakes every waiter, since any may claim it. Demand that stays
     * unclaimable leaves the mark unchanged, so it wakes no one again.
     */
    private void tick() {
        if (waiters.isEmpty()) {
            return;
        }
        boolean demandTick = ++ticks % DEMAND_TICKS == 0;
        try {
            Set<String> boots = new HashSet<>();
            Set<String> full = new HashSet<>();
            waiters.values().forEach(waiter -> {
                boots.add(waiter.key().bootId());
                if (Integer.valueOf(0).equals(waiter.poll().turnSlots())) {
                    full.add(waiter.key().bootId());
                }
            });
            Set<String> pending = boots.isEmpty() ? Set.of() : requests.findPendingBoots(boots, full);
            boolean preparations = demandTick
                    && waiters.values().stream().anyMatch(waiter -> preparing(waiter.poll()))
                    && requests.hasPendingUnaddressed();
            SessionImportWorkSource imports = this.sessionImports;
            boolean importsDue = demandTick
                    && imports != null
                    && waiters.values().stream().anyMatch(waiter -> importing(waiter.poll()))
                    && imports.hasDueImports();
            boolean demanded = false;
            if (demandTick) {
                DemandMark mark = placements.unreservedDemand();
                demanded = !Objects.equals(mark, demand);
                demand = mark;
            }
            long now = nanoClock.getAsLong();
            for (Waiter waiter : waiters.values()) {
                boolean pendingReady = pending.contains(waiter.key().bootId())
                        && now - waiter.deliveryRetryAfter().get() >= 0;
                if (demanded || pendingReady
                        || preparations && preparing(waiter.poll())
                        || importsDue && importing(waiter.poll())) {
                    submitAttempt(() -> check(waiter));
                }
            }
        } catch (RuntimeException failure) {
            // Each waiter still checks on its own, and logs what fails there.
            LOG.debug("work poll tick failed failure={}", failure.getMessage(), failure);
        }
    }

    private void attempt(Waiter waiter) {
        if (!check(waiter)) {
            try {
                poller.schedule(() -> submitAttempt(() -> attempt(waiter)), RECHECK_MILLIS, TimeUnit.MILLISECONDS);
            } catch (RejectedExecutionException ignored) {
                // Shutting down; waiter will be aborted.
            }
        }
    }

    /** Answers the waiter when it has claims or its wait elapsed; false while it keeps waiting. */
    private boolean check(Waiter waiter) {
        if (waiter.reply().isDone()) {
            waiters.remove(waiter.key(), waiter);
            return true;
        }
        // Worker threads keep unrelated offer attempts moving during a blocked store call. This separate
        // ownership map still serializes attempts for a process when supersession replaces its waiter.
        if (inFlight.putIfAbsent(waiter.key(), waiter) != null) {
            missed.add(waiter.key());
            // The check in flight may have ended in between without seeing this flag; then this one runs itself.
            if (inFlight.putIfAbsent(waiter.key(), waiter) != null) {
                return false;
            }
            missed.remove(waiter.key());
        }
        try {
            if (waiter.reply().isDone() || waiters.get(waiter.key()) != waiter) {
                waiters.remove(waiter.key(), waiter);
                return true;
            }
            boolean fresh = !waiter.checked().getAndSet(true)
                    || nanoClock.getAsLong() - waiter.arrived() < CLAIM_FRESH_NANOS;
            Boolean[] operatorDrainingCache = new Boolean[1];
            Offers offers;
            try {
                offers = offers(waiter.poll(), fresh, operatorDrainingCache);
            } catch (RuntimeException failure) {
                LOG.warn("work poll attempt failed instance={} failure={}", waiter.poll().instanceId(),
                        failure.getMessage(), failure);
                offers = Offers.NONE;
            }
            List<Request> delivered = List.of();
            List<RequestItem> items = List.of();
            try {
                delivered = deliver(waiter.poll());
                items = items(waiter.poll(), delivered);
                waiter.deliveryRetryAfter().set(nanoClock.getAsLong());
            } catch (RuntimeException failure) {
                waiter.deliveryRetryAfter().set(nanoClock.getAsLong() + DELIVERY_FAILURE_BACKOFF_NANOS);
                LOG.warn("work poll could not deliver requests instance={} failure={}", waiter.poll().instanceId(),
                        failure.getMessage(), failure);
                undeliver(waiter.poll(), delivered);
                delivered = List.of();
                items = List.of();
            }
            List<RequestItem> importItems = List.of();
            boolean handBackForImport = false;
            SessionImportWorkSource imports = this.sessionImports;
            if (imports != null && importing(waiter.poll(), operatorDrainingCache)) {
                try {
                    if (imports.hasDueImports()) {
                        if (fresh && !waiter.reply().isDone()) {
                            importItems = imports.claimForPoll(waiter.poll().instanceId(), waiter.poll().bootId(),
                                    Math.min(waiter.poll().freeImportSlots(), MAX_IMPORTS));
                        } else if (!fresh) {
                            handBackForImport = true;
                        }
                    }
                } catch (RuntimeException failure) {
                    LOG.warn("work poll could not claim session imports instance={} failure={}",
                            waiter.poll().instanceId(), failure.getMessage(), failure);
                }
            }
            List<RequestItem> allItems = importItems.isEmpty() ? items : mergeItems(items, importItems);
            if (offers.answer() || handBackForImport || !allItems.isEmpty() || waiter.refresh().get()
                    || System.currentTimeMillis() >= waiter.deadline()) {
                waiters.remove(waiter.key(), waiter);
                if (!waiter.reply().complete(new Reply(offers.claims(), allItems))) {
                    if (!delivered.isEmpty()) {
                        undeliver(waiter.poll(), delivered);
                    }
                    if (!importItems.isEmpty() && imports != null) {
                        imports.onUndelivered(waiter.poll().instanceId(), waiter.poll().bootId(), importItems);
                    }
                }
                return true;
            }
            return false;
        } finally {
            inFlight.remove(waiter.key(), waiter);
            if (missed.remove(waiter.key())) {
                // What woke the skipped check may have come after this one read the store.
                Waiter current = waiters.get(waiter.key());
                if (current != null) {
                    submitAttempt(() -> check(current));
                }
            }
        }
    }

    private Offers offers(Poll poll, boolean fresh, Boolean[] operatorDrainingCache) {
        List<ClaimOffer> offers = new ArrayList<>();
        boolean answer = false;
        // Re-offering an existing reservation is recovery, not new-work admission:
        // a draining or zero-slot poller can receive it, but cannot claim more.
        if (harness.acceptsWorkPullReoffers(poll.instanceId(), poll.bootId())) {
            List<Claim> held = placements.findReservedClaims(poll.instanceId(), poll.bootId(), MAX_SLOTS);
            for (Claim claim : held) {
                if (!claim.loads()) {
                    // The claimer has nothing to do until the caller's create arrives through this poll.
                    offers.add(offer(claim, null));
                    continue;
                }
                Map<String, Object> load = load(claim.placement());
                if (load != null) {
                    offers.add(offer(claim, load));
                    // A claim whose load the poller started leaves with the next reply sent for another reason.
                    answer |= !started(poll, claim.placement());
                }
            }
        }
        int remaining = poll.freeSlots() - offers.size();
        if (remaining <= 0
                || !harness.acceptsWorkPullClaims(poll.instanceId(), poll.bootId())
                || isOperatorDraining(poll.instanceId(), operatorDrainingCache)) {
            return new Offers(offers, answer);
        }
        // Re-offers and requests still leave while another poll claims.
        if (!claiming.tryLock()) {
            claimsSkipped.set(true);
            // The claimer may have ended without seeing the flag; then this poll claims itself.
            if (!claiming.tryLock()) {
                return new Offers(offers, answer);
            }
        }
        try {
            List<Candidate> candidates = placements.findClaimCandidates(MAX_SLOTS);
            if (!fresh) {
                // A crashed process never polls again, so nothing is reserved for it.
                return candidates.stream().anyMatch(candidate -> serves(next(poll, candidate), candidate))
                        ? Offers.HAND_BACK : new Offers(offers, answer);
            }
            Map<String, Deque<Candidate>> waiting = new LinkedHashMap<>();
            candidates.forEach(candidate -> waiting.computeIfAbsent(candidate.placement().tenantId(),
                    tenant -> new ArrayDeque<>()).add(candidate));
            // A tenant that starts waiting joins behind those already waiting, so none is passed over for good.
            rotation.retainAll(waiting.keySet());
            rotation.addAll(waiting.keySet());
            while (!waiting.isEmpty() && offers.size() < poll.freeSlots()) {
                String tenant = rotation.stream().filter(waiting::containsKey).findFirst().orElseThrow();
                ClaimOffer offer = claim(poll, waiting.get(tenant).remove());
                if (waiting.get(tenant).isEmpty()) {
                    waiting.remove(tenant);
                }
                if (offer != null) {
                    offers.add(offer);
                    answer = true;
                    // Only a claim uses up the tenant's place.
                    rotation.remove(tenant);
                    rotation.add(tenant);
                }
            }
        } finally {
            claiming.unlock();
            if (claimsSkipped.getAndSet(false)) {
                wake();
            }
        }
        return new Offers(offers, answer);
    }

    /** Claims one candidate, or null when it is skipped. A candidate the claimer does not load is claimed with no load. */
    private ClaimOffer claim(Poll poll, Candidate candidate) {
        Placement current = candidate.placement();
        // Preflight eligibility and any load before reserving. A same-boot lifecycle claim
        // can retain the previous epoch, and lifecycle claims carry no poll-driven load.
        Placement next = next(poll, candidate);
        if (!serves(next, candidate)) {
            return null;
        }
        Map<String, Object> load = candidate.loads() ? load(next) : null;
        if (candidate.loads() && load == null) {
            return null;
        }
        Claim claim;
        try {
            claim = candidate.lifecycle() == null
                    ? placements.claim(current.tenantId(), current.sessionId(), current,
                            poll.instanceId(), poll.bootId())
                    : placements.claimForLifecycle(current, candidate.lifecycle(), poll.instanceId(), poll.bootId());
        } catch (ManagedAgentException refused) {
            if (!SKIPPED_CLAIMS.contains(refused.getCode())) {
                throw refused;
            }
            return null;
        }
        if (claim == null) {
            return null;
        }
        if (claim.loads() && (load == null || !claim.placement().equals(next))) {
            load = load(claim.placement());
            if (load == null) {
                return null;
            }
        }
        return offer(claim, load);
    }

    private static Placement next(Poll poll, Candidate candidate) {
        Placement current = candidate.placement();
        return new Placement(current.tenantId(), current.sessionId(), current.workspaceId(),
                poll.instanceId(), poll.bootId(), current.epoch() + 1, "ACTIVE");
    }

    private List<Request> deliver(Poll poll) {
        List<Request> delivered = new ArrayList<>(requests.deliver(poll.bootId(), MAX_REQUESTS, MAX_REQUEST_BYTES,
                poll.turnSlots()));
        if (preparing(poll)) {
            try {
                delivered.addAll(requests.deliverUnaddressed(poll.bootId(),
                        Math.min(poll.preparationSlots(), MAX_PREPARATIONS)));
            } catch (RuntimeException failure) {
                // The holder's own items still leave; the preparations stay pending for any poller.
                LOG.warn("work poll could not deliver package preparations instance={} failure={}",
                        poll.instanceId(), failure.getMessage(), failure);
            }
        }
        return delivered;
    }

    /** Whether this poller takes package preparations now. */
    private boolean preparing(Poll poll) {
        return links != null && poll.preparationSlots() > 0 && poll.features().contains(PackagePreparationLinks.FEATURE)
                && harness.acceptsPackagePreparation(poll.instanceId(), poll.bootId());
    }

    /** Whether this poller takes cloud JSONL Session imports now. */
    private boolean importing(Poll poll) {
        return importing(poll, null);
    }

    private boolean importing(Poll poll, @Nullable Boolean[] operatorDrainingCache) {
        return sessionImports != null
                && poll.freeImportSlots() != null && poll.freeImportSlots() > 0
                && poll.features().contains(SessionImportWorkSource.FEATURE)
                && harness.acceptsWorkPullClaims(poll.instanceId(), poll.bootId())
                && !isOperatorDraining(poll.instanceId(), operatorDrainingCache);
    }

    private boolean isOperatorDraining(String instanceId, @Nullable Boolean[] cache) {
        if (cache != null && cache[0] != null) {
            return cache[0];
        }
        ManagedOpsAuditPort audit = this.opsAuditPort;
        boolean draining = audit != null && audit.isHarnessDraining(instanceId);
        if (cache != null) {
            cache[0] = draining;
        }
        return draining;
    }

    private static List<RequestItem> mergeItems(List<RequestItem> base, List<RequestItem> extra) {
        if (base.isEmpty()) {
            return extra;
        }
        List<RequestItem> merged = new ArrayList<>(base.size() + extra.size());
        merged.addAll(base);
        merged.addAll(extra);
        return List.copyOf(merged);
    }

    /** A poll that ended while this attempt ran never carried its requests, so the next poll gets them. */
    private void undeliver(Poll poll, List<Request> delivered) {
        try {
            requests.undeliver(poll.bootId(), delivered);
        } catch (RuntimeException failure) {
            LOG.warn("work poll could not return undelivered requests instance={} failure={}", poll.instanceId(),
                    failure.getMessage(), failure);
        }
    }

    /** The channel stored each body without its credentials; the writer token is issued for the delivering placement. */
    private List<RequestItem> items(Poll poll, List<Request> delivered) {
        List<RequestItem> items = new ArrayList<>(delivered.size());
        var workspaces = new AtomicReference<Map<SessionKey, String>>();
        for (int index = 0; index < delivered.size(); index++) {
            Request request = delivered.get(index);
            if (request.sessionId() == null) {
                byte[] body;
                try {
                    body = links.restore(request.requestId(), request.exchange().path(), request.exchange().body(),
                            request.deadline());
                } catch (RuntimeException failure) {
                    // Fails this preparation at once, rather than every poll that would deliver it.
                    LOG.warn("work poll could not sign package preparation links request={} failure={}",
                            request.requestId(), failure.getMessage(), failure);
                    requests.close(request.tenantId(), request.requestId());
                    continue;
                }
                items.add(new RequestItem(request.requestId(), request.tenantId(), null, 0,
                        request.exchange().method(), request.exchange().path(),
                        PackagePreparationLinks.headers(request.exchange().headers(), poll.bootId()), body,
                        request.deadline()));
                continue;
            }
            int from = index;
            byte[] body = bodyCredentials.restore(request.tenantId(), request.sessionId(), request.exchange().path(),
                    request.exchange().body(), () -> credentials.issue(request.tenantId(),
                            workspace(request, delivered, from, workspaces), request.sessionId(),
                            poll.instanceId(), poll.bootId(), request.placementEpoch()));
            items.add(new RequestItem(request.requestId(), request.tenantId(), request.sessionId(),
                    request.placementEpoch(), request.exchange().method(), request.exchange().path(),
                    request.exchange().headers(), body, request.deadline()));
        }
        return items;
    }

    private String workspace(Request request, List<Request> delivered, int from,
            AtomicReference<Map<SessionKey, String>> cache) {
        Map<SessionKey, String> resolved = cache.get();
        if (resolved == null) {
            Set<SessionKey> sessions = new LinkedHashSet<>();
            for (int index = from; index < delivered.size(); index++) {
                Request candidate = delivered.get(index);
                if (candidate.sessionId() != null) {
                    sessions.add(new SessionKey(candidate.tenantId(), candidate.sessionId()));
                }
            }
            resolved = placements.findPlacedWorkspaces(sessions);
            cache.set(resolved);
        }
        String workspace = resolved.get(new SessionKey(request.tenantId(), request.sessionId()));
        return workspace == null ? settings.getSessionStore().getWorkspaceId() : workspace;
    }

    private boolean serves(Placement placement, Candidate candidate) {
        try {
            return harness.servesClaim(placement, candidate.lifecycle());
        } catch (RuntimeException failure) {
            LOG.warn("work poll could not check a claim tenant={} session={} failure={}",
                    placement.tenantId(), placement.sessionId(), failure.getMessage(), failure);
            return false;
        }
    }

    private Map<String, Object> load(Placement placement) {
        try {
            return harness.claimLoad(placement.tenantId(), placement.sessionId(), placement);
        } catch (RuntimeException failure) {
            LOG.warn("work poll could not build a claim load tenant={} session={} failure={}",
                    placement.tenantId(), placement.sessionId(), failure.getMessage(), failure);
            return null;
        }
    }

    private static boolean started(Poll poll, Placement placement) {
        return poll.startedClaims() != null && poll.startedClaims().contains(
                new StartedClaim(placement.tenantId(), placement.sessionId(), placement.epoch()));
    }

    private static ClaimOffer offer(Claim claim, Map<String, Object> load) {
        Placement placement = claim.placement();
        return new ClaimOffer(placement.tenantId(), placement.sessionId(), placement.epoch(),
                claim.reservedUntil(), load);
    }
}
