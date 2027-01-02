package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.config.ManagedWorkspaceGitConfiguration.JobStopVerifier;
import com.alibaba.qwen.code.managedagent.config.WorkspaceGitCloneJobs.Grant;
import com.alibaba.qwen.code.managedagent.config.runtime.RuntimeProviderRegistry;
import com.alibaba.qwen.code.managedagent.contracts.workspace.LocalGitCloneSupervisor;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceCreationStore;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitCloneChannel;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitJournal;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceStorageGuard;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import org.apache.commons.lang3.StringUtils;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.lang.Nullable;

import java.io.IOException;
import java.nio.file.Path;
import java.util.function.BooleanSupplier;

@Configuration(proxyBeanMethods = false)
public class ManagedGitCloneConfiguration {
    private static final Logger LOG = LoggerFactory.getLogger(ManagedGitCloneConfiguration.class);

    public interface CloneEgress {
        boolean githubOnly(String tenant, String actor, String version, Path socket, String identity);
    }

    public interface CloneCapacity {
        boolean hardLimit(Path creationRoot, long maxBytes);
    }

    @Bean
    @Nullable
    Grant workspaceGitCloneGrant(ManagedAgentSettings settings, @Nullable CloneEgress egress,
            @Nullable CloneCapacity capacity) {
        if (!(egress instanceof CloneAuthorization authorization) || capacity != authorization) {
            return null;
        }
        boolean ready = false;
        try {
            var broker = settings.getRuntimeBroker();
            if (!"Linux".equals(System.getProperty("os.name")) || !broker.isEnabled()
                    || !"local-process".equals(broker.getProvisioner())) {
                return null;
            }
            var selected = new RuntimeProviderRegistry().require(broker.getProvisioner());
            var candidate = selected instanceof LocalGitCloneSupervisor.Factory factory
                    ? grant(settings, authorization, authorization, factory) : null;
            ready = candidate != null && authorization.matches(candidate.supervisor());
            return ready ? candidate : null;
        } catch (IOException | RuntimeException | AssertionError | LinkageError unavailable) {
            LOG.warn("Clone grant disabled by configuration or isolation validation", unavailable);
            return null;
        } finally {
            if (!ready) {
                authorization.close();
            }
        }
    }

    @Nullable
    static Grant grant(ManagedAgentSettings settings, CloneEgress egress, CloneCapacity capacity,
            LocalGitCloneSupervisor.Factory factory) throws IOException {
        var broker = settings.getRuntimeBroker();
        var options = broker.getProviderOptions();
        String tenant = options.get("git-clone-tenant");
        String actor = options.get("git-clone-actor");
        String version = options.get("git-clone-version");
        String socket = options.get("git-clone-relay");
        String identity = options.get("git-clone-relay-id");
        String digest = options.get("git-clone-sha256");
        String limit = options.get("git-clone-max-bytes");
        String root = broker.getWorkspaceCreationRoot();
        if (StringUtils.isAnyBlank(tenant, actor, version, socket, identity, digest, limit, root)
                || !socket.startsWith("/") || !root.startsWith("/") || !identity.matches("[0-9]+:[0-9]+")
                || !digest.matches("[0-9a-f]{64}") || !limit.matches("[1-9][0-9]{0,17}")) {
            return null;
        }
        Path relay = Path.of(socket);
        Path creationRoot = Path.of(root);
        long bytes = Long.parseLong(limit);
        BooleanSupplier authorized = () -> egress.githubOnly(tenant, actor, version, relay, identity)
                && capacity.hardLimit(creationRoot, bytes);
        if (!authorized.getAsBoolean()) {
            return null;
        }
        return new Grant(tenant, actor, version, factory.createCloneSupervisor(settings), authorized);
    }

    @Bean
    @Nullable
    WorkspaceGitCloneChannel workspaceGitCloneChannel(@Nullable Grant grant, @Nullable WorkspaceCreationStore creation,
            @Nullable CloneAuthorization authorization) {
        if (grant != null && creation != null && creation.enabled() && grant.allows(grant.tenant(), grant.actor())) {
            return new WorkspaceGitCloneChannel(grant.supervisor(), grant.version());
        }
        if (authorization != null) {
            authorization.close();
        }
        return null;
    }

    @Nullable
    WorkspaceGitCloneChannel workspaceGitCloneChannel(@Nullable Grant grant, @Nullable WorkspaceCreationStore creation) {
        return workspaceGitCloneChannel(grant, creation, null);
    }

    @Bean
    @Nullable
    JobStopVerifier workspaceGitCloneStopVerifier(@Nullable WorkspaceGitCloneChannel channel) {
        return channel == null ? null : channel::verify;
    }

    @Bean
    @Nullable
    WorkspaceGitCloneJobs workspaceGitCloneJobs(@Nullable Grant grant, @Nullable WorkspaceCreationStore creation,
            WorkspaceStorageGuard guard, @Nullable WorkspaceGitCloneChannel channel, WorkspaceGitJournal journal) {
        return channel == null || grant == null || creation == null ? null
                : new WorkspaceGitCloneJobs(grant, creation, guard, channel, journal);
    }
}
