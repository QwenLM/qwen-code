package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.adapters.workspace.LocalWorktreeFiles;
import com.alibaba.qwen.code.managedagent.contracts.workspace.StorageIdentityReader;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceFileStore.Locator;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.provisioning.NativeStorageIdentityReader;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;

import static com.alibaba.qwen.code.managedagent.persistence.SessionWorktreeStoreTest.git;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class WorkspaceGitAccessHeldTest extends WorkspaceFileStoreFixture {
    private static final String OP = "a".repeat(32);

    @Override
    StorageIdentityReader identities() {
        return new NativeStorageIdentityReader();
    }

    @Test
    void recheckWhileHeld() throws Exception {
        var manager = new DataSourceTransactionManager(jdbc.getDataSource());
        var access = new WorkspaceGitAccess(files, registry, guard, jdbc, manager, (binding, physical) -> true);
        var fence = new WorkspaceGitFence(jdbc, manager, guard, new LocalWorktreeFiles());
        var locator = new Locator(null, workspace, "src");
        var root = guard.verifiedRoot(files.scope("tenant", "actor", locator).binding());
        var repo = root.resolve("src");
        git(repo, "init", "-b", "main");
        git(repo, "commit", "--allow-empty", "-m", "base");
        var t = access.resolve("tenant", "actor", locator, "preview");
        assertThat(t.physicalId()).isEqualTo(LocalStorageOwners.physicalKey(guard.identity(root)));
        assertThat(t.commonId()).isEqualTo(LocalStorageOwners.physicalKey(guard.identity(repo.resolve(".git"))));
        assertThat(t.worktreeId()).isEqualTo(LocalStorageOwners.physicalKey(guard.identity(repo)));
        access.recheck("tenant", "actor", locator, "stage", t.target());
        String execution = fence.acquire(t.binding(), t.physicalId(), t.commonId(), t.worktreeId(), OP, 2, ignored -> {});
        Runnable held = () -> access.recheckHeld("tenant", "actor", locator, "stage", t.target(), OP, 2, execution);
        held.run();
        var refuseExclusive = new WorkspaceGitAccess(files, registry, guard, jdbc, manager, (binding, physical) -> false);
        assertThatThrownBy(() -> refuseExclusive.recheckHeld("tenant", "actor", locator, "stage", t.target(), OP, 2, execution))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_git_unsupported"));
        assertThatThrownBy(() -> access.recheck("tenant", "actor", locator, "stage", t.target()))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_busy"));
        assertThat(jdbc.update("UPDATE ma_storage_owner SET member_count = 1 WHERE physical_id = ?",
                ManagedSchemaKeys.identity(t.physicalId()))).isOne();
        assertThatThrownBy(held::run).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> {
                    assertThat(error.getCode()).isEqualTo("workspace_git_scope_invalid");
                    assertThat(error.getCause()).isNull();
                });
        assertThat(jdbc.update("UPDATE ma_storage_owner SET member_count = 0 WHERE physical_id = ?",
                ManagedSchemaKeys.identity(t.physicalId()))).isOne();
        assertThat(jdbc.update("UPDATE ma_storage_owner SET mount_operation_id = ? WHERE physical_id = ?",
                "b".repeat(32), ManagedSchemaKeys.identity(t.physicalId()))).isOne();
        assertThatThrownBy(held::run).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> {
                    assertThat(error.getCode()).isEqualTo("workspace_git_scope_invalid");
                    assertThat(error.getCause()).isInstanceOf(RuntimeBrokerException.class);
                });
        assertThat(jdbc.update("UPDATE ma_storage_owner SET mount_operation_id = NULL WHERE physical_id = ?",
                ManagedSchemaKeys.identity(t.physicalId()))).isOne();
        held.run();
        denied(() -> access.recheckHeld("tenant", "actor", locator, "stage", t.target(), "b".repeat(32), 2, execution));
        denied(() -> access.recheckHeld("tenant", "actor", locator, "stage", t.target(), OP, 3, execution));
        denied(() -> access.recheckHeld("tenant", "actor", locator, "stage", t.target(), OP, 2, "0".repeat(32)));
        denied(() -> access.recheckHeld("tenant", "actor", locator, "stage", "0".repeat(64), OP, 2, execution));
        git(repo, "commit", "--allow-empty", "-m", "after");
        held.run();
        fence.release(t.binding(), t.physicalId(), t.commonId(), t.worktreeId(), OP, 2, execution, () -> {});
        denied(held);
        access.recheck("tenant", "actor", locator, "stage", t.target());

        String next = fence.acquire(t.binding(), t.physicalId(), t.commonId(), t.worktreeId(), OP, 3, ignored -> {});
        Runnable current = () -> access.recheckHeld("tenant", "actor", locator, "stage", t.target(), OP, 3, next);
        current.run();
        denied(held);
        denied(() -> access.recheckHeld("tenant", "actor", locator, "stage", t.target(), OP, 2, next));
        denied(() -> access.recheckHeld("tenant", "actor", locator, "stage", t.target(), OP, 3, execution));
        denied(() -> access.recheckHeld("tenant", "actor", locator, "refs", t.target(), OP, 3, next));
        assertThat(jdbc.update("UPDATE ma_workspace_access SET role = 'OPERATOR' WHERE workspace_id = ?", workspace)).isOne();
        assertThat(registry.accessOf("tenant", "actor", workspace).canCreate()).isTrue();
        assertThatThrownBy(current::run).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> assertThat(error.getCode()).isEqualTo("workspace_not_found"));
        assertThat(jdbc.update("UPDATE ma_workspace_access SET role = 'OWNER' WHERE workspace_id = ?", workspace)).isOne();
        current.run();
        assertThat(jdbc.update("DELETE FROM ma_workspace_access WHERE workspace_id = ?", workspace)).isOne();
        assertThatThrownBy(current::run).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> assertThat(error.getCode()).isEqualTo("workspace_not_found"));
        fence.release(t.binding(), t.physicalId(), t.commonId(), t.worktreeId(), OP, 3, next, () -> {});
    }

    private static void denied(Runnable action) {
        assertThatThrownBy(action::run).isInstanceOf(ManagedAgentException.class);
    }
}
