package com.alibaba.qwen.code.managedagent.repository;

/**
 * Per-boot liveness leases of Hosted Harness processes that negotiated {@code boot-lease/1}. Their work polls renew
 * them, and they bound the liveness of the Session heads those boots acquired.
 */
public interface HarnessBootLeaseStore {
    /**
     * Inserts or extends the boot's lease, never lowering it, and moves a lapsed lease to a new epoch. Returns the
     * boot's lease epoch after the write.
     */
    public long renew(String bootId, String instanceId);

    /** Deletes up to {@code limit} leases that lapsed longer ago than the longest stored writer lease. */
    public int sweep(int limit);
}
