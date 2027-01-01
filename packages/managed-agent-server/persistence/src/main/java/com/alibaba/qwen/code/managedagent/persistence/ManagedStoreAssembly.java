package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.event.CommittedEventPublisher;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ExtensionPackages;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ActionParkingMetrics;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorktreeFiles;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessRules;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.lang3.StringUtils;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;

import java.time.Clock;
import java.time.Duration;
import java.util.List;
import java.util.Locale;

/**
 * The collaborator assembly of the Managed Agent facade: the construction
 * order and catalog validation ManagedAgentStore's autowired constructor ran
 * inline, moved verbatim so the facade stays under the class-size ratchet.
 * An ordinary immutable object — Spring wiring stays on the facade.
 */
final class ManagedStoreAssembly {
    private final JdbcTemplate jdbc;
    private final AgentStoreRows storeRows;
    private final AgentEventJournal eventJournal;
    private final AgentSessionQueries sessionQueries;
    private final AgentSessionContentSearch sessionContentSearch;
    private final AgentMessageProjection messageProjection;
    private final MessageHandoffReader messageHandoffReader;
    private final AgentSessionPolicies sessionPolicies;
    private final SessionModelChanges sessionModels;
    private final AgentSessionCommands sessionCommands;
    private final AgentLifecycleOperations lifecycleOperations;
    private final AgentSessionAdmissions sessionAdmissions;
    private final AgentTurnExecution turnExecution;
    private final AgentTurnHandOff turnHandOff;
    private final AgentTurnPhaseTimings turnPhaseTimings;
    private final AgentActionParking actionParking;
    private final AgentExecutionOperations executionOperations;
    private final JdbcTurnSettingsStore turnSettings;
    private final JdbcLocalDelivery localDelivery;
    private final TransactionTemplate defaultTx;

    ManagedStoreAssembly(JdbcTemplate jdbc, ObjectMapper objectMapper,
            Clock clock, CommittedEventPublisher eventPublisher,
            JdbcManagedWorkspaceRegistry workspaces, ManagedAgentSettings properties, HarnessRules harnessRules,
            WorktreeFiles worktreeFiles,
            JdbcManagedSessionSkills creationSkills,
            ExtensionPackages extensionPackages,
            JdbcWorkspaceLifecycleStore lifecycle, JdbcManagedAgentDefinitionStore definitions,
            JdbcSessionWorktreeStore sessionWorktrees,
            ManagedExtensionRecordReader configRecords, ManagedSessionModelConfigs modelConfigs,
            JdbcJournalPacks journalPacks, ManagedTracer tracer, ActionParkingMetrics actionParkingMetrics,
            PlatformTransactionManager transactionManager, ToolPublicationObjectStore objects) {
        this.jdbc = jdbc;
        String approvalMode =
                properties.getHarness().getApprovalMode().toLowerCase(Locale.ROOT);
        String agentRevision = properties.getAgentRevision();
        List<String> definitionToolProfiles = properties.getDefinitionToolProfiles();
        List<String> definitionModels = properties.getDefinitionModels();
        ManagedModelCatalogStore modelCatalog = modelConfigs != null
                ? modelConfigs.catalogStore()
                : new ManagedModelCatalogStore(jdbc, objectMapper, properties, clock);
        boolean workspaceFilesEnabled = properties.getHarness().isWorkspaceFilesEnabled();
        boolean workspaceShellEnabled = properties.getHarness().isWorkspaceShellEnabled();
        boolean workspaceChildAgentsEnabled = properties.admitsPublicChildAgents();
        boolean managedExtensionExecutionEnabled = properties.getExtensions().isEnabled() && properties.getManagedExtensions().isEnabled();
        long lifecycleHandoffMillis = properties.getSessionStore().getWriterLeaseDuration().toMillis();
        List<? extends ManagedAgentSettings.RuntimeBroker.WorkspaceMount> workspaceMounts = properties.getRuntimeBroker().getWorkspaceMounts();
        WorkspaceCreationRoots createdRoots = new WorkspaceCreationRoots(jdbc, properties);
        if (StringUtils.isBlank(agentRevision)
                || agentRevision.length() > 128) {
            throw new IllegalArgumentException(
                    "qwen.managed-agent.agent-revision must contain 1-128"
                            + " characters");
        }

        Duration deltaMaterializeDelay = properties.getEvents().getDeltaMaterializeDelay();
        long deltaMaterializeDelayMs = deltaMaterializeDelay == null
                ? 0L : Math.max(0L, deltaMaterializeDelay.toMillis());
        PlatformTransactionManager txManager = transactionManager != null
                ? transactionManager
                : (jdbc.getDataSource() != null ? new DataSourceTransactionManager(jdbc.getDataSource()) : null);
        TransactionTemplate projectionTx = null;
        if (txManager != null) {
            projectionTx = new TransactionTemplate(txManager);
            projectionTx.setIsolationLevel(TransactionDefinition.ISOLATION_READ_COMMITTED);
        }
        this.storeRows = new AgentStoreRows(harnessRules, jdbc, objectMapper, tracer, actionParkingMetrics);
        this.eventJournal = new AgentEventJournal(storeRows, jdbc, clock, eventPublisher, deltaMaterializeDelayMs);
        this.sessionQueries = new AgentSessionQueries(storeRows, worktreeFiles, jdbc, modelCatalog);
        this.sessionContentSearch = new AgentSessionContentSearch(storeRows, worktreeFiles, jdbc, objectMapper, clock, objects);
        this.messageProjection = new AgentMessageProjection(eventJournal, storeRows, jdbc, objectMapper, clock, objects, properties, projectionTx);
        this.messageHandoffReader = new MessageHandoffReader(eventJournal, storeRows, messageProjection, jdbc, objectMapper);
        this.sessionPolicies = new AgentSessionPolicies(eventJournal, sessionQueries, storeRows, worktreeFiles, harnessRules, configRecords, jdbc, objectMapper, clock, approvalMode, workspaces, agentRevision, definitionToolProfiles, definitionModels, definitions, creationSkills, workspaceFilesEnabled, workspaceShellEnabled);
        this.sessionModels = new SessionModelChanges(sessionPolicies, eventJournal, storeRows, jdbc, clock, workspaces, modelCatalog, workspaceFilesEnabled);
        this.sessionCommands = new AgentSessionCommands(eventJournal, sessionPolicies, storeRows, worktreeFiles, jdbc, clock, workspaces, modelCatalog, workspaceFilesEnabled, workspaceShellEnabled);
        this.lifecycleOperations = new AgentLifecycleOperations(eventJournal, sessionCommands, sessionPolicies, sessionQueries, storeRows, jdbc, lifecycle, objectMapper, clock, workspaces, workspaceFilesEnabled, lifecycleHandoffMillis);
        this.localDelivery = new JdbcLocalDelivery(jdbc, sessionWorktrees, worktreeFiles, properties, objects);
        this.sessionAdmissions = new AgentSessionAdmissions(eventJournal, sessionCommands, sessionPolicies, storeRows, configRecords, jdbc, clock, approvalMode, workspaces, agentRevision, modelCatalog, definitions, creationSkills, sessionWorktrees, extensionPackages, workspaceFilesEnabled, workspaceShellEnabled, workspaceChildAgentsEnabled, managedExtensionExecutionEnabled, workspaceMounts, createdRoots, modelConfigs,
                properties.getRuntimeBroker().privateRootfs() != null);
        TransactionTemplate defaultTx = txManager == null ? null : new TransactionTemplate(txManager);
        this.defaultTx = defaultTx;
        this.turnExecution = new AgentTurnExecution(eventJournal, messageProjection, sessionCommands, storeRows, jdbc, objectMapper, clock, journalPacks,
                properties.getDispatch().getLeaseDuration(), defaultTx, localDelivery);
        this.turnHandOff = new AgentTurnHandOff(turnExecution, eventJournal, storeRows, jdbc, clock);
        this.turnSettings = new JdbcTurnSettingsStore(
                new JdbcShellEnvironmentStore(jdbc, objectMapper, clock, workspaces, properties),
                new JdbcHostInstructionsStore(jdbc, objectMapper, clock, workspaces, properties),
                new JdbcDisabledSkillsStore(jdbc, objectMapper, clock, workspaces, properties),
                new JdbcWakeModelStore(jdbc, clock, modelCatalog));
        boolean phaseTimingsPersistenceEnabled = properties.getDiagnostics() == null
                || properties.getDiagnostics().isPhaseTimingsPersistenceEnabled();
        this.turnPhaseTimings = new AgentTurnPhaseTimings(jdbc, phaseTimingsPersistenceEnabled);
        this.actionParking = new AgentActionParking(storeRows, jdbc, clock);
        this.executionOperations = new AgentExecutionOperations(eventJournal, lifecycleOperations, sessionPolicies, sessionQueries, storeRows, worktreeFiles, jdbc, clock, workspaces, workspaceFilesEnabled, journalPacks, defaultTx);
    }

    AgentStoreRows storeRows() {
        return storeRows;
    }

    AgentEventJournal eventJournal() {
        return eventJournal;
    }

    AgentSessionQueries sessionQueries() {
        return sessionQueries;
    }

    AgentSessionContentSearch sessionContentSearch() {
        return sessionContentSearch;
    }

    AgentMessageProjection messageProjection() {
        return messageProjection;
    }

    MessageHandoffReader messageHandoffReader() {
        return messageHandoffReader;
    }

    AgentSessionPolicies sessionPolicies() {
        return sessionPolicies;
    }

    SessionModelChanges sessionModels() {
        return sessionModels;
    }

    AgentSessionCommands sessionCommands() {
        return sessionCommands;
    }

    AgentLifecycleOperations lifecycleOperations() {
        return lifecycleOperations;
    }

    AgentSessionAdmissions sessionAdmissions() {
        return sessionAdmissions;
    }

    AgentTurnExecution turnExecution() {
        return turnExecution;
    }

    AgentTurnHandOff turnHandOff() {
        return turnHandOff;
    }

    AgentTurnPhaseTimings turnPhaseTimings() {
        return turnPhaseTimings;
    }

    AgentActionParking actionParking() {
        return actionParking;
    }

    AgentExecutionOperations executionOperations() {
        return executionOperations;
    }

    JdbcTurnSettingsStore turnSettings() {
        return turnSettings;
    }

    JdbcLocalDelivery localDelivery() {
        return localDelivery;
    }

    TransactionTemplate defaultTx() {
        return defaultTx;
    }

    JdbcTemplate jdbc() {
        return jdbc;
    }
}
