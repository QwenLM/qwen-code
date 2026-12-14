package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.ExtensionRecordJournal;
import com.alibaba.qwen.code.managedagent.ManagedHookRecordContractTest;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedHookRecords;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationRecord;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceLifecycleStore;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.SerializationFeature;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.apache.commons.codec.digest.DigestUtils;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.Arguments;
import org.junit.jupiter.params.provider.MethodSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.beans.factory.support.DefaultListableBeanFactory;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.time.Clock;
import java.time.Duration;
import java.util.Base64;
import java.util.HexFormat;
import java.util.List;
import java.util.UUID;
import java.util.stream.Stream;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class WorkspaceLifecycleStoreTest {
    @ParameterizedTest
    @MethodSource("fencedHookTransitions")
    void lifecycleHookTransitionsRecheckNewEffectsAndKeepOriginalSettlement(boolean authority, boolean granted,
            String before, String after, boolean replacement, boolean accepted, boolean batch, boolean draining) throws Exception {
        var fixture = fixture();
        // D3: this witnesses the v1 single-phase hook settlement mechanics
        // (null-authority extension commits stay admissible), so it rides
        // external-files on protocol 1.
        fixture.externalFiles();
        var executionStore = com.alibaba.qwen.code.managedagent.VerificationFixtures.configure(new JdbcWorkspaceExecutionStore(fixture.jdbc,
                new DataSourceTransactionManager(fixture.jdbc.getDataSource())));
        var store = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(fixture.jdbc,
                new JdbcManagedExtensionRecordStore(fixture.jdbc), null, executionStore, fixture.store, null, null, null,
                com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy.unbound());
        var journal = fixture.transactions.execute(ignored -> new ExtensionRecordJournal(store, "tenant", "workspace", fixture.session).open());
        var templates = ManagedHookRecordContractTest.fixtures().get("templates");
        var data = new ManagedSessionStoreModels.CommitResource("hook-data", "hook-data", 1, 2,
                DigestUtils.sha256Hex("{}"), "e30=");
        ObjectNode registration = templates.get("hook_registration").deepCopy();
        registration.withObject("/catalogRef").put("digest", data.digest());
        for (String state : List.of("admitted", "running", "settled")) {
            registration.withObject("/run").put("state", state);
            var request = journal.requestDomain("register-" + state, "hook_registration", registration, List.of(data), 1000);
            fixture.transactions.executeWithoutResult(ignored -> journal.commit(request));
            journal.committed(request);
        }
        ObjectNode execution = templates.get("hook_execution").deepCopy();
        execution.set("planRef", registration.get("catalogRef"));
        execution.set("inputRef", registration.get("catalogRef"));
        execution.withObject("/run").put("execution", "intent").putObject("runtime")
                .put("runtimeBindingId", "original-binding").put("generation", "1");
        for (String state : "intent".equals(before) ? List.of("intent")
                : "dispatch_started".equals(before) ? List.of("intent", "dispatch_started")
                : List.of("intent", "dispatch_started", "outcome_unknown")) {
            hookState(execution, state, registration.get("catalogRef"));
            var request = journal.requestDomain("seed-" + state, "hook_execution", execution, List.of(), 1000);
            fixture.transactions.executeWithoutResult(ignored -> journal.commit(request));
            journal.committed(request);
        }
        var operation = fixture.admit(OperationKind.DELETE, 1);
        if (draining) {
            fixture.jdbc.update("UPDATE ma_session_head SET phase = 'DRAINING'");
        }
        fixture.jdbc.update("UPDATE ma_workspace_access SET role = ?",
                granted ? "OPERATOR" : "READER");
        ObjectNode next = execution.deepCopy();
        hookState(next, after, registration.get("catalogRef"));
        if (replacement && !batch) {
            next.withObject("/run/runtime").put("generation", "2");
        }
        assertThat(ManagedHookRecords.isExecutionSuccessor(execution, next)).isTrue();
        var first = journal.requestDomain("fenced", "hook_execution", next, List.of(), 1000);
        var request = first;
        if (batch) {
            ObjectNode resumed = next.deepCopy();
            hookState(resumed, "running_attached", registration.get("catalogRef"));
            if (replacement) {
                resumed.withObject("/run/runtime").put("generation", "2");
            }
            assertThat(ManagedHookRecords.isExecutionSuccessor(next, resumed)).isTrue();
            var second = journal.requestDomain("fenced", "hook_execution", resumed, List.of(), 1000);
            String[] firstLines = new String(Base64.getDecoder().decode(first.recordBytesBase64()), StandardCharsets.UTF_8).split("\n");
            String[] secondLines = new String(Base64.getDecoder().decode(second.recordBytesBase64()), StandardCharsets.UTF_8).split("\n");
            var event = (ObjectNode) fixture.json.readTree(secondLines[0]);
            event.withObject("/managedSession").put("sequence", first.lastSequence() + 1).put("eventId", "hook_execution:" + (first.lastSequence() + 1));
            byte[] bytes = (firstLines[0] + "\n" + event + "\n" + firstLines[1] + "\n").getBytes(StandardCharsets.UTF_8);
            var closure = new java.util.ArrayList<>(first.resources());
            closure.addAll(second.resources());
            request = new ManagedSessionStoreModels.CommitTransactionRequest(first.workspaceId(), first.writerId(), first.writerGeneration(),
                    first.expectedJournalRevision(), first.expectedCommittedSequence(), first.transactionId(), first.operation(), first.commandId(),
                    first.contentDigest(), first.firstSequence(), first.lastSequence() + 1, 2, first.eventsDigest(), first.previousCommitDigest(),
                    first.commitDigest(), first.activationEpoch(), null, 3, Base64.getEncoder().encodeToString(bytes),
                    HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes)), closure);
        }
        var commitRequest = request;
        long revision = fixture.jdbc.queryForObject("SELECT journal_revision FROM ma_session_head", Long.class);
        int resources = fixture.jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource", Integer.class);
        Runnable commit = () -> fixture.transactions.executeWithoutResult(ignored -> store.commit("tenant", fixture.session,
                "extension-writer-token-0123456789", commitRequest, authority ? WorkspaceLifecycleStore.authority(operation) : null));
        if (accepted && !batch) {
            commit.run();
            assertThat(fixture.jdbc.queryForObject("SELECT journal_revision FROM ma_session_head", Long.class))
                    .isEqualTo(revision + 1);
        } else {
            assertThatThrownBy(commit::run).isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                assertThat(error.getStatus()).isEqualTo(409);
                assertThat(error.getCode()).isEqualTo(accepted && batch ? "managed_session_extension_record_rejected"
                        : draining ? "workspace_lifecycle_claim_fenced" : authority && !replacement
                        ? "workspace_lifecycle_authorization_revoked" : "workspace_lifecycle_admission_closed");
                if (accepted && batch) {
                    assertThat(error.getMessage()).contains("at most one Stage H record");
                }
            });
            assertThat(fixture.jdbc.queryForObject("SELECT journal_revision FROM ma_session_head", Long.class)).isEqualTo(revision);
            assertThat(fixture.jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource", Integer.class)).isEqualTo(resources);
        }
    }

    static Stream<Arguments> fencedHookTransitions() {
        Stream<Arguments> single = Stream.concat(Stream.of(true, false).flatMap(authority -> Stream.of(
                Arguments.of(authority, false, "intent", "dispatch_started", false, false),
                Arguments.of(authority, false, "intent", "outcome_unknown", false, false),
                Arguments.of(authority, false, "intent", "corrupt", false, false),
                Arguments.of(authority, false, "intent", "not_started_proven", false, true),
                Arguments.of(authority, false, "dispatch_started", "outcome_unknown", false, true),
                Arguments.of(authority, false, "dispatch_started", "settled", false, true),
                Arguments.of(authority, false, "outcome_unknown", "running_attached", false, true),
                Arguments.of(authority, true, "outcome_unknown", "running_attached", true, false))),
                Stream.of(Arguments.of(true, true, "intent", "dispatch_started", false, true),
                        Arguments.of(true, true, "intent", "outcome_unknown", false, true))).map(arguments -> {
                            var values = java.util.Arrays.copyOf(arguments.get(), 7);
                            values[6] = false;
                            return Arguments.of(values);
                        });
        Stream<Arguments> existing = Stream.concat(single, Stream.of(Arguments.of(true, true, "intent", "outcome_unknown", true, false, true),
                Arguments.of(true, true, "intent", "outcome_unknown", false, true, true))).map(arguments -> {
                    var values = java.util.Arrays.copyOf(arguments.get(), 8);
                    values[7] = false;
                    return Arguments.of(values);
                });
        return Stream.concat(existing, Stream.of(
                Arguments.of(true, true, "intent", "dispatch_started", false, false, false, true),
                Arguments.of(true, true, "intent", "outcome_unknown", false, false, false, true),
                Arguments.of(true, true, "intent", "not_started_proven", false, true, false, true)));
    }

    private static void hookState(ObjectNode record, String execution, JsonNode result) {
        var run = record.withObject("/run").put("execution", execution).putNull("reason");
        if (List.of("outcome_unknown", "corrupt").contains(execution)) {
            run.put("state", "recovery_blocked").put("reason", "corrupt".equals(execution) ? "execution_corrupt" : execution);
        } else if ("settled".equals(execution)) {
            run.put("state", "settled");
            record.set("resultRef", result);
        } else if ("not_started_proven".equals(execution)) {
            run.put("state", "cancelled");
        } else {
            run.put("state", "intent".equals(execution) ? "admitted" : "running");
        }
    }

    @Test
    void lifecycleClaimRefusalRemainsANonRetryableBrokerConflict() {
        var fixture = fixture();
        var operation = fixture.admit(OperationKind.DELETE);
        var execution = com.alibaba.qwen.code.managedagent.VerificationFixtures.configure(new JdbcWorkspaceExecutionStore(fixture.jdbc, new DataSourceTransactionManager(fixture.jdbc.getDataSource())));
        var session = fixture.store.requireSession("tenant", fixture.session);
        execution.authorizeLifecycle(session, WorkspaceLifecycleStore.authority(operation));
        assertThatThrownBy(() -> execution.authorizeLifecycle(session,
                new RuntimeLifecycleAuthority(operation.operationId(), operation.claimGeneration() + 1)))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getStatusCode()).isEqualTo(409);
                    assertThat(error.getCode()).isEqualTo("workspace_lifecycle_claim_fenced");
                    assertThat(error.isRetryable()).isFalse();
                });
        fixture.jdbc.update("UPDATE ma_operation SET claim_until = 0");
        assertThatThrownBy(() -> execution.authorizeLifecycle(session, WorkspaceLifecycleStore.authority(operation)))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getStatusCode()).isEqualTo(409);
                    assertThat(error.getCode()).isEqualTo("workspace_lifecycle_claim_fenced");
                    assertThat(error.isRetryable()).isFalse();
                });
    }

    @Test
    void externalAuthorizationPreservesThePermanentLifecycleFence() {
        var fixture = fixture();
        String storage = fixture.jdbc.queryForObject(
                "SELECT storage_id FROM ma_workspace WHERE tenant_id = ? AND workspace_id = ?",
                (row, index) -> row.getString(1),
                "tenant", "workspace");
        fixture.jdbc.update("INSERT INTO ma_storage (tenant_id, storage_id, storage_kind) VALUES ('tenant', ?, 'EXTERNAL')",
                storage);
        fixture.jdbc.update("UPDATE ma_session SET tool_profile = ?",
                WorkspaceToolProfiles.EXTERNAL_FILES);
        var execution = com.alibaba.qwen.code.managedagent.VerificationFixtures.configure(
                new JdbcWorkspaceExecutionStore(fixture.jdbc,
                        new DataSourceTransactionManager(fixture.jdbc.getDataSource())));

        assertThatThrownBy(() -> execution.authorizeExternal(
                fixture.store.requireSession("tenant", fixture.session),
                new RuntimeLifecycleAuthority("missing-operation", 1)))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getStatusCode()).isEqualTo(409);
                    assertThat(error.getCode()).isEqualTo("workspace_lifecycle_claim_fenced");
                    assertThat(error.isRetryable()).isFalse();
                });
    }

    /**
     * A content-only extension child is a real Session in the same Workspace, generation and
     * storage, and its owner was copied from the parent by the launch. The external-files profile
     * does not admit child Sessions: {@code insertChildSession} refuses at creation, so the
     * parent fails fast instead of minting a child that can never be admitted.
     */
    @Test
    void externalFilesParentCannotAdmitAChildSession() {
        var fixture = fixture();
        fixture.jdbc.update("UPDATE ma_session SET tool_profile = ? WHERE tenant_id = ? AND session_id = ?",
                WorkspaceToolProfiles.EXTERNAL_FILES, "tenant", fixture.session);

        assertThatThrownBy(() -> fixture.transactions.executeWithoutResult(ignored -> fixture.store.insertChildSessionCommand(
                "tenant", fixture.session, "child-create", "digest", "child",
                java.util.List.of(), "payload",
                new com.alibaba.qwen.code.managedagent.model.StoreModels.SessionLineage(fixture.session, fixture.session, "child-run", 1))))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("child_parent_unavailable"));
    }

    @Test
    void brokerAdmissionRejectsAnExpiredMillisecondLifecycleClaim() {
        var fixture = fixture();
        var operation = fixture.admit(OperationKind.DELETE);
        long now = fixture.jdbc.queryForObject("SELECT UNIX_TIMESTAMP(), EXTRACT(MICROSECOND FROM CURRENT_TIMESTAMP(6))",
                (row, index) -> row.getLong(1) * 1000 + row.getLong(2) / 1000);
        fixture.jdbc.update("UPDATE ma_session_head SET claim_lease_until = ?", now - 1);
        assertThatThrownBy(() -> fixture.bindings.requireHarnessAdmission(fixture.scope(), fixture.session,
                WorkspaceLifecycleStore.authority(operation))).isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getStatusCode()).isEqualTo(409);
                    assertThat(error.getCode()).isEqualTo("runtime_admission_closed");
                    assertThat(error.isRetryable()).isFalse();
                });
    }

    @Test
    void deleteReclassifiesACompletedCloseUnderTheSessionLock() {
        var fixture = fixture();
        var close = fixture.admit(OperationKind.CLOSE);
        assertThat(fixture.transactions.<JsonNode>execute(ignored -> fixture.lifecycle.recoverEffects(close))).isNotNull();
        fixture.transactions.execute(ignored -> fixture.store.completeOperation("tenant", fixture.session, close.operationId(),
                close.leaseOwner(), close.claimGeneration(), true));
        assertThat(fixture.store.requireSession("tenant", fixture.session).status()).isEqualTo("CLOSED");
        // D3: files admits on v2; the CLOSED-session DELETE still reclassifies
        // to protocol 0 under the session lock.
        var admission = fixture.transactions.execute(ignored -> fixture.store.beginWorkspaceLifecycle("tenant", fixture.session,
                OperationKind.DELETE, "owner", "a".repeat(64), "stale-active-delete", "digest", true, 2));
        assertThat(admission.operation().lifecycleProtocolVersion()).isZero();
        assertThat(admission.operation().sessionStatusBefore()).isEqualTo("CLOSED");
        assertThat(fixture.jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_head", Integer.class)).isEqualTo(1);
        assertThat(fixture.jdbc.queryForObject("SELECT phase FROM ma_session_head", String.class)).isEqualTo("DRAINING");
    }

    @ParameterizedTest
    @MethodSource("invalidJournalRecords")
    void lifecycleJournalValidationRejectsInvalidRecordsAndRollsBack(String line, String mode) throws Exception {
        var fixture = fixture();
        // D3: the settlement mode commits without authority during a v1
        // lifecycle and must still reach record validation (400), so the
        // witness rides external-files on protocol 1.
        fixture.externalFiles();
        var journal = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(fixture.jdbc);
        var writer = fixture.transactions.execute(ignored -> journal.acquireWriter("tenant", fixture.session,
                "w".repeat(32), new ManagedSessionStoreModels.AcquireWriterRequest("workspace", "original", 60_000L)));
        var operation = "ordinary".equals(mode) ? null : fixture.admit(OperationKind.DELETE, 1);
        byte[] body = "{}".getBytes(StandardCharsets.UTF_8);
        var resource = new ManagedSessionStoreModels.CommitResource("candidate", "managed-message", 1, body.length,
                HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(body)), Base64.getEncoder().encodeToString(body));
        byte[] bytes = (line + "\n{}\n").getBytes(StandardCharsets.UTF_8);
        var request = new ManagedSessionStoreModels.CommitTransactionRequest("workspace", "original", writer.writerGeneration(),
                0, 0, "transaction", "session.create", "command", "a".repeat(64), 0, 0, 0, null, null, null, 0, null, 2,
                Base64.getEncoder().encodeToString(bytes), HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes)),
                List.of(resource));
        assertThatThrownBy(() -> fixture.transactions.execute(ignored -> journal.commit("tenant", fixture.session, "w".repeat(32),
                request, "authority".equals(mode) ? WorkspaceLifecycleStore.authority(operation) : null)))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(400);
                    assertThat(error.getCode()).isEqualTo(ManagedSessionStoreModels.ERROR_INVALID_REQUEST);
                });
        assertThat(fixture.jdbc.queryForObject("SELECT journal_revision FROM ma_session_head", Long.class)).isZero();
        assertThat(fixture.jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_journal_tx", Integer.class)).isZero();
        assertThat(fixture.jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource", Integer.class)).isZero();
    }

    static Stream<Arguments> invalidJournalRecords() {
        return Stream.of("{", "[]", "null", "{\"n\":1e999}", "{\"a\":1,\"a\":2}")
                .flatMap(line -> Stream.of("ordinary", "authority", "settlement").map(mode -> Arguments.of(line, mode)));
    }

    @ParameterizedTest
    @MethodSource("hookReceiptPaths")
    void hookReceiptsUseCompactProtocolIdentitiesWithAnIndentedApplicationMapper(OperationKind kind, boolean recover) throws Exception {
        var fixture = fixture();
        fixture.json.enable(SerializationFeature.INDENT_OUTPUT);
        var journal = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(fixture.jdbc);
        var writer = fixture.transactions.execute(ignored -> journal.acquireWriter("tenant", fixture.session,
                "w".repeat(32), new ManagedSessionStoreModels.AcquireWriterRequest("workspace", "original", 60_000L)));
        var definitionRef = commitHookDefinition(fixture, writer.writerGeneration(), ManagedSessionStoreModels.MAX_SAFE_COUNTER);
        var operation = fixture.admit(kind);
        // D3: the files Session closes on v2, so the receipt carries protocol 2.
        var receipt = emptyHookReceipt(fixture, operation, definitionRef);
        assertMissingHookEffects(fixture, operation, receipt);
        for (String event : kind == OperationKind.CLOSE ? List.of("SessionEnd") : List.of("SessionEnd", "SessionDelete")) {
            // These bytes are JSON.stringify([event, operationId]) on the Harness wire.
            String id = "hook-plan-" + HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(
                    ("[\"" + event + "\",\"" + operation.operationId() + "\"]").getBytes(StandardCharsets.UTF_8)));
            var plan = fixture.json.createObjectNode();
            plan.putObject("input").put("hook_event_name", event).put("session_id", fixture.session);
            var planRef = fixture.resource(event + "-plan", "hook-data", plan);
            var resultRef = fixture.resource(event + "-result", "hook-data", fixture.json.createObjectNode());
            var record = fixture.json.createObjectNode().put("hookExecutionId", id).put("occurrenceId", operation.operationId())
                    .put("runtimeSessionId", "original").put("registrationId", "registration").put("eventName", event)
                    .put("ordinal", 0).put("hookId", "__plan__").put("cancelRequested", false);
            record.putNull("onceKey");
            record.set("planRef", planRef);
            record.set("inputRef", planRef);
            record.set("resultRef", resultRef);
            var run = record.putObject("run").put("state", "settled").put("effectId", id).put("execution", "settled");
            run.putObject("definition").put("definitionId", "catalog").put("definitionRevision", 1).put("definitionDigest", "b".repeat(64));
            for (String key : List.of("reason", "executionCallId", "dispatchId", "deliveryId", "runtime", "delivery")) {
                run.putNull(key);
            }
            ManagedHookRecords.requireExecution(record);
            var ref = fixture.resource(event + "-record", "hook-execution", record);
            fixture.jdbc.update("INSERT INTO ma_session_record (tenant_id, workspace_id,"
                    + " session_id, domain, record_id, operation_id, revision, record_resource_id, task_kind, task_state, gmt_create, first_sequence)"
                    + " VALUES ('tenant', 'workspace', ?, 'hook_execution', ?, ?, 1, ?, 'hook', 'settled', 1, 1)",
                    fixture.session, id, "a".repeat(64), ref.path("resourceId").asText());
            receipt.withArray("effects").addObject().put("event", event).set("recordRef", ref);
        }
        if (recover) {
            // recoverEffects synthesizes the receipt from the journal and
            // marks it as its own build (review round 14, R14-2).
            receipt.put("storeSynthesized", true);
            JsonNode recovered = fixture.transactions.execute(ignored -> fixture.lifecycle.recoverEffects(operation));
            assertThat(recovered).isNotNull();
            assertThat(fixture.json.readTree(recovered.toString())).isEqualTo(receipt);
        } else {
            fixture.transactions.executeWithoutResult(ignored -> fixture.lifecycle.saveEffects(operation, receipt));
        }
        assertThat(fixture.json.readTree(fixture.jdbc.queryForObject("SELECT lifecycle_effects_receipt_json FROM ma_operation",
                String.class))).isEqualTo(receipt);
        assertThat(fixture.jdbc.queryForObject("SELECT phase FROM ma_session_head", String.class)).isEqualTo("DRAINING");
        fixture.transactions.executeWithoutResult(ignored -> journal.sealWriter("tenant", fixture.session, "w".repeat(32),
                new ManagedSessionStoreModels.SealWriterRequest("workspace", "original", writer.writerGeneration()),
                WorkspaceLifecycleStore.authority(operation)));
        fixture.transactions.executeWithoutResult(ignored -> fixture.lifecycle.verifyCompletion(operation));
    }

    private JsonNode commitHookDefinition(Fixture fixture, long writerGeneration, long revision) throws Exception {
        var stored = fixture.json.createObjectNode().put("toolProfile", "hosted-workspace-files/1");
        stored.putObject("hookCatalog").put("catalogId", "catalog").put("catalogRevision", revision)
                .put("definitionDigest", "b".repeat(64));
        byte[] definition = fixture.json.writeValueAsBytes(stored);
        String digest = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(definition));
        var header = fixture.json.createObjectNode().put("subtype", "managed_session_header_v1");
        header.putObject("managedSession").putObject("definitionRef").put("resourceId", "definition")
                .put("kind", "managed-definition").put("schemaVersion", 1).put("byteLength", definition.length).put("digest", digest);
        byte[] bytes = ("{\"subtype\":\"session_execution_engine\"}\n" + header + "\n").getBytes(StandardCharsets.UTF_8);
        var commit = new ManagedSessionStoreModels.CommitTransactionRequest("workspace", "original", writerGeneration,
                0, 0, "transaction", "session.create", "command", "a".repeat(64), 0, 0, 0, null, null, null, 0, null, 2,
                Base64.getEncoder().encodeToString(bytes), HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes)),
                List.of(new ManagedSessionStoreModels.CommitResource("definition", "managed-definition", 1,
                        definition.length, digest, Base64.getEncoder().encodeToString(definition))));
        fixture.transactions.execute(ignored -> com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(fixture.jdbc).commit("tenant", fixture.session, "w".repeat(32), commit));
        return header.path("managedSession").path("definitionRef");
    }

    @ParameterizedTest
    @MethodSource("hookReceiptPaths")
    void aLegacyPinWithoutARegistrationNeedsNoLifecycleHookEffects(OperationKind kind, boolean recover) throws Exception {
        var fixture = fixture();
        var journal = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(fixture.jdbc);
        var writer = fixture.transactions.execute(ignored -> journal.acquireWriter("tenant", fixture.session,
                "w".repeat(32), new ManagedSessionStoreModels.AcquireWriterRequest("workspace", "original", 60_000L)));
        var definitionRef = commitHookDefinition(fixture, writer.writerGeneration(), 9_007_199_254_740_991L);
        var operation = fixture.admit(kind);
        var receipt = emptyHookReceipt(fixture, operation, definitionRef);
        if (recover) {
            receipt.put("storeSynthesized", true);
            assertThat(fixture.transactions.<JsonNode>execute(ignored -> fixture.lifecycle.recoverEffects(operation))).isEqualTo(receipt);
        } else {
            fixture.transactions.executeWithoutResult(ignored -> fixture.lifecycle.saveEffects(operation, receipt));
        }
        fixture.transactions.executeWithoutResult(ignored -> journal.sealWriter("tenant", fixture.session, "w".repeat(32),
                new ManagedSessionStoreModels.SealWriterRequest("workspace", "original", writer.writerGeneration()),
                WorkspaceLifecycleStore.authority(operation)));
        fixture.transactions.executeWithoutResult(ignored -> fixture.lifecycle.verifyCompletion(operation));
    }

    @Test
    void anExistingRegistrationStillRequiresEffectsForALegacyPin() throws Exception {
        var fixture = fixture();
        var journal = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(fixture.jdbc);
        var writer = fixture.transactions.execute(ignored -> journal.acquireWriter("tenant", fixture.session,
                "w".repeat(32), new ManagedSessionStoreModels.AcquireWriterRequest("workspace", "original", 60_000L)));
        var definitionRef = commitHookDefinition(fixture, writer.writerGeneration(), 9_007_199_254_740_991L);
        var registration = com.alibaba.qwen.code.managedagent.ManagedHookRecordContractTest.fixtures()
                .path("templates").path("hook_registration");
        ManagedHookRecords.requireRegistration(registration);
        var ref = fixture.resource("registration", "managed-hook-registration", registration);
        fixture.jdbc.update("INSERT INTO ma_session_record (tenant_id, workspace_id, session_id, domain, record_id,"
                        + " operation_id, revision, record_resource_id, gmt_create, first_sequence)"
                        + " VALUES ('tenant', 'workspace', ?, 'hook_registration', ?, ?, 1, ?, 1, 1)",
                fixture.session, registration.path("registrationId").asText(), "a".repeat(64), ref.path("resourceId").asText());
        var operation = fixture.admit(OperationKind.DELETE);
        var receipt = emptyHookReceipt(fixture, operation, definitionRef);
        assertMissingHookEffects(fixture, operation, receipt);
    }

    private ObjectNode emptyHookReceipt(Fixture fixture, OperationRecord operation, JsonNode definitionRef) {
        var receipt = fixture.json.createObjectNode().put("protocolVersion", operation.lifecycleProtocolVersion())
                .put("operationId", operation.operationId()).put("kind", operation.kind().name().toLowerCase(java.util.Locale.ROOT));
        receipt.putObject("sessionKey").put("tenantId", operation.tenantId()).put("workspaceId", "workspace")
                .put("sessionId", fixture.session);
        receipt.set("definitionRef", definitionRef);
        receipt.putArray("effects");
        return receipt;
    }

    private void assertMissingHookEffects(Fixture fixture, OperationRecord operation, JsonNode receipt) {
        assertThat(fixture.transactions.<JsonNode>execute(ignored -> fixture.lifecycle.recoverEffects(operation))).isNull();
        assertThatThrownBy(() -> fixture.transactions.executeWithoutResult(ignored -> fixture.lifecycle.saveEffects(operation, receipt)))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_lifecycle_hooks_unsettled"));
    }

    static Stream<Arguments> hookReceiptPaths() {
        return Stream.of(OperationKind.CLOSE, OperationKind.DELETE).flatMap(kind -> Stream.of(false, true).map(recover -> Arguments.of(kind, recover)));
    }

    // A close whose effects were saved before its terminal fail parks the
    // fence in DRAINING with the dead operation still named. The resumed
    // close rebinds that fence and carries the validated receipt, whose
    // hook executions stay in the failed operation's namespace: completion
    // verifies the carried receipt against those records and finishes
    // (review round 13, R13-1).
    @Test
    void aResumedCloseVerifiesTheCarriedReceiptAgainstTheFailedOperationsHooks() throws Exception {
        var fixture = fixture();
        var journal = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(fixture.jdbc);
        var writer = fixture.transactions.execute(ignored -> journal.acquireWriter("tenant", fixture.session,
                "w".repeat(32), new ManagedSessionStoreModels.AcquireWriterRequest("workspace", "original", 60_000L)));
        byte[] definition = "{\"toolProfile\":\"hosted-workspace-files/1\",\"hookCatalog\":{}}".getBytes(StandardCharsets.UTF_8);
        String digest = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(definition));
        var header = fixture.json.createObjectNode().put("subtype", "managed_session_header_v1");
        header.putObject("managedSession").putObject("definitionRef").put("resourceId", "definition")
                .put("kind", "managed-session-definition").put("schemaVersion", 1).put("byteLength", definition.length).put("digest", digest);
        byte[] bytes = ("{\"subtype\":\"session_execution_engine\"}\n" + header + "\n").getBytes(StandardCharsets.UTF_8);
        var commit = new ManagedSessionStoreModels.CommitTransactionRequest("workspace", "original", writer.writerGeneration(),
                0, 0, "transaction", "session.create", "command", "a".repeat(64), 0, 0, 0, null, null, null, 0, null, 2,
                Base64.getEncoder().encodeToString(bytes), HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes)),
                List.of(new ManagedSessionStoreModels.CommitResource("definition", "managed-session-definition", 1,
                        definition.length, digest, Base64.getEncoder().encodeToString(definition))));
        fixture.transactions.execute(ignored -> journal.commit("tenant", fixture.session, "w".repeat(32), commit));
        var first = fixture.admit(OperationKind.CLOSE);
        // The SessionEnd hook execution was recorded under the first
        // operation's occurrence namespace.
        String occurrence = "hook-plan-" + HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(
                ("[\"SessionEnd\",\"" + first.operationId() + "\"]").getBytes(StandardCharsets.UTF_8)));
        var plan = fixture.json.createObjectNode();
        plan.putObject("input").put("hook_event_name", "SessionEnd").put("session_id", fixture.session);
        var planRef = fixture.resource("SessionEnd-plan", "hook-data", plan);
        var resultRef = fixture.resource("SessionEnd-result", "hook-data", fixture.json.createObjectNode());
        var record = fixture.json.createObjectNode().put("hookExecutionId", occurrence).put("occurrenceId", first.operationId())
                .put("runtimeSessionId", "original").put("registrationId", "registration").put("eventName", "SessionEnd")
                .put("ordinal", 0).put("hookId", "__plan__").put("cancelRequested", false);
        record.putNull("onceKey");
        record.set("planRef", planRef);
        record.set("inputRef", planRef);
        record.set("resultRef", resultRef);
        var run = record.putObject("run").put("state", "settled").put("effectId", occurrence).put("execution", "settled");
        run.putObject("definition").put("definitionId", "catalog").put("definitionRevision", 1).put("definitionDigest", "b".repeat(64));
        for (String key : List.of("reason", "executionCallId", "dispatchId", "deliveryId", "runtime", "delivery")) {
            run.putNull(key);
        }
        ManagedHookRecords.requireExecution(record);
        var ref = fixture.resource("SessionEnd-record", "hook-execution", record);
        fixture.jdbc.update("INSERT INTO ma_session_record (tenant_id, workspace_id,"
                + " session_id, domain, record_id, operation_id, revision, record_resource_id, task_kind, task_state, gmt_create, first_sequence)"
                + " VALUES ('tenant', 'workspace', ?, 'hook_execution', ?, ?, 1, ?, 'hook', 'settled', 1, 1)",
                fixture.session, occurrence, "a".repeat(64), ref.path("resourceId").asText());
        // The first close persists its effects — the fence moves to
        // DRAINING — and only then fails terminally; the writer is sealed
        // first so the resumed completion's writer check can pass.
        JsonNode effects = fixture.transactions.execute(ignored -> fixture.lifecycle.recoverEffects(first));
        assertThat(effects.path("effects").size()).isOne();
        assertThat(fixture.jdbc.queryForObject("SELECT phase FROM ma_session_head", String.class)).isEqualTo("DRAINING");
        fixture.transactions.executeWithoutResult(ignored -> journal.sealWriter("tenant", fixture.session, "w".repeat(32),
                new ManagedSessionStoreModels.SealWriterRequest("workspace", "original", writer.writerGeneration()),
                WorkspaceLifecycleStore.authority(first)));
        fixture.transactions.executeWithoutResult(ignored -> fixture.store.failOperation("tenant", fixture.session,
                first.operationId(), "worker", first.claimGeneration(), "session_close_completion_unsettled"));
        assertThat(fixture.jdbc.queryForObject("SELECT operation_id FROM ma_session_head", String.class))
                .isEqualTo(first.operationId());

        String secondId = fixture.transactions.execute(ignored -> fixture.store.beginWorkspaceLifecycle("tenant",
                fixture.session, OperationKind.CLOSE, "owner", "b".repeat(64), "close-2", "digest", true, 1)
                .operation().operationId());
        var second = fixture.transactions.execute(ignored -> fixture.store.claimOperation("tenant", fixture.session,
                secondId, "worker", Duration.ofSeconds(30)).orElseThrow());
        // The DRAINING fence rebound to the resumed close, and the carried
        // receipt still names the failed operation that ran the hooks.
        assertThat(fixture.jdbc.queryForObject("SELECT operation_id FROM ma_session_head", String.class))
                .isEqualTo(secondId);
        assertThat(fixture.jdbc.queryForObject("SELECT phase FROM ma_session_head", String.class)).isEqualTo("DRAINING");
        JsonNode recovered = fixture.transactions.execute(ignored -> fixture.lifecycle.recoverEffects(second));
        assertThat(fixture.json.readTree(recovered.toString()))
                .isEqualTo(fixture.json.readTree(effects.toString()));
        assertThat(fixture.transactions.<Boolean>execute(ignored -> fixture.store.completeOperation("tenant", fixture.session,
                secondId, "worker", second.claimGeneration(), true))).isTrue();
        assertThat(fixture.store.requireSession("tenant", fixture.session).status()).isEqualTo("CLOSED");
    }

    @Test
    void detachOnlyAuthorizationAcceptsOriginalExpiredOrSealedWriterAfterEffects() throws Exception {
        var fixture = fixture();
        // D3: the detach-only writer mechanics (lease cleared after effects,
        // expired/sealed writer cleanup) are v1 single-phase behavior, so the
        // witness rides external-files on protocol 1.
        fixture.externalFiles();
        var journal = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(fixture.jdbc);
        var writer = fixture.transactions.execute(ignored -> journal.acquireWriter("tenant", fixture.session,
                "w".repeat(32), new ManagedSessionStoreModels.AcquireWriterRequest("workspace", "original", 60_000L)));
        byte[] definition = "{\"toolProfile\":\"hosted-workspace-external-files/1\"}".getBytes(StandardCharsets.UTF_8);
        String digest = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(definition));
        var header = new ObjectMapper().createObjectNode().put("subtype", "managed_session_header_v1");
        header.putObject("managedSession").putObject("definitionRef").put("resourceId", "definition")
                .put("kind", "managed-session-definition").put("schemaVersion", 1).put("byteLength", definition.length).put("digest", digest);
        byte[] bytes = ("{\"subtype\":\"session_execution_engine\"}\n" + header + "\n").getBytes(StandardCharsets.UTF_8);
        var commit = new ManagedSessionStoreModels.CommitTransactionRequest("workspace", "original", writer.writerGeneration(),
                0, 0, "transaction", "session.create", "command", "a".repeat(64), 0, 0, 0, null, null, null, 0, null, 2,
                Base64.getEncoder().encodeToString(bytes), HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes)),
                List.of(new ManagedSessionStoreModels.CommitResource("definition", "managed-session-definition", 1,
                        definition.length, digest, Base64.getEncoder().encodeToString(definition))));
        fixture.transactions.execute(ignored -> journal.commit("tenant", fixture.session, "w".repeat(32), commit));
        var operation = fixture.admit(OperationKind.DELETE, 1);
        var authority = WorkspaceLifecycleStore.authority(operation);
        var cleanup = new ManagedSessionStoreModels.AuthorizeLifecycleRequest("workspace", "original", writer.writerGeneration());
        assertThatThrownBy(() -> fixture.transactions.executeWithoutResult(ignored -> journal.authorizeLifecycle(
                "tenant", fixture.session, "w".repeat(32), cleanup, authority))).hasMessageContaining("blocked");
        assertThat(fixture.transactions.<com.fasterxml.jackson.databind.JsonNode>execute(ignored -> fixture.lifecycle.recoverEffects(operation)))
                .isNotNull();
        fixture.jdbc.update("UPDATE ma_session_head SET writer_lease_until = ?", new java.sql.Timestamp(0));
        assertThat(journal.hasLiveWriter("tenant", fixture.session)).isFalse();
        fixture.transactions.executeWithoutResult(ignored -> journal.authorizeLifecycle("tenant", fixture.session, "w".repeat(32), cleanup, authority));
        var dispatch = new ManagedSessionStoreModels.AuthorizeLifecycleRequest("workspace", "original", writer.writerGeneration(), "delete");
        assertThatThrownBy(() -> fixture.transactions.executeWithoutResult(ignored -> journal.authorizeLifecycle(
                "tenant", fixture.session, "w".repeat(32), dispatch, authority))).hasMessageContaining("writer");
        assertThatThrownBy(() -> fixture.transactions.executeWithoutResult(ignored -> journal.renewWriter("tenant", fixture.session, "w".repeat(32),
                new ManagedSessionStoreModels.RenewWriterRequest("workspace", "original", writer.writerGeneration(), 60_000L), authority)))
                .hasMessageContaining("writer");
        assertThatThrownBy(() -> fixture.transactions.executeWithoutResult(ignored -> journal.authorizeLifecycle(
                "tenant", fixture.session, "x".repeat(32), cleanup, authority))).hasMessageContaining("writer");
        assertThatThrownBy(() -> fixture.transactions.executeWithoutResult(ignored -> journal.authorizeLifecycle("tenant", fixture.session,
                "w".repeat(32), new ManagedSessionStoreModels.AuthorizeLifecycleRequest("workspace", "original", writer.writerGeneration() + 1),
                authority))).hasMessageContaining("writer");
        fixture.transactions.executeWithoutResult(ignored -> journal.sealWriter("tenant", fixture.session, "w".repeat(32),
                new ManagedSessionStoreModels.SealWriterRequest("workspace", "original", writer.writerGeneration()), authority));
        fixture.transactions.executeWithoutResult(ignored -> journal.authorizeLifecycle("tenant", fixture.session, "w".repeat(32), cleanup, authority));
        assertThatThrownBy(() -> fixture.transactions.executeWithoutResult(ignored -> journal.authorizeLifecycle(
                "tenant", fixture.session, "w".repeat(32), dispatch, authority))).hasMessageContaining("writer");
        fixture.jdbc.update("UPDATE ma_operation SET claim_until = 0");
        assertThatThrownBy(() -> fixture.transactions.executeWithoutResult(ignored -> journal.authorizeLifecycle(
                "tenant", fixture.session, "w".repeat(32), cleanup, authority))).hasMessageContaining("blocked");
    }

    @Test
    void legacyCloseKeepsItsOriginalHookPathButCannotAdmitOrdinaryWork() {
        var fixture = fixture();
        var journal = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(fixture.jdbc);
        var writer = fixture.transactions.execute(ignored -> journal.acquireWriter("tenant", fixture.session,
                "w".repeat(32), new ManagedSessionStoreModels.AcquireWriterRequest("workspace", "original", 60_000L)));
        String id = fixture.transactions.execute(ignored -> fixture.store.beginWorkspaceLifecycle("tenant", fixture.session,
                OperationKind.CLOSE, "owner", "a".repeat(64), "legacy", "digest", true).operation().operationId());
        var operation = fixture.transactions.execute(ignored -> fixture.store.claimOperation("tenant", fixture.session, id,
                "worker", Duration.ofSeconds(30)).orElseThrow());
        fixture.bindings.requestHarnessDrain("tenant", fixture.session);
        assertThat(operation.lifecycleProtocolVersion()).isZero();
        var ordinary = new ManagedSessionStoreModels.AuthorizeLifecycleRequest("workspace", "original", writer.writerGeneration());
        var legacy = new ManagedSessionStoreModels.AuthorizeLifecycleRequest("workspace", "original", writer.writerGeneration(), "legacy-close");
        assertThatThrownBy(() -> fixture.transactions.executeWithoutResult(ignored -> journal.authorizeOrdinary("tenant", fixture.session,
                "w".repeat(32), ordinary))).hasMessageContaining("admission is closed");
        fixture.transactions.executeWithoutResult(ignored -> journal.authorizeOrdinary("tenant", fixture.session, "w".repeat(32), legacy));
        fixture.bindings.requireHookAdmission(fixture.scope(), fixture.session, null);
        assertThatThrownBy(() -> fixture.bindings.requireHarnessAdmission(fixture.scope(), fixture.session, null))
                .hasMessageContaining("closed");
        var execution = com.alibaba.qwen.code.managedagent.VerificationFixtures.configure(new JdbcWorkspaceExecutionStore(fixture.jdbc, new DataSourceTransactionManager(fixture.jdbc.getDataSource())));
        execution.authorizeLegacyClose(fixture.store.requireSession("tenant", fixture.session));
        fixture.jdbc.update("UPDATE ma_workspace_access SET role = 'READER'");
        assertThatThrownBy(() -> execution.authorizeLegacyClose(fixture.store.requireSession("tenant", fixture.session)))
                .hasMessageContaining("unavailable");
        fixture.jdbc.update("UPDATE ma_workspace_access SET role = 'OPERATOR'");
        execution.authorizeLegacyClose(fixture.store.requireSession("tenant", fixture.session));
        fixture.jdbc.update("UPDATE ma_operation SET claim_until = 0");
        assertThatThrownBy(() -> fixture.transactions.executeWithoutResult(ignored -> journal.authorizeOrdinary("tenant", fixture.session,
                "w".repeat(32), legacy))).hasMessageContaining("admission is closed");
    }

    @Test
    void l3FenceCannotUseTheLegacyCloseException() {
        var fixture = fixture();
        var journal = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(fixture.jdbc);
        var writer = fixture.transactions.execute(ignored -> journal.acquireWriter("tenant", fixture.session,
                "w".repeat(32), new ManagedSessionStoreModels.AcquireWriterRequest("workspace", "original", 60_000L)));
        fixture.admit(OperationKind.CLOSE);
        var legacy = new ManagedSessionStoreModels.AuthorizeLifecycleRequest("workspace", "original", writer.writerGeneration(), "legacy-close");
        // D3: a v2 claim names the fence (workspace_lifecycle_claim_fenced)
        // before the legacy admission-closed message; the legacy-close
        // exception still cannot admit ordinary work.
        assertThatThrownBy(() -> fixture.transactions.executeWithoutResult(ignored -> journal.authorizeOrdinary("tenant", fixture.session,
                "w".repeat(32), legacy))).isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_lifecycle_claim_fenced"));
        assertThatThrownBy(() -> fixture.bindings.requireHookAdmission(fixture.scope(), fixture.session, null)).hasMessageContaining("closed");
        fixture.bindings.requestHarnessDrain("tenant", fixture.session);
        assertThatThrownBy(() -> fixture.bindings.requireHookAdmission(fixture.scope(), fixture.session, null)).hasMessageContaining("closed");
    }
    @Test
    void lifecycleAttachmentCannotDetachBeforeEffectsAreSaved() {
        var fixture = fixture();
        var journal = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(fixture.jdbc);
        var writer = fixture.transactions.execute(ignored -> journal.acquireWriter("tenant", fixture.session,
                "w".repeat(32), new ManagedSessionStoreModels.AcquireWriterRequest("workspace", "original", 60_000L)));
        var operation = fixture.admit(OperationKind.DELETE);
        var unverified = new ObjectMapper().createObjectNode().put("protocolVersion", 1)
                .put("operationId", operation.operationId()).put("kind", "delete").put("neverInitialized", true);
        unverified.putObject("sessionKey").put("tenantId", "tenant").put("workspaceId", "workspace").put("sessionId", fixture.session);
        unverified.putArray("effects");
        assertThatThrownBy(() -> fixture.transactions.executeWithoutResult(ignored -> fixture.lifecycle.saveEffects(operation, unverified)))
                .hasMessageContaining("blocked");
        var request = new ManagedSessionStoreModels.AuthorizeLifecycleRequest("workspace", "original", writer.writerGeneration());
        fixture.transactions.executeWithoutResult(ignored -> journal.authorizeLifecycle("tenant", fixture.session,
                "w".repeat(32), new ManagedSessionStoreModels.AuthorizeLifecycleRequest("workspace", "original", writer.writerGeneration(), "delete"),
                WorkspaceLifecycleStore.authority(operation)));
        assertThatThrownBy(() -> fixture.transactions.executeWithoutResult(ignored -> journal.authorizeLifecycle("tenant", fixture.session,
                "w".repeat(32), request, WorkspaceLifecycleStore.authority(operation)))).hasMessageContaining("blocked");
        assertThat(journal.hasLiveWriter("tenant", fixture.session)).isTrue();
        assertThat(fixture.jdbc.queryForObject("SELECT phase FROM ma_session_head", String.class)).isEqualTo("LIFECYCLE_ONLY");
    }

    @Test
    void completedBootstrapWithoutTheOriginalHeaderIsNotNeverInitializedEvidence() {
        var fixture = fixture();
        var operation = fixture.admit(OperationKind.DELETE);
        fixture.jdbc.update("UPDATE ma_session SET harness_boot_id = 'original-boot'");
        assertThat(fixture.transactions.<com.fasterxml.jackson.databind.JsonNode>execute(ignored -> fixture.lifecycle.recoverEffects(operation))).isNull();
        assertThat(fixture.jdbc.queryForObject("SELECT lifecycle_effects_receipt_json FROM ma_operation", String.class)).isNull();
        assertThat(fixture.jdbc.queryForObject("SELECT phase FROM ma_session_head", String.class)).isEqualTo("LIFECYCLE_ONLY");
    }

    @Test
    void sharedRuntimeSessionsBlockTheNeverInitializedReceipt() throws Exception {
        var fixture = fixture();
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "workspace");
        var request = new RuntimeProvisionRequest(scope, null, "local-process", "storage");
        var initial = fixture.bindings.findOrCreate(request);
        var claimed = fixture.bindings.claimOperation(initial.getBindingId(), "setup", Duration.ofSeconds(10));
        var seed = claimed.getProvisionSeed();
        var lease = new RuntimeLease(seed.getProvisionalRuntimeId(), java.net.URI.create("http://127.0.0.1:9999"),
                seed.getToken(), seed.getLeaseId(), seed.getEpoch());
        var handle = new RuntimeResourceHandle("local-process", 2, java.util.Map.of("resource", "original"));
        var attested = fixture.bindings.compareAndSet(claimed,
                claimed.withAttestation(lease, handle, java.time.Instant.now(), java.time.Instant.now()));
        var binding = fixture.bindings.releaseOperation(attested.getBindingId(), "setup", attested.getOperationGeneration());
        var sessions = new JdbcRuntimeSessionRepository(fixture.jdbc.getDataSource());
        fixture.bindings.admitSession(sessions, new RuntimeSessionRecord(
                new RuntimeSession(fixture.session, UUID.randomUUID().toString(), "bootstrap", scope), binding.getBindingId(),
                binding.getGeneration(), RuntimeSessionRecord.State.ACQUIRING, 0, java.time.Instant.now()));
        fixture.jdbc.update("UPDATE ma_session SET tool_profile = ?", WorkspaceToolProfiles.SHELL);
        String id = fixture.transactions.execute(ignored -> fixture.store.beginWorkspaceLifecycle("tenant", fixture.session,
                OperationKind.DELETE, "owner", "a".repeat(64), "operation", "digest", true, 2).operation().operationId());
        var operation = fixture.transactions.execute(ignored -> fixture.store.claimOperation("tenant", fixture.session, id,
                "worker", Duration.ofSeconds(30)).orElseThrow());
        assertThat(fixture.transactions.<JsonNode>execute(ignored -> fixture.lifecycle.recoverEffects(operation))).isNull();
        assertThat(fixture.jdbc.queryForObject("SELECT lifecycle_effects_receipt_json FROM ma_operation", String.class)).isNull();
    }

    @Test
    void emptySessionCompletesAtomicallyOnlyAfterEffectsAndPermanentFence() {
        var fixture = fixture();
        OperationRecord operation = fixture.admit(OperationKind.DELETE);
        assertThat(fixture.jdbc.queryForObject("SELECT phase FROM ma_session_head", String.class))
                .isEqualTo("LIFECYCLE_ONLY");
        assertThatThrownBy(() -> fixture.transactions.execute(ignored -> fixture.store.completeOperation(
                "tenant", fixture.session, operation.operationId(), "worker", operation.claimGeneration(), true)))
                .hasMessageContaining("blocked");
        var effects = fixture.transactions.execute(ignored -> fixture.lifecycle.recoverEffects(operation));
        assertThat(effects.path("neverInitialized").asBoolean()).isTrue();
        assertThat(fixture.jdbc.queryForObject("SELECT receipt_id FROM ma_operation", String.class)).isNull();
        assertThat(fixture.jdbc.queryForObject("SELECT phase FROM ma_session_head", String.class))
                .isEqualTo("DRAINING");
        assertThat(fixture.transactions.<Boolean>execute(ignored -> fixture.store.completeOperation(
                "tenant", fixture.session, operation.operationId(), "worker", operation.claimGeneration(), true))).isTrue();
        assertThat(fixture.store.requireSession("tenant", fixture.session).status()).isEqualTo("DELETED");
        assertThat(fixture.jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE retirement_operation_id IS NOT NULL", Integer.class)).isOne();
        assertThat(fixture.store.findOperation("tenant", fixture.session, operation.operationId()).orElseThrow().receiptId()).isNotNull();
    }

    @Test
    void expiredClaimCannotSaveEffectsOrAdmitRuntimeAndTakeoverKeepsOperationIdentity() {
        var fixture = fixture();
        OperationRecord first = fixture.admit(OperationKind.DELETE);
        RuntimeScope scope = fixture.scope();
        fixture.bindings.requireHarnessAdmission(scope, fixture.session, WorkspaceLifecycleStore.authority(first));
        assertThatThrownBy(() -> fixture.bindings.requireHarnessAdmission(scope, fixture.session, null))
                .hasMessageContaining("closed");
        fixture.jdbc.update("UPDATE ma_operation SET claim_until = 0");
        OperationRecord second = fixture.transactions.execute(ignored -> fixture.store.claimOperation(
                "tenant", fixture.session, first.operationId(), "second", Duration.ofSeconds(30)).orElseThrow());
        assertThat(second.claimGeneration()).isGreaterThan(first.claimGeneration());
        assertThatThrownBy(() -> fixture.bindings.requireHarnessAdmission(scope, fixture.session, WorkspaceLifecycleStore.authority(first)))
                .hasMessageContaining("closed");
        assertThatThrownBy(() -> fixture.transactions.execute(ignored -> fixture.lifecycle.recoverEffects(first)))
                .hasMessageContaining("blocked");
        fixture.bindings.requireHarnessAdmission(scope, fixture.session, WorkspaceLifecycleStore.authority(second));
        assertThat(fixture.transactions.<com.fasterxml.jackson.databind.JsonNode>execute(ignored -> fixture.lifecycle.recoverEffects(second))).isNotNull();
        assertThat(fixture.transactions.<Boolean>execute(ignored -> fixture.store.completeOperation(
                "tenant", fixture.session, first.operationId(), "worker", first.claimGeneration(), true))).isFalse();
    }

    @Test
    void releasedBindingWithoutOriginalStopProofCannotComplete() {
        var fixture = fixture();
        // Keep the protocol 1 external-files stop-proof witness independent of
        // v2 resource verification.
        fixture.externalFiles();
        var binding = fixture.bindings.findOrCreate(new RuntimeProvisionRequest(fixture.scope(), fixture.session));
        fixture.jdbc.update("UPDATE ma_runtime_binding SET binding_state = 'RELEASED' WHERE binding_id = ?", binding.getBindingId());
        OperationRecord operation = fixture.admit(OperationKind.DELETE, 1);
        fixture.transactions.execute(ignored -> fixture.lifecycle.recoverEffects(operation));
        assertThatThrownBy(() -> fixture.transactions.execute(ignored -> fixture.store.completeOperation(
                "tenant", fixture.session, operation.operationId(), "worker", operation.claimGeneration(), true)))
                .hasMessageContaining("proof");
        assertThat(fixture.store.requireSession("tenant", fixture.session).status()).isEqualTo("DELETING");
        assertThat(fixture.jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE retirement_operation_id IS NOT NULL", Integer.class)).isZero();
    }

    Fixture fixture() {
        return new Fixture();
    }

    @Test
    void terminalPublicTurnWithoutJournalSettlementStillBlocksClose() throws Exception {
        var fixture = fixture();
        String turn = fixture.transactions.execute(ignored -> fixture.store.insertTurnCommand("tenant", "SUBMIT_TURN",
                "original-prompt", "digest", fixture.session, List.of(), "payload", "owner").turnId());
        fixture.transactions.execute(ignored -> fixture.store.claimTurn("tenant", fixture.session, turn,
                "dispatch-owner", Duration.ofMinutes(1)));
        fixture.transactions.executeWithoutResult(ignored -> fixture.store.failTurn("tenant", fixture.session, turn,
                "dispatch-owner", "managed_runtime_recovery_blocked", "shell_in_flight"));
        assertThat(fixture.store.findTurn("tenant", fixture.session, turn).orElseThrow().status()).isEqualTo("FAILED");
        assertThat(fixture.jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_record WHERE record_kind = 'ACTION'"
                + " AND state = 'requested'", Integer.class)).isZero();

        var journal = new ExtensionRecordJournal(com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(fixture.jdbc), "tenant", "workspace", fixture.session);
        fixture.transactions.executeWithoutResult(ignored -> journal.open());
        byte[] genesis = fixture.jdbc.queryForObject("SELECT record_bytes FROM ma_session_journal_tx"
                + " WHERE journal_revision = 1", byte[].class);
        String prompt = fixture.store.findTurn("tenant", fixture.session, turn).orElseThrow().promptId();
        var request = fixture.promptCommit(prompt, false);
        fixture.transactions.executeWithoutResult(ignored -> com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(fixture.jdbc).commit(
                "tenant", fixture.session, "extension-writer-token-0123456789", request));
        assertThat(fixture.jdbc.queryForObject("SELECT journal_revision FROM ma_session_head", Long.class)).isEqualTo(2L);
        assertThat(fixture.jdbc.queryForObject("SELECT record_bytes FROM ma_session_journal_tx"
                + " WHERE journal_revision = 1", byte[].class)).isEqualTo(genesis);

        var cancel = fixture.transactions.execute(ignored -> fixture.store.insertCancelCommand("tenant", "CANCEL_TURN",
                "cancel-failed-turn", "digest", fixture.session, turn, "owner"));
        assertThat(cancel.commandEffect()).isFalse();
        var operations = fixture.jdbc.queryForList("SELECT operation_ref FROM ma_operation", String.class);
        assertThatThrownBy(() -> fixture.transactions.executeWithoutResult(ignored -> {
            try {
                fixture.store.beginWorkspaceLifecycle("tenant", fixture.session, OperationKind.CLOSE, "owner",
                        "a".repeat(64), "close-failed-turn", "digest", true, 2);
            } catch (ManagedAgentException refusal) {
                assertThat(fixture.jdbc.queryForList("SELECT operation_ref FROM ma_operation", String.class))
                        .containsExactlyInAnyOrderElementsOf(operations);
                throw refusal;
            }
        })).isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("turn_active"));
        assertThat(fixture.jdbc.queryForList("SELECT operation_ref FROM ma_operation", String.class))
                .containsExactlyInAnyOrderElementsOf(operations);
        assertThat(fixture.store.findTurn("tenant", fixture.session, turn).orElseThrow().status()).isEqualTo("FAILED");
    }

    @ParameterizedTest
    @ValueSource(strings = {"pr_event", "automation"})
    void activeInputBlocksCloseAndDeleteUntilItsTurnSettles(String source) throws Exception {
        var fixture = fixture();
        fixture.jdbc.update("UPDATE ma_session SET tool_profile = ?", WorkspaceToolProfiles.SHELL);
        var journal = new ExtensionRecordJournal(com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(fixture.jdbc),
                "tenant", "workspace", fixture.session);
        fixture.transactions.executeWithoutResult(ignored -> journal.open());
        String turn = source + "-turn";
        var accepted = fixture.promptCommit(turn, false, source);
        fixture.transactions.executeWithoutResult(ignored -> journal.commit(accepted));
        var active = accepted;
        if ("automation".equals(source)) {
            var attempt = fixture.json.createObjectNode().put("attemptId", turn + ":main:" + UUID.randomUUID()).put("state", "started");
            attempt.putObject("routeRef").put("kind", "managed-hosted-model-route");
            var started = fixture.nextEvent(accepted, "model.attempt", attempt);
            fixture.transactions.executeWithoutResult(ignored -> journal.commit(started));
            active = started;
        }
        assertThatThrownBy(() -> fixture.transactions.executeWithoutResult(ignored -> fixture.store.beginWorkspaceLifecycle(
                "tenant", fixture.session, OperationKind.CLOSE, "owner", "a".repeat(64), "close-active", "digest", true, 2)))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("turn_active"));
        assertThatThrownBy(() -> fixture.transactions.executeWithoutResult(ignored -> fixture.store.beginWorkspaceLifecycle(
                "tenant", fixture.session, OperationKind.DELETE, "owner", "a".repeat(64), "delete-active", "digest", true, 2)))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("turn_active"));
        var settled = fixture.nextEvent(active, "turn.settled", fixture.json.createObjectNode().put("turnId", turn).put("outcome", "completed"));
        fixture.transactions.executeWithoutResult(ignored -> journal.commit(settled));
        var admission = fixture.transactions.execute(ignored -> fixture.store.beginWorkspaceLifecycle(
                "tenant", fixture.session, OperationKind.CLOSE, "owner", "a".repeat(64), "close-settled", "digest", true, 2));
        assertThat(admission).isNotNull();
    }

    @ParameterizedTest
    @ValueSource(strings = {"channel", "automation"})
    void queuedWakeInputDoesNotBlockClose(String source) throws Exception {
        var fixture = fixture();
        fixture.jdbc.update("UPDATE ma_session SET tool_profile = ?", WorkspaceToolProfiles.SHELL);
        var journal = new ExtensionRecordJournal(com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(fixture.jdbc),
                "tenant", "workspace", fixture.session);
        fixture.transactions.executeWithoutResult(ignored -> journal.open());
        var accepted = fixture.promptCommit("queued-turn", false, source);
        fixture.transactions.executeWithoutResult(ignored -> com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(fixture.jdbc)
                .commit("tenant", fixture.session, "extension-writer-token-0123456789", accepted));
        var admission = fixture.transactions.execute(ignored -> fixture.store.beginWorkspaceLifecycle(
                "tenant", fixture.session, OperationKind.CLOSE, "owner", "a".repeat(64), "close-queued", "digest", true, 2));
        assertThat(admission).isNotNull();
    }

    @ParameterizedTest
    @org.junit.jupiter.params.provider.ValueSource(strings = {"expired-idle", "sealed-idle", "live-idle",
            "expired-pending", "expired-settled", "expired-other-settled", "expired-compacted", "missing-head", "stale-dispatch", "admitted",
            "expired-monitor-v1", "expired-monitor-v2", "sealed-other-settled-cleanup", "sealed-accepted-settled-cleanup"})
    void unacknowledgedCancellationRequiresFencedWriterAndIdleJournal(String cut) throws Exception {
        var fixture = fixture();
        var journal = new ExtensionRecordJournal(com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(fixture.jdbc), "tenant", "workspace", fixture.session);
        fixture.transactions.executeWithoutResult(ignored -> journal.open());
        byte[] genesis = fixture.jdbc.queryForObject("SELECT record_bytes FROM ma_session_journal_tx"
                + " WHERE journal_revision = 1", byte[].class);
        String turn = fixture.transactions.execute(ignored -> fixture.store.insertTurnCommand("tenant", "SUBMIT_TURN",
                "ambiguous-prompt", "digest", fixture.session, List.of(), "payload", "owner").turnId());
        fixture.transactions.execute(ignored -> fixture.store.claimTurn("tenant", fixture.session, turn,
                "dispatch-owner", Duration.ofMinutes(1)));
        fixture.transactions.executeWithoutResult(ignored -> fixture.store.markSubmissionAttempted("tenant", fixture.session,
                turn, "dispatch-owner"));
        var cancel = fixture.transactions.execute(ignored -> fixture.store.insertCancelCommand("tenant", "CANCEL_TURN",
                "cancel-ambiguous", "digest", fixture.session, turn, "owner"));
        boolean cleanupOwed = cut.endsWith("-cleanup");
        switch (cut) {
            case "sealed-idle" -> fixture.jdbc.update("UPDATE ma_session_head SET state = 'SEALED'");
            case "expired-pending", "expired-settled", "expired-other-settled", "expired-monitor-v1", "expired-monitor-v2",
                    "sealed-other-settled-cleanup", "sealed-accepted-settled-cleanup" -> {
                boolean monitor = cut.startsWith("expired-monitor");
                if ("expired-monitor-v2".equals(cut)) {
                    fixture.jdbc.update("UPDATE ma_session SET tool_profile = ?", WorkspaceToolProfiles.SHELL);
                } else if ("expired-monitor-v1".equals(cut)) {
                    // D3: the v1 monitor-blocking witness rides external-files
                    // (ordinary files is v2 now, where monitor is non-blocking).
                    // The turn was already admitted on files before the switch.
                    fixture.jdbc.update("UPDATE ma_session SET tool_profile = ?", WorkspaceToolProfiles.EXTERNAL_FILES);
                }
                String prompt = cut.contains("other-settled") || monitor ? "other-prompt"
                        : fixture.store.findTurn("tenant", fixture.session, turn).orElseThrow().promptId();
                var request = fixture.promptCommit(prompt, !"expired-pending".equals(cut) && !monitor,
                        monitor ? "monitor" : "user", cleanupOwed);
                fixture.transactions.executeWithoutResult(ignored -> com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(fixture.jdbc).commit(
                        "tenant", fixture.session, "extension-writer-token-0123456789", request));
                assertThat(fixture.jdbc.queryForObject("SELECT journal_revision FROM ma_session_head", Long.class)).isEqualTo(2L);
                if (cleanupOwed) {
                    fixture.jdbc.update("UPDATE ma_session_head SET state = 'SEALED'");
                }
            }
            case "expired-compacted" -> fixture.jdbc.update("UPDATE ma_session_head SET compacted_through_revision = 1");
            case "missing-head" -> fixture.jdbc.update("DELETE FROM ma_session_head");
            case "stale-dispatch" -> fixture.jdbc.update("UPDATE ma_turn SET dispatch_lease_until = 0");
            case "admitted" -> fixture.jdbc.update("UPDATE ma_turn SET harness_event_epoch = 'old-epoch'");
            default -> assertThat(cut).isIn("expired-idle", "live-idle");
        }
        if (!"live-idle".equals(cut)) {
            fixture.jdbc.update("UPDATE ma_session_head SET writer_lease_until = 0");
        }
        assertThat(fixture.jdbc.queryForObject("SELECT record_bytes FROM ma_session_journal_tx"
                + " WHERE journal_revision = 1", byte[].class)).isEqualTo(genesis);
        boolean expected = List.of("expired-idle", "sealed-idle", "expired-other-settled", "expired-monitor-v2",
                "sealed-other-settled-cleanup").contains(cut);
        assertThat(fixture.transactions.<Boolean>execute(ignored -> fixture.store.cancelUnadmittedTurn("tenant",
                fixture.session, turn, "dispatch-owner"))).isEqualTo(expected);
        var result = fixture.store.findTurn("tenant", fixture.session, turn).orElseThrow();
        assertThat(result.status()).isEqualTo(expected ? "CANCELLED" : "CANCELLING");
        assertThat(result.submissionAttempted()).isEqualTo(!expected);
        assertThat(fixture.jdbc.queryForObject("SELECT COUNT(*) FROM ma_public_event WHERE event_type = 'turn.cancelled'",
                Integer.class)).isEqualTo(expected ? 1 : 0);
        assertThat(fixture.store.findOperation("tenant", fixture.session, cancel.operationId()).orElseThrow().state())
                .isEqualTo(expected ? "COMPLETED" : "PENDING");
        if (cleanupOwed) {
            assertThat(fixture.jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource_ref WHERE owner_kind = 'HOSTED_CLEANUP'",
                    Integer.class)).isEqualTo(1);
            assertThatThrownBy(() -> fixture.transactions.executeWithoutResult(ignored ->
                    JdbcWorkspaceLifecycleStore.requireIdleJournal(fixture.jdbc, fixture.json, "tenant", fixture.session)))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("turn_active"));
        }
    }

    static final class Fixture {
        final JdbcTemplate jdbc;
        final ObjectMapper json = new ObjectMapper();
        final TransactionTemplate transactions;
        final ManagedAgentStore store;
        final JdbcWorkspaceLifecycleStore lifecycle;
        final JdbcRuntimeBindingRepository bindings;
        final String session;

        Fixture() {
            this(h2());
        }

        private static javax.sql.DataSource h2() {
            var source = new JdbcDataSource();
            source.setURL("jdbc:h2:mem:l3-" + UUID.randomUUID() + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
            return source;
        }

        Fixture(javax.sql.DataSource source) {
            this(initialize(source));
        }

        private static ManagedSchemaJdbcTemplate initialize(javax.sql.DataSource source) {
            ManagedSchema.initialize(source);
            return new ManagedSchemaJdbcTemplate(source);
        }

        Fixture(ManagedSchemaJdbcTemplate jdbc) {
            this.jdbc = jdbc;
            var source = jdbc.getDataSource();
            transactions = new TransactionTemplate(new DataSourceTransactionManager(source));
            var properties = new ManagedAgentProperties();
            properties.getHarness().setWorkspaceFilesEnabled(true);
            bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
            var beans = new DefaultListableBeanFactory();
            beans.registerSingleton("bindings", bindings);
            lifecycle = new JdbcWorkspaceLifecycleStore(jdbc, json, beans.getBeanProvider(RuntimeBindingRepository.class));
            store = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, json, Clock.systemUTC(), ignored -> {}, new JdbcManagedWorkspaceRegistry(jdbc), properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules(), null, lifecycle);
            beans.registerSingleton("results", new JdbcManagedToolResultStore(jdbc, new DataSourceTransactionManager(source), store));
            lifecycle.setProfiles(new WorkspaceProfileLifecycleVerifier(jdbc, beans.getBeanProvider(ToolPublicationDataStore.class),
                    beans.getBeanProvider(JdbcManagedToolResultStore.class)));
            jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id,"
                    + " display_name, config_ref, policy_ref, state) VALUES ('tenant', 'workspace', 1, 'storage', 'Workspace', ?, ?, 'ACTIVE')",
                    WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
            jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                    + " VALUES ('tenant', 'workspace', ?, 'OPERATOR')", "owner".getBytes(StandardCharsets.UTF_8));
            session = transactions.execute(ignored -> store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                    .tenantId("tenant")
                    .actorId("owner")
                    .idempotencyKey("create")
                    .requestDigest("digest")
                    .agentId("qwen-code")
                    .selection(new WorkspaceSelection("workspace", "."))
                    .build()).sessionId());
        }

        ManagedSessionStoreModels.CommitTransactionRequest promptCommit(String turn, boolean settled) throws Exception {
            return promptCommit(turn, settled, "user");
        }

        ManagedSessionStoreModels.CommitTransactionRequest promptCommit(String turn, boolean settled, String source) throws Exception {
            return promptCommit(turn, settled, source, false);
        }

        ManagedSessionStoreModels.CommitTransactionRequest promptCommit(String turn, boolean settled, String source,
                boolean cleanupOwed) {
            ObjectNode accepted = json.createObjectNode().put("v", 1).put("sequence", 1)
                    .put("eventId", "late-accepted").put("kind", "input.accepted").put("occurredAt", 1_000);
            accepted.putObject("sessionKey").put("tenantId", "tenant").put("workspaceId", "workspace")
                    .put("sessionId", session);
            var payload = accepted.putObject("payload").put("inputId", "late-input").put("turnId", turn)
                    .put("source", source).putNull("deadline");
            var ref = json.createObjectNode().put("resourceId", "late-input").put("kind", "managed-session-input")
                    .put("schemaVersion", 1).put("byteLength", 2).put("digest", DigestUtils.sha256Hex("{}"));
            payload.set("contentRef", ref);
            payload.set("admissionRef", ref.deepCopy());
            var resources = new java.util.ArrayList<ManagedSessionStoreModels.CommitResource>();
            resources.add(new ManagedSessionStoreModels.CommitResource("late-input", "managed-session-input", 1, 2,
                    DigestUtils.sha256Hex("{}"), "e30="));
            String eventPrefix = "{\"subtype\":\"managed_session_event_v1\",\"managedSession\":";
            StringBuilder records = new StringBuilder().append(eventPrefix).append(accepted).append("}\n");
            int events = 1;
            if (cleanupOwed) {
                var binding = bindings.findOrCreate(new RuntimeProvisionRequest(scope(), session));
                ObjectNode descriptor = json.createObjectNode().put("v", 1).put("promptId", turn)
                        .put("runtimeSessionId", turn).put("bindingId", binding.getBindingId())
                        .put("generation", Long.toString(binding.getGeneration())).put("workspaceGeneration", "1")
                        .put("fileHistoryTurnId", turn);
                descriptor.set("sessionKey", accepted.path("sessionKey").deepCopy());
                byte[] bytes = descriptor.toString().getBytes(StandardCharsets.UTF_8);
                String id = ExtensionRecordJournal.resourceId(bytes);
                String digest = DigestUtils.sha256Hex(bytes);
                resources.add(new ManagedSessionStoreModels.CommitResource(id, "hosted-turn-cleanup", 1, bytes.length,
                        digest, Base64.getEncoder().encodeToString(bytes)));
                ObjectNode cleanup = accepted.deepCopy().put("sequence", ++events).put("eventId", "late-cleanup")
                        .put("kind", "hosted.cleanup");
                cleanup.putObject("payload").put("cleanupId", "hosted-cleanup:" + turn + ":" + turn).put("state", "owed")
                        .putObject("descriptorRef").put("resourceId", id).put("kind", "hosted-turn-cleanup")
                        .put("schemaVersion", 1).put("byteLength", bytes.length).put("digest", digest);
                records.append(eventPrefix).append(cleanup).append("}\n");
            }
            if (settled) {
                ObjectNode terminal = accepted.deepCopy().put("sequence", ++events).put("eventId", "late-settled")
                        .put("kind", "turn.settled");
                terminal.putObject("payload").put("turnId", turn).put("outcome", "completed");
                records.append(eventPrefix).append(terminal).append("}\n");
            }
            byte[] recordBytes = records.append("{\"subtype\":\"managed_session_commit_v1\"}\n").toString()
                    .getBytes(StandardCharsets.UTF_8);
            return new ManagedSessionStoreModels.CommitTransactionRequest("workspace", "writer-extension", 1,
                    1, 0, "late-transaction", "completeTurn", "late-command", DigestUtils.sha256Hex("late-command"), 1, events,
                    events, DigestUtils.sha256Hex("late-events"), null, DigestUtils.sha256Hex("late-commit"), 0, null, events + 1,
                    Base64.getEncoder().encodeToString(recordBytes), DigestUtils.sha256Hex(recordBytes), resources);
        }

        ManagedSessionStoreModels.CommitTransactionRequest nextEvent(ManagedSessionStoreModels.CommitTransactionRequest previous,
                String kind, ObjectNode payload) {
            long sequence = previous.lastSequence() + 1;
            ObjectNode event = json.createObjectNode().put("v", 1).put("sequence", sequence)
                    .put("eventId", kind).put("kind", kind).put("occurredAt", 1_000);
            event.putObject("sessionKey").put("tenantId", "tenant").put("workspaceId", "workspace").put("sessionId", session);
            event.set("payload", payload);
            String records = "{\"subtype\":\"managed_session_event_v1\",\"managedSession\":" + event + "}\n"
                    + "{\"subtype\":\"managed_session_commit_v1\"}\n";
            String digest = DigestUtils.sha256Hex(records);
            return new ManagedSessionStoreModels.CommitTransactionRequest("workspace", "writer-extension", 1,
                    previous.expectedJournalRevision() + 1, previous.lastSequence(), "tx-" + kind, "completeTurn", kind,
                    digest, sequence, sequence, 1, digest, previous.commitDigest(), digest, 0, null, 2,
                    Base64.getEncoder().encodeToString(records.getBytes(StandardCharsets.UTF_8)), digest,
                    List.of());
        }

        ObjectNode resource(String id, String kind, JsonNode body) throws Exception {
            byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
            String digest = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes));
            jdbc.update("INSERT INTO ma_resource (tenant_id, workspace_id, session_id, resource_id, kind, schema_version, byte_length, sha256, storage_kind, inline_bytes, publish_command_id, state, gmt_create) VALUES ('tenant', 'workspace', ?, ?, ?, 1, ?, ?, 'MYSQL_INLINE', ?, 'committed-hooks', 'REFERENCED', " + ManagedSchemaTime.SQL_NOW + ")",
                    session, id, kind, bytes.length, digest, bytes);
            return json.createObjectNode().put("resourceId", id).put("kind", kind).put("schemaVersion", 1).put("byteLength", bytes.length).put("digest", digest);
        }

        RuntimeScope scope() {
            return new RuntimeScope("tenant", "workspace", "1", "/workspace", "digest", "session");
        }

        OperationRecord admit(OperationKind kind) {
            // D3: the fixture's files Session closes on lifecycle v2 now.
            return admit(kind, 2);
        }

        OperationRecord admit(OperationKind kind, int protocol) {
            String id = transactions.execute(ignored -> store.beginWorkspaceLifecycle("tenant", session, kind, "owner", "a".repeat(64),
                    "operation", "digest", true, protocol).operation().operationId());
            return transactions.execute(ignored -> store.claimOperation("tenant", session, id, "worker", Duration.ofSeconds(30)).orElseThrow());
        }

        // D3: ordinary files moved to v2; the v1 single-phase witnesses ride
        // external-files, whose Runtime still closes on protocol 1.
        void externalFiles() {
            jdbc.update("UPDATE ma_session SET tool_profile = ?", WorkspaceToolProfiles.EXTERNAL_FILES);
        }
    }
}
