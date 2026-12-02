package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedHarnessReleaseRecords;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionKey;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceLifecycleStore;
import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import org.apache.commons.codec.digest.DigestUtils;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowCallbackHandler;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.annotation.Transactional;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;

/** Durable ownership; an endpoint disappearing never authorizes another writer. */
@Repository
@Qualifier("managedAgentTransactionManager")
public class JdbcHarnessPlacementStore
        implements HarnessPlacementStore {
    private static final String COLUMNS = "tenant_id, session_id, workspace_id, harness_instance_id, "
            + "harness_owner_boot_id, harness_placement_epoch, harness_placement_state";
    private static final String JOIN_COLUMNS = "m.tenant_id, m.session_id, m.workspace_id, m.harness_instance_id, "
            + "m.harness_owner_boot_id, m.harness_placement_epoch, m.harness_placement_state";
    private static final long CLAIM_RESERVATION_MILLIS = 30_000;
    private static final int BATCH = 500;
    // A pull holder counts as live inside its claim reservation, or once it acquired, while its writer lease lasts.
    private static final String LIVE = "CASE"
            + " WHEN m.harness_claim_reserved_until IS NOT NULL THEN CASE WHEN m.harness_claim_reserved_until > "
            + ManagedSchemaTime.SQL_NOW + " THEN 1 ELSE 0 END"
            + " WHEN EXISTS (SELECT 1 FROM ma_session_head h WHERE h.tenant_id = m.tenant_id"
            + " AND h.harness_session_id = m.session_id AND h.head_kind = 'MANAGED_SESSION'"
            + " AND h.writer_lease_until > " + ManagedSchemaTime.SQL_NOW + ") THEN 1 ELSE 0 END";
    private static final String UNRESERVED_DEMAND = " WHERE harness_claim_requested_at IS NOT NULL"
            + " AND (harness_claim_reserved_until IS NULL OR harness_claim_reserved_until <= " + ManagedSchemaTime.SQL_NOW + ")";
    // Narrower than UNRESERVED_DEMAND: the wake tick only watches for changes, while the gauges must exclude
    // Sessions no poller can claim again (closed, deleted, retired, or unbound CONTROL rows).
    private static final String CLAIMABLE_DEMAND = UNRESERVED_DEMAND
            + " AND status = 'ACTIVE' AND deleted_at IS NULL AND retired_at IS NULL"
            + " AND (session_kind = 'PUBLIC' OR workspace_id IS NOT NULL)";
    private final JdbcTemplate jdbc;

    public JdbcHarnessPlacementStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    public Placement get(String tenant, String session) {
        var rows = placements(" WHERE tenant_id = ? AND session_id = ?", tenant, session);
        return rows.isEmpty() || rows.getFirst().instanceId() == null ? null : rows.getFirst();
    }

    public Holder holder(String tenant, String session) {
        var rows = jdbc.query("SELECT " + JOIN_COLUMNS + ", m.is_harness_pull_held, " + LIVE
                + " FROM ma_session m WHERE m.tenant_id = ? AND m.session_id = ?",
                (row, index) -> new Holder(row.getString(4) == null ? null : new Placement(row.getString(1),
                        row.getString(2), row.getString(3), row.getString(4), row.getString(5), row.getLong(6),
                        row.getString(7)), row.getInt(8) == 1, row.getInt(9) == 1), tenant, session);
        return rows.isEmpty() ? new Holder(null, false, false) : rows.getFirst();
    }

    public Placement placementOf(String instance, String boot, String session) {
        var rows = placements(" WHERE harness_instance_id = ? AND harness_owner_boot_id = ? AND session_id = ? LIMIT 2",
                instance, boot, session);
        return rows.size() == 1 ? rows.getFirst() : null;
    }

    public boolean holdsPullHeld(String instance, String boot) {
        return !jdbc.query("SELECT session_id FROM ma_session WHERE harness_instance_id = ?"
                + " AND harness_owner_boot_id = ? AND harness_placement_state <> 'RELEASED'"
                + " AND is_harness_pull_held = 1 LIMIT 1", (row, index) -> row.getString(1), instance, boot).isEmpty();
    }

    public boolean hasUnreleasedOwnership(String instance, String boot) {
        return !jdbc.query("SELECT m.session_id FROM ma_session m WHERE m.harness_instance_id = ?"
                + " AND m.harness_owner_boot_id = ? AND m.is_resource_gc_completed = FALSE"
                + " AND m.harness_placement_state <> 'RELEASED'"
                + " AND (m.status NOT IN ('CLOSED', 'ARCHIVED', 'DELETED') OR EXISTS ("
                + " SELECT 1 FROM ma_session_head h WHERE h.tenant_id = m.tenant_id AND h.session_id = m.session_id"
                + " AND h.head_kind = 'MANAGED_SESSION' AND h.state = 'ACTIVE' AND h.writer_lease_until > "
                + ManagedSchemaTime.SQL_NOW + ")) LIMIT 1",
                (row, index) -> row.getString(1), instance, boot).isEmpty();
    }

    public List<Placement> findExpiredSuspensions(Set<String> excludedInstanceIds, int limit) {
        if (limit < 1 || limit > 100) {
            throw new IllegalArgumentException("Reaper limit must be between 1 and 100");
        }
        Set<String> excluded = Set.copyOf(excludedInstanceIds);
        List<String> owners = jdbc.query("SELECT DISTINCT harness_instance_id FROM ma_session"
                + " WHERE harness_instance_id IS NOT NULL AND harness_placement_state IN ('ACTIVE', 'QUIESCING')"
                + " AND status = 'ACTIVE' AND deleted_at IS NULL AND retired_at IS NULL"
                + " AND is_resource_gc_completed = FALSE ORDER BY harness_instance_id",
                (row, index) -> row.getString(1));
        List<Placement> found = new ArrayList<>();
        for (String owner : owners) {
            if (excluded.contains(owner)) {
                continue;
            }
            int remaining = limit - found.size();
            found.addAll(jdbc.query("SELECT " + JOIN_COLUMNS + " FROM ma_session m JOIN ma_session_head h"
                    + " ON h.tenant_id = m.tenant_id AND h.session_id = m.session_id"
                    + " AND h.head_kind = 'MANAGED_SESSION'"
                    + " WHERE m.harness_instance_id = ? AND m.harness_placement_state IN ('ACTIVE', 'QUIESCING')"
                    + " AND m.harness_placement_epoch < ? AND m.status = 'ACTIVE'"
                    + " AND m.deleted_at IS NULL AND m.retired_at IS NULL AND m.is_resource_gc_completed = FALSE"
                    + " AND (m.session_kind = 'PUBLIC' OR m.workspace_id IS NOT NULL)"
                    + " AND h.state = 'SEALED' AND h.recovery_status = 'READY'"
                    + " AND h.writer_lease_until IS NOT NULL AND h.writer_lease_until <= " + ManagedSchemaTime.SQL_NOW
                    + " AND h.activation_phase = 'released' AND h.activation_head_revision = h.journal_revision"
                    + " AND h.wake_seal_revision = h.journal_revision"
                    + " ORDER BY m.tenant_id, m.session_id LIMIT ?",
                    (row, index) -> new Placement(row.getString(1), row.getString(2), row.getString(3),
                            row.getString(4), row.getString(5), row.getLong(6), row.getString(7)),
                    owner, ManagedSessionStoreModels.MAX_SAFE_COUNTER, remaining));
            if (found.size() >= limit) {
                break;
            }
        }
        return List.copyOf(found);
    }

    public Map<String, Object> releaseReceipt(String tenant, String session, long epoch, String operationId) {
        var saved = jdbc.query("SELECT b.inline_bytes, b.sha256 FROM ma_session_record r JOIN ma_resource b"
                + " ON b.resource_id = r.record_resource_id"
                + " AND b.tenant_id = r.tenant_id AND b.workspace_id = r.workspace_id AND b.session_id = r.session_id"
                + " WHERE r.tenant_id = ? AND r.session_id = ? AND r.record_id = ?"
                + " AND r.domain = 'hosted_harness_release' AND r.record_kind = 'DOMAIN'"
                + " AND b.kind = ? AND b.schema_version = 1 AND b.state = 'REFERENCED'"
                + " AND b.storage_kind = 'MYSQL_INLINE' AND b.byte_length BETWEEN 1 AND 16384 AND LENGTH(b.inline_bytes) = b.byte_length",
                (row, index) -> {
                    byte[] bytes = row.getBytes(1);
                    if (!DigestUtils.sha256Hex(bytes).equals(row.getString(2))) {
                        throw blocked("harness_release_receipt_corrupt");
                    }
                    return ManagedExtensionRecordStore.parse(new String(bytes, StandardCharsets.UTF_8));
                }, tenant, session, releaseId(epoch), "managed-hosted_harness_release");
        if (saved.isEmpty()) {
            return null;
        }
        var receipt = saved.getFirst();
        ManagedHarnessReleaseRecords.require(receipt);
        if (!tenant.equals(receipt.path("tenantId").asText()) || !session.equals(receipt.path("sessionId").asText())
                || receipt.path("placementEpoch").asLong() != epoch || !operationId.equals(receipt.path("operationId").asText())) {
            throw blocked("harness_release_operation_conflict");
        }
        Map<String, Object> result = new LinkedHashMap<>();
        receipt.fields().forEachRemaining(field -> {
            var value = field.getValue();
            result.put(field.getKey(), value.isTextual() ? value.textValue() : value.isNumber() ? value.longValue()
                    : Map.of("lastCommitSequence", value.path("lastCommitSequence").asLong(),
                            "committedPrefixHash", value.path("committedPrefixHash").asText()));
        });
        return Map.copyOf(result);
    }

    @Transactional
    public Placement assign(String tenant, String session, String instance, String boot) {
        return assign(tenant, session, instance, boot, null);
    }

    @Transactional
    public Placement assignForLifecycle(OperationRecord operation, String instance, String boot) {
        return assign(operation.tenantId(), operation.sessionId(), instance, boot, operation);
    }

    private Placement assign(String tenant, String session, String instance, String boot, OperationRecord operation) {
        identity(instance);
        BrokerValues.requireShortId(boot, "harnessOwnerBootId");
        Placement current = lockEligible(tenant, session, operation == null ? null : lifecycle(operation));
        if (current.instanceId() != null) {
            return current;
        }
        requireUnambiguous(session);
        // A push assignment answers any claim demand, as a push takeover does.
        jdbc.update("UPDATE ma_session SET harness_instance_id = ?, harness_owner_boot_id = ?,"
                + " harness_placement_epoch = 1, harness_placement_state = 'ACTIVE', harness_claim_requested_at = NULL"
                + " WHERE tenant_id = ? AND session_id = ?", instance, boot, tenant, session);
        return new Placement(tenant, session, current.workspaceId(), instance, boot, 1, "ACTIVE");
    }

    @Transactional
    public boolean quiesce(String tenant, String session, Placement expected) {
        var current = lock(tenant, session);
        if (!sameOwner(current, expected) || "RELEASED".equals(current.state())) {
            return false;
        }
        jdbc.update("UPDATE ma_session SET harness_placement_state = 'QUIESCING'"
                + " WHERE tenant_id = ? AND session_id = ?", tenant, session);
        return true;
    }

    @Transactional
    public Placement takeover(String tenant, String session, Placement expected, String instance, String boot) {
        return takeover(tenant, session, expected, instance, boot, null, false, false).placement();
    }

    @Transactional
    public Placement takeoverForLifecycle(OperationRecord operation, Placement expected, String instance, String boot) {
        return takeover(operation.tenantId(), operation.sessionId(), expected, instance, boot, lifecycle(operation),
                false, false).placement();
    }

    @Transactional
    public long recordDemand(String tenant, String session) {
        lock(tenant, session);
        Long requestedAt = jdbc.queryForObject("SELECT harness_claim_requested_at FROM ma_session"
                + " WHERE tenant_id = ? AND session_id = ? FOR UPDATE", Long.class, tenant, session);
        long now = now(jdbc);
        if (requestedAt == null) {
            jdbc.update("UPDATE ma_session SET harness_claim_requested_at = ? WHERE tenant_id = ? AND session_id = ?",
                    now, tenant, session);
            return 0;
        }
        return Math.max(0, now - requestedAt);
    }

    public Long unclaimedDemandAgeMillis(String tenant, String session) {
        var rows = jdbc.query("SELECT m.harness_claim_requested_at, " + ManagedSchemaTime.SQL_NOW
                + " FROM ma_session m WHERE m.tenant_id = ? AND m.session_id = ?"
                + " AND m.harness_claim_requested_at IS NOT NULL"
                + " AND NOT (m.is_harness_pull_held = 1 AND m.harness_placement_state <> 'RELEASED'"
                + " AND " + LIVE + " = 1)",
                (row, index) -> Math.max(0L, row.getLong(2) - row.getLong(1)), tenant, session);
        return rows.isEmpty() ? null : rows.getFirst();
    }

    @Transactional
    public Claim claim(String tenant, String session, Placement expected, String instance, String boot,
            boolean pullHeld) {
        return takeover(tenant, session, expected, instance, boot, null, true, pullHeld);
    }

    @Transactional
    public Claim claimForLifecycle(Placement expected, LifecycleClaim lifecycle, String instance, String boot) {
        return takeover(expected.tenantId(), expected.sessionId(), expected, instance, boot, lifecycle, true, true);
    }

    @Transactional
    public boolean abandonClaim(String tenant, String session, String instance, String boot, long epoch) {
        // The reservation lapses now rather than clearing, since NULL means consumed; the demand keeps its age.
        boolean abandoned = jdbc.update("UPDATE ma_session SET harness_claim_reserved_until = " + ManagedSchemaTime.SQL_NOW
                + " WHERE tenant_id = ? AND session_id = ? AND harness_instance_id = ? AND harness_owner_boot_id = ?"
                + " AND harness_placement_epoch = ? AND harness_placement_state = 'ACTIVE'"
                + " AND harness_claim_reserved_until > " + ManagedSchemaTime.SQL_NOW,
                tenant, session, instance, boot, epoch) == 1;
        if (abandoned) {
            JdbcHarnessRequestStore.expireThroughEpoch(jdbc, tenant, session, epoch);
        }
        return abandoned;
    }

    public List<Placement> findClaimCandidates(int limit) {
        return candidates(limit, false, false).stream().map(Candidate::placement).toList();
    }

    public List<Candidate> findFirstPlacementCandidates(int limit, boolean lifecycle) {
        return candidates(limit, true, lifecycle);
    }

    private List<Candidate> candidates(int limit, boolean unplaced, boolean lifecycle) {
        requireLimit(limit);
        // Only Sessions takeover would admit, so demand no claim can satisfy never holds a place in the
        // batch: no head, a sealed release, or a lapsed writer whose activation is known and settled; and a
        // Session pending close, archive or delete only while its operation's claim lasts.
        return jdbc.query("SELECT " + JOIN_COLUMNS + ", CASE WHEN h.session_id IS NULL OR m.status <> 'ACTIVE'"
                + " THEN 0 ELSE 1 END"
                + (lifecycle ? ", o.operation_id, o.operation_kind, o.claim_generation, o.claim_owner,"
                        + " o.lifecycle_protocol_version" : "")
                + " FROM ma_session m LEFT JOIN ma_session_head h"
                + " ON h.tenant_id = m.tenant_id AND h.session_id = m.session_id AND h.head_kind = 'MANAGED_SESSION'"
                + (lifecycle ? " LEFT JOIN ma_operation o ON o.tenant_id = m.tenant_id AND o.session_id = m.session_id"
                        + " AND o.operation_kind = CASE m.status WHEN 'CLOSING' THEN 'CLOSE' WHEN 'ARCHIVING'"
                        + " THEN 'ARCHIVE' WHEN 'DELETING' THEN 'DELETE' END AND o.delivery_state = 'LEASED'"
                        + " AND o.claim_until > " + ManagedSchemaTime.SQL_NOW : "")
                + " WHERE m.harness_claim_requested_at IS NOT NULL"
                + " AND (m.harness_claim_reserved_until IS NULL OR m.harness_claim_reserved_until <= " + ManagedSchemaTime.SQL_NOW + ")"
                + (unplaced ? "" : " AND m.harness_placement_state <> 'UNASSIGNED'")
                + " AND (h.session_id IS NULL OR (m.harness_placement_state = 'RELEASED' AND h.state = 'SEALED')"
                + " OR (h.writer_lease_until <= " + ManagedSchemaTime.SQL_NOW
                + " AND (h.activation_head_revision = COALESCE(h.journal_revision, 0) OR COALESCE(h.activation_epoch, 0) = 0)"
                + " AND (COALESCE(h.activation_epoch, 0) = 0 OR h.activation_phase IN ('released', 'revoked')"
                + " OR (h.activation_phase = 'active' AND h.activation_expires_at <= " + ManagedSchemaTime.SQL_NOW + "))))"
                + " AND (m.status = 'ACTIVE'" + (lifecycle ? " OR o.operation_id IS NOT NULL" : "") + ")"
                + " AND m.deleted_at IS NULL AND m.retired_at IS NULL"
                + " AND (m.session_kind = 'PUBLIC' OR m.workspace_id IS NOT NULL)"
                + " ORDER BY m.harness_claim_requested_at, m.tenant_id, m.session_id LIMIT ?",
                (row, index) -> new Candidate(new Placement(row.getString(1), row.getString(2), row.getString(3),
                        row.getString(4), row.getString(5), row.getLong(6), row.getString(7)), row.getInt(8) == 1,
                        lifecycle && row.getString(9) != null ? new LifecycleClaim(row.getString(9), row.getString(10),
                                row.getLong(11), row.getString(12), row.getInt(13)) : null),
                limit);
    }

    public List<Claim> findReservedClaims(String instance, String boot, int limit) {
        identity(instance);
        BrokerValues.requireShortId(boot, "harnessOwnerBootId");
        requireLimit(limit);
        return jdbc.query("SELECT " + JOIN_COLUMNS + ", m.harness_claim_reserved_until, CASE WHEN m.status = 'ACTIVE'"
                + " AND EXISTS (SELECT 1 FROM ma_session_head h WHERE h.tenant_id = m.tenant_id AND h.harness_session_id = m.session_id"
                + " AND h.head_kind = 'MANAGED_SESSION') THEN 1 ELSE 0 END FROM ma_session m"
                + " WHERE m.harness_instance_id = ? AND m.harness_owner_boot_id = ? AND m.harness_placement_state = 'ACTIVE'"
                + " AND m.harness_claim_reserved_until > " + ManagedSchemaTime.SQL_NOW
                + " ORDER BY m.tenant_id, m.session_id LIMIT ?",
                (row, index) -> new Claim(new Placement(row.getString(1), row.getString(2), row.getString(3),
                        row.getString(4), row.getString(5), row.getLong(6), row.getString(7)), row.getLong(8),
                        row.getInt(9) == 1),
                instance, boot, limit);
    }

    public Set<SessionKey> findLivePullHeld(Collection<SessionKey> sessions) {
        List<SessionKey> all = List.copyOf(sessions);
        Set<SessionKey> held = new HashSet<>();
        for (int from = 0; from < all.size(); from += BATCH) {
            List<SessionKey> batch = all.subList(from, Math.min(all.size(), from + BATCH));
            List<Object> arguments = new ArrayList<>(batch.size() * 2);
            batch.forEach(session -> {
                arguments.add(session.tenantId());
                arguments.add(session.sessionId());
            });
            // OR equality groups keep the optimizer on the primary key; a wide row-constructor IN may not.
            jdbc.query("SELECT m.tenant_id, m.session_id FROM ma_session m WHERE m.is_harness_pull_held = 1"
                    + " AND m.harness_placement_state <> 'RELEASED' AND " + LIVE + " = 1 AND ("
                    + String.join(" OR ", Collections.nCopies(batch.size(), "(m.tenant_id = ? AND m.session_id = ?)")) + ")",
                    (RowCallbackHandler) row -> held.add(new SessionKey(row.getString(1), row.getString(2))),
                    arguments.toArray());
        }
        return held;
    }

    public DemandMark unreservedDemand() {
        return jdbc.queryForObject("SELECT COUNT(*), COALESCE(MAX(harness_claim_requested_at), 0) FROM ma_session"
                + UNRESERVED_DEMAND, (row, index) -> new DemandMark(row.getLong(1), row.getLong(2)));
    }

    public DemandBacklog demandBacklog() {
        return jdbc.queryForObject("SELECT COUNT(*), MIN(harness_claim_requested_at), " + ManagedSchemaTime.SQL_NOW
                + " FROM ma_session" + CLAIMABLE_DEMAND, (row, index) -> new DemandBacklog(row.getLong(1),
                        row.getLong(1) == 0 ? 0 : Math.max(0, row.getLong(3) - row.getLong(2))));
    }

    /** Writer acquisition consumes the claim; the caller already holds the placement row lock. */
    static void consumeClaim(JdbcTemplate jdbc, String tenant, String session) {
        jdbc.update("UPDATE ma_session SET harness_claim_requested_at = NULL, harness_claim_reserved_until = NULL"
                + " WHERE tenant_id = ? AND session_id = ?"
                + " AND (harness_claim_requested_at IS NOT NULL OR harness_claim_reserved_until IS NOT NULL)",
                tenant, session);
    }

    private Claim takeover(String tenant, String session, Placement expected, String instance, String boot,
            LifecycleClaim lifecycle, boolean reserve, boolean pullHeld) {
        identity(instance);
        BrokerValues.requireShortId(boot, "harnessOwnerBootId");
        Placement current = lockEligible(tenant, session, lifecycle);
        if (!sameOwner(current, expected)) {
            throw blocked("harness_placement_changed");
        }
        if (current.instanceId() == null) {
            requireUnambiguous(session);
        }
        var heads = jdbc.query("SELECT state, writer_lease_until, activation_phase, activation_expires_at,"
                + " activation_head_revision, journal_revision, activation_epoch"
                + " FROM ma_session_head WHERE tenant_id = ? AND"
                + " harness_session_id = ? AND head_kind = 'MANAGED_SESSION' FOR UPDATE",
                (row, index) -> new Object[] {row.getString(1), row.getObject(2, Long.class),
                        row.getString(3), row.getObject(4, Long.class), row.getObject(5, Long.class),
                        row.getLong(6), row.getLong(7)},
                tenant, session);
        long now = now(jdbc);
        Long reservedUntil = jdbc.queryForObject("SELECT harness_claim_reserved_until FROM ma_session"
                + " WHERE tenant_id = ? AND session_id = ? FOR UPDATE", Long.class, tenant, session);
        if ("ACTIVE".equals(current.state()) && reservedUntil != null && reservedUntil > now) {
            throw blocked("harness_owner_still_live");
        }
        if (!heads.isEmpty()) {
            Object[] head = heads.getFirst();
            boolean released = "RELEASED".equals(current.state()) && "SEALED".equals(head[0])
                    && released(jdbc, tenant, session, current.epoch());
            boolean activationKnown = Objects.equals(head[4], head[5]) || Objects.equals(head[6], 0L);
            boolean expired = head[1] != null && (Long) head[1] <= now && activationKnown
                    && (Objects.equals(head[6], 0L) || "released".equals(head[2]) || "revoked".equals(head[2])
                            || "active".equals(head[2]) && head[3] != null && (Long) head[3] <= now);
            if (!released && !expired) {
                throw blocked("harness_owner_still_live");
            }
            if (released) {
                // A successor that never acquires a writer must not inherit the released writer's lease.
                jdbc.update("UPDATE ma_session_head SET writer_lease_until = LEAST(writer_lease_until, ?)"
                        + " WHERE tenant_id = ? AND harness_session_id = ? AND head_kind = 'MANAGED_SESSION'",
                        now, tenant, session);
            }
        }
        if (current.epoch() >= ManagedSessionStoreModels.MAX_SAFE_COUNTER) {
            throw blocked("harness_placement_epoch_exhausted");
        }
        long epoch = current.epoch() + 1;
        long until = reserve ? now + CLAIM_RESERVATION_MILLIS : 0;
        JdbcHarnessRequestStore.expireThroughEpoch(jdbc, tenant, session, epoch - 1);
        // A claim keeps the demand until its writer acquires; a push takeover answers it.
        // Every takeover writes the marker, so a push takeover or a claim without the channel clears it.
        jdbc.update("UPDATE ma_session SET harness_instance_id = ?, harness_owner_boot_id = ?,"
                + " harness_placement_epoch = ?, harness_placement_state = 'ACTIVE', harness_claim_reserved_until = ?,"
                + " is_harness_pull_held = ?" + (reserve ? "" : ", harness_claim_requested_at = NULL")
                + " WHERE tenant_id = ? AND session_id = ?", instance, boot, epoch, reserve ? until : null,
                pullHeld ? 1 : 0, tenant, session);
        return new Claim(new Placement(tenant, session, current.workspaceId(), instance, boot, epoch, "ACTIVE"), until,
                !heads.isEmpty() && lifecycle == null);
    }

    static Placement requireCurrent(JdbcTemplate jdbc, WriterCredentialPolicy credentials,
            String tenant, String workspace, String session, String token, String writer, boolean newWork) {
        var rows = jdbc.query("SELECT " + COLUMNS + " FROM ma_session WHERE tenant_id = ? AND session_id = ? FOR UPDATE",
                (row, index) -> new Placement(row.getString(1), row.getString(2), row.getString(3),
                        row.getString(4), row.getString(5), row.getLong(6), row.getString(7)), tenant, session);
        Placement current = rows.isEmpty() ? null : rows.getFirst();
        if (current == null || current.instanceId() == null) {
            if (WriterCredentialPolicy.isPlacementToken(token)) {
                throw blocked("harness_placement_changed");
            }
            return null;
        }
        credentials.requirePlacement(tenant, workspace, session, current.instanceId(), current.bootId(), current.epoch(), token);
        if (writer != null && !current.bootId().equals(writer)) {
            throw blocked("harness_placement_changed");
        }
        if ("RELEASED".equals(current.state())) {
            throw blocked("harness_placement_released");
        }
        if (newWork && !"ACTIVE".equals(current.state())) {
            throw blocked("harness_placement_quiescing");
        }
        return current;
    }

    static String releaseId(long epoch) {
        return HarnessPlacementStore.releaseId(epoch);
    }

    static boolean released(JdbcTemplate jdbc, String tenant, String session, long epoch) {
        return !jdbc.query("SELECT record_id FROM ma_session_record WHERE tenant_id = ? AND session_id = ?"
                + " AND record_id = ? AND domain = ? AND record_kind = 'DOMAIN'",
                (row, index) -> row.getString(1), tenant, session,
                releaseId(epoch),
                RELEASE_DOMAIN).isEmpty();
    }

    // The private daemon indexes Sessions by id, independent of tenant.
    // Reject an ambiguous CONTROL id before any handle is exposed.
    private void requireUnambiguous(String session) {
        Integer collisions = jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE session_id = ?",
                Integer.class, session);
        if (collisions == null || collisions != 1) {
            throw blocked("harness_session_scope_ambiguous");
        }
    }

    private Placement lockEligible(String tenant, String session, LifecycleClaim lifecycle) {
        if (lifecycle != null) {
            JdbcWorkspaceLifecycleStore.lockPlacement(jdbc, tenant);
            ToolPublicationRetentionStore.lockTenant(jdbc, tenant);
        }
        var current = lock(tenant, session);
        if (lifecycle != null) {
            requireLifecycleClaim(tenant, session, lifecycle);
        }
        String pendingStatus = lifecycle == null ? "ACTIVE" : switch (lifecycle.kind()) {
            case "DELETE" -> "DELETING";
            case "ARCHIVE" -> "ARCHIVING";
            default -> "CLOSING";
        };
        var admission = jdbc.query("SELECT status, session_kind, workspace_id FROM ma_session"
                + " WHERE tenant_id = ? AND session_id = ? FOR UPDATE", (row, index) ->
                pendingStatus.equals(row.getString(1))
                        && ("PUBLIC".equals(row.getString(2)) || row.getString(3) != null), tenant, session);
        if (admission.isEmpty() || !admission.getFirst()) {
            throw blocked("harness_placement_not_admitted");
        }
        return current;
    }

    private static LifecycleClaim lifecycle(OperationRecord operation) {
        return new LifecycleClaim(operation.operationId(), operation.kind().name(), operation.claimGeneration(),
                operation.leaseOwner(), operation.lifecycleProtocolVersion());
    }

    private void requireLifecycleClaim(String tenant, String session, LifecycleClaim lifecycle) {
        if (!List.of("CLOSE", "ARCHIVE", "DELETE").contains(lifecycle.kind())
                || lifecycle.protocolVersion() < 0 || lifecycle.protocolVersion() > 2
                || lifecycle.owner() == null) {
            throw WorkspaceLifecycleStore.blocked("workspace_lifecycle_claim_fenced");
        }
        var rows = jdbc.query("SELECT o.claim_generation, o.claim_until, o.claim_owner, o.delivery_state,"
                + " o.lifecycle_protocol_version, f.phase, f.operation_id FROM ma_operation o JOIN ma_session_head f"
                + " ON f.tenant_id = o.tenant_id AND f.harness_session_id = o.session_id"
                + " WHERE o.tenant_id = ? AND o.session_id = ? AND o.operation_id = ? AND o.operation_kind = ?"
                + " FOR UPDATE",
                (row, index) -> new Object[] {row.getLong(1), row.getLong(2), row.getString(3), row.getString(4),
                        row.getInt(5), row.getString(6), row.getString(7)},
                tenant, session, lifecycle.operationId(), lifecycle.kind());
        if (rows.size() != 1) {
            throw WorkspaceLifecycleStore.blocked("workspace_lifecycle_claim_fenced");
        }
        Object[] row = rows.getFirst();
        if (!Objects.equals(row[0], lifecycle.claimGeneration()) || (Long) row[1] <= now(jdbc)
                || !lifecycle.owner().equals(row[2]) || !"LEASED".equals(row[3])
                || !Objects.equals(row[4], lifecycle.protocolVersion())
                || !(lifecycle.protocolVersion() == 0
                        ? "DRAINING".equals(row[5]) && row[6] == null
                        : List.of("DRAINING", "LIFECYCLE_ONLY").contains(row[5]) && lifecycle.operationId().equals(row[6]))) {
            throw WorkspaceLifecycleStore.blocked("workspace_lifecycle_claim_fenced");
        }
    }

    private Placement lock(String tenant, String session) {
        var rows = placements(" WHERE tenant_id = ? AND session_id = ? FOR UPDATE", tenant, session);
        if (rows.isEmpty()) {
            throw new ManagedAgentException(404, "session_not_found", "The Session does not exist.");
        }
        return rows.getFirst();
    }

    private List<Placement> placements(String suffix, Object... args) {
        return jdbc.query("SELECT " + COLUMNS + " FROM ma_session" + suffix,
                (row, index) -> new Placement(row.getString(1), row.getString(2), row.getString(3),
                        row.getString(4), row.getString(5), row.getLong(6), row.getString(7)), args);
    }

    private static boolean sameOwner(Placement left, Placement right) {
        return left != null && right != null && left.epoch() == right.epoch()
                && Objects.equals(left.tenantId(), right.tenantId()) && Objects.equals(left.sessionId(), right.sessionId())
                && Objects.equals(left.instanceId(), right.instanceId()) && Objects.equals(left.bootId(), right.bootId());
    }

    static long now(JdbcTemplate jdbc) {
        return jdbc.queryForObject("SELECT " + ManagedSchemaTime.SQL_NOW, Long.class);
    }

    private static void requireLimit(int limit) {
        if (limit < 1 || limit > 100) {
            throw new IllegalArgumentException("Claim limit must be between 1 and 100");
        }
    }

    private static void identity(String id) {
        // The VARCHAR(128) column admits only the pool endpoint charset; a
        // PAD SPACE fold must never alias one instance's ownership to another.
        BrokerValues.requireInstanceId(id, "harnessInstanceId");
    }

    static ManagedAgentException blocked(String code) {
        return new ManagedAgentException(409, code, "The Harness ownership boundary refused this operation.");
    }
}
