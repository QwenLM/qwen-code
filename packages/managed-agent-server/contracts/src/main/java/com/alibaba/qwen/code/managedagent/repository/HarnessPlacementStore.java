package com.alibaba.qwen.code.managedagent.repository;

import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationRecord;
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

    public Placement get(String tenant, String session);

    /** The placement with its pull-held state; a null placement when the Session has none. */
    public Holder holder(String tenant, String session);

    /** This holder process's placement of the Session with this id, or null when it has none or the id is ambiguous. */
    public Placement placementOf(String instance, String boot, String session);

    public boolean hasUnreleasedOwnership(String instance, String boot);

    /** Finds expired clean suspensions whose owners are not protected from background reclamation. */
    public List<Placement> findExpiredSuspensions(Set<String> excludedInstanceIds, int limit);

    public Map<String, Object> releaseReceipt(String tenant, String session, long epoch, String operationId);

    public Placement assign(String tenant, String session, String instance, String boot);

    public Placement assignForLifecycle(OperationRecord operation, String instance, String boot);

    public boolean quiesce(String tenant, String session, Placement expected);

    public Placement takeover(String tenant, String session, Placement expected, String instance, String boot);

    public Placement takeoverForLifecycle(OperationRecord operation, Placement expected, String instance, String boot);

    /** Records claim demand once and returns its age in database milliseconds. */
    public long recordDemand(String tenant, String session);

    /**
     * Age in database milliseconds of this Session's recorded claim demand when no live pull holder covers it,
     * or null when no demand is recorded or a live pull holder holds the Session.
     */
    public Long unclaimedDemandAgeMillis(String tenant, String session);

    /**
     * Takes over the placement, or places a Session never placed, for a poller and reserves the new placement for
     * that poller alone; a pull-held claim is then reached only through the poller's own poll.
     */
    public Claim claim(String tenant, String session, Placement expected, String instance, String boot,
            boolean pullHeld);

    /**
     * Lapses a claim its poller refused before acquiring a writer, while this instance and boot still hold that
     * epoch's live reservation, and expires the epoch's holder requests. The demand stays for another poller. False
     * when the claim was already consumed, lapsed or superseded.
     */
    public boolean abandonClaim(String tenant, String session, String instance, String boot, long epoch);

    /** Whether this instance and boot hold a pull-held placement that has not been released. */
    public boolean holdsPullHeld(String instance, String boot);

    /** Placed Sessions with claim demand, no live reservation and no live writer, oldest demand first. */
    public List<Placement> findClaimCandidates(int limit);

    /**
     * The candidates of a poller that can take a placement-only claim: also Sessions never placed and, with
     * {@code lifecycle}, Sessions pending close, archive or delete while their operation's claim lasts.
     */
    public List<Candidate> findFirstPlacementCandidates(int limit, boolean lifecycle);

    /**
     * Claims a Session pending close, archive or delete for a pull holder, placement-only, with the checks of
     * {@link #takeoverForLifecycle} against the operation's claim.
     */
    public Claim claimForLifecycle(Placement expected, LifecycleClaim lifecycle, String instance, String boot);

    /** Live claims that this instance and boot have not yet consumed by acquiring a writer. */
    public List<Claim> findReservedClaims(String instance, String boot, int limit);

    /** Those of the given Sessions that {@link #holder} would report as pull-held and live. */
    public Set<SessionKey> findLivePullHeld(Collection<SessionKey> sessions);

    public DemandMark unreservedDemand();

    public DemandBacklog demandBacklog();

    public static String releaseId(long epoch) {
        return "placement:" + epoch;
    }
}
