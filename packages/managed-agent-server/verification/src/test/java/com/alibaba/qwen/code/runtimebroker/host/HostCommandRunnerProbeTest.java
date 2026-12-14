package com.alibaba.qwen.code.runtimebroker.host;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;

import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;

@DisabledOnOs(OS.WINDOWS)
class HostCommandRunnerProbeTest {
    private static final List<String> PRINT_CAPABILITY = List.of("/bin/sh", "-c", "printf capability");

    @Test
    void probeCapturesStdoutEvenThoughItSendsNoStdin() {
        var result = HostCommandRunner.probe(PRINT_CAPABILITY, Duration.ofSeconds(5));
        assertThat(result.exitCode()).isZero();
        assertThat(new String(result.stdout(), StandardCharsets.UTF_8)).isEqualTo("capability");
    }

    @Test
    void runWithEmptyInputDiscardsTheSameStdout() {
        var result = HostCommandRunner.run(PRINT_CAPABILITY, new byte[0], Duration.ofSeconds(5));
        assertThat(result.exitCode()).isZero();
        assertThat(result.stdout()).isEmpty();
    }
}
