package com.alibaba.qwen.code.managedagent.repository;

import java.util.function.Supplier;

/** Encrypted workspace GitHub credential resolution and storage. */
public interface WorkspaceGitHubCredentialStore {
    enum Source {
        WORKSPACE,
        CHANNEL,
        LOCAL_GH,
        NONE;

        public String wireName() {
            return switch (this) {
                case WORKSPACE -> "workspace";
                case CHANNEL -> "channel";
                case LOCAL_GH -> "local_gh";
                case NONE -> "none";
            };
        }
    }

    record CredentialStatus(
            boolean configured,
            Source source,
            String host,
            boolean localGhFallbackEnabled) {
    }

    record ResolvedCredential(
            Source source,
            String token,
            String host) {
        public boolean isLocalGh() {
            return source == Source.LOCAL_GH;
        }

        public boolean isToken() {
            return source == Source.WORKSPACE || source == Source.CHANNEL;
        }
    }

    record WorkspaceToken(String token, String generation) {
        @Override
        public String toString() {
            return "WorkspaceToken[redacted]";
        }
    }

    WorkspaceToken workspaceToken(String tenantId, String workspaceId);

    CredentialStatus status(String tenantId, String workspaceId, boolean localGithubAuthEnabled);

    ResolvedCredential resolve(String tenantId, String workspaceId, boolean localGithubAuthEnabled);

    CredentialStatus setWorkspaceCredential(String tenantId, String workspaceId,
            String token, String host, boolean localGithubAuthEnabled);

    CredentialStatus clearWorkspaceCredential(String tenantId, String workspaceId,
            boolean localGithubAuthEnabled);

    default void validateChannelCredential(String token, String host) {
    }

    default <T> T runInTransaction(Supplier<T> action) {
        return action.get();
    }

    default void syncChannelCredential(String tenantId, String workspaceId, String channelId,
            long accountGeneration, String token, String host) {
        setChannelCredential(tenantId, workspaceId, channelId, accountGeneration, token, host);
    }

    void setChannelCredential(String tenantId, String workspaceId, String channelId,
            long accountGeneration, String token, String host);
}
