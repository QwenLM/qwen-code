package com.alibaba.qwen.code.managedagent.harness.contracts;

public final class HarnessSessionRefusedFailure extends HarnessFailure {
    private final int statusCode;
    private final String code;
    private final String reason;

    public HarnessSessionRefusedFailure(String message, Throwable cause, int statusCode, String code) {
        this(message, cause, statusCode, code, null);
    }

    public HarnessSessionRefusedFailure(String message, Throwable cause, int statusCode, String code, String reason) {
        super(message, cause);
        this.statusCode = statusCode;
        this.code = code;
        this.reason = reason;
    }

    public int getStatusCode() { return statusCode; }

    public String getCode() { return code; }

    public String getReason() { return reason; }
}
