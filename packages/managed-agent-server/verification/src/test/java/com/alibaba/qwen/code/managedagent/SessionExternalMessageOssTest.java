package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedActivityDiagnostics;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitResource;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitTransactionRequest;
import com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.JdbcSessionResourceObjects;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.managedprobes.PublicationProbeWiring;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.lang.reflect.Proxy;
import java.sql.Connection;
import java.time.Clock;
import java.time.Duration;
import java.util.Arrays;
import java.util.Base64;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

/**
 * End-to-end verification of direct {@code OSS_OBJECT} {@code managed-message} publication,
 * promotion to {@code REFERENCED}, out-of-transaction diagnostic prefetch, activity projection
 * rebuild, and committed resource reads.
 */
class SessionExternalMessageOssTest {
    private static final String TENANT = "oss-msg-tenant";
    private static final String WORKSPACE = "ws-1";
    private static final String SESSION = "oss-msg-session";

    private final ObjectMapper json = new ObjectMapper();
    private final AtomicInteger openConnections = new AtomicInteger();
    private final AtomicInteger openConnsDuringOssRead = new AtomicInteger(-1);
    private final AtomicInteger ossReadCount = new AtomicInteger();
    private boolean assertNoTxOnOssRead;

    private ManagedSchemaJdbcTemplate jdbc;
    private PublicationProbeWiring.InMemoryObjectStore backingObjects;
    private JdbcSessionResourceObjects resourceObjects;
    private ManagedAgentStore store;
    private JdbcManagedExtensionRecordStore records;
    private JdbcManagedSessionStore sessions;
    private TransactionTemplate transactions;
    private ExtensionRecordJournal journal;

    @BeforeEach
    void setUp() {
        var raw = new JdbcDataSource();
        raw.setURL("jdbc:h2:mem:oss-msg-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        ManagedSchema.initialize(raw);
        DataSource counted = (DataSource) Proxy.newProxyInstance(
                getClass().getClassLoader(), new Class<?>[] {DataSource.class}, (proxy, method, args) -> {
                    if ("getConnection".equals(method.getName())) {
                        Connection real = (Connection) method.invoke(raw, args);
                        openConnections.incrementAndGet();
                        return Proxy.newProxyInstance(getClass().getClassLoader(),
                                new Class<?>[] {Connection.class}, (connProxy, connMethod, connArgs) -> {
                                    if ("close".equals(connMethod.getName())) {
                                        openConnections.decrementAndGet();
                                    }
                                    return connMethod.invoke(real, connArgs);
                                });
                    }
                    return method.invoke(raw, args);
                });
        jdbc = new ManagedSchemaJdbcTemplate(counted);
        backingObjects = new PublicationProbeWiring.InMemoryObjectStore();
        ToolPublicationObjectStore observedObjects = (ToolPublicationObjectStore) Proxy.newProxyInstance(
                getClass().getClassLoader(), new Class<?>[] {ToolPublicationObjectStore.class},
                (proxy, method, args) -> {
                    if ("open".equals(method.getName())) {
                        ossReadCount.incrementAndGet();
                        if (assertNoTxOnOssRead) {
                            assertThat(TransactionSynchronizationManager.isActualTransactionActive()).isFalse();
                            openConnsDuringOssRead.set(openConnections.get());
                        }
                    }
                    return method.invoke(backingObjects, args);
                });
        ManagedAgentSettings settings = (ManagedAgentSettings) Proxy.newProxyInstance(
                getClass().getClassLoader(), new Class<?>[] {ManagedAgentSettings.class},
                (proxy, method, args) -> "getSessionResources".equals(method.getName()) ? sessionResources() : null);
        DataSourceTransactionManager manager = new DataSourceTransactionManager(counted);
        transactions = new TransactionTemplate(manager);
        resourceObjects = new JdbcSessionResourceObjects(jdbc, observedObjects, settings);
        store = VerificationFixtures.managedAgentStore(jdbc, json, Clock.systemUTC(), ignored -> { },
                new JdbcManagedWorkspaceRegistry(jdbc), new ManagedAgentProperties(), new SdkHarnessRules());
        records = new JdbcManagedExtensionRecordStore(jdbc, store);
        sessions = new JdbcManagedSessionStore(jdbc, records, null, null, null, null,
                observedObjects, null, null, WriterCredentialPolicy.unbound(), settings, manager);
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, gmt_create, gmt_modified)"
                + " VALUES (?, ?, 'qwen-code', 1, 1)", TENANT, SESSION);
        jdbc.update("INSERT INTO ma_event_stream (tenant_id, session_id, stream_kind, stream_id, last_sequence,"
                + " covered_sequence, gmt_modified) VALUES (?, ?, 'SESSION', '', 0, 0, 0)", TENANT, SESSION);
        journal = new ExtensionRecordJournal(sessions, TENANT, WORKSPACE, SESSION).open();
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void oversizedDiagnosticMessagesPromoteToReferencedPrefetchOutsideTxAndRebuildCleanly(boolean batch) {
        String largeArg = "x".repeat(90_000);
        var assistantParts = json.createArrayNode();
        assistantParts.addObject().putObject("functionCall")
                .put("id", "call-0").put("name", "write_file")
                .putObject("args").put("file_path", "docs/large.md").put("content", largeArg);
        byte[] assistantBody = messageBytes("assistant-1", "assistant", assistantParts);
        CommitResource assistantContent = externalize("msg-assistant-1", assistantBody);
        CommitTransactionRequest assistantRequest = diagnosticCommit(
                "assistant-1", "assistant", assistantContent, evidence("message:assistant-1", List.of()));

        ossReadCount.set(0);
        openConnsDuringOssRead.set(-1);
        assertNoTxOnOssRead = true;
        try {
            if (batch) {
                sessions.commitBatch(TENANT, SESSION, ExtensionRecordJournal.TOKEN, List.of(assistantRequest));
            } else {
                journal.commit(assistantRequest);
            }
            journal.committed(assistantRequest);
        } finally {
            assertNoTxOnOssRead = false;
        }
        assertThat(ossReadCount.get()).isEqualTo(1);
        assertThat(openConnsDuringOssRead.get()).isZero();
        assertThat(jdbc.queryForObject(
                "SELECT state FROM ma_resource WHERE tenant_id = ? AND session_id = ? AND resource_id = ?",
                String.class, TENANT, SESSION, assistantContent.resourceId()))
                .isEqualTo("REFERENCED");

        String largeOutput = "y".repeat(90_000);
        var resultParts = json.createArrayNode();
        resultParts.addObject().putObject("functionResponse")
                .put("id", "call-0").put("name", "write_file")
                .putObject("response").put("output", largeOutput);
        byte[] resultBody = messageBytes("result-1", "tool_result", resultParts);
        CommitResource resultContent = externalize("msg-result-1", resultBody);
        ObjectNode observation = ManagedActivityDiagnostics.request(TENANT, SESSION, "assistant-1", 0,
                json.createObjectNode().put("id", "call-0").put("name", "write_file"), 1, 1000);
        observation.remove(List.of("requestSequence", "requestedAt"));
        observation.put("toolKind", "builtin").put("admission", "allowed")
                .put("execution", "success").put("delivery", "complete");
        observation.putObject("file").put("operation", "write").put("path", "docs/large.md").put("cwdRelative", ".");
        CommitTransactionRequest resultRequest = diagnosticCommit(
                "result-1", "tool_result", resultContent, evidence("message:result-1", List.of(observation)));

        ossReadCount.set(0);
        openConnsDuringOssRead.set(-1);
        assertNoTxOnOssRead = true;
        try {
            journal.commit(resultRequest);
            journal.committed(resultRequest);
        } finally {
            assertNoTxOnOssRead = false;
        }
        assertThat(ossReadCount.get()).isEqualTo(1);
        assertThat(openConnsDuringOssRead.get()).isZero();

        JsonNode summary = records.findActivityStatistics(TENANT, SESSION);
        assertThat(summary.path("tools").path("requested").asLong()).isEqualTo(1);
        assertThat(summary.path("tools").path("execution").path("success").asLong()).isEqualTo(1);
        assertThat(summary.path("files").path("execution").path("success").asLong()).isEqualTo(1);

        // Committed extension/tool-details reader resolves OSS_OBJECT managed-message with exact bytes.
        var readBack = records.readCommittedResource(TENANT, SESSION,
                ManagedExtensionRecordStoreTest.hookRef(assistantContent));
        assertThat(readBack.bytes()).isEqualTo(assistantBody);

        // Clearing activity projections and re-acquiring rebuilds cleanly from the OSS_OBJECT messages.
        transactions.executeWithoutResult(status -> {
            jdbc.update("DELETE FROM ma_resource_ref WHERE owner_kind = 'SESSION_RECORD' AND session_id = ?", SESSION);
            jdbc.update("DELETE FROM ma_session_record WHERE session_id = ?", SESSION);
        });
        journal.acquire();
        assertThat(records.findActivityStatistics(TENANT, SESSION)).isEqualTo(summary);

        // Replaying an already-committed command short-circuits before prefetching OSS bodies.
        ossReadCount.set(0);
        assertThat(journal.commit(assistantRequest).replayed()).isTrue();
        assertThat(ossReadCount.get()).isZero();

        // Corrupting (same-length tampered or truncated) or deleting the backing OSS object
        // fails closed on subsequent committed reads while replays still succeed idempotently.
        String objectKey = jdbc.queryForObject(
                "SELECT object_key FROM ma_resource WHERE tenant_id = ? AND session_id = ? AND resource_id = ?",
                String.class, TENANT, SESSION, assistantContent.resourceId());
        byte[] tamperedAssistant = assistantBody.clone();
        tamperedAssistant[0] ^= 0x01;
        backingObjects.deleteIfPresent(objectKey);
        backingObjects.putIfAbsent(objectKey, tamperedAssistant);
        assertThatThrownBy(() -> records.readCommittedResource(TENANT, SESSION,
                ManagedExtensionRecordStoreTest.hookRef(assistantContent)))
                .isInstanceOf(ManagedAgentException.class);
        backingObjects.deleteIfPresent(objectKey);
        backingObjects.putIfAbsent(objectKey, Arrays.copyOf(assistantBody, assistantBody.length - 1));
        assertThatThrownBy(() -> records.readCommittedResource(TENANT, SESSION,
                ManagedExtensionRecordStoreTest.hookRef(assistantContent)))
                .isInstanceOf(ManagedAgentException.class);
        backingObjects.deleteIfPresent(objectKey);
        assertThat(journal.commit(assistantRequest).replayed()).isTrue();
        assertThatThrownBy(() -> records.readCommittedResource(TENANT, SESSION,
                ManagedExtensionRecordStoreTest.hookRef(assistantContent)))
                .isInstanceOf(ManagedAgentException.class);

        // A live commit whose external diagnostic message object is corrupt or missing fails closed with 409.
        byte[] missingBody = messageBytes("assistant-missing", "assistant", assistantParts);
        CommitResource missingContent = externalize("msg-assistant-missing", missingBody);
        String missingKey = jdbc.queryForObject(
                "SELECT object_key FROM ma_resource WHERE tenant_id = ? AND session_id = ? AND resource_id = ?",
                String.class, TENANT, SESSION, missingContent.resourceId());
        CommitTransactionRequest missingRequest = diagnosticCommit(
                "assistant-missing", "assistant", missingContent, evidence("message:assistant-missing", List.of()));
        byte[] tamperedLive = missingBody.clone();
        tamperedLive[0] ^= 0x01;
        backingObjects.deleteIfPresent(missingKey);
        backingObjects.putIfAbsent(missingKey, tamperedLive);
        assertThatThrownBy(() -> journal.commit(missingRequest))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(error -> {
                    ManagedAgentException exception = (ManagedAgentException) error;
                    assertThat(exception.getStatus()).isEqualTo(409);
                    assertThat(exception.getCode()).isEqualTo(ManagedSessionStoreModels.ERROR_RESOURCE_MISSING);
                });
        backingObjects.deleteIfPresent(missingKey);
        backingObjects.putIfAbsent(missingKey, Arrays.copyOf(missingBody, missingBody.length - 1));
        assertThatThrownBy(() -> journal.commit(missingRequest))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(error -> {
                    ManagedAgentException exception = (ManagedAgentException) error;
                    assertThat(exception.getStatus()).isEqualTo(409);
                    assertThat(exception.getCode()).isEqualTo(ManagedSessionStoreModels.ERROR_RESOURCE_MISSING);
                });
        backingObjects.deleteIfPresent(missingKey);
        assertThatThrownBy(() -> journal.commit(missingRequest))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(error -> {
                    ManagedAgentException exception = (ManagedAgentException) error;
                    assertThat(exception.getStatus()).isEqualTo(409);
                    assertThat(exception.getCode()).isEqualTo(ManagedSessionStoreModels.ERROR_RESOURCE_MISSING);
                });
    }

    @Test
    void publishesALargeWakeReplyFromTheBodyThatWasReadBeforeTheTransaction() throws Exception {
        String reply = "x".repeat(90_000);
        var parts = json.createArrayNode();
        parts.addObject().put("text", reply);
        ObjectNode record = (ObjectNode) json.readTree(messageBytes("assistant-1", "assistant", parts));
        record.put("daemonPromptId", "loop:1").put("hostedWakeSource", "loop");
        CommitResource content = externalize("msg-assistant-1", ExtensionRecordJournal.bytes(record));
        CommitTransactionRequest request = diagnosticCommit(
                "assistant-1", "assistant", content, evidence("message:assistant-1", List.of()));

        ossReadCount.set(0);
        assertNoTxOnOssRead = true;
        journal.commit(request);

        assertThat(ossReadCount.get()).isEqualTo(1);
        assertThat(store.findEvents(TENANT, SESSION, 0, 10))
                .extracting(event -> event.data().getOrDefault("text", event.type()))
                .containsExactly("turn.started", reply);
    }

    private ManagedAgentSettings.SessionResources sessionResources() {
        return new ManagedAgentSettings.SessionResources() {
            @Override public boolean isEnabled() { return true; }
            @Override public String getOssKeyPrefix() { return "test-msg/"; }
            @Override public boolean isPackJobEnabled() { return false; }
            @Override public boolean isDeletionEnabled() { return false; }
            @Override public long getPackTargetBytes() { return 16L * 1024 * 1024; }
            @Override public int getPackMaxTransactions() { return 4096; }
            @Override public Duration getDeletionGrace() { return Duration.ZERO; }
        };
    }

    private byte[] messageBytes(String uuid, String role, JsonNode parts) {
        ObjectNode record = json.createObjectNode().put("uuid", uuid).put("type", role);
        record.putObject("message").set("parts", parts);
        return ExtensionRecordJournal.bytes(record);
    }

    private CommitResource externalize(String id, byte[] body) {
        String digest = ExtensionRecordJournal.sha256(body);
        resourceObjects.allocate(TENANT, SESSION, new JdbcSessionResourceObjects.AllocateRequest(
                WORKSPACE, "writer", 1, id, "managed-message", 1, body.length, digest));
        resourceObjects.upload(TENANT, SESSION, id, body);
        resourceObjects.finalize(TENANT, SESSION, id);
        return new CommitResource(id, "managed-message", 1, body.length, digest, null);
    }

    private ObjectNode evidence(String sourceEventId, List<ObjectNode> observations) {
        ObjectNode node = json.createObjectNode().put("schemaVersion", 1).put("reducerVersion", 1)
                .put("epochId", "epoch-oss").put("startEventId", "message:assistant-1")
                .put("sourceEventId", sourceEventId).put("omittedObservationCount", 0);
        var list = node.putArray("observations");
        observations.forEach(list::add);
        node.putArray("coverageReasons");
        return node;
    }

    private CommitTransactionRequest diagnosticCommit(String id, String role,
            CommitResource content, ObjectNode evidence) {
        byte[] evidenceBytes = ExtensionRecordJournal.bytes(evidence);
        CommitResource diagnostics = new CommitResource(
                ManagedActivityDiagnostics.KIND + ":" + ExtensionRecordJournal.sha256(evidenceBytes),
                ManagedActivityDiagnostics.KIND, 1, evidenceBytes.length,
                ExtensionRecordJournal.sha256(evidenceBytes),
                Base64.getEncoder().encodeToString(evidenceBytes));
        var base = journal.request("commitMessage", id, content.digest().getBytes(java.nio.charset.StandardCharsets.UTF_8), 1000,
                event -> {
                    event.put("kind", "message.committed").put("eventId", "message:" + id);
                    ObjectNode payload = event.putObject("payload").put("messageId", id).put("role", role)
                            .putNull("parentMessageId");
                    payload.set("contentRef", ManagedExtensionRecordStoreTest.hookRef(content));
                    payload.set("diagnosticsRef", ManagedExtensionRecordStoreTest.hookRef(diagnostics));
                }, lines -> lines);
        return new CommitTransactionRequest(base.workspaceId(), base.writerId(), base.writerGeneration(),
                base.expectedJournalRevision(), base.expectedCommittedSequence(), base.transactionId(),
                base.operation(), base.commandId(),
                ManagedActivityDiagnostics.commitDigest(content.digest(), ManagedExtensionRecordStoreTest.hookRef(diagnostics)),
                base.firstSequence(), base.lastSequence(), base.eventCount(), base.eventsDigest(),
                base.previousCommitDigest(), base.commitDigest(), base.activationEpoch(),
                base.latestCheckpointResourceId(), base.recordCount(), base.recordBytesBase64(),
                base.recordDigest(), List.of(content, diagnostics));
    }
}
