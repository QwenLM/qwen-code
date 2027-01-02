package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.config.ManagedWorkspaceGitConfiguration.StopVerifier;
import com.alibaba.qwen.code.managedagent.config.ManagedWorkspaceGitConfiguration.Supervisor;
import com.alibaba.qwen.code.managedagent.config.runtime.RuntimeProviderRegistry;
import com.alibaba.qwen.code.managedagent.contracts.workspace.LocalGitSupervisor;
import com.alibaba.qwen.code.managedagent.contracts.workspace.StorageIdentityReader;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceFileStore.Locator;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitLocalRunner;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitWitness;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import org.apache.commons.codec.digest.DigestUtils;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.lang.Nullable;

import java.io.IOException;
import java.util.List;
import java.util.Map;
import java.util.Set;

@Configuration(proxyBeanMethods = false)
public class ManagedLocalGitConfiguration {
    private static final Logger LOG = LoggerFactory.getLogger(ManagedLocalGitConfiguration.class);

    record Scope(String context, String physical, String actor, Set<String> operations) implements Supervisor {
        static Scope from(Map<String, String> options) {
            String context = option(options, "git-index-context");
            String physical = option(options, "git-index-physical");
            String actor = option(options, "git-index-actor");
            String[] requested = option(options, "git-index-operations").split(",", -1);
            var operations = Set.copyOf(List.of(requested));
            if (operations.size() != requested.length || !context.matches("sha256:[0-9a-f]{64}") || !physical.matches("[0-9a-f]{64}") || actor.isBlank()
                    || !operations.contains("preview") || !WorkspaceGitService.OPERATIONS.containsAll(operations)
                    || !operations.contains("refs") && operations.stream().anyMatch(WorkspaceGitLocalRunner::usesRefs)) {
                return null;
            }
            return new Scope(context, physical, actor, operations);
        }

        @Override
        public boolean exclusive(ContextBinding binding, String physicalId) {
            return context.equals(binding.getContextDigest()) && physical.equals(DigestUtils.sha256Hex(physicalId));
        }

        @Override
        public int authorizedIndexVersion(ContextBinding binding, String physicalId, String caller, Locator locator, String operation) {
            return exclusive(binding, physicalId) && actor.equals(caller) && operations.contains(operation)
                    && locator.sessionId() == null && binding.getWorkspaceId().equals(locator.workspaceId())
                    && binding.getCwdRelative().equals(locator.cwdRelative()) ? 1 : 0;
        }
    }

    private static String option(@Nullable Map<String, String> options, String key) {
        String value = options == null ? null : options.get(key);
        return value == null ? "" : value;
    }

    @Bean
    @Nullable
    WorkspaceGitWitness workspaceGitWitness(ManagedAgentSettings settings) {
        var broker = settings.getRuntimeBroker();
        if (!"Linux".equals(System.getProperty("os.name")) || !broker.isEnabled()
                || !"local-process".equals(broker.getProvisioner()) || broker.privateRootfs() == null) {
            return null;
        }
        Scope scope = Scope.from(broker.getProviderOptions());
        if (scope == null) {
            return null;
        }
        try {
            var selected = new RuntimeProviderRegistry().require(broker.getProvisioner());
            if (!(selected instanceof LocalGitSupervisor.Factory factory)) {
                return null;
            }
            return createWitness(scope, factory.createGitSupervisor(settings));
        } catch (IOException | RuntimeException unavailable) {
            LOG.warn("LOCAL Git witness disabled by configuration or isolation validation");
            return null;
        }
    }

    @Nullable
    WorkspaceGitWitness createWitness(Scope scope, LocalGitSupervisor supervisor) {
        try {
            WorkspaceGitLocalRunner.requireCapabilities(supervisor.capabilities(),
                    scope.operations().contains("refs"), scope.operations().contains("switchBranch"));
            return new WorkspaceGitWitness(supervisor);
        } catch (RuntimeException unavailable) {
            LOG.warn("LOCAL Git witness disabled by configuration or isolation validation");
            return null;
        }
    }

    @Bean
    @Nullable
    Supervisor workspaceGitSupervisor(@Nullable WorkspaceGitWitness witness, ManagedAgentSettings settings) {
        return witness == null ? null : Scope.from(settings.getRuntimeBroker().getProviderOptions());
    }

    @Bean
    @Nullable
    StopVerifier workspaceGitStopVerifier(@Nullable WorkspaceGitWitness witness) {
        return witness == null ? null : witness::verify;
    }

    @Bean
    @Nullable
    WorkspaceGitLocalRunner workspaceGitRunner(@Nullable WorkspaceGitWitness witness, StorageIdentityReader identities) {
        return witness == null ? null : new WorkspaceGitLocalRunner(witness, identities);
    }
}
