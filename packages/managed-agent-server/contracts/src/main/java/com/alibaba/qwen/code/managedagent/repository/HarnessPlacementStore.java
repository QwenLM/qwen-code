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

    /** {@code hasHead}: whether the Session has a managed head to load; without one the claim is placement-only. */
    public record Claim(Placement placement, long reservedUntil, boolean hasHead) {
    }

    /** A claim candidate; its placement has no instance when the Session has never been placed. */
    public record Candidate(Placement placement, boolean hasHead) {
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

    /** The candidates of a poller that can take a placement-only claim: also Sessions never placed. */
    public List<Candidate> findFirstPlacementCandidates(int limit);

    /** Live claims that this instance and boot have not yet consumed by acquiring a writer. */
    public List<Claim> findReservedClaims(String instance, String boot, int limit);

    /** Those of the given Sessions that {@link #holder} would report as pull-held and live. */
    public Set<SessionKey> findLivePullHeld(Collection<SessionKey> sessions);

    public DemandMark unreservedDemand();

    public static String releaseId(long epoch) {
        return "placement:" + epoch;
    }
}
