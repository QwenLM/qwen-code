package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.RecoveryStatus;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AcquireWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitResource;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitTransactionRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.InputBlock;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.StoreModels.HarnessEvent;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ProjectedEvent;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.apache.commons.codec.digest.DigestUtils;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.beans.factory.support.StaticListableBeanFactory;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Clock;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.clearInvocations;
import static org.mockito.Mockito.doReturn;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.spy;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class SessionRecoveryInitialStateTest {
    private static final String TENANT = "initial-tenant";
    private static final String WORKSPACE = "initial-workspace";
    private static final String TOKEN = "initial-writer-token-01234567890";
    private final ObjectMapper json = new ObjectMapper();
    private final RequestDigests digests = new RequestDigests();
    private final HarnessConnector harness = mock(HarnessConnector.class);
    private final HarnessCoordinator coordinator = mock(HarnessCoordinator.class);
    private JdbcDataSource source;
    private JdbcTemplate jdbc;
    private ManagedAgentStore store;
    private JdbcManagedSessionStore journals;
    private ManagedAgentService sessions;
    private String sessionId;
    private long generation;
    private long revision;
    private long sequence;
    private JsonNode nativeFixture;
    @TempDir
    private Path directory;

    @BeforeEach
    void setup() {
        source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:recovery-initial-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        var registry = new JdbcManagedWorkspaceRegistry(jdbc);
        store = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, json, Clock.systemUTC(), events -> {}, registry,
                new ManagedAgentProperties(), new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        journals = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc);
        when(harness.isAvailable()).thenReturn(true);
        when(harness.supportsFencedTitles()).thenReturn(true);
        sessions = new ManagedAgentService(store, digests, coordinator, harness, registry, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        sessionId = sessions.createSession(TENANT, "actor", "create", "qwen-code", null,
                "Untouched", null, List.of()).sessionId();
    }

    @Test
    void aPersistedEmptySessionRenameRemainsSendableAfterHarnessCacheLoss() throws Exception {
        // The synchronous rename settles the title in one local SQL transaction
        // and no longer establishes a Harness boot attachment, so it does not
        // seed the journal through createOrLoad. Seed the pristine initial
        // journal (genesis + rename) directly as the Harness state this recovery
        // case pins; the best-effort title notification is a no-op here and must
        // not append another commit. The guarantee under test is unchanged: an
        // empty Session with a proven initial journal stays sendable after the
        // Harness cache is lost, without re-attaching.
        genesis();
        rename();
        sessions.renameSession(TENANT, "actor", "rename", sessionId, "Renamed");
        assertThat(store.requireSession(TENANT, sessionId).title()).isEqualTo("Renamed");
        assertThat(store.findLatestTurns(TENANT, List.of(sessionId))).isEmpty();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_journal_tx", Integer.class)).isEqualTo(3);
        clearInvocations(harness, coordinator);

        var recovery = recovery(journals);
        var services = new StaticListableBeanFactory(Map.of("recovery", recovery));
        sessions.setRecoveryServices(services.getBeanProvider(SessionRecoveryService.class));
        assertThat(sessions.getWebShellSession(TENANT, "actor", sessionId).recovery().nextTurnAllowed()).isTrue();
        assertThat(recovery.query(TENANT, "actor", sessionId).state()).isEqualTo("ready");
        verify(harness, never()).createOrLoad(anyString(), anyString(), eq(true), eq(true));
        verify(harness, never()).inspectRecovery(anyString(), anyString(), anyString());
        var admitted = sessions.submitTurn(TENANT, "actor", "first-turn", sessionId,
                List.of(new InputBlock("input_text", "First message")));
        assertThat(admitted.turnId()).isNotNull();
        assertThat(store.findTurn(TENANT, sessionId, admitted.turnId()).orElseThrow().status()).isEqualTo("ACCEPTED");
    }

    @Test
    void cancellingBeforeAnyNativeSubmissionStillAllowsTheFirstRealInput() {
        cancelBeforeSubmission("first-cancelled");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_head", Integer.class)).isZero();
        assertThat(recovery(journals).query(TENANT, "actor", sessionId).nextTurnAllowed()).isTrue();
        assertThat(sessions.submitTurn(TENANT, "actor", "first-real-input", sessionId,
                List.of(new InputBlock("input_text", "First real input"))).turnId()).isNotNull();
    }

    @Test
    void cancelledUnsubmittedWorkCanUseAProvenInitialJournal() throws Exception {
        genesis();
        rename();
        cancelBeforeSubmission("unsubmitted");
        assertThat(recovery(journals).query(TENANT, "actor", sessionId).nextTurnAllowed()).isTrue();
    }

    // #22639: the claim deadline can pass more than once before a Harness has capacity again.
    @ParameterizedTest
    @ValueSource(strings = {"missing-journal", "pristine-journal"})
    void claimTimeoutsBeforeAnySubmissionStillAllowTheNextTurn(String nativeHistory) throws Exception {
        if ("pristine-journal".equals(nativeHistory)) {
            genesis();
            rename();
        }
        for (String key : List.of("first", "second")) {
            String turnId = failBeforeSubmission(key);
            assertThat(recovery(journals).query(TENANT, "actor", sessionId).nextTurnAllowed()).isTrue();
            var failed = store.findTurn(TENANT, sessionId, turnId).orElseThrow();
            assertThat(failed.status()).isEqualTo("FAILED");
            assertThat(failed.errorCode()).isEqualTo("hosted_harness_capacity_unavailable");
        }
        assertThat(sessions.submitTurn(TENANT, "actor", "next", sessionId,
                List.of(new InputBlock("input_text", "Next"))).turnId()).isNotNull();
    }

    @ParameterizedTest
    @ValueSource(strings = {"missing-journal", "pristine-journal"})
    void aLaterUnsubmittedCancellationCannotHideAnEarlierPossibleSubmission(String nativeHistory) throws Exception {
        String earlier = cancelBeforeSubmission("earlier");
        jdbc.update("UPDATE ma_turn SET status = 'FAILED', is_submission_attempted = TRUE, harness_event_epoch = 'earlier-epoch'"
                + " WHERE turn_id = ?", earlier);
        if ("pristine-journal".equals(nativeHistory)) {
            genesis();
            rename();
        }
        String latest = cancelBeforeSubmission("latest");
        jdbc.update("UPDATE ma_turn SET gmt_create = gmt_create + 10 WHERE turn_id = ?", latest);
        assertThat(recovery(journals).query(TENANT, "actor", sessionId).nextTurnAllowed()).isFalse();
    }

    // A Harness that crashed after a settled Turn leaves a live head and no attachment. Turns no Harness
    // received after that change nothing, so the settled Turn still decides.
    @ParameterizedTest
    @ValueSource(strings = {"FAILED", "CANCELLED"})
    void unsubmittedTurnsAfterASettledOneStillAllowTheNextTurn(String status) {
        settleNatively();
        assertThat(recovery(journals).query(TENANT, "actor", sessionId).nextTurnAllowed()).isTrue();
        for (String key : List.of("first", "second")) {
            String turnId = endBeforeSubmission(status, key);
            var ready = recovery(journals).query(TENANT, "actor", sessionId);
            assertThat(ready.state()).isEqualTo("ready");
            assertThat(ready.turnId()).isEqualTo(turnId);
            assertThat(ready.nextTurnAllowed()).isTrue();
            assertThat(recovery(journals).recheck(TENANT, "actor", sessionId, turnId)).isEqualTo(ready);
        }
        verify(harness, never()).recheckRecoveryCleanup(anyString(), anyString(), anyString());
        assertThat(sessions.submitTurn(TENANT, "actor", "next", sessionId,
                List.of(new InputBlock("input_text", "Next"))).turnId()).isNotNull();
    }

    @ParameterizedTest
    @CsvSource({"FAILED,terminal", "CANCELLED,terminal", "FAILED,runtime", "FAILED,attachment", "FAILED,sealed",
            "FAILED,worktree", "CANCELLED,worktree", "FAILED,admitted", "CANCELLED,admitted", "FAILED,earlier-admitted"})
    void anUnsubmittedTurnCannotHideWhatTheTurnBeforeItLeft(String status, String cut) {
        settleNatively();
        String earlier = endBeforeSubmission(status, "earlier");
        String latest = endBeforeSubmission(status, "latest");
        assertThat(recovery(journals).query(TENANT, "actor", sessionId).nextTurnAllowed()).isTrue();
        switch (cut) {
            case "terminal" -> jdbc.update("UPDATE ma_public_event SET source_key = NULL WHERE is_terminal = 1");
            case "runtime" -> jdbc.update("INSERT INTO ma_session_record (tenant_id, workspace_id, session_id, domain,"
                    + " record_id, revision, record_resource_id, runtime_state, gmt_create)"
                    + " VALUES (?, ?, ?, 'child_run', 'run', 1, 'resource', 'ready', 0)", TENANT, WORKSPACE, sessionId);
            case "attachment" -> when(harness.cachedRecoveryAttachment(TENANT, sessionId))
                    .thenReturn(new HarnessConnector.Attachment("boot"));
            case "sealed" -> jdbc.update("UPDATE ma_session_head SET state = 'SEALED'");
            case "worktree" -> {
                store = spy(store);
                doReturn(new SessionWorktreeStore.Descriptor("worktree", sessionId, WORKSPACE, "blocked", "branch",
                        "commit", ".", null, 1, "maintenance_stop_unverified"))
                        .when(store).findSessionWorktree(TENANT, sessionId);
            }
            // A withdrawn mark reads like no submission; only the journal still shows the input.
            case "admitted" -> admitInJournal(latest);
            case "earlier-admitted" -> admitInJournal(earlier);
            default -> throw new AssertionError(cut);
        }
        assertThat(recovery(journals).query(TENANT, "actor", sessionId).nextTurnAllowed()).isFalse();
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void aColdRecheckAfterAnUnsubmittedFailureTargetsTheLastInputAHarnessHolds(boolean admitted) {
        String settled = settleNatively();
        jdbc.update("UPDATE ma_public_event SET source_key = NULL WHERE is_terminal = 1");
        String latest = endBeforeSubmission("FAILED", "latest");
        if (admitted) {
            admitInJournal(latest);
        }
        String prompt = promptOf(admitted ? latest : settled);
        when(harness.recheckRecoveryCleanup(TENANT, sessionId, prompt)).thenAnswer(call -> {
            when(harness.confirmRecovery(TENANT, sessionId, null))
                    .thenReturn(new RecoveryStatus("ready", null, prompt, true, true, true));
            return true;
        });
        assertThat(recovery(journals).query(TENANT, "actor", sessionId).actions().recheck()).isTrue();
        var result = recovery(journals).recheck(TENANT, "actor", sessionId, latest);
        assertThat(result.turnId()).isEqualTo(latest);
        assertThat(result.nextTurnAllowed()).isTrue();
    }

    @Test
    void cancellingUnsubmittedWorkCannotIgnoreAChangedInitialJournal() throws Exception {
        genesis();
        cancelBeforeSubmission("unsubmitted");
        jdbc.update("DELETE FROM ma_session_journal_tx");
        assertThat(recovery(journals).query(TENANT, "actor", sessionId).nextTurnAllowed()).isFalse();
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void withdrawingAnAttemptAndCancellingCannotHideALostBoundJournal(boolean newerCancellation) throws Exception {
        genesis();
        rename();
        var admitted = sessions.submitTurn(TENANT, "actor", "possibly-submitted", sessionId,
                List.of(new InputBlock("input_text", "Possibly submitted")));
        String turnId = admitted.turnId();
        assertThat(store.claimTurn(TENANT, sessionId, turnId, "owner", Duration.ofMinutes(1))).isPresent();
        assertThat(store.bindHarness(TENANT, sessionId, turnId, "owner", "bound-boot")).isTrue();
        store.markSubmissionAttempted(TENANT, sessionId, turnId, "owner");
        sessions.cancelTurn(TENANT, "actor", "cancel-attempt", sessionId, turnId);
        assertThat(store.withdrawSubmissionAttempted(TENANT, sessionId, turnId, "owner")).isTrue();
        store.cancelBeforeAdmission(TENANT, sessionId, turnId, "owner");
        var cancelled = store.findTurn(TENANT, sessionId, turnId).orElseThrow();
        assertThat(cancelled.status()).isEqualTo("CANCELLED");
        assertThat(cancelled.submissionAttempted()).isFalse();
        assertThat(cancelled.harnessEventEpoch()).isNull();
        if (newerCancellation) {
            turnId = cancelBeforeSubmission("newer");
            jdbc.update("UPDATE ma_turn SET gmt_create = gmt_create + 10 WHERE turn_id = ?", turnId);
        }
        assertThat(store.requireSession(TENANT, sessionId).harnessBootId()).isEqualTo("bound-boot");
        assertThat(recovery(journals).query(TENANT, "actor", sessionId).nextTurnAllowed()).isTrue();
        jdbc.update("DELETE FROM ma_session_head WHERE head_kind = 'MANAGED_SESSION'");
        clearInvocations(harness, coordinator);
        String promptId = store.findTurn(TENANT, sessionId, turnId).orElseThrow().promptId();
        when(harness.inspectRecovery(TENANT, sessionId, promptId))
                .thenReturn(new HarnessConnector.RecoveryStatus("ready", null, promptId, true, true, true));
        var recovery = recovery(journals).query(TENANT, "actor", sessionId);
        assertThat(recovery.state()).isEqualTo("operator_required");
        assertThat(recovery.nextTurnAllowed()).isFalse();
        assertThat(recovery.actions().recheck()).isFalse();
        verify(harness, never()).inspectRecovery(anyString(), anyString(), anyString());
        verify(harness, never()).recheckRecoveryCleanup(anyString(), anyString(), anyString());
    }

    @ParameterizedTest
    @ValueSource(strings = {"input.accepted", "model.attempt", "tool.intent", "tool.receipt", "hosted.cleanup",
            "checkpoint.committed", "context.compacted", "unknown.future.event", "extension", "turn-activation"})
    void anApparentlyInitialHeadWithExecutionOrUnknownFactsDoesNotAdmitInput(String kind) throws Exception {
        genesis();
        rename();
        JsonNode payload = json.createObjectNode();
        if ("extension".equals(kind)) {
            payload = json.createObjectNode().put("domain", "hook_execution");
            kind = "domain.committed";
        } else if ("turn-activation".equals(kind)) {
            payload = json.createObjectNode().set("subject", json.createObjectNode().put("type", "turn"));
            kind = "activation.changed";
        }
        // Corrupt the stored bytes and their byte digest together: the narrow
        // initial proof must still inspect their meaning instead of trusting READY.
        replaceRenameRecord(kind, payload);
        assertThat(recovery(journals).query(TENANT, "actor", sessionId).nextTurnAllowed()).isFalse();
    }

    @ParameterizedTest
    @ValueSource(strings = {"digest", "gap", "compaction", "checkpoint", "sequence", "activation", "foreign", "empty", "blocked",
            "genesis-transaction", "genesis-command", "genesis-content", "metadata-epoch", "trailing-newline"})
    void damagedOrIncompleteInitialEvidenceRemainsUnknown(String kind) throws Exception {
        genesis();
        switch (kind) {
            case "digest" -> jdbc.update("UPDATE ma_session_journal_tx SET record_digest = ?", "0".repeat(64));
            case "gap" -> jdbc.update("UPDATE ma_session_head SET journal_revision = journal_revision + 1");
            case "compaction" -> jdbc.update("UPDATE ma_session_head SET compacted_through_revision = 1");
            case "checkpoint" -> jdbc.update("UPDATE ma_session_head SET latest_checkpoint_resource_id = 'checkpoint'");
            case "sequence" -> jdbc.update("UPDATE ma_session_head SET committed_sequence = committed_sequence + 1");
            case "activation" -> jdbc.update("UPDATE ma_session_head SET activation_epoch = activation_epoch + 1");
            case "foreign" -> jdbc.update("UPDATE ma_session_journal_tx SET workspace_id = 'foreign'");
            case "empty" -> jdbc.update("DELETE FROM ma_session_journal_tx");
            case "blocked" -> jdbc.update("UPDATE ma_session_head SET recovery_status = 'BLOCKED_EXECUTION'");
            case "genesis-transaction" -> jdbc.update("UPDATE ma_session_journal_tx SET transaction_id = 'genesis' WHERE journal_revision = 1");
            case "genesis-command" -> jdbc.update("UPDATE ma_session_journal_tx SET command_id = 'genesis' WHERE journal_revision = 1");
            case "genesis-content" -> jdbc.update("UPDATE ma_session_journal_tx SET content_digest = ? WHERE journal_revision = 1", "0".repeat(64));
            case "metadata-epoch" -> {
                rename();
                jdbc.update("UPDATE ma_session_journal_tx SET activation_epoch = activation_epoch + 1 WHERE journal_revision = 3");
                jdbc.update("UPDATE ma_session_head SET activation_epoch = activation_epoch + 1");
            }
            case "trailing-newline" -> {
                rename();
                byte[] bytes = jdbc.queryForObject("SELECT record_bytes FROM ma_session_journal_tx WHERE journal_revision = 3", byte[].class);
                byte[] truncated = Arrays.copyOf(bytes, bytes.length - 1);
                jdbc.update("UPDATE ma_session_journal_tx SET record_bytes = ?, byte_length = ?, record_digest = ? WHERE journal_revision = 3",
                        truncated, truncated.length, DigestUtils.sha256Hex(truncated));
            }
            default -> throw new AssertionError(kind);
        }
        var result = recovery(journals).query(TENANT, "actor", sessionId);
        assertThat(result.nextTurnAllowed()).isFalse();
        assertThat(result.actions().recheck()).isFalse();
    }

    @ParameterizedTest
    @ValueSource(strings = {"definition", "root", "metadata", "install"})
    void missingOrCorruptInitialResourcesCannotProveReadiness(String id) throws Exception {
        genesis();
        rename();
        String resourceId = jdbc.queryForObject("SELECT resource_id FROM ma_resource WHERE kind = ?", String.class,
                switch (id) {
                    case "metadata" -> "managed-session_metadata";
                    case "install" -> "managed-activation-install";
                    default -> "managed-" + id;
                });
        if ("root".equals(id) || "metadata".equals(id)) {
            jdbc.update("UPDATE ma_resource SET inline_bytes = ? WHERE resource_id = ?",
                    "broken".getBytes(StandardCharsets.UTF_8), resourceId);
        } else {
            jdbc.update("DELETE FROM ma_resource_ref WHERE resource_id = ?", resourceId);
            jdbc.update("DELETE FROM ma_resource WHERE resource_id = ?", resourceId);
        }
        assertThat(recovery(journals).query(TENANT, "actor", sessionId).nextTurnAllowed()).isFalse();
    }

    @Test
    void aDigestCorrectMalformedDefinitionCommittedThroughTheStoreCannotProveReadiness() throws Exception {
        prepareGenesis();
        ObjectNode genesis = (ObjectNode) nativeFixture.path("commits").get(0);
        String[] lines = new String(Base64.getDecoder().decode(genesis.path("recordBytesBase64").asText()),
                StandardCharsets.UTF_8).split("\n");
        ObjectNode header = (ObjectNode) json.readTree(lines[1]);
        ObjectNode ref = (ObjectNode) header.path("managedSession").path("definitionRef");
        byte[] definition = "not-json".getBytes(StandardCharsets.UTF_8);
        String digest = DigestUtils.sha256Hex(definition);
        ref.put("byteLength", definition.length).put("digest", digest);
        for (JsonNode resource : genesis.path("resources")) {
            if (resource.path("resourceId").equals(ref.path("resourceId"))) {
                ((ObjectNode) resource).put("byteLength", definition.length).put("digest", digest)
                        .put("bytesBase64", Base64.getEncoder().encodeToString(definition));
            }
        }
        byte[] rewritten = (lines[0] + "\n" + header + "\n").getBytes(StandardCharsets.UTF_8);
        String recordDigest = DigestUtils.sha256Hex(rewritten);
        genesis.put("recordBytesBase64", Base64.getEncoder().encodeToString(rewritten))
                .put("recordDigest", recordDigest).put("contentDigest", recordDigest);
        commit(genesis);
        commit(nativeFixture.path("commits").get(1));

        assertThat(jdbc.queryForObject("SELECT inline_bytes FROM ma_resource WHERE resource_id = ?",
                byte[].class, ref.path("resourceId").asText())).containsExactly(definition);
        assertThat(journals.hasPristineInitialJournal(TENANT, sessionId, WORKSPACE)).isFalse();
        assertThat(recovery(journals).query(TENANT, "actor", sessionId).nextTurnAllowed()).isFalse();
    }

    @Test
    void aHeadThatAdvancesDuringTheReadCannotProveInitialReadiness() throws Exception {
        genesis();
        JdbcTemplate moving = new ManagedSchemaJdbcTemplate(source) {
            @Override
            public <T> List<T> query(String sql, RowMapper<T> mapper, Object... arguments) {
                assertThat(sql).doesNotContainIgnoringCase("FOR UPDATE");
                var result = super.query(sql, mapper, arguments);
                if (sql.contains("FROM ma_session_journal_tx")) {
                    jdbc.update("UPDATE ma_session_head SET journal_revision = journal_revision + 1");
                }
                return result;
            }
        };
        assertThat(recovery(com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(moving)).query(TENANT, "actor", sessionId).nextTurnAllowed()).isFalse();
    }

    private SessionRecoveryService recovery(JdbcManagedSessionStore nativeStore) {
        return new SessionRecoveryService(sessions, store, coordinator, harness, new com.alibaba.qwen.code.managedagent.persistence.JdbcSessionRecoveryRepository(jdbc), nativeStore);
    }

    // A Turn a Harness admitted and settled. The connector mock then answers nothing, like after a crash.
    private String settleNatively() {
        String turnId = sessions.submitTurn(TENANT, "actor", "settled", sessionId,
                List.of(new InputBlock("input_text", "Settled"))).turnId();
        journals.acquireWriter(TENANT, sessionId, TOKEN, new AcquireWriterRequest(WORKSPACE, "writer", 60_000L));
        assertThat(store.claimTurn(TENANT, sessionId, turnId, "owner", Duration.ofMinutes(1))).isPresent();
        assertThat(store.bindHarness(TENANT, sessionId, turnId, "owner", "boot")).isTrue();
        store.markSubmissionAttempted(TENANT, sessionId, turnId, "owner");
        store.recordAdmission(TENANT, sessionId, turnId, "owner", "epoch", 0);
        store.recordHarnessEvents(TENANT, sessionId, turnId, "owner", "epoch", List.of(new HarnessEvent(7, "boot:epoch:7",
                new ProjectedEvent("turn.completed", Map.of("turnId", turnId), true, "COMPLETED", null, null))));
        assertThat(store.findTurn(TENANT, sessionId, turnId).orElseThrow().status()).isEqualTo("COMPLETED");
        return turnId;
    }

    private void admitInJournal(String turnId) {
        String promptId = promptOf(turnId);
        jdbc.update("INSERT INTO ma_session_journal_tx (tenant_id, workspace_id, session_id, journal_revision,"
                        + " command_ref, transaction_id, operation, command_id, content_digest, first_sequence,"
                        + " last_sequence, event_count, writer_generation, writer_id, writer_token_hash,"
                        + " activation_epoch, record_encoding, byte_length, record_digest, gmt_create)"
                        + " VALUES (?, ?, ?, 1, ?, ?, 'submitInput', ?, ?, 1, 1, 1, 1, 'writer', ?, 0, 'identity', 0, ?, 0)",
                TENANT, WORKSPACE, sessionId, ManagedIdentityRefs.commandRef("submitInput", promptId),
                promptId, promptId, "0".repeat(64), "0".repeat(64), "0".repeat(64));
    }

    private String promptOf(String turnId) {
        return store.findTurn(TENANT, sessionId, turnId).orElseThrow().promptId();
    }

    private String endBeforeSubmission(String status, String key) {
        return "FAILED".equals(status) ? failBeforeSubmission(key) : cancelBeforeSubmission(key);
    }

    private String failBeforeSubmission(String key) {
        String turnId = sessions.submitTurn(TENANT, "actor", key, sessionId,
                List.of(new InputBlock("input_text", "Never claimed"))).turnId();
        assertThat(store.claimTurn(TENANT, sessionId, turnId, "owner", Duration.ofMinutes(1))).isPresent();
        store.failTurn(TENANT, sessionId, turnId, "owner", "hosted_harness_capacity_unavailable", "Unclaimed.");
        return turnId;
    }

    private String cancelBeforeSubmission(String key) {
        var admitted = sessions.submitTurn(TENANT, "actor", key, sessionId,
                List.of(new InputBlock("input_text", "Cancelled before submission")));
        assertThat(store.claimTurn(TENANT, sessionId, admitted.turnId(), "owner", Duration.ofMinutes(1))).isPresent();
        sessions.cancelTurn(TENANT, "actor", key + "-cancel", sessionId, admitted.turnId());
        store.cancelBeforeAdmission(TENANT, sessionId, admitted.turnId(), "owner");
        var cancelled = store.findTurn(TENANT, sessionId, admitted.turnId()).orElseThrow();
        assertThat(cancelled.status()).isEqualTo("CANCELLED");
        assertThat(cancelled.submissionAttempted()).isFalse();
        return admitted.turnId();
    }

    private void genesis() throws Exception {
        prepareGenesis();
        commit(nativeFixture.path("commits").get(0));
        commit(nativeFixture.path("commits").get(1));
    }

    private void prepareGenesis() throws Exception {
        Path root = VerificationFixtures.repositoryRoot();
        Path output = directory.resolve("initial-journal.json");
        var process = new ProcessBuilder("node", root.resolve(
                "packages/managed-agent-server/verification/src/test/resources/recovery-initial-journal.mjs").toString(), sessionId)
                .directory(root.toFile()).redirectErrorStream(true).redirectOutput(output.toFile()).start();
        try {
            assertThat(process.waitFor(30, TimeUnit.SECONDS)).as("Core initial journal generator completed").isTrue();
            assertThat(process.exitValue()).as(Files.readString(output)).isZero();
        } finally {
            if (process.isAlive()) {
                process.destroyForcibly().waitFor(10, TimeUnit.SECONDS);
            }
        }
        nativeFixture = json.readTree(output.toFile());
        assertThat(nativeFixture.path("coldOpened").asBoolean()).isTrue();
        generation = journals.acquireWriter(TENANT, sessionId, TOKEN,
                new AcquireWriterRequest(WORKSPACE, "writer", 60_000L)).writerGeneration();
    }

    private void commit(JsonNode nativeCommit) {
        var resources = new ArrayList<CommitResource>();
        nativeCommit.path("resources").forEach(resource -> resources.add(json.convertValue(resource, CommitResource.class)));
        int recordCount = nativeCommit.path("eventCount").asInt() == 0 ? 2 : nativeCommit.path("eventCount").asInt() + 1;
        journals.commit(TENANT, sessionId, TOKEN, new CommitTransactionRequest(WORKSPACE, "writer", generation,
                revision, sequence, nativeCommit.path("transactionId").asText(), nativeCommit.path("operation").asText(),
                nativeCommit.path("commandId").asText(), nativeCommit.path("contentDigest").asText(),
                nativeCommit.path("firstSequence").asLong(), nativeCommit.path("lastSequence").asLong(),
                nativeCommit.path("eventCount").asInt(), nativeCommit.path("eventsDigest").asText(null),
                nativeCommit.path("previousCommitDigest").asText(null), nativeCommit.path("commitDigest").asText(null),
                nativeCommit.path("activationEpoch").asLong(), null, recordCount,
                nativeCommit.path("recordBytesBase64").asText(), nativeCommit.path("recordDigest").asText(), resources));
        revision++;
        sequence = nativeCommit.path("lastSequence").asLong();
    }

    private void rename() {
        commit(nativeFixture.path("commits").get(2));
    }

    private void replaceRenameRecord(String kind, JsonNode payload) throws Exception {
        byte[] bytes = jdbc.queryForObject("SELECT record_bytes FROM ma_session_journal_tx WHERE journal_revision = 3", byte[].class);
        String[] lines = new String(bytes, StandardCharsets.UTF_8).split("\n");
        ObjectNode record = (ObjectNode) json.readTree(lines[0]);
        record.withObject("/managedSession").put("kind", kind).set("payload", payload);
        ObjectNode marker = (ObjectNode) json.readTree(lines[1]);
        String eventsDigest = digests.digest(json.convertValue(List.of(record.path("managedSession")), Object.class)).substring(7);
        marker.withObject("/managedSession").put("eventsDigest", eventsDigest);
        String commitDigest = digests.digest(json.convertValue(marker.path("managedSession"), Object.class)).substring(7);
        String rewritten = record + "\n" + marker + "\n";
        jdbc.update("UPDATE ma_session_journal_tx SET record_bytes = ?, byte_length = ?, record_digest = ?,"
                        + " events_digest = ?, commit_digest = ? WHERE journal_revision = 3",
                rewritten.getBytes(StandardCharsets.UTF_8), rewritten.getBytes(StandardCharsets.UTF_8).length,
                DigestUtils.sha256Hex(rewritten), eventsDigest, commitDigest);
        jdbc.update("UPDATE ma_session_head SET last_commit_digest = ?", commitDigest);
    }
}
