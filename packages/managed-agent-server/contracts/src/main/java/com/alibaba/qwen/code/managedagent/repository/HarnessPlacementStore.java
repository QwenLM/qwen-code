package com.alibaba.qwen.code.managedagent.repository;

import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionKey;

import java.util.Collection;
import java.util.List;
import java.util.Map;
import java.util.Set;

public interface HarnessPlacementStore {
    public static final String RELEASE_DOMAIN = "hosted_harness_release";

    public record Placement(String tenantId, String sessionId, String workspaceId,
            String instanceId, String bootId, long epoch, String state) {
    }

    /**
     * {@code loads}: whether the claimer loads the Session. A Session never placed has nothing to load, and one pending
     * close, archive or delete is loaded by its lifecycle operation, so either claim is placement-only.
     */
    public record Claim(Placement placement, long reservedUntil, boolean loads) {
    }

    /**
     * A claim candidate; its placement has no instance when the Session has never been placed. {@code lifecycle} is
     * the open close, archive or delete under whose claim a Session pending it is claimed.
     */
    public record Candidate(Placement placement, boolean loads, LifecycleClaim lifecycle) {
        public Candidate(Placement placement, boolean loads) {
            this(placement, loads, null);
        }
    }

    /** The claim of an open close, archive or delete operation, as the operation record carries it. */
    public record LifecycleClaim(String operationId, String kind, long claimGeneration, String owner,
            int protocolVersion) {
    }

    /**
     * A placement with whether a work poller holds it, reached only through its poll, and whether that holder
     * still counts as live: inside its claim reservation, or holding a live writer lease once it acquired.
     */
    public record Holder(Placement placement, boolean pullHeld, boolean live) {
    }

    /** Claim demand no live reservation covers: how many Sessions have it, and when the latest was recorded. */
    public record DemandMark(long count, long latest) {
    }

    /** Claimable active Sessions with unreserved demand and the age of the oldest in database time, 0 when none. */
    public record DemandBacklog(long count, long oldestAgeMillis) {
    }

    /** Negotiated Hosted Harness feature contract shared across control-plane replicas. */
    public record HarnessContract(Set<String> features, int titleProtocolVersion, int lifecycleProtocolVersion,
            Set<String> lifecycleV2Profiles) {
        public HarnessContract {
            features = features == null ? Set.of() : Set.copyOf(features);
            lifecycleV2Profiles = lifecycleV2Profiles == null ? Set.of() : Set.copyOf(lifecycleV2Profiles);
        }

        /** Whether this contract offers every feature, profile and protocol version required by {@code required}. */
        public boolean satisfies(HarnessContract required) {
            return required != null
                    && features.containsAll(required.features())
                    && lifecycleV2Profiles.containsAll(required.lifecycleV2Profiles())
                    && (required.titleProtocolVersion() == 0
                            || titleProtocolVersion == required.titleProtocolVersion())
                    && (required.lifecycleProtocolVersion() == 0
                            || lifecycleProtocolVersion == required.lifecycleProtocolVersion());
        }
    }

    /** Persisted shared Harness contract row with its canonical hash, generation and lease liveness. */
    public record SharedContract(HarnessContract contract, String hash, long generation, boolean live) {
    }

    public Placement get(String tenant, String session);

    /**
     * Stored workspace ids of those of the given Sessions that have a placement and a non-null workspace id.
     * Unplaced Sessions and Sessions without a stored workspace id are omitted.
     */
    public Map<SessionKey, String> findPlacedWorkspaces(Collection<SessionKey> sessions);

    /** The placement with its pull-held state; a null placement when the Session has none. */
    public Holder holder(String tenant, String session);

    /** This holder process's placement of the Session with this id, or null when it has none or the id is ambiguous. */
    public Placement placementOf(String instance, String boot, String session);

    public boolean hasUnreleasedOwnership(String instance, String boot);

    /**
     * Current placement epochs of the given Sessions that still have unreleased ownership on {@code (instance, boot)}.
     * Sessions omitted from the returned map, or whose epoch differs, are stale on that holder channel.
     */
    public Map<SessionKey, Long> findActivePlacementEpochs(String instance, String boot,
            Collection<SessionKey> sessions);

    public Map<String, Object> releaseReceipt(String tenant, String session, long epoch, String operationId);

    /** Records claim demand once and returns its age in database milliseconds. */
    public long recordDemand(String tenant, String session);

    /**
     * Age in database milliseconds of this Session's recorded claim demand when no live pull holder covers it,
     * or null when no demand is recorded or a live pull holder holds the Session.
     */
    public Long unclaimedDemandAgeMillis(String tenant, String session);

    /**
     * Takes over the placement, or places a Session never placed, for a poller and reserves the new pull-held
     * placement for that poller alone. Refused once the Session's claim demand is gone. Null when a Session with no
     * journal and no active Turn already let a whole reservation lapse; its demand is dropped instead.
     */
    public Claim claim(String tenant, String session, Placement expected, String instance, String boot);

    /**
     * Lapses a claim its poller refused before acquiring a writer, while this instance and boot still hold that
     * epoch's live reservation, and expires the epoch's holder requests. The demand stays for another poller. False
     * when the claim was already consumed, lapsed or superseded.
     */
    public boolean abandonClaim(String tenant, String session, String instance, String boot, long epoch);

    /**
     * Sessions with claim demand, no live reservation and no live writer: placed Sessions ready for takeover,
     * Sessions never placed, and Sessions pending close, archive or delete while their operation's claim lasts.
     * Every tenant's oldest demand comes first, then every tenant's second oldest, and so on.
     */
    public List<Candidate> findClaimCandidates(int limit);

    /**
     * Claims a Session pending close, archive or delete for a pull holder, placement-only, fenced against the
     * operation's claim.
     */
    public Claim claimForLifecycle(Placement expected, LifecycleClaim lifecycle, String instance, String boot);

    /**
     * Live claims that this instance and boot have not yet consumed by acquiring a writer, without those whose demand
     * was withdrawn.
     */
    public List<Claim> findReservedClaims(String instance, String boot, int limit);

    /** Those of the given Sessions that {@link #holder} would report as pull-held and live. */
    public Set<SessionKey> findLivePullHeld(Collection<SessionKey> sessions);

    public DemandMark unreservedDemand();

    public DemandBacklog demandBacklog();

    /**
     * Reads the persisted shared Harness contract for {@code capabilityDigest}, or {@code null} when no poller has
     * established one yet. An expired row is still returned with {@code live == false}.
     */
    public SharedContract findContract(String capabilityDigest);

    /**
     * Records a poller's negotiated contract for {@code capabilityDigest}. Inserts on cold start, renews monotonically
     * when matching the stored hash, preserves an active differing contract, and promotes atomically (incrementing
     * {@code generation}) when the active lease has expired.
     */
    public SharedContract observeContract(String capabilityDigest, HarnessContract offered, long leaseMillis);

    public static String releaseId(long epoch) {
        return "placement:" + epoch;
    }
}
