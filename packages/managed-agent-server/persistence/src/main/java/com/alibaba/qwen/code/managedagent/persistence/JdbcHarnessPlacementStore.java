package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedHarnessReleaseRecords;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionKey;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceLifecycleStore;
import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.managedschema.JdbcLockClauses;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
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
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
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
    private static final String ACTIVE_TURN = "SELECT 1 FROM ma_turn WHERE tenant_id = ? AND session_id = ?"
            + " AND status IN ('ACCEPTED', 'RUNNING', 'CANCELLING')";
    private static final int BATCH = 500;
    // A pull holder counts as live inside its claim reservation, or once it acquired, while its writer lease lasts.
    private static final String LIVE = "CASE"
            + " WHEN m.harness_claim_reserved_until IS NOT NULL THEN CASE WHEN m.harness_claim_reserved_until > "
            + ManagedSchemaTime.SQL_NOW + " THEN 1 ELSE 0 END"
            + " WHEN EXISTS (SELECT 1 FROM ma_session_head h WHERE h.tenant_id = m.tenant_id"
            + " AND h.harness_session_id = m.session_id AND h.head_kind = 'MANAGED_SESSION'"
            + " AND " + HeadLiveness.writerLive("h") + ") THEN 1 ELSE 0 END";
    private static final String UNRESERVED_DEMAND = " WHERE harness_claim_requested_at IS NOT NULL"
            + " AND (harness_claim_reserved_until IS NULL OR harness_claim_reserved_until <= " + ManagedSchemaTime.SQL_NOW + ")";
    // Narrower than UNRESERVED_DEMAND: the wake tick only watches for changes, while the gauges must exclude
    // Sessions no poller can claim again (closed, deleted, retired, or unbound CONTROL rows).
    private static final String CLAIMABLE_DEMAND = UNRESERVED_DEMAND
            + " AND status = 'ACTIVE' AND deleted_at IS NULL AND retired_at IS NULL"
            + " AND (session_kind = 'PUBLIC' OR workspace_id IS NOT NULL)";
    private static final String UNRELEASED_OWNERSHIP = "m.harness_instance_id = ?"
            + " AND m.harness_owner_boot_id = ? AND m.is_resource_gc_completed = FALSE"
            + " AND m.harness_placement_state <> 'RELEASED'"
            + " AND (m.status NOT IN ('CLOSED', 'ARCHIVED', 'DELETED') OR EXISTS ("
            + " SELECT 1 FROM ma_session_head h WHERE h.tenant_id = m.tenant_id AND h.session_id = m.session_id"
            + " AND h.head_kind = 'MANAGED_SESSION' AND h.state = 'ACTIVE' AND " + HeadLiveness.writerLive("h") + "))";
    private static final ObjectMapper JSON = new ObjectMapper();
    private final JdbcTemplate jdbc;

    private record StoredContract(String hash, String json, long generation, long leaseUntil, long now) {
    }

    public JdbcHarnessPlacementStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    public Placement get(String tenant, String session) {
        var rows = placements(" WHERE tenant_id = ? AND session_id = ?", tenant, session);
        return rows.isEmpty() || rows.getFirst().instanceId() == null ? null : rows.getFirst();
    }

    @Override
    public Map<SessionKey, String> findPlacedWorkspaces(Collection<SessionKey> sessions) {
        if (sessions == null || sessions.isEmpty()) {
            return Map.of();
        }
        List<SessionKey> all = List.copyOf(new LinkedHashSet<>(sessions));
        Map<SessionKey, String> workspaces = new HashMap<>();
        for (int from = 0; from < all.size(); from += BATCH) {
            List<SessionKey> batch = all.subList(from, Math.min(all.size(), from + BATCH));
            List<Object> arguments = new ArrayList<>(batch.size() * 2);
            batch.forEach(session -> {
                arguments.add(session.tenantId());
                arguments.add(session.sessionId());
            });
            // OR equality groups keep the optimizer on the primary key; a wide row-constructor IN may not.
            jdbc.query("SELECT tenant_id, session_id, workspace_id FROM ma_session"
                            + " WHERE harness_instance_id IS NOT NULL AND workspace_id IS NOT NULL AND ("
                            + String.join(" OR ", Collections.nCopies(batch.size(),
                                    "(tenant_id = ? AND session_id = ?)")) + ")",
                    (RowCallbackHandler) row -> workspaces.put(
                            new SessionKey(row.getString(1), row.getString(2)), row.getString(3)),
                    arguments.toArray());
        }
        return workspaces;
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

    public boolean hasUnreleasedOwnership(String instance, String boot) {
        return !jdbc.query("SELECT m.session_id FROM ma_session m WHERE " + UNRELEASED_OWNERSHIP + " LIMIT 1",
                (row, index) -> row.getString(1), instance, boot).isEmpty();
    }

    @Override
    public Map<SessionKey, Long> findActivePlacementEpochs(String instance, String boot,
            Collection<SessionKey> sessions) {
        if (sessions == null || sessions.isEmpty()) {
            return Map.of();
        }
        List<SessionKey> all = List.copyOf(sessions);
        Map<SessionKey, Long> active = new HashMap<>();
        for (int from = 0; from < all.size(); from += BATCH) {
            List<SessionKey> batch = all.subList(from, Math.min(all.size(), from + BATCH));
            List<Object> arguments = new ArrayList<>(2 + batch.size() * 2);
            arguments.add(instance);
            arguments.add(boot);
            batch.forEach(session -> {
                arguments.add(session.tenantId());
                arguments.add(session.sessionId());
            });
            // OR equality groups keep the optimizer on the primary key; a wide row-constructor IN may not.
            jdbc.query("SELECT m.tenant_id, m.session_id, m.harness_placement_epoch FROM ma_session m"
                            + " WHERE " + UNRELEASED_OWNERSHIP + " AND ("
                            + String.join(" OR ", Collections.nCopies(batch.size(),
                                    "(m.tenant_id = ? AND m.session_id = ?)")) + ")",
                    (RowCallbackHandler) row -> active.put(
                            new SessionKey(row.getString(1), row.getString(2)), row.getLong(3)),
                    arguments.toArray());
        }
        return active;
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
    public long recordDemand(String tenant, String session) {
        var rows = jdbc.query("SELECT harness_claim_requested_at FROM ma_session"
                        + " WHERE tenant_id = ? AND session_id = ?",
                (row, index) -> row.getObject(1, Long.class), tenant, session);
        if (rows.isEmpty()) {
            throw new ManagedAgentException(404, "session_not_found", "The Session does not exist.");
        }
        Long requestedAt = rows.getFirst();
        long now = now(jdbc);
        if (requestedAt != null) {
            return Math.max(0, now - requestedAt);
        }
        if (jdbc.update("UPDATE ma_session SET harness_claim_requested_at = ? WHERE tenant_id = ? AND session_id = ?"
                + " AND harness_claim_requested_at IS NULL", now, tenant, session) == 1) {
            return 0;
        }
        var locked = jdbc.query("SELECT harness_claim_requested_at FROM ma_session"
                        + " WHERE tenant_id = ? AND session_id = ? FOR UPDATE",
                (row, index) -> row.getObject(1, Long.class), tenant, session);
        if (locked.isEmpty()) {
            throw new ManagedAgentException(404, "session_not_found", "The Session does not exist.");
        }
        Long current = locked.getFirst();
        if (current == null) {
            jdbc.update("UPDATE ma_session SET harness_claim_requested_at = ? WHERE tenant_id = ? AND session_id = ?",
                    now, tenant, session);
            return 0;
        }
        return Math.max(0, now - current);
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
    public Claim claim(String tenant, String session, Placement expected, String instance, String boot) {
        return reserveClaim(tenant, session, expected, instance, boot, null);
    }

    @Transactional
    public Claim claimForLifecycle(Placement expected, LifecycleClaim lifecycle, String instance, String boot) {
        return reserveClaim(expected.tenantId(), expected.sessionId(), expected, instance, boot, lifecycle);
    }

    @Transactional
    public boolean abandonClaim(String tenant, String session, String instance, String boot, long epoch) {
        // A queued MySQL locking read compares against its pre-wait statement time.
        // Zero predates that read; NULL would mean a writer consumed the reservation.
        boolean abandoned = jdbc.update("UPDATE ma_session SET harness_claim_reserved_until = 0"
                + " WHERE tenant_id = ? AND session_id = ? AND harness_instance_id = ? AND harness_owner_boot_id = ?"
                + " AND harness_placement_epoch = ? AND harness_placement_state = 'ACTIVE'"
                + " AND harness_claim_reserved_until > " + ManagedSchemaTime.SQL_NOW,
                tenant, session, instance, boot, epoch) == 1;
        if (abandoned) {
            // Zero no longer tells reserveClaim how old the demand was when the poller refused it.
            jdbc.update("UPDATE ma_session SET harness_claim_requested_at = NULL"
                    + " WHERE tenant_id = ? AND session_id = ? AND status = 'ACTIVE'"
                    + " AND harness_claim_requested_at + ? <= " + ManagedSchemaTime.SQL_NOW
                    + " AND NOT EXISTS (SELECT 1 FROM ma_session_head WHERE tenant_id = ?"
                    + " AND harness_session_id = ? AND head_kind = 'MANAGED_SESSION')"
                    + " AND NOT EXISTS (" + ACTIVE_TURN + ")",
                    tenant, session, CLAIM_RESERVATION_MILLIS, tenant, session, tenant, session);
            JdbcHarnessRequestStore.expireThroughEpoch(jdbc, tenant, session, epoch);
        }
        return abandoned;
    }

    public List<Candidate> findClaimCandidates(int limit) {
        requireLimit(limit);
        // Only Sessions reserveClaim would admit, so demand no claim can satisfy never holds a place in the
        // batch: no head, a sealed release, or a lapsed writer whose activation is known and settled; and a
        // Session pending close, archive or delete only while its operation's claim lasts.
        // The head is joined by its unique key, which holds the same id as session_id. Joined by session_id, MySQL
        // with outdated statistics matched only the tenant and read all of its heads for each candidate.
        return jdbc.query("SELECT " + JOIN_COLUMNS + ", CASE WHEN h.session_id IS NULL OR m.status <> 'ACTIVE'"
                + " THEN 0 ELSE 1 END, o.operation_id, o.operation_kind, o.claim_generation, o.claim_owner,"
                + " o.lifecycle_protocol_version"
                + " FROM ma_session m LEFT JOIN ma_session_head h"
                + " ON h.tenant_id = m.tenant_id AND h.harness_session_id = m.session_id AND h.head_kind = 'MANAGED_SESSION'"
                + " LEFT JOIN ma_operation o ON o.tenant_id = m.tenant_id AND o.session_id = m.session_id"
                + " AND o.operation_kind = CASE m.status WHEN 'CLOSING' THEN 'CLOSE' WHEN 'ARCHIVING'"
                + " THEN 'ARCHIVE' WHEN 'DELETING' THEN 'DELETE' END AND o.delivery_state = 'LEASED'"
                + " AND o.claim_until > " + ManagedSchemaTime.SQL_NOW
                + " WHERE m.harness_claim_requested_at IS NOT NULL"
                + " AND (m.harness_claim_reserved_until IS NULL OR m.harness_claim_reserved_until <= " + ManagedSchemaTime.SQL_NOW + ")"
                + " AND (h.session_id IS NULL OR (m.harness_placement_state = 'RELEASED' AND h.state = 'SEALED')"
                + " OR (" + HeadLiveness.writerLapsed("h")
                + " AND (h.activation_head_revision = COALESCE(h.journal_revision, 0) OR COALESCE(h.activation_epoch, 0) = 0)"
                + " AND (COALESCE(h.activation_epoch, 0) = 0 OR h.activation_phase IN ('released', 'revoked')"
                + " OR (h.activation_phase = 'active' AND " + HeadLiveness.activationLapsed("h") + "))))"
                + " AND (m.status = 'ACTIVE' OR o.operation_id IS NOT NULL)"
                + " AND m.deleted_at IS NULL AND m.retired_at IS NULL"
                + " AND (m.session_kind = 'PUBLIC' OR m.workspace_id IS NOT NULL)"
                // Every tenant's oldest demand comes before any tenant's second, so a backlog cannot fill the batch.
                + " ORDER BY ROW_NUMBER() OVER (PARTITION BY m.tenant_id"
                + " ORDER BY m.harness_claim_requested_at, m.session_id),"
                + " m.harness_claim_requested_at, m.tenant_id, m.session_id LIMIT ?",
                (row, index) -> new Candidate(new Placement(row.getString(1), row.getString(2), row.getString(3),
                        row.getString(4), row.getString(5), row.getLong(6), row.getString(7)), row.getInt(8) == 1,
                        row.getString(9) != null ? new LifecycleClaim(row.getString(9), row.getString(10),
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
                // A claim keeps its demand until its writer acquires, so without it the Turn that wanted the claim
                // ended first and the claim must not count against the poller's slots.
                + " AND (m.harness_claim_requested_at IS NOT NULL OR m.status <> 'ACTIVE')"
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
            Map<String, List<String>> ids = new HashMap<>();
            batch.forEach(session -> ids.computeIfAbsent(session.tenantId(), tenant -> new ArrayList<>())
                    .add(session.sessionId()));
            List<Object> arguments = new ArrayList<>(batch.size() + ids.size());
            // Per-tenant IN lists keep the optimizer on the business key; a wide row-constructor IN may not.
            jdbc.query("SELECT m.tenant_id, m.session_id FROM ma_session m WHERE m.is_harness_pull_held = 1"
                    + " AND m.harness_placement_state <> 'RELEASED' AND " + LIVE + " = 1 AND "
                    + AgentStoreRows.keysByTenant("m.tenant_id", "m.session_id", ids, arguments),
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

    private enum ContractLock {
        NONE,
        SHARE,
        UPDATE
    }

    @Override
    public SharedContract findContract(String capabilityDigest) {
        requireCapabilityDigest(capabilityDigest);
        StoredContract existing = readContract(capabilityDigest, ContractLock.NONE);
        return existing == null ? null : toSharedContract(existing);
    }

    @Override
    @Transactional
    public SharedContract observeContract(String capabilityDigest, HarnessContract offered, long leaseMillis) {
        requireCapabilityDigest(capabilityDigest);
        Objects.requireNonNull(offered, "Harness contract is required");
        if (leaseMillis < 1) {
            throw new IllegalArgumentException("Contract lease duration must be positive");
        }
        String json = contractJson(offered);
        String hash = DigestUtils.sha256Hex(json);
        StoredContract existing = readContract(capabilityDigest, ContractLock.NONE);
        if (existing == null) {
            long insertNow = now(jdbc);
            int inserted = jdbc.update("INSERT IGNORE INTO ma_harness_contract (capability_digest, contract_hash,"
                    + " contract_json, lease_until, generation, gmt_create, gmt_modified)"
                    + " VALUES (?, ?, ?, ?, 1, ?, ?)",
                    capabilityDigest, hash, json, insertNow + leaseMillis, insertNow, insertNow);
            if (inserted == 1) {
                return new SharedContract(offered, hash, 1L, true);
            }
            // Reading the cold-start winner with FOR SHARE avoids upgrading INSERT IGNORE's
            // secondary-unique-index S-lock to an X-lock across concurrent cold-start losers.
            StoredContract raced = readContract(capabilityDigest, ContractLock.SHARE);
            return toSharedContract(Objects.requireNonNull(raced, "Cold-start contract row disappeared"));
        }
        if (existing.leaseUntil() > existing.now() && !existing.hash().equals(hash)) {
            return new SharedContract(parseContract(existing.json()), existing.hash(), existing.generation(), true);
        }
        StoredContract row = readContract(capabilityDigest, ContractLock.UPDATE);
        boolean live = row.leaseUntil() > row.now();
        if (row.hash().equals(hash)) {
            long targetLease = row.now() + leaseMillis;
            long nextLease = live ? Math.max(row.leaseUntil(), targetLease) : targetLease;
            if (nextLease != row.leaseUntil()) {
                jdbc.update("UPDATE ma_harness_contract SET lease_until = ?, gmt_modified = ?"
                        + " WHERE capability_digest = ?", nextLease, row.now(), capabilityDigest);
            }
            return new SharedContract(offered, hash, row.generation(), true);
        }
        if (live) {
            return new SharedContract(parseContract(row.json()), row.hash(), row.generation(), true);
        }
        long nextGeneration = row.generation() + 1;
        jdbc.update("UPDATE ma_harness_contract SET contract_hash = ?, contract_json = ?,"
                + " lease_until = ?, generation = ?, gmt_modified = ?"
                + " WHERE capability_digest = ?",
                hash, json, row.now() + leaseMillis, nextGeneration, row.now(), capabilityDigest);
        return new SharedContract(offered, hash, nextGeneration, true);
    }

    private SharedContract toSharedContract(StoredContract stored) {
        return new SharedContract(parseContract(stored.json()), stored.hash(), stored.generation(),
                stored.leaseUntil() > stored.now());
    }

    private StoredContract readContract(String capabilityDigest, ContractLock lock) {
        String suffix = switch (lock) {
            case NONE -> "";
            case UPDATE -> " FOR UPDATE";
            case SHARE -> JdbcLockClauses.isH2(jdbc) ? "" : " FOR SHARE";
        };
        var rows = jdbc.query("SELECT contract_hash, contract_json, generation, lease_until, "
                + ManagedSchemaTime.SQL_NOW + " FROM ma_harness_contract WHERE capability_digest = ?" + suffix,
                (rs, index) -> new StoredContract(rs.getString(1), rs.getString(2), rs.getLong(3),
                        rs.getLong(4), rs.getLong(5)),
                capabilityDigest);
        return rows.isEmpty() ? null : rows.getFirst();
    }

    // A queued MySQL locking read compares against its pre-wait statement time.
    // Zero predates that read; NULL would mean a writer consumed the reservation.
    static void expireLifecycleClaim(JdbcTemplate jdbc, String tenant, String session) {
        var epochs = jdbc.queryForList("SELECT harness_placement_epoch FROM ma_session"
                + " WHERE tenant_id = ? AND session_id = ? AND harness_placement_state IN ('ACTIVE', 'QUIESCING')"
                + " FOR UPDATE", Long.class, tenant, session);
        if (!epochs.isEmpty()) {
            long epoch = epochs.getFirst();
            jdbc.update("UPDATE ma_session SET harness_claim_requested_at = NULL,"
                    + " harness_claim_reserved_until = 0"
                    + " WHERE tenant_id = ? AND session_id = ? AND harness_placement_epoch = ?", tenant, session, epoch);
            JdbcHarnessRequestStore.expireThroughEpoch(jdbc, tenant, session, epoch);
        }
    }

    /** Writer acquisition consumes the claim; the caller already holds the Session row lock. */
    static void consumeClaim(JdbcTemplate jdbc, String tenant, String session) {
        jdbc.update("UPDATE ma_session SET harness_claim_requested_at = NULL, harness_claim_reserved_until = NULL"
                + " WHERE tenant_id = ? AND session_id = ?"
                + " AND (harness_claim_requested_at IS NOT NULL OR harness_claim_reserved_until IS NOT NULL)",
                tenant, session);
    }

    /**
     * Drops demand nobody waits for, such as that of a Turn that ended before its submission, so no poller opens the
     * Session for it. The caller holds the Session row lock. Any other work still waiting for the Session records
     * demand again when it retries.
     */
    static void withdrawDemand(JdbcTemplate jdbc, String tenant, String session) {
        jdbc.update("UPDATE ma_session SET harness_claim_requested_at = NULL WHERE tenant_id = ? AND session_id = ?"
                + " AND harness_claim_requested_at IS NOT NULL", tenant, session);
    }

    private Claim reserveClaim(String tenant, String session, Placement expected, String instance, String boot,
            LifecycleClaim lifecycle) {
        identity(instance);
        BrokerValues.requireShortId(boot, "harnessOwnerBootId");
        LockedSession locked = lockEligible(tenant, session, lifecycle);
        Placement current = locked.placement();
        if (!sameOwner(current, expected)) {
            throw blocked("harness_placement_changed");
        }
        // The Turn that wanted this claim can end after the poller read its candidates.
        if (lifecycle == null && locked.requestedAt() == null) {
            throw blocked("harness_placement_not_admitted");
        }
        if (current.instanceId() == null) {
            requireUnambiguous(session);
        }
        var heads = jdbc.query("SELECT state, writer_lease_until, activation_phase, activation_expires_at,"
                + " activation_head_revision, journal_revision, activation_epoch, writer_id, phase, writer_boot_epoch, "
                + HeadLiveness.bootLeaseColumn("ma_session_head") + " FROM ma_session_head WHERE tenant_id = ? AND"
                + " harness_session_id = ? AND head_kind = 'MANAGED_SESSION' FOR UPDATE",
                (row, index) -> new Object[] {row.getString(1), row.getObject(2, Long.class),
                        row.getString(3), row.getObject(4, Long.class), row.getObject(5, Long.class),
                        row.getLong(6), row.getLong(7), row.getString(8), row.getString(9),
                        row.getObject(10, Long.class), row.getObject(11, Long.class)},
                tenant, session);
        long now = now(jdbc);
        Long reservedUntil = locked.reservedUntil();
        if ("ACTIVE".equals(current.state()) && reservedUntil != null && reservedUntil > now) {
            throw blocked("harness_owner_still_live");
        }
        // With no journal and no Turn, only the caller that asked could use a claim, and it let a whole one lapse.
        if (lifecycle == null && heads.isEmpty() && reservedUntil != null
                && reservedUntil - locked.requestedAt() >= CLAIM_RESERVATION_MILLIS && !hasActiveTurn(tenant, session)) {
            withdrawDemand(jdbc, tenant, session);
            return null;
        }
        boolean resumeResident = false;
        if (!heads.isEmpty()) {
            Object[] head = heads.getFirst();
            boolean released = "RELEASED".equals(current.state()) && "SEALED".equals(head[0])
                    && released(jdbc, tenant, session, current.epoch());
            boolean activationKnown = Objects.equals(head[4], head[5]) || Objects.equals(head[6], 0L);
            Long bootEpoch = (Long) head[9];
            Long bootLease = (Long) head[10];
            boolean expired = head[1] != null && !HeadLiveness.live((Long) head[1], bootEpoch, bootLease, now)
                    && activationKnown
                    && (Objects.equals(head[6], 0L) || "released".equals(head[2]) || "revoked".equals(head[2])
                            || "active".equals(head[2]) && head[3] != null
                                    && !HeadLiveness.live((Long) head[3], bootEpoch, bootLease, now));
            if (!released && !expired) {
                throw blocked("harness_owner_still_live");
            }
            if (released) {
                // A successor that never acquires a writer must not inherit the released writer's lease.
                jdbc.update("UPDATE ma_session_head SET writer_lease_until = LEAST(writer_lease_until, ?)"
                        + " WHERE tenant_id = ? AND harness_session_id = ? AND head_kind = 'MANAGED_SESSION'",
                        now, tenant, session);
            }
            // A current v2 resource claim can authorize the original resident to renew an expired
            // writer. Its token binds the placement epoch, so preserve that epoch for the same process.
            resumeResident = lifecycle != null && lifecycle.protocolVersion() == 2
                    && ("CLOSE".equals(lifecycle.kind()) || "DELETE".equals(lifecycle.kind()))
                    && "ACTIVE".equals(current.state()) && "ACTIVE".equals(head[0]) && "DRAINING".equals(head[8])
                    && instance.equals(current.instanceId()) && boot.equals(current.bootId()) && boot.equals(head[7]);
        }
        if (!resumeResident && current.epoch() >= ManagedSessionStoreModels.MAX_SAFE_COUNTER) {
            throw blocked("harness_placement_epoch_exhausted");
        }
        long epoch = resumeResident ? current.epoch() : current.epoch() + 1;
        long until = now + CLAIM_RESERVATION_MILLIS;
        if (!resumeResident) {
            JdbcHarnessRequestStore.expireThroughEpoch(jdbc, tenant, session, epoch - 1);
        }
        // A claim keeps the demand until its writer acquires; every placement is pull-held.
        jdbc.update("UPDATE ma_session SET harness_instance_id = ?, harness_owner_boot_id = ?,"
                + " harness_placement_epoch = ?, harness_placement_state = 'ACTIVE', harness_claim_reserved_until = ?,"
                + " is_harness_pull_held = 1"
                + " WHERE tenant_id = ? AND session_id = ?", instance, boot, epoch, until, tenant, session);
        return new Claim(new Placement(tenant, session, current.workspaceId(), instance, boot, epoch, "ACTIVE"), until,
                !heads.isEmpty() && lifecycle == null);
    }

    static Placement requireCurrent(JdbcTemplate jdbc, WriterCredentialPolicy credentials,
            String tenant, String workspace, String session, String token, String writer, boolean newWork) {
        var rows = jdbc.query("SELECT " + COLUMNS + " FROM ma_session WHERE tenant_id = ? AND session_id = ? FOR UPDATE",
                (row, index) -> new Placement(row.getString(1), row.getString(2), row.getString(3),
                        row.getString(4), row.getString(5), row.getLong(6), row.getString(7)), tenant, session);
        return requireCurrent(rows.isEmpty() ? null : rows.getFirst(), credentials,
                tenant, workspace, session, token, writer, newWork);
    }

    record SessionRoot(Placement placement, String status, String storageId, boolean registered, boolean retired) {
    }

    static SessionRoot lockRoot(JdbcTemplate jdbc, String tenant, String session) {
        var rows = jdbc.query("SELECT " + COLUMNS + ", status, workspace_storage_id, is_publication_retention_registered, retired_at"
                        + " FROM ma_session WHERE tenant_id = ? AND session_id = ? FOR UPDATE",
                (row, index) -> new SessionRoot(new Placement(row.getString(1), row.getString(2), row.getString(3),
                        row.getString(4), row.getString(5), row.getLong(6), row.getString(7)),
                        row.getString(8), row.getString(9), row.getBoolean(10), row.getObject(11) != null), tenant, session);
        return rows.isEmpty() ? null : rows.getFirst();
    }

    static Placement requireCurrent(Placement current, WriterCredentialPolicy credentials,
            String tenant, String workspace, String session, String token, String writer, boolean newWork) {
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

    private boolean hasActiveTurn(String tenant, String session) {
        return jdbc.queryForObject("SELECT EXISTS (" + ACTIVE_TURN + ")", Boolean.class, tenant, session);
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

    private record LockedSession(Placement placement, String status, String sessionKind, Long reservedUntil,
            Long requestedAt) {
    }

    private LockedSession lockEligible(String tenant, String session, LifecycleClaim lifecycle) {
        if (lifecycle != null) {
            // Claims run on the work poll's few shared threads; a held guard names its failure so the poll skips
            // the candidate instead of waiting out the database's lock timeout.
            JournalFencing.lockBounded(() -> JdbcWorkspaceLifecycleStore.lockPlacement(jdbc, tenant,
                    JournalFencing.GUARD_ACQUIRE_TIMEOUT_SECONDS));
            JournalFencing.lockBounded(() -> ToolPublicationRetentionStore.lockTenant(jdbc, tenant,
                    JournalFencing.GUARD_ACQUIRE_TIMEOUT_SECONDS));
        }
        var rows = jdbc.query("SELECT " + COLUMNS
                        + ", status, session_kind, harness_claim_reserved_until,"
                        + " harness_claim_requested_at FROM ma_session"
                        + " WHERE tenant_id = ? AND session_id = ? FOR UPDATE",
                (row, index) -> new LockedSession(
                        new Placement(row.getString(1), row.getString(2), row.getString(3),
                                row.getString(4), row.getString(5), row.getLong(6), row.getString(7)),
                        row.getString(8), row.getString(9), row.getObject(10, Long.class),
                        row.getObject(11, Long.class)),
                tenant, session);
        if (rows.isEmpty()) {
            throw new ManagedAgentException(404, "session_not_found", "The Session does not exist.");
        }
        LockedSession current = rows.getFirst();
        if (lifecycle != null) {
            requireLifecycleClaim(tenant, session, lifecycle);
        }
        String pendingStatus = lifecycle == null ? "ACTIVE" : switch (lifecycle.kind()) {
            case "DELETE" -> "DELETING";
            case "ARCHIVE" -> "ARCHIVING";
            default -> "CLOSING";
        };
        if (!pendingStatus.equals(current.status())
                || !("PUBLIC".equals(current.sessionKind()) || current.placement().workspaceId() != null)) {
            throw blocked("harness_placement_not_admitted");
        }
        return current;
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

    private static void requireCapabilityDigest(String capabilityDigest) {
        if (capabilityDigest == null || capabilityDigest.isBlank() || capabilityDigest.length() > 128) {
            throw new IllegalArgumentException("Capability digest must be a non-blank string up to 128 characters");
        }
    }

    private static String contractJson(HarnessContract contract) {
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("features", contract.features().stream().sorted().toList());
        payload.put("lifecycleProtocolVersion", contract.lifecycleProtocolVersion());
        payload.put("lifecycleV2Profiles", contract.lifecycleV2Profiles().stream().sorted().toList());
        payload.put("titleProtocolVersion", contract.titleProtocolVersion());
        try {
            return JSON.writeValueAsString(payload);
        } catch (JsonProcessingException failure) {
            throw new IllegalStateException("Harness contract is not serializable", failure);
        }
    }

    private static HarnessContract parseContract(String json) {
        try {
            JsonNode root = JSON.readTree(json);
            return new HarnessContract(stringSet(root.path("features")), root.path("titleProtocolVersion").asInt(0),
                    root.path("lifecycleProtocolVersion").asInt(0), stringSet(root.path("lifecycleV2Profiles")));
        } catch (JsonProcessingException failure) {
            throw new IllegalStateException("Harness contract is corrupt", failure);
        }
    }

    private static Set<String> stringSet(JsonNode array) {
        if (!array.isArray()) {
            return Set.of();
        }
        Set<String> values = new HashSet<>();
        for (JsonNode item : array) {
            if (item.isTextual()) {
                values.add(item.textValue());
            }
        }
        return Set.copyOf(values);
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
