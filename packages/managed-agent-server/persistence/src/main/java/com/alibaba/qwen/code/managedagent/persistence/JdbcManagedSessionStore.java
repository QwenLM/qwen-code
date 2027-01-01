package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.event.JournalEventTransport;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AcquireWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.BlockRecoveryRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitReceipt;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitTransactionRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.PublishToolResultRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.RecoveryStateReceipt;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.RenewWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.RestoreHead;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.SealReceipt;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.SealWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.StoredResource;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.ToolResultResourceRef;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.TransactionPage;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.WriterGrant;
import com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionQueryStore;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessRules;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionStore;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.fasterxml.jackson.databind.JsonNode;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.lang.Nullable;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.support.TransactionCallback;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.util.List;
import java.util.Map;
import java.util.function.Supplier;

@Repository
@Qualifier("managedAgentTransactionManager")
public class JdbcManagedSessionStore
        implements ManagedSessionStore {
    private final JournalStoreRows storeRows;
    private final JournalFencing fencing;
    private final JdbcTemplate jdbc;
    private final ToolPublicationObjectStore publicationObjects;
    private JournalHistoryQueries historyQueries;
    private final JournalLifecycleAuthorization lifecycleAuthorization;
    private final JournalResourceReads resourceReads;
    private final JournalResourceWrites resourceWrites;
    private final JournalWriterLifecycle writerLifecycle;
    private final JournalCommit commits;
    private final JdbcJournalPacks journalPacks;
    private final TransactionTemplate writerTransactions;
    private final TransactionTemplate commitTransactions;

    public JdbcManagedSessionStore(JdbcTemplate jdbc) {
        this(jdbc, new JdbcManagedExtensionRecordStore(jdbc));
    }

    public JdbcManagedSessionStore(JdbcTemplate jdbc, JdbcManagedExtensionRecordStore extensionRecords) {
        this(jdbc, extensionRecords, null);
    }

    public JdbcManagedSessionStore(JdbcTemplate jdbc, JdbcManagedExtensionRecordStore extensionRecords,
            JdbcManagedActionStore actions) {
        this(jdbc, extensionRecords, actions, null,
                null, null, null, null, null, WriterCredentialPolicy.unbound(), null);
    }

    public JdbcManagedSessionStore(JdbcTemplate jdbc,
            JdbcManagedExtensionRecordStore extensionRecords, JdbcManagedActionStore actions,
            HarnessRules harnessRules,
            JdbcWorkspaceExecutionStore lifecycleExecution,
            SessionQueryStore lifecycleSessions,
            ToolPublicationObjectStore publicationObjects,
            JdbcManagedToolResultStore toolResults,
            JournalEventTransport journalEventTransport,
            WriterCredentialPolicy credentials,
            ManagedAgentSettings sessionResourceSettings) {
        this(jdbc, extensionRecords, actions, harnessRules, lifecycleExecution, lifecycleSessions,
                publicationObjects, toolResults, journalEventTransport, credentials, sessionResourceSettings, null);
    }

    @Autowired
    public JdbcManagedSessionStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            JdbcManagedExtensionRecordStore extensionRecords, JdbcManagedActionStore actions,
            HarnessRules harnessRules,
            @Nullable JdbcWorkspaceExecutionStore lifecycleExecution,
            @Nullable SessionQueryStore lifecycleSessions,
            @Nullable ToolPublicationObjectStore publicationObjects,
            @Nullable JdbcManagedToolResultStore toolResults,
            @Nullable JournalEventTransport journalEventTransport,
            WriterCredentialPolicy credentials,
            @Nullable ManagedAgentSettings sessionResourceSettings,
            @Qualifier("managedAgentTransactionManager") @Nullable PlatformTransactionManager transactionManager) {
        if (lifecycleExecution == null || lifecycleSessions == null) {
            lifecycleExecution = null;
            lifecycleSessions = null;
        }
        PlatformTransactionManager manager = transactionManager != null
                ? transactionManager : new DataSourceTransactionManager(jdbc.getDataSource());
        this.writerTransactions = new TransactionTemplate(manager);
        this.writerTransactions.setIsolationLevel(TransactionDefinition.ISOLATION_READ_COMMITTED);
        this.writerTransactions.setTimeout(30);
        this.commitTransactions = new TransactionTemplate(manager);
        this.commitTransactions.setIsolationLevel(TransactionDefinition.ISOLATION_READ_COMMITTED);
        if (publicationObjects != null && extensionRecords != null) {
            extensionRecords.setObjectStore(publicationObjects);
        }
        ToolPublicationRetentionStore outputRetention = new ToolPublicationRetentionStore(jdbc, manager);
        this.journalPacks = sessionResourceSettings == null ? null
                : new JdbcJournalPacks(jdbc, publicationObjects, sessionResourceSettings);
        this.storeRows = new JournalStoreRows(jdbc, publicationObjects);
        this.jdbc = jdbc;
        this.publicationObjects = publicationObjects;
        this.fencing = new JournalFencing(storeRows, jdbc, credentials);
        this.historyQueries = new JournalHistoryQueries(fencing, storeRows, jdbc, journalPacks);
        this.lifecycleAuthorization = new JournalLifecycleAuthorization(fencing, storeRows, harnessRules, jdbc, extensionRecords, lifecycleExecution, lifecycleSessions);
        this.resourceReads = new JournalResourceReads(fencing, storeRows, jdbc, publicationObjects, outputRetention);
        this.resourceWrites = new JournalResourceWrites(fencing, storeRows, jdbc, sessionResourceSettings);
        this.writerLifecycle = new JournalWriterLifecycle(fencing, storeRows, jdbc, credentials, extensionRecords);
        this.commits = new JournalCommit(fencing, lifecycleAuthorization, resourceWrites, storeRows, jdbc, toolResults, journalEventTransport, extensionRecords, actions);
    }

    static final int GUARD_ACQUIRE_TIMEOUT_SECONDS = JournalFencing.GUARD_ACQUIRE_TIMEOUT_SECONDS;

    @Transactional
    public void authorizeLifecycle(String tenantId, String sessionId, String writerToken,
            ManagedSessionStoreModels.AuthorizeLifecycleRequest request,
            RuntimeLifecycleAuthority authority) {
        lifecycleAuthorization.authorizeLifecycle(tenantId, sessionId, writerToken, request, authority);
    }

    static <T> T skipContended(
            TransactionTemplate transactions,
            TransactionCallback<T> body) {
        return JournalFencing.skipContended(transactions, body);
    }

    static void lockBounded(Runnable lock) {
        JournalFencing.lockBounded(lock);
    }

    static <T> T lockBoundedResult(Supplier<T> lock) {
        return JournalFencing.lockBoundedResult(lock);
    }

    static <T> T namedRootDeadlock(Supplier<T> lock) {
        return JournalFencing.namedRootDeadlock(lock);
    }

    @Transactional
    public void authorizeOrdinary(String tenantId, String sessionId, String writerToken,
            ManagedSessionStoreModels.AuthorizeLifecycleRequest request) {
        lifecycleAuthorization.authorizeOrdinary(tenantId, sessionId, writerToken, request);
    }

    @Transactional
    public void authorizeResourceWrite(String tenantId, String sessionId, String writerToken,
            ManagedSessionStoreModels.AuthorizeLifecycleRequest request,
            @Nullable RuntimeLifecycleAuthority authority) {
        lifecycleAuthorization.authorizeResourceWrite(tenantId, sessionId, writerToken, request, authority);
    }

    @Override
    public void authorizeOrdinaryReadOnly(String tenantId, String sessionId, String writerToken,
            ManagedSessionStoreModels.AuthorizeLifecycleRequest request) {
        lifecycleAuthorization.authorizeOrdinaryReadOnly(tenantId, sessionId, writerToken, request);
    }

    public boolean ordinaryClaimFindsNothing(String tenantId, String sessionId, String writerToken,
            ManagedSessionStoreModels.AuthorizeLifecycleRequest request) {
        return lifecycleAuthorization.ordinaryClaimFindsNothing(tenantId, sessionId, writerToken, request);
    }

    @Transactional
    public String authorizeOrdinaryStatus(String tenantId, String sessionId, String writerToken,
            ManagedSessionStoreModels.AuthorizeLifecycleRequest request) {
        return lifecycleAuthorization.authorizeOrdinary(tenantId, sessionId, writerToken, request);
    }

    /**
     * The Session's creator actor, for the internal writer-binding routes that
     * have no user principal: the automation mutations act as the creator.
     * Empty when the Session has no creator key.
     */
    public String creatorActor(String tenantId, String sessionId) {
        return storeRows.creatorActor(tenantId, sessionId);
    }

    public Map<String, Object> approvalSelection(String tenantId, String sessionId, String writerToken,
            ManagedSessionStoreModels.AuthorizeLifecycleRequest request) {
        return lifecycleAuthorization.approvalSelection(tenantId, sessionId, writerToken, request);
    }

    boolean usesDataSource(DataSource source) {
        return storeRows.usesDataSource(source);
    }

    JdbcJournalPacks journalPacks() {
        return journalPacks;
    }

    record PublicationWriter(long now, long leaseUntil, long journalRevision,
            long committedSequence, long activationEpoch, String checkpointId, String recoveryStatus,
            String activationId, String activationPhase, Long activationEventEpoch,
            Long activationExpiresAt, Long activationHeadRevision) {
    }

    RestoreHead lockSnapshotWriter(String tenant, String session, String token,
            ManagedNativeJournalSnapshots.PublishRequest request) {
        return writerLifecycle.lockSnapshotWriter(tenant, session, token, request);
    }

    void requireCredential(String tenant, String workspace, String session, String token) {
        JournalStoreRows.validateScope(tenant, workspace, session);
        fencing.requireCredential(tenant, workspace, session, token);
    }

    RestoreHead lockRecoveryImageWriter(String tenant, String workspace, String session, String writer,
            long generation, String token) {
        return writerLifecycle.lockRecoveryImageWriter(tenant, workspace, session, writer, generation, token);
    }

    PublicationWriter lockPublicationWriter(String tenant, String workspace,
            String session, String writer, long generation, String token) {
        return writerLifecycle.lockPublicationWriter(tenant, workspace, session, writer, generation, token);
    }

    /**
     * As above; {@code placement} and {@code publicationGuard} false skip those tenant guards, for a lane
     * that did not take them before the Session root (ordinary publication lanes).
     */
    PublicationWriter lockPublicationWriter(String tenant, String workspace, String session, String writer,
            long generation, String token, boolean placement, boolean publicationGuard) {
        return writerLifecycle.lockPublicationWriter(tenant, workspace, session, writer, generation, token,
                placement, publicationGuard);
    }

    @Transactional(propagation = Propagation.NOT_SUPPORTED)
    public WriterGrant acquireWriter(String tenantId, String sessionId,
            String writerToken, AcquireWriterRequest request) {
        return acquireWriter(tenantId, sessionId, writerToken, request, null);
    }

    @Transactional(propagation = Propagation.NOT_SUPPORTED)
    public WriterGrant acquireWriter(String tenantId, String sessionId, String writerToken,
            AcquireWriterRequest request, RuntimeLifecycleAuthority authority) {
        JournalStoreRows.validateScope(tenantId, request.workspaceId(), sessionId);
        fencing.requireCredential(tenantId, request.workspaceId(), sessionId, writerToken);
        for (;;) {
            WriterGrant grant = writerTransactions.execute(status -> writerLifecycle.acquireWriter(tenantId, sessionId, writerToken, request, authority));
            if (grant != null) {
                return grant;
            }
        }
    }

    @Transactional
    public WriterGrant renewWriter(String tenantId, String sessionId,
            String writerToken, RenewWriterRequest request) {
        return writerLifecycle.renewWriter(tenantId, sessionId, writerToken, request, null);
    }

    @Transactional
    public WriterGrant renewWriter(String tenantId, String sessionId, String writerToken,
            RenewWriterRequest request, RuntimeLifecycleAuthority authority) {
        return writerLifecycle.renewWriter(tenantId, sessionId, writerToken, request, authority);
    }

    @Transactional
    public SealReceipt sealWriter(String tenantId, String sessionId,
            String writerToken, SealWriterRequest request) {
        return writerLifecycle.sealWriter(tenantId, sessionId, writerToken, request, null);
    }

    @Transactional
    public SealReceipt sealWriter(String tenantId, String sessionId, String writerToken,
            SealWriterRequest request, RuntimeLifecycleAuthority authority) {
        return writerLifecycle.sealWriter(tenantId, sessionId, writerToken, request, authority);
    }

    @Transactional
    public void quiesceOwnership(String tenant, String session, String token,
            ManagedSessionStoreModels.QuiesceOwnershipRequest request) {
        writerLifecycle.quiesceOwnership(tenant, session, token, request);
    }

    @Transactional
    public JsonNode releaseOwnership(String tenantId, String sessionId, String writerToken,
            ManagedSessionStoreModels.ReleaseOwnershipRequest request) {
        return writerLifecycle.releaseOwnership(tenantId, sessionId, writerToken, request);
    }

    @Transactional
    public RecoveryStateReceipt blockRecovery(String tenantId,
            String sessionId, String writerToken,
            BlockRecoveryRequest request) {
        return writerLifecycle.blockRecovery(tenantId, sessionId, writerToken, request);
    }

    // Each commit locks its Session root and head rows first, serializing writes
    // for that Session while READ COMMITTED drops InnoDB gap locks across
    // adjacent Sessions on ma_resource, ma_resource_ref, ma_session_record and
    // ma_user_message (#18793). External diagnostic message bodies are prefetched
    // before entering the commit transaction so OSS I/O never runs under the
    // Session lock.
    public CommitReceipt commit(String tenantId, String sessionId,
            String writerToken, CommitTransactionRequest request) {
        return commit(tenantId, sessionId, writerToken, request, null);
    }

    public CommitReceipt commit(String tenantId, String sessionId, String writerToken,
            CommitTransactionRequest request, RuntimeLifecycleAuthority authority) {
        requireCredential(tenantId, request.workspaceId(), sessionId, writerToken);
        Map<String, byte[]> externalBodies = prefetchDiagnosticMessages(tenantId, sessionId, request);
        return commitTransactions.execute(status -> commits.commit(
                tenantId, sessionId, writerToken, request, authority, externalBodies));
    }

    public List<CommitReceipt> commitBatch(String tenantId, String sessionId, String writerToken,
            List<CommitTransactionRequest> requests) {
        if (requests == null || requests.isEmpty()) {
            throw JournalStoreRows.invalid("A commit batch requires at least one transaction.");
        }
        for (CommitTransactionRequest request : requests) {
            if (request == null) {
                throw JournalStoreRows.invalid("A commit batch entry must not be null.");
            }
            requireCredential(tenantId, request.workspaceId(), sessionId, writerToken);
        }
        List<Map<String, byte[]>> externalBodies = requests.stream()
                .map(request -> prefetchDiagnosticMessages(tenantId, sessionId, request))
                .toList();
        return commitTransactions.execute(status -> commits.commitBatch(
                tenantId, sessionId, writerToken, requests, externalBodies));
    }

    private Map<String, byte[]> prefetchDiagnosticMessages(String tenantId, String sessionId,
            CommitTransactionRequest request) {
        if (publicationObjects == null
                || !SessionResourceObjectReader.hasExternalManagedMessageCandidate(request)) {
            return Map.of();
        }
        return SessionResourceObjectReader.prefetchDiagnosticMessages(
                jdbc, publicationObjects, tenantId, request.workspaceId(), sessionId, request);
    }

    @Transactional(readOnly = true)
    public RestoreHead restore(String tenantId, String workspaceId,
            String sessionId, String writerToken) {
        return historyQueries.restore(tenantId, workspaceId, sessionId, writerToken);
    }

    @Transactional(readOnly = true, isolation = Isolation.REPEATABLE_READ)
    public TransactionPage transactions(String tenantId, String workspaceId,
            String sessionId, String writerToken, long afterRevision,
            int limit) {
        return historyQueries.transactions(tenantId, workspaceId, sessionId, writerToken, afterRevision, limit);
    }

    @Transactional(readOnly = true, isolation = Isolation.READ_COMMITTED)
    public ManagedSessionStoreModels.RecentTransactionPage recentTransactions(String tenantId, String workspaceId,
            String sessionId, String writerToken, Long throughRevision, Long beforeRevision, int limit) {
        return historyQueries.recentTransactions(tenantId, workspaceId, sessionId, writerToken, throughRevision, beforeRevision, limit);
    }

    @Transactional(readOnly = true, isolation = Isolation.READ_COMMITTED)
    public ManagedSessionStoreModels.CommandTransaction commandTransaction(String tenantId, String workspaceId,
            String sessionId, String writerToken, Long throughRevision, String operation, String commandId) {
        return historyQueries.commandTransaction(tenantId, workspaceId, sessionId, writerToken, throughRevision, operation, commandId);
    }

    @Transactional(propagation = Propagation.NOT_SUPPORTED, readOnly = true)
    public boolean hasPristineInitialJournal(String tenantId, String sessionId, String workspaceId) {
        return historyQueries.hasPristineInitialJournal(tenantId, sessionId, workspaceId);
    }

    public StoredResource readResource(String tenantId, String workspaceId,
            String sessionId, String resourceId, String writerToken) {
        return resourceReads.readResource(tenantId, workspaceId, sessionId, resourceId, writerToken);
    }

    StoredResource readSnapshotResource(String tenantId, String workspaceId, String sessionId,
            String resourceId, String writerToken) {
        return resourceReads.readSnapshotResource(tenantId, workspaceId, sessionId, resourceId, writerToken);
    }

    public StoredResource readOwnerResource(
            String tenantId,
            String workspaceId,
            String sessionId,
            String resourceId,
            String writerToken) {
        return resourceReads.readOwnerResource(tenantId, workspaceId, sessionId, resourceId, writerToken);
    }

    public List<StoredResource> readOwnerMessageBatch(String tenantId, String workspaceId,
            String sessionId, List<String> resourceIds, String writerToken) {
        return resourceReads.readOwnerMessageBatch(tenantId, workspaceId, sessionId, resourceIds, writerToken);
    }

    @Transactional(isolation = Isolation.READ_COMMITTED)
    public ToolResultResourceRef publishAgentInstructions(String tenantId,
            String workspaceId, String sessionId, String instructions) {
        return resourceWrites.publishAgentInstructions(tenantId, workspaceId, sessionId, instructions);
    }

    @Override
    @Transactional(isolation = Isolation.READ_COMMITTED)
    public ToolResultResourceRef publishSessionInstructions(String tenantId,
            String workspaceId, String sessionId, String kind, String text) {
        return resourceWrites.publishSessionInstructions(tenantId, workspaceId, sessionId, kind, text);
    }

    @Transactional(isolation = Isolation.READ_COMMITTED)
    public ToolResultResourceRef publishAgentSkills(String tenantId,
            String workspaceId, String sessionId, List<Map<String, Object>> skills) {
        return resourceWrites.publishAgentSkills(tenantId, workspaceId, sessionId, skills);
    }

    @Transactional(isolation = Isolation.READ_COMMITTED)
    public ToolResultResourceRef publishInheritedExtensionResource(String tenantId, String workspaceId, String sessionId, StoredResource source) {
        return resourceWrites.publishInheritedExtensionResource(tenantId, workspaceId, sessionId, source);
    }

    @Transactional(isolation = Isolation.READ_COMMITTED)
    public ToolResultResourceRef publishToolResult(String tenantId, String sessionId,
            String writerToken, PublishToolResultRequest request) {
        return resourceWrites.publishToolResult(tenantId, sessionId, writerToken, request, null);
    }

    @Transactional(isolation = Isolation.READ_COMMITTED)
    public ToolResultResourceRef publishToolResult(String tenantId, String sessionId,
            String writerToken, PublishToolResultRequest request,
            RuntimeLifecycleAuthority authority) {
        return resourceWrites.publishToolResult(tenantId, sessionId, writerToken, request, authority);
    }

    static int toolResultLimit(String kind) {
        return JournalStoreRows.toolResultLimit(kind);
    }

    @Transactional
    public boolean hasLiveWriter(String tenantId, String sessionId) {
        return writerLifecycle.hasLiveWriter(tenantId, sessionId);
    }

    public long authenticateEventIngest(String tenantId, String sessionId,
            String writerToken, String workspaceId, String writerId,
            long writerGeneration, boolean sealed) {
        return writerLifecycle.authenticateEventIngest(tenantId, sessionId,
                writerToken, workspaceId, writerId, writerGeneration, sealed);
    }

    static String commandKeyHash(String operation,
            String commandId) {
        return JournalStoreRows.commandKeyHash(operation, commandId);
    }

    static ManagedAgentException journalCorrupt() {
        return JournalStoreRows.journalCorrupt();
    }
}
