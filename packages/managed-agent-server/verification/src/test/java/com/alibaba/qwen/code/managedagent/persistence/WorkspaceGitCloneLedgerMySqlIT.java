package com.alibaba.qwen.code.managedagent.persistence;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.RegisterExtension;
import org.junit.jupiter.api.parallel.Execution;
import org.junit.jupiter.api.parallel.ExecutionMode;

import javax.sql.DataSource;

@Execution(ExecutionMode.SAME_THREAD)
class WorkspaceGitCloneLedgerMySqlIT extends WorkspaceGitCloneLedgerTest {
    @RegisterExtension
    static final ManagedSchemaMySqlDatabase database = new ManagedSchemaMySqlDatabase();

    @Override
    protected DataSource dataSource() {
        return database.initializedSource();
    }

    @Override
    @Test
    void drainRollsBackCancellationOnInstanceReplayAndChecksExactPredecessor() {
        super.drainRollsBackCancellationOnInstanceReplayAndChecksExactPredecessor();
    }

    @Override
    @Test
    void drainChecksRetryChainAndNeverInheritsQueue() {
        super.drainChecksRetryChainAndNeverInheritsQueue();
    }

    @Override
    @Test
    void drainRefusesRunningCancellingAndBlockedBeyondSchedulerPage() {
        super.drainRefusesRunningCancellingAndBlockedBeyondSchedulerPage();
    }

    @Override
    @Test
    void drainRefusesUnpublishedStorageEvenWithAnEmptyManifest() {
        super.drainRefusesUnpublishedStorageEvenWithAnEmptyManifest();
    }

    @Override
    @Test
    void drainMatchesCommittedPublicationAfterLostReply() {
        super.drainMatchesCommittedPublicationAfterLostReply();
    }
}
