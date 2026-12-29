package com.alibaba.qwen.code.runtimebroker.host;

import org.junit.jupiter.api.Test;
import org.mockito.InOrder;

import java.io.InputStream;
import java.io.OutputStream;
import java.util.concurrent.TimeUnit;
import java.util.stream.Stream;

import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.Mockito.inOrder;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class HostCommandRunnerCleanupTest {
    @Test
    void closesPipesEvenWhenDirectProcessAlreadyExited() throws Exception {
        Process process = mock(Process.class);
        InputStream stdout = mock(InputStream.class);
        OutputStream stdin = mock(OutputStream.class);
        when(process.isAlive()).thenReturn(false);
        when(process.getInputStream()).thenReturn(stdout);
        when(process.getOutputStream()).thenReturn(stdin);

        HostCommandRunner.cleanup(process, HostCommandRunner.Mode.GITHUB_PREVIEW);

        verify(process, never()).destroyForcibly();
        verify(stdout).close();
        verify(stdin).close();
    }

    @Test
    void terminatesDescendantsAndWaitsBrieflyBeforeForcingLivePreviewProcess() throws Exception {
        Process process = mock(Process.class);
        ProcessHandle descendant = mock(ProcessHandle.class);
        InputStream stdout = mock(InputStream.class);
        OutputStream stdin = mock(OutputStream.class);
        when(process.isAlive()).thenReturn(true);
        when(process.descendants()).thenReturn(Stream.of(descendant));
        when(process.waitFor(250, TimeUnit.MILLISECONDS)).thenReturn(false);
        when(process.getInputStream()).thenReturn(stdout);
        when(process.getOutputStream()).thenReturn(stdin);

        HostCommandRunner.cleanup(process, HostCommandRunner.Mode.GITHUB_PREVIEW);

        InOrder order = inOrder(descendant, process);
        order.verify(descendant).destroyForcibly();
        order.verify(process).waitFor(250, TimeUnit.MILLISECONDS);
        order.verify(process).destroyForcibly();
        verify(stdout).close();
        verify(stdin).close();
    }

    @Test
    void destroysLiveDefaultProcessWithoutDescendantReapWait() throws Exception {
        Process process = mock(Process.class);
        InputStream stdout = mock(InputStream.class);
        OutputStream stdin = mock(OutputStream.class);
        when(process.isAlive()).thenReturn(true);
        when(process.getInputStream()).thenReturn(stdout);
        when(process.getOutputStream()).thenReturn(stdin);

        HostCommandRunner.cleanup(process, HostCommandRunner.Mode.DEFAULT);

        verify(process, never()).descendants();
        verify(process, never()).waitFor(anyLong(), any());
        verify(process).destroyForcibly();
        verify(stdout).close();
        verify(stdin).close();
    }
}
