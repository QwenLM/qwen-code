package com.alibaba.qwen.code.runtimebroker.persistence;

import com.alibaba.qwen.code.managedagent.contracts.telemetry.ToolExecutionPhaseDiagnostics;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ToolPhaseTimings;
import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeToolMeasurements;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.ToolHoldRow;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.alibaba.qwen.code.runtimebroker.transport.ManagedHoldFamily;

import javax.sql.DataSource;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Collection;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;

import static com.alibaba.qwen.code.runtimebroker.persistence.ToolExecutionRows.fromJson;
import static com.alibaba.qwen.code.runtimebroker.persistence.ToolExecutionRows.insertExecution;
import static com.alibaba.qwen.code.runtimebroker.persistence.ToolExecutionRows.mapExecution;
import static com.alibaba.qwen.code.runtimebroker.persistence.ToolExecutionRows.requireCandidate;
import static com.alibaba.qwen.code.runtimebroker.persistence.ToolExecutionRows.requireReplacement;
import static com.alibaba.qwen.code.runtimebroker.persistence.ToolExecutionRows.selectByExecutionId;
import static com.alibaba.qwen.code.runtimebroker.persistence.ToolExecutionRows.selectByExecutionIdWithClassForUpdate;
import static com.alibaba.qwen.code.runtimebroker.persistence.ToolExecutionRows.selectByIdempotencyKey;
import static com.alibaba.qwen.code.runtimebroker.persistence.ToolExecutionRows.updateExecution;
import static com.alibaba.qwen.code.runtimebroker.persistence.ToolExecutionRows.updateExecutionIfVersion;

/** JDBC ledger for idempotent Tool executions. */
public final class JdbcToolExecutionRepository
        implements ToolExecutionRepository {
    static final String EXECUTION_COLUMNS = String.join(", ",
            "execution_call_id", "idempotency_key",
            "binding_id", "runtime_generation", "harness_session_id",
            "runtime_session_id", "turn_id",
            "tool_call_id", "request_digest", "reference_json",
            "execution_state", "execution_status", "result_json",
            "last_sequence", "is_cancel_requested", "dispatch_owner",
            "dispatch_lease_until", "dispatch_generation", "record_version",
            "settled_at", "abandoned_at", "loss_evidence_id",
            "authorized_dispatch_generation", "authorized_binding_version");
    private final DataSource dataSource;
    private final JdbcToolExecutionHolds holds;
    private final JdbcToolExecutionPhaseTimings phaseTimings;

    public JdbcToolExecutionRepository(DataSource dataSource) {
        this(dataSource, null, true);
    }

    public JdbcToolExecutionRepository(
            DataSource dataSource, JdbcRuntimeBindingRepository csiBindings) {
        this(dataSource, csiBindings, true);
    }

    public JdbcToolExecutionRepository(DataSource dataSource,
            JdbcRuntimeBindingRepository csiBindings, boolean phaseTimingsPersistenceEnabled) {
        this.dataSource = JdbcRepositorySupport.requireDataSource(dataSource);
        this.holds = new JdbcToolExecutionHolds(this.dataSource);
        this.phaseTimings = new JdbcToolExecutionPhaseTimings(this.dataSource, phaseTimingsPersistenceEnabled);
    }

    static void abandonByBinding(Connection connection, RuntimeBindingRecord binding)
            throws SQLException {
        List<ToolExecutionRecord> batch = new ArrayList<>();
        String sql = "SELECT " + EXECUTION_COLUMNS + " FROM ma_tool_execution "
                + "WHERE binding_id = ? AND runtime_generation = ? "
                + "AND execution_state NOT IN ('SETTLED', 'ABANDONED') "
                + "ORDER BY execution_call_id LIMIT 100 FOR UPDATE";
        try (PreparedStatement statement = connection.prepareStatement(sql)) {
            JdbcRepositorySupport.setIdentity(statement, 1, binding.getBindingId());
            statement.setLong(2, binding.getGeneration());
            try (ResultSet result = statement.executeQuery()) {
                while (result.next()) {
                    ToolExecutionRecord record = mapExecution(result);
                    if (record.getBindingId().equals(binding.getBindingId())) {
                        batch.add(record);
                    }
                }
            }
        }
        Instant now = JdbcRepositorySupport.databaseNow(connection);
        for (ToolExecutionRecord record : batch) {
            updateExecution(connection, record.abandon(binding, now)
                    .withVersion(record.getVersion() + 1));
        }
    }

    static boolean hasActiveByBinding(Connection connection, String bindingId,
            long generation) throws SQLException {
        String sql = "SELECT binding_id FROM ma_tool_execution "
                + "WHERE binding_id = ? AND runtime_generation = ? "
                + "AND execution_state NOT IN ('SETTLED', 'ABANDONED')";
        try (PreparedStatement statement = connection.prepareStatement(sql)) {
            JdbcRepositorySupport.setIdentity(statement, 1, bindingId);
            statement.setLong(2, generation);
            try (ResultSet result = statement.executeQuery()) {
                while (result.next()) {
                    if (bindingId.equals(result.getString("binding_id"))) {
                        return true;
                    }
                }
            }
        }
        return false;
    }

    public static List<ToolExecutionRecord> findHarnessExecutions(Connection connection,
            String tenantId, String harnessSessionId) throws SQLException {
        List<ToolExecutionRecord> result = new ArrayList<>();
        try (PreparedStatement statement =
                connection.prepareStatement(
                        "SELECT " + ManagedSchemaProjection.TOOL_EXECUTION.columns("e") + ", b.isolation_class, b.isolation_key, "
                                + JdbcRuntimeBindingRepository.REQUEST_COLUMNS_AS_B
                                + " FROM ma_tool_execution e JOIN ma_runtime_binding b ON b.binding_id = e.binding_id WHERE b.tenant_id = ? AND e.harness_session_id = ? ORDER BY e.execution_call_id FOR UPDATE")) {
            JdbcRepositorySupport.setIdentity(statement, 1, tenantId);
            JdbcRepositorySupport.setIdentity(statement, 2, harnessSessionId);
            try (ResultSet rows = statement.executeQuery()) {
                while (rows.next()) {
                    ToolExecutionRecord record = mapExecution(rows);
                    if (!harnessSessionId.equals(record.getHarnessSessionId())
                            || !("session".equals(rows.getString("isolation_class"))
                                            && harnessSessionId.equals(rows.getString("isolation_key"))
                                    || JdbcRuntimeBindingRepository.sharesRuntimeSessions(rows, "b_"))) {
                        throw new RuntimeBrokerException(
                                409,
                                "workspace_close_identity_unverified",
                                "Execution scope differs",
                                false);
                    }
                    result.add(record);
                }
            }
        }
        return List.copyOf(result);
    }

    @Override
    public ToolExecutionRecord findOrCreate(ToolExecutionRecord candidate) {
        requireCandidate(candidate);
        ToolExecutionRecord existing = findByIdempotencyKey(
                candidate.getIdempotencyKey());
        if (existing != null) {
            return existing;
        }
        try {
            return JdbcRepositorySupport.transaction(dataSource,
                    connection -> {
                        insertExecution(connection, candidate);
                        return candidate;
                    });
        } catch (IllegalStateException failure) {
            if (!JdbcRepositorySupport.isConstraintViolation(failure)) {
                throw failure;
            }
            ToolExecutionRecord winner = findByIdempotencyKey(
                    candidate.getIdempotencyKey());
            if (winner != null) {
                return winner;
            }
            ToolExecutionRecord duplicateId = findByExecutionCallId(
                    candidate.getExecutionCallId());
            if (duplicateId != null) {
                throw new IllegalArgumentException(
                        "executionCallId already belongs to another request",
                        failure);
            }
            throw failure;
        }
    }

    public static ToolExecutionRecord settleBackgroundProcessOnConnection(
            Connection connection,
            String processExecutionCallId,
            Map<String, Object> result) throws SQLException {
        ToolExecutionRecord current = selectByExecutionId(connection, processExecutionCallId, true);
        if (current == null || current.isTerminal()
                || current.getState() != ToolExecutionRecord.State.PREPARED) {
            return current;
        }
        Instant now = JdbcRepositorySupport.databaseNow(connection);
        ToolExecutionRecord settled = current.withResult(result, current.getLastSequence(), now)
                .withVersion(current.getVersion() + 1);
        updateExecution(connection, settled);
        return settled;
    }

    @Override
    public ToolExecutionRecord findByExecutionCallId(String executionCallId) {
        String id = BrokerValues.requireId(executionCallId,
                "executionCallId");
        return JdbcRepositorySupport.read(dataSource, connection ->
                selectByExecutionId(connection, id, false));
    }

    @Override
    public ToolExecutionRecord findByIdempotencyKey(String idempotencyKey) {
        String key;
        try {
            key = BrokerValues.requireExecutionIdempotencyKey(idempotencyKey);
        } catch (IllegalArgumentException malformed) {
            // A malformed key can never equal a stored well-formed key; treat
            // the read-only lookup as a miss. Both admission paths check the candidate before insertion.
            return null;
        }
        return JdbcRepositorySupport.read(dataSource,
                connection -> selectByIdempotencyKey(connection, key));
    }

    public boolean usesDataSource(DataSource source) {
        return dataSource == source;
    }

    public ToolExecutionRecord findByExecutionCallIdForUpdate(Connection connection,
            String executionCallId) throws SQLException {
        if (connection == null || connection.getAutoCommit()) {
            throw new IllegalArgumentException("An active transaction is required");
        }
        return selectByExecutionId(connection,
                BrokerValues.requireId(executionCallId, "executionCallId"), true);
    }

    @Override
    public ToolExecutionRecord compareAndSet(ToolExecutionRecord expected,
            ToolExecutionRecord replacement, String owner,
            long dispatchGeneration) {
        requireReplacement(expected, replacement);
        return JdbcRepositorySupport.transaction(
                dataSource,
                connection -> compareAndSet(
                        connection, expected, replacement, owner, dispatchGeneration, false));
    }

    static ToolExecutionRecord authorizeDispatch(Connection connection, ToolExecutionRecord expected,
            String owner, long dispatchGeneration, long bindingVersion) throws SQLException {
        return compareAndSet(connection, expected, expected.authorizeDispatch(bindingVersion),
                owner, dispatchGeneration, true);
    }

    private static ToolExecutionRecord compareAndSet(Connection connection, ToolExecutionRecord expected,
            ToolExecutionRecord replacement, String owner, long dispatchGeneration,
            boolean authorizing) throws SQLException {
        requireReplacement(expected, replacement);
        if (!authorizing && !expected.sameAuthorization(replacement)) {
            throw new IllegalArgumentException("replacement must preserve dispatch authorization");
        }
        ToolExecutionRecord current = selectByExecutionId(connection,
                expected.getExecutionCallId(), authorizing);
        if (current == null || !current.sameIdentity(expected)
                || !current.sameAuthorization(expected)
                || authorizing && (current.getState() != ToolExecutionRecord.State.DISPATCHING
                        || current.isCancelRequested()
                        || current.getAuthorizedDispatchGeneration() != null)
                || current.getVersion() != expected.getVersion()
                || current.isTerminal()
                || current.getState()
                        == ToolExecutionRecord.State.UNKNOWN
                || !current.sameDispatch(expected)
                || !current.hasLiveDispatchAt(
                        JdbcRepositorySupport.databaseNowPrecise(
                                connection))
                || !current.getDispatchOwner().equals(owner)
                || current.getDispatchGeneration()
                        != dispatchGeneration) {
            return null;
        }
        ToolExecutionRecord.State nextState = replacement.getState();
        if (nextState == ToolExecutionRecord.State.ABANDONED
                || nextState == ToolExecutionRecord.State.PREPARED
                || nextState == ToolExecutionRecord.State.DISPATCHING
                        && current.getState()
                                != ToolExecutionRecord.State.DISPATCHING) {
            throw new IllegalArgumentException(
                    "execution state must not move backwards");
        }
        if (current.isCancelRequested()
                && !replacement.isCancelRequested()) {
            throw new IllegalArgumentException(
                    "replacement must not drop a cancellation request");
        }
        ToolExecutionRecord updated = replacement.withVersion(
                expected.getVersion() + 1);
        if (authorizing) {
            updateExecution(connection, updated);
            return updated;
        }
        return updateExecutionIfVersion(connection, updated, expected.getVersion()) ? updated : null;
    }

    @Override
    public ToolExecutionRecord claimDispatch(String executionCallId,
            String owner, Duration leaseDuration) {
        return claimValidatedDispatch(executionCallId, owner, leaseDuration, null);
    }

    @Override
    public ToolExecutionRecord claimValidatedDispatch(String executionCallId, String owner,
            Duration leaseDuration, com.alibaba.qwen.code.runtimebroker.VerifiedDispatchPayload payload) {
        String id = BrokerValues.requireId(executionCallId,
                "executionCallId");
        String ownerId = BrokerValues.requireId(owner, "owner");
        Duration duration = JdbcRepositorySupport.requireDuration(
                leaseDuration);
        return JdbcRepositorySupport.transaction(
                dataSource,
                connection -> {
                    ToolExecutionRecord hint = selectByExecutionId(connection, id, false);
                    if (hint == null) {
                        return null;
                    }
                    if (payload != null && !payload.digest().equals(hint.getRequestDigest())) {
                        throw new IllegalArgumentException("Tool execution digest changed");
                    }
                    // The shared-slot fence admits new dispatches only. A
                    // payload-less claim is lifecycle maintenance (takeover,
                    // renewal re-claim, cancel dispatch, non-shared profiles)
                    // of an already-admitted execution; judging it as a writer
                    // would strand it behind any in-flight shared read.
                    if (payload != null) {
                        boolean verifiedRead = payload.readOnly();
                        if (!claimSharedExternalSlot(connection, hint, verifiedRead)) {
                            return null;
                        }
                    }
                    ToolExecutionRecord current;
                    String storedClass = null;
                    if (payload != null) {
                        var locked = selectByExecutionIdWithClassForUpdate(connection, id);
                        if (locked == null) {
                            return null;
                        }
                        current = locked.record();
                        if (current.isTerminal()
                                || current.getState() == ToolExecutionRecord.State.UNKNOWN) {
                            return null;
                        }
                        storedClass = locked.sharedDispatchClass();
                        if (storedClass != null
                                && (!"READ".equals(storedClass)
                                        || !payload.readOnly())) {
                            throw new IllegalStateException(
                                    "Tool execution classification changed");
                        }
                    } else {
                        current = selectByExecutionId(connection, id, true);
                        if (current == null
                                || current.isTerminal()
                                || current.getState() == ToolExecutionRecord.State.UNKNOWN) {
                            return null;
                        }
                    }
                    Instant now = JdbcRepositorySupport.databaseNowPrecise(connection);
                    if (ownerId.equals(current.getDispatchOwner())
                            && current.getDispatchLeaseUntil().isAfter(now)) {
                        return current;
                    }
                    if (current.getDispatchOwner() != null
                            && current.getDispatchLeaseUntil().isAfter(now)) {
                        return null;
                    }
                    if (current.getState() == ToolExecutionRecord.State.EXECUTING
                            || current.getState() == ToolExecutionRecord.State.CANCEL_REQUESTED) {
                        ToolExecutionRecord unknown =
                                current.withUnknown().withVersion(current.getVersion() + 1);
                        updateExecution(connection, unknown);
                        return null;
                    }
                    if (payload != null
                            && !payload.digest().equals(current.getRequestDigest())) {
                        throw new IllegalStateException(
                                "Tool execution digest changed");
                    }
                    if (payload != null && payload.readOnly() && storedClass == null) {
                        try (var classify = connection.prepareStatement(
                                "UPDATE ma_tool_execution"
                                        + " SET shared_dispatch_class = 'READ'"
                                        + " WHERE execution_call_id = ?"
                                        + " AND shared_dispatch_class IS NULL")) {
                            JdbcRepositorySupport.setIdentity(
                                    classify, 1, id);
                            if (classify.executeUpdate() != 1) {
                                throw new SQLException(
                                        "Tool execution classification update failed");
                            }
                        }
                    }
                    ToolExecutionRecord claimed =
                            current.withDispatch(
                                            ownerId,
                                            JdbcRepositorySupport.leaseUntil(now, duration),
                                            current.getDispatchGeneration() + 1,
                                            ToolExecutionRecord.State.DISPATCHING)
                                    .withVersion(current.getVersion() + 1);
                    updateExecution(connection, claimed);
                    return claimed;
                });
    }

    private static boolean claimSharedExternalSlot(Connection connection,
            ToolExecutionRecord candidate, boolean sharedRead) throws SQLException {
        try (var binding = connection.prepareStatement(
                "SELECT provisioner_kind, isolation_class, runtime_generation"
                        + " FROM ma_runtime_binding WHERE binding_id = ? FOR UPDATE")) {
            JdbcRepositorySupport.setIdentity(
                    binding, 1, candidate.getBindingId());
            try (var row = binding.executeQuery()) {
                if (!row.next()
                        || !"external-workspace".equals(
                                row.getString("provisioner_kind"))
                        || !"workspace".equals(
                                row.getString("isolation_class"))) {
                    return true;
                }
                if (row.getLong("runtime_generation")
                        != candidate.getRuntimeGeneration()) {
                    return false;
                }
            }
        }
        try (var active = connection.prepareStatement(
                "SELECT execution_call_id FROM ma_tool_execution"
                        + " WHERE binding_id = ? AND runtime_generation = ?"
                        + " AND execution_call_id <> ?"
                        + " AND execution_state NOT IN"
                        + " ('PREPARED', 'SETTLED', 'ABANDONED')"
                        + (sharedRead
                                ? " AND (shared_dispatch_class IS NULL"
                                        + " OR shared_dispatch_class <> 'READ'"
                                        + " OR execution_state = 'UNKNOWN')"
                                : "")
                        + " LIMIT 1 FOR UPDATE")) {
            JdbcRepositorySupport.setIdentity(
                    active, 1, candidate.getBindingId());
            active.setLong(2, candidate.getRuntimeGeneration());
            JdbcRepositorySupport.setIdentity(
                    active, 3, candidate.getExecutionCallId());
            try (var rows = active.executeQuery()) {
                return !rows.next();
            }
        }
    }

    @Override
    public ToolExecutionRecord renewDispatch(String executionCallId,
            String owner, long dispatchGeneration, Duration leaseDuration) {
        String id = BrokerValues.requireId(executionCallId, "executionCallId");
        String ownerId = BrokerValues.requireId(owner, "owner");
        Duration duration = JdbcRepositorySupport.requireDuration(leaseDuration);
        return JdbcRepositorySupport.transaction(
                dataSource,
                connection -> {
                    Instant now = JdbcRepositorySupport.databaseNowPrecise(connection);
                    Instant leaseUntil = JdbcRepositorySupport.leaseUntil(now, duration);
                    try (PreparedStatement statement = connection.prepareStatement(
                            "UPDATE ma_tool_execution SET dispatch_lease_until = ?,"
                                    + " record_version = record_version + 1"
                                    + " WHERE execution_call_id = ? AND dispatch_owner = ?"
                                    + " AND dispatch_generation = ?"
                                    + " AND execution_state NOT IN ('SETTLED', 'ABANDONED', 'UNKNOWN')"
                                    + " AND dispatch_lease_until > ?")) {
                        JdbcRepositorySupport.setInstant(statement, 1, leaseUntil);
                        JdbcRepositorySupport.setIdentity(statement, 2, id);
                        JdbcRepositorySupport.setIdentity(statement, 3, ownerId);
                        statement.setLong(4, dispatchGeneration);
                        JdbcRepositorySupport.setInstant(statement, 5, now);
                        if (statement.executeUpdate() != 1) {
                            return null;
                        }
                    }
                    return selectByExecutionId(connection, id, false);
                });
    }

    @Override
    public ToolExecutionRecord requestCancel(String executionCallId,
            long expectedVersion) {
        String id = BrokerValues.requireId(executionCallId, "executionCallId");
        return JdbcRepositorySupport.transaction(
                dataSource,
                connection -> {
                    ToolExecutionRecord current = selectByExecutionId(connection, id, false);
                    if (current == null
                            || current.isTerminal()
                            || current.getVersion() != expectedVersion) {
                        return null;
                    }
                    if (current.isCancelRequested()) {
                        return current;
                    }
                    ToolExecutionRecord requested =
                            current.withState(
                                    current.getState() == ToolExecutionRecord.State.EXECUTING
                                            ? ToolExecutionRecord.State.CANCEL_REQUESTED
                                            : current.getState(),
                                    true);
                    if (current.getState() == ToolExecutionRecord.State.PREPARED) {
                        requested =
                                requested.withResult(
                                        current.cancellationBeforeDispatch(),
                                        current.getLastSequence(),
                                        JdbcRepositorySupport.databaseNow(connection));
                    }
                    ToolExecutionRecord updated = requested.withVersion(current.getVersion() + 1);
                    return updateExecutionIfVersion(connection, updated, expectedVersion) ? updated : null;
                });
    }

    @Override
    public ToolExecutionRecord settlePrepared(ToolExecutionRecord expected,
            Map<String, Object> result, Instant settlementTime) {
        if (expected == null || result == null || settlementTime == null) {
            throw new IllegalArgumentException(
                    "expected, result and time are required");
        }
        return JdbcRepositorySupport.transaction(
                dataSource,
                connection -> {
                    ToolExecutionRecord current =
                            selectByExecutionId(connection, expected.getExecutionCallId(), false);
                    if (current == null
                            || !current.sameIdentity(expected)
                            || current.getVersion() != expected.getVersion()
                            || current.isTerminal()
                            || current.getState() != ToolExecutionRecord.State.PREPARED) {
                        return null;
                    }
                    ToolExecutionRecord settled =
                            current.withResult(result, current.getLastSequence(), settlementTime)
                                    .withVersion(current.getVersion() + 1);
                    return updateExecutionIfVersion(connection, settled, expected.getVersion()) ? settled : null;
                });
    }

    @Override
    public ToolExecutionRecord resolveUnknown(ToolExecutionRecord expected,
            Map<String, Object> resolutionResult, Instant resolutionTime) {
        return JdbcToolExecutionObservations.resolve(dataSource, expected, resolutionResult, resolutionTime, true);
    }

    @Override
    public ToolExecutionRecord attachMeasurements(
            ToolExecutionRecord expected, RuntimeToolMeasurements.Metadata metadata) {
        return JdbcToolExecutionObservations.attachMeasurements(dataSource, expected, metadata);
    }

    @Override
    public ToolExecutionRecord resolveUnsettled(ToolExecutionRecord expected,
            Map<String, Object> resolutionResult, Instant resolutionTime) {
        return JdbcToolExecutionObservations.resolve(dataSource, expected, resolutionResult, resolutionTime, false);
    }

    @Override
    public ToolExecutionRecord abandonFenced(ToolExecutionRecord expected, String evidenceId, Instant time) {
        return JdbcToolExecutionObservations.abandonFenced(dataSource, expected, evidenceId, time);
    }

    private static String scanCursor(RuntimeSessionRecord session, String afterExecutionCallId, int limit) {
        if (session == null || limit < 1 || limit > 100) {
            throw new IllegalArgumentException("session and limit in [1, 100] are required");
        }
        return afterExecutionCallId == null ? ""
                : BrokerValues.requireId(afterExecutionCallId, "cursor");
    }

    @Override
    public List<ToolExecutionRecord> findUnsettled(RuntimeSessionRecord session,
            String afterExecutionCallId, int limit) {
        String after = scanCursor(session, afterExecutionCallId, limit);
        return JdbcRepositorySupport.read(
                dataSource,
                connection -> {
                    String sql =
                            "SELECT "
                                    + EXECUTION_COLUMNS
                                    + " FROM ma_tool_execution WHERE binding_id = ? AND"
                                    + " runtime_generation = ? AND runtime_session_id = ? AND"
                                    + " harness_session_id = ? AND execution_call_id > ? AND"
                                    + " execution_state IN ('EXECUTING', 'CANCEL_REQUESTED',"
                                    + " 'UNKNOWN') ORDER BY execution_call_id LIMIT ?";
                    try (PreparedStatement statement = connection.prepareStatement(sql)) {
                        JdbcRepositorySupport.setIdentity(statement, 1, session.getBindingId());
                        statement.setLong(2, session.getRuntimeGeneration());
                        JdbcRepositorySupport.setIdentity(
                                statement, 3, session.getRuntimeSessionId());
                        JdbcRepositorySupport.setIdentity(
                                statement, 4, session.getSession().getHarnessSessionId());
                        JdbcRepositorySupport.setIdentity(statement, 5, after);
                        statement.setInt(6, limit);
                        List<ToolExecutionRecord> records = new ArrayList<>();
                        try (ResultSet result = statement.executeQuery()) {
                            while (result.next()) {
                                ToolExecutionRecord record = mapExecution(result);
                                if (!record.belongsTo(session)) {
                                    throw new IllegalStateException(
                                            "Execution scan ownership differs");
                                }
                                records.add(record);
                            }
                        }
                        return List.copyOf(records);
                    }
                });
    }

    @Override
    public List<ToolExecutionRecord> findBackgroundProcesses(
            RuntimeSessionRecord session, String afterExecutionCallId, int limit) {
        String after = scanCursor(session, afterExecutionCallId, limit);
        return JdbcRepositorySupport.read(
                dataSource,
                connection -> {
                    List<ToolExecutionRecord> matches = new ArrayList<>();
                    String cursor = after;
                    // The dispatch mode lives in the reference payload, so SQL
                    // pages the ownership-and-state window and the filter runs row
                    // by row; the scan stops as soon as a page of matches is full
                    // or the window is exhausted, keeping "short page means done".
                    for (; ; ) {
                        String sql =
                                "SELECT "
                                        + EXECUTION_COLUMNS
                                        + " FROM ma_tool_execution WHERE binding_id = ? AND"
                                        + " runtime_generation = ? AND runtime_session_id = ? AND"
                                        + " harness_session_id = ? AND execution_call_id > ?"
                                        + " AND execution_state NOT IN ('SETTLED', 'ABANDONED')"
                                        + " ORDER BY execution_call_id LIMIT ?";
                        List<ToolExecutionRecord> batch = new ArrayList<>();
                        try (PreparedStatement statement = connection.prepareStatement(sql)) {
                            JdbcRepositorySupport.setIdentity(statement, 1, session.getBindingId());
                            statement.setLong(2, session.getRuntimeGeneration());
                            JdbcRepositorySupport.setIdentity(
                                    statement, 3, session.getRuntimeSessionId());
                            JdbcRepositorySupport.setIdentity(
                                    statement, 4, session.getSession().getHarnessSessionId());
                            JdbcRepositorySupport.setIdentity(statement, 5, cursor);
                            statement.setInt(6, limit);
                            try (ResultSet result = statement.executeQuery()) {
                                while (result.next()) {
                                    ToolExecutionRecord record = mapExecution(result);
                                    if (!record.belongsTo(session)) {
                                        throw new IllegalStateException(
                                                "Execution scan ownership differs");
                                    }
                                    batch.add(record);
                                }
                            }
                        }
                        if (batch.isEmpty()) {
                            return List.copyOf(matches);
                        }
                        for (ToolExecutionRecord record : batch) {
                            if (ManagedHoldFamily.of(record) != null) {
                                matches.add(record);
                                if (matches.size() == limit) {
                                    return List.copyOf(matches);
                                }
                            }
                        }
                        if (batch.size() < limit) {
                            return List.copyOf(matches);
                        }
                        cursor = batch.get(batch.size() - 1).getExecutionCallId();
                    }
                });
    }

    @Override
    public List<ToolHoldRow> findHoldRowsByHarnessSession(
            String harnessSessionId, String afterExecutionCallId, int limit) {
        return holds.findActiveToolHolds(harnessSessionId, afterExecutionCallId, limit);
    }

    @Override
    public List<ToolExecutionRecord> findByBinding(String bindingId,
            long runtimeGeneration, String afterExecutionCallId, int limit) {
        String id = BrokerValues.requireBindingId(bindingId, "bindingId");
        if (runtimeGeneration <= 0 || limit < 1 || limit > 100) {
            throw new IllegalArgumentException(
                    "positive runtimeGeneration and limit in [1, 100] are required");
        }
        String after = afterExecutionCallId == null ? ""
                : BrokerValues.requireWellFormed(
                        BrokerValues.requireId(afterExecutionCallId, "cursor"), "cursor");
        return JdbcRepositorySupport.read(
                dataSource,
                connection -> {
                    String sql =
                            "SELECT "
                                    + EXECUTION_COLUMNS
                                    + " FROM ma_tool_execution "
                                    + "WHERE binding_id = ? AND runtime_generation = ? "
                                    + "AND execution_call_id > ? "
                                    + "ORDER BY execution_call_id LIMIT ?";
                    try (PreparedStatement statement = connection.prepareStatement(sql)) {
                        JdbcRepositorySupport.setIdentity(statement, 1, id);
                        statement.setLong(2, runtimeGeneration);
                        JdbcRepositorySupport.setIdentity(statement, 3, after);
                        statement.setInt(4, limit);
                        List<ToolExecutionRecord> records = new ArrayList<>();
                        try (ResultSet result = statement.executeQuery()) {
                            while (result.next()) {
                                ToolExecutionRecord record = mapExecution(result);
                                BrokerValues.requireWellFormed(
                                        record.getExecutionCallId(), "executionCallId");
                                if (!id.equals(record.getBindingId())
                                        || runtimeGeneration != record.getRuntimeGeneration()) {
                                    throw new IllegalStateException(
                                            "Execution inventory ownership differs");
                                }
                                records.add(record);
                            }
                        }
                        return List.copyOf(records);
                    }
                });
    }

    @Override
    public boolean hasActiveByBinding(String bindingId,
            long runtimeGeneration) {
        String id = BrokerValues.requireBindingId(bindingId, "bindingId");
        if (runtimeGeneration <= 0) {
            throw new IllegalArgumentException(
                    "runtimeGeneration must be positive");
        }
        return JdbcRepositorySupport.read(dataSource, connection ->
                hasActiveByBinding(connection, id, runtimeGeneration));
    }

    @Override
    public boolean hasActiveNonTerminalByBinding(String bindingId,
            long runtimeGeneration) {
        String id = BrokerValues.requireBindingId(bindingId, "bindingId");
        if (runtimeGeneration <= 0) {
            throw new IllegalArgumentException(
                    "runtimeGeneration must be positive");
        }
        String sql = "SELECT binding_id FROM ma_tool_execution "
                + "WHERE binding_id = ? AND runtime_generation = ? "
                + "AND execution_state NOT IN ('SETTLED', 'ABANDONED') "
                + "AND NOT (execution_state = 'PREPARED'"
                + " AND execution_call_id LIKE 'terminal-attach:%:process')";
        return JdbcRepositorySupport.read(dataSource, connection -> {
            try (PreparedStatement statement = connection.prepareStatement(sql)) {
                JdbcRepositorySupport.setIdentity(statement, 1, id);
                statement.setLong(2, runtimeGeneration);
                try (ResultSet result = statement.executeQuery()) {
                    while (result.next()) {
                        if (id.equals(result.getString("binding_id"))) {
                            return true;
                        }
                    }
                }
            }
            return false;
        });
    }

    @Override
    public ToolExecutionRecord findSharedSlotBlocker(String bindingId,
            long runtimeGeneration, String excludingExecutionCallId,
            boolean sharedRead) {
        String id = BrokerValues.requireBindingId(bindingId, "bindingId");
        String excluded = BrokerValues.requireId(
                excludingExecutionCallId, "excludingExecutionCallId");
        if (runtimeGeneration <= 0) {
            throw new IllegalArgumentException(
                    "runtimeGeneration must be positive");
        }
        return JdbcRepositorySupport.read(dataSource, connection -> {
            String sql = "SELECT " + EXECUTION_COLUMNS
                    + " FROM ma_tool_execution"
                    + " WHERE binding_id = ? AND runtime_generation = ?"
                    + " AND execution_call_id <> ?"
                    + " AND execution_state NOT IN ('PREPARED', 'SETTLED', 'ABANDONED')"
                    + (sharedRead
                            ? " AND (shared_dispatch_class IS NULL"
                                    + " OR shared_dispatch_class <> 'READ'"
                                    + " OR execution_state = 'UNKNOWN')"
                            : "")
                    + " ORDER BY CASE WHEN execution_state = 'UNKNOWN' THEN 0 ELSE 1 END,"
                    + " execution_call_id LIMIT 1";
            try (PreparedStatement statement = connection.prepareStatement(sql)) {
                JdbcRepositorySupport.setIdentity(statement, 1, id);
                statement.setLong(2, runtimeGeneration);
                JdbcRepositorySupport.setIdentity(statement, 3, excluded);
                try (ResultSet result = statement.executeQuery()) {
                    return result.next() ? mapExecution(result) : null;
                }
            }
        });
    }

    @Override
    public boolean hasActiveByRuntimeSession(String runtimeSessionId) {
        String id = BrokerValues.requireRuntimeSessionId(runtimeSessionId,
                "runtimeSessionId");
        return JdbcRepositorySupport.read(dataSource, connection -> {
            String sql = "SELECT runtime_session_id "
                    + "FROM ma_tool_execution "
                    + "WHERE runtime_session_id = ? "
                    + "AND execution_state NOT IN ('SETTLED', 'ABANDONED')";
            try (PreparedStatement statement = connection.prepareStatement(
                    sql)) {
                statement.setString(1, id);
                try (ResultSet result = statement.executeQuery()) {
                    while (result.next()) {
                        if (id.equals(result.getString(
                                "runtime_session_id"))) {
                            return true;
                        }
                    }
                    return false;
                }
            }
        });
    }

    @Override
    public boolean hasActiveByRuntimeSession(String bindingId,
            long runtimeGeneration, String runtimeSessionId) {
        return JdbcRepositorySupport.read(dataSource, connection ->
                hasActiveByRuntimeSession(connection, bindingId,
                        runtimeGeneration, runtimeSessionId,
                        Set.of()));
    }

    @Override
    public boolean hasActiveByRuntimeSession(String bindingId,
            long runtimeGeneration, String runtimeSessionId,
            Set<String> excludingExecutionCallIds) {
        return JdbcRepositorySupport.read(dataSource, connection ->
                hasActiveByRuntimeSession(connection, bindingId,
                        runtimeGeneration, runtimeSessionId,
                        excludingExecutionCallIds));
    }

    @Override
    public boolean hasUnprovenCaptureByRuntimeSession(String bindingId,
            long runtimeGeneration, String runtimeSessionId) {
        return JdbcRepositorySupport.read(dataSource, connection -> {
            try (PreparedStatement statement = connection.prepareStatement(
                    "SELECT binding_id, runtime_session_id, result_json FROM"
                            + " ma_tool_execution WHERE binding_id = ? AND runtime_generation = ?"
                            + " AND runtime_session_id = ? AND execution_state = 'SETTLED'")) {
                JdbcRepositorySupport.setIdentity(statement, 1, bindingId);
                statement.setLong(2, runtimeGeneration);
                statement.setString(3, runtimeSessionId);
                try (ResultSet result = statement.executeQuery()) {
                    while (result.next()) {
                        if (bindingId.equals(result.getString("binding_id"))
                                && runtimeSessionId.equals(result.getString("runtime_session_id"))
                                && ToolExecutionRepository.captureStopUnproven(
                                        fromJson(result.getString("result_json")))) {
                            return true;
                        }
                    }
                }
            }
            return false;
        });
    }

    static boolean hasActiveByRuntimeSession(Connection connection,
            String bindingId, long runtimeGeneration, String runtimeSessionId)
            throws SQLException {
        return hasActiveByRuntimeSession(connection, bindingId, runtimeGeneration, runtimeSessionId, Set.of());
    }

    static boolean hasActiveByRuntimeSession(Connection connection,
            String bindingId, long runtimeGeneration, String runtimeSessionId,
            Set<String> excludingExecutionCallIds)
            throws SQLException {
        try (PreparedStatement statement = connection.prepareStatement(
                        "SELECT binding_id, runtime_session_id, execution_call_id FROM"
                            + " ma_tool_execution WHERE binding_id = ? AND runtime_generation = ?"
                            + " AND runtime_session_id = ? AND execution_state NOT IN ('SETTLED',"
                            + " 'ABANDONED')")) {
            JdbcRepositorySupport.setIdentity(statement, 1, bindingId);
            statement.setLong(2, runtimeGeneration);
            statement.setString(3, runtimeSessionId);
            try (ResultSet result = statement.executeQuery()) {
                while (result.next()) {
                    if (bindingId.equals(result.getString("binding_id"))
                            && runtimeSessionId.equals(result.getString("runtime_session_id"))
                            && !excludingExecutionCallIds.contains(
                                    result.getString("execution_call_id"))) {
                        return true;
                    }
                }
            }
        }
        return false;
    }

    @Override
    public void mergePhaseTimings(String executionCallId, ToolPhaseTimings timings) {
        phaseTimings.mergePhaseTimings(executionCallId, timings);
    }

    @Override
    public int mergePhaseTimingsByToolCall(String harnessSessionId, String turnId,
            String toolCallId, ToolPhaseTimings timings) {
        return phaseTimings.mergePhaseTimingsByToolCall(
                harnessSessionId, turnId, toolCallId, timings);
    }

    @Override
    public Optional<ToolExecutionPhaseDiagnostics> findPhaseDiagnostics(String executionCallId) {
        return phaseTimings.findPhaseDiagnostics(executionCallId);
    }

    @Override
    public List<ToolExecutionPhaseDiagnostics> listPhaseDiagnosticsBySession(
            String harnessSessionId) {
        return phaseTimings.listPhaseDiagnosticsBySession(harnessSessionId);
    }

    @Override
    public List<ToolExecutionPhaseDiagnostics> listPhaseDiagnosticsBySession(
            String tenantId, String harnessSessionId) {
        return phaseTimings.listPhaseDiagnosticsBySession(tenantId, harnessSessionId);
    }

    @Override
    public List<ToolExecutionPhaseDiagnostics> listPhaseDiagnosticsByToolCalls(
            String harnessSessionId, Collection<String> toolCallIds) {
        return phaseTimings.listPhaseDiagnosticsByToolCalls(harnessSessionId, toolCallIds);
    }

    @Override
    public List<ToolExecutionPhaseDiagnostics> listPhaseDiagnosticsByToolCalls(
            String tenantId, String harnessSessionId, Collection<String> toolCallIds) {
        return phaseTimings.listPhaseDiagnosticsByToolCalls(tenantId, harnessSessionId, toolCallIds);
    }
}
