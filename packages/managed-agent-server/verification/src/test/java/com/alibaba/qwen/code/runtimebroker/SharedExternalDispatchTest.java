package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRepositorySupport;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;

import java.time.Duration;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.HexFormat;
import java.util.Map;
import java.util.UUID;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;

class SharedExternalDispatchTest {
    @Test
    void sharedReadsCoexistButWritesAndUnknownRemainFenced() throws Exception {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:shared-dispatch-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        ManagedSchema.initialize(source);
        var bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
        var sessions = new JdbcRuntimeSessionRepository(source);
        var executions = new JdbcToolExecutionRepository(source);
        var fixture = new RuntimeRecoveryContract.Fixture(bindings, sessions, executions, UUID.randomUUID().toString());
        String json = "{\"toolName\":\"read_file\",\"input\":{}}";
        String digest = "sha256:" + HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                .digest(json.getBytes(StandardCharsets.UTF_8)));
        String writeJson = "{\"toolName\":\"write_file\",\"input\":{}}";
        String writeDigest = "sha256:" + HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                .digest(writeJson.getBytes(StandardCharsets.UTF_8)));
        var read = VerifiedDispatchPayload.of(digest, "read_file");
        var writePayload = VerifiedDispatchPayload.of(writeDigest, "write_file");
        var first = prepare(fixture, "first", digest);
        var second = prepare(fixture, "second", digest);
        var write = prepare(fixture, "write", writeDigest);
        var third = prepare(fixture, "third", digest);
        try (var connection = source.getConnection();
                var statement = connection.prepareStatement("UPDATE ma_runtime_binding SET provisioner_kind = ?,"
                        + " isolation_class = ? WHERE binding_id = ?")) {
            statement.setString(1, "external-workspace");
            statement.setString(2, "workspace");
            JdbcRepositorySupport.setIdentity(statement, 3, fixture.binding.getBindingId());
            statement.executeUpdate();
        }
        var lease = Duration.ofMinutes(1);
        assertNotNull(executions.claimValidatedDispatch(first.getExecutionCallId(), "owner-a", lease, read));
        assertNotNull(executions.claimValidatedDispatch(second.getExecutionCallId(), "owner-b", lease, read));
        // A new write admission stays fenced while a read is in flight.
        assertNull(executions.claimValidatedDispatch(write.getExecutionCallId(), "owner-w", lease, writePayload));
        // Taking over a lapsed claim is lifecycle maintenance, not a new
        // admission: the payload-less claim path must not be judged as a
        // writer and refused while a read runs on the same binding.
        try (var connection = source.getConnection();
                var statement = connection.prepareStatement("UPDATE ma_tool_execution SET dispatch_lease_until = 1"
                        + " WHERE execution_call_id = ?")) {
            JdbcRepositorySupport.setIdentity(statement, 1, second.getExecutionCallId());
            statement.executeUpdate();
        }
        assertNotNull(executions.claimDispatch(second.getExecutionCallId(), "owner-takeover", lease));
        try (var connection = source.getConnection();
                var statement = connection.prepareStatement("UPDATE ma_tool_execution SET execution_state = 'UNKNOWN'"
                        + " WHERE execution_call_id = ?")) {
            JdbcRepositorySupport.setIdentity(statement, 1, first.getExecutionCallId());
            statement.executeUpdate();
        }
        assertNull(executions.claimValidatedDispatch(third.getExecutionCallId(), "owner-c", lease, read));
        // findSharedSlotBlocker prioritizes the UNKNOWN occupant for both reads and writes.
        var readBlocker = executions.findSharedSlotBlocker(fixture.binding.getBindingId(),
                fixture.binding.getGeneration(), third.getExecutionCallId(), true);
        assertNotNull(readBlocker);
        assertEquals(first.getExecutionCallId(), readBlocker.getExecutionCallId());
        assertEquals(ToolExecutionRecord.State.UNKNOWN, readBlocker.getState());
        var writeBlocker = executions.findSharedSlotBlocker(fixture.binding.getBindingId(),
                fixture.binding.getGeneration(), write.getExecutionCallId(), false);
        assertNotNull(writeBlocker);
        assertEquals(first.getExecutionCallId(), writeBlocker.getExecutionCallId());
    }

    @Test
    void sharedReadsStayFencedBehindAnInFlightSharedWrite() throws Exception {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:shared-dispatch-writer-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        ManagedSchema.initialize(source);
        var bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
        var sessions = new JdbcRuntimeSessionRepository(source);
        var executions = new JdbcToolExecutionRepository(source);
        var fixture = new RuntimeRecoveryContract.Fixture(bindings, sessions, executions, UUID.randomUUID().toString());
        String writeJson = "{\"toolName\":\"write_file\",\"input\":{}}";
        String writeDigest = "sha256:" + HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                .digest(writeJson.getBytes(StandardCharsets.UTF_8)));
        String readJson = "{\"toolName\":\"read_file\",\"input\":{}}";
        String readDigest = "sha256:" + HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                .digest(readJson.getBytes(StandardCharsets.UTF_8)));
        var writePayload = VerifiedDispatchPayload.of(writeDigest, "write_file");
        var read = VerifiedDispatchPayload.of(readDigest, "read_file");
        var writer = prepare(fixture, "writer", writeDigest);
        var reader = prepare(fixture, "reader", readDigest);
        var lateReader = prepare(fixture, "late-reader", readDigest);
        try (var connection = source.getConnection();
                var statement = connection.prepareStatement("UPDATE ma_runtime_binding SET provisioner_kind = ?,"
                        + " isolation_class = ? WHERE binding_id = ?")) {
            statement.setString(1, "external-workspace");
            statement.setString(2, "workspace");
            JdbcRepositorySupport.setIdentity(statement, 3, fixture.binding.getBindingId());
            statement.executeUpdate();
        }
        var lease = Duration.ofMinutes(1);
        // The writer holds the shared slot; both read disjuncts must fence.
        assertNotNull(executions.claimValidatedDispatch(writer.getExecutionCallId(), "owner-w", lease, writePayload));
        assertNull(executions.claimValidatedDispatch(reader.getExecutionCallId(), "owner-r", lease, read));
        // Once the writer settles, a read claims again.
        try (var connection = source.getConnection();
                var statement = connection.prepareStatement("UPDATE ma_tool_execution SET execution_state = 'SETTLED'"
                        + " WHERE execution_call_id = ?")) {
            JdbcRepositorySupport.setIdentity(statement, 1, writer.getExecutionCallId());
            statement.executeUpdate();
        }
        assertNotNull(executions.claimValidatedDispatch(lateReader.getExecutionCallId(), "owner-r2", lease, read));
        assertNull(executions.findSharedSlotBlocker(fixture.binding.getBindingId(),
                fixture.binding.getGeneration(), reader.getExecutionCallId(), true));
        var writeBlocker = executions.findSharedSlotBlocker(fixture.binding.getBindingId(),
                fixture.binding.getGeneration(), writer.getExecutionCallId(), false);
        assertNotNull(writeBlocker);
        assertEquals(lateReader.getExecutionCallId(), writeBlocker.getExecutionCallId());
    }

    private static ToolExecutionRecord prepare(RuntimeRecoveryContract.Fixture fixture, String suffix, String digest) {
        return fixture.bindings.admitExecution(fixture.sessions, fixture.executions,
                ToolExecutionRecord.prepared(fixture.id + suffix, fixture.id + suffix + "-key",
                        fixture.binding.getBindingId(), fixture.binding.getGeneration(), fixture.id + "-harness",
                        fixture.session.getRuntimeSessionId(), "turn", suffix, digest,
                        Map.of("sessionId", fixture.session.getRuntimeSessionId(), "promptId", "turn",
                                "callId", suffix, "argsDigest", digest)));
    }
}
