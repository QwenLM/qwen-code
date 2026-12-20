package com.alibaba.qwen.code.runtimebroker.provisioning.ssh;

import com.alibaba.qwen.code.runtimebroker.spi.SshRuntimeNode;
import org.junit.jupiter.api.Test;

import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;

class SshConnectionManagerIdentityTest {
    @Test
    void displayNameRenameKeepsConnectionIdentityWhileTransportChangeDoesNot() {
        SshRuntimeNode original = new SshRuntimeNode(
                "build-01", "Build 01", "dev@10.0.0.21", "/usr/bin/node", "/usr/bin/qwen",
                "/var/lib/qwen-state", List.of("/data/work"), 41300);
        SshRuntimeNode renamed = new SshRuntimeNode(
                "build-01", "Build 01 Renamed", "dev@10.0.0.21", "/usr/bin/node", "/usr/bin/qwen",
                "/var/lib/qwen-state", List.of("/data/work"), 41300);
        SshRuntimeNode moved = new SshRuntimeNode(
                "build-01", "Build 01", "dev@10.0.0.22", "/usr/bin/node", "/usr/bin/qwen",
                "/var/lib/qwen-state", List.of("/data/work"), 41300);
        SshRuntimeNode differentPort = new SshRuntimeNode(
                "build-01", "Build 01", "dev@10.0.0.21", "/usr/bin/node", "/usr/bin/qwen",
                "/var/lib/qwen-state", List.of("/data/work"), 41301);
        assertThat(SshConnectionManager.sameConnection(original, renamed)).isTrue();
        assertThat(SshConnectionManager.sameConnection(original, moved)).isFalse();
        assertThat(SshConnectionManager.sameConnection(original, differentPort)).isFalse();
    }
}
