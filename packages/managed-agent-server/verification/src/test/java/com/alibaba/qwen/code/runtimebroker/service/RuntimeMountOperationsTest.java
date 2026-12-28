package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeMountOperation;
import com.alibaba.qwen.code.runtimebroker.RuntimeMountOperation.Mode;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBindingRegistry.SessionContext;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;

import java.time.Duration;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class RuntimeMountOperationsTest {
    @Test
    void retriesRenewalAfterARepositoryFailure() {
        Duration lease = Duration.ofSeconds(30);
        var sessions = mock(RuntimeSessionRepository.class);
        var store = mock(RuntimeMountOperation.Store.class);
        var context = mock(SessionContext.class);
        var session = mock(RuntimeSession.class);
        var binding = mock(RuntimeBindingRecord.class);
        var scheduler = mock(ScheduledExecutorService.class);
        var renewal = mock(ScheduledFuture.class);
        var tick = ArgumentCaptor.forClass(Runnable.class);
        var operation = new RuntimeMountOperation(session, "binding", 1, "operation");
        when(sessions.mountOperations()).thenReturn(store);
        when(context.session()).thenReturn(session);
        when(context.binding()).thenReturn(binding);
        when(binding.getBindingId()).thenReturn("binding");
        when(binding.getGeneration()).thenReturn(1L);
        when(store.begin(session, "binding", 1, Mode.CLAIMED, "claim", lease)).thenReturn(operation);
        doThrow(new IllegalStateException("Connection temporarily unavailable")).doNothing().when(store).renew(operation, lease);
        when(scheduler.scheduleWithFixedDelay(tick.capture(), eq(10_000L), eq(10_000L), eq(TimeUnit.MILLISECONDS)))
                .thenAnswer(call -> renewal);

        var work = new CompletableFuture<Boolean>();
        var result = new RuntimeMountOperations(sessions, scheduler, lease, mock(RuntimeBindingRegistry.class))
                .run(context, Mode.CLAIMED, "claim", ignored -> work);
        tick.getValue().run();
        tick.getValue().run();
        work.complete(true);

        assertThat(result.toCompletableFuture().join()).isTrue();
        verify(store, times(2)).renew(operation, lease);
        verify(renewal).cancel(false);
        verify(store).finish(operation, false);
    }
}
