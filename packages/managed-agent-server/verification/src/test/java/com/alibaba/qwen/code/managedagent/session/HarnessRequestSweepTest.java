package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.repository.HarnessBootLeaseStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore;
import org.junit.jupiter.api.Test;

import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class HarnessRequestSweepTest {
    @Test
    void drainsFullBatchesUntilOneIsShortOrTheTickBoundIsReached() {
        var draining = mock(HarnessRequestStore.class);
        var boots = mock(HarnessBootLeaseStore.class);
        when(draining.sweep(100)).thenReturn(100, 100, 40);
        when(boots.sweep(100)).thenReturn(100, 3);
        new HarnessRequestSweep(draining, boots).sweep();
        verify(draining, times(3)).sweep(100);
        verify(boots, times(2)).sweep(100);

        var backlog = mock(HarnessRequestStore.class);
        var lapsed = mock(HarnessBootLeaseStore.class);
        when(backlog.sweep(100)).thenReturn(100);
        when(lapsed.sweep(100)).thenReturn(100);
        new HarnessRequestSweep(backlog, lapsed).sweep();
        verify(backlog, times(16)).sweep(100);
        verify(lapsed, times(16)).sweep(100);
    }
}
