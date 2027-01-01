package com.alibaba.qwen.code.runtimebroker;

/** A Harness-owned logical Managed Tool Session on one Java-owned scope. */
public final class RuntimeSession {
    private final String harnessSessionId;
    private final String runtimeSessionId;
    private final String turnKind;
    private final RuntimeScope scope;

    private final String mountOperationId;

    public RuntimeSession(String harnessSessionId, String runtimeSessionId, String turnKind, RuntimeScope scope) {
        this(harnessSessionId, runtimeSessionId, turnKind, scope, null);
    }

    public RuntimeSession withMountOperation(String operationId) {
        return new RuntimeSession(harnessSessionId, runtimeSessionId, turnKind, scope, operationId);
    }

    public RuntimeSession withLifecycleAuthority(RuntimeLifecycleAuthority authority) {
        return new RuntimeSession(harnessSessionId, runtimeSessionId, turnKind,
                scope.withLifecycleAuthority(authority), mountOperationId);
    }

    public String getMountOperationId() {
        return mountOperationId;
    }

    private RuntimeSession(String harnessSessionId, String runtimeSessionId,
            String turnKind, RuntimeScope scope, String mountOperationId) {
        this.mountOperationId = mountOperationId;
        this.harnessSessionId = BrokerValues.requireHarnessSessionId(harnessSessionId,
                "harnessSessionId");
        this.runtimeSessionId = BrokerValues.requireRuntimeSessionId(runtimeSessionId,
                "runtimeSessionId");
        if (!"bootstrap".equals(turnKind)
                && !"continuation".equals(turnKind)
                && !"terminal".equals(turnKind)) {
            throw new IllegalArgumentException(
                    "turnKind must be bootstrap, continuation, or terminal");
        }
        if (scope == null) {
            throw new IllegalArgumentException("scope is required");
        }
        this.turnKind = turnKind;
        this.scope = scope;
    }

    public String getHarnessSessionId() {
        return harnessSessionId;
    }

    public String getRuntimeSessionId() {
        return runtimeSessionId;
    }

    public String getTurnKind() {
        return turnKind;
    }

    public RuntimeScope getScope() {
        return scope;
    }
}
