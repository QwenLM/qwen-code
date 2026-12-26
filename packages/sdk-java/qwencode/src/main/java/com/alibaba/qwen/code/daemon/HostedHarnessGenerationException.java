package com.alibaba.qwen.code.daemon;

/** A session reference or response identifies a generation other than the one negotiated by this client. */
public final class HostedHarnessGenerationException extends DaemonException {
    private static final String CODE = "hosted_harness_generation_mismatch";
    private final String expectedBootId;
    private final String actualBootId;

    HostedHarnessGenerationException(String expectedBootId,
            String actualBootId) {
        super("Hosted Harness generation changed from " + expectedBootId
                + " to " + actualBootId);
        this.expectedBootId = expectedBootId;
        this.actualBootId = actualBootId;
    }

    /** Returns the boot ID pinned during this client's capability negotiation. */
    public String getExpectedBootId() {
        return expectedBootId;
    }

    /** Returns the boot ID observed on the mismatched session reference or response. */
    public String getActualBootId() {
        return actualBootId;
    }

    public String getCode() {
        return CODE;
    }
}
