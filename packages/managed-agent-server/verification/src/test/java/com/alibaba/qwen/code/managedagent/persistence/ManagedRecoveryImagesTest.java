package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.ExtensionRecordJournal;
import com.alibaba.qwen.code.managedagent.ManagedExtensionProjectionContractTest;
import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.RestoreHead;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.SealWriterRequest;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.ManagedRecoveryImages.PublishRequest;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.JsonNode;
import org.apache.commons.codec.digest.DigestUtils;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class ManagedRecoveryImagesTest {
    private static final String TENANT = "image-tenant";
    private static final String WORKSPACE = "image-workspace";
    private static final String SESSION = "image-session";
    private static final String WRITER = "writer-extension";
    private static final String TOKEN = "extension-writer-token-0123456789";
    private ManagedSchemaJdbcTemplate jdbc;
    private TransactionTemplate tx;
    private JdbcManagedSessionStore sessions;
    private ManagedRecoveryImages images;
    private ExtensionRecordJournal journal;

    protected DataSource dataSource() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:recovery-images-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        ManagedSchema.initialize(source);
        return source;
    }

    @BeforeEach
    void setup() {
        DataSource source = dataSource();
        jdbc = new ManagedSchemaJdbcTemplate(source);
        tx = new TransactionTemplate(new DataSourceTransactionManager(source));
        sessions = VerificationFixtures.managedSessionStore(jdbc);
        images = new ManagedRecoveryImages(jdbc, sessions);
        journal = new ExtensionRecordJournal(sessions, TENANT, WORKSPACE, SESSION);
        tx.executeWithoutResult(status -> journal.open());
        commitMonitor("image-monitor-0");
    }

    @Test
    void bindsAnImageToTheHeadAndKeepsOnlyTheNewest() {
        RestoreHead first = head();
        assertThat(images.select(TENANT, WORKSPACE, SESSION, first)).isNull();
        var published = images.publish(TENANT, SESSION, TOKEN, request(first, "first", "one"));
        assertThat(images.select(TENANT, WORKSPACE, SESSION, first)).isEqualTo(published);
        assertThat(published.coveredJournalRevision()).isEqualTo(first.journalRevision());
        assertThat(images.read(TENANT, WORKSPACE, SESSION, TOKEN, "first"))
                .isEqualTo("one".getBytes(StandardCharsets.UTF_8));
        // A retry answers the same image; another body under its id is refused.
        assertThat(images.publish(TENANT, SESSION, TOKEN, request(first, "first", "one"))).isEqualTo(published);
        assertCode(() -> images.publish(TENANT, SESSION, TOKEN, request(first, "first", "two")),
                "managed_session_recovery_image_conflict");

        commitMonitor("image-monitor-1");
        assertCode(() -> images.publish(TENANT, SESSION, TOKEN, request(first, "stale", "two")),
                "managed_session_head_conflict");
        RestoreHead second = head();
        var newest = images.publish(TENANT, SESSION, TOKEN, request(second, "second", "two"));
        assertThat(images.select(TENANT, WORKSPACE, SESSION, second)).isEqualTo(newest);
        // The older image is gone, so a head frozen before the newest finds none.
        assertThat(images.select(TENANT, WORKSPACE, SESSION, first)).isNull();
        assertCode(() -> images.read(TENANT, WORKSPACE, SESSION, TOKEN, "first"),
                "managed_session_recovery_image_not_found");
        assertCode(() -> images.read(TENANT, "other-workspace", SESSION, TOKEN, "second"),
                "managed_session_not_found");
        assertCode(() -> images.read(TENANT, WORKSPACE, SESSION, "wrong-writer-token-0123456789-abcd", "second"),
                "managed_session_writer_conflict");
    }

    @Test
    void refusesBytesThatDoNotMatchTheirLengthDigestOrFormat() {
        RestoreHead head = head();
        var valid = request(head, "image", "body");
        assertCode(() -> images.publish(TENANT, SESSION, TOKEN, with(valid, valid.byteLength() + 1, valid.sha256(),
                valid.format())), "invalid_managed_session_store_request");
        assertCode(() -> images.publish(TENANT, SESSION, TOKEN, with(valid, valid.byteLength(), "0".repeat(64),
                valid.format())), "invalid_managed_session_store_request");
        assertCode(() -> images.publish(TENANT, SESSION, TOKEN, with(valid, valid.byteLength(), valid.sha256(),
                "qwen-managed-recovery-image/2")), "invalid_managed_session_store_request");
        assertThat(images.select(TENANT, WORKSPACE, SESSION, head)).isNull();
    }

    @Test
    void onlyTheLiveWriterCanPublish() {
        var valid = request(head(), "image", "body");
        var otherWriter = new PublishRequest(valid.workspaceId(), "writer-other", valid.writerGeneration(),
                valid.imageId(), valid.expectedJournalRevision(), valid.expectedCommittedSequence(),
                valid.expectedLastCommitDigest(), valid.expectedActivationEpoch(),
                valid.expectedLatestCheckpointResourceId(), valid.format(), valid.schemaVersion(),
                valid.byteLength(), valid.sha256(), valid.bytesBase64());
        var otherGeneration = new PublishRequest(valid.workspaceId(), valid.writerId(), valid.writerGeneration() + 1,
                valid.imageId(), valid.expectedJournalRevision(), valid.expectedCommittedSequence(),
                valid.expectedLastCommitDigest(), valid.expectedActivationEpoch(),
                valid.expectedLatestCheckpointResourceId(), valid.format(), valid.schemaVersion(),
                valid.byteLength(), valid.sha256(), valid.bytesBase64());
        assertCode(() -> images.publish(TENANT, SESSION, TOKEN, otherWriter), "managed_session_writer_conflict");
        assertCode(() -> images.publish(TENANT, SESSION, TOKEN, otherGeneration), "managed_session_writer_conflict");
        assertCode(() -> images.publish(TENANT, SESSION, "wrong-writer-token-0123456789-abcd", valid),
                "managed_session_writer_conflict");
        assertCode(() -> images.publish(TENANT, SESSION, "qwp1_foreign_placement_token_012345",
                with(valid, valid.byteLength(), valid.sha256(), "unsupported")), "writer_credential_invalid");
        assertThat(images.select(TENANT, WORKSPACE, SESSION, head())).isNull();
    }

    @Test
    void aPublicationAndTheSealResolveInEitherOrder() {
        // Publication first: the image outlives the seal and is offered to the successor.
        RestoreHead first = head();
        var bound = images.publish(TENANT, SESSION, TOKEN, request(first, "bound", "one"));
        seal(first);
        journal.acquire();
        assertThat(images.select(TENANT, WORKSPACE, SESSION, head())).isEqualTo(bound);

        // Seal first: a publication the Store reads only afterwards is refused,
        // and stays refused after a successor takes over.
        commitMonitor("image-monitor-1");
        RestoreHead second = head();
        var late = request(second, "late", "two");
        seal(second);
        assertCode(() -> images.publish(TENANT, SESSION, TOKEN, late), "managed_session_writer_conflict");
        journal.acquire();
        assertCode(() -> images.publish(TENANT, SESSION, TOKEN, late), "managed_session_writer_conflict");
        assertThat(images.select(TENANT, WORKSPACE, SESSION, head())).isEqualTo(bound);
    }

    @Test
    void retirementDeletesTheImagesBeforeCollectionCompletes() {
        images.publish(TENANT, SESSION, TOKEN, request(head(), "retired", "body"));
        jdbc.update("UPDATE ma_session SET retired_at = 1 WHERE tenant_id = ? AND session_id = ?", TENANT, SESSION);
        for (int batch = 0; batch < 100 && images() > 0; batch++) {
            tx.execute(status -> ManagedSessionRetirementStore.deleteOwnerBatch(jdbc, TENANT, SESSION, 10));
        }
        assertThat(images()).isZero();
    }

    private long images() {
        return jdbc.queryForObject("SELECT COUNT(*) FROM ma_recovery_image WHERE tenant_id = ? AND session_id = ?",
                Long.class, TENANT, SESSION);
    }

    private RestoreHead head() {
        return sessions.restore(TENANT, WORKSPACE, SESSION, TOKEN);
    }

    private void seal(RestoreHead head) {
        tx.executeWithoutResult(status -> sessions.sealWriter(TENANT, SESSION, TOKEN,
                new SealWriterRequest(WORKSPACE, WRITER, head.writerGeneration())));
    }

    private void commitMonitor(String name) {
        JsonNode revision;
        try {
            revision = ManagedExtensionProjectionContractTest.fixtures().required("monitorChainCases")
                    .get(0).required("revisions").get(0);
        } catch (IOException error) {
            throw new UncheckedIOException(error);
        }
        tx.executeWithoutResult(status -> journal.commitMonitor(name, revision.required("monitorRun"),
                revision.required("occurredAt").longValue()));
    }

    private static PublishRequest request(RestoreHead head, String id, String body) {
        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
        return new PublishRequest(WORKSPACE, WRITER, head.writerGeneration(), id, head.journalRevision(),
                head.committedSequence(), head.lastCommitDigest(), head.activationEpoch(),
                head.latestCheckpointResourceId(), ManagedRecoveryImages.FORMAT, ManagedRecoveryImages.SCHEMA_VERSION,
                bytes.length, DigestUtils.sha256Hex(bytes), Base64.getEncoder().encodeToString(bytes));
    }

    private static PublishRequest with(PublishRequest request, long byteLength, String sha256, String format) {
        return new PublishRequest(request.workspaceId(), request.writerId(), request.writerGeneration(),
                request.imageId(), request.expectedJournalRevision(), request.expectedCommittedSequence(),
                request.expectedLastCommitDigest(), request.expectedActivationEpoch(),
                request.expectedLatestCheckpointResourceId(), format, request.schemaVersion(), byteLength, sha256,
                request.bytesBase64());
    }

    private static void assertCode(Runnable action, String code) {
        assertThatThrownBy(action::run).isInstanceOf(ManagedAgentException.class).satisfies(error -> {
            if (code != null) {
                assertThat(((ManagedAgentException) error).getCode()).isEqualTo(code);
            }
        });
    }
}
