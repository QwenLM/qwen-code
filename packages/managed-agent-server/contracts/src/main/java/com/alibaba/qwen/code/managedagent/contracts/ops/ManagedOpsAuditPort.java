package com.alibaba.qwen.code.managedagent.contracts.ops;

import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.HarnessDrainCommand;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.HarnessDrainResult;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.OpsAuditRecord;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.TenantThrottleCommand;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.TenantThrottleResult;

import java.util.List;

/** Persistence port for audited platform operator mutations and audit-log inspection. */
public interface ManagedOpsAuditPort {
    HarnessDrainResult recordHarnessDrain(HarnessDrainCommand command);

    TenantThrottleResult recordTenantThrottle(TenantThrottleCommand command);

    List<OpsAuditRecord> listRecentAuditLogs(int limit);
}
