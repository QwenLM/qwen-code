package com.alibaba.qwen.code.runtimebroker.provisioning.local;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.condition.EnabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.NoSuchFileException;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermissions;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.junit.jupiter.api.Assertions.fail;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

@EnabledOnOs({OS.LINUX, OS.MAC})
@Timeout(10)
class LinuxGitCloneSupervisorTest {
    private static final byte[] REQUEST = "{\"clone\":true}".getBytes(StandardCharsets.US_ASCII);
    private static final String READY = """
            IFS= read -r gate && [ "$gate" = start ] || exit 2
            printf 'workspaceGitClone:1\\n' >&2
            [ "$(cat)" = '{"clone":true}' ] || exit 3
            """;
    private static final String PROGRESS = "printf '0\\n10\\n75\\n90\\n100\\n' >&2\n";

    @Test
    void waitsForKernelPopulationButNeverAcceptsPersistentMembers() throws Exception {
        var group = mock(LinuxRuntimeCgroup.class);
        when(group.empty()).thenReturn(false, true, false);
        LinuxGitCloneSupervisor.awaitEmpty(group, Duration.ofSeconds(2));
        verify(group, times(2)).empty();
        assertThrows(IllegalStateException.class, () -> LinuxGitCloneSupervisor.awaitEmpty(group, Duration.ofMillis(50)));
    }

    @Test
    void forwardsExactBytesAndOrderedCallerThreadProgress() throws Exception {
        Process process = new ProcessBuilder("/bin/sh", "-c", READY + PROGRESS + "printf '\\000a\\n'").start();
        var values = new ArrayList<Integer>();
        Thread caller = Thread.currentThread();
        try {
            byte[] reply = LinuxGitCloneSupervisor.exchange(process, REQUEST, value -> {
                assertSame(caller, Thread.currentThread());
                values.add(value);
            }, () -> false);
            assertArrayEquals(new byte[] {0, 'a', '\n'}, reply);
            assertEquals(List.of(0, 10, 75, 90, 100), values);
        } finally {
            process.destroyForcibly();
        }
    }

    @Test
    void refusesNonCanonicalGreetingWithoutSendingRequest(@TempDir Path dir) throws Exception {
        Path received = dir.resolve("received");
        var process = new ProcessBuilder("/bin/sh", "-c", """
                read -r gate
                printf 'workspaceGitClone:1\\r\\n' >&2
                cat > "$1"
                """, "worker", received.toString()).start();
        try {
            assertThrows(ExecutionException.class,
                    () -> LinuxGitCloneSupervisor.exchange(process, REQUEST, value -> fail(), () -> false));
            assertTrue(process.waitFor(2, TimeUnit.SECONDS));
            assertEquals(0, Files.size(received));
        } finally {
            process.destroyForcibly();
        }
    }

    @Test
    void rejectsMalformedOrIncompleteProgressAndExcessOutput() throws Exception {
        for (String script : List.of("printf '00\\n' >&2", "printf '0\\n75\\n' >&2", "printf '0\\n10\\n' >&2",
                PROGRESS + "printf 'extra' >&2", PROGRESS + "dd if=/dev/zero bs=65537 count=1 2>/dev/null")) {
            Process process = new ProcessBuilder("/bin/sh", "-c", READY + script).start();
            try {
                assertThrows(ExecutionException.class,
                        () -> LinuxGitCloneSupervisor.exchange(process, REQUEST, value -> {}, () -> false), script);
            } finally {
                process.destroyForcibly();
            }
        }
    }

    @Test
    void pollsCancellationWhileWaitingForGreeting() throws Exception {
        var process = new ProcessBuilder("/bin/sh", "-c", "read -r gate; exec sleep 30").start();
        var calls = new AtomicInteger();
        try {
            assertThrows(IllegalStateException.class, () -> LinuxGitCloneSupervisor.exchange(process, REQUEST,
                    value -> fail(), () -> calls.incrementAndGet() >= 3));
            assertEquals(3, calls.get());
            assertTrue(process.isAlive());
        } finally {
            process.destroyForcibly();
            assertTrue(process.waitFor(2, TimeUnit.SECONDS));
        }
    }

    @Test
    void bindsOnlyReservedPrivateLeafAndChecksBothIdentities(@TempDir Path dir) throws Exception {
        Path parent = Files.createDirectory(dir.toRealPath().resolve("parent"));
        Path root = parent.resolve("receipt");
        assertThrows(NoSuchFileException.class, () -> LinuxGitCloneSupervisor.Target.bind(root));
        var mode = PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rwx------"));
        Files.createDirectory(root, mode);
        var target = LinuxGitCloneSupervisor.Target.bind(root);
        Files.createFile(root.resolve("partial"));
        assertThrows(IllegalStateException.class, () -> target.check(true));
        target.check(false);
        Path moved = Files.move(parent, parent.resolveSibling("moved"));
        Files.createDirectory(parent);
        Files.move(moved.resolve("receipt"), root);
        assertThrows(IllegalStateException.class, () -> target.check(false));
        var next = LinuxGitCloneSupervisor.Target.bind(Files.createDirectory(parent.resolve("next"), mode));
        Files.move(next.root(), parent.resolve("old"));
        Files.createDirectory(next.root());
        assertThrows(IllegalStateException.class, () -> next.check(false));
    }
}
