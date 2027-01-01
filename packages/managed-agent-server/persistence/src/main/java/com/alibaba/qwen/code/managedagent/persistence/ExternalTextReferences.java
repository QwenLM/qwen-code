package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.session.UserMessagePolicy;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.stereotype.Component;

import java.nio.charset.StandardCharsets;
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
        if (reference == null || reference.size() != 3
                || !(reference.get("path") instanceof String path) || !WorkspaceFilePreview.relative(path)
                || !(reference.get("scopeRevision") instanceof String revision) || !revision.matches("[a-f0-9]{64}")
                || !(reference.get("sha256") instanceof String digest) || !digest.matches("[a-f0-9]{64}")) {
            throw new ManagedAgentException(400, "invalid_input", "Invalid session file reference.");
        }
        policy.authorizeUserMessages(tenant, actor, session);
        var file = files.read(tenant, actor, locator, path, revision, true);
        policy.authorizeUserMessages(tenant, actor, session);
        if (!StandardCharsets.UTF_8.newEncoder().canEncode(file.text())) {
            throw WorkspaceFileStore.unavailable();
        }
        if (!digest.equals(file.sha256())) {
            throw WorkspaceFileStore.changed();
        }
        return new Snapshot(tenant, actor, session, file);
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

        public WorkspaceFileStore.FileResult file() {
            return file;
        }
    }
}
