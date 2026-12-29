package com.alibaba.qwen.code.managedagent;

import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;

/** A pool that runs every task on the calling thread, so a scan returns with its work done. */
public final class CallerThreadPool extends ThreadPoolExecutor {
    public CallerThreadPool() {
        super(1, 1, 0, TimeUnit.SECONDS, new LinkedBlockingQueue<>());
    }

    @Override
    public void execute(Runnable task) {
        task.run();
    }
}
