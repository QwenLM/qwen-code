package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.config.LinuxExt4CloneCapacity.Evidence;
import com.alibaba.qwen.code.managedagent.config.LinuxExt4CloneCapacity.Expected;
import com.alibaba.qwen.code.managedagent.contracts.workspace.LocalGitCloneSupervisor;
import org.junit.jupiter.api.Assumptions;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.io.TempDir;
import org.mockito.ArgumentCaptor;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermissions;
import java.util.Collections;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.LongSupplier;
import java.util.logging.Handler;
import java.util.logging.LogRecord;
import java.util.logging.Logger;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatIOException;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

@Timeout(30)
class LinuxExt4CloneCapacityTest {
    private static final Path ROOT = Path.of("/data");
    private static final Path NODE = Path.of("/dev/sda1");
    private static final UUID BOOT = UUID.randomUUID();
    private static final String MOUNT = "42 1 8:1 / /data rw,relatime - ext4 /dev/sda1 rw,errors=remount-ro\n";

    private static Expected pin(long bytes, long sectors) {
        return new Expected(ROOT, bytes, BOOT, 123, 42, "8:1", 7, UUID.randomUUID(), UUID.randomUUID(), sectors);
    }

    private static Evidence sample(String sectors, String mounts) {
        return new Evidence(BOOT.toString(), "mnt:[123]", "8:1", 2, "7", sectors, NODE, NODE, NODE, mounts);
    }

    @Test
    void startupAndLiveGrantUseFreshEvidence() throws IOException {
        var settings = new ManagedAgentProperties();
        var broker = settings.getRuntimeBroker();
        broker.setWorkspaceCreationRoot("/data");
        broker.setProviderOptions(Map.of("git-clone-tenant", "t", "git-clone-actor", "a", "git-clone-version", "v",
                "git-clone-relay", "/relay", "git-clone-relay-id", "1:2", "git-clone-sha256", "a".repeat(64),
                "git-clone-max-bytes", "1024"));
        var factory = mock(LocalGitCloneSupervisor.Factory.class);
        var supervisor = mock(LocalGitCloneSupervisor.class);
        ManagedGitCloneConfiguration.CloneEgress route = (tenant, actor, version, socket, id) -> true;
        var live = new AtomicReference<>(sample("2", MOUNT.replace("42 ", "43 ")));
        var capacity = new LinuxExt4CloneCapacity(pin(1024, 2), live::get);
        assertThat(ManagedGitCloneConfiguration.grant(settings, route, capacity, factory)).isNull();
        verifyNoInteractions(factory);
        when(factory.createCloneSupervisor(settings)).thenReturn(supervisor);
        when(supervisor.available()).thenReturn(true);
        live.set(sample("2", MOUNT));
        var grant = ManagedGitCloneConfiguration.grant(settings, route, capacity, factory);
        assertThat(grant.allows("t", "a")).isTrue();
        live.set(sample("1", MOUNT));
        assertThat(grant.allows("t", "a")).isFalse();
        live.set(sample("2", MOUNT));
        when(supervisor.available()).thenReturn(false);
        assertThat(grant.allows("t", "a")).isFalse();
    }

    @Test
    void comparesWholeSectorsWithoutMultiplicationOrRoundingUp() throws InterruptedException {
        var probeThread = new AtomicReference<Thread>();
        var capacity = new LinuxExt4CloneCapacity(pin(1535, 2), () -> {
            probeThread.set(Thread.currentThread());
            return sample("2", MOUNT);
        });
        assertThat(capacity.hardLimit(ROOT, 1535)).isTrue();
        probeThread.get().join();
        assertThat(capacity.hardLimit(ROOT, 1536)).isFalse();
        assertThat(capacity.hardLimit(ROOT.resolve("."), 1535)).isFalse();
        for (int attempt = 0; attempt < 5; attempt++) {
            assertThat(capacity.hardLimit(ROOT, 1535)).isTrue();
            probeThread.get().join();
        }
        assertThat(new LinuxExt4CloneCapacity(null).hardLimit(ROOT, 1024)).isFalse();
        for (long count : new long[] {0, -1, 3, Long.MAX_VALUE}) {
            var invalid = new LinuxExt4CloneCapacity(pin(1535, count), () -> sample(Long.toString(count), MOUNT));
            assertThat(invalid.hardLimit(ROOT, 1535)).isFalse();
        }
        for (String size : new String[] {"0", "02", "2 ", "+2", "3", "18446744073709551616"}) {
            assertThat(sample(size, MOUNT).matches(pin(1535, 2))).isFalse();
        }
    }

    @Test
    void rejectsChangedHostDiskOrRoot() {
        var expected = pin(1024, 2);
        String boot = BOOT.toString();
        Path other = Path.of("/dev/sdb1");
        for (Evidence changed : new Evidence[] {
                new Evidence(boot, "mnt:[123]", "8:1", 2, "7", "2", NODE, other, NODE, MOUNT),
                new Evidence(boot, "mnt:[123]", "8:1", 2, "7", "2", NODE, NODE, other, MOUNT),
                new Evidence("other", "mnt:[123]", "8:1", 2, "7", "2", NODE, NODE, NODE, MOUNT),
                new Evidence(boot, "mnt:[124]", "8:1", 2, "7", "2", NODE, NODE, NODE, MOUNT),
                new Evidence(boot, "mnt:[123]", "8:2", 2, "7", "2", NODE, NODE, NODE, MOUNT),
                new Evidence(boot, "mnt:[123]", "8:1", 3, "7", "2", NODE, NODE, NODE, MOUNT),
                new Evidence(boot, "mnt:[123]", "8:1", 2, "8", "2", NODE, NODE, NODE, MOUNT)}) {
            assertThat(changed.matches(expected)).isFalse();
        }
        assertThat(LinuxExt4CloneCapacity.device(0x100801L)).isEqualTo("8:257");
    }

    @Test
    void requiresUniqueWholePrivateWritableMount() {
        String other = "43 1 8:2 / /data2 rw - ext4 /dev/sda2 rw\n";
        var expected = pin(1024, 2);
        assertThat(sample("2", MOUNT + other).matches(expected)).isTrue();
        assertThat(sample("2", MOUNT + other.replace("rw -", "rw shared:1 -")).matches(expected)).isTrue();
        assertThat(sample("2", MOUNT.replace("/dev/sda1", "/dev/disk/by-uuid/1234")).matches(expected)).isTrue();
        for (String table : new String[] {"", "broken\n", other, MOUNT + MOUNT,
                MOUNT + other.replace("8:2", "8:1"), MOUNT + other.replace("data2", "data/sub"),
                MOUNT + other.replace("data2", "data"), MOUNT.replace(" / ", " /sub "),
                MOUNT.replace(" - ", " shared:1 - "), MOUNT.replace("ext4", "xfs"),
                MOUNT.replace("8:1", "8:2"), MOUNT.replace("rw,relatime", "ro"),
                MOUNT.replace("rw,errors", "ro,errors")}) {
            assertThat(sample("2", table).matches(expected)).as(table).isFalse();
        }
    }

    @Test
    void neverReusesSuccessAfterFailureOrTimeout() {
        var mode = new AtomicReference<>("ok");
        var release = new CountDownLatch(1);
        var capacity = new LinuxExt4CloneCapacity(pin(1024, 2), () -> {
            if (mode.get().equals("error")) {
                throw new IOException();
            }
            if (mode.get().equals("slow")) {
                release.await();
            }
            return sample("2", MOUNT);
        });
        assertThat(capacity.hardLimit(ROOT, 1024)).isTrue();
        mode.set("error");
        assertThat(capacity.hardLimit(ROOT, 1024)).isFalse();
        mode.set("slow");
        assertThat(capacity.hardLimit(ROOT, 1024)).isFalse();
        mode.set("ok");
        release.countDown();
        assertThat(capacity.hardLimit(ROOT, 1024)).isTrue();
    }

    @Test
    void rejectsEvidenceSampledAfterTheDeadline() {
        assertThat(completedProbe(600_000_000L, false)).isFalse();
    }

    @Test
    void rejectsCancellationAfterTimelySampling() {
        assertThat(completedProbe(1L, false)).isTrue();
        try {
            assertThat(completedProbe(1L, true)).isFalse();
            assertThat(Thread.currentThread().isInterrupted()).isTrue();
        } finally {
            Thread.interrupted();
        }
    }

    private static boolean completedProbe(long sampledAt, boolean cancel) {
        var probeThread = new AtomicReference<Thread>();
        var started = new CountDownLatch(1);
        var callerCalls = new AtomicLong();
        LongSupplier clock = () -> {
            if (Thread.currentThread() == probeThread.get()) {
                return sampledAt;
            }
            if (callerCalls.getAndIncrement() == 0) {
                return 0L;
            }
            try {
                started.await();
                probeThread.get().join();
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                throw new AssertionError(interrupted);
            }
            if (cancel) {
                Thread.currentThread().interrupt();
            }
            return sampledAt;
        };
        var capacity = new LinuxExt4CloneCapacity(pin(1024, 2), () -> {
            probeThread.set(Thread.currentThread());
            started.countDown();
            return sample("2", MOUNT);
        }, clock);
        return capacity.hardLimit(ROOT, 1024);
    }

    @Test
    void cancelledCallerSkipsTheProbe() {
        var clockReads = new AtomicLong();
        var capacity = new LinuxExt4CloneCapacity(pin(1024, 2), () -> sample("2", MOUNT), clockReads::incrementAndGet);
        try {
            Thread.currentThread().interrupt();
            assertThat(capacity.hardLimit(ROOT, 1024)).isFalse();
            assertThat(Thread.currentThread().isInterrupted()).isTrue();
        } finally {
            Thread.interrupted();
        }
        // The caller sets the deadline synchronously before scheduling the probe.
        assertThat(clockReads.get()).isZero();
    }

    @Test
    void limitsRepeatedWarningsWithoutHidingOtherCauses() {
        var logger = Logger.getLogger(LinuxExt4CloneCapacity.class.getName());
        var handler = mock(Handler.class);
        var evidence = new AtomicReference<>(sample("1", MOUNT));
        var capacity = new LinuxExt4CloneCapacity(pin(1024, 2), () -> {
            if (evidence.get() == null) {
                throw new IOException("unavailable");
            }
            return evidence.get();
        });
        logger.addHandler(handler);
        try {
            for (int attempt = 0; attempt < 2; attempt++) {
                assertThat(capacity.hardLimit(ROOT, 512)).isFalse();
                assertThat(capacity.hardLimit(ROOT, 1024)).isFalse();
            }
            evidence.set(null);
            assertThat(capacity.hardLimit(ROOT, 1024)).isFalse();
        } finally {
            logger.removeHandler(handler);
        }
        var records = ArgumentCaptor.forClass(LogRecord.class);
        verify(handler, times(3)).publish(records.capture());
        assertThat(records.getAllValues()).extracting(LogRecord::getMessage).containsExactly(
                "Clone capacity check skipped: request does not match the pinned partition.",
                "Clone capacity denied: evidence does not match the pinned identity.",
                "Clone capacity probe failed.");
        assertThat(records.getValue().getThrown()).hasCauseInstanceOf(IOException.class);
    }

    @Test
    void timedOutProbesKeepTheirSlotsUntilTheyExit() throws Exception {
        var probes = new ConcurrentLinkedQueue<Thread>();
        var entered = new CountDownLatch(4);
        var release = new CompletableFuture<Void>();
        var capacity = new LinuxExt4CloneCapacity(pin(1024, 2), () -> {
            probes.add(Thread.currentThread());
            entered.countDown();
            release.join(); // Simulate a kernel read that ignores interruption.
            return sample("2", MOUNT);
        });
        var factory = Thread.ofVirtual().name("capacity-caller-", 0).factory();
        try (var callers = Executors.newThreadPerTaskExecutor(factory)) {
            Callable<Boolean> check = () -> capacity.hardLimit(ROOT, 1024);
            for (var result : callers.invokeAll(Collections.nCopies(4, check))) {
                assertThat(result.get()).isFalse();
            }
            assertThat(entered.await(5, TimeUnit.SECONDS)).isTrue();
            assertThat(probes).hasSize(4);
            assertThat(capacity.hardLimit(ROOT, 1024)).isFalse();
            assertThat(probes).hasSize(4);
        } finally {
            release.complete(null);
            for (var probe : probes) {
                probe.join();
            }
        }
        assertThat(capacity.hardLimit(ROOT, 1024)).isTrue();
        assertThat(probes).hasSize(5);
    }

    @Test
    void distinguishesNoncanonicalRootAndRootService(@TempDir Path temp) throws IOException {
        Path root = temp.toRealPath();
        assertThatIOException().isThrownBy(() -> LinuxExt4CloneCapacity.rootAttributes(root.resolve("."), 1000))
                .withMessage("Noncanonical Clone root");
        assertThatIOException().isThrownBy(() -> LinuxExt4CloneCapacity.rootAttributes(root, 0))
                .withMessage("Invalid Clone service UID");
    }

    @Test
    void rejectsUnprotectedAncestorOfPrivateRoot(@TempDir Path temp) throws IOException {
        Assumptions.assumeTrue(temp.getFileSystem().supportedFileAttributeViews().contains("unix"));
        Path root = temp.toRealPath();
        int uid = (int) Files.getAttribute(root, "unix:uid");
        Assumptions.assumeTrue(uid > 0);
        Files.setPosixFilePermissions(root, PosixFilePermissions.fromString("rwx------"));
        assertThatIOException().isThrownBy(() -> LinuxExt4CloneCapacity.rootAttributes(root, uid))
                .withMessage("Unprotected Clone ancestor");
    }

    @Test
    void inspectsRealHostAndFailsClosedOutsideThePinnedPartition() throws IOException {
        Assumptions.assumeTrue("Linux".equals(System.getProperty("os.name")));
        Path root = Files.createTempDirectory("d47-root");
        try {
            var expected = new Expected(root, 512, UUID.randomUUID(), 1, 1, "1:1", 1,
                    UUID.randomUUID(), UUID.randomUUID(), 1);
            assertThat(new LinuxExt4CloneCapacity(expected).hardLimit(root, 512)).isFalse();
        } finally {
            Files.delete(root);
        }
    }
}
