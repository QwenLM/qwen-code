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
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessAttachmentLostFailure;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Holder;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.LifecycleClaim;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Placement;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionSkills;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.fasterxml.jackson.databind.JsonNode;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import javax.net.ssl.SSLContext;

import java.io.InputStream;
import java.net.URI;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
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
import java.util.function.Function;
import java.util.function.Supplier;
import java.util.stream.Collectors;
import java.util.stream.Stream;

/** Sticky routing over independently fenced Hosted process incarnations. */
public class HarnessPoolConnector implements HarnessConnector {
    private static final Logger LOG = LoggerFactory.getLogger(HarnessPoolConnector.class);
    private final ManagedAgentSettings properties;
    private final HarnessPlacementStore placements;
    private final WriterCredentialPolicy credentials;
    private final HarnessDiscovery discovery;
    private final Function<HarnessDiscovery.Endpoint, QwenHostedHarnessConnector> connectors;
    private final Function<HarnessDiscovery.Endpoint, HostedHarnessClient> clients;
    private final ManagedSessionSkills skills;
    private final SSLContext tls;
    private final Map<Owner, Member> members = new ConcurrentHashMap<>();
    // A pull holder is reached through its work poll, never at an address.
    private static final URI CHANNEL_URI = URI.create("http://holder-channel.invalid");
    private final Map<Owner, Channel> channels = new ConcurrentHashMap<>();
    // One per holder, so a holder that does not answer its negotiation delays no claim of another one.
    private final Map<Owner, Object> channelLocks = new ConcurrentHashMap<>();
    private volatile HarnessRequestStore requests;
    private final HolderWaits waits;
    private final AtomicInteger next = new AtomicInteger();
    private static final int REAPER_BATCH_SIZE = 32;
    private static final Set<String> REAPER_DEFER_CODES = Set.of("harness_owner_still_live",
            "harness_placement_changed", "harness_placement_not_admitted", "session_not_found");
    private final ScheduledExecutorService refreshes = Executors.newSingleThreadScheduledExecutor(runnable -> {
        Thread thread = new Thread(runnable, "managed-harness-pool");
        thread.setDaemon(true);
        return thread;
    });
    private volatile List<Member> accepting = List.of();
    private volatile Contract contract;
    private volatile boolean closed;
    private static final long CLAIM_FALLBACK_MILLIS = 30_000;
    // A caller waits this long for a claim before it answers the wait code and retries.
    private static final long CLAIM_WAIT_MILLIS = 2_000;
    // A poller polls at least every 20 seconds, so an older document belongs to a process that stopped.
    private static final long HOLDER_POLL_MILLIS = 60_000;
    private volatile boolean workPullEnabled;
    private volatile boolean holderChannelClaims;
    private volatile boolean firstPlacement;
    private volatile boolean pullOnly;
    // A poll takes it, so it is not the monitor that a refresh holds over its store reads.
    private final Object contractLock = new Object();
    // Whether some poller prepares packages through links: one is enough, since a poll without the feature gets none.
    private volatile boolean linkedPreparers;
    private volatile QwenHostedHarnessConnector sessionProfiles;
    private final Map<Owner, PolledCapabilities> holderPollers = new ConcurrentHashMap<>();
    private volatile Runnable demandListener = () -> {};
    private volatile LinkedPackagePreparation linkedPreparation;

    private record Owner(String instanceId, String bootId) {
    }

    private record Contract(Set<String> features, int title, int lifecycle, Set<String> profiles) {
        static Contract of(HostedHarnessCapabilities capabilities) {
            return new Contract(Set.copyOf(capabilities.getFeatures()), capabilities.getTitleProtocolVersion(),
                    capabilities.getLifecycleProtocolVersion(), Set.copyOf(capabilities.getLifecycleV2Profiles()));
        }

        /** What both can do; a protocol version they disagree on is none. */
        Contract common(Contract other) {
            return new Contract(common(features, other.features), title == other.title ? title : 0,
                    lifecycle == other.lifecycle ? lifecycle : 0, common(profiles, other.profiles));
        }

        private static Set<String> common(Set<String> one, Set<String> two) {
            return one.stream().filter(two::contains).collect(Collectors.toUnmodifiableSet());
        }

        /** The features and lifecycle profiles that this contract has and the other lacks. */
        Set<String> beyond(Contract other) {
            return Stream.concat(features.stream().filter(feature -> !other.features.contains(feature)),
                    profiles.stream().filter(profile -> !other.profiles.contains(profile)))
                    .collect(Collectors.toCollection(TreeSet::new));
        }
    }

    private static final class Member {
        private final HarnessDiscovery.Endpoint endpoint;
        private final HostedHarnessClient client;
        private final QwenHostedHarnessConnector connector;
        private volatile boolean reachable;
        private volatile boolean quiescing;
        private final AtomicInteger sideQueries = new AtomicInteger();
        Member(HarnessDiscovery.Endpoint endpoint, HostedHarnessClient client, QwenHostedHarnessConnector connector) {
            this.endpoint = endpoint;
            this.client = client;
            this.connector = connector;
        }

        Owner owner() {
            return new Owner(endpoint.instanceId(), client.capabilities().getBootId());
        }
    }

    private record Selected(Placement placement, Member member, QwenHostedHarnessConnector.PoolCall call) {
    }

    private record Channel(Member member, HarnessRequestChannel transport) {
    }

    /**
     * {@code placesNew}: whether the poll advertised first-placement/1 with a free slot. {@code contract}: in pull-only
     * mode, what the document negotiates, or null when it does not negotiate.
     */
    private record PolledCapabilities(byte[] document, long polledAt, boolean placesNew, Contract contract) {
    }

    public HarnessPoolConnector(ManagedAgentSettings properties, HarnessPlacementStore placements,
            HarnessDiscovery discovery, Function<HarnessDiscovery.Endpoint, QwenHostedHarnessConnector> connectors,
            ManagedSessionSkills skills) {
        this(properties, placements, discovery, connectors, skills, HarnessTls.poolContext(properties.getHarness().getPool()), null);
    }

    HarnessPoolConnector(ManagedAgentSettings properties, HarnessPlacementStore placements,
            HarnessDiscovery discovery, Function<HarnessDiscovery.Endpoint, QwenHostedHarnessConnector> connectors,
            ManagedSessionSkills skills, SSLContext tls,
            Function<HarnessDiscovery.Endpoint, HostedHarnessClient> clients) {
        this.properties = properties;
        this.placements = placements;
        this.credentials = new WriterCredentialPolicy(properties);
        this.discovery = discovery;
        this.connectors = connectors;
        this.skills = skills;
        this.tls = tls;
        if (!properties.getSessionStore().isEnabled() || !credentials.isBound()) {
            throw new IllegalStateException("Harness pool requires an enabled Session Store and binding key");
        }
        var settings = properties.getHarness();
        if (settings.getToken().isBlank() || !settings.getCapabilityDigest().matches("sha256:[0-9a-f]{64}")) {
            throw new IllegalStateException("Harness pool requires a token and capability digest");
        }
        if (!"static".equals(settings.getPool().getDiscovery())) {
            throw new IllegalStateException("Harness pool discovery must be static");
        }
        for (var endpoint : discovery.snapshot().endpoints()) {
            validateEndpoint(endpoint, tls);
        }
        this.clients = clients == null ? this::connect : clients;
        if (clients == null) {
            refreshes.scheduleWithFixedDelay(() -> {
                try {
                    refresh();
                } catch (RuntimeException unavailable) {
                    accepting = List.of();
                }
            }, 0, 5, TimeUnit.SECONDS);
        }
        this.waits = new HolderWaits(placements, () -> requests);
    }

    private HostedHarnessClient connect(HarnessDiscovery.Endpoint endpoint) {
        validateEndpoint(endpoint, tls);
        var settings = properties.getHarness();
        return HostedHarnessClient.builder().baseUri(endpoint.baseUri()).sslContext(tls)
                .bearerToken(settings.getToken()).capabilityDigest(settings.getCapabilityDigest())
                .connectTimeout(settings.getConnectTimeout()).requestTimeout(settings.getRequestTimeout())
                .loadTimeout(settings.getLoadTimeout()).heartbeatInterval(settings.getHeartbeatInterval()).build();
    }

    static void validateEndpoint(HarnessDiscovery.Endpoint endpoint, SSLContext tls) {
        var uri = endpoint.baseUri();
        if (endpoint.instanceId() == null || !endpoint.instanceId().matches("[A-Za-z0-9._:-]{1,128}")
                || uri == null || uri.getHost() == null || uri.getUserInfo() != null || uri.getQuery() != null
                || uri.getFragment() != null || uri.getPath() != null && !uri.getPath().isEmpty()
                        && !"/".equals(uri.getPath())) {
            throw new IllegalArgumentException("Invalid Harness pool endpoint");
        }
        boolean local = Set.of("127.0.0.1", "localhost", "[::1]", "::1").contains(uri.getHost());
        if (!("https".equals(uri.getScheme()) || local && "http".equals(uri.getScheme()))
                || !local && tls == null) {
            throw new IllegalArgumentException("Remote Harness pool endpoints require configured mTLS");
        }
    }

    synchronized void refresh() {
        if (closed) {
            return;
        }
        var snapshot = discovery.snapshot();
        if (!snapshot.current()) {
            accepting = List.of();
            return;
        }
        List<Member> ready = new ArrayList<>();
        for (var endpoint : snapshot.endpoints()) {
            if (closed) {
                return;
            }
            Member existing = members.values().stream()
                    .filter(member -> member.endpoint.instanceId().equals(endpoint.instanceId())
                            && member.endpoint.baseUri().equals(endpoint.baseUri()))
                    .filter(member -> member.reachable).findFirst().orElse(null);
            Member member = existing;
            HostedHarnessClient created = null;
            try {
                if (member == null) {
                    created = clients.apply(endpoint);
                    if (closed) {
                        created.close();
                        return;
                    }
                    var capabilities = created.capabilities();
                    if (!endpoint.instanceId().equals(capabilities.getInstanceId())
                            || !capabilities.getFeatures().containsAll(
                                    List.of("harness-pool-owner/1", "harness-instance-lifecycle/1"))) {
                        throw new IllegalStateException("Harness pool identity or capabilities differ");
                    }
                    Contract negotiated = Contract.of(capabilities);
                    if (contract != null && !contract.equals(negotiated)) {
                        throw new IllegalStateException("Harness pool capabilities are not homogeneous");
                    }
                    var leaf = connectors.apply(endpoint);
                    leaf.configurePool(endpoint, created, tls, skills);
                    member = new Member(endpoint, created, leaf);
                    Owner registeredOwner = member.owner();
                    var previous = members.putIfAbsent(registeredOwner, member);
                    if (previous != null) {
                        leaf.close();
                        member = previous;
                    }
                    created = null;
                    if (closed) {
                        members.remove(registeredOwner, member);
                        member.connector.close();
                        return;
                    }
                    contract = negotiated;
                }
                var status = member.client.readInstance();
                member.quiescing = !endpoint.accepting() || !"ACCEPTING".equals(status.get("state"));
                member.reachable = true;
                if (!member.quiescing) {
                    ready.add(member);
                }
            } catch (RuntimeException unavailable) {
                if (member != null) {
                    member.reachable = false;
                }
                if (created != null) {
                    created.close();
                }
            }
        }
        ready.sort(Comparator.comparing(member -> member.endpoint.instanceId()));
        accepting = List.copyOf(ready);
        reapDepartedPlacements(snapshot);
        members.entrySet().removeIf(entry -> {
            if (ready.contains(entry.getValue())) {
                return false;
            }
            Member member = entry.getValue();
            boolean owns = placements.hasUnreleasedOwnership(member.owner().instanceId(), member.owner().bootId());
            if (!owns && member.sideQueries.get() == 0) {
                member.connector.close();
                return true;
            }
            return false;
        });
        if (holderPollers.values().removeIf(polled -> !fresh(polled)) && pullOnly) {
            adoptPolled();
        }
        channels.entrySet().removeIf(entry -> {
            if (placements.hasUnreleasedOwnership(entry.getKey().instanceId(), entry.getKey().bootId())) {
                return false;
            }
            entry.getValue().member().connector.close();
            entry.getValue().transport().close();
            channelLocks.remove(entry.getKey());
            return true;
        });
    }

    private void reapDepartedPlacements(HarnessDiscovery.Snapshot snapshot) {
        List<Member> candidates = accepting.stream()
                .filter(value -> value.reachable && !value.quiescing).toList();
        if (candidates.isEmpty()) {
            return;
        }
        // Unreachability alone never authorizes recovery; it only lets the
        // Store consider the independent lease/seal proof. Unknown health is
        // never enough, so instances without a negotiated member stay excluded.
        Set<String> configured = Set.copyOf(snapshot.endpoints().stream()
                .map(HarnessDiscovery.Endpoint::instanceId).toList());
        Set<String> excluded = new HashSet<>(configured);
        for (String instanceId : configured) {
            List<Member> incarnations = members.values().stream()
                    .filter(member -> member.endpoint.instanceId().equals(instanceId)).toList();
            if (!incarnations.isEmpty() && incarnations.stream().noneMatch(member -> member.reachable)) {
                excluded.remove(instanceId);
            }
        }
        for (Placement candidate : placements.findExpiredSuspensions(excluded, REAPER_BATCH_SIZE)) {
            Member successor = candidates.get(Math.floorMod(next.getAndIncrement(), candidates.size()));
            try {
                placements.takeover(candidate.tenantId(), candidate.sessionId(), candidate,
                        successor.endpoint.instanceId(), successor.owner().bootId());
            } catch (ManagedAgentException refusal) {
                if (!REAPER_DEFER_CODES.contains(refusal.getCode())) {
                    throw refusal;
                }
            }
        }
    }

    private static boolean matches(Placement placement, Member member) {
        return placement != null && placement.instanceId().equals(member.endpoint.instanceId())
                && placement.bootId().equals(member.client.capabilities().getBootId());
    }

    private Selected select(String tenant, String session, boolean mayAcquire) {
        return select(tenant, session, mayAcquire, null);
    }

    private Selected select(String tenant, String session, boolean mayAcquire, OperationRecord operation) {
        if (closed) {
            throw unavailable();
        }
        Holder holder = placements.holder(tenant, session);
        Placement placement = holder.placement();
        boolean pullHeld = pullHeld(holder);
        if (pullHeld && holder.live()) {
            return new Selected(placement, channel(placement), poolCall(tenant, session, placement));
        }
        // A pull holder whose reservation or writer lease lapsed is unreachable, like a departed member.
        Member member = placement == null || pullHeld ? null
                : members.get(new Owner(placement.instanceId(), placement.bootId()));
        boolean quiescingOwner = member != null && member.reachable && member.quiescing && "ACTIVE".equals(placement.state());
        if (mayAcquire && (placement == null || member == null || !member.reachable
                || quiescingOwner || !"ACTIVE".equals(placement.state()))) {
            // Before any member is chosen, so demand is recorded even when no push member accepts.
            // Pull-only mode has no member to fall back to, so every such Session waits for a claim, for a
            // lifecycle operation too: a poller claims it under the operation's claim.
            if (workPull() && (pullOnly || operation == null && (placement == null ? placesNew()
                    : pullHeld || !"ACTIVE".equals(placement.state())))) {
                long demandAge = placements.recordDemand(tenant, session);
                long waitStarted = System.nanoTime();
                demandListener.run();
                if (pullOnly || demandAge < CLAIM_FALLBACK_MILLIS) {
                    // Only a caller on a virtual thread, such as the dispatcher, waits: a sweep on a scheduler
                    // thread calls for one Session after another, and its next pass retries anyway.
                    Selected claimed = Thread.currentThread().isVirtual() ? awaitClaim(tenant, session) : null;
                    if (claimed != null) {
                        return claimed;
                    }
                    throw pullOnly
                            ? new HarnessClaimWait(demandAge
                                    + TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - waitStarted))
                            : new ManagedAgentException(409, "harness_placement_released",
                                    "The Session waits for a Harness poller to claim it.");
                }
            }
            List<Member> candidates = accepting.stream()
                    .filter(value -> value.reachable && !value.quiescing).toList();
            if (candidates.isEmpty()) {
                // A released placement's owner has let the Session go and can answer its calls
                // hosted_session_not_found, which a caller may take for the Session having ended
                // (#15795). A quiescing owner still holds the Session until its release commits.
                if (member == null || !member.reachable || "RELEASED".equals(placement.state())) {
                    throw unavailable();
                }
            } else {
                Member candidate = candidates.get(Math.floorMod(next.getAndIncrement(), candidates.size()));
                try {
                    if (operation == null) {
                        placement = placement == null
                                ? placements.assign(tenant, session, candidate.endpoint.instanceId(), candidate.owner().bootId())
                                : placements.takeover(tenant, session, placement, candidate.endpoint.instanceId(), candidate.owner().bootId());
                    } else {
                        placement = placement == null
                                ? placements.assignForLifecycle(operation, candidate.endpoint.instanceId(), candidate.owner().bootId())
                                : placements.takeoverForLifecycle(operation, placement, candidate.endpoint.instanceId(), candidate.owner().bootId());
                    }
                } catch (ManagedAgentException refusal) {
                    if (!quiescingOwner || !member.reachable || refusal.getStatus() != 409
                            || !"harness_owner_still_live".equals(refusal.getCode())) {
                        throw refusal;
                    }
                    // Keep completion RPCs on the live owner while its SQL fence
                    // refuses a handoff; its process gate still rejects new work.
                }
                member = members.get(new Owner(placement.instanceId(), placement.bootId()));
            }
        }
        if (placement == null || member == null) {
            if (mayAcquire) {
                throw unavailable();
            }
            return null;
        }
        return new Selected(placement, member, poolCall(tenant, session, placement));
    }

    /** The claim a poller commits while the caller waits, reached through its channel; null when none came. */
    private Selected awaitClaim(String tenant, String session) {
        long deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(CLAIM_WAIT_MILLIS);
        try (var signal = waits.claim(tenant, session)) {
            while (!closed) {
                long remaining = deadline - System.nanoTime();
                if (remaining <= 0) {
                    return null;
                }
                signal.await(remaining);
                Holder holder = placements.holder(tenant, session);
                if (pullHeld(holder) && holder.live()) {
                    Placement placement = holder.placement();
                    return new Selected(placement, channel(placement), poolCall(tenant, session, placement));
                }
            }
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
        }
        return null;
    }

    private static boolean pullHeld(Holder holder) {
        return holder.pullHeld() && holder.placement() != null && !"RELEASED".equals(holder.placement().state());
    }

    @Override
    public String pullHolderBoot(String tenant, String session) {
        Holder holder = placements.holder(tenant, session);
        return pullHeld(holder) && holder.live() ? holder.placement().bootId() : null;
    }

    private QwenHostedHarnessConnector.PoolCall poolCall(String tenant, String session, Placement placement) {
        String workspace = placement.workspaceId() == null
                ? properties.getSessionStore().getWorkspaceId() : placement.workspaceId();
        var descriptor = new HostedHarnessPlacement(placement.instanceId(), placement.bootId(), placement.epoch());
        String token = credentials.issue(tenant, workspace, session, placement.instanceId(), placement.bootId(), placement.epoch());
        return new QwenHostedHarnessConnector.PoolCall(tenant, session, descriptor, token);
    }

    /** Lets a pull-held placement reach its holder through the request channel of the work poll. */
    public void useHolderChannel(HarnessRequestStore store) {
        requests = store;
    }

    /**
     * In pull-only mode, prepares packages through any capable poller, with their bytes in object storage. An item
     * that no poller receives within {@code unclaimedMillis} fails as unavailable.
     */
    public void usePackagePreparationLinks(ToolPublicationObjectStore objects, long unclaimedMillis) {
        HarnessRequestStore store = requests;
        if (store == null) {
            throw new IllegalStateException("Linked package preparation requires the holder channel");
        }
        linkedPreparation = new LinkedPackagePreparation(store, objects, waits, () -> demandListener.run(),
                unclaimedMillis);
    }

    /** One SDK client per pull holder process; its capabilities are negotiated through the channel too. */
    private Member channel(Placement placement) {
        HarnessRequestStore store = requests;
        if (closed || store == null) {
            throw unavailable();
        }
        Owner owner = new Owner(placement.instanceId(), placement.bootId());
        Channel existing = channels.get(owner);
        if (existing != null) {
            return existing.member();
        }
        synchronized (channelLocks.computeIfAbsent(owner, ignored -> new Object())) {
            if (closed) {
                throw unavailable();
            }
            existing = channels.get(owner);
            if (existing != null) {
                return existing.member();
            }
            var transport = new HarnessRequestChannel(owner.instanceId(), owner.bootId(), placements, store, waits,
                    () -> demandListener.run(), () -> polledCapabilities(owner));
            HostedHarnessClient unownedClient = null;
            try {
                HostedHarnessClient client = transport.forSession(placement.sessionId(),
                        () -> channelClient(transport));
                unownedClient = client;
                var capabilities = client.capabilities();
                if (!owner.instanceId().equals(capabilities.getInstanceId())
                        || !owner.bootId().equals(capabilities.getBootId())
                        || !agrees(Contract.of(capabilities))) {
                    throw unavailable();
                }
                var endpoint = new HarnessDiscovery.Endpoint(owner.instanceId(), CHANNEL_URI, true);
                var leaf = connectors.apply(endpoint);
                leaf.configurePool(endpoint, client, tls, skills);
                unownedClient = null;
                var created = new Channel(new Member(endpoint, client, leaf), transport);
                created.member().reachable = true;
                Channel raced = channels.putIfAbsent(owner, created);
                if (raced != null) {
                    created.member().connector.close();
                    created.transport().close();
                    return raced.member();
                }
                if (closed) {
                    channels.remove(owner, created);
                    created.member().connector.close();
                    throw unavailable();
                }
                return created.member();
            } catch (RuntimeException failure) {
                if (unownedClient != null) {
                    unownedClient.close();
                }
                transport.close();
                throw failure;
            }
        }
    }

    private HostedHarnessClient channelClient(HarnessRequestChannel transport) {
        var settings = properties.getHarness();
        return HostedHarnessClient.builder().baseUri(CHANNEL_URI).httpClient(transport)
                .bearerToken(settings.getToken()).capabilityDigest(settings.getCapabilityDigest())
                .requestTimeout(settings.getRequestTimeout()).loadTimeout(settings.getLoadTimeout())
                .heartbeatInterval(settings.getHeartbeatInterval()).build();
    }

    /** Whether a holder's contract agrees with the members'; in pull-only mode each holder brings its own. */
    private boolean agrees(Contract negotiated) {
        if (pullOnly) {
            adoptFirst(negotiated);
            return true;
        }
        Contract current = contract;
        return current == null || current.equals(negotiated);
    }

    private void adoptFirst(Contract holder) {
        synchronized (contractLock) {
            if (contract == null) {
                adopt(List.of(holder));
            }
        }
    }

    /** Takes the contract from the pollers of the last minute; with none, what they last offered stays. */
    private void adoptPolled() {
        synchronized (contractLock) {
            List<Contract> polled = holderPollers.values().stream().filter(HarnessPoolConnector::fresh)
                    .map(PolledCapabilities::contract).filter(Objects::nonNull).toList();
            if (!polled.isEmpty()) {
                adopt(polled);
            }
        }
    }

    /** A Session may land on any of these processes, so it is offered only what all of them can do. */
    private void adopt(List<Contract> known) {
        linkedPreparers = known.stream()
                .anyMatch(each -> HarnessFeature.PACKAGE_PREPARATION_LINK.in(each.features()));
        contract = known.stream().reduce(Contract::common).orElseThrow();
    }

    /**
     * What a poller's document negotiates through the SDK, as a member's does; null when it does not, or when it
     * lacks event ingest, which a pull-held Turn requires.
     */
    private Contract negotiate(Owner owner, byte[] document) {
        var transport = new HarnessRequestChannel(owner.instanceId(), owner.bootId(), placements, requests, waits,
                () -> {}, () -> document);
        try (transport; var client = channelClient(transport)) {
            var capabilities = client.capabilities();
            return owner.instanceId().equals(capabilities.getInstanceId())
                    && owner.bootId().equals(capabilities.getBootId())
                    && HarnessFeature.EVENT_INGEST.in(capabilities.getFeatures()) ? Contract.of(capabilities) : null;
        } catch (RuntimeException invalid) {
            return null;
        }
    }

    /**
     * Turns on the push-side claim gate (qwen.managed-agent.harness-pull.enabled). With holder-channel claims
     * (event ingest enabled), pollers need not be members, so the gate no longer waits for the pool to advertise
     * work-pull/1.
     */
    public void enableWorkPull(boolean holderChannel) {
        holderChannelClaims = holderChannel;
        workPullEnabled = true;
    }

    private boolean workPull() {
        return workPullEnabled && (holderChannelClaims || feature(HarnessFeature.WORK_PULL));
    }

    /**
     * Places Sessions that have no placement by claim
     * (qwen.managed-agent.harness-pull.first-placement.enabled); effective only with holder-channel claims.
     */
    public void enableFirstPlacement() {
        firstPlacement = true;
    }

    /**
     * Serves with no static member (an enabled pool without instances): the feature contract is what the
     * holder-channel pollers have in common, and every Session without a live pull holder waits for a claim.
     */
    public void enablePullOnly() {
        pullOnly = true;
        // With no member to ask, a leaf that never contacts a Harness reads each Session's client-files profile.
        sessionProfiles = connectors.apply(new HarnessDiscovery.Endpoint("session-profiles", CHANNEL_URI, false));
    }

    @Override
    public boolean awaitsContract() {
        return pullOnly && contract == null;
    }

    @Override
    public boolean pullOnly() {
        return pullOnly;
    }

    @Override
    public Long unclaimedDemandAgeMillis(String tenant, String session) {
        return !closed && pullOnly ? placements.unclaimedDemandAgeMillis(tenant, session) : null;
    }

    /**
     * Whether a new Session waits for a claim: only while a poller that could take it last polled this instance
     * with a free slot, since otherwise the wait would only add the fallback window.
     */
    private boolean placesNew() {
        return firstPlacement && holderChannelClaims
                && holderPollers.values().stream().anyMatch(polled -> polled.placesNew() && fresh(polled));
    }

    @Override
    public void recordHolderPoller(String instanceId, String bootId, byte[] capabilities, boolean placesNew) {
        Owner owner = new Owner(instanceId, bootId);
        Contract polled = null;
        if (pullOnly) {
            PolledCapabilities previous = holderPollers.get(owner);
            if (previous != null && Arrays.equals(previous.document(), capabilities)) {
                polled = previous.contract();
            } else {
                polled = negotiate(owner, capabilities);
                Contract known = contract;
                if (polled == null) {
                    LOG.warn("Hosted Harness poller instance={} boot={} receives no claims: its capabilities"
                            + " do not negotiate", instanceId, bootId);
                } else if (known != null && !known.equals(polled)) {
                    LOG.info("Hosted Harness poller instance={} boot={} differs from the pollers before it:"
                            + " lacks={} adds={}", instanceId, bootId, known.beyond(polled), polled.beyond(known));
                }
            }
        }
        holderPollers.put(owner, new PolledCapabilities(capabilities, System.nanoTime(), placesNew, polled));
        if (pullOnly) {
            adoptPolled();
        }
    }

    private byte[] polledCapabilities(Owner owner) {
        PolledCapabilities polled = holderPollers.get(owner);
        return polled == null || !fresh(polled) ? null : polled.document();
    }

    private static boolean fresh(PolledCapabilities polled) {
        return System.nanoTime() - polled.polledAt() <= TimeUnit.MILLISECONDS.toNanos(HOLDER_POLL_MILLIS);
    }

    /**
     * A holder-channel poller claims without being a member; a quiescing member, or in pull-only mode a poller
     * whose document does not negotiate, still claims nothing.
     */
    private boolean holderPoller(Owner owner) {
        Member member = members.get(owner);
        PolledCapabilities polled = holderPollers.get(owner);
        return holderChannelClaims && polled != null && fresh(polled) && (member == null || !member.quiescing)
                && (!pullOnly || polled.contract() != null);
    }

    @Override
    public boolean acceptsWorkPullClaims(String instanceId, String bootId) {
        Owner owner = new Owner(instanceId, bootId);
        Member member = members.get(owner);
        return workPull() && (holderPoller(owner) || member != null && member.reachable && !member.quiescing);
    }

    @Override
    public boolean acceptsWorkPullReoffers(String instanceId, String bootId) {
        Owner owner = new Owner(instanceId, bootId);
        return workPull() && (members.containsKey(owner) || holderPoller(owner));
    }

    @Override
    public boolean servesClaim(Placement placement, LifecycleClaim lifecycle) {
        // Members share one contract; pollers in pull-only mode may not.
        return !pullOnly || holderPoller(new Owner(placement.instanceId(), placement.bootId()))
                && channel(placement).connector.serves(placement.tenantId(), placement.sessionId(), lifecycle);
    }

    @Override
    public boolean acceptsPackagePreparation(String instanceId, String bootId) {
        if (!pullOnly) {
            return true;
        }
        Owner owner = new Owner(instanceId, bootId);
        PolledCapabilities polled = holderPollers.get(owner);
        return polled != null && polled.contract() != null && holderPoller(owner)
                && HarnessFeature.PACKAGE_PREPARATION_LINK.in(polled.contract().features());
    }

    @Override
    public Map<String, Object> claimLoad(String tenant, String session, Placement placement) {
        Owner owner = new Owner(placement.instanceId(), placement.bootId());
        Member member = members.get(owner);
        if (member == null && !closed && holderPoller(owner)) {
            // Its own channel client builds the load; the poll's capabilities answer its negotiation.
            member = channel(placement);
        }
        if (closed || member == null) {
            throw unavailable();
        }
        Member loader = member;
        return loader.connector.withPlacement(poolCall(tenant, session, placement),
                () -> loader.connector.passiveWakeLoad(tenant, session));
    }

    @Override
    public void onClaimDemand(Runnable listener) {
        demandListener = listener;
    }

    @Override
    public void requestAnswered(String tenant, String requestId) {
        waits.answered(tenant, requestId);
    }

    private static ManagedAgentException unavailable() {
        return new ManagedAgentException(503, "harness_pool_unavailable", "No compatible Harness owner is available");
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
                    selectedCall.writerToken(), true);
            return call(new Selected(fresh.placement(), fresh.member(), retry), action);
        }
    }

    private <T> T lifecycleCall(OperationRecord operation, Function<QwenHostedHarnessConnector, T> action) {
        return call(select(operation.tenantId(), operation.sessionId(), true, operation), action);
    }

    private <T> T call(Selected selected, Function<QwenHostedHarnessConnector, T> action) {
        try {
            Supplier<T> invoke = () -> selected.member().connector.withPlacement(selected.call(),
                    () -> action.apply(selected.member().connector));
            Placement placement = selected.placement();
            Channel channel = placement == null ? null : channels.get(new Owner(placement.instanceId(), placement.bootId()));
            // A holder's exchange whose path names no Session, such as a create, queues on the Session of this call.
            return channel != null && channel.member() == selected.member()
                    ? channel.transport().forSession(selected.call().sessionId(), invoke) : invoke.get();
        } catch (DaemonTransportException | HostedHarnessGenerationException | MutationOutcomeUnknownException error) {
            // The SDK reports a channel refusal, such as a placement that moved before delivery, as a transport
            // failure; the caller selects again on the refusal itself.
            for (Throwable cause = error.getCause(); cause != null; cause = cause.getCause()) {
                if (cause instanceof ManagedAgentException refused) {
                    throw refused;
                }
            }
            selected.member().reachable = false;
            throw error;
        }
    }

    private <T> T observe(String tenant, String session, T absent, Function<QwenHostedHarnessConnector, T> action) {
        Selected selected = select(tenant, session, false);
        return selected == null ? absent : selected.member().connector.withPlacement(selected.call(),
                () -> action.apply(selected.member().connector));
    }

    @Override
    public boolean isAvailable() {
        return !closed;
    }

    private boolean feature(HarnessFeature feature) {
        return contract != null && feature.in(contract.features());
    }

    @Override
    public boolean supportsApprovalSelection() {
        return feature(HarnessFeature.APPROVAL_SELECTION);
    }

    @Override
    public boolean supportsLiveApprovalSelection() {
        return feature(HarnessFeature.LIVE_APPROVAL_SELECTION);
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
    public boolean supportsModelSelection() {
        return feature(HarnessFeature.MODEL_SELECTION);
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
    public boolean supportsUserMessageQueue() { return feature(HarnessFeature.USER_MESSAGE_QUEUE); }

    @Override
    public boolean supportsSideQueries() {
        return feature(HarnessFeature.SIDE_QUERY) && (pullOnly || !accepting.isEmpty());
    }

    @Override
    public boolean supportsEventIngest() {
        return feature(HarnessFeature.EVENT_INGEST);
    }

    @Override
    public SideQueryTarget prepareSideQuery(String tenant, String session) {
        if (closed || !supportsSideQueries()) {
            throw new ManagedAgentException(503, "harness_unavailable", "No side-query Harness is available.");
        }
        return pullOnly ? holderSideQuery(tenant, session) : memberSideQuery(tenant, session);
    }

    /** The Session's holder runs the query, and each of its exchanges queues on the Session in the holder's channel. */
    private SideQueryTarget holderSideQuery(String tenant, String session) {
        Selected holder = select(tenant, session, true);
        var target = holder.member().connector.prepareSideQuery(tenant, session);
        return new SideQueryTarget() {
            @Override public String instanceId() { return target.instanceId(); }
            @Override public String bootId() { return target.bootId(); }
            @Override public Map<String, Object> submit(Map<String, Object> body) {
                return call(holder, leaf -> target.submit(body));
            }
            @Override public Map<String, Object> status(String id, Map<String, Object> claim) {
                return call(holder, leaf -> target.status(id, claim));
            }
            @Override public void cancel(String id, Map<String, Object> claim) {
                call(holder, leaf -> {
                    target.cancel(id, claim);
                    return null;
                });
            }
            @Override public void close() { target.close(); }
        };
    }

    private synchronized SideQueryTarget memberSideQuery(String tenant, String session) {
        if (closed || !supportsSideQueries()) {
            throw new ManagedAgentException(503, "harness_unavailable", "No side-query Harness is available.");
        }
        var candidates = accepting;
        var member = candidates.get(Math.floorMod(next.getAndIncrement(), candidates.size()));
        var selected = member.connector.prepareSideQuery(tenant, session);
        member.sideQueries.incrementAndGet();
        return new SideQueryTarget() {
            private boolean released;
            @Override public String instanceId() { return member.owner().instanceId(); }
            @Override public String bootId() { return member.owner().bootId(); }
            @Override public Map<String, Object> submit(Map<String, Object> body) { return selected.submit(body); }
            @Override public Map<String, Object> status(String id, Map<String, Object> claim) { return selected.status(id, claim); }
            @Override public void cancel(String id, Map<String, Object> claim) { selected.cancel(id, claim); }
            @Override public synchronized void close() {
                if (!released) {
                    released = true;
                    selected.close();
                    member.sideQueries.decrementAndGet();
                }
            }
        };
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
    public boolean supportsSessionExtensions() {
        return feature(HarnessFeature.SESSION_EXTENSIONS);
    }

    @Override
    public boolean supportsPackagePreparation() {
        // With no member, only a poller can prepare, from object storage it reaches through signed links.
        return pullOnly ? linkedPreparation != null && linkedPreparers : feature(HarnessFeature.PACKAGE_PREPARATION);
    }

    private LinkedPackagePreparation linkedPreparation() {
        LinkedPackagePreparation linked = linkedPreparation;
        if (closed || linked == null || !supportsPackagePreparation()) {
            throw new ManagedAgentException(503, "package_preparation_unavailable", "Package preparation is unavailable.");
        }
        return linked;
    }

    private Member packagePreparationMember() {
        List<Member> candidates = accepting;
        if (closed || !supportsPackagePreparation() || candidates.isEmpty()) {
            throw new ManagedAgentException(503, "package_preparation_unavailable", "Package preparation is unavailable.");
        }
        Member member = candidates.get(Math.floorMod(next.getAndIncrement(), candidates.size()));
        if (!member.reachable || member.quiescing) {
            throw new ManagedAgentException(503, "package_preparation_unavailable", "Package preparation is unavailable.");
        }
        return member;
    }

    @Override
    public PreparedPackage preparePackage(Map<String, Object> metadata, InputStream source) {
        return pullOnly ? linkedPreparation().prepare(metadata, source)
                : packagePreparationMember().connector.preparePackage(metadata, source);
    }

    @Override
    public Map<String, Object> inspectPackage(Map<String, Object> metadata, InputStream source) {
        return pullOnly ? linkedPreparation().inspect(metadata, source)
                : packagePreparationMember().connector.inspectPackage(metadata, source);
    }

    @Override
    public Map<String, Object> previewPackage(Map<String, Object> metadata, InputStream source) {
        return pullOnly ? linkedPreparation().preview(metadata, source)
                : packagePreparationMember().connector.previewPackage(metadata, source);
    }

    @Override
    public boolean supportsRuntimeSkillImport() { return feature(HarnessFeature.RUNTIME_SKILL_IMPORT); }

    @Override
    public boolean supportsClientFiles() { return feature(HarnessFeature.CLIENT_FILES); }

    @Override
    public boolean supportsClientFiles(SessionRecord session) {
        if (!feature(HarnessFeature.CLIENT_FILES)) {
            return false;
        }
        if (pullOnly) {
            return sessionProfiles.clientFilesProfile(session);
        }
        // All pool members share the same deployment/session dispatch policy;
        // ask any ready member so the capability matches the register refusal.
        for (Member member : accepting) {
            if (member.reachable) {
                return member.connector.supportsClientFiles(session);
            }
        }
        return true;
    }

    @Override
    public Map<String, Object> clientFilesOperation(String tenantId, String sessionId, Map<String, Object> body) {
        // Without a live holder no client is registered, so only a registration has the Session claimed.
        Selected selected = select(tenantId, sessionId, pullOnly && "register".equals(body.get("action")));
        if (selected == null) {
            throw new ManagedAgentException(503, "client_files_relay_unavailable",
                    "No Hosted Harness accepts the Session.");
        }
        return call(selected, connector -> connector.clientFilesOperation(tenantId, sessionId, body));
    }

    private <T> T existingRuntimeSkillOwner(String tenant, String session, Function<QwenHostedHarnessConnector, T> action) {
        Selected selected = select(tenant, session, false);
        if (selected == null) {
            throw new ManagedAgentException(409, "managed_extension_owner_unavailable", "The original Runtime owner is unavailable.");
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
    public Map<String, Object> continueExtensionOperation(String tenant, String session, String operationId, boolean recoverPrevious) {
        return call(tenant, session, leaf -> leaf.continueExtensionOperation(tenant, session, operationId, recoverPrevious));
    }

    @Override
    public boolean isWorkspaceFilesAvailable() {
        return properties.getHarness().isWorkspaceFilesEnabled();
    }

    @Override
    public boolean supportsFencedTitles() {
        return contract != null && contract.title() == 1;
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
        // D3: ordinary files joins the negotiated v2 profiles, keeping its
        // availability gate; external-files stays on the saved v1 path above.
        if (WorkspaceToolProfiles.FILES.equals(profile) && !isWorkspaceFilesAvailable()) {
            return false;
        }
        return contract != null
                && WorkspaceToolProfiles.lifecycleProtocol(profile) == 2
                && contract.profiles().contains(profile);
    }

    @Override
    public boolean supportsSavedLifecycle(String profile) {
        return WorkspaceToolProfiles.isExternal(profile)
                ? contract != null && contract.lifecycle() == 1 && contract.features().contains(profile)
                : supportsLifecycle(profile);
    }

    @Override
    public boolean supportsPublicChildAgents() {
        // D5′: the negotiated pool contract gates children — the same feature
        // token and lifecycle v2 Shell the single connector reads.
        Contract negotiated = contract;
        return negotiated != null
                && HarnessFeature.PUBLIC_CHILD_AGENTS.in(negotiated.features())
                && supportsLifecycle(WorkspaceToolProfiles.SHELL);
    }

    @Override
    public List<AttachedSession> attachedSessions() {
        List<AttachedSession> attached = new ArrayList<>();
        for (Member member : members.values()) {
            for (var session : member.connector.attachedSessions()) {
                Placement placement = placements.get(session.tenantId(), session.sessionId());
                if (matches(placement, member) && placement.epoch() == session.placementEpoch()) {
                    attached.add(session);
                }
            }
        }
        return List.copyOf(attached);
    }

    @Override
    public Map<String, Object> drainInstance(String instance, String operationId) {
        Member member = members.values().stream().filter(value -> value.endpoint.instanceId().equals(instance)
                && value.reachable).findFirst().orElseThrow(HarnessPoolConnector::unavailable);
        var receipt = member.client.drainInstance(operationId);
        member.quiescing = true;
        accepting = accepting.stream().filter(value -> value != member).toList();
        return receipt;
    }

    @Override
    public ContextCompressionSubmission prepareContextCompression(String tenant, String session, Map<String, Object> body) {
        Selected selected = select(tenant, session, true);
        var submission = selected.member().connector.withPlacement(selected.call(),
                () -> selected.member().connector.prepareContextCompression(tenant, session, body));
        return () -> selected.member().connector.withPlacement(selected.call(), submission::submit);
    }

    @Override
    public void close() {
        closed = true;
        refreshes.shutdownNow();
        waits.close();
        discovery.close();
        members.values().forEach(member -> member.connector.close());
        members.clear();
        channels.values().forEach(channel -> {
            channel.member().connector.close();
            channel.transport().close();
        });
        channels.clear();
        channelLocks.clear();
        accepting = List.of();
        if (sessionProfiles != null) {
            sessionProfiles.close();
        }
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
    public Attachment recoverManagedFailureCancellation(String tenant, String session, String turn, String owner, String prompt) {
        return call(tenant, session, leaf -> leaf.recoverManagedFailureCancellation(tenant, session, turn, owner, prompt));
    }

    @Override
    public Admission submit(String tenant, String session, String prompt, List<Map<String, Object>> input, String digest) {
        return call(tenant, session, leaf -> leaf.submit(tenant, session, prompt, input, digest));
    }

    @Override
    public Admission submit(String tenant, String session, String prompt, List<Map<String, Object>> input, String digest,
            String ingestTurn) {
        return call(tenant, session, leaf -> leaf.submit(tenant, session, prompt, input, digest, ingestTurn));
    }

    @Override
    public Admission continueManagedRuntime(String tenant, String session, String prompt, String checkpoint, String activation) {
        return call(tenant, session, leaf -> leaf.continueManagedRuntime(tenant, session, prompt, checkpoint, activation));
    }

    @Override
    public Admission cancelManagedRuntime(String tenant, String session, String prompt, String checkpoint, String activation) {
        return call(tenant, session, leaf -> leaf.cancelManagedRuntime(tenant, session, prompt, checkpoint, activation));
    }

    @Override
    public SourceStream stream(String tenant, String session, long last, String epoch) {
        return call(tenant, session, leaf -> leaf.stream(tenant, session, last, epoch));
    }

    @Override
    public void pushEvents(String tenant, String session, String turn, String prompt, String epoch, long after) {
        call(tenant, session, leaf -> {
            leaf.pushEvents(tenant, session, turn, prompt, epoch, after);
            return null;
        });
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
        call(tenant, session, leaf -> {
            leaf.rename(tenant, session, title);
            return null;
        });
    }

    @Override
    public void rename(String tenant, String session, String title, long revision) {
        call(tenant, session, leaf -> {
            leaf.rename(tenant, session, title, revision);
            return null;
        });
    }

    @Override
    public String closeSession(OperationRecord operation) {
        if (pullOnly) {
            // A close opens nothing, so it reaches only a live holder; without one no Harness answers.
            Selected holder = select(operation.tenantId(), operation.sessionId(), false);
            return holder == null ? null
                    : call(holder, leaf -> leaf.closeSession(operation.tenantId(), operation.sessionId()));
        }
        return lifecycleCall(operation, leaf -> leaf.closeSession(operation.tenantId(), operation.sessionId()));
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
    public boolean activateForWake(String tenant, String session) {
        return call(tenant, session, leaf -> leaf.activateForWake(tenant, session));
    }

    @Override
    public Map<String, Object> runContextCompression(String tenant, String session, Map<String, Object> body) {
        return call(tenant, session, leaf -> leaf.runContextCompression(tenant, session, body));
    }

    @Override
    public Map<String, Object> readContextCompression(String tenant, String session, String operation) {
        return call(tenant, session, leaf -> leaf.readContextCompression(tenant, session, operation));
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
        return selected.member().connector.withPlacement(selected.call(),
                () -> selected.member().connector.releaseOwnership(
                        tenant, session, operation, expectedPlacementEpoch));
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
        return observe(tenant, session, null, leaf -> leaf.inspectRecovery(tenant, session, prompt));
    }

    @Override
    public RecoveryStatus inspectUnattachedRecovery(SessionRecord session, String promptId) {
        Selected selected = select(session.tenantId(), session.sessionId(), false);
        if (selected == null || !"ACTIVE".equals(selected.placement().state())) {
            return null;
        }
        if (!selected.member().reachable) {
            throw unavailable();
        }
        var leaf = selected.member().connector;
        var status = leaf.withPlacement(selected.call(), () -> leaf.inspectUnattachedRecovery(session, promptId));
        if (!selected.placement().equals(placements.get(session.tenantId(), session.sessionId()))) {
            throw unavailable();
        }
        return status;
    }

    @Override
    public Attachment cachedRecoveryAttachment(String tenant, String session) {
        return observe(tenant, session, null, leaf -> leaf.cachedRecoveryAttachment(tenant, session));
    }

    @Override
    public SourceStream observeStream(String tenant, String session, String boot, long last, String epoch) {
        SourceStream stream = observe(tenant, session, null, leaf -> leaf.observeStream(tenant, session, boot, last, epoch));
        if (stream == null) {
            throw unavailable();
        }
        return stream;
    }
}
