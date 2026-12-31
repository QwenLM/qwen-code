package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.config.CloneAuthorizationConfiguration.Inventory;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;

final class CloneInventoryDigest {
    private CloneInventoryDigest() {}

    static String of(Inventory inventory) {
        if (inventory == null || inventory.binding() == null || inventory.partition() == null) {
            throw new IllegalArgumentException("Invalid Clone inventory");
        }
        var binding = inventory.binding();
        var disk = inventory.partition();
        if (!binding.valid() || disk.boot() == null || disk.root() == null
                || disk.device() == null || disk.partition() == null || disk.filesystem() == null
                || !disk.boot().toString().equals(binding.bootId())
                || !disk.root().isAbsolute() || !disk.root().equals(disk.root().normalize())) {
            throw new IllegalArgumentException("Invalid Clone inventory");
        }
        return ManagedSchemaKeys.key("clone-inventory-v1", binding.tenant(), binding.actor(), binding.version(),
                binding.workerSha256(), binding.socket().toString(), binding.identity(), binding.hostId(),
                binding.bootId(), binding.instanceId(), binding.policySha256(), Long.toString(binding.generation()),
                disk.root().toString(), Long.toString(disk.maxBytes()), disk.boot().toString(),
                Long.toString(disk.mountNamespace()), Long.toString(disk.mountId()), disk.device(),
                Long.toString(disk.diskSequence()), disk.partition().toString(), disk.filesystem().toString(),
                Long.toString(disk.sectors()));
    }
}
