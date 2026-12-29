package com.alibaba.qwen.code.runtimebroker.persistence;

import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeMountOperation;
import com.alibaba.qwen.code.runtimebroker.RuntimeMountOperation.Mode;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import org.apache.commons.codec.digest.DigestUtils;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.SQLException;
import java.time.Duration;
import java.time.Instant;
import java.util.UUID;
import javax.sql.DataSource;

public final class JdbcRuntimeMountOperations implements RuntimeMountOperation.Store {
    private static final String IDENTITY = "scope_id = ? AND runtime_session_id = ? AND binding_id = ? AND runtime_generation = ?";
    private final DataSource source;

    JdbcRuntimeMountOperations(DataSource source) {
        this.source = source;
    }

    @Override
    public RuntimeMountOperation begin(RuntimeSession session, String binding, long generation, Mode mode,
            String claim, Duration lease) {
        String digest = claim == null ? null : DigestUtils.sha256Hex(claim);
        return JdbcRepositorySupport.transaction(source, connection -> {
            var scope = session.getScope();
            RuntimeAdmissionFences.requireWorkspaceOwner(connection, scope.getTenantId(), scope.getWorkspaceId());
            RuntimeAdmissionFences.requireBindingStorage(connection, binding);
            String previous;
            Instant now;
            try (var read = connection.prepareStatement("SELECT harness_session_id, session_state, mount_claim_hash,"
                    + " mount_operation_id, mount_operation_until FROM ma_runtime_session WHERE " + IDENTITY + " FOR UPDATE")) {
                identity(read, 1, session, binding, generation);
                try (var rows = read.executeQuery()) {
                    if (!rows.next() || !session.getHarnessSessionId().equals(rows.getString(1))) {
                        throw conflict("runtime_session_conflict", "Runtime Session identity changed");
                    }
                    String state = rows.getString(2);
                    boolean admissible = switch (mode) {
                        case INITIAL -> "ACQUIRING".equals(state);
                        case ACQUIRE, PARK -> "READY".equals(state);
                        case RELEASE, CLAIMED -> true;
                    };
                    if (!admissible) {
                        throw conflict("runtime_session_not_acquirable", "Runtime Session is not acquirable");
                    }
                    previous = rows.getString(3);
                    if (mode == Mode.CLAIMED && (digest == null || !digest.equals(previous))) {
                        throw conflict("runtime_session_conflict", "Mount claim was superseded by a later acquire");
                    }
                    now = JdbcRepositorySupport.databaseNowPrecise(connection);
                    if (rows.getString(4) != null && rows.getLong(5) > now.toEpochMilli()) {
                        throw conflict("runtime_session_busy", "Another Broker operation holds the mount");
                    }
                }
            }
            String id = UUID.randomUUID().toString();
            try (var update = connection.prepareStatement("UPDATE ma_runtime_session SET mount_operation_id = ?,"
                    + " mount_operation_until = ?, mount_claim_hash = ? WHERE " + IDENTITY)) {
                update.setString(1, id);
                JdbcRepositorySupport.setInstant(update, 2, now.plus(lease));
                update.setString(3, mode == Mode.INITIAL || mode == Mode.ACQUIRE ? digest : previous);
                identity(update, 4, session, binding, generation);
                update.executeUpdate();
            }
            return new RuntimeMountOperation(session, binding, generation, id);
        });
    }

    @Override
    public void requireClaim(RuntimeSessionRecord record, String claim) {
        JdbcRepositorySupport.read(source, connection -> {
            try (var check = connection.prepareStatement("SELECT mount_claim_hash FROM ma_runtime_session WHERE " + IDENTITY)) {
                identity(check, 1, record.getSession(), record.getBindingId(), record.getRuntimeGeneration());
                try (var rows = check.executeQuery()) {
                    if (!rows.next() || !DigestUtils.sha256Hex(claim).equals(rows.getString(1))) {
                        throw conflict("runtime_session_conflict", "Mount claim was superseded by a later acquire");
                    }
                }
            }
            return null;
        });
    }

    @Override
    public void renew(RuntimeMountOperation op, Duration lease) {
        JdbcRepositorySupport.transaction(source, connection -> {
            try (var update = connection.prepareStatement("UPDATE ma_runtime_session SET mount_operation_until = ? WHERE "
                    + IDENTITY + " AND mount_operation_id = ? AND mount_operation_until > " + ManagedSchemaTime.SQL_NOW)) {
                update.setLong(1, JdbcRepositorySupport.databaseNowPrecise(connection).plus(lease).toEpochMilli());
                identity(update, 2, op.session(), op.bindingId(), op.generation());
                update.setString(6, op.id());
                if (update.executeUpdate() != 1) {
                    throw fenced();
                }
            }
            return null;
        });
    }

    @Override
    public void finish(RuntimeMountOperation op, boolean retireClaim) {
        JdbcRepositorySupport.transaction(source, connection -> {
            String retire = retireClaim ? "mount_claim_hash = NULL, " : "";
            try (var update = connection.prepareStatement("UPDATE ma_runtime_session SET " + retire
                    + "mount_operation_until = NULL, mount_operation_id = NULL WHERE " + IDENTITY + " AND mount_operation_id = ?")) {
                identity(update, 1, op.session(), op.bindingId(), op.generation());
                update.setString(5, op.id());
                if (update.executeUpdate() != 1) {
                    throw fenced();
                }
            }
            return null;
        });
    }

    /** Check inside the transaction which actually mutates the mount or starts terminal release. */
    public static void requireFence(Connection connection, RuntimeSessionRecord record) throws SQLException {
        String id = record.getSession().getMountOperationId();
        if (id == null) {
            return;
        }
        try (var read = connection.prepareStatement("SELECT mount_operation_id FROM ma_runtime_session WHERE "
                + IDENTITY + " AND mount_operation_id = ? AND mount_operation_until > " + ManagedSchemaTime.SQL_NOW
                + " FOR UPDATE")) {
            identity(read, 1, record.getSession(), record.getBindingId(), record.getRuntimeGeneration());
            read.setString(5, id);
            try (var rows = read.executeQuery()) {
                if (!rows.next()) {
                    throw fenced();
                }
            }
        }
    }

    private static void identity(PreparedStatement statement, int i, RuntimeSession session, String binding, long generation)
            throws SQLException {
        JdbcRepositorySupport.setIdentity(statement, i, JdbcRepositorySupport.scopeKey(session.getScope()));
        JdbcRepositorySupport.setIdentity(statement, i + 1, session.getRuntimeSessionId());
        JdbcRepositorySupport.setIdentity(statement, i + 2, binding);
        statement.setLong(i + 3, generation);
    }

    private static RuntimeBrokerException fenced() {
        return conflict("runtime_session_conflict", "The mount operation no longer owns this Session");
    }

    private static RuntimeBrokerException conflict(String code, String message) {
        return new RuntimeBrokerException(409, code, message, false);
    }
}
