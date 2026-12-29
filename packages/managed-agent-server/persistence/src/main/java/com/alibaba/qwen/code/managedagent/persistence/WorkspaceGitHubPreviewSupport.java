package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.workspace.LocalWorkspaceFiles;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitHubExecutor.PreviewResult;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitHubExecutor.PreviewScope;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitHubExecutor.PreviewScopeChangedException;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceFileStore.Locator;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceFileStore.Scope;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceGitHubCredentialStore.WorkspaceToken;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.fasterxml.jackson.databind.ObjectMapper;

import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.Semaphore;
import java.util.function.Supplier;

final class WorkspaceGitHubPreviewSupport {
    private record VerifiedLocal(Locator locator, Scope before, Map<String, String> root,
            WorkspaceToken credential, PreviewScope scope) { }

    private final WorkspaceFileStore store;
    private final WorkspaceStorageGuard guard;
    private final ObjectMapper mapper;
    private final Semaphore previewProbes = new Semaphore(2);

    WorkspaceGitHubPreviewSupport(WorkspaceFileStore store, WorkspaceStorageGuard guard, ObjectMapper mapper) {
        this.store = store;
        this.guard = guard;
        this.mapper = mapper;
    }

    PreviewScope verifyPreviewScope(String tenant, String actor, WorkspaceSelection selection,
            Supplier<WorkspaceToken> credentials) {
        var verified = verifyLocal(tenant, actor, selection, null, credentials);
        if (!verified.credential().equals(credentials.get())) {
            throw new PreviewScopeChangedException(verified.scope(), false);
        }
        return verified.scope();
    }

    PreviewResult preview(String tenant, String actor, WorkspaceSelection selection, PreviewScope expected,
            Map<String, Object> request, Supplier<WorkspaceToken> credentials) {
        var verified = verifyLocal(tenant, actor, selection, expected, credentials);
        var github = new LinkedHashMap<>(request);
        github.put("auth", Map.of("mode", "token", "token", verified.credential().token(), "host", "github.com"));
        Map<String, Object> result = store.runGitHubRead(
                () -> store.localGitHub(verified.root(), verified.before().binding(), null, github, null));
        if ((result.size() != 1 && !(result.size() == 2 && result.get("qwenVersion") instanceof String))
                || !(result.get("github") instanceof Map<?, ?> contents)) {
            throw WorkspaceFileStore.unavailable();
        }
        // A confirmed change has no stable identity to return. Only the exact signal revokes other tabs.
        if ("previewScopeChanged".equals(contents.get("kind"))) {
            throw contents.size() == 2 && Integer.valueOf(1).equals(contents.get("protocolVersion"))
                    ? new PreviewScopeChangedException(verified.scope(), true) : WorkspaceFileStore.unavailable();
        }
        if (!(contents.get("gitIdentity") instanceof String observed) || !observed.matches("[0-9a-f]{64}")) {
            throw WorkspaceFileStore.unavailable();
        }
        String key = verified.scope().gitIdentity();
        if (!key.equals(observed) || !key.equals(previewIdentity(verified.root(), verified.before()))
                || !verified.credential().equals(credentials.get())) {
            throw new PreviewScopeChangedException(verified.scope(), false);
        }
        try {
            requirePreviewScope(tenant, actor, verified.locator(), verified.before(), verified.root());
        } catch (ManagedAgentException error) {
            if ("workspace_file_scope_changed".equals(error.getCode())) {
                throw new PreviewScopeChangedException(verified.scope(), false);
            }
            throw error;
        }
        Map<String, Object> payload = mapper.convertValue(contents,
                mapper.getTypeFactory().constructMapType(LinkedHashMap.class, String.class, Object.class));
        payload.remove("gitIdentity");
        if (!verified.credential().equals(credentials.get())) {
            throw new PreviewScopeChangedException(verified.scope(), false);
        }
        return new PreviewResult(verified.scope(), payload);
    }

    private VerifiedLocal verifyLocal(String tenant, String actor, WorkspaceSelection selection, PreviewScope expected,
            Supplier<WorkspaceToken> credentials) {
        Locator locator = new Locator(null, selection.workspaceId(), selection.cwdRelative());
        Scope before = readPreviewScope(tenant, actor, locator);
        if (!"LOCAL".equals(before.kind())) {
            throw LocalWorkspaceFiles.unsupported();
        }
        var root = guard.fileRoot(before.binding());
        String key = previewIdentity(root, before);
        WorkspaceToken credential = credentials.get();
        if (credential == null || credential.token() == null || credential.token().isBlank()
                || credential.generation() == null || credential.generation().isBlank()) {
            throw WorkspaceFileStore.changed();
        }
        var scope = new PreviewScope(before.revision(), key, credential.generation());
        if (expected != null && !scope.equals(expected)) {
            throw WorkspaceFileStore.changed();
        }
        requirePreviewScope(tenant, actor, locator, before, root);
        return new VerifiedLocal(locator, before, root, credential, scope);
    }

    void requirePreviewScope(String tenant, String actor, Locator locator, Scope before, Map<String, String> root) {
        requireScope(readPreviewScope(tenant, actor, locator), before, root);
    }

    void requireListScope(String tenant, String actor, Locator locator, Scope before, Map<String, String> root) {
        requireScope(store.readScope(tenant, actor, locator, true), before, root);
    }

    private void requireScope(Scope current, Scope before, Map<String, String> root) {
        if (!before.revision().equals(current.revision()) || !root.equals(guard.fileRoot(current.binding()))) {
            throw WorkspaceFileStore.changed();
        }
        if (Thread.currentThread().isInterrupted()) {
            throw WorkspaceFileStore.unavailable();
        }
    }

    private Scope readPreviewScope(String tenant, String actor, Locator locator) {
        try {
            return store.readScope(tenant, actor, locator, true);
        } catch (ManagedAgentException error) {
            if ("workspace_file_unavailable".equals(error.getCode())) {
                throw new ManagedAgentException(409, "workspace_unavailable", error.getMessage());
            }
            throw error;
        }
    }

    String listIdentityKey(Map<String, String> root, Scope scope) {
        var result = probeGitHubIdentity(root, scope);
        if (result.size() == 1 && result.get("github") instanceof Map<?, ?> i && i.size() == 3
                && Integer.valueOf(1).equals(i.get("protocolVersion")) && "ok".equals(i.get("kind"))
                && i.get("key") instanceof String key && key.matches("[0-9a-f]{64}")) {
            return key;
        }
        throw WorkspaceFileStore.changed();
    }

    private String previewIdentity(Map<String, String> root, Scope scope) {
        if (!previewProbes.tryAcquire()) {
            throw new ManagedAgentException(503, "workspace_files_busy",
                    "GitHub identity probe is busy; try again.");
        }
        try {
            var result = probeGitHubIdentity(root, scope);
            if (result.get("github") instanceof Map<?, ?> identity && "ok".equals(identity.get("kind"))
                    && identity.get("key") instanceof String key && key.matches("[0-9a-f]{64}")) {
                return key;
            }
            throw WorkspaceFileStore.unavailable();
        } finally {
            previewProbes.release();
        }
    }

    private Map<String, Object> probeGitHubIdentity(Map<String, String> root, Scope scope) {
        try {
            return store.localGitHub(root, scope.binding(), null,
                    Map.of("protocolVersion", 1, "operation", "listIdentity"), null);
        } catch (RuntimeBrokerException failure) {
            // listIdentity reserves the retryable 503 for two different keys in a single probe.
            if (failure.getStatusCode() == 503 && failure.isRetryable()
                    && "workspace_github_unavailable".equals(failure.getCode())) {
                throw WorkspaceFileStore.changed();
            }
            throw failure;
        }
    }
}
