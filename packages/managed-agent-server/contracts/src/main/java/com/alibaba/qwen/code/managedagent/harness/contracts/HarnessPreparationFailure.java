package com.alibaba.qwen.code.managedagent.harness.contracts;

/** A failure proven to occur while re-selecting or re-preparing before the wire send. */
public final class HarnessPreparationFailure extends HarnessFailure {
    private final RuntimeException failure;

    public HarnessPreparationFailure(RuntimeException failure) {
        super(failure.getMessage(), failure);
        this.failure = failure;
    }

    public RuntimeException failure() {
        return failure;
    }
}
