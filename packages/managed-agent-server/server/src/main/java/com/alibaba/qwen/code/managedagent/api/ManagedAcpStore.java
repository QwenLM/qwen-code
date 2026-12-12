package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.stereotype.Component;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;

/**
 * Stateless SQL store for ACP v1 connections, Session bindings, stream writer
 * leases, active prompt RPC correlations, and low-frequency control requests.
 *
 * <p>All deadlines use the database clock ({@link ManagedSchemaTime#SQL_NOW})
 * and only the SHA-256 hash of each connection identifier is persisted.
 */
@Component
public final class ManagedAcpStore {
    static final Duration UNCLAIMED_TTL = Duration.ofMinutes(2);
    static final Duration ACTIVE_TTL = Duration.ofMinutes(15);
    static final Duration STREAM_LEASE = Duration.ofSeconds(30);
    static final Duration CLOSED_RETENTION = Duration.ofMinutes(1);
    static final int MAX_CONNECTIONS = 1024;
    static final int MAX_CONNECTIONS_PER_TENANT = 128;
    static final int MAX_SESSIONS = 16;
    static final int MAX_PENDING_APPROVALS = 32;
    static final int MAX_ANSWERED_ACTION_HISTORY = 128;
    static final int MAX_CONTROL_REQUESTS = 256;
    static final int MAX_CONCURRENT_ASYNC_CONTROL = 8;
    static final Set<String> ASYNC_CONTROL_METHODS = Set.of(
            "_qwen/session/btw",
            "_qwen/session/recap",
            "_qwen/session/shell");
    private static final int CONTROL_RETAIN_DELIVERED = 64;
    private static final int MAX_RETAINED_BINDINGS = MAX_SESSIONS * 4;
    private static final int SWEEP_BATCH_SIZE = 64;
    private static final int MAX_SWEEP_BATCHES = 16;
    static final String SCOPE_CONTROL = "CONTROL";
    static final String SCOPE_SESSION = "SESSION";
    static final long SESSION_STRIDE = 100L;
    static final long CONTROL_STRIDE = 1_000_000L;
    static final long CONTROL_REPLY_SLOT = 999_999L;
    private static final int MAX_CAS_ATTEMPTS = 8;
    private static final String NOW = ManagedSchemaTime.SQL_NOW;
    private static final TypeReference<List<String>> STRING_LIST = new TypeReference<>() {
    };

    private final JdbcTemplate jdbc;
    private final ObjectMapper mapper;
    private final TransactionTemplate transaction;
    private final SecureRandom random = new SecureRandom();

    @Autowired
    public ManagedAcpStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentObjectMapper") ObjectMapper mapper,
            @Qualifier("managedAgentTransactionManager") PlatformTransactionManager transactionManager) {
        this.jdbc = jdbc;
        this.mapper = mapper;
        this.transaction = new TransactionTemplate(transactionManager);
    }

    ManagedAcpStore(JdbcTemplate jdbc, ObjectMapper mapper) {
        this(jdbc, mapper, new DataSourceTransactionManager(Objects.requireNonNull(jdbc.getDataSource())));
    }

    static String hash(String connectionId) {
        return DigestUtils.sha256Hex(connectionId);
    }

    static ManagedAgentException missingConnection() {
        return new ManagedAgentException(404, "acp_connection_not_found", "The ACP connection was not found.");
    }

    static ManagedAgentException busyStream() {
        return new ManagedAgentException(409, "acp_stream_open", "An ACP stream is already open.");
    }

    static ManagedAgentException closedStream() {
        return new ManagedAgentException(410, "acp_stream_closed", "The ACP stream is closed.");
    }

    static ManagedAgentException replayExpired() {
        return new ManagedAgentException(410, "acp_replay_expired",
                "The requested Last-Event-ID is outside the replay buffer.");
    }

    record Connection(String hash, TenantContext tenant, boolean notices, long controlStreamGen,
            long controlLastEmittedId, long controlEventSeq) {
    }

    record ControlAttachment(Connection connection, long generation) {
    }

    record SessionAttachment(Connection connection, SessionBinding binding, long generation) {
    }

    enum TrackingResult {
        TRACKING,
        CANCEL_REQUESTED,
        LOST
    }

    record SessionBinding(String connectionHash, String sessionId, long streamGen,
            Long streamLeaseUntil, Long streamClosedAt, long streamFloorSeq, long lastEmittedId,
            String adoptTurnId, long adoptCursor, String adoptActionsJson, String promptRpcIdJson,
            String promptTurnId, String promptKey, String promptState, Long promptAdmittedAt,
            boolean cancelRequested, String promptErrorCode, Integer promptErrorStatus,
            String promptErrorMessage, Long promptErrorEventId, String promptAnsweredActionsJson) {
    }

    record ControlRequest(long id, String rpcIdJson, String streamScope, String method,
            String sessionId, String workspaceId, String cwdRelative, String state, String resultJson,
            String errorCode, Integer errorStatus, String errorMessage, Long emittedEventId,
            String externalRef, Long deadlineAt, long gmtModified) {
    }

    record ControlReservation(long id, String requestKey) {
    }

    String createConnection(TenantContext tenant, boolean notices) {
        tenant.requireActorId();
        long[] counts = jdbc.queryForObject("SELECT COUNT(*),"
                        + " COALESCE(SUM(CASE WHEN tenant_id = ? THEN 1 ELSE 0 END), 0)"
                        + " FROM ma_acp_connection WHERE closed_at IS NULL AND expires_at > " + NOW,
                (row, index) -> new long[] {row.getLong(1), row.getLong(2)},
                tenant.tenantId());
        if (counts != null && (counts[0] >= MAX_CONNECTIONS || counts[1] >= MAX_CONNECTIONS_PER_TENANT)) {
            throw new ManagedAgentException(503, "acp_connection_capacity", "ACP connection capacity reached.");
        }
        byte[] bytes = new byte[24];
        random.nextBytes(bytes);
        String connectionId = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
        String connectionHash = hash(connectionId);
        jdbc.update("INSERT INTO ma_acp_connection (connection_hash, tenant_id, actor_id, is_notices_enabled,"
                        + " control_stream_gen, control_last_emitted_id, control_event_seq, expires_at,"
                        + " gmt_create, gmt_modified)"
                        + " VALUES (?, ?, ?, ?, 0, 0, 0, " + NOW + " + ?, " + NOW + ", " + NOW + ")",
                connectionHash, tenant.tenantId(), tenant.actorId(), notices ? 1 : 0, UNCLAIMED_TTL.toMillis());
        return connectionId;
    }

    Connection requireConnection(TenantContext tenant, String connectionId) {
        tenant.requireActorId();
        if (connectionId == null || connectionId.isEmpty()) {
            throw missingConnection();
        }
        String connectionHash = hash(connectionId);
        List<Connection> rows = jdbc.query("SELECT connection_hash, tenant_id, actor_id, is_notices_enabled,"
                        + " control_stream_gen, control_last_emitted_id, control_event_seq"
                        + " FROM ma_acp_connection WHERE connection_hash = ? AND closed_at IS NULL"
                        + " AND expires_at > " + NOW,
                (row, index) -> new Connection(row.getString(1),
                        new TenantContext(row.getString(2), row.getString(3)),
                        row.getInt(4) == 1, row.getLong(5), row.getLong(6), row.getLong(7)),
                connectionHash);
        if (rows.isEmpty() || !tenant.equals(rows.getFirst().tenant())) {
            throw missingConnection();
        }
        return rows.getFirst();
    }

    void closeConnection(TenantContext tenant, String connectionId) {
        Connection connection = requireConnection(tenant, connectionId);
        closeConnectionByHash(connection.hash());
    }

    void closeConnectionByHash(String connectionHash) {
        if (jdbc.update("DELETE FROM ma_acp_connection WHERE connection_hash = ?", connectionHash) == 1) {
            jdbc.update("DELETE FROM ma_acp_control_request WHERE connection_hash = ?", connectionHash);
            jdbc.update("DELETE FROM ma_acp_session_binding WHERE connection_hash = ?", connectionHash);
        }
    }

    void closeConnectionForControlWriter(String connectionHash, long controlGeneration) {
        if (jdbc.update("DELETE FROM ma_acp_connection WHERE connection_hash = ? AND control_stream_gen = ?",
                connectionHash, controlGeneration) == 1) {
            jdbc.update("DELETE FROM ma_acp_control_request WHERE connection_hash = ?", connectionHash);
            jdbc.update("DELETE FROM ma_acp_session_binding WHERE connection_hash = ?", connectionHash);
        }
    }

    ControlAttachment openControlStream(TenantContext tenant, String connectionId, Long lastEventId) {
        for (int attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
            Connection connection = requireConnection(tenant, connectionId);
            if (lastEventId != null
                    && (connection.controlStreamGen() == 0L || lastEventId > maxControlEmittedId(connection))) {
                throw replayExpired();
            }
            long nextGen = connection.controlStreamGen() + 1L;
            int updated = jdbc.update("UPDATE ma_acp_connection SET control_stream_gen = ?,"
                            + " control_lease_until = " + NOW + " + ?, expires_at = " + NOW + " + ?,"
                            + " gmt_modified = " + NOW
                            + " WHERE connection_hash = ? AND closed_at IS NULL AND expires_at > " + NOW
                            + " AND control_stream_gen = ?",
                    nextGen, STREAM_LEASE.toMillis(), ACTIVE_TTL.toMillis(),
                    connection.hash(), connection.controlStreamGen());
            if (updated == 1) {
                Connection refreshed = requireConnection(tenant, connectionId);
                return new ControlAttachment(refreshed, nextGen);
            }
        }
        requireConnection(tenant, connectionId);
        throw busyStream();
    }

    boolean isControlWriterActive(String connectionHash, long generation) {
        Integer count = jdbc.queryForObject("SELECT COUNT(*) FROM ma_acp_connection"
                        + " WHERE connection_hash = ? AND closed_at IS NULL AND expires_at > " + NOW
                        + " AND control_stream_gen = ?",
                Integer.class, connectionHash, generation);
        return count != null && count == 1;
    }

    boolean renewControlLease(String connectionHash, long generation) {
        return jdbc.update("UPDATE ma_acp_connection SET control_lease_until = " + NOW + " + ?,"
                        + " expires_at = " + NOW + " + ?, gmt_modified = " + NOW
                        + " WHERE connection_hash = ? AND closed_at IS NULL AND expires_at > " + NOW
                        + " AND control_stream_gen = ?",
                STREAM_LEASE.toMillis(), ACTIVE_TTL.toMillis(), connectionHash, generation) == 1;
    }

    void releaseControlLease(String connectionHash, long generation) {
        jdbc.update("UPDATE ma_acp_connection SET control_lease_until = NULL, gmt_modified = " + NOW
                        + " WHERE connection_hash = ? AND control_stream_gen = ?",
                connectionHash, generation);
    }

    void recordControlEmittedId(String connectionHash, long generation, long emittedId) {
        jdbc.update("UPDATE ma_acp_connection SET control_last_emitted_id = CASE"
                        + " WHEN control_last_emitted_id < ? THEN ? ELSE control_last_emitted_id END,"
                        + " gmt_modified = " + NOW
                        + " WHERE connection_hash = ? AND control_stream_gen = ?",
                emittedId, emittedId, connectionHash, generation);
    }

    SessionAttachment openSessionStream(TenantContext tenant, String connectionId, String sessionId,
            Long lastEventId, long sessionLastSequence) {
        Connection connection = requireConnection(tenant, connectionId);
        long nextGen = claimSessionGeneration(connection.hash(), sessionId, lastEventId, sessionLastSequence);
        touchConnection(connection.hash());
        SessionBinding refreshed = requireBinding(connection.hash(), sessionId);
        if (claimAdoptionIfPending(refreshed)) {
            refreshed = requireBinding(connection.hash(), sessionId);
        }
        return new SessionAttachment(connection, refreshed, nextGen);
    }

    private long claimSessionGeneration(String connectionHash, String sessionId,
            Long lastEventId, long sessionLastSequence) {
        long seqBound = sessionLastSequence <= Long.MAX_VALUE / SESSION_STRIDE - 1L
                ? (sessionLastSequence + 1L) * SESSION_STRIDE - 1L : Long.MAX_VALUE;
        for (int attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
            SessionBinding binding = requireBinding(connectionHash, sessionId);
            if (lastEventId != null) {
                if (binding.streamClosedAt() != null || binding.streamGen() == 0L) {
                    throw replayExpired();
                }
                long maxId = Math.max(binding.lastEmittedId(), seqBound);
                if (lastEventId > maxId) {
                    throw replayExpired();
                }
            } else if (binding.streamClosedAt() != null) {
                throw closedStream();
            }
            if (isDetachedIdle(binding)) {
                requireSessionSpace(connectionHash);
            }
            long nextGen = binding.streamGen() + 1L;
            int updated = jdbc.update("UPDATE ma_acp_session_binding SET stream_gen = ?,"
                            + " stream_lease_until = " + NOW + " + ?, gmt_modified = " + NOW
                            + " WHERE connection_hash = ? AND session_id = ? AND stream_closed_at IS NULL"
                            + " AND stream_gen = ?",
                    nextGen, STREAM_LEASE.toMillis(), connectionHash, sessionId, binding.streamGen());
            if (updated == 1) {
                return nextGen;
            }
        }
        SessionBinding current = requireBinding(connectionHash, sessionId);
        if (current.streamClosedAt() != null) {
            throw lastEventId != null ? replayExpired() : closedStream();
        }
        throw busyStream();
    }

    boolean isSessionWriterActive(String connectionHash, String sessionId, long generation) {
        return findActiveSessionBinding(connectionHash, sessionId, generation) != null;
    }

    SessionBinding findActiveSessionBinding(String connectionHash, String sessionId, long generation) {
        List<SessionBinding> rows = jdbc.query(
                "SELECT b.connection_hash, b.session_id, b.stream_gen, b.stream_lease_until, b.stream_closed_at,"
                        + " b.stream_floor_seq, b.last_emitted_id, b.adopt_turn_id, b.adopt_cursor,"
                        + " b.adopt_actions_json, b.prompt_rpc_id_json, b.prompt_turn_id, b.prompt_key,"
                        + " b.prompt_state, b.prompt_admitted_at, b.is_cancel_requested,"
                        + " b.prompt_error_code, b.prompt_error_status, b.prompt_error_message,"
                        + " b.prompt_error_event_id, b.prompt_answered_actions_json"
                        + " FROM ma_acp_session_binding b"
                        + " JOIN ma_acp_connection c ON c.connection_hash = b.connection_hash"
                        + " WHERE b.connection_hash = ? AND b.session_id = ? AND b.stream_gen = ?"
                        + " AND b.stream_closed_at IS NULL AND c.closed_at IS NULL AND c.expires_at > " + NOW,
                (row, index) -> mapBinding(row),
                connectionHash, sessionId, generation);
        return rows.isEmpty() ? null : rows.getFirst();
    }

    boolean renewSessionLease(String connectionHash, String sessionId, long generation) {
        if (jdbc.update("UPDATE ma_acp_connection SET expires_at = " + NOW + " + ?, gmt_modified = " + NOW
                        + " WHERE connection_hash = ? AND closed_at IS NULL AND expires_at > " + NOW,
                ACTIVE_TTL.toMillis(), connectionHash) != 1) {
            return false;
        }
        return jdbc.update("UPDATE ma_acp_session_binding SET stream_lease_until = " + NOW + " + ?,"
                        + " gmt_modified = " + NOW
                        + " WHERE connection_hash = ? AND session_id = ? AND stream_closed_at IS NULL"
                        + " AND stream_gen = ?",
                STREAM_LEASE.toMillis(), connectionHash, sessionId, generation) == 1;
    }

    void releaseSessionLease(String connectionHash, String sessionId, long generation) {
        jdbc.update("UPDATE ma_acp_session_binding SET stream_lease_until = NULL, gmt_modified = " + NOW
                        + " WHERE connection_hash = ? AND session_id = ? AND stream_gen = ?",
                connectionHash, sessionId, generation);
    }

    void closeSessionStream(String connectionHash, String sessionId, long generation) {
        jdbc.update("UPDATE ma_acp_session_binding SET stream_closed_at = COALESCE(stream_closed_at, " + NOW + "),"
                        + " stream_lease_until = NULL, gmt_modified = " + NOW
                        + " WHERE connection_hash = ? AND session_id = ? AND stream_gen = ?",
                connectionHash, sessionId, generation);
    }

    void closeSessionBinding(String connectionHash, String sessionId) {
        jdbc.update("UPDATE ma_acp_session_binding SET stream_closed_at = COALESCE(stream_closed_at, " + NOW + "),"
                        + " stream_lease_until = NULL, adopt_turn_id = NULL, gmt_modified = " + NOW
                        + " WHERE connection_hash = ? AND session_id = ?",
                connectionHash, sessionId);
        jdbc.update("DELETE FROM ma_acp_control_request WHERE connection_hash = ? AND stream_scope = 'SESSION'"
                        + " AND session_id = ?",
                connectionHash, sessionId);
    }

    void recordSessionEmittedId(String connectionHash, String sessionId, long generation, long emittedId) {
        jdbc.update("UPDATE ma_acp_session_binding SET last_emitted_id = CASE"
                        + " WHEN last_emitted_id < ? THEN ? ELSE last_emitted_id END,"
                        + " gmt_modified = " + NOW
                        + " WHERE connection_hash = ? AND session_id = ? AND stream_gen = ?",
                emittedId, emittedId, connectionHash, sessionId, generation);
    }

    void unbindUnattachedSession(String connectionHash, String sessionId) {
        jdbc.update("DELETE FROM ma_acp_session_binding"
                        + " WHERE connection_hash = ? AND session_id = ? AND stream_gen = 0",
                connectionHash, sessionId);
    }

    void requireSessionSpace(String connectionHash) {
        Integer count = jdbc.queryForObject("SELECT COUNT(*) FROM ma_acp_session_binding"
                        + " WHERE connection_hash = ? AND stream_closed_at IS NULL"
                        + " AND (stream_gen = 0"
                        + " OR (stream_lease_until IS NOT NULL AND stream_lease_until > " + NOW + ")"
                        + " OR prompt_state IN ('ADMITTING', 'TRACKING', 'ERROR') OR adopt_turn_id IS NOT NULL)",
                Integer.class, connectionHash);
        if (count != null && count >= MAX_SESSIONS) {
            throw new ManagedAgentException(429, "acp_session_limit", "The ACP connection has too many Sessions.");
        }
    }

    boolean bindSession(String connectionHash, String sessionId, long floorSeq, String adoptTurnId, long adoptCursor) {
        List<SessionBinding> existing = findBinding(connectionHash, sessionId);
        if (existing.isEmpty()) {
            requireSessionSpace(connectionHash);
            pruneDetachedIdleBindings(connectionHash);
            try {
                jdbc.update("INSERT INTO ma_acp_session_binding (connection_hash, session_id, stream_gen,"
                                + " stream_floor_seq, last_emitted_id, adopt_turn_id, adopt_cursor, prompt_state,"
                                + " gmt_create, gmt_modified) VALUES (?, ?, 0, ?, 0, ?, ?, 'IDLE', "
                                + NOW + ", " + NOW + ")",
                        connectionHash, sessionId, floorSeq, adoptTurnId, adoptCursor);
                if (!touchConnection(connectionHash)) {
                    unbindUnattachedSession(connectionHash, sessionId);
                    throw missingConnection();
                }
                return true;
            } catch (DuplicateKeyException race) {
                existing = findBinding(connectionHash, sessionId);
            }
        }
        SessionBinding current = existing.getFirst();
        if (current.streamClosedAt() != null) {
            requireSessionSpace(connectionHash);
            Long maxStaleId = jdbc.queryForObject("SELECT MAX(id) FROM ma_acp_control_request"
                            + " WHERE connection_hash = ? AND stream_scope = 'SESSION' AND session_id = ?",
                    Long.class, connectionHash, sessionId);
            boolean reopened = jdbc.update("UPDATE ma_acp_session_binding SET stream_gen = 0, stream_lease_until = NULL,"
                            + " stream_closed_at = NULL, stream_floor_seq = ?, last_emitted_id = 0,"
                            + " adopt_turn_id = ?, adopt_cursor = ?, adopt_actions_json = NULL,"
                            + " prompt_rpc_id_json = NULL, prompt_turn_id = NULL, prompt_key = NULL,"
                            + " prompt_state = 'IDLE', prompt_admitted_at = NULL, is_cancel_requested = 0,"
                            + " prompt_error_code = NULL, prompt_error_status = NULL, prompt_error_message = NULL,"
                            + " prompt_error_event_id = NULL, prompt_answered_actions_json = NULL,"
                            + " gmt_modified = " + NOW
                            + " WHERE connection_hash = ? AND session_id = ? AND stream_closed_at IS NOT NULL",
                    floorSeq, adoptTurnId, adoptCursor, connectionHash, sessionId) == 1;
            if (reopened && maxStaleId != null) {
                jdbc.update("DELETE FROM ma_acp_control_request WHERE connection_hash = ? AND stream_scope = 'SESSION'"
                                + " AND session_id = ? AND id <= ?",
                        connectionHash, sessionId, maxStaleId);
            }
            return reopened;
        }
        if (adoptTurnId != null && isDetachedIdle(current)) {
            requireSessionSpace(connectionHash);
        }
        return jdbc.update("UPDATE ma_acp_session_binding SET stream_floor_seq = CASE"
                        + " WHEN stream_floor_seq < ? THEN ? ELSE stream_floor_seq END,"
                        + " adopt_turn_id = ?, adopt_cursor = ?, adopt_actions_json = NULL,"
                        + " gmt_modified = " + NOW
                        + " WHERE connection_hash = ? AND session_id = ? AND stream_closed_at IS NULL"
                        + " AND prompt_state IN ('IDLE', 'DONE')",
                floorSeq, floorSeq, adoptTurnId, adoptCursor, connectionHash, sessionId) == 1;
    }

    SessionBinding requireBinding(String connectionHash, String sessionId) {
        List<SessionBinding> rows = findBinding(connectionHash, sessionId);
        if (rows.isEmpty()) {
            throw new ManagedAgentException(404, "session_not_found", "The Session was not found.");
        }
        return rows.getFirst();
    }

    List<SessionBinding> findBinding(String connectionHash, String sessionId) {
        return jdbc.query("SELECT connection_hash, session_id, stream_gen, stream_lease_until, stream_closed_at,"
                        + " stream_floor_seq, last_emitted_id, adopt_turn_id, adopt_cursor, adopt_actions_json,"
                        + " prompt_rpc_id_json, prompt_turn_id, prompt_key, prompt_state, prompt_admitted_at,"
                        + " is_cancel_requested, prompt_error_code, prompt_error_status, prompt_error_message,"
                        + " prompt_error_event_id, prompt_answered_actions_json"
                        + " FROM ma_acp_session_binding WHERE connection_hash = ? AND session_id = ?",
                (row, index) -> mapBinding(row),
                connectionHash, sessionId);
    }

    private SessionBinding mapBinding(ResultSet row) throws SQLException {
        return new SessionBinding(
                row.getString(1), row.getString(2), row.getLong(3),
                nullableLong(row.getObject(4)), nullableLong(row.getObject(5)), row.getLong(6), row.getLong(7),
                row.getString(8), row.getLong(9), row.getString(10), row.getString(11),
                row.getString(12), row.getString(13), row.getString(14), nullableLong(row.getObject(15)),
                row.getInt(16) == 1, row.getString(17), nullableInt(row.getObject(18)), row.getString(19),
                nullableLong(row.getObject(20)), row.getString(21));
    }

    SessionBinding requireOpenBinding(String connectionHash, String sessionId) {
        SessionBinding binding = requireBinding(connectionHash, sessionId);
        if (binding.streamClosedAt() != null) {
            throw closedStream();
        }
        return binding;
    }

    List<SessionBinding> listTrackingBindings(String connectionHash) {
        return jdbc.query("SELECT connection_hash, session_id, stream_gen, stream_lease_until, stream_closed_at,"
                        + " stream_floor_seq, last_emitted_id, adopt_turn_id, adopt_cursor, adopt_actions_json,"
                        + " prompt_rpc_id_json, prompt_turn_id, prompt_key, prompt_state, prompt_admitted_at,"
                        + " is_cancel_requested, prompt_error_code, prompt_error_status, prompt_error_message,"
                        + " prompt_error_event_id, prompt_answered_actions_json"
                        + " FROM ma_acp_session_binding WHERE connection_hash = ? AND stream_closed_at IS NULL"
                        + " AND prompt_state = 'TRACKING' AND prompt_turn_id IS NOT NULL ORDER BY id ASC",
                (row, index) -> mapBinding(row),
                connectionHash);
    }

    ControlReservation reserveControlPending(String connectionHash, String rpcIdJson, String method, String sessionId,
            String workspaceId, String cwdRelative) {
        return reservePending(connectionHash, rpcIdJson, SCOPE_CONTROL, method, sessionId,
                workspaceId, cwdRelative, null);
    }

    ControlReservation reserveAsyncControlPending(String connectionHash, String rpcIdJson, String method,
            String sessionId, Long deadlineAt) {
        return reservePending(connectionHash, rpcIdJson, SCOPE_CONTROL, method, sessionId, null, null, deadlineAt);
    }

    ControlReservation reserveSessionPending(String connectionHash, String rpcIdJson, String method, String sessionId) {
        return reservePending(connectionHash, rpcIdJson, SCOPE_SESSION, method, sessionId, null, null, null);
    }

    private ControlReservation reservePending(String connectionHash, String rpcIdJson, String streamScope,
            String method, String sessionId, String workspaceId, String cwdRelative, Long deadlineAt) {
        requireControlCapacity(connectionHash, rpcIdJson, streamScope, method, sessionId);
        String requestKey = controlRequestKey(connectionHash, rpcIdJson);
        try {
            jdbc.update("INSERT INTO ma_acp_control_request (connection_hash, request_key, rpc_id_json, stream_scope,"
                            + " method, session_id, workspace_id, cwd_relative, state, deadline_at,"
                            + " gmt_create, gmt_modified)"
                            + " VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, " + NOW + ", " + NOW + ")",
                    connectionHash, requestKey, rpcIdJson, streamScope, method, sessionId,
                    workspaceId, cwdRelative, deadlineAt);
        } catch (DuplicateKeyException duplicate) {
            throw new ManagedAgentException(409, "acp_request_pending",
                    "The ACP request is already pending or at capacity.");
        }
        Long id = jdbc.queryForObject("SELECT id FROM ma_acp_control_request"
                        + " WHERE connection_hash = ? AND request_key = ?",
                Long.class, connectionHash, requestKey);
        if (!touchConnection(connectionHash)) {
            jdbc.update("DELETE FROM ma_acp_control_request WHERE connection_hash = ? AND request_key = ?",
                    connectionHash, requestKey);
            throw missingConnection();
        }
        return new ControlReservation(id == null ? 0L : id, requestKey);
    }

    boolean attachAsyncControlRef(long id, String externalRef, Long deadlineAt) {
        return jdbc.update("UPDATE ma_acp_control_request SET external_ref = ?, deadline_at = ?,"
                        + " gmt_modified = " + NOW
                        + " WHERE id = ? AND state = 'PENDING'",
                externalRef, deadlineAt, id) == 1;
    }

    boolean touchControlRequest(long id) {
        return jdbc.update("UPDATE ma_acp_control_request SET gmt_modified = " + NOW
                        + " WHERE id = ? AND state = 'PENDING'",
                id) == 1;
    }

    boolean completeControlRequest(long id, String sessionId, String resultJson) {
        return jdbc.update("UPDATE ma_acp_control_request SET state = 'COMPLETED',"
                        + " session_id = COALESCE(?, session_id), result_json = ?, gmt_modified = " + NOW
                        + " WHERE id = ? AND state = 'PENDING'",
                sessionId, resultJson, id) == 1;
    }

    boolean failControlRequest(long id, int status, String code, String message) {
        return jdbc.update("UPDATE ma_acp_control_request SET state = 'FAILED', error_code = ?, error_status = ?,"
                        + " error_message = ?, gmt_modified = " + NOW + " WHERE id = ? AND state = 'PENDING'",
                code, status, truncate(message, 512), id) == 1;
    }

    Long assignControlRequestEventId(String connectionHash, long generation, long id) {
        return transaction.execute(status -> {
            List<long[]> connRows = jdbc.query(
                    "SELECT control_stream_gen, control_event_seq, control_last_emitted_id FROM ma_acp_connection"
                            + " WHERE connection_hash = ? AND closed_at IS NULL AND expires_at > " + NOW
                            + " FOR UPDATE",
                    (row, index) -> new long[] {row.getLong(1), row.getLong(2), row.getLong(3)},
                    connectionHash);
            if (connRows.isEmpty() || connRows.getFirst()[0] != generation) {
                return null;
            }
            List<Long> existingRows = jdbc.query(
                    "SELECT emitted_event_id FROM ma_acp_control_request"
                            + " WHERE id = ? AND connection_hash = ? AND stream_scope = 'CONTROL'",
                    (row, index) -> nullableLong(row.getObject(1)),
                    id, connectionHash);
            if (existingRows.isEmpty()) {
                return null;
            }
            if (existingRows.getFirst() != null) {
                return existingRows.getFirst();
            }
            long nextSeq = Math.max(connRows.getFirst()[1], connRows.getFirst()[2] / CONTROL_STRIDE) + 1L;
            long replyId = nextSeq * CONTROL_STRIDE + CONTROL_REPLY_SLOT;
            jdbc.update("UPDATE ma_acp_connection SET control_event_seq = ?, gmt_modified = " + NOW
                            + " WHERE connection_hash = ? AND control_stream_gen = ?",
                    nextSeq, connectionHash, generation);
            int updated = jdbc.update("UPDATE ma_acp_control_request SET emitted_event_id = ?,"
                            + " gmt_modified = " + NOW
                            + " WHERE id = ? AND connection_hash = ? AND stream_scope = 'CONTROL'"
                            + " AND emitted_event_id IS NULL",
                    replyId, id, connectionHash);
            if (updated != 1) {
                status.setRollbackOnly();
                return null;
            }
            return replyId;
        });
    }

    boolean assignSessionRequestEventId(String connectionHash, String sessionId, long generation,
            long id, long eventId) {
        try {
            return jdbc.update("UPDATE ma_acp_control_request SET emitted_event_id = ?, gmt_modified = " + NOW
                            + " WHERE id = ? AND connection_hash = ? AND stream_scope = 'SESSION' AND session_id = ?"
                            + " AND state IN ('COMPLETED', 'FAILED') AND emitted_event_id IS NULL"
                            + " AND EXISTS (SELECT 1 FROM ma_acp_session_binding b"
                            + " WHERE b.connection_hash = ? AND b.session_id = ? AND b.stream_gen = ?"
                            + " AND b.stream_closed_at IS NULL)",
                    eventId, id, connectionHash, sessionId, connectionHash, sessionId, generation) == 1;
        } catch (DuplicateKeyException duplicate) {
            return false;
        }
    }

    List<ControlRequest> listControlRequestsFrom(String connectionHash, long minRowId) {
        return jdbc.query("SELECT id, rpc_id_json, stream_scope, method, session_id,"
                        + " workspace_id, cwd_relative, state, result_json, error_code, error_status,"
                        + " error_message, emitted_event_id, external_ref, deadline_at, gmt_modified"
                        + " FROM ma_acp_control_request"
                        + " WHERE connection_hash = ? AND stream_scope = 'CONTROL' AND id >= ? ORDER BY id ASC",
                (row, index) -> mapControlRequest(row),
                connectionHash, minRowId);
    }

    List<ControlRequest> listControlRequestsForStream(String connectionHash, long cursorId) {
        return jdbc.query("SELECT id, rpc_id_json, stream_scope, method, session_id,"
                        + " workspace_id, cwd_relative, state, result_json, error_code, error_status,"
                        + " error_message, emitted_event_id, external_ref, deadline_at, gmt_modified"
                        + " FROM ma_acp_control_request"
                        + " WHERE connection_hash = ? AND stream_scope = 'CONTROL'"
                        + " AND (emitted_event_id IS NULL OR emitted_event_id > ?)"
                        + " ORDER BY CASE WHEN emitted_event_id IS NULL THEN 1 ELSE 0 END ASC,"
                        + " emitted_event_id ASC, id ASC",
                (row, index) -> mapControlRequest(row),
                connectionHash, cursorId);
    }

    List<ControlRequest> listSessionRequests(String connectionHash, String sessionId, long lastSentId) {
        return jdbc.query("SELECT id, rpc_id_json, stream_scope, method, session_id,"
                        + " workspace_id, cwd_relative, state, result_json, error_code, error_status,"
                        + " error_message, emitted_event_id, external_ref, deadline_at, gmt_modified"
                        + " FROM ma_acp_control_request"
                        + " WHERE connection_hash = ? AND stream_scope = 'SESSION' AND session_id = ?"
                        + " AND (state = 'PENDING' OR emitted_event_id IS NULL OR emitted_event_id > ?)"
                        + " ORDER BY id ASC",
                (row, index) -> mapControlRequest(row),
                connectionHash, sessionId, lastSentId);
    }

    private static ControlRequest mapControlRequest(ResultSet row) throws SQLException {
        return new ControlRequest(
                row.getLong(1), row.getString(2), row.getString(3), row.getString(4),
                row.getString(5), row.getString(6), row.getString(7), row.getString(8),
                row.getString(9), row.getString(10), nullableInt(row.getObject(11)), row.getString(12),
                nullableLong(row.getObject(13)), row.getString(14), nullableLong(row.getObject(15)),
                row.getLong(16));
    }

    String reservePrompt(String connectionHash, String sessionId, String rpcIdJson) {
        requireUniquePendingRpcId(connectionHash, rpcIdJson);
        String promptKey = UUID.randomUUID().toString();
        int updated = jdbc.update("UPDATE ma_acp_session_binding SET adopt_actions_json = NULL,"
                        + " prompt_rpc_id_json = ?, prompt_turn_id = NULL,"
                        + " prompt_key = ?, prompt_state = 'ADMITTING', prompt_admitted_at = " + NOW + ","
                        + " is_cancel_requested = 0,"
                        + " prompt_error_code = NULL, prompt_error_status = NULL, prompt_error_message = NULL,"
                        + " prompt_error_event_id = NULL, prompt_answered_actions_json = '[]', gmt_modified = " + NOW
                        + " WHERE connection_hash = ? AND session_id = ?"
                        + " AND stream_closed_at IS NULL"
                        + " AND prompt_state IN ('IDLE', 'DONE') AND adopt_turn_id IS NULL",
                rpcIdJson, promptKey, connectionHash, sessionId);
        if (updated != 1) {
            SessionBinding binding = requireBinding(connectionHash, sessionId);
            if (binding.streamClosedAt() != null) {
                throw closedStream();
            }
            throw new ManagedAgentException(409, "acp_busy", "The ACP stream already has a request in progress.");
        }
        touchConnection(connectionHash);
        return promptKey;
    }

    boolean requestAdmittingCancel(String connectionHash, String sessionId, String promptKey) {
        if (promptKey == null) {
            return false;
        }
        return jdbc.update("UPDATE ma_acp_session_binding SET is_cancel_requested = 1, gmt_modified = " + NOW
                        + " WHERE connection_hash = ? AND session_id = ? AND prompt_key = ?"
                        + " AND prompt_state = 'ADMITTING'",
                connectionHash, sessionId, promptKey) == 1;
    }

    TrackingResult markPromptTracking(String connectionHash, String sessionId, String promptKey, String turnId) {
        int updated = jdbc.update("UPDATE ma_acp_session_binding SET prompt_turn_id = ?, prompt_state = 'TRACKING',"
                        + " gmt_modified = " + NOW
                        + " WHERE connection_hash = ? AND session_id = ? AND prompt_key = ?"
                        + " AND prompt_state = 'ADMITTING'",
                turnId, connectionHash, sessionId, promptKey);
        if (updated != 1) {
            return TrackingResult.LOST;
        }
        List<SessionBinding> rows = findBinding(connectionHash, sessionId);
        if (!rows.isEmpty() && promptKey.equals(rows.getFirst().promptKey()) && rows.getFirst().cancelRequested()) {
            return TrackingResult.CANCEL_REQUESTED;
        }
        return TrackingResult.TRACKING;
    }

    void markPromptError(String connectionHash, String sessionId, String promptKey,
            int status, String code, String message) {
        jdbc.update("UPDATE ma_acp_session_binding SET prompt_state = 'ERROR', prompt_error_status = ?,"
                        + " prompt_error_code = ?, prompt_error_message = ?, prompt_error_event_id = NULL,"
                        + " gmt_modified = " + NOW
                        + " WHERE connection_hash = ? AND session_id = ? AND prompt_key = ?"
                        + " AND prompt_state = 'ADMITTING'",
                status, code, truncate(message, 512), connectionHash, sessionId, promptKey);
    }

    boolean completePromptError(String connectionHash, String sessionId, long generation,
            String promptKey, long errorEventId) {
        return jdbc.update("UPDATE ma_acp_session_binding SET prompt_state = 'DONE', prompt_error_event_id = ?,"
                        + " gmt_modified = " + NOW
                        + " WHERE connection_hash = ? AND session_id = ? AND stream_gen = ?"
                        + " AND prompt_key = ? AND prompt_state = 'ERROR'",
                errorEventId, connectionHash, sessionId, generation, promptKey) == 1;
    }

    void markPromptDone(String connectionHash, String sessionId, String promptKey) {
        jdbc.update("UPDATE ma_acp_session_binding SET prompt_state = 'DONE', gmt_modified = " + NOW
                        + " WHERE connection_hash = ? AND session_id = ? AND prompt_key = ?"
                        + " AND prompt_state IN ('TRACKING', 'ERROR', 'ADMITTING')",
                connectionHash, sessionId, promptKey);
    }

    List<String> getOrRegisterAdoptActions(String connectionHash, String sessionId, long generation,
            String promptKey, List<String> candidateActionIds) {
        if (promptKey == null) {
            return candidateActionIds;
        }
        List<String> bounded = candidateActionIds.size() <= MAX_PENDING_APPROVALS
                ? candidateActionIds : candidateActionIds.subList(0, MAX_PENDING_APPROVALS);
        if (!bounded.isEmpty()) {
            jdbc.update("UPDATE ma_acp_session_binding SET adopt_actions_json = ?, gmt_modified = " + NOW
                            + " WHERE connection_hash = ? AND session_id = ? AND stream_gen = ?"
                            + " AND prompt_key = ? AND prompt_state = 'TRACKING'"
                            + " AND adopt_actions_json IS NULL",
                    writeStringList(bounded), connectionHash, sessionId, generation, promptKey);
        }
        List<SessionBinding> rows = findBinding(connectionHash, sessionId);
        if (rows.isEmpty() || rows.getFirst().streamGen() != generation
                || !promptKey.equals(rows.getFirst().promptKey())) {
            return List.of();
        }
        String stored = rows.getFirst().adoptActionsJson();
        return stored == null ? bounded : readStringList(stored);
    }

    boolean tryRecordAnsweredAction(String connectionHash, String sessionId, String promptKey, String actionId) {
        for (int attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
            List<SessionBinding> rows = findBinding(connectionHash, sessionId);
            if (rows.isEmpty()) {
                return false;
            }
            SessionBinding binding = rows.getFirst();
            if (!"TRACKING".equals(binding.promptState()) || !promptKey.equals(binding.promptKey())) {
                return false;
            }
            String currentJson = binding.promptAnsweredActionsJson() == null
                    ? "[]" : binding.promptAnsweredActionsJson();
            List<String> answered = readStringList(currentJson);
            if (answered.contains(actionId)) {
                return false;
            }
            List<String> next = new ArrayList<>(answered);
            while (next.size() >= MAX_ANSWERED_ACTION_HISTORY) {
                next.removeFirst();
            }
            next.add(actionId);
            String nextJson = writeStringList(next);
            int updated = jdbc.update("UPDATE ma_acp_session_binding SET prompt_answered_actions_json = ?,"
                            + " gmt_modified = " + NOW
                            + " WHERE connection_hash = ? AND session_id = ? AND prompt_key = ?"
                            + " AND prompt_state = 'TRACKING'"
                            + " AND COALESCE(prompt_answered_actions_json, '[]') = ?",
                    nextJson, connectionHash, sessionId, promptKey, currentJson);
            if (updated == 1) {
                return true;
            }
        }
        throw new ManagedAgentException(409, "acp_approval_busy",
                "Concurrent ACP approval update in progress; retry.");
    }

    void removeAnsweredAction(String connectionHash, String sessionId, String promptKey, String actionId) {
        for (int attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
            List<SessionBinding> rows = findBinding(connectionHash, sessionId);
            if (rows.isEmpty()) {
                return;
            }
            SessionBinding binding = rows.getFirst();
            if (!promptKey.equals(binding.promptKey())) {
                return;
            }
            String currentJson = binding.promptAnsweredActionsJson() == null
                    ? "[]" : binding.promptAnsweredActionsJson();
            List<String> answered = readStringList(currentJson);
            if (!answered.remove(actionId)) {
                return;
            }
            int updated = jdbc.update("UPDATE ma_acp_session_binding SET prompt_answered_actions_json = ?,"
                            + " gmt_modified = " + NOW
                            + " WHERE connection_hash = ? AND session_id = ? AND prompt_key = ?"
                            + " AND COALESCE(prompt_answered_actions_json, '[]') = ?",
                    writeStringList(answered), connectionHash, sessionId, promptKey, currentJson);
            if (updated == 1) {
                return;
            }
        }
    }

    void sweepExpired() {
        long retentionMs = CLOSED_RETENTION.toMillis();
        for (int batch = 0; batch < MAX_SWEEP_BATCHES; batch++) {
            List<String> expired = jdbc.queryForList("SELECT connection_hash FROM ma_acp_connection"
                            + " WHERE expires_at <= " + NOW
                            + " OR (closed_at IS NOT NULL AND closed_at + ? <= " + NOW + ")"
                            + " ORDER BY id ASC LIMIT " + SWEEP_BATCH_SIZE,
                    String.class, retentionMs);
            if (expired.isEmpty()) {
                return;
            }
            int deletedCount = 0;
            for (String hash : expired) {
                int deleted = jdbc.update("DELETE FROM ma_acp_connection WHERE connection_hash = ?"
                                + " AND (expires_at <= " + NOW
                                + " OR (closed_at IS NOT NULL AND closed_at + ? <= " + NOW + "))",
                        hash, retentionMs);
                if (deleted == 1) {
                    deletedCount++;
                    jdbc.update("DELETE FROM ma_acp_control_request WHERE connection_hash = ?", hash);
                    jdbc.update("DELETE FROM ma_acp_session_binding WHERE connection_hash = ?", hash);
                }
            }
            if (expired.size() < SWEEP_BATCH_SIZE || deletedCount == 0) {
                return;
            }
        }
    }

    long databaseNowMillis() {
        Long now = jdbc.queryForObject("SELECT " + NOW, Long.class);
        return now == null ? 0L : now;
    }

    private boolean isDetachedIdle(SessionBinding binding) {
        if (binding.streamClosedAt() != null || binding.streamGen() == 0L || binding.adoptTurnId() != null) {
            return false;
        }
        if (!"IDLE".equals(binding.promptState()) && !"DONE".equals(binding.promptState())) {
            return false;
        }
        Long leaseUntil = binding.streamLeaseUntil();
        return leaseUntil == null || leaseUntil <= databaseNowMillis();
    }

    private void pruneDetachedIdleBindings(String connectionHash) {
        Integer total = jdbc.queryForObject("SELECT COUNT(*) FROM ma_acp_session_binding WHERE connection_hash = ?",
                Integer.class, connectionHash);
        if (total == null || total < MAX_RETAINED_BINDINGS) {
            return;
        }
        List<Long> detached = jdbc.queryForList(
                "SELECT id FROM ma_acp_session_binding WHERE connection_hash = ?"
                        + " AND (stream_closed_at IS NOT NULL OR (stream_gen > 0"
                        + " AND (stream_lease_until IS NULL OR stream_lease_until <= " + NOW + ")"
                        + " AND prompt_state IN ('IDLE', 'DONE') AND adopt_turn_id IS NULL))"
                        + " ORDER BY gmt_modified ASC LIMIT " + MAX_SESSIONS,
                Long.class, connectionHash);
        for (Long rowId : detached) {
            jdbc.update("DELETE FROM ma_acp_session_binding WHERE id = ?"
                            + " AND (stream_closed_at IS NOT NULL OR (stream_gen > 0"
                            + " AND (stream_lease_until IS NULL OR stream_lease_until <= " + NOW + ")"
                            + " AND prompt_state IN ('IDLE', 'DONE') AND adopt_turn_id IS NULL))",
                    rowId);
        }
    }

    private boolean claimAdoptionIfPending(SessionBinding binding) {
        if (binding.adoptTurnId() == null) {
            return false;
        }
        String promptKey = UUID.randomUUID().toString();
        return jdbc.update("UPDATE ma_acp_session_binding SET adopt_actions_json = NULL, prompt_rpc_id_json = NULL,"
                        + " prompt_turn_id = adopt_turn_id, prompt_key = ?, prompt_state = 'TRACKING',"
                        + " prompt_admitted_at = NULL, is_cancel_requested = 0,"
                        + " prompt_error_code = NULL, prompt_error_status = NULL,"
                        + " prompt_error_message = NULL, prompt_error_event_id = NULL,"
                        + " prompt_answered_actions_json = '[]', adopt_turn_id = NULL, gmt_modified = " + NOW
                        + " WHERE connection_hash = ? AND session_id = ? AND adopt_turn_id = ?"
                        + " AND prompt_state IN ('IDLE', 'DONE')",
                promptKey, binding.connectionHash(), binding.sessionId(), binding.adoptTurnId()) == 1;
    }

    private static String controlRequestKey(String connectionHash, String rpcIdJson) {
        return UUID.nameUUIDFromBytes((connectionHash + ":" + rpcIdJson).getBytes(StandardCharsets.UTF_8)).toString();
    }

    private void requireControlCapacity(String connectionHash, String rpcIdJson, String streamScope,
            String method, String sessionId) {
        requireUniquePendingRpcId(connectionHash, rpcIdJson);
        // Synchronous permission votes bypass pending gates; async control methods use their own bounded cap.
        if (SCOPE_SESSION.equals(streamScope)) {
            Integer pending = jdbc.queryForObject("SELECT COUNT(*) FROM ma_acp_control_request"
                            + " WHERE connection_hash = ? AND stream_scope = 'SESSION' AND session_id = ?"
                            + " AND state = 'PENDING'",
                    Integer.class, connectionHash, sessionId);
            if (pending != null && pending > 0) {
                throw new ManagedAgentException(409, "acp_busy", "The ACP stream already has a request in progress.");
            }
        } else if (ASYNC_CONTROL_METHODS.contains(method)) {
            Integer pendingAsync = jdbc.queryForObject("SELECT COUNT(*) FROM ma_acp_control_request"
                            + " WHERE connection_hash = ? AND stream_scope = 'CONTROL' AND state = 'PENDING'"
                            + " AND method IN ('_qwen/session/btw', '_qwen/session/recap', '_qwen/session/shell')",
                    Integer.class, connectionHash);
            if (pendingAsync != null && pendingAsync >= MAX_CONCURRENT_ASYNC_CONTROL) {
                throw new ManagedAgentException(409, "acp_busy", "The ACP stream already has a request in progress.");
            }
        } else if (!"session/permission".equals(method)) {
            Integer pending = jdbc.queryForObject("SELECT COUNT(*) FROM ma_acp_control_request"
                            + " WHERE connection_hash = ? AND stream_scope = 'CONTROL' AND state = 'PENDING'"
                            + " AND method NOT IN ('session/permission',"
                            + " '_qwen/session/btw', '_qwen/session/recap', '_qwen/session/shell')",
                    Integer.class, connectionHash);
            if (pending != null && pending > 0) {
                throw new ManagedAgentException(409, "acp_busy", "The ACP stream already has a request in progress.");
            }
        }
        Integer total = jdbc.queryForObject("SELECT COUNT(*) FROM ma_acp_control_request"
                        + " WHERE connection_hash = ?",
                Integer.class, connectionHash);
        if (total != null && total >= MAX_CONTROL_REQUESTS) {
            pruneDeliveredControlRequests(connectionHash);
            total = jdbc.queryForObject("SELECT COUNT(*) FROM ma_acp_control_request"
                            + " WHERE connection_hash = ?",
                    Integer.class, connectionHash);
            if (total != null && total >= MAX_CONTROL_REQUESTS) {
                throw new ManagedAgentException(409, "acp_request_pending",
                        "The ACP request is already pending or at capacity.");
            }
        }
    }

    private void pruneDeliveredControlRequests(String connectionHash) {
        List<Long> emittedRows = jdbc.queryForList(
                "SELECT control_last_emitted_id FROM ma_acp_connection WHERE connection_hash = ?",
                Long.class, connectionHash);
        if (!emittedRows.isEmpty() && emittedRows.getFirst() != null && emittedRows.getFirst() > 0L) {
            long maxDeliveredEventId = emittedRows.getFirst();
            List<Long> delivered = jdbc.queryForList(
                    "SELECT emitted_event_id FROM ma_acp_control_request WHERE connection_hash = ?"
                            + " AND stream_scope = 'CONTROL' AND state IN ('COMPLETED', 'FAILED')"
                            + " AND emitted_event_id IS NOT NULL AND emitted_event_id <= ?"
                            + " ORDER BY emitted_event_id DESC",
                    Long.class, connectionHash, maxDeliveredEventId);
            if (delivered.size() > CONTROL_RETAIN_DELIVERED) {
                long keepMinEventId = delivered.get(CONTROL_RETAIN_DELIVERED - 1);
                jdbc.update("DELETE FROM ma_acp_control_request WHERE connection_hash = ?"
                                + " AND stream_scope = 'CONTROL' AND state IN ('COMPLETED', 'FAILED')"
                                + " AND emitted_event_id IS NOT NULL AND emitted_event_id < ?",
                        connectionHash, keepMinEventId);
            }
        }
        List<Long> deliveredSession = jdbc.queryForList(
                "SELECT id FROM ma_acp_control_request WHERE connection_hash = ? AND stream_scope = 'SESSION'"
                        + " AND state IN ('COMPLETED', 'FAILED') AND emitted_event_id IS NOT NULL"
                        + " ORDER BY id DESC",
                Long.class, connectionHash);
        if (deliveredSession.size() > CONTROL_RETAIN_DELIVERED) {
            long keepMinId = deliveredSession.get(CONTROL_RETAIN_DELIVERED - 1);
            jdbc.update("DELETE FROM ma_acp_control_request WHERE connection_hash = ? AND stream_scope = 'SESSION'"
                            + " AND state IN ('COMPLETED', 'FAILED') AND emitted_event_id IS NOT NULL AND id < ?",
                    connectionHash, keepMinId);
        }
        jdbc.update("DELETE FROM ma_acp_control_request WHERE connection_hash = ? AND stream_scope = 'SESSION'"
                        + " AND state IN ('COMPLETED', 'FAILED')"
                        + " AND EXISTS (SELECT 1 FROM ma_acp_session_binding b"
                        + " WHERE b.connection_hash = ma_acp_control_request.connection_hash"
                        + " AND b.session_id = ma_acp_control_request.session_id"
                        + " AND b.stream_closed_at IS NOT NULL)",
                connectionHash);
    }

    private void requireUniquePendingRpcId(String connectionHash, String rpcIdJson) {
        Integer controlDup = jdbc.queryForObject("SELECT COUNT(*) FROM ma_acp_control_request"
                        + " WHERE connection_hash = ? AND state = 'PENDING' AND rpc_id_json = ?",
                Integer.class, connectionHash, rpcIdJson);
        Integer promptDup = jdbc.queryForObject("SELECT COUNT(*) FROM ma_acp_session_binding"
                        + " WHERE connection_hash = ? AND prompt_state IN ('ADMITTING', 'TRACKING', 'ERROR')"
                        + " AND prompt_rpc_id_json = ?",
                Integer.class, connectionHash, rpcIdJson);
        if ((controlDup != null && controlDup > 0) || (promptDup != null && promptDup > 0)) {
            throw new ManagedAgentException(409, "acp_request_pending",
                    "The ACP request is already pending or at capacity.");
        }
    }

    private static long maxControlEmittedId(Connection connection) {
        long bySeq = connection.controlEventSeq() == 0L ? 0L
                : connection.controlEventSeq() * CONTROL_STRIDE + CONTROL_REPLY_SLOT;
        return Math.max(connection.controlLastEmittedId(), bySeq);
    }

    private boolean touchConnection(String connectionHash) {
        return jdbc.update("UPDATE ma_acp_connection SET expires_at = " + NOW + " + ?, gmt_modified = " + NOW
                        + " WHERE connection_hash = ? AND closed_at IS NULL AND expires_at > " + NOW,
                ACTIVE_TTL.toMillis(), connectionHash) == 1;
    }

    private List<String> readStringList(String json) {
        try {
            List<String> parsed = mapper.readValue(json, STRING_LIST);
            return parsed == null ? new ArrayList<>() : new ArrayList<>(parsed);
        } catch (IOException ignored) {
            return new ArrayList<>();
        }
    }

    private String writeStringList(List<String> values) {
        try {
            return mapper.writeValueAsString(values);
        } catch (IOException error) {
            throw new IllegalStateException("Failed to serialize ACP answered actions.", error);
        }
    }

    private static Long nullableLong(Object value) {
        return value instanceof Number number ? number.longValue() : null;
    }

    private static Integer nullableInt(Object value) {
        return value instanceof Number number ? number.intValue() : null;
    }

    private static String truncate(String value, int maxLength) {
        if (value == null || value.length() <= maxLength) {
            return value;
        }
        return value.substring(0, maxLength);
    }
}
