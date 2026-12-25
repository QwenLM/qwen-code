package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

import java.time.Clock;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

@Configuration
public class ExecutionConfiguration {
    @Bean(defaultCandidate = false)
    public Clock managedAgentClock() {
        return Clock.systemUTC();
    }

    @Bean(defaultCandidate = false, destroyMethod = "close")
    public ExecutorService managedAgentExecutor(ObjectProvider<ManagedTracer> tracerProvider) {
        ExecutorService raw = Executors.newThreadPerTaskExecutor(
                Thread.ofVirtual().name("managed-agent-", 0).factory());
        ManagedTracer tracer = tracerProvider.getIfAvailable(() -> ManagedTracer.NOOP);
        return tracer.wrap(raw);
    }
}
