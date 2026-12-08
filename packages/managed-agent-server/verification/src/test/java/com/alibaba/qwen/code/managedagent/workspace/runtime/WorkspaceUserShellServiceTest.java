package com.alibaba.qwen.code.managedagent.workspace.runtime;

import org.junit.jupiter.api.Test;

import java.io.ByteArrayInputStream;
import java.nio.charset.StandardCharsets;

import static org.assertj.core.api.Assertions.assertThat;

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
}
