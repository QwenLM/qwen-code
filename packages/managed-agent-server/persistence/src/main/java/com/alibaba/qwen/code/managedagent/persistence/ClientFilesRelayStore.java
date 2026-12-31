package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.clientfiles.ClientFilesModels;
import com.alibaba.qwen.code.managedagent.contracts.clientfiles.ClientFilesModels.Binding;
import com.alibaba.qwen.code.managedagent.contracts.clientfiles.ClientFilesModels.QueuedRequest;
import com.alibaba.qwen.code.managedagent.contracts.clientfiles.ClientFilesModels.RegisterOutcome;
import com.alibaba.qwen.code.managedagent.repository.ClientFilesRelay;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

import java.nio.charset.StandardCharsets;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.List;

@Repository
@Transactional(transactionManager = "managedAgentTransactionManager")
public class ClientFilesRelayStore implements ClientFilesRelay {
    private static final String BINDING_COLUMNS =
            "tenant_id,session_id,actor_id,generation,state,server_id,token_hash,"
                    + "connection_id,expires_at,gmt_create,gmt_modified";
    private static final String REQUEST_COLUMNS =
            "request_id,binding_generation,payload_json,state,response_json,error_code,"
                    + "expires_at,gmt_create,gmt_modified";
    private static final RowMapper<Binding> BINDING_MAPPER = (rs, rowNum) -> new Binding(
            text(rs, "tenant_id"), text(rs, "session_id"), text(rs, "actor_id"),
            rs.getLong("generation"), rs.getString("state"), rs.getString("server_id"),
            rs.getString("token_hash"), rs.getLong("expires_at"),
            rs.getLong("gmt_create"), rs.getLong("gmt_modified"), rs.getString("connection_id"));
    private static final RowMapper<QueuedRequest> REQUEST_MAPPER = (rs, rowNum) -> new QueuedRequest(
            rs.getString("request_id"), rs.getLong("binding_generation"),
            rs.getString("payload_json"), rs.getString("state"),
            rs.getString("response_json"), rs.getString("error_code"),
            rs.getLong("expires_at"), rs.getLong("gmt_create"), rs.getLong("gmt_modified"));

    private final JdbcTemplate jdbc;

    public ClientFilesRelayStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    @Override
    public RegisterOutcome registerCapturingPrevious(String tenantId, String sessionId,
            String actorId, String serverId, String tokenHash, long expiresAt, long now,
            String connectionId) {
        // Lock the Session root first so concurrent first registrations queue
        // on a record lock. Without it both readers take non-conflicting gap
        // locks on the absent binding row and their INSERTs deadlock on InnoDB
        // (error 1213), surfacing as a 500 instead of a registration. The
        // service only registers sessions it has already resolved, so the root
        // row exists in production.
        jdbc.query("SELECT session_id FROM ma_session WHERE tenant_id=? AND session_id=? FOR UPDATE",
                rs -> {}, tenantId, sessionId);
        // The read is locked so concurrent registrations serialize their
        // generation increments instead of losing an update. The snapshot read
        // here is returned as the compensation target: a caller that read the
        // binding earlier, outside this lock, may hold a snapshot a concurrent
        // registration has already replaced.
        Binding previous = findForUpdate(tenantId, sessionId);
        if (previous == null) {
            try {
                jdbc.update("INSERT INTO ma_client_files_binding ("
                                + BINDING_COLUMNS + ") VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                        ManagedSchemaKeys.identity(tenantId),
                        ManagedSchemaKeys.identity(sessionId), actorId,
                        1L, ClientFilesModels.STATE_ACTIVE, serverId, tokenHash, connectionId,
                        expiresAt, now, now);
                return new RegisterOutcome(new Binding(tenantId, sessionId, actorId, 1L,
                        ClientFilesModels.STATE_ACTIVE, serverId, tokenHash, expiresAt, now, now,
                        connectionId), null);
            } catch (DuplicateKeyException raced) {
                // A concurrent first registration won the insert; advance it.
                previous = findForUpdate(tenantId, sessionId);
            }
        }
        long generation = previous.generation() + 1;
        jdbc.update("UPDATE ma_client_files_binding SET actor_id=?,generation=?,state=?,"
                        + "server_id=?,token_hash=?,connection_id=?,expires_at=?,gmt_modified=?"
                        + " WHERE tenant_id=? AND session_id=?",
                actorId, generation, ClientFilesModels.STATE_ACTIVE,
                serverId, tokenHash, connectionId, expiresAt, now, tenantId, sessionId);
        return new RegisterOutcome(new Binding(tenantId, sessionId, actorId, generation,
                ClientFilesModels.STATE_ACTIVE, serverId, tokenHash, expiresAt, previous.createdAt(),
                now, connectionId), previous);
    }

    @Override
    public boolean restore(String tenantId, String sessionId, long failedGeneration,
            Binding previous, long now) {
        // Locked, and fenced on the failed attempt still owning the active
        // binding: a newer registration or an unregister that already committed
        // must not be clobbered or reopened by a late compensation.
        Binding current = findForUpdate(tenantId, sessionId);
        if (current == null || current.generation() != failedGeneration || !current.active()) {
            return false;
        }
        // Rewind to the generation the previous client's downlink was opened
        // with, so that client keeps draining instead of being refused 409.
        // The next registration re-allocates the failed attempt's generation,
        // so drop the failed attempt's retained request rows first — otherwise
        // a fresh client's restarted JSON-RPC ids would attach to them.
        jdbc.update("DELETE FROM ma_client_files_request WHERE tenant_id=? AND session_id=?"
                + " AND binding_generation=?", tenantId, sessionId, failedGeneration);
        jdbc.update("UPDATE ma_client_files_binding SET actor_id=?,generation=?,state=?,"
                        + "server_id=?,token_hash=?,connection_id=?,expires_at=?,gmt_modified=?"
                        + " WHERE tenant_id=? AND session_id=?",
                previous.actorId(), previous.generation(),
                ClientFilesModels.STATE_ACTIVE, previous.serverId(), previous.tokenHash(),
                previous.connectionId(), previous.expiresAt(), now, tenantId, sessionId);
        return true;
    }

    @Override
    @Transactional(transactionManager = "managedAgentTransactionManager", propagation = Propagation.SUPPORTS, readOnly = true)
    public Binding find(String tenantId, String sessionId) {
        List<Binding> rows = jdbc.query("SELECT " + BINDING_COLUMNS
                + " FROM ma_client_files_binding WHERE tenant_id=? AND session_id=?", BINDING_MAPPER,
                tenantId, sessionId);
        return rows.isEmpty() ? null : rows.get(0);
    }

    @Override
    @Transactional(transactionManager = "managedAgentTransactionManager", propagation = Propagation.SUPPORTS, readOnly = true)
    public Binding findBySession(String sessionId) {
        List<Binding> rows = jdbc.query("SELECT " + BINDING_COLUMNS
                + " FROM ma_client_files_binding WHERE session_id=?", BINDING_MAPPER,
                ManagedSchemaKeys.identity(sessionId));
        return rows.isEmpty() ? null : rows.get(0);
    }

    @Override
    public boolean close(String tenantId, String sessionId, long expectedGeneration, long now) {
        return jdbc.update("UPDATE ma_client_files_binding SET state=?,gmt_modified=?"
                        + " WHERE tenant_id=? AND session_id=? AND generation=? AND state=?",
                ClientFilesModels.STATE_CLOSED, now, tenantId, sessionId,
                expectedGeneration, ClientFilesModels.STATE_ACTIVE) > 0;
    }

    @Override
    public void enqueue(String tenantId, String sessionId, long generation, String requestId,
            String payloadJson, long expiresAt, long now) {
        requirePayloadWithinLimit(payloadJson, "payload_json");
        // The key includes the generation: a re-registered Harness restarts
        // its JSON-RPC ids, which must not attach to the old generation's
        // rows (the poll reads by generation).
        jdbc.update("INSERT INTO ma_client_files_request ("
                        + "tenant_id,session_id,binding_generation,request_id,payload_json,state,"
                        + "expires_at,gmt_create,gmt_modified) VALUES (?,?,?,?,?,?,?,?,?)",
                ManagedSchemaKeys.identity(tenantId), ManagedSchemaKeys.identity(sessionId),
                generation, requestId, payloadJson, ClientFilesModels.REQUEST_QUEUED,
                expiresAt, now, now);
    }

    @Override
    public boolean enqueueBounded(String tenantId, String sessionId, long generation,
            String requestId, String payloadJson, long expiresAt, long now, int queueDepth) {
        requirePayloadWithinLimit(payloadJson, "payload_json");
        // Lock the binding row so concurrent admissions serialize: a bare
        // count-then-insert lets every caller read the same count and insert,
        // over-admitting the depth bound. The lock is held to commit (the store
        // is transactional), so the count and the insert are one atomic step.
        findForUpdate(tenantId, sessionId);
        if (queuedCount(tenantId, sessionId, generation, now) >= queueDepth) {
            return false;
        }
        enqueue(tenantId, sessionId, generation, requestId, payloadJson, expiresAt, now);
        return true;
    }

    @Override
    @Transactional(transactionManager = "managedAgentTransactionManager", propagation = Propagation.SUPPORTS, readOnly = true)
    public int queuedCount(String tenantId, String sessionId, long generation, long now) {
        // An expired-but-unwalked row must not occupy a queue slot, so the
        // depth check excludes rows past their deadline as well as settled ones.
        Integer count = jdbc.queryForObject("SELECT COUNT(*) FROM ma_client_files_request"
                        + " WHERE tenant_id=? AND session_id=? AND binding_generation=? AND state=?"
                        + " AND expires_at>?",
                Integer.class, tenantId, sessionId, generation,
                ClientFilesModels.REQUEST_QUEUED, now);
        return count == null ? 0 : count;
    }

    @Override
    @Transactional(transactionManager = "managedAgentTransactionManager", propagation = Propagation.SUPPORTS, readOnly = true)
    public List<QueuedRequest> queued(String tenantId, String sessionId, long generation, int limit,
            long now) {
        // Enforce the deadline at delivery, not only at the periodic sweep: a
        // downlink resuming after a request expired must not execute work the
        // Runtime has already been told failed.
        return jdbc.query("SELECT " + REQUEST_COLUMNS + " FROM ma_client_files_request"
                        + " WHERE tenant_id=? AND session_id=? AND binding_generation=? AND state=?"
                        + " AND expires_at>? ORDER BY id LIMIT ?",
                REQUEST_MAPPER, tenantId, sessionId, generation,
                ClientFilesModels.REQUEST_QUEUED, now, limit);
    }

    @Override
    @Transactional(transactionManager = "managedAgentTransactionManager", propagation = Propagation.SUPPORTS, readOnly = true)
    public QueuedRequest request(String tenantId, String sessionId, long generation, String requestId) {
        // Resolve by the full business key so the waiter poller hits the unique
        // index instead of scanning the Session's whole request history on every tick.
        List<QueuedRequest> rows = jdbc.query("SELECT " + REQUEST_COLUMNS
                        + " FROM ma_client_files_request WHERE tenant_id=? AND session_id=?"
                        + " AND binding_generation=? AND request_id=?",
                REQUEST_MAPPER, tenantId, sessionId, generation, requestId);
        return rows.isEmpty() ? null : rows.get(0);
    }

    @Override
    public boolean answer(String tenantId, String sessionId, long generation, String connectionId,
            String requestId, String responseJson, long now) {
        requirePayloadWithinLimit(responseJson, "response_json");
        // A late answer after the deadline must not settle work the Runtime has
        // already been told failed. The settlement is also fenced on the live
        // registration identity, atomically with the update: a restore may rewind
        // the generation and a new connection may reuse it, so an old connection's
        // in-flight response must not settle the new connection's request.
        return jdbc.update("UPDATE ma_client_files_request SET state=?,response_json=?,gmt_modified=?"
                        + " WHERE tenant_id=? AND session_id=? AND binding_generation=? AND request_id=?"
                        + " AND state=? AND expires_at>?"
                        + " AND EXISTS (SELECT 1 FROM ma_client_files_binding b"
                        + " WHERE b.tenant_id=ma_client_files_request.tenant_id"
                        + " AND b.session_id=ma_client_files_request.session_id"
                        + " AND b.connection_id=? AND b.state=?)",
                ClientFilesModels.REQUEST_ANSWERED, responseJson, now,
                tenantId, sessionId, generation, requestId,
                ClientFilesModels.REQUEST_QUEUED, now, connectionId, ClientFilesModels.STATE_ACTIVE) > 0;
    }

    @Override
    public boolean fail(String tenantId, String sessionId, long generation, String connectionId,
            String requestId, String errorCode, long now) {
        return jdbc.update("UPDATE ma_client_files_request SET state=?,error_code=?,gmt_modified=?"
                        + " WHERE tenant_id=? AND session_id=? AND binding_generation=? AND request_id=?"
                        + " AND state=? AND expires_at>?"
                        + " AND EXISTS (SELECT 1 FROM ma_client_files_binding b"
                        + " WHERE b.tenant_id=ma_client_files_request.tenant_id"
                        + " AND b.session_id=ma_client_files_request.session_id"
                        + " AND b.connection_id=? AND b.state=?)",
                ClientFilesModels.REQUEST_FAILED, errorCode, now,
                tenantId, sessionId, generation, requestId,
                ClientFilesModels.REQUEST_QUEUED, now, connectionId, ClientFilesModels.STATE_ACTIVE) > 0;
    }

    @Override
    public int failQueued(String tenantId, String sessionId, long generation, String errorCode, long now) {
        return jdbc.update("UPDATE ma_client_files_request SET state=?,error_code=?,gmt_modified=?"
                        + " WHERE tenant_id=? AND session_id=? AND binding_generation=? AND state=?",
                ClientFilesModels.REQUEST_FAILED, errorCode, now,
                tenantId, sessionId, generation,
                ClientFilesModels.REQUEST_QUEUED);
    }

    @Override
    @Transactional(transactionManager = "managedAgentTransactionManager", propagation = Propagation.SUPPORTS)
    public int expireBefore(long now, int limit) {
        return jdbc.update("UPDATE ma_client_files_request SET state=?,gmt_modified=?"
                        + " WHERE state=? AND expires_at<=? LIMIT ?",
                ClientFilesModels.REQUEST_EXPIRED, now, ClientFilesModels.REQUEST_QUEUED, now, limit);
    }

    @Override
    @Transactional(transactionManager = "managedAgentTransactionManager", propagation = Propagation.SUPPORTS)
    public List<Binding> closeExpiredBindings(long now, int limit) {
        List<Binding> expired = jdbc.query("SELECT " + BINDING_COLUMNS
                        + " FROM ma_client_files_binding WHERE state=? AND expires_at<=? LIMIT ?",
                BINDING_MAPPER, ClientFilesModels.STATE_ACTIVE, now, limit);
        List<Binding> closed = new ArrayList<>();
        for (Binding binding : expired) {
            // Fence on the generation so a concurrent re-registration that
            // already advanced it is not closed by this sweep.
            if (close(binding.tenantId(), binding.sessionId(), binding.generation(), now)) {
                closed.add(binding);
            }
        }
        return closed;
    }

    @Override
    @Transactional(transactionManager = "managedAgentTransactionManager", propagation = Propagation.SUPPORTS)
    public int deleteSettledBefore(long cutoff, int limit) {
        return jdbc.update("DELETE FROM ma_client_files_request WHERE state IN (?,?,?)"
                        + " AND gmt_modified<? LIMIT ?",
                ClientFilesModels.REQUEST_ANSWERED, ClientFilesModels.REQUEST_FAILED,
                ClientFilesModels.REQUEST_EXPIRED, cutoff, limit);
    }

    private Binding findForUpdate(String tenantId, String sessionId) {
        List<Binding> rows = jdbc.query("SELECT " + BINDING_COLUMNS
                + " FROM ma_client_files_binding WHERE tenant_id=? AND session_id=? FOR UPDATE",
                BINDING_MAPPER, tenantId, sessionId);
        return rows.isEmpty() ? null : rows.get(0);
    }

    private static void requirePayloadWithinLimit(String payload, String fieldName) {
        if (payload != null
                && payload.getBytes(StandardCharsets.UTF_8).length
                        > ManagedAgentSettings.ClientFiles.MAX_PAYLOAD_BYTES) {
            throw new IllegalArgumentException(fieldName + " exceeds "
                    + ManagedAgentSettings.ClientFiles.MAX_PAYLOAD_BYTES + " UTF-8 bytes");
        }
    }

    private static String text(ResultSet rs, String column) throws SQLException {
        byte[] value = rs.getBytes(column);
        return value == null ? null : new String(value, StandardCharsets.UTF_8);
    }
}
