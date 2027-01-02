package com.alibaba.qwen.code.managedagent.workspace;

import com.alibaba.qwen.code.managedagent.contracts.workspace.ExternalWorkspaceFiles;
import com.alibaba.qwen.code.managedagent.contracts.workspace.ExternalWorkspaceGit;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalRuntimeClient;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalStorageRegistry.RegisteredExternalStorage;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

public final class ExternalWorkspaceGitService implements ExternalWorkspaceGit, ExternalWorkspaceFiles, AutoCloseable {
    private static final Duration DEFAULT_TIMEOUT = Duration.ofSeconds(30);
    private final ExternalRuntimeClient client;
    private final ManagedAgentSettings properties;
    private final boolean ownsClient;

    public ExternalWorkspaceGitService(ExternalRuntimeClient client, ManagedAgentSettings properties,
            boolean ownsClient) {
        this.client = Objects.requireNonNull(client, "client");
        this.properties = Objects.requireNonNull(properties, "properties");
        this.ownsClient = ownsClient;
    }

    @Override
    public Map<String, Object> git(ContextBinding binding, RegisteredExternalStorage storage,
            Map<String, Object> git) {
        return exchange(binding, storage, "git", git);
    }

    @Override
    public Map<String, Object> readFiles(ContextBinding binding, RegisteredExternalStorage storage,
            Map<String, Object> files) {
        return exchange(binding, storage, "files", files);
    }

    private Map<String, Object> exchange(ContextBinding binding, RegisteredExternalStorage storage,
            String kind, Map<String, Object> payload) {
        if (TransactionSynchronizationManager.isActualTransactionActive()) {
            throw new IllegalStateException("External Workspace reads must run outside SQL transactions");
        }
        if (binding == null || storage == null || payload == null) {
            throw new RuntimeBrokerException(400, "invalid_request",
                    "Invalid external Workspace read request.", false);
        }
        boolean files = "files".equals(kind);
        Map<String, Object> scope = new LinkedHashMap<>();
        if (files) {
            scope.put("actorId", storage.privateOwnerActorId());
        }
        scope.put("tenantId", binding.getTenantId());
        scope.put("workspaceId", binding.getWorkspaceId());
        scope.put("cwdRelative", binding.getCwdRelative());

        Map<String, Object> storagePayload = new LinkedHashMap<>();
        storagePayload.put("providerId", storage.providerId());
        storagePayload.put("physicalKey", storage.physicalKey());
        storagePayload.put("registrationRevision", storage.registrationRevision());
        storagePayload.put("mountRoot", storage.mountRoot());

        Map<String, Object> request = new LinkedHashMap<>();
        request.put("protocolVersion", 1);
        request.put("scope", scope);
        request.put("storage", storagePayload);
        request.put(kind, payload);

        Duration configuredTimeout = properties.getRuntimeBroker().getExternalRequestTimeout();
        long timeoutMillis = configuredTimeout != null && !configuredTimeout.isNegative() && !configuredTimeout.isZero()
                ? configuredTimeout.toMillis()
                : DEFAULT_TIMEOUT.toMillis();
        var future = (files ? client.workspaceFiles(request) : client.workspaceGit(request)).toCompletableFuture();
        try {
            return future.get(timeoutMillis, TimeUnit.MILLISECONDS);
        } catch (InterruptedException interrupted) {
            future.cancel(true);
            Thread.currentThread().interrupt();
            throw new RuntimeBrokerException(503, "runtime_external_provider_failed",
                    "External Workspace read request was interrupted.", true);
        } catch (TimeoutException timeout) {
            future.cancel(true);
            throw new RuntimeBrokerException(504, "runtime_external_provider_failed",
                    "External Workspace read request timed out.", true);
        } catch (ExecutionException failure) {
            Throwable cause = failure.getCause();
            if (cause instanceof RuntimeBrokerException brokerError) {
                throw brokerError;
            }
            if (cause instanceof ManagedAgentException managedError) {
                throw managedError;
            }
            throw new RuntimeBrokerException(502, "runtime_external_provider_failed",
                    "External Workspace read request failed.", true);
        }
    }

    @Override
    public void close() throws Exception {
        if (ownsClient && client instanceof AutoCloseable closeable) {
            closeable.close();
        }
    }
}
