package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.config.CloneAuthorizationConfiguration.Inventory;
import com.alibaba.qwen.code.managedagent.config.CloneEgressLease.Binding;
import com.alibaba.qwen.code.managedagent.config.LinuxExt4CloneCapacity.Expected;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledOnOs;
import org.junit.jupiter.api.condition.OS;

import java.nio.file.Path;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatIllegalArgumentException;

class CloneInventoryDigestTest {
    @Test
    @EnabledOnOs({OS.LINUX, OS.MAC})
    void commitsBothOrderedTuplesIncludingPartitionAndPolicy() {
        var boot = UUID.fromString("11111111-1111-1111-1111-111111111111");
        var partition = UUID.fromString("22222222-2222-2222-2222-222222222222");
        var filesystem = UUID.fromString("33333333-3333-3333-3333-333333333333");
        var inventory = new Inventory(binding(boot, Path.of("/relay")), new Expected(Path.of("/data"), 1024,
                boot, 11, 12, "8:1", 13, partition, filesystem, 2));
        assertThat(CloneInventoryDigest.of(inventory))
                .isEqualTo("9748bc279cf207b2d1ec4d389d1e6cfdb5137ca3d78d1677d7c27cca67ca2529");
    }

    @Test
    @EnabledOnOs({OS.LINUX, OS.MAC})
    void refusesIncompleteOrMismatchedInventoriesWithIllegalArgument() {
        var boot = UUID.randomUUID();
        var partition = UUID.randomUUID();
        var filesystem = UUID.randomUUID();
        var goodBinding = binding(boot, Path.of("/relay"));
        var goodDisk = new Expected(Path.of("/data"), 1024, boot, 11, 12, "8:1", 13, partition, filesystem, 2);
        assertThatIllegalArgumentException().isThrownBy(() -> CloneInventoryDigest.of(null));
        assertThatIllegalArgumentException()
                .isThrownBy(() -> CloneInventoryDigest.of(new Inventory(null, goodDisk)));
        assertThatIllegalArgumentException()
                .isThrownBy(() -> CloneInventoryDigest.of(new Inventory(goodBinding, null)));
        assertThatIllegalArgumentException().isThrownBy(() -> CloneInventoryDigest.of(new Inventory(
                binding(boot, Path.of("/relay")), new Expected(null, 1024, boot, 11, 12, "8:1", 13,
                        partition, filesystem, 2))));
        assertThatIllegalArgumentException().isThrownBy(() -> CloneInventoryDigest.of(new Inventory(
                binding(boot, Path.of("/relay")), new Expected(Path.of("/data"), 1024, null, 11, 12, "8:1",
                        13, partition, filesystem, 2))));
        assertThatIllegalArgumentException().isThrownBy(() -> CloneInventoryDigest.of(new Inventory(
                binding(boot, Path.of("/relay")), new Expected(Path.of("/data"), 1024, boot, 11, 12, null,
                        13, partition, filesystem, 2))));
        assertThatIllegalArgumentException().isThrownBy(() -> CloneInventoryDigest.of(new Inventory(
                binding(boot, Path.of("/relay")), new Expected(Path.of("/data"), 1024, boot, 11, 12, "8:1",
                        13, null, filesystem, 2))));
        assertThatIllegalArgumentException().isThrownBy(() -> CloneInventoryDigest.of(new Inventory(
                binding(boot, Path.of("/relay")), new Expected(Path.of("/data"), 1024, boot, 11, 12, "8:1",
                        13, partition, null, 2))));
        assertThatIllegalArgumentException().isThrownBy(() -> CloneInventoryDigest.of(new Inventory(
                binding(boot, Path.of("/relay")), new Expected(Path.of("relative"), 1024, boot, 11, 12,
                        "8:1", 13, partition, filesystem, 2))));
        assertThatIllegalArgumentException().isThrownBy(() -> CloneInventoryDigest.of(new Inventory(
                binding(boot, Path.of("/relay")), new Expected(Path.of("/data/../other"), 1024, boot, 11,
                        12, "8:1", 13, partition, filesystem, 2))));
        assertThatIllegalArgumentException().isThrownBy(() -> CloneInventoryDigest.of(new Inventory(
                binding(boot, Path.of("/relay")), new Expected(Path.of("/data"), 1024,
                        UUID.randomUUID(), 11, 12, "8:1", 13, partition, filesystem, 2))));
        var invalidBinding = new Binding("tenant", "actor", "version", "bad", Path.of("/relay"), "1:2",
                "host", boot.toString(), "instance", "b".repeat(64), 7);
        assertThatIllegalArgumentException().isThrownBy(() ->
                CloneInventoryDigest.of(new Inventory(invalidBinding, goodDisk)));
        assertThatIllegalArgumentException().isThrownBy(() -> CloneInventoryDigest.of(new Inventory(
                binding(boot, Path.of("/../relay")), goodDisk)));
    }

    private static Binding binding(UUID boot, Path socket) {
        return new Binding("tenant", "actor", "version", "a".repeat(64), socket, "1:2", "host",
                boot.toString(), "instance", "b".repeat(64), 7);
    }
}
