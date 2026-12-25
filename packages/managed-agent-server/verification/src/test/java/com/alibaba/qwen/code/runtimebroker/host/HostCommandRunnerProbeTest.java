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
    // The command observes stdin on purpose: with no payload it prints the capability and
    // exits 0, and any stdin byte flips the exit code to 7. Without that guard the test would
    // stay green even if the probe started writing a payload again, because a shell that never
    // reads stdin exits before the write can fail.
    private static final List<String> PRINT_CAPABILITY = List.of("/bin/sh", "-c",
            "if read -r ignored || [ -n \"$ignored\" ]; then exit 7; fi; printf capability");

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

    @Test
    void theProbeCommandSeesAStdinPayload() {
        // Pins the guard above: if the command stopped observing stdin this would exit 0.
        var result = HostCommandRunner.run(PRINT_CAPABILITY, "{}".getBytes(StandardCharsets.UTF_8),
                Duration.ofSeconds(5));
        assertThat(result.exitCode()).isEqualTo(7);
    }
}
