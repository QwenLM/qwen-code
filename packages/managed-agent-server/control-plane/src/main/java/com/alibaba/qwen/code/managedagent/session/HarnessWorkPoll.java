package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessCapabilities;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Claim;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Placement;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import jakarta.annotation.PreDestroy;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentMap;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

/** Work pull: hands released Sessions and holder-channel requests to an admitted Harness poller. */
@Service
public class HarnessWorkPoll {
    public static final long MAX_WAIT_MILLIS = 20_000;
    private static final long RECHECK_MILLIS = 500;
    private static final int MAX_SLOTS = 100;
    private static final int ATTEMPT_THREADS = 4;
    private static final List<String> REQUIRED_FEATURES =
            List.of("work-pull/1", "harness-pool-owner/1", "harness-instance-lifecycle/1");
    private static final String HOLDER_CHANNEL = "holder-channel/1";
    private static final String EVENT_INGEST = "event-ingest/1";
    private static final String UUID_PATTERN = "[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-"
            + "[89ab][0-9a-f]{3}-[0-9a-f]{12}";
    private static final Set<String> SKIPPED_CLAIMS = Set.of("harness_owner_still_live",
            "harness_placement_changed", "harness_placement_not_admitted", "session_not_found");
    private static final Logger LOG = LoggerFactory.getLogger(HarnessWorkPoll.class);

    private final HarnessPlacementStore placements;
    private final HarnessConnector harness;
    private final HarnessRequestStore requests;
    private final ManagedAgentSettings settings;
    private final boolean pullEnabled;
    private final boolean eventIngestEnabled;
    private final ConcurrentMap<ProcessKey, Waiter> waiters = new ConcurrentHashMap<>();
    private final ConcurrentMap<ProcessKey, Waiter> inFlight = new ConcurrentHashMap<>();
    private final AtomicBoolean wakePending = new AtomicBoolean();
    private final ScheduledExecutorService poller = Executors.newScheduledThreadPool(ATTEMPT_THREADS, runnable -> {
        Thread thread = new Thread(runnable, "managed-harness-work-poll");
        thread.setDaemon(true);
        return thread;
    });

    public record ProtocolVersions(int current, List<Integer> supported) {
    }

    /** Wire shape of capabilities.hostedHarness, carried by holder-capable pollers. */
    public record HostedCapabilities(ProtocolVersions protocolVersions, String bootId, String instanceId,
            String capabilityDigest, int lifecycleProtocolVersion, List<String> features, int titleProtocolVersion,
            List<String> lifecycleV2Profiles) {
    }

    public record Poll(String instanceId, String bootId, String capabilityDigest, List<String> features,
            int freeSlots, long waitMillis, HostedCapabilities capabilities) {
        public Poll(String instanceId, String bootId, String capabilityDigest, List<String> features,
                int freeSlots, long waitMillis) {
            this(instanceId, bootId, capabilityDigest, features, freeSlots, waitMillis, null);
        }
    }

    public record ClaimOffer(String tenantId, String sessionId, long placementEpoch, long reservedUntil,
            Map<String, Object> load, boolean pullHeld) {
    }

    public record RequestOffer(String requestId, String sessionId, long placementEpoch, String method, String path,
            Map<String, String> headers, String body, long deadline) {
    }

    public record Reply(List<ClaimOffer> claims, List<RequestOffer> requests) {
        public Reply(List<ClaimOffer> claims) {
            this(claims, List.of());
        }
    }

    private record ProcessKey(String instanceId, String bootId) {
    }

    private record Waiter(ProcessKey key, Poll poll, HarnessCapabilities capabilities, long deadline,
            CompletableFuture<Reply> reply) {
    }

    public HarnessWorkPoll(HarnessPlacementStore placements, HarnessConnector harness, ManagedAgentSettings settings,
            HarnessRequestStore requests,
            @Value("${qwen.managed-agent.harness-pull.enabled:false}") boolean pullEnabled,
            @Value("${qwen.managed-agent.event-ingest.enabled:false}") boolean eventIngestEnabled) {
        this.placements = placements;
        this.harness = harness;
        this.requests = requests;
        this.settings = settings;
        this.pullEnabled = pullEnabled;
        this.eventIngestEnabled = eventIngestEnabled;
        if (pullEnabled) {
            harness.onClaimDemand(this::wake);
        }
    }

    @PreDestroy
    void shutdown() {
        poller.shutdownNow();
    }

    /** Answers at once when work exists, otherwise when work appears or the wait elapses. */
    public CompletableFuture<Reply> poll(String token, Poll poll) {
        if (!pullEnabled && (poll.capabilities() == null || poll.features() == null
                || !poll.features().contains(HOLDER_CHANNEL))) {
            throw pullDisabled();
        }
        HarnessCapabilities capabilities = authenticate(token, poll);
        if (!pullEnabled && !placements.hasPullHeldPlacement(poll.instanceId(), poll.bootId())) {
            throw pullDisabled();
        }
        long wait = Math.min(Math.max(poll.waitMillis(), 0), MAX_WAIT_MILLIS);
        var key = new ProcessKey(poll.instanceId(), poll.bootId());
        var reply = new CompletableFuture<Reply>();
        // Positive deadlines do not depend on saturated workers; zero-wait polls still get one offer attempt.
        // A reservation committed after the timeout remains re-offerable on the next poll.
        if (wait > 0) {
            reply.completeOnTimeout(new Reply(List.of()), wait, TimeUnit.MILLISECONDS);
        }
        var waiter = new Waiter(key, poll, capabilities, System.currentTimeMillis() + wait, reply);
        // One open poll per process: a newer poll supersedes an older one, whose caller has given up,
        // so the same reserved claim is never offered twice and free slots are never counted twice.
        Waiter older = waiters.put(key, waiter);
        if (older != null) {
            older.reply().complete(new Reply(List.of()));
        }
        poller.execute(() -> attempt(waiter));
        return waiter.reply();
    }

    private HarnessCapabilities authenticate(String token, Poll poll) {
        var expected = settings.getHarness();
        boolean valid = token != null && !expected.getToken().isBlank()
                && MessageDigest.isEqual(token.getBytes(StandardCharsets.UTF_8),
                        expected.getToken().getBytes(StandardCharsets.UTF_8))
                && expected.getCapabilityDigest().equals(poll.capabilityDigest())
                && poll.features() != null && poll.features().containsAll(REQUIRED_FEATURES)
                && poll.freeSlots() >= 0 && poll.freeSlots() <= MAX_SLOTS;
        try {
            BrokerValues.requireInstanceId(poll.instanceId(), "instanceId");
            BrokerValues.requireShortId(poll.bootId(), "bootId");
        } catch (IllegalArgumentException invalid) {
            valid = false;
        }
        if (poll.features() != null && poll.features().contains(HOLDER_CHANNEL) && poll.capabilities() == null) {
            valid = false;
        }
        HarnessCapabilities capabilities = null;
        if (valid && poll.capabilities() != null) {
            try {
                capabilities = validateCapabilities(poll, expected.getCapabilityDigest());
            } catch (RuntimeException invalid) {
                valid = false;
            }
        }
        if (!valid) {
            throw new ManagedAgentException(403, "harness_work_poller_refused", "The Harness work poller was refused.");
        }
        return capabilities;
    }

    private static HarnessCapabilities validateCapabilities(Poll poll, String configuredDigest) {
        var wire = poll.capabilities();
        var versions = wire.protocolVersions();
        if (versions == null || versions.current() != 1 || versions.supported() == null
                || !versions.supported().contains(1)) {
            throw new IllegalArgumentException("Unsupported Harness protocol");
        }
        List<Integer> supported = List.copyOf(versions.supported());
        BrokerValues.requireInstanceId(wire.instanceId(), "capabilities.instanceId");
        if (!poll.instanceId().equals(wire.instanceId()) || wire.bootId() == null
                || !wire.bootId().matches(UUID_PATTERN) || !poll.bootId().equals(wire.bootId())
                || wire.capabilityDigest() == null || !wire.capabilityDigest().matches("sha256:[0-9a-f]{64}")
                || !configuredDigest.equals(wire.capabilityDigest())
                || !poll.capabilityDigest().equals(wire.capabilityDigest()) || wire.features() == null) {
            throw new IllegalArgumentException("Harness poll capabilities differ");
        }
        var features = new HashSet<>(wire.features());
        if (features.stream().anyMatch(feature -> feature == null || feature.isBlank())
                || features.size() != wire.features().size() || features.size() != poll.features().size()
                || !features.equals(new HashSet<>(poll.features()))) {
            throw new IllegalArgumentException("Harness poll features differ");
        }
        List<String> profiles = wire.lifecycleV2Profiles() == null ? List.of()
                : List.copyOf(wire.lifecycleV2Profiles()).stream().distinct().toList();
        return new HarnessCapabilities(versions.current(), supported, wire.bootId(), wire.instanceId(),
                wire.capabilityDigest(), wire.lifecycleProtocolVersion(), List.copyOf(wire.features()),
                wire.titleProtocolVersion(), profiles);
    }

    private void wake() {
        // One pending sweep at a time; it only adds checks, so each waiter's recheck chain stays single.
        if (wakePending.compareAndSet(false, true)) {
            poller.execute(() -> {
                wakePending.set(false);
                waiters.values().forEach(this::check);
            });
        }
    }

    private void attempt(Waiter waiter) {
        if (!check(waiter)) {
            poller.schedule(() -> attempt(waiter), RECHECK_MILLIS, TimeUnit.MILLISECONDS);
        }
    }

    /** Answers the waiter when it has work or its wait elapsed; false while it keeps waiting. */
    private boolean check(Waiter waiter) {
        if (waiter.reply().isDone()) {
            waiters.remove(waiter.key(), waiter);
            return true;
        }
        // Worker threads keep unrelated offer attempts moving during a blocked store call. This separate
        // ownership map still serializes attempts for a process when supersession replaces its waiter.
        if (inFlight.putIfAbsent(waiter.key(), waiter) != null) {
            return false;
        }
        try {
            if (waiter.reply().isDone() || waiters.get(waiter.key()) != waiter) {
                waiters.remove(waiter.key(), waiter);
                return true;
            }
            Reply offers;
            try {
                offers = offers(waiter.poll(), waiter.capabilities());
            } catch (RuntimeException failure) {
                LOG.warn("work poll attempt failed instance={} failure={}", waiter.poll().instanceId(),
                        failure.getMessage(), failure);
                offers = new Reply(List.of());
            }
            if (!offers.claims().isEmpty() || !offers.requests().isEmpty()
                    || System.currentTimeMillis() >= waiter.deadline()) {
                waiters.remove(waiter.key(), waiter);
                waiter.reply().complete(offers);
                return true;
            }
            return false;
        } finally {
            inFlight.remove(waiter.key(), waiter);
        }
    }

    private Reply offers(Poll poll, HarnessCapabilities capabilities) {
        List<RequestOffer> requests = holderChannel(capabilities) ? requestOffers(poll) : List.of();
        List<ClaimOffer> claims = new ArrayList<>();
        if (pullEnabled) {
            try {
                claimOffers(poll, capabilities, claims);
            } catch (RuntimeException failure) {
                // A claim failure must not discard requests whose delivery has already committed.
                LOG.warn("work poll could not offer claims instance={}", poll.instanceId(), failure);
            }
        }
        return new Reply(claims, requests);
    }

    private static boolean holderChannel(HarnessCapabilities capabilities) {
        return capabilities != null && capabilities.features().contains(HOLDER_CHANNEL);
    }

    private static ManagedAgentException pullDisabled() {
        return new ManagedAgentException(404, "harness_work_poll_disabled", "Harness work pull is disabled.");
    }

    private void claimOffers(Poll poll, HarnessCapabilities capabilities, List<ClaimOffer> offers) {
        boolean holderChannel = holderChannel(capabilities);
        boolean pullHeld = eventIngestEnabled && holderChannel && capabilities.features().contains(EVENT_INGEST);
        // Re-offering an existing reservation is recovery, not new-work admission:
        // a draining or zero-slot member can receive it, but cannot claim more.
        boolean member = !holderChannel && harness.acceptsWorkPullReoffers(poll.instanceId(), poll.bootId());
        if (holderChannel || member) {
            List<Claim> held = placements.findReservedClaims(poll.instanceId(), poll.bootId(), MAX_SLOTS);
            for (Claim claim : held) {
                if (holderChannel && !claim.placement().pullHeld()
                        && !harness.acceptsWorkPullReoffers(poll.instanceId(), poll.bootId())) {
                    continue;
                }
                Map<String, Object> load = load(claim.placement(), capabilities);
                if (load != null) {
                    offers.add(offer(claim, load));
                }
            }
        }
        if (offers.size() >= poll.freeSlots()
                || !pullHeld && !harness.acceptsWorkPullClaims(poll.instanceId(), poll.bootId())) {
            return;
        }
        for (Placement candidate : placements.findClaimCandidates(MAX_SLOTS)) {
            if (offers.size() >= poll.freeSlots()) {
                break;
            }
            // The load is built for the placement the claim will create, so a Session that cannot
            // be loaded is never claimed; the takeover always advances the epoch by one.
            Placement next = new Placement(candidate.tenantId(), candidate.sessionId(), candidate.workspaceId(),
                    poll.instanceId(), poll.bootId(), candidate.epoch() + 1, "ACTIVE", pullHeld);
            Map<String, Object> load = load(next, capabilities);
            if (load == null) {
                continue;
            }
            Claim claim;
            try {
                // Keep the original call for digest-only and non-holder claims; it persists pullHeld=false.
                claim = pullHeld ? placements.claim(candidate.tenantId(), candidate.sessionId(), candidate,
                        poll.instanceId(), poll.bootId(), true)
                        : placements.claim(candidate.tenantId(), candidate.sessionId(), candidate,
                                poll.instanceId(), poll.bootId());
            } catch (ManagedAgentException refused) {
                if (!SKIPPED_CLAIMS.contains(refused.getCode())) {
                    throw refused;
                }
                continue;
            }
            if (!claim.placement().equals(next)) {
                load = load(claim.placement(), capabilities);
            }
            if (load != null) {
                offers.add(offer(claim, load));
            }
        }
    }

    private List<RequestOffer> requestOffers(Poll poll) {
        return requests.deliver(poll.instanceId(), poll.bootId()).stream()
                .map(request -> new RequestOffer(request.requestId(), request.sessionId(), request.placementEpoch(),
                        request.method(), request.path(), request.headers(), request.body() == null ? null
                                : Base64.getEncoder().encodeToString(request.body()), request.deadline()))
                .toList();
    }

    private Map<String, Object> load(Placement placement, HarnessCapabilities capabilities) {
        try {
            return capabilities == null ? harness.claimLoad(placement.tenantId(), placement.sessionId(), placement)
                    : harness.claimLoad(placement.tenantId(), placement.sessionId(), placement, capabilities);
        } catch (RuntimeException failure) {
            LOG.warn("work poll could not build a claim load tenant={} session={} failure={}",
                    placement.tenantId(), placement.sessionId(), failure.getMessage(), failure);
            return null;
        }
    }

    private static ClaimOffer offer(Claim claim, Map<String, Object> load) {
        Placement placement = claim.placement();
        return new ClaimOffer(placement.tenantId(), placement.sessionId(), placement.epoch(),
                claim.reservedUntil(), load, placement.pullHeld());
    }
}
