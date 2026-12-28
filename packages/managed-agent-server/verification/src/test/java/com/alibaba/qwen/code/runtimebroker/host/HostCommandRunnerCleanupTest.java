package com.alibaba.qwen.code.runtimebroker.host;

import org.junit.jupiter.api.Test;

import java.io.InputStream;
import java.io.OutputStream;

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
}
