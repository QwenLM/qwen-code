package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitResource;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitTransactionRequest;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.Admission;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionSkills;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedMcpSettings;
import com.alibaba.qwen.code.runtimebroker.RuntimeRecoveryEvidence;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.util.AopTestUtils;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.*;

@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:managed-extension-admission;MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.driver-class-name=org.h2.Driver", "spring.datasource.username=sa", "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false"
})
class ManagedExtensionConfigurationAdmissionTest {
    @Autowired private JdbcManagedSessionStore store;
    @Autowired private AgentStateStore sessions;
    @Autowired private JdbcManagedSessionSkills creation;
    @Qualifier("managedJdbcTemplate")
    @Autowired private JdbcTemplate jdbc;
    @Autowired private ObjectMapper json;
    @Qualifier("managedAgentTransactionManager")
    @Autowired private PlatformTransactionManager transactionManager;

    @BeforeEach
    void enableOnlyTheStoreAdmissionBranch() {
        Object target = AopTestUtils.getUltimateTargetObject(sessions);
        com.alibaba.qwen.code.managedagent.VerificationFixtures.setAgentStoreField(target, "workspaceFilesEnabled", true);
        com.alibaba.qwen.code.managedagent.VerificationFixtures.setAgentStoreField(target, "workspaceShellEnabled", true);
    }

    @Test
    void canApplyMatchesTheDefaultReadAndPublicShellProfilesButRejectsFilesV3() {
        String workspace = registerWorkspace();
        String id = UUID.randomUUID().toString();
        publicJournal(id, workspace);
        // Every public Shell revision creation admits must also apply: shell/3
        // dropped from this set is admitted at creation and refused at apply.
        for (String profile : List.of(WorkspaceToolProfiles.FILES, WorkspaceToolProfiles.READ,
                WorkspaceToolProfiles.SHELL, WorkspaceToolProfiles.SHELL_V3)) {
            jdbc.update("UPDATE ma_session SET tool_profile = ? WHERE tenant_id = ? AND session_id = ?", profile, "tenant",
                    id.getBytes(StandardCharsets.UTF_8));
            assertThat(sessions.canApplyExtensions(sessions.findSessionById(id).orElseThrow())).isTrue();
        }
        jdbc.update("UPDATE ma_session SET tool_profile = ? WHERE tenant_id = ? AND session_id = ?", WorkspaceToolProfiles.FILES_V3, "tenant",
                id.getBytes(StandardCharsets.UTF_8));
        assertThat(sessions.canApplyExtensions(sessions.findSessionById(id).orElseThrow())).isFalse();
    }

    @Test
    void liveChildBlocksBothOperatorSelectionAndConfigurationCommitButNotASiblingSession() throws Exception {
        String workspace = registerWorkspace();
        String parent = UUID.randomUUID().toString();
        String sibling = UUID.randomUUID().toString();
        var journal = publicJournal(parent, workspace);
        publicJournal(sibling, workspace);
        ObjectNode child = ManagedChildRunRecordContractTest.fixtures().required("templates").required("child_agent").deepCopy();
        child.put("childRunId", "live-child").put("rootSessionId", parent);
        byte[] inputBytes = "{}".getBytes(StandardCharsets.UTF_8);
        var input = new CommitResource("child-input", "managed-input", 1, inputBytes.length, DigestUtils.sha256Hex(inputBytes),
                Base64.getEncoder().encodeToString(inputBytes));
        child.putObject("inputRef").put("resourceId", input.resourceId()).put("kind", input.kind()).put("schemaVersion", input.schemaVersion())
                .put("byteLength", input.byteLength()).put("digest", input.digest());
        commitChild(journal, child, input, "admitted", 1_000);
        String operation = UUID.randomUUID().toString();
        ObjectNode content = ManagedConfigInstallContractTest.record(ManagedConfigInstallContractTest.content("nullable_preparing"), 1);
        assertBusy(() -> transaction(() -> sessions.requireExtensionManagement("tenant", "actor", parent, operation, true)));
        assertThatCode(() -> transaction(() -> sessions.requireExtensionManagement("tenant", "actor", parent, operation, false))).doesNotThrowAnyException();
        assertBusy(() -> transaction(() -> {
            sessions.requireConfigurationCommit("tenant", workspace, parent, content);
            return null;
        }));
        assertThatCode(() -> transaction(() -> sessions.requireExtensionManagement("tenant", "actor", sibling, operation, true))).doesNotThrowAnyException();
        assertThatCode(() -> transaction(() -> {
            sessions.requireConfigurationCommit("tenant", workspace, sibling, content);
            return null;
        })).doesNotThrowAnyException();
        child.put("stopRequested", true).put("stopReason", "stop_requested");
        ((ObjectNode) child.required("run")).put("state", "cancelled").put("execution", "not_started_proven");
        ((ObjectNode) child.path("run").required("delivery")).put("state", "cancelled");
        commitChild(journal, child, input, "cancelled", 1_001);
        assertThatCode(() -> transaction(() -> sessions.requireExtensionManagement("tenant", "actor", parent, operation, true))).doesNotThrowAnyException();
    }

    @Test
    void preparedAndCommittedPhasesInOneBatchMatchSequentialCommits() throws Exception {
        String workspace = registerWorkspace();
        ObjectNode preparing = phase("nullable_preparing", 1, null);
        ObjectNode prepared = phase("prepared", 2, preparing);
        ObjectNode committed = phase("prepared", 3, prepared).put("phase", "committed");
        List<List<Map<String, Object>>> stored = new ArrayList<>();
        for (boolean batched : List.of(false, true)) {
            String id = UUID.randomUUID().toString();
            var journal = publicJournal(id, workspace);
            commit(journal, id, workspace, preparing, false, false);
            List<CommitTransactionRequest> requests = new ArrayList<>();
            for (ObjectNode body : List.of(prepared, committed)) {
                String phase = body.path("phase").asText();
                var request = phaseRequest("applyExtensions.apply." + phase, journal, id, workspace, body,
                        "committed".equals(phase), false, resources());
                requests.add(request);
                journal.committed(request);
            }
            if (batched) {
                store.commitBatch("tenant", id, ExtensionRecordJournal.TOKEN, requests);
            } else {
                requests.forEach(journal::commit);
            }
            assertThat(ManagedMcpSettings.find(jdbc, "tenant", id).path("phase").asText()).isEqualTo("committed");
            stored.add(storedRows(id));
        }
        assertThat(stored.get(1)).isEqualTo(stored.get(0));
    }

    private List<Map<String, Object>> storedRows(String id) {
        byte[] session = id.getBytes(StandardCharsets.UTF_8);
        List<Map<String, Object>> rows = new ArrayList<>(jdbc.queryForList(
                "SELECT journal_revision, operation, command_id, first_sequence, last_sequence, event_count, commit_digest"
                        + " FROM ma_session_journal_tx WHERE tenant_id = 'tenant' AND session_id = ? ORDER BY journal_revision", session));
        rows.addAll(jdbc.queryForList("SELECT journal_revision, committed_sequence, last_commit_digest FROM ma_session_head"
                + " WHERE tenant_id = 'tenant' AND harness_session_id = ?", session));
        rows.addAll(jdbc.queryForList("SELECT domain, record_id, revision, first_sequence, settled_at FROM ma_session_record"
                + " WHERE tenant_id = 'tenant' AND session_id = ? ORDER BY domain, record_id", session));
        rows.addAll(jdbc.queryForList("SELECT resource_id, owner_kind FROM ma_resource_ref"
                + " WHERE tenant_id = 'tenant' AND session_id = ? ORDER BY owner_kind, resource_id", session));
        return rows;
    }

    private void commitChild(ExtensionRecordJournal journal, ObjectNode child, CommitResource input, String phase, long occurredAt) {
        var request = journal.request("commitDomainRecord", "live-child:" + phase, ExtensionRecordJournal.bytes(child), occurredAt,
                event -> ((ObjectNode) event.path("payload")).put("operationId", "live-child"), records -> records,
                0, "child_run", List.of(input));
        journal.commit(request);
        journal.committed(request);
    }

    @Test
    void committedPhaseRequiresAtomicMatchingConfigBindingAndItsBarrierStaysSessionScoped() throws Exception {
        String workspace = registerWorkspace();
        String id = UUID.randomUUID().toString();
        String sibling = UUID.randomUUID().toString();
        var journal = publicJournal(id, workspace);
        publicJournal(sibling, workspace);
        ObjectNode preparing = phase("nullable_preparing", 1, null);
        commit(journal, id, workspace, preparing, false, false);
        ObjectNode prepared = phase("prepared", 2, preparing);
        commit(journal, id, workspace, prepared, false, false);
        ObjectNode committed = phase("prepared", 3, prepared).put("phase", "committed");
        assertThatThrownBy(() -> commit(journal, id, workspace, committed, false, false)).isInstanceOf(ManagedAgentException.class);
        assertThat(ManagedMcpSettings.find(jdbc, "tenant", id).path("phase").asText()).isEqualTo("prepared");
        assertThatThrownBy(() -> commit(journal, id, workspace, committed, true, true)).isInstanceOf(ManagedAgentException.class);
        assertThat(ManagedMcpSettings.find(jdbc, "tenant", id).path("phase").asText()).isEqualTo("prepared");
        commit(journal, id, workspace, committed, true, false);
        assertThat(transaction(() -> com.alibaba.qwen.code.managedagent.persistence.PersistenceTestAccess.blocked(jdbc, "tenant", id))).isTrue();
        assertThat(transaction(() -> com.alibaba.qwen.code.managedagent.persistence.PersistenceTestAccess.blocked(jdbc, "tenant", sibling))).isFalse();
        assertThatCode(() -> transaction(() -> sessions.requireExtensionManagement("tenant", "actor", sibling, UUID.randomUUID().toString(), true))).doesNotThrowAnyException();
        assertThatThrownBy(() -> transaction(() -> sessions.requireExtensionManagement("tenant", "actor", id, UUID.randomUUID().toString(), true)))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("session_config_recovery_required"));
    }

    @ParameterizedTest
    @ValueSource(strings = {"preparing", "prepared", "committed"})
    void initialInstallAdmitsTheFirstTurnInEitherOrderAndThenSettles(String admitAt) throws Exception {
        var install = new InitialInstall();
        Admission admitted = null;
        for (String phase : List.of("preparing", "prepared", "committed")) {
            install.commit(phase);
            if (phase.equals(admitAt)) {
                admitted = install.admit("first");
            }
        }
        assertThat(admitted.replayed()).isFalse();
        assertThat(install.admit("first")).satisfies(replay -> assertThat(replay.replayed()).isTrue())
                .extracting(Admission::turnId).isEqualTo(admitted.turnId());
        assertRefused("session_config_recovery_required", () -> install.admit("second"));
        install.commit("active");
        assertRefused("turn_active", () -> install.admit("second"));
        assertThat(ManagedMcpSettings.find(jdbc, "tenant", install.session).path("phase").asText()).isEqualTo("active");
        assertThat(install.turns()).isEqualTo(1);
    }

    @Test
    void onlyTheActivatingInitialInstallOfASessionWithoutTurnsAdmitsOne() throws Exception {
        var recovering = new InitialInstall();
        recovering.commit("preparing", "prepared", "committed", "recovery_required");
        assertRefused("session_config_recovery_required", () -> recovering.admit("first"));
        assertThat(recovering.turns()).isZero();

        // Without its receipt the install is an operator apply; with it back, the two commands differ.
        var changed = new InitialInstall();
        String receipt = jdbc.queryForObject("SELECT result_json FROM ma_request_receipt WHERE session_id = ?", String.class, changed.session);
        jdbc.update("UPDATE ma_request_receipt SET result_json = NULL WHERE session_id = ?", changed.session);
        changed.command = new java.util.HashMap<>(changed.command);
        changed.command.put("operationId", UUID.randomUUID().toString());
        changed.commit("preparing", "prepared", "committed");
        assertRefused("session_config_recovery_required", () -> changed.admit("first"));
        jdbc.update("UPDATE ma_request_receipt SET result_json = ? WHERE session_id = ?", receipt, changed.session);
        assertThat(creation.initialSelection("tenant", changed.session)).isNotNull();
        assertRefused("session_config_recovery_required", () -> changed.admit("first"));
        assertThat(changed.turns()).isZero();

        // Only the first Turn may arrive during the activation, so a second one must wait for it.
        var cancelled = new InitialInstall();
        cancelled.commit("preparing", "prepared");
        cancelled.admit("first");
        jdbc.update("UPDATE ma_turn SET status = 'CANCELLED' WHERE tenant_id = 'tenant' AND session_id = ?", cancelled.session);
        cancelled.commit("committed");
        assertRefused("session_config_recovery_required", () -> cancelled.admit("second"));
        cancelled.commit("active");
        assertThat(cancelled.admit("second").replayed()).isFalse();
    }

    // #22639: no Harness ever opened the Session for the first Turn, so the
    // one that serves the next Turn still has to run the initial install.
    @ParameterizedTest
    @ValueSource(strings = {"FAILED", "CANCELLED"})
    void initialInstallSettlesForTheTurnAfterAnUnsubmittedOne(String ended) throws Exception {
        var install = new InitialInstall();
        String first = install.admit("first").turnId();
        jdbc.update("UPDATE ma_turn SET status = ? WHERE tenant_id = 'tenant' AND turn_id = ?", ended, first);
        String second = install.admit("second").turnId();
        install.commit("preparing", "prepared", "committed", "active");
        assertThat(sessions.claimTurn("tenant", install.session, second, "owner", Duration.ofMinutes(1))).isPresent();
        sessions.markSubmissionAttempted("tenant", install.session, second, "owner");
        assertThat(sessions.findTurn("tenant", install.session, second).orElseThrow().submissionAttempted()).isTrue();
    }

    @ParameterizedTest
    @ValueSource(strings = {"is_submission_attempted = TRUE", "harness_event_epoch = 'epoch'"})
    void initialInstallIsRefusedAfterAPossiblySubmittedTurn(String marker) throws Exception {
        var install = new InitialInstall();
        String first = install.admit("first").turnId();
        jdbc.update("UPDATE ma_turn SET status = 'FAILED', " + marker + " WHERE tenant_id = 'tenant' AND turn_id = ?", first);
        install.admit("second");
        assertRefused("extension_initialization_conflict", () -> install.commit("preparing"));
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void aTurnIsNotMarkedSubmittedBeforeTheInitialInstallSettles(boolean recovery) throws Exception {
        var install = new InitialInstall();
        install.commit("preparing", "prepared", "committed");
        String turn = install.admit("first").turnId();
        assertThat(sessions.claimTurn("tenant", install.session, turn, "owner", Duration.ofMinutes(1))).isPresent();
        if (recovery) {
            install.commit("recovery_required");
        }
        assertRefused("session_config_recovery_required",
                () -> sessions.markSubmissionAttempted("tenant", install.session, turn, "owner"));
        assertThat(sessions.findTurn("tenant", install.session, turn).orElseThrow().submissionAttempted()).isFalse();
        install.commit("active");
        sessions.markSubmissionAttempted("tenant", install.session, turn, "owner");
        assertThat(sessions.findTurn("tenant", install.session, turn).orElseThrow().submissionAttempted()).isTrue();
    }

    @Test
    void firstTurnAdmissionRacingTheActivationNeverRefusesEitherSide() throws Exception {
        try (var threads = Executors.newFixedThreadPool(2)) {
            for (int round = 0; round < 8; round++) {
                var install = new InitialInstall();
                install.commit("preparing", "prepared", "committed");
                var together = new CyclicBarrier(2);
                var admission = threads.submit(() -> {
                    together.await(10, TimeUnit.SECONDS);
                    return install.admit("first");
                });
                var activation = threads.submit(() -> {
                    together.await(10, TimeUnit.SECONDS);
                    install.commit("active");
                    return null;
                });
                assertThat(admission.get(30, TimeUnit.SECONDS).replayed()).isFalse();
                activation.get(30, TimeUnit.SECONDS);
                assertThat(ManagedMcpSettings.find(jdbc, "tenant", install.session).path("phase").asText()).isEqualTo("active");
                assertThat(install.turns()).isEqualTo(1);
            }
        }
    }

    @Test
    void anActiveInstallMovesToTheNextRuntimeDuringATurn() throws Exception {
        var install = new InitialInstall();
        install.commit("preparing", "prepared", "committed", "active");
        install.admit("first");
        assertRefused("managed_session_extension_record_rejected", () -> install.commit("active"));
        assertRefused("managed_session_extension_record_rejected", () -> install.commitAs("active", "moved_with_other_packages"));
        // Without provider-confirmed termination evidence, a move-shaped commit must not waive the idle gate.
        assertRefused("turn_active", () -> install.commitAs("active", "moved"));
        insertRuntimeBinding(install.workspace, "old-binding", 1, "READY", null, null);
        assertRefused("turn_active", () -> install.commitAs("active", "moved"));
        updateRuntimeBindingEvidence("old-binding", "RELEASED",
                recoveryEvidence(RuntimeRecoveryEvidence.Fact.JOURNAL_LOST, "local-reboot"),
                recoveryEvidence(RuntimeRecoveryEvidence.Fact.WRITERS_STOPPED, "local-reboot"));
        assertRefused("turn_active", () -> install.commitAs("active", "moved"));

        updateRuntimeBindingEvidence("old-binding", "RELEASED",
                recoveryEvidence(RuntimeRecoveryEvidence.Fact.JOURNAL_LOST, RuntimeRecoveryEvidence.PROVIDER_TERMINATION),
                recoveryEvidence(RuntimeRecoveryEvidence.Fact.WRITERS_STOPPED, RuntimeRecoveryEvidence.PROVIDER_TERMINATION));
        install.commitAs("active", "moved");
        JsonNode moved = ManagedMcpSettings.find(jdbc, "tenant", install.session);
        assertThat(moved.at("/rootSnapshotRef/resourceId").asText()).isEqualTo("next-root");
        assertThat(moved.path("configRevision").asLong()).isEqualTo(1);
        assertThat(transaction(() -> com.alibaba.qwen.code.managedagent.persistence.PersistenceTestAccess.blocked(jdbc, "tenant", install.session))).isFalse();
    }

    @Test
    void aMoveAfterAFailedChangeMatchesTheActiveRecordAndKeepsSessionAndChildGates() throws Exception {
        var install = new InitialInstall();
        install.commit("preparing", "prepared", "committed", "active");
        ObjectNode active = install.previous;
        ObjectNode failing = laterCommand(json.valueToTree(install.command));
        ObjectNode preparing = commandPhase("preparing", failing, active);
        preparing.set("previousBundleRef", active.get("bundleRef").deepCopy());
        commit(install.journal, install.session, install.workspace, preparing, false, false);
        ObjectNode failed = commandPhase("failed", failing, preparing);
        failed.set("previousBundleRef", active.get("bundleRef").deepCopy());
        commit(install.journal, install.session, install.workspace, failed, false, false);
        install.previous = failed;

        // Mark a Turn running so only a strict move may pass requireConfigurationCommit.
        String turn = install.admit("first").turnId();
        jdbc.update("UPDATE ma_turn SET status = 'RUNNING', is_submission_attempted = TRUE WHERE tenant_id = 'tenant' AND turn_id = ?", turn);
        insertRuntimeBinding(install.workspace, "old-binding", 1, "RELEASED",
                recoveryEvidence(RuntimeRecoveryEvidence.Fact.JOURNAL_LOST, RuntimeRecoveryEvidence.PROVIDER_TERMINATION),
                recoveryEvidence(RuntimeRecoveryEvidence.Fact.WRITERS_STOPPED, RuntimeRecoveryEvidence.PROVIDER_TERMINATION));

        // Same bundle digest but altered command, altered acks, or unchanged root must all be refused.
        ObjectNode otherCommand = phase("moved_with_other_command", failed.path("revision").asLong() + 1, failed);
        assertRefused("turn_active", () -> commit(install.journal, install.session, install.workspace, otherCommand, false, false));

        ObjectNode otherAcks = active.deepCopy();
        otherAcks.put("revision", failed.path("revision").asLong() + 1).set("previousRecordRef", phase("moved", 2, failed).get("previousRecordRef"));
        setRootRef(otherAcks, "next-root");
        ((ObjectNode) otherAcks.path("stageAckRefs").get(0)).put("resourceId", "other-hstage");
        assertRefused("extension_initialization_conflict", () -> commit(install.journal, install.session, install.workspace, otherAcks, false, false));

        ObjectNode sameRoot = active.deepCopy();
        sameRoot.put("revision", failed.path("revision").asLong() + 1).set("previousRecordRef", phase("moved", 2, failed).get("previousRecordRef"));
        assertRefused("extension_initialization_conflict", () -> commit(install.journal, install.session, install.workspace, sameRoot, false, false));

        // A strict move matches the active record on every field except rootSnapshotRef and lands during the Turn.
        ObjectNode validMove = active.deepCopy();
        validMove.put("revision", failed.path("revision").asLong() + 1).set("previousRecordRef", phase("moved", 2, failed).get("previousRecordRef"));
        setRootRef(validMove, "next-root");
        commit(install.journal, install.session, install.workspace, validMove, false, false);
        JsonNode stored = ManagedMcpSettings.find(jdbc, "tenant", install.session);
        assertThat(stored.at("/rootSnapshotRef/resourceId").asText()).isEqualTo("next-root");
        assertThat(stored.path("command")).isEqualTo(active.path("command"));

        // Moves still enforce workspace match, ACTIVE status, and child non-movability.
        ObjectNode nextMove = stored.deepCopy();
        nextMove.put("revision", stored.path("revision").asLong() + 1).set("previousRecordRef", phase("moved", 2, stored).get("previousRecordRef"));
        setRootRef(nextMove, "root");
        assertRefused("unsupported_feature", () -> transaction(() -> {
            sessions.requireConfigurationCommit("tenant", "other-workspace", install.session, nextMove);
            return null;
        }));
        jdbc.update("UPDATE ma_session SET status = 'CLOSED' WHERE tenant_id = 'tenant' AND session_id = ?",
                install.session.getBytes(StandardCharsets.UTF_8));
        assertRefused("session_state_conflict", () -> transaction(() -> {
            sessions.requireConfigurationCommit("tenant", install.workspace, install.session, nextMove);
            return null;
        }));
        jdbc.update("UPDATE ma_session SET status = 'ACTIVE', parent_session_id = 'parent', parent_child_run_id = 'run',"
                        + " root_session_id = 'parent', child_depth = 1 WHERE tenant_id = 'tenant' AND session_id = ?",
                install.session.getBytes(StandardCharsets.UTF_8));
        assertRefused("child_launch_snapshot_invalid", () -> transaction(() -> {
            sessions.requireConfigurationCommit("tenant", install.workspace, install.session, nextMove);
            return null;
        }));
    }

    /** A Session created with pins, whose journal commits the install its creation receipt names. */
    private final class InitialInstall {
        private final String workspace = registerWorkspace();
        private final String session = UUID.randomUUID().toString();
        private final ExtensionRecordJournal journal = publicJournal(session, workspace);
        private Map<String, Object> command;
        private ObjectNode previous;

        private InitialInstall() {
            byte[] actor = "actor".getBytes(StandardCharsets.UTF_8);
            jdbc.update("INSERT INTO ma_request_receipt (receipt_key, namespace, tenant_id, scope_kind, scope_ref, scope_id,"
                            + " idempotency_key, idempotency_digest, request_digest, actor_id, session_id, state, gmt_create, gmt_modified)"
                            + " VALUES (?, 'SESSION_CREATE_ACTOR', 'tenant', 'ACTOR', ?, ?, ?, ?, 'digest', 'actor', ?, 'COMPLETED', 0, 0)",
                    DigestUtils.sha256Hex(session), actor, actor, session, DigestUtils.sha256Hex(session), session);
            creation.saveInitialSelection("tenant", session, List.of());
            command = creation.initialSelection("tenant", session);
        }

        private void commit(String... phases) throws Exception {
            for (String phase : phases) {
                commitAs(phase, Map.of("preparing", "nullable_preparing", "active", "active").getOrDefault(phase, "prepared"));
            }
        }

        private void commitAs(String phase, String fixture) throws Exception {
            ObjectNode body = phase(fixture, previous == null ? 1 : previous.path("revision").asLong() + 1, previous);
            String operation = command.get("operationId").toString();
            body.put("phase", phase).put("operationId", operation).put("phaseOperationId", operation)
                    .set("command", json.valueToTree(command));
            if ("recovery_required".equals(phase)) {
                body.putObject("error").put("code", "extension_recovery_required");
            }
            ManagedExtensionConfigurationAdmissionTest.this.commit(journal, session, workspace, body, "committed".equals(phase), false);
            previous = body;
        }

        private Admission admit(String key) {
            return transaction(() -> sessions.insertTurnCommand("tenant", "SUBMIT_TURN", session + ":" + key, "digest", session,
                    List.of(Map.of("type", "input_text", "text", "hi")), "payload", "actor"));
        }

        private int turns() {
            return jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn WHERE tenant_id = 'tenant' AND session_id = ?", Integer.class, session);
        }
    }

    @Test
    void packageConfigProjectionRetainsItsRecoveryResourceClosure() throws Exception {
        String workspace = registerWorkspace();
        String id = UUID.randomUUID().toString();
        var journal = publicJournal(id, workspace);
        byte[] partBytes = "{\"commands\":[]}".getBytes(StandardCharsets.UTF_8);
        var part = new CommitResource("part", "managed-extension-contributions-part", 1,
                partBytes.length, DigestUtils.sha256Hex(partBytes), Base64.getEncoder().encodeToString(partBytes));
        ObjectNode manifest = json.createObjectNode().put("kind", "managed-extension-contributions")
                .put("formatVersion", 1).put("byteLength", partBytes.length).put("digest", part.digest());
        manifest.putArray("parts").addObject().put("resourceId", part.resourceId()).put("kind", part.kind())
                .put("schemaVersion", 1).put("byteLength", part.byteLength()).put("digest", part.digest());
        byte[] manifestBytes = ExtensionRecordJournal.bytes(manifest);
        var contributions = new CommitResource("contributions", "managed-extension-contributions", 1,
                manifestBytes.length, DigestUtils.sha256Hex(manifestBytes), Base64.getEncoder().encodeToString(manifestBytes));
        ObjectNode bundle = json.createObjectNode();
        bundle.putArray("packages").addObject().putObject("contributionsRef")
                .put("resourceId", contributions.resourceId()).put("kind", contributions.kind())
                .put("schemaVersion", 1).put("byteLength", contributions.byteLength()).put("digest", contributions.digest());
        byte[] bundleBytes = ExtensionRecordJournal.bytes(bundle);
        var bundleResource = new CommitResource("bundle", "managed-extension-config-bundle", 1,
                bundleBytes.length, DigestUtils.sha256Hex(bundleBytes), Base64.getEncoder().encodeToString(bundleBytes));
        ObjectNode bundleRef = json.createObjectNode().put("resourceId", bundleResource.resourceId())
                .put("kind", bundleResource.kind()).put("schemaVersion", 1)
                .put("byteLength", bundleResource.byteLength()).put("digest", bundleResource.digest());
        ObjectNode inheritedRef = json.createObjectNode().put("resourceId", "inherited-baseline")
                .put("kind", "managed-extension-config-bundle").put("schemaVersion", 1)
                .put("byteLength", 2).put("digest", DigestUtils.sha256Hex("{}"));
        List<CommitResource> resources = new ArrayList<>(resources());
        resources.removeIf(resource -> resource.resourceId().equals("bundle"));
        resources.addAll(List.of(bundleResource, contributions, part));
        ObjectNode preparing = phase("nullable_preparing", 1, null).set("previousBundleRef", inheritedRef);
        commit(journal, id, workspace, preparing, false, false, resources);
        ObjectNode prepared = (ObjectNode) phase("prepared", 2, preparing).set("bundleRef", bundleRef);
        prepared.set("previousBundleRef", inheritedRef);
        commit(journal, id, workspace, prepared, false, false, resources);
        ObjectNode committed = (ObjectNode) phase("prepared", 3, prepared).put("phase", "committed")
                .set("bundleRef", bundleRef);
        committed.set("previousBundleRef", inheritedRef);
        commit(journal, id, workspace, committed, true, false, resources);
        ObjectNode active = (ObjectNode) phase("active", 4, committed).set("bundleRef", bundleRef);
        active.set("previousBundleRef", inheritedRef);
        commit(journal, id, workspace, active, false, false, resources);

        assertThat(jdbc.queryForList("SELECT resource_id FROM ma_resource_ref"
                        + " WHERE owner_kind='SESSION_RECORD'", String.class))
                .contains(bundleResource.resourceId(), contributions.resourceId(), part.resourceId(),
                        ExtensionRecordJournal.resourceId(ExtensionRecordJournal.bytes(preparing)),
                        ExtensionRecordJournal.resourceId(ExtensionRecordJournal.bytes(prepared)),
                        ExtensionRecordJournal.resourceId(ExtensionRecordJournal.bytes(committed)));
    }

    @Test
    void packageConfigProjectionGrowsByDeltaWithoutRewritingRetainedRows() throws Exception {
        String workspace = registerWorkspace();
        String id = UUID.randomUUID().toString();
        var journal = publicJournal(id, workspace);
        byte[] partBytes = "{\"commands\":[]}".getBytes(StandardCharsets.UTF_8);
        var part = new CommitResource("part", "managed-extension-contributions-part", 1,
                partBytes.length, DigestUtils.sha256Hex(partBytes), Base64.getEncoder().encodeToString(partBytes));
        ObjectNode manifest = json.createObjectNode().put("kind", "managed-extension-contributions")
                .put("formatVersion", 1).put("byteLength", partBytes.length).put("digest", part.digest());
        manifest.putArray("parts").addObject().put("resourceId", part.resourceId()).put("kind", part.kind())
                .put("schemaVersion", 1).put("byteLength", part.byteLength()).put("digest", part.digest());
        byte[] manifestBytes = ExtensionRecordJournal.bytes(manifest);
        var contributions = new CommitResource("contributions", "managed-extension-contributions", 1,
                manifestBytes.length, DigestUtils.sha256Hex(manifestBytes), Base64.getEncoder().encodeToString(manifestBytes));
        ObjectNode bundle = json.createObjectNode();
        bundle.putArray("packages").addObject().putObject("contributionsRef")
                .put("resourceId", contributions.resourceId()).put("kind", contributions.kind())
                .put("schemaVersion", 1).put("byteLength", contributions.byteLength()).put("digest", contributions.digest());
        byte[] bundleBytes = ExtensionRecordJournal.bytes(bundle);
        var bundleResource = new CommitResource("bundle", "managed-extension-config-bundle", 1,
                bundleBytes.length, DigestUtils.sha256Hex(bundleBytes), Base64.getEncoder().encodeToString(bundleBytes));
        ObjectNode bundleRef = json.createObjectNode().put("resourceId", bundleResource.resourceId())
                .put("kind", bundleResource.kind()).put("schemaVersion", 1)
                .put("byteLength", bundleResource.byteLength()).put("digest", bundleResource.digest());
        ObjectNode inheritedRef = json.createObjectNode().put("resourceId", "inherited-baseline")
                .put("kind", "managed-extension-config-bundle").put("schemaVersion", 1)
                .put("byteLength", 2).put("digest", DigestUtils.sha256Hex("{}"));
        List<CommitResource> resources = new ArrayList<>(resources());
        resources.removeIf(resource -> resource.resourceId().equals("bundle"));
        resources.addAll(List.of(bundleResource, contributions, part));
        ObjectNode preparing = phase("nullable_preparing", 1, null).set("previousBundleRef", inheritedRef);
        commit(journal, id, workspace, preparing, false, false, resources);

        byte[] session = id.getBytes(StandardCharsets.UTF_8);
        long sentinel = 12345L;
        int firstCount = jdbc.update("UPDATE ma_resource_ref SET gmt_create = ?"
                + " WHERE owner_kind='SESSION_RECORD' AND session_id = ?", sentinel, session);
        assertThat(firstCount).isPositive();
        List<String> firstIds = jdbc.queryForList("SELECT resource_id FROM ma_resource_ref"
                + " WHERE owner_kind='SESSION_RECORD' AND session_id = ?", String.class, session);

        ObjectNode prepared = (ObjectNode) phase("prepared", 2, preparing).set("bundleRef", bundleRef);
        prepared.set("previousBundleRef", inheritedRef);
        commit(journal, id, workspace, prepared, false, false, resources);

        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource_ref"
                        + " WHERE owner_kind='SESSION_RECORD' AND session_id = ? AND gmt_create = ?",
                        Integer.class, session, sentinel)).isEqualTo(firstCount);
        List<String> secondIds = jdbc.queryForList("SELECT resource_id FROM ma_resource_ref"
                + " WHERE owner_kind='SESSION_RECORD' AND session_id = ?", String.class, session);
        assertThat(secondIds).containsAll(firstIds)
                .contains(bundleResource.resourceId(), contributions.resourceId(), part.resourceId());
        assertThat(secondIds.size()).isGreaterThan(firstIds.size());
        // R2-8 / R2-5: the retained seed must keep every recovery resource
        // projected exactly once across revisions. If the dedupe is lost, the
        // prepared commit re-projects a resource the preparing commit already
        // retained and its id appears a second time — projection growth would
        // then track the revision count instead of the delta.
        assertThat(secondIds).doesNotHaveDuplicates();
    }

    @Test
    void laterOperationsRunToTheirEndOnceTheCreationSelectionSettled(
            @Autowired com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionSkills creation) throws Exception {
        var pin = new com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Pin("package", 1, "b".repeat(64), null);
        for (var pins : List.of(List.of(pin), List.<com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Pin>of())) {
            String workspace = registerWorkspace();
            String id = UUID.randomUUID().toString();
            var journal = publicJournal(id, workspace);
            byte[] actor = "actor".getBytes(StandardCharsets.UTF_8);
            jdbc.update("INSERT INTO ma_request_receipt (receipt_key, namespace, tenant_id, scope_kind, scope_ref, scope_id,"
                            + " idempotency_key, idempotency_digest, request_digest, actor_id, session_id, state, gmt_create, gmt_modified)"
                            + " VALUES (?, 'SESSION_CREATE_ACTOR', 'tenant', 'ACTOR', ?, ?, ?, ?, 'digest', 'actor', ?, 'COMPLETED', 0, 0)",
                    DigestUtils.sha256Hex(id), actor, actor, id, DigestUtils.sha256Hex(id), id);
            creation.saveInitialSelection("tenant", id, pins);
            ObjectNode initial = json.valueToTree(creation.initialSelection("tenant", id));
            ObjectNode failing = laterCommand(initial);
            ObjectNode applied = laterCommand(initial);
            ObjectNode current = null;
            for (String phase : List.of("preparing", "prepared", "committed", "recovery_required")) {
                current = commitPhase(journal, id, workspace, phase, initial, current);
                assertCannotStart(id, workspace, failing, current);
            }
            current = commitPhase(journal, id, workspace, "active", initial, current);
            for (String phase : List.of("preparing", "failed")) {
                current = commitPhase(journal, id, workspace, phase, failing, current);
            }
            for (String phase : List.of("preparing", "prepared", "committed")) {
                current = commitPhase(journal, id, workspace, phase, applied, current);
                assertCannotStart(id, workspace, laterCommand(initial), current);
            }
            commitPhase(journal, id, workspace, "active", applied, current);
            JsonNode settled = ManagedMcpSettings.find(jdbc, "tenant", id);
            assertThat(settled.path("command")).isEqualTo(applied);
            assertThat(settled.path("phase").asText()).isEqualTo("active");
            assertThat(settled.path("configRevision").asLong()).isEqualTo(2);
        }
    }

    private static ObjectNode laterCommand(ObjectNode initial) {
        return initial.deepCopy().put("operationId", UUID.randomUUID().toString()).put("expectedRevision", 1);
    }

    private void assertCannotStart(String id, String workspace, ObjectNode command, JsonNode current) throws Exception {
        ObjectNode body = commandPhase("preparing", command, current);
        assertThatThrownBy(() -> transaction(() -> {
            sessions.requireConfigurationCommit("tenant", workspace, id, body);
            return null;
        })).isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("extension_initialization_required"));
    }

    private ObjectNode commitPhase(ExtensionRecordJournal journal, String id, String workspace, String phase,
            ObjectNode command, JsonNode previous) throws Exception {
        ObjectNode body = commandPhase(phase, command, previous);
        commit(journal, id, workspace, body, "committed".equals(phase), false);
        return body;
    }

    private ObjectNode commandPhase(String phase, ObjectNode command, JsonNode previous) throws Exception {
        boolean unprepared = List.of("preparing", "failed").contains(phase);
        ObjectNode body = phase(unprepared ? "nullable_preparing" : "active".equals(phase) ? "active" : "prepared",
                previous == null ? 1 : previous.path("revision").asLong() + 1, previous);
        String operation = command.path("operationId").asText();
        long expected = command.path("expectedRevision").asLong();
        body.put("phase", phase).put("operationId", operation).put("phaseOperationId", operation)
                .put("previousConfigRevision", expected).put("configRevision", expected + 1).set("command", command.deepCopy());
        if (List.of("failed", "recovery_required").contains(phase)) {
            body.putObject("error").put("code", "extension_recovery_required");
        }
        return body;
    }

    private void commit(ExtensionRecordJournal journal, String id, String workspace, ObjectNode body,
            boolean binding, boolean mismatch) {
        commit(journal, id, workspace, body, binding, mismatch, resources());
    }

    private void commit(ExtensionRecordJournal journal, String id, String workspace, ObjectNode body,
            boolean binding, boolean mismatch, List<CommitResource> resources) {
        var request = phaseRequest("commitDomainRecord", journal, id, workspace, body, binding, mismatch, resources);
        journal.commit(request);
        journal.committed(request);
    }

    private CommitTransactionRequest phaseRequest(String storeOperation, ExtensionRecordJournal journal, String id,
            String workspace, ObjectNode body, boolean binding, boolean mismatch, List<CommitResource> resources) {
        String operation = body.path("operationId").asText();
        return journal.request(storeOperation, operation + ":phase:" + body.path("revision").asLong(), ExtensionRecordJournal.bytes(body), 1000,
                event -> ((ObjectNode) event.path("payload")).put("operationId", operation), records -> {
                    if (!binding) {
                        return records;
                    }
                    ObjectNode event = json.createObjectNode().put("v", 1).put("sequence", journal.committedSequence() + 2)
                            .put("eventId", "config-bound:" + body.path("revision").asLong()).put("kind", "config.bound").put("occurredAt", 1000);
                    event.putObject("sessionKey").put("tenantId", "tenant").put("workspaceId", workspace).put("sessionId", id);
                    ObjectNode payload = event.putObject("payload").put("revision", mismatch ? 99 : body.path("configRevision").asLong());
                    payload.set("previousRevision", body.path("previousConfigRevision").asLong() == 0 ? null : body.get("previousConfigRevision"));
                    payload.set("bundleRef", body.get("bundleRef"));
                    payload.set("rootSnapshotRef", body.get("rootSnapshotRef"));
                    int cut = records.indexOf('\n') + 1;
                    return records.substring(0, cut) + ExtensionRecordJournal.line(id, "managed_session_event_v1", event) + records.substring(cut);
                }, binding ? 1 : 0, "config_install", resources);
    }

    private static final byte[] ROOT_BYTES =
            "{\"runtime\":{\"bindingId\":\"old-binding\",\"generation\":\"1\",\"workspaceGeneration\":\"1\"}}"
                    .getBytes(StandardCharsets.UTF_8);
    private static final byte[] NEXT_ROOT_BYTES =
            "{\"runtime\":{\"bindingId\":\"new-binding\",\"generation\":\"2\",\"workspaceGeneration\":\"1\"}}"
                    .getBytes(StandardCharsets.UTF_8);

    private static byte[] resourceBytes(String id) {
        if ("root".equals(id)) {
            return ROOT_BYTES;
        }
        if ("next-root".equals(id)) {
            return NEXT_ROOT_BYTES;
        }
        return "{}".getBytes(StandardCharsets.UTF_8);
    }

    private static void setRootRef(ObjectNode body, String id) {
        byte[] bytes = resourceBytes(id);
        ((ObjectNode) body.path("rootSnapshotRef"))
                .put("resourceId", id).put("byteLength", bytes.length).put("digest", DigestUtils.sha256Hex(bytes));
    }

    private void insertRuntimeBinding(String workspace, String bindingId, long generation, String state,
            String lossJson, String stopJson) {
        jdbc.update("DELETE FROM ma_runtime_binding WHERE binding_id = ?", bindingId);
        jdbc.update("INSERT INTO ma_runtime_binding (binding_id, request_id, scope_id, tenant_id, workspace_id,"
                        + " workspace_generation, canonical_cwd, capability_digest, isolation_class, provisioner_kind,"
                        + " storage_id, runtime_generation, binding_state, attestation_generation, is_drain_requested,"
                        + " operation_generation, record_version, last_active_at, loss_evidence_json, stop_evidence_json)"
                        + " VALUES (?, ?, ?, 'tenant', ?, '1', '/workspace', 'cap', 'workspace', 'external-workspace',"
                        + " 'storage', ?, ?, 1, 0, 1, 1, 1000, ?, ?)",
                bindingId, ("req-" + workspace).getBytes(StandardCharsets.UTF_8),
                ("scope-" + workspace).getBytes(StandardCharsets.UTF_8), workspace, generation, state,
                lossJson, stopJson);
    }

    private void updateRuntimeBindingEvidence(String bindingId, String state, String lossJson, String stopJson) {
        jdbc.update("UPDATE ma_runtime_binding SET binding_state = ?, loss_evidence_json = ?, stop_evidence_json = ?"
                        + " WHERE binding_id = ?", state, lossJson, stopJson, bindingId);
    }

    private static String recoveryEvidence(RuntimeRecoveryEvidence.Fact fact, String source) {
        return new RuntimeRecoveryEvidence("ev-" + fact.name() + "-" + source, fact, source, Instant.EPOCH,
                "host-1", "prov-1", "rt-1", "inc-1", "lease-1", 1L,
                new RuntimeResourceHandle("external-workspace", 2, Map.of("id", "container-1"))).toJson();
    }

    private ObjectNode phase(String name, long revision, JsonNode previous) throws Exception {
        ObjectNode body = ManagedConfigInstallContractTest.record(ManagedConfigInstallContractTest.content(name), revision);
        if (previous != null) {
            byte[] bytes = ExtensionRecordJournal.bytes(previous);
            body.putObject("previousRecordRef").put("resourceId", ExtensionRecordJournal.resourceId(bytes)).put("kind", "managed-config_install")
                    .put("schemaVersion", 1).put("byteLength", bytes.length).put("digest", DigestUtils.sha256Hex(bytes));
        }
        for (String field : List.of("rootSnapshotRef", "bundleRef")) {
            if (!body.path(field).isNull()) {
                ObjectNode ref = (ObjectNode) body.path(field);
                byte[] bytes = resourceBytes(ref.path("resourceId").asText());
                ref.put("byteLength", bytes.length).put("digest", DigestUtils.sha256Hex(bytes));
            }
        }
        for (String field : List.of("stageAckRefs", "enableAckRefs")) {
            for (JsonNode ref : body.path(field)) {
                ((ObjectNode) ref).put("digest", DigestUtils.sha256Hex("{}"));
            }
        }
        return body;
    }

    private List<CommitResource> resources() {
        List<CommitResource> resources = new ArrayList<>();
        for (String id : List.of("root", "next-root", "bundle", "other-bundle", "hstage", "other-hstage", "rstage", "henable", "renable")) {
            byte[] bytes = resourceBytes(id);
            resources.add(new CommitResource(id, "managed-test", 1, bytes.length, DigestUtils.sha256Hex(bytes),
                    Base64.getEncoder().encodeToString(bytes)));
        }
        return resources;
    }

    private String registerWorkspace() {
        String workspace = UUID.randomUUID().toString();
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id, display_name, config_ref, policy_ref, state)"
                        + " VALUES ('tenant', ?, 1, 'storage', ?, ?, ?, 'ACTIVE')", workspace, workspace, WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role) VALUES ('tenant', ?, ?, 'OPERATOR')", workspace, "actor".getBytes(StandardCharsets.UTF_8));
        return workspace;
    }

    private ExtensionRecordJournal publicJournal(String id, String workspace) {
        var journal = new ExtensionRecordJournal(store, "tenant", workspace, id).open();
        jdbc.update("UPDATE ma_session SET session_kind='PUBLIC', agent_id='qwen-code', workspace_id=?, workspace_generation=1, workspace_storage_id='storage',"
                + " cwd_relative='.', context_config_ref=?, context_revision=1, workspace_config_ref=?, workspace_policy_ref=?, creator_actor_key=?,"
                + " tool_profile='hosted-workspace-shell/1' WHERE tenant_id=? AND session_id=?", workspace, WorkspaceExecutionProfile.CONTEXT_CONFIG_REF,
                WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF, "actor".getBytes(StandardCharsets.UTF_8),
                "tenant".getBytes(StandardCharsets.UTF_8), id.getBytes(StandardCharsets.UTF_8));
        return journal;
    }

    private <T> T transaction(java.util.function.Supplier<T> work) { return new TransactionTemplate(transactionManager).execute(status -> work.get()); }
    private void assertBusy(org.assertj.core.api.ThrowableAssert.ThrowingCallable work) {
        assertRefused("session_context_busy", work);
    }

    private void assertRefused(String code, org.assertj.core.api.ThrowableAssert.ThrowingCallable work) {
        assertThatThrownBy(work).isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo(code));
    }
}
