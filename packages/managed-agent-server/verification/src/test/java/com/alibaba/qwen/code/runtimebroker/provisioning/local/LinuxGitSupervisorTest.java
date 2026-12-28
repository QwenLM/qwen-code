package com.alibaba.qwen.code.runtimebroker.provisioning.local;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.io.TempDir;

import java.io.IOException;
import java.nio.file.Path;
import java.time.Duration;

import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

@Timeout(5)
class LinuxGitSupervisorTest {
    private final LinuxRuntimeCgroup group = mock(LinuxRuntimeCgroup.class);

    @Test
    void ordinaryDirectoryIsNotAnIsolationDomain(@TempDir Path temp) {
        assertThrows(IOException.class, () -> new LinuxGitSupervisor(temp, temp));
    }

    @Test
    void waitsForPopulationToClearAfterProcessExit() throws Exception {
        when(group.empty()).thenReturn(false, true);
        LinuxGitSupervisor.awaitEmpty(group, Duration.ofSeconds(2));
        verify(group, times(2)).empty();
    }

    @Test
    void refusesPersistentPopulation() throws Exception {
        when(group.empty()).thenReturn(false);
        assertThrows(IllegalStateException.class, () -> LinuxGitSupervisor.awaitEmpty(group, Duration.ofMillis(50)));
    }

    @Test
    void neverRetriesAnUnverifiableGroup() throws Exception {
        var failure = new IOException("original cgroup changed");
        when(group.empty()).thenThrow(failure).thenReturn(true);
        assertSame(failure, assertThrows(IOException.class, () -> LinuxGitSupervisor.awaitEmpty(group, Duration.ofSeconds(2))));
        verify(group).empty();
    }
}
