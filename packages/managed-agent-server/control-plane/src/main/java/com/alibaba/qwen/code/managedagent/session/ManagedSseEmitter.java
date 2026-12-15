package com.alibaba.qwen.code.managedagent.session;

import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

/** An SSE producer may finish after the container has already completed its request. */
public final class ManagedSseEmitter extends SseEmitter {
    public ManagedSseEmitter(long timeoutMillis) {
        super(timeoutMillis);
    }

    @Override
    public void complete() {
        finish(null);
    }

    @Override
    public void completeWithError(Throwable error) {
        finish(error);
    }

    private void finish(Throwable error) {
        try {
            if (error == null) {
                super.complete();
            } else {
                super.completeWithError(error);
            }
        } catch (IllegalStateException completed) {
            // AsyncContext.dispatch rejects a late completion even before onCompletion runs.
        }
    }
}
