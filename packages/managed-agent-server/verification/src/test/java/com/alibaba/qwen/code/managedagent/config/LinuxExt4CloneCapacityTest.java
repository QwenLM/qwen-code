package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.config.LinuxExt4CloneCapacity.Evidence;
import com.alibaba.qwen.code.managedagent.config.LinuxExt4CloneCapacity.Expected;
import com.alibaba.qwen.code.managedagent.contracts.workspace.LocalGitCloneSupervisor;
import org.junit.jupiter.api.Test;

import java.io.IOException;
import java.nio.file.Path;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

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
    void comparesWholeSectorsWithoutMultiplicationOrRoundingUp() {
        var capacity = new LinuxExt4CloneCapacity(pin(1535, 2), () -> sample("2", MOUNT));
        assertThat(capacity.hardLimit(ROOT, 1535)).isTrue();
        assertThat(capacity.hardLimit(ROOT, 1536)).isFalse();
        assertThat(capacity.hardLimit(ROOT.resolve("."), 1535)).isFalse();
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
        for (String table : new String[] {"", "broken\n", other, MOUNT + MOUNT,
                MOUNT + other.replace("8:2", "8:1"), MOUNT + other.replace("data2", "data/sub"),
                MOUNT + other.replace("data2", "data"), MOUNT.replace(" / ", " /sub "),
                MOUNT.replace(" - ", " shared:1 - "), MOUNT.replace("ext4", "xfs"),
                MOUNT.replace("sda1", "sda2"), MOUNT.replace("rw,relatime", "ro"),
                MOUNT.replace("rw,errors", "ro,errors")}) {
            assertThat(sample("2", table).matches(expected)).as(table).isFalse();
        }
    }

    @Test
    void neverReusesSuccessAfterFailureOrTimeout() throws InterruptedException {
        var mode = new AtomicReference<>("ok");
        var stopped = new CountDownLatch(1);
        var capacity = new LinuxExt4CloneCapacity(pin(1024, 2), () -> {
            if (mode.get().equals("error")) {
                throw new IOException();
            }
            if (mode.get().equals("slow")) {
                try {
                    Thread.sleep(5000);
                } finally {
                    stopped.countDown();
                }
            }
            return sample("2", MOUNT);
        });
        assertThat(capacity.hardLimit(ROOT, 1024)).isTrue();
        mode.set("error");
        assertThat(capacity.hardLimit(ROOT, 1024)).isFalse();
        mode.set("slow");
        assertThat(capacity.hardLimit(ROOT, 1024)).isFalse();
        assertThat(stopped.await(1, TimeUnit.SECONDS)).isTrue();
    }
}
