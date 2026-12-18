package com.alibaba.qwen.code.managedagent.catalog;

import com.alibaba.qwen.code.managedagent.contracts.definitions.ManagedAgentDefinitionPreparation;
import com.alibaba.qwen.code.managedagent.contracts.definitions.ManagedAgentDefinitionPreparation.Command;
import com.alibaba.qwen.code.managedagent.model.ApiModels.AgentDefinition;
import com.alibaba.qwen.code.managedagent.model.ApiModels.AgentDefinitionRequest;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.persistence.IsolatedManagedSchemaMySqlTestDatabase;
import com.alibaba.qwen.code.managedagent.persistence.JdbcDefinitionPreparationStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedAgentDefinitionStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.managedagent.repository.ManagedDefinitionPreparationStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceAccess;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.NullSource;
import org.junit.jupiter.params.provider.ValueSource;

import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class ManagedDefinitionPreparationMySqlIT {
    @ParameterizedTest
    @NullSource
    @ValueSource(strings = "default")
    void concurrentPreparationConvergesOnOneNativeDefinition(String approvalMode) throws Exception {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            ManagedSchema.initialize(database.source());
            var jdbc = new ManagedSchemaJdbcTemplate(database.source());
            var json = new ObjectMapper();
            var digests = new RequestDigests();
            var definitions = transactionalDefinitions(database.source(), jdbc, digests, json);
            var request = new AgentDefinitionRequest(
                    Map.of("id", "qwen-test"),
                    "Review.",
                    List.of(Map.of("type", "hosted_profile", "profile", "hosted-workspace-files/1")),
                    null,
                    null,
                    null,
                    approvalMode == null ? Map.of() : Map.of("approval_mode", approvalMode),
                    null,
                    null);
            var workspaces = mock(ManagedWorkspaceRegistry.class);
            when(workspaces.accessOf("tenant", "actor", "workspace")).thenReturn(WorkspaceAccess.OPERATOR);
            var store = new JdbcDefinitionPreparationStore(jdbc, json);
            var racing = new RacingStore(store);
            var service = new ManagedDefinitionPreparationService(definitions, racing, workspaces, digests, json);
            var command = new Command("tenant", "actor", "workspace", "workspace", "prepare-1",
                    request, Instant.now().plusSeconds(30));
            try (var executor = Executors.newFixedThreadPool(2)) {
                var first = executor.submit(() -> service.prepare(command));
                var second = executor.submit(() -> service.prepare(command));

                assertThat(first.get(30, TimeUnit.SECONDS).definition())
                        .isEqualTo(second.get(30, TimeUnit.SECONDS).definition());
                assertThat(serviceReplay(definitions, store, workspaces, digests, json, command).definition())
                        .isEqualTo(first.get().definition());
            } finally {
                assertThat(jdbc.queryForObject("SELECT VERSION()", String.class)).startsWith("8.4.");
            }

            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_agent_definition", Integer.class)).isOne();
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt"
                    + " WHERE namespace = 'SOURCE_DEFINITION_PREPARATION'", Integer.class)).isOne();
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt"
                    + " WHERE namespace = 'AGENT_DEFINITION'", Integer.class)).isOne();
            var definition = json.readTree(jdbc.queryForObject("SELECT definition_json FROM ma_agent_definition", String.class));
            assertThat(definition.at("/permission_policy/approval_mode").textValue()).isEqualTo(approvalMode);
            assertThat(definition.at("/permission_policy/approval_mode").isMissingNode()).isEqualTo(approvalMode == null);
        }
    }

    private static ManagedAgentDefinitionService transactionalDefinitions(javax.sql.DataSource dataSource,
            ManagedSchemaJdbcTemplate jdbc, RequestDigests digests, ObjectMapper json) {
        var definitionStore = new JdbcManagedAgentDefinitionStore(jdbc, digests);
        var proxy = new org.springframework.transaction.interceptor.TransactionProxyFactoryBean();
        proxy.setTarget(definitionStore);
        proxy.setProxyTargetClass(true);
        proxy.setTransactionAttributeSource(new org.springframework.transaction.annotation.AnnotationTransactionAttributeSource());
        proxy.setTransactionManager(new org.springframework.jdbc.datasource.DataSourceTransactionManager(dataSource));
        proxy.afterPropertiesSet();
        return new ManagedAgentDefinitionService((JdbcManagedAgentDefinitionStore) proxy.getObject(), digests, json);
    }

    private static ManagedAgentDefinitionPreparation.PrepareReceipt serviceReplay(
            ManagedAgentDefinitionService definitions, ManagedDefinitionPreparationStore store,
            ManagedWorkspaceRegistry workspaces, RequestDigests digests,
            ObjectMapper json, Command command) {
        return new ManagedDefinitionPreparationService(definitions, store, workspaces, digests, json)
                .prepare(command);
    }

    private static final class RacingStore implements ManagedDefinitionPreparationStore {
        private final ManagedDefinitionPreparationStore delegate;
        private final CyclicBarrier admitted = new CyclicBarrier(2);

        private RacingStore(ManagedDefinitionPreparationStore delegate) {
            this.delegate = delegate;
        }

        @Override
        public Preparation begin(String tenantId, String scopeId, String operationKey,
                String requestDigest, byte[] actorKey, long now) {
            var result = delegate.begin(tenantId, scopeId, operationKey, requestDigest, actorKey, now);
            try {
                admitted.await(10, TimeUnit.SECONDS);
            } catch (Exception error) {
                throw new IllegalStateException(error);
            }
            return result;
        }

        @Override
        public void complete(String tenantId, String scopeId, String operationKey,
                AgentDefinition definition, String resultJson, long now) {
            delegate.complete(tenantId, scopeId, operationKey, definition, resultJson, now);
        }

        @Override
        public Optional<Preparation> find(String tenantId, String scopeId, String operationKey,
                String requestDigest) {
            return delegate.find(tenantId, scopeId, operationKey, requestDigest);
        }
    }
}
