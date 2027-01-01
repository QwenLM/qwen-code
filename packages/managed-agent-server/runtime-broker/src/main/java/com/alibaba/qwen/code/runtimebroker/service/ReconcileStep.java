package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeObservation;

record ReconcileStep(Kind kind, RuntimeObservation observation, RuntimeBrokerException error) {
    enum Kind {
        RETRY,
        LOST,
        BLOCKED,
        READY
    }

    static ReconcileStep retry() {
        return new ReconcileStep(Kind.RETRY, null, null);
    }

    static ReconcileStep lost(RuntimeObservation observation) {
        return new ReconcileStep(Kind.LOST, observation, null);
    }

    static ReconcileStep blocked(RuntimeBrokerException error) {
        return new ReconcileStep(Kind.BLOCKED, null, error);
    }

    static ReconcileStep ready(RuntimeObservation observation) {
        return new ReconcileStep(Kind.READY, observation, null);
    }
}
