package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.ParkedTurn;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.SealWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.WakeStamp;
import com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionKey;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.DemandBacklog;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.DemandMark;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Exchange;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Outcome;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Reply;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.State;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import org.apache.commons.codec.digest.DigestUtils;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.dao.DataAccessException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

public class HarnessPlacementStoreTest {
    protected JdbcTemplate jdbc;
    protected TransactionTemplate tx;
    protected JdbcHarnessPlacementStore placements;
    protected JdbcManagedSessionStore store;
    protected WriterCredentialPolicy credentials;
    private static final String TENANT = "tenant";
    private static final String SESSION = "session";
    private static final String WORKSPACE = "workspace";

    protected DataSource source() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:placement-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        return source;
    }

    @BeforeEach
    void setup() {
        var source = source();
        ManagedSchema.initialize(source);
        jdbc = new ReleaseFaultJdbc(source);
        tx = new TransactionTemplate(new DataSourceTransactionManager(source));
        placements = new JdbcHarnessPlacementStore(jdbc);
        var properties = new ManagedAgentProperties();
        properties.getSessionStore().setBindingKey("0123456789abcdef0123456789abcdef");
        credentials = new WriterCredentialPolicy(properties);
        store = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc, credentials);
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, gmt_create, gmt_modified)"
                + " VALUES (?, ?, 'qwen-code', 1, 1)", TENANT, SESSION);
    }

    @Test
    void freshBaselineRefusesAnAssignedPlacementWithoutItsOwner() {
        assertThat(jdbc.queryForMap("SELECT harness_instance_id, harness_owner_boot_id,"
                + " harness_placement_epoch, harness_placement_state FROM ma_session"))
                .containsEntry("harness_instance_id", null)
                .containsEntry("harness_owner_boot_id", null)
                .containsEntry("harness_placement_epoch", 0L)
                .containsEntry("harness_placement_state", "UNASSIGNED");
        assertThatThrownBy(() -> jdbc.update("UPDATE ma_session SET harness_instance_id = 'pod-a',"
                + " harness_placement_epoch = 1, harness_placement_state = 'ACTIVE'"))
                .isInstanceOfSatisfying(DataAccessException.class, error ->
                        assertThat(error.getMostSpecificCause().getMessage())
                                .containsIgnoringCase("ck_ma_harness_placement"));
        assertThat(placements.get(TENANT, SESSION)).isNull();
    }

    @ParameterizedTest
    @CsvSource({"CLOSE,CLOSING", "ARCHIVE,ARCHIVING", "DELETE,DELETING"})
    void pendingLifecycleCanMoveOnlyUnderItsCurrentClaimAndWriterFence(OperationKind kind, String pendingStatus) {
        var owner = tx.execute(status -> placements.assign(TENANT, SESSION, "pod-a", "boot-a"));
        tx.executeWithoutResult(status -> store.acquireWriter(TENANT, SESSION, token(owner),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-a", 60_000L)));
        pendingLifecycle(kind, pendingStatus);
        var operation = new OperationRecord(TENANT, SESSION, "close", kind, "request", "PENDING",
                "ADMITTED", "LEASED", "ACTIVE", null, "worker", 7, 0, null, 1);
        assertThatThrownBy(() -> tx.execute(status -> placements.takeover(TENANT, SESSION, owner, "pod-b", "boot-b")))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("harness_placement_not_admitted");
        assertThatThrownBy(() -> tx.execute(status -> placements.takeoverForLifecycle(operation, owner, "pod-b", "boot-b")))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("harness_owner_still_live");
        jdbc.update("UPDATE ma_session_head SET writer_lease_until = 1 WHERE tenant_id = ? AND session_id = ?", TENANT, SESSION);
        var successor = tx.execute(status -> placements.takeoverForLifecycle(operation, owner, "pod-b", "boot-b"));
        assertThat(successor.epoch()).isEqualTo(2);
        jdbc.update("UPDATE ma_operation SET claim_generation = 8 WHERE operation_id = ?", "close");
        assertThatThrownBy(() -> tx.execute(status -> placements.assignForLifecycle(operation, "pod-c", "boot-c")))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("workspace_lifecycle_claim_fenced");
    }

    @ParameterizedTest
    @CsvSource({"CLOSE,CLOSING", "ARCHIVE,ARCHIVING", "DELETE,DELETING"})
    void pendingLifecycleIsAPullOnlyCandidateClaimedPlacementOnlyUnderItsOperationsClaim(OperationKind kind,
            String pendingStatus) {
        var owner = tx.execute(status -> placements.assign(TENANT, SESSION, "pod-a", "boot-a"));
        tx.executeWithoutResult(status -> store.acquireWriter(TENANT, SESSION, token(owner),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-a", 60_000L)));
        pendingLifecycle(kind, pendingStatus);
        jdbc.update("UPDATE ma_session_head SET writer_lease_until = 1 WHERE tenant_id = ? AND session_id = ?", TENANT, SESSION);
        tx.execute(status -> placements.recordDemand(TENANT, SESSION));
        var lifecycle = new HarnessPlacementStore.LifecycleClaim("close", kind.name(), 7, "worker", 1);
        assertThat(placements.findClaimCandidates(10)).isEmpty();
        assertThat(placements.findFirstPlacementCandidates(10, false)).isEmpty();
        assertThat(placements.findFirstPlacementCandidates(10, true))
                .containsExactly(new HarnessPlacementStore.Candidate(owner, false, lifecycle));

        var moved = new HarnessPlacementStore.LifecycleClaim("close", kind.name(), 6, "worker", 1);
        assertThatThrownBy(() -> tx.execute(status -> placements.claimForLifecycle(owner, moved, "pod-b", "boot-b")))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("workspace_lifecycle_claim_fenced");
        assertThatThrownBy(() -> tx.execute(status -> placements.claim(TENANT, SESSION, owner, "pod-b", "boot-b", true)))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("harness_placement_not_admitted");
        var claim = tx.execute(status -> placements.claimForLifecycle(owner, lifecycle, "pod-b", "boot-b"));
        assertThat(claim.placement()).isEqualTo(
                new JdbcHarnessPlacementStore.Placement(TENANT, SESSION, null, "pod-b", "boot-b", 2, "ACTIVE"));
        assertThat(claim.loads()).isFalse();
        assertThat(placements.holder(TENANT, SESSION)).isEqualTo(new HarnessPlacementStore.Holder(claim.placement(), true, true));
        assertThat(placements.findReservedClaims("pod-b", "boot-b", 10)).containsExactly(claim);
        assertThat(placements.findFirstPlacementCandidates(10, true)).isEmpty();

        jdbc.update("UPDATE ma_session SET harness_claim_reserved_until = 1 WHERE tenant_id = ? AND session_id = ?",
                TENANT, SESSION);
        assertThat(placements.findFirstPlacementCandidates(10, true))
                .extracting(HarnessPlacementStore.Candidate::lifecycle).containsExactly(lifecycle);
        jdbc.update("UPDATE ma_operation SET claim_until = 1 WHERE operation_id = 'close'");
        assertThat(placements.findFirstPlacementCandidates(10, true)).isEmpty();
        assertThatThrownBy(() -> tx.execute(status -> placements.claimForLifecycle(claim.placement(), lifecycle,
                "pod-c", "boot-c")))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("workspace_lifecycle_claim_fenced");
    }

    @Test
    void holderLivenessFollowsTheClaimReservationThenTheWriterLeaseAndTakeoverClearsPullHeld() {
        var owner = tx.execute(status -> placements.assign(TENANT, SESSION, "pod-a", "boot-a"));
        assertThat(placements.holder(TENANT, SESSION))
                .isEqualTo(new HarnessPlacementStore.Holder(owner, false, false));
        assertThat(placements.holder(TENANT, "absent")).isEqualTo(new HarnessPlacementStore.Holder(null, false, false));
        var claim = tx.execute(status -> placements.claim(TENANT, SESSION, owner, "pod-b", "boot-b", false));
        assertThat(placements.holder(TENANT, SESSION).pullHeld()).isFalse();
        assertThat(livePullHeld()).isEmpty();
        jdbc.update("UPDATE ma_session SET is_harness_pull_held = 1 WHERE tenant_id = ? AND session_id = ?",
                TENANT, SESSION);
        assertThat(placements.holder(TENANT, SESSION))
                .isEqualTo(new HarnessPlacementStore.Holder(claim.placement(), true, true));
        assertThat(livePullHeld()).containsExactly(new SessionKey(TENANT, SESSION));

        jdbc.update("UPDATE ma_session SET harness_claim_reserved_until = 1 WHERE tenant_id = ? AND session_id = ?",
                TENANT, SESSION);
        assertThat(placements.holder(TENANT, SESSION).live()).isFalse();
        assertThat(livePullHeld()).isEmpty();
        jdbc.update("UPDATE ma_session SET harness_claim_reserved_until = ? WHERE tenant_id = ? AND session_id = ?",
                JdbcHarnessPlacementStore.now(jdbc) + 30_000, TENANT, SESSION);
        tx.executeWithoutResult(status -> store.acquireWriter(TENANT, SESSION, token(claim.placement()),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-b", 60_000L)));
        assertThat(jdbc.queryForObject("SELECT harness_claim_reserved_until FROM ma_session WHERE tenant_id = ?"
                + " AND session_id = ?", Long.class, TENANT, SESSION)).isNull();
        assertThat(placements.holder(TENANT, SESSION).live()).isTrue();
        assertThat(livePullHeld()).containsExactly(new SessionKey(TENANT, SESSION));
        jdbc.update("UPDATE ma_session_head SET writer_lease_until = 1 WHERE tenant_id = ? AND session_id = ?",
                TENANT, SESSION);
        assertThat(placements.holder(TENANT, SESSION).live()).isFalse();
        assertThat(livePullHeld()).isEmpty();

        var successor = tx.execute(status -> placements.takeover(TENANT, SESSION, claim.placement(), "pod-c", "boot-c"));
        assertThat(placements.holder(TENANT, SESSION).placement()).isEqualTo(successor);
        assertThat(placements.holder(TENANT, SESSION).pullHeld()).isFalse();
    }

    @Test
    void aChannelClaimMarksItsPlacementPullHeldUntilTheNextTakeoverWritesTheMarker() {
        var owner = tx.execute(status -> placements.assign(TENANT, SESSION, "pod-a", "boot-a"));
        var claim = tx.execute(status -> placements.claim(TENANT, SESSION, owner, "pod-b", "boot-b", true));
        assertThat(placements.holder(TENANT, SESSION))
                .isEqualTo(new HarnessPlacementStore.Holder(claim.placement(), true, true));
        assertThat(placements.holdsPullHeld("pod-b", "boot-b")).isTrue();
        assertThat(placements.holdsPullHeld("pod-b", "boot-other")).isFalse();
        assertThat(placements.holdsPullHeld("pod-a", "boot-a")).isFalse();

        // A claim by a poller without the channel leaves the next placement served by push.
        jdbc.update("UPDATE ma_session SET harness_claim_reserved_until = 1 WHERE tenant_id = ? AND session_id = ?",
                TENANT, SESSION);
        var plain = tx.execute(status -> placements.claim(TENANT, SESSION, claim.placement(), "pod-c", "boot-c",
                false));
        assertThat(placements.holder(TENANT, SESSION).pullHeld()).isFalse();
        assertThat(placements.holdsPullHeld("pod-b", "boot-b")).isFalse();

        jdbc.update("UPDATE ma_session SET harness_claim_reserved_until = 1 WHERE tenant_id = ? AND session_id = ?",
                TENANT, SESSION);
        var held = tx.execute(status -> placements.claim(TENANT, SESSION, plain.placement(), "pod-b", "boot-b",
                true));
        assertThat(placements.holdsPullHeld("pod-b", "boot-b")).isTrue();
        // A released placement keeps the marker but is no longer held.
        jdbc.update("UPDATE ma_session SET harness_placement_state = 'RELEASED' WHERE tenant_id = ? AND session_id = ?",
                TENANT, SESSION);
        assertThat(placements.holdsPullHeld("pod-b", "boot-b")).isFalse();
        assertThat(held.placement().epoch()).isEqualTo(owner.epoch() + 3);
    }

    @Test
    void placementOfAnswersOnlyForTheHolderProcess() {
        var owner = tx.execute(status -> placements.assign(TENANT, SESSION, "pod-a", "boot-a"));
        assertThat(placements.placementOf("pod-a", "boot-a", SESSION)).isEqualTo(owner);
        assertThat(placements.placementOf("pod-a", "boot-b", SESSION)).isNull();
        assertThat(placements.placementOf("pod-b", "boot-a", SESSION)).isNull();
        assertThat(placements.placementOf("pod-a", "boot-a", "absent")).isNull();
    }

    @Test
    void terminalSessionsDoNotRetainAnOldClientAfterTheirWriterStops() {
        var owner = tx.execute(status -> placements.assign(TENANT, SESSION, "pod-a", "boot-a"));
        tx.executeWithoutResult(status -> store.acquireWriter(TENANT, SESSION, token(owner),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-a", 60_000L)));
        jdbc.update("UPDATE ma_session SET status = 'CLOSED' WHERE tenant_id = ? AND session_id = ?", TENANT, SESSION);
        assertThat(placements.hasUnreleasedOwnership("pod-a", "boot-a")).isTrue();
        jdbc.update("UPDATE ma_session_head SET state = 'SEALED' WHERE tenant_id = ? AND session_id = ?", TENANT, SESSION);
        assertThat(placements.hasUnreleasedOwnership("pod-a", "boot-a")).isFalse();
        jdbc.update("UPDATE ma_session SET status = 'ARCHIVED' WHERE tenant_id = ? AND session_id = ?", TENANT, SESSION);
        assertThat(placements.hasUnreleasedOwnership("pod-a", "boot-a")).isFalse();
        jdbc.update("UPDATE ma_session SET status = 'CLOSING' WHERE tenant_id = ? AND session_id = ?", TENANT, SESSION);
        assertThat(placements.hasUnreleasedOwnership("pod-a", "boot-a")).isTrue();
    }

    @Test
    void neverAcquiredPlacementCanMoveAndRejectsTheOriginalGrant() {
        var first = tx.execute(status -> placements.assign(TENANT, SESSION, "pod-a", "boot-a"));
        String originalToken = token(first);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_head WHERE tenant_id = ? AND session_id = ?",
                Integer.class, TENANT, SESSION)).isZero();
        var successor = tx.execute(status -> placements.takeover(TENANT, SESSION, first, "pod-b", "boot-b"));
        assertThat(successor.epoch()).isEqualTo(2);
        assertThat(placements.get(TENANT, SESSION)).isEqualTo(successor);
        assertThatThrownBy(() -> tx.execute(status -> store.acquireWriter(TENANT, SESSION, originalToken,
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-a", 60_000L))))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("writer_credential_invalid");
        var acquired = tx.execute(status -> store.acquireWriter(TENANT, SESSION, token(successor),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-b", 60_000L)));
        assertThat(acquired.writerGeneration()).isPositive();
    }

    @Test
    void placementIsStickyAndAFormerOwnerCannotReacquireAfterExpiry() {
        var first = tx.execute(status -> placements.assign(TENANT, SESSION, "pod-a", "boot-a"));
        var repeated = tx.execute(status -> placements.assign(TENANT, SESSION, "pod-b", "boot-b"));
        assertThat(repeated).isEqualTo(first);
        String token = token(first);
        var grant = tx.execute(status -> store.acquireWriter(TENANT, SESSION, token,
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-a", 60_000L)));
        assertThatThrownBy(() -> tx.execute(status -> placements.takeover(TENANT, SESSION, first, "pod-b", "boot-b")))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("harness_owner_still_live");
        jdbc.update("UPDATE ma_session_head SET writer_lease_until = 1 WHERE tenant_id = ? AND session_id = ?"
                + " AND head_kind = 'MANAGED_SESSION'", TENANT, SESSION);
        var next = tx.execute(status -> placements.takeover(TENANT, SESSION, first, "pod-b", "boot-b"));
        assertThat(next.epoch()).isEqualTo(2);
        assertThatThrownBy(() -> tx.execute(status -> store.acquireWriter(TENANT, SESSION, token,
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-a", 60_000L))))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("writer_credential_invalid");
        var successor = tx.execute(status -> store.acquireWriter(TENANT, SESSION, token(next),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-b", 60_000L)));
        assertThat(successor.writerGeneration()).isGreaterThan(grant.writerGeneration());
        assertThatThrownBy(() -> tx.execute(status -> store.sealWriter(TENANT, SESSION, token,
                new ManagedSessionStoreModels.SealWriterRequest(WORKSPACE, "boot-a", grant.writerGeneration()))))
                .isInstanceOf(ManagedAgentException.class);
        var renewed = tx.execute(status -> store.renewWriter(TENANT, SESSION, token(next),
                new ManagedSessionStoreModels.RenewWriterRequest(WORKSPACE, "boot-b", successor.writerGeneration(), 60_000L)));
        assertThat(renewed)
                .extracting(ManagedSessionStoreModels.WriterGrant::writerGeneration).isEqualTo(successor.writerGeneration());
    }

    @ParameterizedTest
    @ValueSource(strings = {"ACTIVE", "QUIESCING"})
    void expiredCleanSuspensionIsFoundOnlyForADepartedOwner(String state) {
        var owner = tx.execute(status -> placements.assign(TENANT, SESSION, "pod-a", "boot-a"));
        tx.executeWithoutResult(status -> store.acquireWriter(TENANT, SESSION, token(owner),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-a", 60_000L)));
        if ("QUIESCING".equals(state)) {
            tx.executeWithoutResult(status -> store.quiesceOwnership(TENANT, SESSION, token(owner),
                    new ManagedSessionStoreModels.QuiesceOwnershipRequest(
                            WORKSPACE, "boot-a", 1, 1, "pod-a", "boot-a")));
        }
        jdbc.update("UPDATE ma_session_head SET journal_revision = 1, committed_sequence = 3,"
                + " last_commit_digest = ?, activation_phase = 'released', activation_head_revision = 1,"
                + " writer_lease_until = 0 WHERE tenant_id = ? AND session_id = ?",
                "a".repeat(64), TENANT, SESSION);
        tx.executeWithoutResult(status -> store.sealWriter(TENANT, SESSION, token(owner),
                new SealWriterRequest(WORKSPACE, "boot-a", 1, new WakeStamp(1, false, 0))));

        var candidates = placements.findExpiredSuspensions(Set.of("pod-b"), 10);
        assertThat(candidates).hasSize(1);
        assertThat(candidates.getFirst().state()).isEqualTo(state);
        assertThat(placements.findExpiredSuspensions(Set.of("pod-a", "pod-b"), 10)).isEmpty();

        var successor = tx.execute(status -> placements.takeover(TENANT, SESSION,
                candidates.getFirst(), "pod-b", "boot-b"));
        assertThat(successor.epoch()).isEqualTo(owner.epoch() + 1);
        assertThat(placements.hasUnreleasedOwnership("pod-a", "boot-a")).isFalse();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_record"
                + " WHERE domain = 'hosted_harness_release'", Integer.class)).isZero();
    }

    @Test
    void liveLeaseIsNotAReaperCandidate() {
        var owner = tx.execute(status -> placements.assign(TENANT, SESSION, "pod-a", "boot-a"));
        tx.executeWithoutResult(status -> store.acquireWriter(TENANT, SESSION, token(owner),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-a", 60_000L)));
        jdbc.update("UPDATE ma_session_head SET journal_revision = 1, activation_phase = 'released',"
                + " activation_head_revision = 1 WHERE tenant_id = ? AND session_id = ?", TENANT, SESSION);
        tx.executeWithoutResult(status -> store.sealWriter(TENANT, SESSION, token(owner),
                new SealWriterRequest(WORKSPACE, "boot-a", 1, new WakeStamp(1, false, 0))));

        assertThat(placements.findExpiredSuspensions(Set.of("pod-b"), 10)).isEmpty();
    }

    @Test
    void bareSealIsNotAReaperCandidate() {
        var owner = tx.execute(status -> placements.assign(TENANT, SESSION, "pod-a", "boot-a"));
        tx.executeWithoutResult(status -> store.acquireWriter(TENANT, SESSION, token(owner),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-a", 60_000L)));
        jdbc.update("UPDATE ma_session_head SET journal_revision = 1, activation_phase = 'released',"
                + " activation_head_revision = 1, writer_lease_until = 0"
                + " WHERE tenant_id = ? AND session_id = ?", TENANT, SESSION);
        tx.executeWithoutResult(status -> store.sealWriter(TENANT, SESSION, token(owner),
                new SealWriterRequest(WORKSPACE, "boot-a", 1)));

        assertThat(placements.findExpiredSuspensions(Set.of("pod-b"), 10)).isEmpty();
    }

    @Test
    void releaseRevokesTheEpochBeforeSuccessorCasAndReplaysOnlyTheExactReceipt() {
        var owner = tx.execute(status -> placements.assign(TENANT, SESSION, "pod-a", "boot-a"));
        String token = token(owner);
        var grant = tx.execute(status -> store.acquireWriter(TENANT, SESSION, token,
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-a", 60_000L)));
        tx.executeWithoutResult(status -> placements.quiesce(TENANT, SESSION, owner));
        assertThatThrownBy(() -> tx.execute(status -> store.acquireWriter(TENANT, SESSION, token,
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-a", 60_000L))))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("harness_placement_quiescing");
        tx.executeWithoutResult(status -> store.renewWriter(TENANT, SESSION, token,
                new ManagedSessionStoreModels.RenewWriterRequest(WORKSPACE, "boot-a", grant.writerGeneration(), 60_000L)));
        var release = new ManagedSessionStoreModels.ReleaseOwnershipRequest(WORKSPACE, "boot-a", grant.writerGeneration(),
                1, 1, "pod-a", "boot-a", "release-one", new ManagedSessionStoreModels.OwnershipCommitProof(3, "a".repeat(64)));
        assertThatThrownBy(() -> tx.execute(status -> store.releaseOwnership(TENANT, SESSION, token, release)))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("harness_release_proof_conflict");
        jdbc.update("UPDATE ma_session_head SET journal_revision = 1, committed_sequence = 3, last_commit_digest = ?,"
                + " activation_epoch = 1, activation_phase = 'released', activation_head_revision = 1"
                + " WHERE tenant_id = ? AND session_id = ? AND head_kind = 'MANAGED_SESSION'", "a".repeat(64), TENANT, SESSION);
        var requests = new JdbcHarnessRequestStore(jdbc);
        var exchange = new Exchange("POST", "/session/" + SESSION + "/cancel", Map.of(), null);
        tx.executeWithoutResult(status -> requests.enqueue(owner, "delivered", exchange, 60_000));
        var beforeRelease = tx.execute(status -> requests.deliver("boot-a", 1, 1024));
        assertThat(beforeRelease).hasSize(1);
        tx.executeWithoutResult(status -> requests.enqueue(owner, "pending", exchange, 60_000));
        var receipt = tx.execute(status -> store.releaseOwnership(TENANT, SESSION, token, release));
        assertThat(receipt.path("state").asText()).isEqualTo("RELEASED");
        assertThat(placements.get(TENANT, SESSION).state()).isEqualTo("RELEASED");
        var afterRelease = tx.execute(status -> requests.deliver("boot-a", 1, 1024));
        assertThat(afterRelease).isEmpty();
        assertThat(tx.<Boolean>execute(status ->
                requests.reply(TENANT, "delivered", "boot-a", new Reply(200, Map.of(), null)))).isFalse();
        assertThat(requests.find(TENANT, "delivered")).isEqualTo(new Outcome(State.EXPIRED, true, null));
        assertThat(requests.find(TENANT, "pending")).isEqualTo(new Outcome(State.EXPIRED, false, null));
        assertThat(tx.<Boolean>execute(status -> placements.quiesce(TENANT, SESSION, owner))).isFalse();
        assertThat(placements.hasUnreleasedOwnership("pod-a", "boot-a")).isFalse();
        assertThat(placements.releaseReceipt(TENANT, SESSION, 1, "release-one")).containsEntry("state", "RELEASED");
        var repeated = tx.execute(status -> store.releaseOwnership(TENANT, SESSION, token, release));
        assertThat(repeated).isEqualTo(receipt);
        for (Runnable stale : List.<Runnable>of(
                () -> store.acquireWriter(TENANT, SESSION, token, new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-a", 60_000L)),
                () -> store.renewWriter(TENANT, SESSION, token, new ManagedSessionStoreModels.RenewWriterRequest(WORKSPACE, "boot-a", grant.writerGeneration(), 60_000L)),
                () -> store.sealWriter(TENANT, SESSION, token, new ManagedSessionStoreModels.SealWriterRequest(WORKSPACE, "boot-a", grant.writerGeneration())),
                () -> store.authorizeOrdinary(TENANT, SESSION, token, new ManagedSessionStoreModels.AuthorizeLifecycleRequest(WORKSPACE, "boot-a", grant.writerGeneration())),
                () -> store.commit(TENANT, SESSION, token, emptyCommit(grant.writerGeneration())))) {
            assertThatThrownBy(() -> tx.executeWithoutResult(status -> stale.run())).isInstanceOf(ManagedAgentException.class)
                    .extracting("code").isEqualTo("harness_placement_released");
        }
        var next = tx.execute(status -> placements.takeover(TENANT, SESSION, placements.get(TENANT, SESSION), "pod-b", "boot-b"));
        assertThat(next.epoch()).isEqualTo(2);
        var afterTakeover = tx.execute(status -> store.releaseOwnership(TENANT, SESSION, token, release));
        assertThat(afterTakeover).isEqualTo(receipt);
        assertThat(placements.hasUnreleasedOwnership("pod-b", "boot-b")).isTrue();
        assertThatThrownBy(() -> tx.execute(status -> store.releaseOwnership(TENANT, SESSION, token,
                new ManagedSessionStoreModels.ReleaseOwnershipRequest(WORKSPACE, "boot-a", grant.writerGeneration(), 1, 1,
                        "pod-a", "boot-a", "different-operation", release.commitProof()))))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("harness_release_operation_conflict");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_record WHERE task_kind IS NOT NULL", Integer.class)).isZero();
        assertThatThrownBy(() -> store.restore(TENANT, WORKSPACE, SESSION, token)).isInstanceOf(ManagedAgentException.class);
        tx.executeWithoutResult(status -> store.acquireWriter(TENANT, SESSION, token(next),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-b", 60_000L)));
        assertThat(store.restore(TENANT, WORKSPACE, SESSION, token(next)).journalRevision()).isEqualTo(1);
    }

    @Test
    void cleanSealedSuspensionCanReplaceAnAssignmentThatNeverAcquiredAWriter() {
        var owner = tx.execute(status -> placements.assign(TENANT, SESSION, "pod-a", "boot-a"));
        tx.executeWithoutResult(status -> store.acquireWriter(TENANT, SESSION, token(owner),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-a", 60_000L)));
        tx.executeWithoutResult(status -> store.quiesceOwnership(TENANT, SESSION, token(owner),
                new ManagedSessionStoreModels.QuiesceOwnershipRequest(
                        WORKSPACE, "boot-a", 1, 1, "pod-a", "boot-a")));
        jdbc.update("UPDATE ma_session_head SET journal_revision = 1, committed_sequence = 3,"
                + " last_commit_digest = ?, activation_phase = 'released', activation_head_revision = 1"
                + " WHERE tenant_id = ? AND session_id = ?", "a".repeat(64), TENANT, SESSION);
        tx.executeWithoutResult(status -> store.sealWriter(TENANT, SESSION, token(owner),
                new SealWriterRequest(WORKSPACE, "boot-a", 1,
                        new WakeStamp(1, false, 0, new ParkedTurn("prompt-1", 2_345, 7L)))));
        Long sealedModified = jdbc.queryForObject("SELECT gmt_modified FROM ma_session_head"
                + " WHERE tenant_id = ? AND session_id = ?", Long.class, TENANT, SESSION);

        var request = new ManagedSessionStoreModels.ReleaseOwnershipRequest(
                WORKSPACE, "boot-a", 1, 1, 1, "pod-a", "boot-a", "release-clean-seal",
                new ManagedSessionStoreModels.OwnershipCommitProof(3, "a".repeat(64)));
        var release = tx.execute(status -> store.releaseOwnership(TENANT, SESSION, token(owner), request));

        assertThat(release.path("state").asText()).isEqualTo("RELEASED");
        assertThat(jdbc.queryForObject("SELECT writer_lease_until FROM ma_session_head"
                + " WHERE tenant_id = ? AND session_id = ?", Long.class, TENANT, SESSION))
                .isGreaterThan(System.currentTimeMillis());
        assertThat(placements.get(TENANT, SESSION).state()).isEqualTo("RELEASED");
        assertThat(jdbc.queryForMap("SELECT state, wake_seal_revision, wake_seal_parked_prompt_id,"
                + " wake_seal_parked_approval_revision, gmt_modified FROM ma_session_head"
                + " WHERE tenant_id = ? AND session_id = ?", TENANT, SESSION))
                .containsEntry("state", "SEALED")
                .containsEntry("wake_seal_revision", 1L)
                .containsEntry("wake_seal_parked_prompt_id", "prompt-1")
                .containsEntry("wake_seal_parked_approval_revision", 7L)
                .containsEntry("gmt_modified", sealedModified);
        var missed = tx.execute(status -> placements.takeover(TENANT, SESSION, owner, "pod-a", "boot-a"));
        assertThat(missed.epoch()).isEqualTo(owner.epoch() + 1);
        var successor = tx.execute(status -> placements.takeover(TENANT, SESSION, missed, "pod-b", "boot-b"));
        assertThat(successor.epoch()).isEqualTo(missed.epoch() + 1);
        assertThat(successor.instanceId()).isEqualTo("pod-b");
        assertThat(jdbc.queryForMap("SELECT writer_generation, wake_seal_revision, gmt_modified FROM ma_session_head"
                + " WHERE tenant_id = ? AND session_id = ?", TENANT, SESSION))
                .containsEntry("writer_generation", 1L)
                .containsEntry("wake_seal_revision", 1L)
                .containsEntry("gmt_modified", sealedModified);
        var grant = tx.execute(status -> store.acquireWriter(TENANT, SESSION, token(successor),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-b", 60_000L)));
        assertThat(grant.writerGeneration()).isEqualTo(2);
        assertThat(tx.execute(status -> store.releaseOwnership(TENANT, SESSION, token(owner), request))
                .equals(release)).isTrue();
        assertThatThrownBy(() -> tx.execute(status -> placements.takeover(TENANT, SESSION, successor, "pod-c", "boot-c")))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("harness_owner_still_live");
        assertThat(placements.get(TENANT, SESSION)).isEqualTo(successor);
    }

    @Test
    void bareSealedWriterCannotReleaseItsPlacement() {
        var owner = tx.execute(status -> placements.assign(TENANT, SESSION, "pod-a", "boot-a"));
        tx.executeWithoutResult(status -> store.acquireWriter(TENANT, SESSION, token(owner),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-a", 60_000L)));
        tx.executeWithoutResult(status -> store.quiesceOwnership(TENANT, SESSION, token(owner),
                new ManagedSessionStoreModels.QuiesceOwnershipRequest(
                        WORKSPACE, "boot-a", 1, 1, "pod-a", "boot-a")));
        jdbc.update("UPDATE ma_session_head SET journal_revision = 1, committed_sequence = 3,"
                + " last_commit_digest = ?, activation_phase = 'released', activation_head_revision = 1"
                + " WHERE tenant_id = ? AND session_id = ?", "a".repeat(64), TENANT, SESSION);
        tx.executeWithoutResult(status -> store.sealWriter(TENANT, SESSION, token(owner),
                new SealWriterRequest(WORKSPACE, "boot-a", 1)));
        var release = new ManagedSessionStoreModels.ReleaseOwnershipRequest(
                WORKSPACE, "boot-a", 1, 1, 1, "pod-a", "boot-a", "release-bare-seal",
                new ManagedSessionStoreModels.OwnershipCommitProof(3, "a".repeat(64)));

        assertThatThrownBy(() -> tx.execute(status -> store.releaseOwnership(TENANT, SESSION, token(owner), release)))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("managed_session_writer_conflict"));
        assertThat(placements.get(TENANT, SESSION).state()).isEqualTo("QUIESCING");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_record"
                + " WHERE domain = 'hosted_harness_release'", Integer.class)).isZero();
        assertThat(jdbc.queryForObject("SELECT state FROM ma_session_head"
                + " WHERE tenant_id = ? AND session_id = ?", String.class, TENANT, SESSION))
                .isEqualTo("SEALED");
    }

    @Test
    void staleWakeSealCannotReleaseItsPlacement() {
        var owner = tx.execute(status -> placements.assign(TENANT, SESSION, "pod-a", "boot-a"));
        tx.executeWithoutResult(status -> store.acquireWriter(TENANT, SESSION, token(owner),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-a", 60_000L)));
        tx.executeWithoutResult(status -> store.quiesceOwnership(TENANT, SESSION, token(owner),
                new ManagedSessionStoreModels.QuiesceOwnershipRequest(
                        WORKSPACE, "boot-a", 1, 1, "pod-a", "boot-a")));
        jdbc.update("UPDATE ma_session_head SET journal_revision = 1, committed_sequence = 3,"
                + " last_commit_digest = ?, activation_phase = 'released', activation_head_revision = 1"
                + " WHERE tenant_id = ? AND session_id = ?", "a".repeat(64), TENANT, SESSION);
        tx.executeWithoutResult(status -> store.sealWriter(TENANT, SESSION, token(owner),
                new SealWriterRequest(WORKSPACE, "boot-a", 1, new WakeStamp(1, false, 0))));
        jdbc.update("UPDATE ma_session_head SET wake_seal_revision = 0"
                + " WHERE tenant_id = ? AND session_id = ?", TENANT, SESSION);
        var release = new ManagedSessionStoreModels.ReleaseOwnershipRequest(
                WORKSPACE, "boot-a", 1, 1, 1, "pod-a", "boot-a", "release-stale-wake",
                new ManagedSessionStoreModels.OwnershipCommitProof(3, "a".repeat(64)));

        assertThatThrownBy(() -> tx.execute(status -> store.releaseOwnership(TENANT, SESSION, token(owner), release)))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("managed_session_writer_conflict"));
        assertThat(placements.get(TENANT, SESSION).state()).isEqualTo("QUIESCING");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_record"
                + " WHERE domain = 'hosted_harness_release'", Integer.class)).isZero();
    }

    @Test
    void cleanSealedReleaseRollsBackItsReceiptWithoutRewritingTheSeal() {
        var owner = tx.execute(status -> placements.assign(TENANT, SESSION, "pod-a", "boot-a"));
        tx.executeWithoutResult(status -> store.acquireWriter(TENANT, SESSION, token(owner),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-a", 60_000L)));
        tx.executeWithoutResult(status -> store.quiesceOwnership(TENANT, SESSION, token(owner),
                new ManagedSessionStoreModels.QuiesceOwnershipRequest(
                        WORKSPACE, "boot-a", 1, 1, "pod-a", "boot-a")));
        jdbc.update("UPDATE ma_session_head SET journal_revision = 1, committed_sequence = 3,"
                + " last_commit_digest = ?, activation_phase = 'released', activation_head_revision = 1"
                + " WHERE tenant_id = ? AND session_id = ?", "a".repeat(64), TENANT, SESSION);
        tx.executeWithoutResult(status -> store.sealWriter(TENANT, SESSION, token(owner),
                new SealWriterRequest(WORKSPACE, "boot-a", 1, new WakeStamp(1, false, 0))));
        var release = new ManagedSessionStoreModels.ReleaseOwnershipRequest(
                WORKSPACE, "boot-a", 1, 1, 1, "pod-a", "boot-a", "release-clean-seal-rollback",
                new ManagedSessionStoreModels.OwnershipCommitProof(3, "a".repeat(64)));
        ((ReleaseFaultJdbc) jdbc).failPlacement = true;

        assertThatThrownBy(() -> tx.execute(status -> store.releaseOwnership(TENANT, SESSION, token(owner), release)))
                .isInstanceOf(IllegalStateException.class).hasMessage("injected placement release failure");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_record WHERE domain = 'hosted_harness_release'",
                Integer.class)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource WHERE kind = ?",
                Integer.class, "managed-hosted_harness_release")).isZero();
        assertThat(placements.get(TENANT, SESSION).state()).isEqualTo("QUIESCING");
        assertThat(jdbc.queryForMap("SELECT state, wake_seal_revision FROM ma_session_head"
                + " WHERE tenant_id = ? AND session_id = ?", TENANT, SESSION))
                .containsEntry("state", "SEALED")
                .containsEntry("wake_seal_revision", 1L);
    }

    @Test
    void releaseReceiptAndSealRollBackTogetherAndFenceAWaitingRenewal() throws Exception {
        var owner = tx.execute(status -> placements.assign(TENANT, SESSION, "pod-a", "boot-a"));
        String token = token(owner);
        var grant = tx.execute(status -> store.acquireWriter(TENANT, SESSION, token,
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-a", 60_000L)));
        tx.executeWithoutResult(status -> store.quiesceOwnership(TENANT, SESSION, token,
                new ManagedSessionStoreModels.QuiesceOwnershipRequest(WORKSPACE, "boot-a", grant.writerGeneration(), 1, "pod-a", "boot-a")));
        jdbc.update("UPDATE ma_session_head SET journal_revision = 1, committed_sequence = 3, last_commit_digest = ?,"
                + " activation_epoch = 1, activation_phase = 'released', activation_head_revision = 1"
                + " WHERE tenant_id = ? AND session_id = ? AND head_kind = 'MANAGED_SESSION'", "a".repeat(64), TENANT, SESSION);
        var release = new ManagedSessionStoreModels.ReleaseOwnershipRequest(WORKSPACE, "boot-a", grant.writerGeneration(), 1, 1,
                "pod-a", "boot-a", "release-atomic", new ManagedSessionStoreModels.OwnershipCommitProof(3, "a".repeat(64)));
        ((ReleaseFaultJdbc) jdbc).failSeal = true;
        assertThatThrownBy(() -> tx.execute(status -> store.releaseOwnership(TENANT, SESSION, token, release)))
                .isInstanceOf(IllegalStateException.class).hasMessage("injected release seal failure");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_record WHERE domain = 'hosted_harness_release'", Integer.class)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource WHERE kind = ?", Integer.class,
                "managed-hosted_harness_release")).isZero();
        ((ReleaseFaultJdbc) jdbc).failSeal = false;
        var started = new CountDownLatch(1);
        var pending = new AtomicReference<Future<String>>();
        try (var executor = Executors.newVirtualThreadPerTaskExecutor()) {
            tx.executeWithoutResult(status -> {
                jdbc.queryForList("SELECT session_id FROM ma_session WHERE tenant_id = ? AND session_id = ? FOR UPDATE", TENANT, SESSION);
                pending.set(executor.submit(() -> {
                    started.countDown();
                    try {
                        tx.executeWithoutResult(inner -> store.renewWriter(TENANT, SESSION, token,
                                new ManagedSessionStoreModels.RenewWriterRequest(WORKSPACE, "boot-a", grant.writerGeneration(), 60_000L)));
                        return "renewed";
                    } catch (ManagedAgentException refused) {
                        return refused.getCode();
                    }
                }));
                try {
                    assertThat(started.await(5, TimeUnit.SECONDS)).isTrue();
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    throw new IllegalStateException(interrupted);
                }
                store.releaseOwnership(TENANT, SESSION, token, release);
            });
            assertThat(pending.get().get(10, TimeUnit.SECONDS)).isEqualTo("harness_placement_released");
        }
        assertThat(jdbc.queryForObject("SELECT state FROM ma_session_head WHERE head_kind = 'MANAGED_SESSION' AND tenant_id = ? AND session_id = ?",
                String.class, TENANT, SESSION)).isEqualTo("SEALED");
    }

    @Test
    void scopeCredentialsAndAmbiguousControlIdsNeverEnterThePool() {
        var owner = tx.execute(status -> placements.assign(TENANT, SESSION, "pod-a", "boot-a"));
        assertThatThrownBy(() -> tx.execute(status -> store.acquireWriter(TENANT, SESSION,
                credentials.issue(TENANT, WORKSPACE, SESSION),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-a", 60_000L))))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("writer_credential_invalid");
        assertThatThrownBy(() -> tx.execute(status -> store.acquireWriter("other", SESSION, token(owner),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-a", 60_000L))))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("writer_credential_invalid");
        for (String tenant : List.of("one", "two")) {
            jdbc.update("INSERT INTO ma_session (tenant_id, session_id, session_kind, workspace_id, gmt_create, gmt_modified)"
                    + " VALUES (?, 'control', 'CONTROL', 'workspace', 1, 1)", tenant);
        }
        assertThatThrownBy(() -> tx.execute(status -> placements.assign("one", "control", "pod-a", "boot-a")))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("harness_session_scope_ambiguous");
    }

    @Test
    void claimIsReservedForItsPollerUntilItsWriterAcquires() {
        var released = released();
        assertThat(placements.findClaimCandidates(10)).isEmpty();
        assertThat(placements.unreservedDemand()).isEqualTo(new DemandMark(0, 0));
        assertThat(tx.<Long>execute(status -> placements.recordDemand(TENANT, SESSION))).isNotNegative();
        Long requestedAt = jdbc.queryForObject("SELECT harness_claim_requested_at FROM ma_session", Long.class);
        assertThat(placements.unreservedDemand()).isEqualTo(new DemandMark(1, requestedAt));
        tx.execute(status -> placements.recordDemand(TENANT, SESSION));
        assertThat(jdbc.queryForObject("SELECT harness_claim_requested_at FROM ma_session", Long.class))
                .isEqualTo(requestedAt);
        assertThat(placements.findClaimCandidates(10)).containsExactly(released);

        var claim = tx.execute(status -> placements.claim(TENANT, SESSION, released, "pod-b", "boot-b", false));
        assertThat(claim.placement().epoch()).isEqualTo(released.epoch() + 1);
        assertThat(claim.reservedUntil()).isGreaterThan(JdbcHarnessPlacementStore.now(jdbc));
        assertThat(placements.findClaimCandidates(10)).isEmpty();
        assertThat(placements.unreservedDemand()).isEqualTo(new DemandMark(0, 0));
        assertThat(placements.findReservedClaims("pod-b", "boot-b", 10)).containsExactly(claim);
        assertThat(placements.findReservedClaims("pod-c", "boot-c", 10)).isEmpty();
        for (Runnable other : List.<Runnable>of(
                () -> placements.claim(TENANT, SESSION, claim.placement(), "pod-c", "boot-c", false),
                () -> placements.takeover(TENANT, SESSION, claim.placement(), "pod-c", "boot-c"))) {
            assertThatThrownBy(() -> tx.executeWithoutResult(status -> other.run()))
                    .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("harness_owner_still_live");
        }

        tx.executeWithoutResult(status -> store.acquireWriter(TENANT, SESSION, token(claim.placement()),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-b", 60_000L)));
        assertThat(jdbc.queryForMap("SELECT harness_claim_requested_at, harness_claim_reserved_until FROM ma_session"))
                .containsEntry("harness_claim_requested_at", null)
                .containsEntry("harness_claim_reserved_until", null);
        assertThat(placements.findReservedClaims("pod-b", "boot-b", 10)).isEmpty();
        assertThatThrownBy(() -> tx.execute(status -> placements.takeover(TENANT, SESSION, claim.placement(), "pod-c", "boot-c")))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("harness_owner_still_live");
    }

    @Test
    void aNeverPlacedSessionIsClaimedPlacementOnlyUntilItsCreateAcquires() {
        tx.execute(status -> placements.recordDemand(TENANT, SESSION));
        var unplaced = new JdbcHarnessPlacementStore.Placement(TENANT, SESSION, null, null, null, 0, "UNASSIGNED");
        assertThat(placements.findClaimCandidates(10)).isEmpty();
        assertThat(placements.findFirstPlacementCandidates(10, false))
                .containsExactly(new HarnessPlacementStore.Candidate(unplaced, false));

        var claim = tx.execute(status -> placements.claim(TENANT, SESSION, unplaced, "pod-b", "boot-b", true));
        assertThat(claim.placement()).isEqualTo(
                new JdbcHarnessPlacementStore.Placement(TENANT, SESSION, null, "pod-b", "boot-b", 1, "ACTIVE"));
        assertThat(claim.loads()).isFalse();
        assertThat(claim.reservedUntil()).isGreaterThan(JdbcHarnessPlacementStore.now(jdbc));
        assertThat(placements.holder(TENANT, SESSION)).isEqualTo(new HarnessPlacementStore.Holder(claim.placement(), true, true));
        assertThat(placements.findFirstPlacementCandidates(10, false)).isEmpty();
        assertThat(placements.findReservedClaims("pod-b", "boot-b", 10)).containsExactly(claim);
        assertThatThrownBy(() -> tx.execute(status -> placements.claim(TENANT, SESSION, unplaced, "pod-c", "boot-c", true)))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("harness_placement_changed");
        // A push fallback that loses the race gets the claimer's placement.
        JdbcHarnessPlacementStore.Placement assigned = tx.execute(status -> placements.assign(TENANT, SESSION, "pod-a", "boot-a"));
        assertThat(assigned).isEqualTo(claim.placement());

        tx.executeWithoutResult(status -> store.acquireWriter(TENANT, SESSION, token(claim.placement()),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-b", 60_000L)));
        assertThat(jdbc.queryForMap("SELECT harness_claim_requested_at, harness_claim_reserved_until FROM ma_session"))
                .containsEntry("harness_claim_requested_at", null)
                .containsEntry("harness_claim_reserved_until", null);
        assertThat(placements.findReservedClaims("pod-b", "boot-b", 10)).isEmpty();
    }

    @Test
    void aLapsedPlacementOnlyClaimIsClaimedAgainAndTheFirstClaimersCreateIsFenced() {
        tx.execute(status -> placements.recordDemand(TENANT, SESSION));
        var unplaced = new JdbcHarnessPlacementStore.Placement(TENANT, SESSION, null, null, null, 0, "UNASSIGNED");
        var first = tx.execute(status -> placements.claim(TENANT, SESSION, unplaced, "pod-b", "boot-b", true));
        jdbc.update("UPDATE ma_session SET harness_claim_reserved_until = 1 WHERE tenant_id = ? AND session_id = ?",
                TENANT, SESSION);
        assertThat(placements.findReservedClaims("pod-b", "boot-b", 10)).isEmpty();
        assertThat(placements.findFirstPlacementCandidates(10, false))
                .containsExactly(new HarnessPlacementStore.Candidate(first.placement(), false));

        var second = tx.execute(status -> placements.claim(TENANT, SESSION, first.placement(), "pod-c", "boot-c", true));
        assertThat(second.placement().epoch()).isEqualTo(2);
        assertThat(second.loads()).isFalse();
        assertThatThrownBy(() -> tx.execute(status -> store.acquireWriter(TENANT, SESSION, token(first.placement()),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-b", 60_000L))))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("writer_credential_invalid");
        tx.executeWithoutResult(status -> store.acquireWriter(TENANT, SESSION, token(second.placement()),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-c", 60_000L)));
        assertThat(placements.findReservedClaims("pod-c", "boot-c", 10)).isEmpty();
    }

    @Test
    void aPushAssignmentAnswersDemandAndAnAmbiguousIdIsNeverClaimed() {
        tx.execute(status -> placements.recordDemand(TENANT, SESSION));
        tx.execute(status -> placements.assign(TENANT, SESSION, "pod-a", "boot-a"));
        assertThat(jdbc.queryForObject("SELECT harness_claim_requested_at FROM ma_session WHERE session_id = ?",
                Long.class, SESSION)).isNull();

        for (String tenant : List.of("one", "two")) {
            jdbc.update("INSERT INTO ma_session (tenant_id, session_id, session_kind, workspace_id, gmt_create, gmt_modified)"
                    + " VALUES (?, 'control', 'CONTROL', 'workspace', 1, 1)", tenant);
        }
        tx.execute(status -> placements.recordDemand("one", "control"));
        var unplaced = new JdbcHarnessPlacementStore.Placement("one", "control", "workspace", null, null, 0, "UNASSIGNED");
        assertThat(placements.findFirstPlacementCandidates(10, false))
                .containsExactly(new HarnessPlacementStore.Candidate(unplaced, false));
        assertThatThrownBy(() -> tx.execute(status -> placements.claim("one", "control", unplaced, "pod-b", "boot-b", true)))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("harness_session_scope_ambiguous");
    }

    @Test
    void lapsedReservationReopensTheSessionAndFencesTheFirstClaimersGrant() {
        var released = released();
        tx.execute(status -> placements.recordDemand(TENANT, SESSION));
        var first = tx.execute(status -> placements.claim(TENANT, SESSION, released, "pod-b", "boot-b", false));
        assertThat(placements.unreservedDemand().count()).isZero();
        jdbc.update("UPDATE ma_session SET harness_claim_reserved_until = 1 WHERE tenant_id = ? AND session_id = ?",
                TENANT, SESSION);
        // A lapse changes the mark, so work polls on every instance look again.
        assertThat(placements.unreservedDemand().count()).isEqualTo(1);
        assertThat(placements.findReservedClaims("pod-b", "boot-b", 10)).isEmpty();
        assertThat(placements.findClaimCandidates(10)).containsExactly(first.placement());

        var second = tx.execute(status -> placements.claim(TENANT, SESSION, first.placement(), "pod-c", "boot-c", false));
        assertThat(second.placement().epoch()).isEqualTo(first.placement().epoch() + 1);
        assertThat(placements.findReservedClaims("pod-c", "boot-c", 10)).containsExactly(second);
        assertThatThrownBy(() -> tx.execute(status -> store.acquireWriter(TENANT, SESSION, token(first.placement()),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-b", 60_000L))))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("writer_credential_invalid");
    }

    // P5.4: a poller that refused its claim before acquiring a writer lets it lapse at once.
    @Test
    void aRefusedClaimLapsesAtOnceAndKeepsItsDemandForASuccessor() {
        var released = released();
        tx.execute(status -> placements.recordDemand(TENANT, SESSION));
        Long requestedAt = jdbc.queryForObject("SELECT harness_claim_requested_at FROM ma_session", Long.class);
        var claim = tx.execute(status -> placements.claim(TENANT, SESSION, released, "pod-b", "boot-b", true));
        var claimed = claim.placement();
        var requests = new JdbcHarnessRequestStore(jdbc);
        tx.executeWithoutResult(status -> requests.enqueue(claimed, "routed",
                new Exchange("POST", "/session/" + SESSION + "/load", Map.of(), null), 60_000));
        // Only the exact live claim: another boot, instance or epoch changes nothing.
        for (var other : List.of(new String[] {"pod-b", "boot-c"}, new String[] {"pod-c", "boot-b"})) {
            assertThat(tx.<Boolean>execute(status -> placements.abandonClaim(TENANT, SESSION, other[0], other[1],
                    claimed.epoch()))).isFalse();
        }
        assertThat(tx.<Boolean>execute(status -> placements.abandonClaim(TENANT, SESSION, "pod-b", "boot-b",
                released.epoch()))).isFalse();
        assertThat(placements.findReservedClaims("pod-b", "boot-b", 10)).containsExactly(claim);

        assertThat(tx.<Boolean>execute(status -> placements.abandonClaim(TENANT, SESSION, "pod-b", "boot-b",
                claimed.epoch()))).isTrue();
        assertThat(tx.<Boolean>execute(status -> placements.abandonClaim(TENANT, SESSION, "pod-b", "boot-b",
                claimed.epoch()))).isFalse();
        assertThat(jdbc.queryForObject("SELECT harness_claim_requested_at FROM ma_session", Long.class))
                .isEqualTo(requestedAt);
        assertThat(placements.holder(TENANT, SESSION)).isEqualTo(new HarnessPlacementStore.Holder(claimed, true, false));
        assertThat(placements.findReservedClaims("pod-b", "boot-b", 10)).isEmpty();
        assertThat(placements.unreservedDemand()).isEqualTo(new DemandMark(1, requestedAt));
        assertThat(placements.findClaimCandidates(10)).containsExactly(claimed);
        assertThat(requests.find(TENANT, "routed")).isEqualTo(new Outcome(State.EXPIRED, false, null));
        assertThatThrownBy(() -> tx.execute(status -> requests.enqueue(claimed, "after-abandon",
                new Exchange("POST", "/session/" + SESSION + "/load", Map.of(), null), 60_000)))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("harness_placement_released");
        assertThat(requests.find(TENANT, "after-abandon")).isNull();

        var successor = tx.execute(status -> placements.claim(TENANT, SESSION, claimed, "pod-c", "boot-c", true));
        assertThat(successor.placement().epoch()).isEqualTo(claimed.epoch() + 1);
        assertThat(tx.<Boolean>execute(status -> placements.abandonClaim(TENANT, SESSION, "pod-b", "boot-b",
                claimed.epoch()))).isFalse();
        assertThat(placements.findReservedClaims("pod-c", "boot-c", 10)).containsExactly(successor);
        assertThatThrownBy(() -> tx.execute(status -> store.acquireWriter(TENANT, SESSION, token(claimed),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-b", 60_000L))))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("writer_credential_invalid");
    }

    @Test
    void aRefusalAfterTheWriterAcquiredChangesNothing() {
        var released = released();
        tx.execute(status -> placements.recordDemand(TENANT, SESSION));
        var claim = tx.execute(status -> placements.claim(TENANT, SESSION, released, "pod-b", "boot-b", true));
        tx.executeWithoutResult(status -> store.acquireWriter(TENANT, SESSION, token(claim.placement()),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-b", 60_000L)));
        assertThat(tx.<Boolean>execute(status -> placements.abandonClaim(TENANT, SESSION, "pod-b", "boot-b",
                claim.placement().epoch()))).isFalse();
        assertThat(placements.holder(TENANT, SESSION))
                .isEqualTo(new HarnessPlacementStore.Holder(claim.placement(), true, true));
        assertThat(jdbc.queryForMap("SELECT harness_claim_requested_at, harness_claim_reserved_until FROM ma_session"))
                .containsEntry("harness_claim_requested_at", null)
                .containsEntry("harness_claim_reserved_until", null);
    }

    // Both serialize on the Session row. Whichever commits first, the claim ends with one writer at its epoch.
    @Test
    void anAbandonRacingWriterAcquisitionLeavesOneWriterAtTheClaimsEpoch() throws Exception {
        var released = released();
        tx.execute(status -> placements.recordDemand(TENANT, SESSION));
        var claim = tx.execute(status -> placements.claim(TENANT, SESSION, released, "pod-b", "boot-b", true));
        var start = new CountDownLatch(1);
        var pool = Executors.newFixedThreadPool(2);
        try {
            Future<Boolean> abandon = pool.submit(() -> {
                start.await();
                return tx.<Boolean>execute(status -> placements.abandonClaim(TENANT, SESSION, "pod-b", "boot-b",
                        claim.placement().epoch()));
            });
            Future<?> acquire = pool.submit(() -> {
                start.await();
                tx.executeWithoutResult(status -> store.acquireWriter(TENANT, SESSION, token(claim.placement()),
                        new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-b", 60_000L)));
                return null;
            });
            start.countDown();
            abandon.get(30, TimeUnit.SECONDS);
            acquire.get(30, TimeUnit.SECONDS);
        } finally {
            pool.shutdownNow();
        }
        assertThat(placements.get(TENANT, SESSION)).isEqualTo(claim.placement());
        assertThat(placements.holder(TENANT, SESSION).live()).isTrue();
        assertThat(jdbc.queryForMap("SELECT harness_claim_requested_at, harness_claim_reserved_until FROM ma_session"))
                .containsEntry("harness_claim_requested_at", null)
                .containsEntry("harness_claim_reserved_until", null);
    }

    @Test
    void pushTakeoverAnswersTheDemandWithoutAReservation() {
        var released = released();
        tx.execute(status -> placements.recordDemand(TENANT, SESSION));
        var pushed = tx.execute(status -> placements.takeover(TENANT, SESSION, released, "pod-b", "boot-b"));
        assertThat(pushed.epoch()).isEqualTo(released.epoch() + 1);
        assertThat(jdbc.queryForMap("SELECT harness_claim_requested_at, harness_claim_reserved_until FROM ma_session"))
                .containsEntry("harness_claim_requested_at", null)
                .containsEntry("harness_claim_reserved_until", null);
        assertThat(placements.findClaimCandidates(10)).isEmpty();
        assertThat(placements.findReservedClaims("pod-b", "boot-b", 10)).isEmpty();
    }

    @Test
    void demandBacklogCountsUnreservedDemandAndAgesItsOldestInDatabaseTime() {
        assertThat(placements.demandBacklog()).isEqualTo(new DemandBacklog(0, 0));
        long now = JdbcHarnessPlacementStore.now(jdbc);
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, harness_claim_requested_at,"
                + " harness_claim_reserved_until, gmt_create, gmt_modified) VALUES"
                + " (?, 'reserved', 'qwen-code', ?, ?, 1, 1), (?, 'older', 'qwen-code', ?, NULL, 1, 1),"
                + " (?, 'lapsed', 'qwen-code', ?, ?, 1, 1)",
                TENANT, now - 60_000, now + 60_000, TENANT, now - 5_000, TENANT, now - 1_000, now - 1);
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status, session_kind, deleted_at,"
                + " retired_at, harness_claim_requested_at, gmt_create, gmt_modified) VALUES"
                + " (?, 'closed', 'qwen-code', 'CLOSED', 'PUBLIC', NULL, NULL, ?, 1, 1),"
                + " (?, 'deleted', 'qwen-code', 'ACTIVE', 'PUBLIC', 1, NULL, ?, 1, 1),"
                + " (?, 'retired', 'qwen-code', 'ACTIVE', 'PUBLIC', NULL, 1, ?, 1, 1),"
                + " (?, 'unbound-control', NULL, 'ACTIVE', 'CONTROL', NULL, NULL, ?, 1, 1)",
                TENANT, now - 60_000, TENANT, now - 60_000, TENANT, now - 60_000, TENANT, now - 60_000);
        var backlog = placements.demandBacklog();
        assertThat(backlog.count()).isEqualTo(2);
        assertThat(backlog.oldestAgeMillis()).isBetween(5_000L, 55_000L);
    }

    @Test
    void unclaimedDemandAgeReportsOnlyDemandWithoutALivePullHolder() {
        assertThat(placements.unclaimedDemandAgeMillis(TENANT, "absent")).isNull();
        // Unplaced Session: null until demand is recorded, then non-null age.
        assertThat(placements.unclaimedDemandAgeMillis(TENANT, SESSION)).isNull();
        tx.execute(status -> placements.recordDemand(TENANT, SESSION));
        assertThat(placements.unclaimedDemandAgeMillis(TENANT, SESSION)).isNotNull().isGreaterThanOrEqualTo(0L);

        // A live pull-held claim reservation suppresses unclaimed demand even though demand stays recorded.
        var unplaced = new JdbcHarnessPlacementStore.Placement(TENANT, SESSION, null, null, null, 0, "UNASSIGNED");
        var claim = tx.execute(status -> placements.claim(TENANT, SESSION, unplaced, "pod-a", "boot-a", true));
        assertThat(placements.unclaimedDemandAgeMillis(TENANT, SESSION)).isNull();

        // Abandoning the reservation makes the recorded demand unclaimed again.
        assertThat(tx.<Boolean>execute(status -> placements.abandonClaim(TENANT, SESSION, "pod-a", "boot-a",
                claim.placement().epoch()))).isTrue();
        assertThat(placements.unclaimedDemandAgeMillis(TENANT, SESSION)).isNotNull().isGreaterThanOrEqualTo(0L);

        // Once a successor claims and acquires a live writer lease, unclaimed demand is null even if demand is present.
        var successor = tx.execute(status -> placements.claim(TENANT, SESSION, claim.placement(),
                "pod-b", "boot-b", true));
        assertThat(placements.unclaimedDemandAgeMillis(TENANT, SESSION)).isNull();
        tx.executeWithoutResult(status -> store.acquireWriter(TENANT, SESSION, token(successor.placement()),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-b", 60_000L)));
        assertThat(placements.unclaimedDemandAgeMillis(TENANT, SESSION)).isNull();
        long now = JdbcHarnessPlacementStore.now(jdbc);
        jdbc.update("UPDATE ma_session SET harness_claim_requested_at = ? WHERE tenant_id = ? AND session_id = ?",
                now - 5_000, TENANT, SESSION);
        assertThat(placements.unclaimedDemandAgeMillis(TENANT, SESSION)).isNull();

        // When the pull holder's writer lease lapses, recorded demand is unclaimed again.
        jdbc.update("UPDATE ma_session_head SET writer_lease_until = ? WHERE tenant_id = ? AND harness_session_id = ?",
                now - 1, TENANT, SESSION);
        assertThat(placements.unclaimedDemandAgeMillis(TENANT, SESSION)).isNotNull().isGreaterThanOrEqualTo(5_000L);

        // A non-pull-held placement with recorded demand counts as unclaimed in pull-only mode.
        jdbc.update("UPDATE ma_session SET is_harness_pull_held = 0 WHERE tenant_id = ? AND session_id = ?",
                TENANT, SESSION);
        jdbc.update("UPDATE ma_session_head SET writer_lease_until = ? WHERE tenant_id = ? AND harness_session_id = ?",
                now + 60_000, TENANT, SESSION);
        assertThat(placements.unclaimedDemandAgeMillis(TENANT, SESSION)).isNotNull().isGreaterThanOrEqualTo(5_000L);

        // A RELEASED pull-held placement with recorded demand counts as unclaimed.
        jdbc.update("UPDATE ma_session SET is_harness_pull_held = 1, harness_placement_state = 'RELEASED'"
                + " WHERE tenant_id = ? AND session_id = ?", TENANT, SESSION);
        assertThat(placements.unclaimedDemandAgeMillis(TENANT, SESSION)).isNotNull().isGreaterThanOrEqualTo(5_000L);
    }

    @Test
    void claimCandidatesAreOpenSessionsOldestDemandFirst() {
        var released = released();
        tx.execute(status -> placements.recordDemand(TENANT, SESSION));
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, harness_instance_id, harness_owner_boot_id,"
                + " harness_placement_epoch, harness_placement_state, harness_claim_requested_at, gmt_create, gmt_modified)"
                + " VALUES (?, 'older', 'qwen-code', 'pod-a', 'boot-a', 1, 'RELEASED', 1, 1, 1)", TENANT);
        assertThat(placements.findClaimCandidates(10)).extracting(JdbcHarnessPlacementStore.Placement::sessionId)
                .containsExactly("older", SESSION);
        assertThat(placements.findClaimCandidates(1)).extracting(JdbcHarnessPlacementStore.Placement::sessionId)
                .containsExactly("older");
        jdbc.update("UPDATE ma_session SET status = 'CLOSED' WHERE tenant_id = ? AND session_id = 'older'", TENANT);
        assertThat(placements.findClaimCandidates(10)).containsExactly(released);
    }

    @Test
    void demandIsNotACandidateWithoutAPlacementOrUnderALiveWriter() {
        tx.execute(status -> placements.recordDemand(TENANT, SESSION));
        assertThat(placements.findClaimCandidates(10)).isEmpty();
        var owner = tx.execute(status -> placements.assign(TENANT, SESSION, "pod-a", "boot-a"));
        tx.executeWithoutResult(status -> store.acquireWriter(TENANT, SESSION, token(owner),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-a", 60_000L)));
        tx.execute(status -> placements.recordDemand(TENANT, SESSION));
        assertThat(placements.findClaimCandidates(10)).isEmpty();
        jdbc.update("UPDATE ma_session_head SET writer_lease_until = 1 WHERE tenant_id = ? AND session_id = ?",
                TENANT, SESSION);
        assertThat(placements.findClaimCandidates(10)).containsExactly(owner);
        assertThatThrownBy(() -> tx.execute(status -> placements.recordDemand(TENANT, "missing")))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("session_not_found");
    }

    @Test
    void demandIsACandidateOnlyWhenTakeoverWouldAdmitTheClaim() {
        var owner = tx.execute(status -> placements.assign(TENANT, SESSION, "pod-a", "boot-a"));
        tx.executeWithoutResult(status -> store.acquireWriter(TENANT, SESSION, token(owner),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-a", 60_000L)));
        tx.execute(status -> placements.recordDemand(TENANT, SESSION));
        jdbc.update("UPDATE ma_session_head SET writer_lease_until = 1, activation_epoch = 1,"
                + " activation_phase = 'active', activation_head_revision = journal_revision, activation_expires_at = ?"
                + " WHERE tenant_id = ? AND session_id = ?", JdbcHarnessPlacementStore.now(jdbc) + 600_000, TENANT, SESSION);
        assertThat(placements.findClaimCandidates(10)).isEmpty();
        assertThatThrownBy(() -> tx.execute(status -> placements.claim(TENANT, SESSION, owner, "pod-b", "boot-b", false)))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("harness_owner_still_live");

        jdbc.update("UPDATE ma_session_head SET activation_expires_at = 1 WHERE tenant_id = ? AND session_id = ?",
                TENANT, SESSION);
        assertThat(placements.findClaimCandidates(10)).containsExactly(owner);
        assertThat(tx.execute(status -> placements.claim(TENANT, SESSION, owner, "pod-b", "boot-b", false))
                .placement().epoch()).isEqualTo(owner.epoch() + 1);
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void racingClaimsAndPushTakeoversAdmitOnePlacement(boolean pushRaces) throws Exception {
        var released = released();
        tx.execute(status -> placements.recordDemand(TENANT, SESSION));
        var start = new CountDownLatch(1);
        var pool = Executors.newFixedThreadPool(2);
        try {
            List<Future<?>> attempts = List.of(
                    pool.submit(() -> {
                        start.await();
                        return tx.execute(status -> placements.claim(TENANT, SESSION, released, "pod-b", "boot-b", false));
                    }),
                    pool.submit(() -> {
                        start.await();
                        return pushRaces
                                ? tx.execute(status -> placements.takeover(TENANT, SESSION, released, "pod-c", "boot-c"))
                                : tx.execute(status -> placements.claim(TENANT, SESSION, released, "pod-c", "boot-c", false));
                    }));
            start.countDown();
            int admitted = 0;
            for (var attempt : attempts) {
                try {
                    attempt.get(30, TimeUnit.SECONDS);
                    admitted++;
                } catch (ExecutionException refused) {
                    assertThat(refused.getCause()).isInstanceOf(ManagedAgentException.class)
                            .extracting("code").isEqualTo("harness_placement_changed");
                }
            }
            assertThat(admitted).isEqualTo(1);
            assertThat(placements.get(TENANT, SESSION).epoch()).isEqualTo(released.epoch() + 1);
        } finally {
            pool.shutdownNow();
        }
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void racingLifecycleClaimsAndPushTakeoversAdmitOnePlacement(boolean pushRaces) throws Exception {
        var owner = tx.execute(status -> placements.assign(TENANT, SESSION, "pod-a", "boot-a"));
        tx.executeWithoutResult(status -> store.acquireWriter(TENANT, SESSION, token(owner),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-a", 60_000L)));
        pendingLifecycle(OperationKind.CLOSE, "CLOSING");
        jdbc.update("UPDATE ma_session_head SET writer_lease_until = 1 WHERE tenant_id = ? AND session_id = ?", TENANT, SESSION);
        var lifecycle = new HarnessPlacementStore.LifecycleClaim("close", "CLOSE", 7, "worker", 1);
        var operation = new OperationRecord(TENANT, SESSION, "close", OperationKind.CLOSE, "request", "PENDING",
                "ADMITTED", "LEASED", "ACTIVE", null, "worker", 7, 0, null, 1);
        var start = new CountDownLatch(1);
        var pool = Executors.newFixedThreadPool(3);
        try {
            List<Future<?>> attempts = List.of(
                    pool.submit(() -> {
                        start.await();
                        return tx.execute(status -> placements.claimForLifecycle(owner, lifecycle, "pod-b", "boot-b"));
                    }),
                    pool.submit(() -> {
                        start.await();
                        return pushRaces
                                ? tx.execute(status -> placements.takeoverForLifecycle(operation, owner, "pod-c", "boot-c"))
                                : tx.execute(status -> placements.claimForLifecycle(owner, lifecycle, "pod-c", "boot-c"));
                    }));
            // A Turn's demand locks only the Session row, which both lifecycle paths lock after the tenant guards.
            Future<?> demand = pool.submit(() -> {
                start.await();
                return tx.execute(status -> placements.recordDemand(TENANT, SESSION));
            });
            start.countDown();
            int admitted = 0;
            for (var attempt : attempts) {
                try {
                    attempt.get(30, TimeUnit.SECONDS);
                    admitted++;
                } catch (ExecutionException refused) {
                    assertThat(refused.getCause()).isInstanceOf(ManagedAgentException.class)
                            .extracting("code").isEqualTo("harness_placement_changed");
                }
            }
            demand.get(30, TimeUnit.SECONDS);
            assertThat(admitted).isEqualTo(1);
            assertThat(placements.get(TENANT, SESSION).epoch()).isEqualTo(owner.epoch() + 1);
        } finally {
            pool.shutdownNow();
        }
    }

    private JdbcHarnessPlacementStore.Placement released() {
        var owner = tx.execute(status -> placements.assign(TENANT, SESSION, "pod-a", "boot-a"));
        tx.executeWithoutResult(status -> store.acquireWriter(TENANT, SESSION, token(owner),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-a", 60_000L)));
        tx.executeWithoutResult(status -> store.quiesceOwnership(TENANT, SESSION, token(owner),
                new ManagedSessionStoreModels.QuiesceOwnershipRequest(WORKSPACE, "boot-a", 1, 1, "pod-a", "boot-a")));
        jdbc.update("UPDATE ma_session_head SET journal_revision = 1, committed_sequence = 3,"
                + " last_commit_digest = ?, activation_phase = 'released', activation_head_revision = 1"
                + " WHERE tenant_id = ? AND session_id = ?", "a".repeat(64), TENANT, SESSION);
        tx.executeWithoutResult(status -> store.sealWriter(TENANT, SESSION, token(owner),
                new SealWriterRequest(WORKSPACE, "boot-a", 1, new WakeStamp(1, false, 0))));
        tx.executeWithoutResult(status -> store.releaseOwnership(TENANT, SESSION, token(owner),
                new ManagedSessionStoreModels.ReleaseOwnershipRequest(WORKSPACE, "boot-a", 1, 1, 1, "pod-a", "boot-a",
                        "release-claim", new ManagedSessionStoreModels.OwnershipCommitProof(3, "a".repeat(64)))));
        var released = placements.get(TENANT, SESSION);
        assertThat(released.state()).isEqualTo("RELEASED");
        return released;
    }

    /** The batched read of the holder waits, which must agree with {@code holder} for this Session. */
    /** Puts the Session in the pending status of its open operation "close", leased to "worker" at generation 7. */
    private void pendingLifecycle(OperationKind kind, String pendingStatus) {
        jdbc.update("UPDATE ma_session SET status = ? WHERE tenant_id = ? AND session_id = ?", pendingStatus, TENANT, SESSION);
        jdbc.update("UPDATE ma_session_head SET phase = 'LIFECYCLE_ONLY', operation_id = 'close'"
                + " WHERE tenant_id = ? AND session_id = ?", TENANT, SESSION);
        jdbc.update("INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, operation_id, operation_kind, tenant_id, session_id,"
                + " target_kind, target_id, request_digest, request_json, state, phase, delivery_state, claim_owner,"
                + " claim_generation, claim_until, lifecycle_protocol_version, gmt_create, gmt_modified)"
                + " VALUES (?, 'SESSION', ?, 'close', ?, ?, ?, 'SESSION', ?, ?, '{}', 'PENDING', 'LIFECYCLE_ONLY',"
                + " 'LEASED', 'worker', 7, ?, 1, 1, 1)",
                ManagedIdentityRefs.operationRef(kind.name(), TENANT, "SESSION", SESSION, SESSION, "close"),
                SESSION, kind.name(), TENANT, SESSION, SESSION,
                "f".repeat(64), JdbcHarnessPlacementStore.now(jdbc) + 60_000);
    }

    private Set<SessionKey> livePullHeld() {
        return placements.findLivePullHeld(List.of(new SessionKey(TENANT, SESSION), new SessionKey(TENANT, "absent")));
    }

    private String token(JdbcHarnessPlacementStore.Placement placement) {
        return credentials.issue(TENANT, WORKSPACE, SESSION, placement.instanceId(), placement.bootId(), placement.epoch());
    }

    private ManagedSessionStoreModels.CommitTransactionRequest emptyCommit(long generation) {
        String records = "{\"subtype\":\"session_execution_engine\"}\n{\"subtype\":\"managed_session_header_v1\"}\n";
        return new ManagedSessionStoreModels.CommitTransactionRequest(WORKSPACE, "boot-a", generation, 1, 3,
                "transaction", "session.create", "stale-command", "0".repeat(64), 0, 0, 0, null, null, null, 0, null,
                2, Base64.getEncoder().encodeToString(records.getBytes(StandardCharsets.UTF_8)), DigestUtils.sha256Hex(records), List.of());
    }

    private static final class ReleaseFaultJdbc extends ManagedSchemaJdbcTemplate {
        private boolean failSeal;
        private boolean failPlacement;

        private ReleaseFaultJdbc(DataSource source) {
            super(source);
        }

        @Override
        public int update(String sql, Object... args) {
            if (failSeal && sql.startsWith("UPDATE ma_session_head SET state = 'SEALED'")) {
                throw new IllegalStateException("injected release seal failure");
            }
            if (failPlacement && sql.startsWith("UPDATE ma_session SET harness_placement_state = 'RELEASED'")) {
                throw new IllegalStateException("injected placement release failure");
            }
            return super.update(sql, args);
        }
    }
}
