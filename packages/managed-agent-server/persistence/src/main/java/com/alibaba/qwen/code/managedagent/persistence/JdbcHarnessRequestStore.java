package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Placement;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore;
import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowCallbackHandler;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;

/**
 * Statements that scan a Session's items (takeover expiry, sweep, retirement) first lock its ma_session
 * row, as enqueue does, so they never overlap. Statements that move one item (delivery, reply, renewal, close) lock
 * only that item, in ascending id order, and leave its tenant, Session and epoch unchanged; a scan locks a
 * Session's items in the same order, so the two never wait on each other in a cycle. An unaddressed item has no
 * Session to lock: no scan but the sweep reads it, and the sweep locks no row for it.
 */
@Repository
@Transactional(transactionManager = "managedAgentTransactionManager")
public class JdbcHarnessRequestStore implements HarnessRequestStore {
    /** Items stay readable this long after their deadline, so a late caller still sees its outcome. */
    static final long RETENTION_MILLIS = 600_000;
    private static final int BATCH = 500;
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final TypeReference<Map<String, String>> HEADERS = new TypeReference<>() {
    };
    private static final String NOW = ManagedSchemaTime.SQL_NOW;
    // MySQL may otherwise intersect this key with the delivery index, which locks the boot's other delivered items
    // in an order that deadlocks concurrent replies.
    private static final String UPDATE_BY_KEY = "UPDATE ma_harness_request"
            + " /*! FORCE INDEX (uk_ma_harness_request_business_key) */";
    private final JdbcTemplate jdbc;

    private record LockedPlacement(Placement placement, Long reservedUntil, long now) {
    }

    public JdbcHarnessRequestStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    @Override
    public Request enqueue(Placement expected, String requestId, Exchange exchange, long timeoutMillis) {
        if (timeoutMillis < 1) {
            throw new IllegalArgumentException("Request timeout must be positive");
        }
        // Takeover and abandon hold this lock while expiring items, so no item can land behind either.
        var current = jdbc.query("SELECT harness_instance_id, harness_owner_boot_id, harness_placement_epoch,"
                + " harness_placement_state, harness_claim_reserved_until, " + NOW + " FROM ma_session"
                + " WHERE tenant_id = ? AND session_id = ? FOR UPDATE",
                (row, index) -> new LockedPlacement(
                        new Placement(expected.tenantId(), expected.sessionId(), expected.workspaceId(),
                                row.getString(1), row.getString(2), row.getLong(3), row.getString(4)),
                        row.getObject(5, Long.class), row.getLong(6)),
                expected.tenantId(), expected.sessionId());
        if (current.isEmpty() || current.getFirst().placement().epoch() != expected.epoch()
                || !Objects.equals(current.getFirst().placement().instanceId(), expected.instanceId())
                || !Objects.equals(current.getFirst().placement().bootId(), expected.bootId())) {
            throw JdbcHarnessPlacementStore.blocked("harness_placement_changed");
        }
        LockedPlacement locked = current.getFirst();
        if ("RELEASED".equals(locked.placement().state())
                || locked.reservedUntil() != null && locked.reservedUntil() <= locked.now()) {
            throw JdbcHarnessPlacementStore.blocked("harness_placement_released");
        }
        long now = locked.now();
        long deadline = now + timeoutMillis;
        jdbc.update("INSERT INTO ma_harness_request (tenant_id, session_id, request_id, placement_epoch,"
                + " holder_boot_id, method, path, headers_json, body, state, deadline, timeout_millis, is_turn_start,"
                + " gmt_create, gmt_modified) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, ?, ?, ?)",
                expected.tenantId(), expected.sessionId(), requestId, expected.epoch(), expected.bootId(),
                exchange.method(), exchange.path(), json(exchange.headers()), exchange.body(), deadline, timeoutMillis,
                exchange.startsTurn() ? 1 : 0, now, now);
        return new Request(expected.tenantId(), expected.sessionId(), requestId, expected.epoch(), deadline, exchange);
    }

    @Override
    public Request enqueueUnaddressed(String tenantId, String requestId, Exchange exchange, long timeoutMillis) {
        if (timeoutMillis < 1) {
            throw new IllegalArgumentException("Request timeout must be positive");
        }
        long now = JdbcHarnessPlacementStore.now(jdbc);
        long deadline = now + timeoutMillis;
        jdbc.update("INSERT INTO ma_harness_request (tenant_id, request_id, placement_epoch, method, path, headers_json,"
                + " body, state, deadline, gmt_create, gmt_modified) VALUES (?, ?, 0, ?, ?, ?, ?, 'PENDING', ?, ?, ?)",
                tenantId, requestId, exchange.method(), exchange.path(), json(exchange.headers()), exchange.body(),
                deadline, now, now);
        return new Request(tenantId, null, requestId, 0, deadline, exchange);
    }

    @Override
    public List<Request> deliver(String bootId, int limit, long maxBodyBytes, Integer turnSlots) {
        BrokerValues.requireShortId(bootId, "harnessOwnerBootId");
        requireLimit(limit);
        List<Long> claimed = new ArrayList<>();
        long[] bytes = {0};
        boolean whole = claimDue(bootId, turnSlots == null ? "" : " AND is_turn_start = 0", limit, maxBodyBytes,
                claimed, bytes);
        // Turn starts follow everything else, so a cancel or a decision never waits behind them.
        int starts = turnSlots == null || !whole ? 0 : Math.min(turnSlots, limit - claimed.size());
        if (starts > 0) {
            claimDue(bootId, " AND is_turn_start = 1", starts, maxBodyBytes, claimed, bytes);
        }
        return readBatch(claimed);
    }

    /** Claims the boot's due items matching {@code kind}, oldest first; false once the body budget stopped it. */
    private boolean claimDue(String bootId, String kind, int limit, long maxBodyBytes, List<Long> claimed,
            long[] bytes) {
        // The read takes no lock; each item is then claimed by its own compare-and-set, so a concurrent
        // poll of the same boot gets only what this one did not. Bodies are read in one batch once claimed.
        // The holder's time to answer starts at delivery, however long the item waited in the queue.
        var due = jdbc.query("SELECT id, COALESCE(OCTET_LENGTH(body), 0) FROM ma_harness_request"
                + " WHERE holder_boot_id = ? AND state = 'PENDING'" + kind + " AND deadline > " + NOW
                + " ORDER BY id LIMIT ?",
                (row, index) -> new long[] {row.getLong(1), row.getLong(2)}, bootId, limit);
        for (long[] item : due) {
            if (!claimed.isEmpty() && bytes[0] + item[1] > maxBodyBytes) {
                return false;
            }
            if (jdbc.update("UPDATE ma_harness_request SET state = 'DELIVERED', delivered_at = " + NOW
                    + ", deadline = " + NOW + " + timeout_millis, gmt_modified = " + NOW
                    + " WHERE id = ? AND state = 'PENDING' AND deadline > " + NOW, item[0]) == 1) {
                claimed.add(item[0]);
                bytes[0] += item[1];
            }
        }
        return true;
    }

    @Override
    public List<Request> deliverUnaddressed(String bootId, int limit) {
        BrokerValues.requireShortId(bootId, "harnessOwnerBootId");
        requireLimit(limit);
        // As in deliver: an unlocked read, then one compare-and-set per item, so each goes to one poll only.
        var due = jdbc.queryForList("SELECT id FROM ma_harness_request WHERE holder_boot_id IS NULL AND state = 'PENDING'"
                + " AND deadline > " + NOW + " ORDER BY id LIMIT ?", Long.class, limit);
        List<Long> claimed = new ArrayList<>();
        for (long id : due) {
            if (jdbc.update("UPDATE ma_harness_request SET state = 'DELIVERED', holder_boot_id = ?, delivered_at = " + NOW
                    + ", gmt_modified = " + NOW + " WHERE id = ? AND holder_boot_id IS NULL AND state = 'PENDING'"
                    + " AND deadline > " + NOW, bootId, id) == 1) {
                claimed.add(id);
            }
        }
        return readBatch(claimed);
    }

    @Override
    @Transactional(transactionManager = "managedAgentTransactionManager", propagation = Propagation.SUPPORTS)
    public boolean hasPendingUnaddressed() {
        return !jdbc.queryForList("SELECT id FROM ma_harness_request WHERE holder_boot_id IS NULL AND state = 'PENDING'"
                + " AND deadline > " + NOW + " LIMIT 1", Long.class).isEmpty();
    }

    private List<Request> readBatch(List<Long> ids) {
        if (ids.isEmpty()) {
            return List.of();
        }
        Map<Long, Request> byId = new HashMap<>();
        jdbc.query("SELECT id, tenant_id, session_id, request_id, placement_epoch,"
                + " deadline, method, path, headers_json, body FROM ma_harness_request WHERE id IN ("
                + String.join(", ", Collections.nCopies(ids.size(), "?")) + ")",
                (RowCallbackHandler) row -> byId.put(row.getLong(1), new Request(row.getString(2), row.getString(3),
                        row.getString(4), row.getLong(5), row.getLong(6), new Exchange(row.getString(7),
                                row.getString(8), headers(row.getString(9)), row.getBytes(10)))),
                ids.toArray());
        List<Request> delivered = new ArrayList<>(ids.size());
        for (long id : ids) {
            delivered.add(byId.get(id));
        }
        return List.copyOf(delivered);
    }

    @Override
    public void undeliver(String bootId, List<Request> requests) {
        for (Request request : requests) {
            // An unaddressed item goes back to every capable poller, not to this boot.
            jdbc.update(UPDATE_BY_KEY + " SET state = 'PENDING', delivered_at = NULL,"
                    + " holder_boot_id = CASE WHEN session_id IS NULL THEN NULL ELSE holder_boot_id END, gmt_modified = " + NOW
                    + " WHERE tenant_id = ? AND request_id = ? AND holder_boot_id = ? AND state = 'DELIVERED'",
                    request.tenantId(), request.requestId(), bootId);
        }
    }

    @Override
    // A single conditional UPDATE needs no transaction around it.
    @Transactional(transactionManager = "managedAgentTransactionManager", propagation = Propagation.SUPPORTS)
    public boolean reply(String tenant, String requestId, String bootId, Reply reply) {
        return jdbc.update(UPDATE_BY_KEY + " SET state = 'ANSWERED', reply_status = ?,"
                + " reply_headers_json = ?, reply_body = ?, gmt_modified = " + NOW
                + " WHERE tenant_id = ? AND request_id = ? AND holder_boot_id = ? AND state = 'DELIVERED'"
                + " AND deadline > " + NOW,
                reply.status(), json(reply.headers()), reply.body(), tenant, requestId, bootId) == 1;
    }

    @Override
    // Waiting callers poll this; a single read needs no transaction around it.
    @Transactional(transactionManager = "managedAgentTransactionManager", propagation = Propagation.SUPPORTS)
    public Outcome find(String tenant, String requestId) {
        var rows = jdbc.query("SELECT state, delivered_at, reply_status, reply_headers_json, reply_body,"
                + " gmt_create, gmt_modified"
                + " FROM ma_harness_request WHERE tenant_id = ? AND request_id = ?",
                (row, index) -> {
                    State state = State.valueOf(row.getString(1));
                    long deliveredValue = row.getLong(2);
                    Long deliveredAt = row.wasNull() ? null : deliveredValue;
                    long createdAt = row.getLong(6);
                    long modifiedAt = row.getLong(7);
                    Reply reply = state == State.ANSWERED
                            ? new Reply(row.getInt(3), headers(row.getString(4)), row.getBytes(5)) : null;
                    Long queueWaitMillis = null;
                    if (deliveredAt != null) {
                        queueWaitMillis = Math.max(0L, deliveredAt - createdAt);
                    } else if (state == State.EXPIRED) {
                        queueWaitMillis = Math.max(0L, modifiedAt - createdAt);
                    }
                    Long executionMillis = null;
                    if (deliveredAt != null && (state == State.ANSWERED || state == State.EXPIRED)) {
                        executionMillis = Math.max(0L, modifiedAt - deliveredAt);
                    }
                    return new Outcome(state, deliveredAt != null, reply, queueWaitMillis, executionMillis);
                }, tenant, requestId);
        return rows.isEmpty() ? null : rows.getFirst();
    }

    @Override
    @Transactional(transactionManager = "managedAgentTransactionManager", propagation = Propagation.SUPPORTS)
    public long remainingMillis(String tenant, String requestId) {
        var rows = jdbc.query("SELECT deadline, " + NOW + " FROM ma_harness_request WHERE tenant_id = ? AND request_id = ?",
                (row, index) -> row.getLong(1) - row.getLong(2), tenant, requestId);
        return rows.isEmpty() ? 0 : rows.getFirst();
    }

    @Override
    // The holder-wait tick runs every 10 ms; its reads need no transaction around them.
    @Transactional(transactionManager = "managedAgentTransactionManager", propagation = Propagation.SUPPORTS)
    public Set<Key> findOpen(Collection<Key> keys) {
        List<Key> all = List.copyOf(keys);
        Set<Key> open = new HashSet<>();
        for (int from = 0; from < all.size(); from += BATCH) {
            List<Key> batch = all.subList(from, Math.min(all.size(), from + BATCH));
            Map<String, List<String>> ids = new HashMap<>();
            batch.forEach(key -> ids.computeIfAbsent(key.tenantId(), tenant -> new ArrayList<>()).add(key.requestId()));
            List<Object> arguments = new ArrayList<>(batch.size() + ids.size());
            // Per-tenant IN lists keep the optimizer on the business key; a wide row-constructor IN may not.
            jdbc.query("SELECT tenant_id, request_id FROM ma_harness_request WHERE (state = 'PENDING' OR state = 'DELIVERED')"
                    + " AND " + AgentStoreRows.keysByTenant("tenant_id", "request_id", ids, arguments),
                    (RowCallbackHandler) row -> open.add(new Key(row.getString(1), row.getString(2))),
                    arguments.toArray());
        }
        return open;
    }

    @Override
    // The work poll ticks every 10 ms; a single read needs no transaction around it.
    @Transactional(transactionManager = "managedAgentTransactionManager", propagation = Propagation.SUPPORTS)
    public Set<String> findPendingBoots(Collection<String> bootIds, Collection<String> full) {
        if (bootIds.isEmpty()) {
            return Set.of();
        }
        List<Object> arguments = new ArrayList<>(bootIds);
        arguments.addAll(full);
        return Set.copyOf(jdbc.queryForList("SELECT DISTINCT holder_boot_id FROM ma_harness_request WHERE holder_boot_id IN ("
                + String.join(", ", Collections.nCopies(bootIds.size(), "?")) + ") AND state = 'PENDING' AND deadline > " + NOW
                + (full.isEmpty() ? "" : " AND (is_turn_start = 0 OR holder_boot_id NOT IN ("
                        + String.join(", ", Collections.nCopies(full.size(), "?")) + "))"),
                String.class, arguments.toArray()));
    }

    @Override
    public boolean extendQueued(String tenant, String requestId) {
        return jdbc.update("UPDATE ma_harness_request SET deadline = " + NOW + " + timeout_millis, gmt_modified = "
                + NOW + " WHERE tenant_id = ? AND request_id = ? AND state = 'PENDING' AND timeout_millis IS NOT NULL"
                + " AND deadline > " + NOW, tenant, requestId) == 1;
    }

    @Override
    public Outcome close(String tenant, String requestId) {
        jdbc.update("UPDATE ma_harness_request SET state = 'EXPIRED', gmt_modified = " + NOW
                + " WHERE tenant_id = ? AND request_id = ? AND (state = 'PENDING' OR state = 'DELIVERED')",
                tenant, requestId);
        return find(tenant, requestId);
    }

    @Override
    @Transactional(transactionManager = "managedAgentTransactionManager", isolation = Isolation.READ_COMMITTED)
    public int sweep(int limit) {
        requireLimit(limit);
        long cutoff = JdbcHarnessPlacementStore.now(jdbc) - RETENTION_MILLIS;
        // Sessions in key order, so two sweeps take their row locks in the same order.
        var sessions = jdbc.query("SELECT DISTINCT tenant_id, session_id FROM ma_harness_request"
                + " WHERE session_id IS NOT NULL AND deadline <= ? ORDER BY tenant_id, session_id LIMIT ?",
                (row, index) -> new String[] {row.getString(1), row.getString(2)}, cutoff, limit);
        int deleted = 0;
        for (String[] session : sessions) {
            if (deleted >= limit) {
                break;
            }
            if (jdbc.query("SELECT session_id FROM ma_session WHERE tenant_id = ? AND session_id = ? FOR UPDATE SKIP LOCKED",
                    (row, index) -> row.getString(1), session[0], session[1]).isEmpty()) {
                continue;
            }
            deleted += jdbc.update("DELETE FROM ma_harness_request WHERE tenant_id = ? AND session_id = ?"
                    + " AND deadline <= ? LIMIT ?", session[0], session[1], cutoff, limit - deleted);
        }
        if (deleted < limit) {
            deleted += jdbc.update("DELETE FROM ma_harness_request WHERE session_id IS NULL AND deadline <= ? LIMIT ?",
                    cutoff, limit - deleted);
        }
        return deleted;
    }

    /** Expires revoked holders' items under the placement lock already held by the caller. */
    static void expireThroughEpoch(JdbcTemplate jdbc, String tenant, String session, long epoch) {
        jdbc.update("UPDATE ma_harness_request SET state = 'EXPIRED', gmt_modified = " + NOW
                + " WHERE tenant_id = ? AND session_id = ? AND placement_epoch <= ?"
                + " AND (state = 'PENDING' OR state = 'DELIVERED')", tenant, session, epoch);
    }

    private static void requireLimit(int limit) {
        if (limit < 1 || limit > 100) {
            throw new IllegalArgumentException("Request limit must be between 1 and 100");
        }
    }

    private static String json(Map<String, String> headers) {
        try {
            return JSON.writeValueAsString(headers);
        } catch (JsonProcessingException failure) {
            throw new IllegalStateException("Harness request headers are not serializable", failure);
        }
    }

    private static Map<String, String> headers(String json) {
        try {
            return JSON.readValue(json, HEADERS);
        } catch (JsonProcessingException failure) {
            throw new IllegalStateException("Harness request headers are corrupt", failure);
        }
    }
}
