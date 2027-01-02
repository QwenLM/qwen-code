package com.alibaba.qwen.code.runtimebroker;

import java.time.Duration;

/** A short SQL lease excludes competing Brokers. Its unique id fences delayed continuations. */
public record RuntimeMountOperation(RuntimeSession session, String bindingId, long generation,
        String id) {
    public enum Mode { INITIAL, ACQUIRE, CLAIMED, RELEASE, PARK }

    public interface Store {
        RuntimeMountOperation begin(RuntimeSession session, String bindingId, long generation, Mode mode,
                String claim, Duration lease);
        void requireClaim(RuntimeSessionRecord record, String claim);
        void renew(RuntimeMountOperation operation, Duration lease);
        void finish(RuntimeMountOperation operation, boolean retireClaim);
    }
}
