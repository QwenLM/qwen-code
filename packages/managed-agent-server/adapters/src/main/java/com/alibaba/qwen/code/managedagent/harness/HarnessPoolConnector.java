package com.alibaba.qwen.code.managedagent.harness;

import com.alibaba.qwen.code.daemon.DaemonTransportException;
import com.alibaba.qwen.code.daemon.HostedHarnessCapabilities;
import com.alibaba.qwen.code.daemon.HostedHarnessClient;
import com.alibaba.qwen.code.daemon.HostedHarnessGenerationException;
import com.alibaba.qwen.code.daemon.HostedHarnessPlacement;
import com.alibaba.qwen.code.daemon.MutationOutcomeUnknownException;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessClaimWait;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedMetrics;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TurnPhaseTimingCollector;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessAttachmentLostFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessPreparationFailure;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionKey;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.HarnessContract;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Holder;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.LifecycleClaim;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Placement;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.SharedContract;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionSkills;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.fasterxml.jackson.databind.JsonNode;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.io.InputStream;
import java.net.URI;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.TreeSet;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.locks.ReentrantLock;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import java.util.function.Function;
import java.util.function.LongSupplier;
import java.util.function.Supplier;
import java.util.stream.Collectors;
import java.util.stream.Stream;

/** Sticky pull-only routing over independently fenced Hosted Harness pollers. */
public class HarnessPoolConnector implements HarnessConnector {
    private static final Logger LOG = LoggerFactory.getLogger(HarnessPoolConnector.class);
    // A pull holder is reached through its work poll, never at an address.
    private static final URI CHANNEL_URI = URI.create("http://holder-channel.invalid");
    // A caller waits this long for a claim before it answers the wait code and retries.
    private static final long CLAIM_WAIT_MILLIS = 2_000;
    // A poller polls at least every 20 seconds, so an older document belongs to a process that stopped.
    private static final long HOLDER_POLL_MILLIS = 60_000;
    // As patient as a view without an attachment, see HostedHarnessClient.UNATTACHED_STATUS_TIMEOUT.
    private static final long RECOVERY_VIEW_SECONDS = 2;
    private static final long CONTRACT_LEASE_MILLIS = 60_000;
    private static final long CONTRACT_RENEW_INTERVAL_MILLIS = 15_000;
    private static final long CONTRACT_PROMOTE_PROBE_MILLIS = 5_000;
    private static final long AWAITS_SYNC_INTERVAL_MILLIS = 1_000;
    private static final int CONTRACT_FAILURE_WARN_THRESHOLD = 3;

    private final ManagedAgentSettings properties;
    private final String capabilityDigest;
    private final long contractLeaseMillis;
    private final HarnessPlacementStore placements;
    private final HarnessRequestStore requests;
    private final WriterCredentialPolicy credentials;
    private final Supplier<QwenHostedHarnessConnector> connectors;
    private final ManagedSessionSkills skills;
    private final QwenHostedHarnessConnector sessionProfiles;
    private final Map<Owner, Channel> channels = new ConcurrentHashMap<>();
    // One per holder, so a holder that does not answer its negotiation delays no claim of another one.
    private final ConcurrentHashMap<Owner, ChannelLock> channelLocks = new ConcurrentHashMap<>();
    private final Map<Owner, PolledCapabilities> holderPollers = new ConcurrentHashMap<>();
    private final HolderWaits waits;
    private final ScheduledExecutorService maintenance;
    private final LongSupplier nanoClock;
    private final Object awaitsSyncLock = new Object();
    private final AtomicInteger contractSyncFailures = new AtomicInteger();
    private final AtomicInteger contractObserveFailures = new AtomicInteger();
    private volatile ContractSyncState contractState = ContractSyncState.EMPTY;
    private boolean awaitsSynced;
    private long lastAwaitsSyncAtNanos;
    private volatile boolean closed;
    private volatile Runnable demandListener = () -> {};
    private volatile Consumer<String> requestListener = boot -> {};
    private volatile LinkedPackagePreparation linkedPreparation;
    private volatile ManagedTracer tracer = ManagedTracer.NOOP;
    private volatile ManagedMetrics metrics = ManagedMetrics.NOOP;

    public void configureTracer(ManagedTracer value) {
        this.tracer = value == null ? ManagedTracer.NOOP : value;
    }

    public void configureMetrics(ManagedMetrics value) {
        this.metrics = value == null ? ManagedMetrics.NOOP : value;
    }

    private record Owner(String instanceId, String bootId) {
    }

    private record ContractSyncState(
            HarnessContract contract,
            long generation,
            boolean renewed,
            long lastRenewedAtNanos,
            boolean probed,
            long lastProbeAtNanos) {
        private static final ContractSyncState EMPTY = new ContractSyncState(null, 0, false, 0, false, 0);
    }

    private record Channel(Owner owner, QwenHostedHarnessConnector connector, HarnessRequestChannel transport,
            HarnessContract contract) {
    }

    private static final class ChannelLock {
        private final ReentrantLock lock = new ReentrantLock();
        private int waiters;
    }

    private record Selected(Placement placement, Channel channel, QwenHostedHarnessConnector.PoolCall call) {
    }

    private record PolledCapabilities(byte[] document, long polledAt, HarnessContract contract) {
    }

    public HarnessPoolConnector(ManagedAgentSettings properties, HarnessPlacementStore placements,
            HarnessRequestStore requests, Supplier<QwenHostedHarnessConnector> connectors,
            ManagedSessionSkills skills) {
        this(properties, placements, requests, connectors, skills, true, System::nanoTime);
    }

    HarnessPoolConnector(ManagedAgentSettings properties, HarnessPlacementStore placements,
            HarnessRequestStore requests, Supplier<QwenHostedHarnessConnector> connectors,
            ManagedSessionSkills skills, boolean scheduleMaintenance) {
        this(properties, placements, requests, connectors, skills, scheduleMaintenance, System::nanoTime);
    }

    HarnessPoolConnector(ManagedAgentSettings properties, HarnessPlacementStore placements,
            HarnessRequestStore requests, Supplier<QwenHostedHarnessConnector> connectors,
            ManagedSessionSkills skills, boolean scheduleMaintenance, LongSupplier nanoClock) {
        this.properties = properties;
        this.placements = placements;
        this.requests = Objects.requireNonNull(requests, "Harness request store is required");
        this.credentials = new WriterCredentialPolicy(properties);
        this.connectors = connectors;
        this.skills = skills;
        this.nanoClock = Objects.requireNonNull(nanoClock, "Nano clock is required");
        if (!properties.getSessionStore().isEnabled() || !credentials.isBound()) {
            throw new IllegalStateException("Hosted Harness requires an enabled Session Store and binding key");
        }
        var settings = properties.getHarness();
        if (settings.getToken().isBlank() || !settings.getCapabilityDigest().matches("sha256:[0-9a-f]{64}")) {
            throw new IllegalStateException("Hosted Harness requires a token and capability digest");
        }
        this.capabilityDigest = settings.getCapabilityDigest();
        long writerLeaseMillis = properties.getSessionStore().getWriterLeaseDuration().toMillis();
        // Keep the shared contract live past both a draining holder's writer lease and one renewal interval.
        this.contractLeaseMillis = Math.max(CONTRACT_LEASE_MILLIS,
                writerLeaseMillis + CONTRACT_RENEW_INTERVAL_MILLIS);
        // A leaf that never contacts a Harness reads each Session's client-files profile.
        this.sessionProfiles = connectors.get();
        this.waits = new HolderWaits(placements, () -> requests);
        syncContract();
        if (scheduleMaintenance) {
            this.maintenance = Executors.newSingleThreadScheduledExecutor(runnable -> {
                Thread thread = new Thread(runnable, "managed-harness-pool");
                thread.setDaemon(true);
                return thread;
            });
            this.maintenance.scheduleWithFixedDelay(() -> {
                try {
                    cleanup();
                } catch (RuntimeException failure) {
                    LOG.debug("Hosted Harness channel cleanup failed: {}", failure.getMessage(), failure);
                }
            }, 5, 5, TimeUnit.SECONDS);
        } else {
            this.maintenance = null;
        }
    }

    void cleanup() {
        if (closed) {
            return;
        }
        syncContract();
        holderPollers.values().removeIf(polled -> !fresh(polled));
        for (var entry : List.copyOf(channels.entrySet())) {
            if (!placements.hasUnreleasedOwnership(entry.getKey().instanceId(), entry.getKey().bootId())) {
                if (channels.remove(entry.getKey(), entry.getValue())) {
                    entry.getValue().connector().close();
                    entry.getValue().transport().close();
                }
            } else {
                evictStaleAttachments(entry.getKey(), entry.getValue().connector());
            }
        }
    }

    private void evictStaleAttachments(Owner owner, QwenHostedHarnessConnector connector) {
        var snapshot = connector.snapshotCachedAttachments();
        if (snapshot.isEmpty()) {
            return;
        }
        Set<SessionKey> sessionKeys = new HashSet<>(snapshot.size());
        for (var key : snapshot.keySet()) {
            sessionKeys.add(new SessionKey(key.tenantId(), key.sessionId()));
        }
        Map<SessionKey, Long> activeEpochs;
        try {
            activeEpochs = placements.findActivePlacementEpochs(owner.instanceId(), owner.bootId(), sessionKeys);
        } catch (RuntimeException failure) {
            LOG.debug("Hosted Harness stale attachment lookup failed for {}:{}: {}",
                    owner.instanceId(), owner.bootId(), failure.getMessage(), failure);
            return;
        }
        for (var entry : snapshot.entrySet()) {
            var key = entry.getKey();
            Long activeEpoch = activeEpochs.get(new SessionKey(key.tenantId(), key.sessionId()));
            if (activeEpoch == null || activeEpoch.longValue() != key.placementEpoch()) {
                connector.evictCachedAttachment(key, entry.getValue());
            }
        }
    }

    private Selected select(String tenant, String session, boolean mayAcquire) {
        if (closed) {
            throw unavailable();
        }
        Holder holder = placements.holder(tenant, session);
        Placement placement = holder.placement();
        if (pullHeld(holder) && holder.live()) {
            return selected(tenant, session, placement);
        }
        if (!mayAcquire) {
            return null;
        }
        long demandAge = placements.recordDemand(tenant, session);
        long waitStarted = System.nanoTime();
        demandListener.run();
        // Virtual threads (dispatcher, coordinators) and synchronous HTTP callers wait briefly for a claim;
        // periodic scheduler sweeps return immediately and retry on their next pass.
        boolean waitsForClaim = Thread.currentThread().isVirtual() || HarnessClaimWait.isAwaiting();
        Selected claimed = waitsForClaim ? awaitClaim(tenant, session) : null;
        if (claimed != null) {
            return claimed;
        }
        throw new HarnessClaimWait(demandAge + TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - waitStarted));
    }

    /** The claim a poller commits while the caller waits, reached through its channel; null when none came. */
    private Selected awaitClaim(String tenant, String session) {
        long startedAt = System.nanoTime();
        long claimFoundAt = -1L;
        long deadline = startedAt + TimeUnit.MILLISECONDS.toNanos(CLAIM_WAIT_MILLIS);
        String outcome = "error";
        Placement claimed = null;
        try (var span = tracer.spanBuilder("managed_agent.turn.claim_wait")
                .attribute("managed_agent.tenant_id", tenant)
                .attribute("session.id", session)
                .start();
                var signal = waits.claim(tenant, session)) {
            try {
                while (!closed) {
                    long remaining = deadline - System.nanoTime();
                    if (remaining <= 0) {
                        span.setAttribute("managed_agent.claimed", false);
                        outcome = "timed_out";
                        span.setAttribute("managed_agent.outcome", outcome);
                        return null;
                    }
                    signal.await(remaining);
                    Holder holder = placements.holder(tenant, session);
                    if (pullHeld(holder) && holder.live()) {
                        claimFoundAt = System.nanoTime();
                        claimed = holder.placement();
                        span.setAttribute("managed_agent.claimed", true);
                        span.setAttribute("managed_agent.placement_epoch", claimed.epoch());
                        span.setAttribute("managed_agent.harness.instance_id", claimed.instanceId());
                        outcome = "claimed";
                        span.setAttribute("managed_agent.outcome", outcome);
                        break;
                    }
                }
                if (claimed == null && closed) {
                    outcome = "closed";
                    span.setAttribute("managed_agent.claimed", false);
                    span.setAttribute("managed_agent.outcome", outcome);
                }
            } catch (InterruptedException interrupted) {
                outcome = "interrupted";
                span.setAttribute("managed_agent.outcome", outcome);
                span.recordSafeError(interrupted);
                Thread.currentThread().interrupt();
            } catch (RuntimeException error) {
                outcome = "error";
                span.setAttribute("managed_agent.outcome", outcome);
                span.recordSafeError(error);
                throw error;
            }
        } finally {
            long endAt = claimFoundAt >= 0 ? claimFoundAt : System.nanoTime();
            long waitNanos = Math.max(0L, endAt - startedAt);
            metrics.recordTurnClaimWait(outcome, waitNanos);
            TurnPhaseTimingCollector.recordClaimWaitMs(TimeUnit.NANOSECONDS.toMillis(waitNanos));
        }
        return claimed == null ? null : selected(tenant, session, claimed);
    }

    private static boolean pullHeld(Holder holder) {
        return holder.pullHeld() && holder.placement() != null && !"RELEASED".equals(holder.placement().state());
    }

    @Override
    public String pullHolderBoot(String tenant, String session) {
        Holder holder = placements.holder(tenant, session);
        return pullHeld(holder) && holder.live() ? holder.placement().bootId() : null;
    }

    private Selected selected(String tenant, String session, Placement placement) {
        if (!tenant.equals(placement.tenantId()) || !session.equals(placement.sessionId())) {
            throw unavailable();
        }
        String workspace = placement.workspaceId() == null
                ? properties.getSessionStore().getWorkspaceId() : placement.workspaceId();
        var descriptor = new HostedHarnessPlacement(placement.instanceId(), placement.bootId(), placement.epoch());
        String token = credentials.issue(tenant, workspace, session, placement.instanceId(), placement.bootId(), placement.epoch());
        return new Selected(placement, channel(placement), new QwenHostedHarnessConnector.PoolCall(
                tenant, session, descriptor, token, placement.workspaceId(), false));
    }

    /**
     * Prepares packages through any capable poller, with their bytes in object storage. An item that no poller
     * receives within {@code unclaimedMillis} fails as unavailable.
     */
    public void usePackagePreparationLinks(ToolPublicationObjectStore objects, long unclaimedMillis) {
        linkedPreparation = new LinkedPackagePreparation(requests, objects, waits, () -> demandListener.run(),
                unclaimedMillis, () -> tracer);
    }

    /** One SDK client per pull holder process; its capabilities are negotiated through the channel too. */
    private Channel channel(Placement placement) {
        if (closed) {
            throw unavailable();
        }
        Owner owner = new Owner(placement.instanceId(), placement.bootId());
        Channel existing = channels.get(owner);
        if (existing != null) {
            return verifiedChannel(existing);
        }
        ChannelLock slot = channelLocks.compute(owner, (ignored, held) -> {
            ChannelLock nextLock = held == null ? new ChannelLock() : held;
            nextLock.waiters++;
            return nextLock;
        });
        slot.lock.lock();
        try {
            if (closed) {
                throw unavailable();
            }
            existing = channels.get(owner);
            if (existing != null) {
                return verifiedChannel(existing);
            }
            var transport = new HarnessRequestChannel(owner.instanceId(), owner.bootId(), placements, requests, waits,
                    () -> requestListener.accept(owner.bootId()), () -> polledCapabilities(owner), tracer, metrics);
            HostedHarnessClient unownedClient = null;
            try {
                HostedHarnessClient client = transport.forSession(placement.sessionId(),
                        () -> channelClient(transport));
                unownedClient = client;
                var capabilities = client.capabilities();
                HarnessContract negotiated = contractOf(capabilities);
                if (!owner.instanceId().equals(capabilities.getInstanceId())
                        || !owner.bootId().equals(capabilities.getBootId())
                        || !agrees(negotiated)) {
                    throw unavailable();
                }
                var leaf = connectors.get();
                leaf.configureHolder(owner.instanceId(), client, skills);
                unownedClient = null;
                Channel created = new Channel(owner, leaf, transport, negotiated);
                Channel raced = channels.putIfAbsent(owner, created);
                if (raced != null) {
                    created.connector().close();
                    created.transport().close();
                    return verifiedChannel(raced);
                }
                if (closed) {
                    if (channels.remove(owner, created)) {
                        created.connector().close();
                    }
                    throw unavailable();
                }
                return created;
            } catch (RuntimeException failure) {
                if (unownedClient != null) {
                    unownedClient.close();
                }
                transport.close();
                throw failure;
            }
        } finally {
            slot.lock.unlock();
            channelLocks.compute(owner, (ignored, held) ->
                    held == null || --held.waiters == 0 ? null : held);
        }
    }

    private Channel verifiedChannel(Channel channel) {
        if (!agrees(channel.contract())) {
            throw unavailable();
        }
        return channel;
    }

    private HostedHarnessClient channelClient(HarnessRequestChannel transport) {
        var settings = properties.getHarness();
        // Pull holders are evicted by cleanup() placement checks and per-RPC failures;
        // per-session SDK heartbeats over the SQL request tunnel renew nothing and contend with turns.
        return HostedHarnessClient.builder().baseUri(CHANNEL_URI).httpClient(transport)
                .bearerToken(settings.getToken()).capabilityDigest(settings.getCapabilityDigest())
                .requestTimeout(settings.getRequestTimeout()).loadTimeout(settings.getLoadTimeout())
                .heartbeatInterval(Duration.ZERO).build();
    }

    private static HarnessContract contractOf(HostedHarnessCapabilities capabilities) {
        return new HarnessContract(Set.copyOf(capabilities.getFeatures()), capabilities.getTitleProtocolVersion(),
                capabilities.getLifecycleProtocolVersion(), Set.copyOf(capabilities.getLifecycleV2Profiles()));
    }

    /** The features and lifecycle profiles that {@code one} has and {@code other} lacks. */
    private static Set<String> beyond(HarnessContract one, HarnessContract other) {
        return Stream.concat(
                one.features().stream().filter(feature -> !other.features().contains(feature)),
                one.lifecycleV2Profiles().stream().filter(profile -> !other.lifecycleV2Profiles().contains(profile)))
                .collect(Collectors.toCollection(TreeSet::new));
    }

    private HarnessContract activeContract() {
        return contractState.contract();
    }

    void syncContract() {
        if (closed) {
            return;
        }
        try {
            SharedContract shared = placements.findContract(capabilityDigest);
            contractSyncFailures.set(0);
            if (shared != null) {
                applySharedContract(shared, null, nanoClock.getAsLong());
            }
        } catch (RuntimeException failure) {
            logContractFailure("sync", contractSyncFailures, failure);
        }
    }

    private HarnessContract observeSharedContract(HarnessContract offered, boolean force) {
        if (closed) {
            return activeContract();
        }
        long nowNanos = nanoClock.getAsLong();
        ContractSyncState current = contractState;
        if (!force && current.contract() != null) {
            if (offered.equals(current.contract())) {
                if (current.renewed()
                        && nowNanos - current.lastRenewedAtNanos()
                                < TimeUnit.MILLISECONDS.toNanos(CONTRACT_RENEW_INTERVAL_MILLIS)) {
                    return current.contract();
                }
            } else if (current.probed()
                    && nowNanos - current.lastProbeAtNanos()
                            < TimeUnit.MILLISECONDS.toNanos(CONTRACT_PROMOTE_PROBE_MILLIS)) {
                return current.contract();
            }
        }
        try {
            SharedContract observed = placements.observeContract(capabilityDigest, offered, contractLeaseMillis);
            contractObserveFailures.set(0);
            if (observed != null) {
                return applySharedContract(observed, offered, nowNanos);
            }
        } catch (RuntimeException failure) {
            logContractFailure("observation", contractObserveFailures, failure);
        }
        return activeContract();
    }

    private static void logContractFailure(String operation, AtomicInteger consecutive, RuntimeException failure) {
        int count = consecutive.incrementAndGet();
        if (failure instanceof IllegalStateException
                || count == CONTRACT_FAILURE_WARN_THRESHOLD
                || count > CONTRACT_FAILURE_WARN_THRESHOLD && count % 10 == 0) {
            LOG.warn("Hosted Harness contract {} failed (consecutiveFailures={}): {}",
                    operation, count, failure.getMessage(), failure);
        } else {
            LOG.debug("Hosted Harness contract {} failed: {}", operation, failure.getMessage(), failure);
        }
    }

    private synchronized HarnessContract applySharedContract(
            SharedContract shared, HarnessContract offered, long observedAtNanos) {
        ContractSyncState previous = contractState;
        if (previous.contract() != null && shared.generation() < previous.generation()) {
            return previous.contract();
        }
        boolean sameGeneration = previous.contract() != null && shared.generation() == previous.generation();
        boolean matchedOffer = offered != null && offered.equals(shared.contract());
        boolean mismatchedOffer = offered != null && !matchedOffer;
        boolean renewed = matchedOffer || (sameGeneration && previous.renewed());
        long lastRenewed = matchedOffer
                ? observedAtNanos
                : (sameGeneration ? previous.lastRenewedAtNanos() : 0);
        boolean probed = mismatchedOffer || (sameGeneration && previous.probed());
        long lastProbed = mismatchedOffer
                ? observedAtNanos
                : (sameGeneration ? previous.lastProbeAtNanos() : 0);
        contractState = new ContractSyncState(
                shared.contract(), shared.generation(), renewed, lastRenewed, probed, lastProbed);
        return shared.contract();
    }

    /** Whether a holder's contract satisfies the shared active contract; establishes one when none exists. */
    private boolean agrees(HarnessContract negotiated) {
        if (!HarnessFeature.EVENT_INGEST.in(negotiated.features())) {
            return false;
        }
        HarnessContract active = activeContract();
        if (active == null) {
            active = observeSharedContract(negotiated, true);
            return active != null && negotiated.satisfies(active);
        }
        if (negotiated.satisfies(active)) {
            return true;
        }
        syncContract();
        active = activeContract();
        return active != null && negotiated.satisfies(active);
    }

    /**
     * What a poller's document negotiates through the SDK; null when it does not, or when it lacks event ingest,
     * which a pull-held Turn requires.
     */
    private HarnessContract negotiate(Owner owner, byte[] document) {
        var transport = new HarnessRequestChannel(owner.instanceId(), owner.bootId(), placements, requests, waits,
                () -> {}, () -> document);
        try (transport; var client = channelClient(transport)) {
            var capabilities = client.capabilities();
            return owner.instanceId().equals(capabilities.getInstanceId())
                    && owner.bootId().equals(capabilities.getBootId())
                    && HarnessFeature.EVENT_INGEST.in(capabilities.getFeatures()) ? contractOf(capabilities) : null;
        } catch (RuntimeException invalid) {
            return null;
        }
    }

    @Override
    public boolean awaitsContract() {
        if (activeContract() != null) {
            return false;
        }
        if (closed) {
            return true;
        }
        if (shouldSyncForAwaits()) {
            syncContract();
        }
        return activeContract() == null;
    }

    private boolean shouldSyncForAwaits() {
        long nowNanos = nanoClock.getAsLong();
        synchronized (awaitsSyncLock) {
            if (!awaitsSynced
                    || nowNanos - lastAwaitsSyncAtNanos
                            >= TimeUnit.MILLISECONDS.toNanos(AWAITS_SYNC_INTERVAL_MILLIS)) {
                awaitsSynced = true;
                lastAwaitsSyncAtNanos = nowNanos;
                return true;
            }
            return false;
        }
    }

    @Override
    public Long unclaimedDemandAgeMillis(String tenant, String session) {
        return closed ? null : placements.unclaimedDemandAgeMillis(tenant, session);
    }

    @Override
    public void recordHolderPoller(String instanceId, String bootId, byte[] capabilities) {
        Owner owner = new Owner(instanceId, bootId);
        PolledCapabilities previous = holderPollers.get(owner);
        boolean documentChanged = previous == null || !Arrays.equals(previous.document(), capabilities);
        boolean renegotiate = documentChanged || previous.contract() == null;
        HarnessContract polled = renegotiate ? negotiate(owner, capabilities) : previous.contract();
        if (polled != null) {
            HarnessContract active = observeSharedContract(polled, false);
            if (renegotiate) {
                if (active == null || !polled.satisfies(active)) {
                    LOG.warn("Hosted Harness poller instance={} boot={} receives no claims: its capabilities"
                            + " do not satisfy the active feature contract (lacks={} adds={})",
                            instanceId, bootId,
                            active == null ? Set.of() : beyond(active, polled),
                            active == null ? Set.of() : beyond(polled, active));
                } else if (!active.equals(polled)) {
                    LOG.info("Hosted Harness poller instance={} boot={} satisfies the active feature contract"
                            + " with additional capabilities: adds={}",
                            instanceId, bootId, beyond(polled, active));
                }
            }
        } else if (documentChanged) {
            LOG.warn("Hosted Harness poller instance={} boot={} receives no claims: its capabilities"
                    + " did not negotiate", instanceId, bootId);
        }
        holderPollers.put(owner, new PolledCapabilities(capabilities, nanoClock.getAsLong(), polled));
    }

    private byte[] polledCapabilities(Owner owner) {
        PolledCapabilities polled = holderPollers.get(owner);
        return polled == null || !fresh(polled) ? null : polled.document();
    }

    private boolean fresh(PolledCapabilities polled) {
        return nanoClock.getAsLong() - polled.polledAt() <= TimeUnit.MILLISECONDS.toNanos(HOLDER_POLL_MILLIS);
    }

    /** A live poller whose negotiated contract satisfies the shared active contract may claim. */
    private boolean holderPoller(Owner owner) {
        HarnessContract active = activeContract();
        PolledCapabilities polled = holderPollers.get(owner);
        return active != null && polled != null && fresh(polled)
                && polled.contract() != null && polled.contract().satisfies(active);
    }

    @Override
    public boolean acceptsWorkPullClaims(String instanceId, String bootId) {
        return !closed && holderPoller(new Owner(instanceId, bootId));
    }

    @Override
    public boolean acceptsWorkPullReoffers(String instanceId, String bootId) {
        return !closed && holderPoller(new Owner(instanceId, bootId));
    }

    @Override
    public boolean servesClaim(Placement placement, LifecycleClaim lifecycle) {
        return !closed && holderPoller(new Owner(placement.instanceId(), placement.bootId()))
                && channel(placement).connector().serves(placement.tenantId(), placement.sessionId(), lifecycle);
    }

    @Override
    public boolean acceptsPackagePreparation(String instanceId, String bootId) {
        if (closed) {
            return false;
        }
        Owner owner = new Owner(instanceId, bootId);
        PolledCapabilities polled = holderPollers.get(owner);
        return polled != null && polled.contract() != null && holderPoller(owner)
                && HarnessFeature.PACKAGE_PREPARATION_LINK.in(polled.contract().features());
    }

    @Override
    public Map<String, Object> claimLoad(String tenant, String session, Placement placement) {
        Owner owner = new Owner(placement.instanceId(), placement.bootId());
        if (closed || !holderPoller(owner)) {
            throw unavailable();
        }
        Selected selected = selected(tenant, session, placement);
        var connector = selected.channel().connector();
        return connector.withPlacement(selected.call(), () -> connector.passiveWakeLoad(tenant, session));
    }

    @Override
    public void onClaimDemand(Runnable listener) {
        demandListener = listener;
    }

    @Override
    public void onRequestQueued(Consumer<String> listener) {
        requestListener = listener;
    }

    @Override
    public void requestAnswered(String tenant, String requestId) {
        waits.answered(tenant, requestId);
    }

    @Override
    public void observeTerminal(String tenant, String session, String boot, String prompt) {
        channels.forEach((owner, channel) -> {
            if (owner.bootId().equals(boot)) {
                channel.connector().observeTerminal(tenant, session, boot, prompt);
            }
        });
    }

    private static ManagedAgentException unavailable() {
        return new ManagedAgentException(503, "harness_pool_unavailable", "No compatible Harness owner is available");
    }

    private static ManagedAgentException packagePreparationUnavailable() {
        return new ManagedAgentException(503, "package_preparation_unavailable", "Package preparation is unavailable.");
    }

    private <T> T call(String tenant, String session, Function<QwenHostedHarnessConnector, T> action) {
        return call(select(tenant, session, true), action);
    }

    private <T> T admissionCall(String tenant, String session, Function<QwenHostedHarnessConnector, T> action) {
        try {
            return call(tenant, session, action);
        } catch (HarnessAttachmentLostFailure lost) {
            Selected fresh = select(tenant, session, true);
            var selectedCall = fresh.call();
            var retry = new QwenHostedHarnessConnector.PoolCall(tenant, session, selectedCall.placement(),
                    selectedCall.writerToken(), selectedCall.registeredWorkspaceId(), true);
            return call(new Selected(fresh.placement(), fresh.channel(), retry), action);
        }
    }

    private <T> T lifecycleCall(OperationRecord operation, Function<QwenHostedHarnessConnector, T> action) {
        return call(select(operation.tenantId(), operation.sessionId(), true), action);
    }

    private <T> T call(Selected selected, Function<QwenHostedHarnessConnector, T> action) {
        try {
            Supplier<T> invoke = () -> selected.channel().connector().withPlacement(selected.call(),
                    () -> action.apply(selected.channel().connector()));
            return selected.channel().transport().forSession(selected.call().sessionId(), invoke);
        } catch (DaemonTransportException | HostedHarnessGenerationException | MutationOutcomeUnknownException error) {
            // The SDK reports a channel refusal, such as a placement that moved before delivery, as a transport
            // failure; the caller selects again on the refusal itself.
            for (Throwable cause = error.getCause(); cause != null; cause = cause.getCause()) {
                if (cause instanceof ManagedAgentException refused) {
                    throw refused;
                }
            }
            throw error;
        }
    }

    private <T> T observe(String tenant, String session, T absent, Function<QwenHostedHarnessConnector, T> action) {
        Selected selected = select(tenant, session, false);
        return selected == null ? absent : call(selected, action);
    }

    @Override
    public boolean isAvailable() {
        return !closed;
    }

    private boolean feature(HarnessFeature feature) {
        HarnessContract negotiated = activeContract();
        return negotiated != null && feature.in(negotiated.features());
    }

    @Override
    public boolean supportsApprovalSelection() {
        return feature(HarnessFeature.APPROVAL_SELECTION);
    }

    @Override
    public boolean supportsAskUserQuestionControl() {
        return feature(HarnessFeature.ASK_USER_QUESTION_CONTROL);
    }

    @Override
    public boolean supportsLiveApprovalSelection() {
        return feature(HarnessFeature.LIVE_APPROVAL_SELECTION);
    }

    @Override
    public boolean supportsCrossWorkspaceDelegation() {
        return feature(HarnessFeature.CROSS_WORKSPACE_DELEGATION);
    }

    @Override
    public boolean supportsSameWorkspaceWorktreeDelegation() {
        return feature(HarnessFeature.SAME_WORKSPACE_WORKTREE_DELEGATION);
    }

    @Override
    public boolean supportsAutoApproval() {
        return feature(HarnessFeature.AUTO_APPROVAL);
    }

    @Override
    public boolean supportsPermissionRules() {
        return feature(HarnessFeature.PERMISSION_RULES);
    }

    @Override
    public boolean supportsAgentDefinitionApprovalSelection() {
        return feature(HarnessFeature.AGENT_DEFINITION_APPROVAL_SELECTION);
    }

    @Override
    public boolean supportsExternalShellApprovalSelection() {
        return feature(HarnessFeature.EXTERNAL_SHELL_APPROVAL_SELECTION);
    }

    @Override
    public boolean supportsModelSelection() {
        return feature(HarnessFeature.MODEL_SELECTION);
    }

    @Override
    public boolean supportsShellEnvironment() {
        return feature(HarnessFeature.SHELL_ENVIRONMENT);
    }

    @Override
    public boolean supportsHostInstructions() {
        return feature(HarnessFeature.HOST_INSTRUCTIONS);
    }

    @Override
    public boolean supportsDisabledSkills() {
        return feature(HarnessFeature.DISABLED_SKILLS);
    }

    @Override
    public boolean supportsReasoningEffort() {
        return feature(HarnessFeature.REASONING_EFFORT);
    }

    @Override
    public boolean supportsHostModelCatalog() {
        return feature(HarnessFeature.HOST_MODEL_CATALOG);
    }

    @Override
    public boolean supportsModelReasoning() {
        return feature(HarnessFeature.MODEL_REASONING);
    }

    @Override
    public boolean supportsModelConfiguration() {
        return feature(HarnessFeature.MODEL_CONFIGURATION);
    }

    @Override
    public boolean supportsPersonalMemory() {
        return feature(HarnessFeature.PERSONAL_MEMORY);
    }

    @Override
    public boolean supportsUserMessageQueue() {
        return feature(HarnessFeature.USER_MESSAGE_QUEUE);
    }

    @Override
    public boolean supportsUserMessageSendNow() {
        return feature(HarnessFeature.USER_MESSAGE_SEND_NOW);
    }

    @Override
    public boolean sendUserMessagesNow(String tenant, String session) {
        return observe(tenant, session, Boolean.FALSE,
                leaf -> leaf.sendUserMessagesNow(tenant, session));
    }

    @Override
    public boolean supportsSideQueries() {
        return feature(HarnessFeature.SIDE_QUERY);
    }

    @Override
    public SideQueryTarget prepareSideQuery(String tenant, String session) {
        if (closed || !supportsSideQueries()) {
            throw new ManagedAgentException(503, "harness_unavailable", "No side-query Harness is available.");
        }
        Selected holder = select(tenant, session, true);
        var target = holder.channel().connector().prepareSideQuery(tenant, session);
        return new SideQueryTarget() {
            @Override
            public String instanceId() {
                return target.instanceId();
            }

            @Override
            public String bootId() {
                return target.bootId();
            }

            @Override
            public Map<String, Object> submit(Map<String, Object> body) {
                return call(holder, leaf -> target.submit(body));
            }

            @Override
            public Map<String, Object> status(String id, Map<String, Object> claim) {
                return call(holder, leaf -> target.status(id, claim));
            }

            @Override
            public void cancel(String id, Map<String, Object> claim) {
                call(holder, leaf -> {
                    target.cancel(id, claim);
                    return null;
                });
            }

            @Override
            public void close() {
                target.close();
            }
        };
    }

    @Override
    public void cancelSideQuery(String tenant, String session, String queryId,
            String instanceId, String bootId, Map<String, Object> claim) {
        if (closed || !supportsSideQueries()) {
            return;
        }
        Holder holder = placements.holder(tenant, session);
        Placement placement = holder.placement();
        if (!pullHeld(holder) || !holder.live()
                || !Objects.equals(instanceId, placement.instanceId())
                || !Objects.equals(bootId, placement.bootId())) {
            return;
        }
        Selected selected = selected(tenant, session, placement);
        call(selected, leaf -> {
            leaf.cancelSideQuery(tenant, session, queryId, instanceId, bootId, claim);
            return null;
        });
    }

    @Override
    public boolean supportsContextCompression() {
        return feature(HarnessFeature.CONTEXT_COMPRESSION);
    }

    @Override
    public boolean supportsPlanMode() {
        return feature(HarnessFeature.PLAN_MODE);
    }

    @Override
    public boolean supportsInputAttachments() {
        return feature(HarnessFeature.INPUT_ATTACHMENTS);
    }

    @Override
    public boolean supportsSessionSkills() {
        return feature(HarnessFeature.SESSION_SKILLS);
    }

    @Override
    public boolean supportsMcpManagement() {
        return feature(HarnessFeature.MCP_MANAGEMENT);
    }

    @Override
    public Map<String, Object> mcpManagement(String tenant, String session) {
        return call(tenant, session, leaf -> leaf.mcpManagement(tenant, session));
    }

    @Override
    public Map<String, Object> manageMcp(String tenant, String session, Map<String, Object> command) {
        return call(tenant, session, leaf -> leaf.manageMcp(tenant, session, command));
    }

    @Override
    public Map<String, Object> mcpManagementOperation(String tenant, String session, String operationId) {
        return call(tenant, session, leaf -> leaf.mcpManagementOperation(tenant, session, operationId));
    }

    @Override
    public boolean supportsSessionExtensions() {
        return feature(HarnessFeature.SESSION_EXTENSIONS);
    }

    @Override
    public boolean supportsSkillAllowedTools() {
        return feature(HarnessFeature.SKILL_ALLOWED_TOOLS);
    }

    @Override
    public boolean supportsMcpTrust() {
        return feature(HarnessFeature.MCP_TRUST);
    }

    @Override
    public boolean supportsSubagentApprovalMode() {
        return feature(HarnessFeature.SUBAGENT_APPROVAL_MODE);
    }

    @Override
    public boolean supportsPackagePreparation() {
        return linkedPreparation != null && feature(HarnessFeature.PACKAGE_PREPARATION_LINK);
    }

    private LinkedPackagePreparation linkedPreparation() {
        LinkedPackagePreparation linked = linkedPreparation;
        if (closed || linked == null || !supportsPackagePreparation()) {
            throw packagePreparationUnavailable();
        }
        return linked;
    }

    @Override
    public PreparedPackage preparePackage(Map<String, Object> metadata, InputStream source) {
        return linkedPreparation().prepare(metadata, source);
    }

    @Override
    public PreparedPackage preparePackage(Map<String, Object> metadata, InputStream source, Instant deadline) {
        return linkedPreparation().prepare(metadata, source, deadline);
    }

    @Override
    public Map<String, Object> inspectPackage(Map<String, Object> metadata, InputStream source) {
        return linkedPreparation().inspect(metadata, source);
    }

    @Override
    public Map<String, Object> previewPackage(Map<String, Object> metadata, InputStream source) {
        return linkedPreparation().preview(metadata, source);
    }

    @Override
    public boolean supportsRuntimeSkillImport() {
        return feature(HarnessFeature.RUNTIME_SKILL_IMPORT);
    }

    @Override
    public boolean supportsClientFiles() {
        return feature(HarnessFeature.CLIENT_FILES);
    }

    @Override
    public boolean supportsClientFiles(SessionRecord session) {
        return feature(HarnessFeature.CLIENT_FILES) && sessionProfiles.clientFilesProfile(session);
    }

    @Override
    public Map<String, Object> clientFilesOperation(String tenantId, String sessionId, Map<String, Object> body) {
        // Without a live holder no client is registered, so only a registration has the Session claimed.
        Selected selected = select(tenantId, sessionId, "register".equals(body.get("action")));
        if (selected == null) {
            throw new ManagedAgentException(503, "client_files_relay_unavailable",
                    "No Hosted Harness accepts the Session.");
        }
        return call(selected, connector -> connector.clientFilesOperation(tenantId, sessionId, body));
    }

    private <T> T existingRuntimeSkillOwner(String tenant, String session,
            Function<QwenHostedHarnessConnector, T> action) {
        Selected selected = select(tenant, session, false);
        if (selected == null) {
            throw new ManagedAgentException(409, "managed_extension_owner_unavailable",
                    "The original Runtime owner is unavailable.");
        }
        return call(selected, action);
    }

    @Override
    public Map<String, Object> runtimeSkillCandidates(String tenant, String session) {
        return existingRuntimeSkillOwner(tenant, session, leaf -> leaf.runtimeSkillCandidates(tenant, session));
    }

    @Override
    public Map<String, Object> runtimeSkillSnapshot(String tenant, String session, Map<String, Object> request) {
        return existingRuntimeSkillOwner(tenant, session, leaf -> leaf.runtimeSkillSnapshot(tenant, session, request));
    }

    @Override
    public Map<String, Object> runtimeSkillArchive(String tenant, String session, Map<String, Object> request) {
        return existingRuntimeSkillOwner(tenant, session, leaf -> leaf.runtimeSkillArchive(tenant, session, request));
    }

    @Override
    public Map<String, Object> applyExtensions(String tenant, String session, Map<String, Object> command) {
        return call(tenant, session, leaf -> leaf.applyExtensions(tenant, session, command));
    }

    @Override
    public Map<String, Object> continueExtensionOperation(String tenant, String session, String operationId,
            boolean recoverPrevious) {
        return call(tenant, session, leaf -> leaf.continueExtensionOperation(tenant, session, operationId, recoverPrevious));
    }

    @Override
    public boolean isWorkspaceFilesAvailable() {
        return properties.getHarness().isWorkspaceFilesEnabled();
    }

    @Override
    public boolean supportsFencedTitles() {
        HarnessContract negotiated = activeContract();
        return negotiated != null && negotiated.titleProtocolVersion() == 1;
    }

    @Override
    public boolean supportsLifecycle() {
        return supportsLifecycle(WorkspaceToolProfiles.FILES);
    }

    @Override
    public boolean supportsLifecycle(String profile) {
        if (WorkspaceToolProfiles.isExternal(profile)) {
            return isWorkspaceFilesAvailable() && supportsSavedLifecycle(profile);
        }
        if (WorkspaceToolProfiles.FILES.equals(profile) && !isWorkspaceFilesAvailable()) {
            return false;
        }
        HarnessContract negotiated = activeContract();
        return negotiated != null
                && WorkspaceToolProfiles.lifecycleProtocol(profile) == 2
                && negotiated.lifecycleV2Profiles().contains(profile);
    }

    @Override
    public boolean supportsSavedLifecycle(String profile) {
        HarnessContract negotiated = activeContract();
        return WorkspaceToolProfiles.isExternal(profile)
                ? negotiated != null && negotiated.lifecycleProtocolVersion() == 1
                        && negotiated.features().contains(profile)
                : supportsLifecycle(profile);
    }

    @Override
    public boolean supportsPublicChildAgents() {
        HarnessContract negotiated = activeContract();
        return negotiated != null
                && HarnessFeature.PUBLIC_CHILD_AGENTS.in(negotiated.features())
                && supportsLifecycle(WorkspaceToolProfiles.SHELL);
    }

    @Override
    public boolean supportsExternalPackageChildAgents() {
        HarnessContract negotiated = activeContract();
        return negotiated != null && HarnessFeature.EXTERNAL_PACKAGE_CHILDREN.in(negotiated.features())
                && negotiated.lifecycleV2Profiles().contains(WorkspaceToolProfiles.SHELL);
    }

    @Override
    public List<AttachedSession> attachedSessions() {
        List<AttachedSession> attached = new ArrayList<>();
        for (Channel channel : channels.values()) {
            for (var session : channel.connector().attachedSessions()) {
                Placement placement = placements.get(session.tenantId(), session.sessionId());
                if (placement != null
                        && placement.instanceId().equals(channel.owner().instanceId())
                        && placement.bootId().equals(channel.owner().bootId())
                        && placement.epoch() == session.placementEpoch()) {
                    attached.add(session);
                }
            }
        }
        return List.copyOf(attached);
    }

    @Override
    public ContextCompressionSubmission prepareContextCompression(String tenant, String session,
            Map<String, Object> body) {
        Selected selected = select(tenant, session, true);
        var submission = call(selected, leaf -> leaf.prepareContextCompression(tenant, session, body));
        return () -> {
            try {
                return call(selected, leaf -> submission.submit());
            } catch (HarnessAttachmentLostFailure lost) {
                Selected target;
                ContextCompressionSubmission prepared;
                try {
                    Selected fresh = select(tenant, session, true);
                    var selectedCall = fresh.call();
                    var retry = new QwenHostedHarnessConnector.PoolCall(tenant, session, selectedCall.placement(),
                            selectedCall.writerToken(), selectedCall.registeredWorkspaceId(), true);
                    target = new Selected(fresh.placement(), fresh.channel(), retry);
                    prepared = call(target, leaf -> leaf.prepareContextCompression(tenant, session, body));
                } catch (RuntimeException error) {
                    if (error instanceof HarnessClaimWait
                            || error instanceof HarnessAttachmentLostFailure
                            || error instanceof HarnessPreparationFailure) {
                        throw error;
                    }
                    throw new HarnessPreparationFailure(HarnessSdkValues.runtime(error));
                }
                return call(target, leaf -> prepared.submit());
            }
        };
    }

    @Override
    public void close() {
        closed = true;
        if (maintenance != null) {
            maintenance.shutdownNow();
        }
        waits.close();
        for (var entry : List.copyOf(channels.entrySet())) {
            if (channels.remove(entry.getKey(), entry.getValue())) {
                entry.getValue().connector().close();
                entry.getValue().transport().close();
            }
        }
        channelLocks.clear();
        holderPollers.clear();
        sessionProfiles.close();
    }

    @Override
    public void recoverForWake(String tenant, String session) {
        call(tenant, session, leaf -> {
            leaf.recoverForWake(tenant, session);
            return null;
        });
    }

    @Override
    public Attachment createOrLoad(String tenant, String session, boolean existing) {
        return call(tenant, session, leaf -> leaf.createOrLoad(tenant, session, existing));
    }

    @Override
    public Attachment createOrLoad(String tenant, String session, boolean existing, boolean passive) {
        return call(tenant, session, leaf -> leaf.createOrLoad(tenant, session, existing, passive));
    }

    @Override
    public Attachment recoverManagedRuntime(String tenant, String session, boolean cancellation) {
        return call(tenant, session, leaf -> leaf.recoverManagedRuntime(tenant, session, cancellation));
    }

    @Override
    public Attachment recoverManagedRuntime(String tenant, String session, boolean cancellation, String prompt) {
        return call(tenant, session, leaf -> leaf.recoverManagedRuntime(tenant, session, cancellation, prompt));
    }

    @Override
    public Attachment recoverManagedCancellation(String tenant, String session) {
        return call(tenant, session, leaf -> leaf.recoverManagedCancellation(tenant, session));
    }

    @Override
    public Attachment recoverManagedCancellation(String tenant, String session, String prompt) {
        return call(tenant, session, leaf -> leaf.recoverManagedCancellation(tenant, session, prompt));
    }

    @Override
    public Attachment recoverManagedFailureCancellation(String tenant, String session, String turn, String owner) {
        return call(tenant, session, leaf -> leaf.recoverManagedFailureCancellation(tenant, session, turn, owner));
    }

    @Override
    public Attachment recoverManagedFailureCancellation(String tenant, String session, String turn, String owner,
            String prompt) {
        return call(tenant, session,
                leaf -> leaf.recoverManagedFailureCancellation(tenant, session, turn, owner, prompt));
    }

    @Override
    public Admission submit(String tenant, String session, String prompt, List<Map<String, Object>> input,
            String digest, String ingestTurn, BooleanSupplier dispatchLeased) {
        Selected selected = select(tenant, session, true);
        return selected.channel().transport().whileLeased(dispatchLeased, () -> call(selected,
                leaf -> leaf.submit(tenant, session, prompt, input, digest, ingestTurn, dispatchLeased)));
    }

    @Override
    public Admission continueManagedRuntime(String tenant, String session, String prompt, String checkpoint,
            String activation) {
        return call(tenant, session, leaf -> leaf.continueManagedRuntime(tenant, session, prompt, checkpoint, activation));
    }

    @Override
    public Admission cancelManagedRuntime(String tenant, String session, String prompt, String checkpoint,
            String activation) {
        return call(tenant, session, leaf -> leaf.cancelManagedRuntime(tenant, session, prompt, checkpoint, activation));
    }

    @Override
    public void pushEvents(String tenant, String session, String holderBoot, String turn, String prompt, String epoch,
            long after, long deadlineNanos) {
        if (deadlineNanos - System.nanoTime() <= 0) {
            throw new IllegalStateException("The Turn's dispatch deadline has passed");
        }
        Selected selected = select(tenant, session, false);
        if (selected == null || !holderBoot.equals(selected.placement().bootId())) {
            throw new IllegalStateException("Original Harness placement is unavailable");
        }
        selected.channel().transport().beforeDeadline(deadlineNanos, () -> call(selected, leaf -> {
            leaf.pushEvents(tenant, session, holderBoot, turn, prompt, epoch, after, deadlineNanos);
            return null;
        }));
    }

    @Override
    public void resolveAction(String tenant, String session, String action, JsonNode response) {
        admissionCall(tenant, session, leaf -> {
            leaf.resolveAction(tenant, session, action, response);
            return null;
        });
    }

    @Override
    public void cancel(String tenant, String session) {
        call(tenant, session, leaf -> {
            leaf.cancel(tenant, session);
            return null;
        });
    }

    @Override
    public void cancelOriginalTurn(String tenant, String session, String prompt) {
        call(tenant, session, leaf -> {
            leaf.cancelOriginalTurn(tenant, session, prompt);
            return null;
        });
    }

    @Override
    public Map<String, Object> runAutomationOperation(String tenant, String session, Map<String, Object> body) {
        return "cancel_run".equals(body.get("kind"))
                ? call(tenant, session, leaf -> leaf.runAutomationOperation(tenant, session, body))
                : admissionCall(tenant, session, leaf -> leaf.runAutomationOperation(tenant, session, body));
    }

    @Override
    public void runChildOperation(String tenant, String session, Map<String, Object> body) {
        Function<QwenHostedHarnessConnector, Void> action = leaf -> {
            leaf.runChildOperation(tenant, session, body);
            return null;
        };
        if ("cancel".equals(body.get("kind")) || "close_scope".equals(body.get("kind"))) {
            call(tenant, session, action);
        } else {
            admissionCall(tenant, session, action);
        }
    }

    @Override
    public Map<String, Object> runMessageOperation(String tenant, String session, Map<String, Object> body) {
        return "stop".equals(body.get("kind"))
                ? call(tenant, session, leaf -> leaf.runMessageOperation(tenant, session, body))
                : admissionCall(tenant, session, leaf -> leaf.runMessageOperation(tenant, session, body));
    }

    @Override
    public Map<String, Object> runChannelOperation(String tenant, String session, Map<String, Object> body) {
        return "cancel_delivery".equals(body.get("kind"))
                ? call(tenant, session, leaf -> leaf.runChannelOperation(tenant, session, body))
                : admissionCall(tenant, session, leaf -> leaf.runChannelOperation(tenant, session, body));
    }

    @Override
    public void rename(String tenant, String session, String title) {
        observe(tenant, session, null, leaf -> {
            leaf.rename(tenant, session, title);
            return null;
        });
    }

    @Override
    public void rename(String tenant, String session, String title, long revision) {
        // The title is already durable in SQL, so it reaches only a live holder: demand recorded for it on a
        // Session with no Turn would never be consumed.
        observe(tenant, session, null, leaf -> {
            leaf.rename(tenant, session, title, revision);
            return null;
        });
    }

    @Override
    public String closeSession(OperationRecord operation) {
        // A close opens nothing, so it reaches only a live holder; without one no Harness answers.
        Selected holder = select(operation.tenantId(), operation.sessionId(), false);
        return holder == null ? null
                : call(holder, leaf -> leaf.closeSession(operation.tenantId(), operation.sessionId()));
    }

    @Override
    public void runLifecycleChildOperation(OperationRecord operation, Map<String, Object> body) {
        lifecycleCall(operation, leaf -> {
            leaf.runLifecycleChildOperation(operation, body);
            return null;
        });
    }

    @Override
    public String closeSession(String tenant, String session) {
        return call(tenant, session, leaf -> leaf.closeSession(tenant, session));
    }

    @Override
    public Map<String, Object> readContextCompression(String tenant, String session, String operation) {
        return admissionCall(tenant, session, leaf -> leaf.readContextCompression(tenant, session, operation));
    }

    @Override
    public Map<String, Object> releaseOwnership(String tenant, String session,
            String operation, long expectedPlacementEpoch) {
        Map<String, Object> committed = placements.releaseReceipt(tenant, session, expectedPlacementEpoch, operation);
        if (committed != null) {
            return committed;
        }
        Selected selected = select(tenant, session, false);
        if (selected == null || selected.placement().epoch() != expectedPlacementEpoch) {
            throw new IllegalStateException("Original Harness placement is unavailable");
        }
        return call(selected, leaf -> leaf.releaseOwnership(tenant, session, operation, expectedPlacementEpoch));
    }

    @Override
    public boolean recheckRecoveryCleanup(String tenant, String session, String prompt) {
        return call(tenant, session, leaf -> leaf.recheckRecoveryCleanup(tenant, session, prompt));
    }

    @Override
    public JsonNode settleLifecycle(OperationRecord operation) {
        return lifecycleCall(operation, leaf -> leaf.settleLifecycle(operation));
    }

    @Override
    public void prepareLifecycleResources(OperationRecord operation) {
        lifecycleCall(operation, leaf -> {
            leaf.prepareLifecycleResources(operation);
            return null;
        });
    }

    @Override
    public void settleLifecycleResources(OperationRecord operation) {
        lifecycleCall(operation, leaf -> {
            leaf.settleLifecycleResources(operation);
            return null;
        });
    }

    @Override
    public void detachLifecycle(OperationRecord operation) {
        lifecycleCall(operation, leaf -> {
            leaf.detachLifecycle(operation);
            return null;
        });
    }

    @Override
    public void discardManagedRecovery(String tenant, String session) {
        observe(tenant, session, null, leaf -> {
            leaf.discardManagedRecovery(tenant, session);
            return null;
        });
    }

    @Override
    public RecoveryStatus inspectRecovery(String tenant, String session, String prompt) {
        Selected selected = select(tenant, session, false);
        return selected == null ? null : selected.channel().transport().beforeDeadline(
                System.nanoTime() + TimeUnit.SECONDS.toNanos(RECOVERY_VIEW_SECONDS),
                () -> call(selected, leaf -> leaf.inspectRecovery(tenant, session, prompt)));
    }

    @Override
    public RecoveryStatus confirmRecovery(String tenant, String session, String prompt) {
        return observe(tenant, session, null, leaf -> leaf.inspectRecovery(tenant, session, prompt));
    }

    @Override
    public RecoveryStatus inspectUnattachedRecovery(SessionRecord session, String promptId) {
        Selected selected = select(session.tenantId(), session.sessionId(), false);
        if (selected == null || !"ACTIVE".equals(selected.placement().state())) {
            return null;
        }
        var status = call(selected, leaf -> leaf.inspectUnattachedRecovery(session, promptId));
        if (!selected.placement().equals(placements.get(session.tenantId(), session.sessionId()))) {
            throw unavailable();
        }
        return status;
    }

    @Override
    public Attachment cachedRecoveryAttachment(String tenant, String session) {
        return observe(tenant, session, null, leaf -> leaf.cachedRecoveryAttachment(tenant, session));
    }
}
