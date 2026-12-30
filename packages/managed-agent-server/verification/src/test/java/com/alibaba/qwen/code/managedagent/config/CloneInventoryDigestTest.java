package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.config.CloneAuthorizationConfiguration.Inventory;
import com.alibaba.qwen.code.managedagent.config.CloneEgressLease.Binding;
import com.alibaba.qwen.code.managedagent.config.LinuxExt4CloneCapacity.Expected;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledOnOs;
import org.junit.jupiter.api.condition.OS;

import java.nio.file.Path;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;

class CloneInventoryDigestTest {
    @Test
    @EnabledOnOs({OS.LINUX, OS.MAC})
    void commitsBothOrderedTuplesIncludingPartitionAndPolicy() {
        var boot = UUID.randomUUID();
        var partition = UUID.randomUUID();
        var filesystem = UUID.randomUUID();
        var binding = new Binding("tenant", "actor", "version", "a".repeat(64), Path.of("/relay"), "1:2",
                "host", boot.toString(), "instance", "b".repeat(64), 7);
        var disk = new Expected(Path.of("/data"), 1024, boot, 11, 12, "8:1", 13, partition, filesystem, 2);
        assertThat(CloneInventoryDigest.of(new Inventory(binding, disk))).isEqualTo(ManagedSchemaKeys.key(
                "clone-inventory-v1", "tenant", "actor", "version", "a".repeat(64), "/relay", "1:2", "host",
                boot.toString(), "instance", "b".repeat(64), "7", "/data", "1024", boot.toString(), "11", "12",
                "8:1", "13", partition.toString(), filesystem.toString(), "2"));
    }
}
