package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.RestoreHead;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import jakarta.validation.constraints.Max;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Size;
import org.apache.commons.codec.digest.DigestUtils;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.lang.Nullable;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;

import java.util.Base64;
import java.util.Objects;

/**
 * The newest recovery image of each Hosted Session. A Harness builds the image
 * from the journal state it restored and committed, and binds it to the head
 * it covers just before its writer seals; the Store keeps the body opaque.
 */
@Repository
public class ManagedRecoveryImages {
    static final String FORMAT = "qwen-managed-recovery-image";
    static final int SCHEMA_VERSION = 1;
    static final int MAX_BYTES = 8 * 1024 * 1024;
    private static final String COLUMNS = "image_id, format, schema_version, covered_journal_revision,"
            + " committed_sequence, last_commit_digest, activation_epoch, latest_checkpoint_resource_id,"
            + " byte_length, sha256";
    private static final RowMapper<Descriptor> DESCRIPTOR = (row, index) -> new Descriptor(
            row.getString("image_id"), row.getString("format"), row.getInt("schema_version"),
            row.getLong("covered_journal_revision"), row.getLong("committed_sequence"),
            row.getString("last_commit_digest"), row.getLong("activation_epoch"),
            ManagedSchemaRows.identity(row, "latest_checkpoint_resource_id"),
            row.getLong("byte_length"), row.getString("sha256"));
    private final JdbcTemplate jdbc;
    private final JdbcManagedSessionStore sessions;
    private final TransactionTemplate isolated;

    public ManagedRecoveryImages(JdbcTemplate jdbc, JdbcManagedSessionStore sessions) {
        this(jdbc, sessions, new DataSourceTransactionManager(jdbc.getDataSource()));
    }

    @Autowired
    public ManagedRecoveryImages(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            JdbcManagedSessionStore sessions,
            @Qualifier("managedAgentTransactionManager") @Nullable PlatformTransactionManager manager) {
        this.jdbc = jdbc;
        this.sessions = sessions;
        this.isolated = new TransactionTemplate(manager != null
                ? manager : new DataSourceTransactionManager(jdbc.getDataSource()));
        this.isolated.setPropagationBehavior(TransactionDefinition.PROPAGATION_REQUIRES_NEW);
        this.isolated.setIsolationLevel(TransactionDefinition.ISOLATION_READ_COMMITTED);
    }

    public record PublishRequest(
            @NotBlank @Size(max = 512) String workspaceId,
            @NotBlank @Size(max = 512) String writerId,
            @Min(1) @Max(ManagedSessionStoreModels.MAX_SAFE_COUNTER) long writerGeneration,
            @NotBlank @Size(max = 128) String imageId,
            @Min(1) @Max(ManagedSessionStoreModels.MAX_SAFE_COUNTER) long expectedJournalRevision,
            @Min(0) @Max(ManagedSessionStoreModels.MAX_SAFE_COUNTER) long expectedCommittedSequence,
            @NotNull @Pattern(regexp = "[0-9a-f]{64}") String expectedLastCommitDigest,
            @Min(0) @Max(ManagedSessionStoreModels.MAX_SAFE_COUNTER) long expectedActivationEpoch,
            @Size(max = 2048) String expectedLatestCheckpointResourceId,
            @NotBlank @Size(max = 64) String format,
            @Min(1) int schemaVersion,
            @Min(1) @Max(MAX_BYTES) long byteLength,
            @NotNull @Pattern(regexp = "[0-9a-f]{64}") String sha256,
            @NotNull @Size(max = (MAX_BYTES + 2) / 3 * 4) String bytesBase64) { }

    public record Descriptor(String imageId, String format, int schemaVersion, long coveredJournalRevision,
            long committedSequence, String lastCommitDigest, long activationEpoch,
            String latestCheckpointResourceId, long byteLength, String sha256) { }

    /**
     * Binds the image to the writer's current head and drops the older one. A
     * retry of the same image answers it again; another image under its id is
     * refused.
     */
    public Descriptor publish(String tenant, String session, String token, PublishRequest request) {
        sessions.requireCredential(tenant, request.workspaceId(), session, token);
        JournalStoreRows.validateStableId(request.imageId(), "imageId", 128);
        if (!FORMAT.equals(request.format()) || request.schemaVersion() != SCHEMA_VERSION) {
            throw JournalStoreRows.invalid("The recovery image format is not supported.");
        }
        if (request.bytesBase64().length() > (request.byteLength() + 2) / 3 * 4) {
            throw JournalStoreRows.invalid("The recovery image exceeds its byte length.");
        }
        byte[] bytes;
        try {
            bytes = Base64.getDecoder().decode(request.bytesBase64());
        } catch (IllegalArgumentException error) {
            throw JournalStoreRows.invalid("The recovery image bytes are not base64.");
        }
        if (bytes.length != request.byteLength() || !DigestUtils.sha256Hex(bytes).equals(request.sha256())) {
            throw JournalStoreRows.invalid("The recovery image does not match its length or digest.");
        }
        Descriptor requested = new Descriptor(request.imageId(), request.format(), request.schemaVersion(),
                request.expectedJournalRevision(), request.expectedCommittedSequence(),
                request.expectedLastCommitDigest(), request.expectedActivationEpoch(),
                request.expectedLatestCheckpointResourceId(), request.byteLength(), request.sha256());
        return isolated.execute(status -> {
            RestoreHead head = sessions.lockRecoveryImageWriter(tenant, request.workspaceId(), session,
                    request.writerId(), request.writerGeneration(), token);
            var existing = jdbc.query("SELECT " + COLUMNS + " FROM ma_recovery_image"
                    + " WHERE tenant_id = ? AND session_id = ? AND image_id = ?",
                    DESCRIPTOR, tenant, session, request.imageId());
            if (!existing.isEmpty()) {
                if (!existing.getFirst().equals(requested)) {
                    throw JournalStoreRows.conflict("managed_session_recovery_image_conflict",
                            "Another recovery image was published under this id.");
                }
                return requested;
            }
            if (head.journalRevision() != request.expectedJournalRevision()
                    || head.committedSequence() != request.expectedCommittedSequence()
                    || !Objects.equals(head.lastCommitDigest(), request.expectedLastCommitDigest())
                    || head.activationEpoch() != request.expectedActivationEpoch()
                    || !Objects.equals(head.latestCheckpointResourceId(),
                            request.expectedLatestCheckpointResourceId())) {
                throw JournalStoreRows.conflict("managed_session_head_conflict",
                        "The recovery image does not cover the current journal head.");
            }
            if (!"ACTIVE".equals(head.state()) || head.compactedThroughRevision() != 0) {
                throw JournalStoreRows.conflict("managed_session_recovery_blocked",
                        "The Session is blocked from recovery image publication.");
            }
            jdbc.update("INSERT INTO ma_recovery_image (tenant_id, workspace_id, session_id, image_id,"
                    + " covered_journal_revision, committed_sequence, last_commit_digest, activation_epoch,"
                    + " latest_checkpoint_resource_id, format, schema_version, byte_length, sha256, image_bytes,"
                    + " writer_generation, gmt_create) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, "
                    + ManagedSchemaTime.SQL_NOW + ")",
                    tenant, request.workspaceId(), session, request.imageId(), request.expectedJournalRevision(),
                    request.expectedCommittedSequence(), request.expectedLastCommitDigest(),
                    request.expectedActivationEpoch(), request.expectedLatestCheckpointResourceId(),
                    request.format(), request.schemaVersion(), request.byteLength(), request.sha256(), bytes,
                    request.writerGeneration());
            // The head only advances, so the new image is the newest; a Harness
            // never falls back to an older one.
            jdbc.update("DELETE FROM ma_recovery_image WHERE tenant_id = ? AND session_id = ? AND image_id <> ?",
                    tenant, session, request.imageId());
            return requested;
        });
    }

    /** The newest image within the restored head, or null. */
    public Descriptor select(String tenant, String workspace, String session, RestoreHead head) {
        if (!"ACTIVE".equals(head.state()) || !"READY".equals(head.recoveryStatus())
                || head.compactedThroughRevision() != 0 || head.journalRevision() == 0) {
            return null;
        }
        var images = jdbc.query("SELECT " + COLUMNS + " FROM ma_recovery_image"
                + " WHERE tenant_id = ? AND session_id = ? AND workspace_id = ? AND covered_journal_revision <= ?"
                + " ORDER BY covered_journal_revision DESC, image_id LIMIT 1",
                DESCRIPTOR, tenant, session, workspace, head.journalRevision());
        return images.isEmpty() ? null : images.getFirst();
    }

    public byte[] read(String tenant, String workspace, String session, String token, String imageId) {
        sessions.restore(tenant, workspace, session, token);
        JournalStoreRows.validateStableId(imageId, "imageId", 128);
        var bytes = jdbc.query("SELECT image_bytes FROM ma_recovery_image"
                + " WHERE tenant_id = ? AND session_id = ? AND workspace_id = ? AND image_id = ?",
                (row, index) -> row.getBytes(1), tenant, session, workspace, imageId);
        if (bytes.isEmpty()) {
            throw new ManagedAgentException(404, "managed_session_recovery_image_not_found",
                    "The recovery image does not exist.");
        }
        return bytes.getFirst();
    }
}
