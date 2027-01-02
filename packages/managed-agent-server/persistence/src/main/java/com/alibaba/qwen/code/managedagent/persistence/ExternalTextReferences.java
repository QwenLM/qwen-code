package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.session.UserMessagePolicy;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.fasterxml.jackson.databind.JsonNode;
import org.apache.commons.codec.digest.DigestUtils;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.stereotype.Component;

import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;

@Component
public final class ExternalTextReferences {
    private final WorkspaceFileStore files;
    private final UserMessagePolicy policy;

    public ExternalTextReferences(WorkspaceFileStore files, @Qualifier("managedUserMessagePolicy") UserMessagePolicy policy) {
        this.files = files;
        this.policy = policy;
    }

    public Snapshot resolve(String tenant, String actor, String session, Map<String, ?> reference) {
        var locator = new WorkspaceFileStore.Locator(session, null, null);
        var checked = checkedReference(reference);
        policy.authorizeUserMessages(tenant, actor, session);
        var file = files.read(tenant, actor, locator, checked.get("path"), checked.get("scopeRevision"), true);
        policy.authorizeUserMessages(tenant, actor, session);
        if (!StandardCharsets.UTF_8.newEncoder().canEncode(file.text())) {
            throw WorkspaceFileStore.unavailable();
        }
        if (!checked.get("sha256").equals(file.sha256())) {
            throw WorkspaceFileStore.changed();
        }
        return new Snapshot(tenant, actor, session, file);
    }

    static Map<String, String> checkedReference(Map<String, ?> reference) {
        if (reference == null || reference.size() != 3
                || !(reference.get("path") instanceof String path) || !WorkspaceFilePreview.relative(path)
                || !(reference.get("scopeRevision") instanceof String revision) || !revision.matches("[a-f0-9]{64}")
                || !(reference.get("sha256") instanceof String digest) || !digest.matches("[a-f0-9]{64}")) {
            throw new ManagedAgentException(400, "invalid_input", "Invalid session file reference.");
        }
        return Map.of("path", path, "scopeRevision", revision, "sha256", digest);
    }

    void requireLockedScope(String tenant, String actor, String session, String revision) {
        var locator = new WorkspaceFileStore.Locator(session, null, null);
        var owners = files.jdbc.queryForList("SELECT s.session_id FROM ma_session s"
                + " JOIN ma_workspace w ON w.tenant_id = s.tenant_id AND w.workspace_id = s.workspace_id"
                + " JOIN ma_workspace_access a ON a.tenant_id = w.tenant_id AND a.workspace_id = w.workspace_id"
                + " JOIN ma_storage r ON r.tenant_id = s.tenant_id AND r.storage_id = s.workspace_storage_id"
                + " JOIN ma_storage_owner o ON o.physical_id = r.physical_id"
                + " WHERE s.tenant_id = ? AND s.session_id = ? AND a.actor_id = ? AND r.storage_kind = 'EXTERNAL' FOR UPDATE",
                String.class, tenant, session, actor);
        if (!owners.equals(List.of(session))) {
            throw WorkspaceFileStore.unavailable();
        }
        var target = WorkspaceFilePreview.inspect(files, tenant, actor, locator, true);
        if (target.registration() == null || !revision.equals(target.scope().revision())) {
            throw WorkspaceFileStore.changed();
        }
    }

    public Snapshot retry(String tenant, String actor, String session, Snapshot snapshot) {
        if (!snapshot.tenant.equals(tenant) || !snapshot.actor.equals(actor) || !snapshot.session.equals(session)) {
            throw WorkspaceFileStore.unavailable();
        }
        policy.authorizeUserMessages(tenant, actor, session);
        var target = WorkspaceFilePreview.resolve(files, tenant, actor, new WorkspaceFileStore.Locator(session, null, null));
        if (target.registration() == null || !snapshot.file.scopeRevision().equals(target.scope().revision())) {
            throw WorkspaceFileStore.changed();
        }
        return snapshot;
    }

    private static ManagedAgentException blocked() {
        return new ManagedAgentException(409, "user_message_recovery_blocked", "External text recovery blocked.");
    }

    record StoredSnapshot(long sequence, Snapshot snapshot) {
        Snapshot at(long position) {
            if (sequence != position) {
                throw blocked();
            }
            return snapshot;
        }
    }

    static StoredSnapshot restore(String tenant, String actor, String session, String digest, Map<String, String> reference, JsonNode stored) {
        var sequence = stored.path("sequence");
        if (!stored.isObject() || stored.size() != 2 || !sequence.isIntegralNumber()
                || !sequence.canConvertToLong() || sequence.longValue() < 1) {
            throw blocked();
        }
        var row = stored.path("snapshot");
        String text = row.path("text").textValue();
        if (text == null || text.isEmpty() || text.indexOf('\0') >= 0 || !StandardCharsets.UTF_8.newEncoder().canEncode(text)) {
            throw WorkspaceFileStore.unavailable();
        }
        int bytes = text.getBytes(StandardCharsets.UTF_8).length;
        String path = reference.get("path");
        var file = new WorkspaceFileStore.FileResult(reference.get("scopeRevision"), path, path.substring(path.lastIndexOf('/') + 1),
                "text/plain", text, bytes, DigestUtils.sha256Hex(text));
        var snapshot = new Snapshot(tenant, actor, session, file);
        var expected = snapshot.toWire(digest);
        if (bytes > 24576 || !reference.get("sha256").equals(file.sha256()) || row.size() != expected.size()
                || !row.path("byteLength").isInt() || row.path("byteLength").intValue() != bytes
                || expected.entrySet().stream().anyMatch(entry -> entry.getValue() instanceof String value
                        && !value.equals(row.path(entry.getKey()).textValue()))) {
            throw WorkspaceFileStore.unavailable();
        }
        return new StoredSnapshot(sequence.longValue(), snapshot);
    }

    public static final class Snapshot {
        private final String tenant;
        private final String actor;
        private final String session;
        private final WorkspaceFileStore.FileResult file;

        private Snapshot(String tenant, String actor, String session, WorkspaceFileStore.FileResult file) {
            this.tenant = tenant;
            this.actor = actor;
            this.session = session;
            this.file = file;
        }

        Map<String, Object> toWire(String digest) {
            return Map.of("type", "external-text/1", "requestDigest", digest, "scopeRevision", file.scopeRevision(),
                    "path", file.path(), "name", file.name(), "mimeType", file.mimeType(), "text", file.text(),
                    "byteLength", file.byteLength(), "sha256", file.sha256());
        }

        public WorkspaceFileStore.FileResult file() {
            return file;
        }
    }
}
