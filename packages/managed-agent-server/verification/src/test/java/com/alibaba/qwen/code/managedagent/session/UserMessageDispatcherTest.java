package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.repository.ManagedUserMessageStore;
import org.junit.jupiter.api.Test;

import java.util.List;

import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class UserMessageDispatcherTest {
    @Test
    void readsReadySessionsEveryTickAndRunsTheRetirementRoundEveryTenth() {
        var messages = mock(ManagedUserMessageStore.class);
        when(messages.readySessions()).thenReturn(List.of());
        var harness = mock(HarnessConnector.class);
        when(harness.isAvailable()).thenReturn(true);
        var dispatcher = new UserMessageDispatcher(messages, mock(ManagedAgentService.class), harness);

        for (int tick = 0; tick < 21; tick++) {
            dispatcher.dispatch();
        }

        verify(messages, times(21)).readySessions();
        verify(messages, times(3)).retireClosed();
    }
}
