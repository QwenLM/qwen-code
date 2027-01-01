package com.alibaba.qwen.code.managedagent.contracts.ops;

import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.ClusterStoreSummary;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.HarnessFleetSnapshot;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.QueuesSummarySnapshot;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.RecoveryInboxSnapshot;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.RuntimeWorkSnapshot;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.TenantTopEntry;

import java.util.List;

/** Read-only persistence port for internal platform fleet operations views. */
public interface ManagedOpsQueryPort {
    ClusterStoreSummary queryClusterStoreSummary();

    HarnessFleetSnapshot queryHarnessFleet();

    RecoveryInboxSnapshot queryRecoveryInbox(String cursor, int limit);

    List<TenantTopEntry> queryTopTenants(String sortBy, int limit);

    QueuesSummarySnapshot queryQueuesSummary();

    /** Null when no Worker was provisioned under this request. */
    RuntimeWorkSnapshot queryRuntimeWork(String provisionRequestId);
}
