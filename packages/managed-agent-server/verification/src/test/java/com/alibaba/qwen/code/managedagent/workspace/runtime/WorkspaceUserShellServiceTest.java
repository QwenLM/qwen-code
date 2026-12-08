package com.alibaba.qwen.code.managedagent.workspace.runtime;

import org.junit.jupiter.api.Test;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.concurrent.CountDownLatch;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class WorkspaceUserShellServiceTest {
    private static final int LIMIT = 128 * 1024;

    @Test
    void readBoundedRejectsOversizedResponse() throws Exception {
        byte[] oversized = new byte[LIMIT + 1];
        assertThat(WorkspaceUserShellService.readBounded(
                new ByteArrayInputStream(oversized), LIMIT)).isNull();
    }

    @Test
    void readBoundedAcceptsResponseAtLimit() throws Exception {
        byte[] exact = new byte[LIMIT];
        assertThat(WorkspaceUserShellService.readBounded(
                new ByteArrayInputStream(exact), LIMIT)).isEqualTo(exact);
    }

    @Test
    void readBoundedAcceptsResponseWithinLimit() throws Exception {
        byte[] body = "{\"output\":\"ok\"}".getBytes(StandardCharsets.UTF_8);
        assertThat(WorkspaceUserShellService.readBounded(
                new ByteArrayInputStream(body), LIMIT)).isEqualTo(body);
    }

    @Test
    void readBoundedAcceptsResponseWithinDeadline() throws Exception {
        byte[] body = "{\"output\":\"ok\"}".getBytes(StandardCharsets.UTF_8);
        assertThat(WorkspaceUserShellService.readBounded(
                new ByteArrayInputStream(body), LIMIT, Duration.ofSeconds(5))).isEqualTo(body);
    }

    @Test
    void readBoundedAbandonsStalledResponse() throws Exception {
        CountDownLatch release = new CountDownLatch(1);
        InputStream stalled = new InputStream() {
            @Override
            public int read() throws IOException {
                try {
                    release.await();
                } catch (InterruptedException error) {
                    Thread.currentThread().interrupt();
                    throw new IOException(error);
                }
                return -1;
            }
        };
        try {
            assertThatThrownBy(() -> WorkspaceUserShellService.readBounded(
                    stalled, LIMIT, Duration.ofMillis(200))).isInstanceOf(IOException.class);
        } finally {
            release.countDown();
        }
    }
}
