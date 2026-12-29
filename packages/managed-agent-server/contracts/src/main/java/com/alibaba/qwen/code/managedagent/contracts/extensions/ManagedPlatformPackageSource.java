package com.alibaba.qwen.code.managedagent.contracts.extensions;

import java.util.List;
import java.util.Map;

/** The deployment's own packages. Every new Session carries all of them, whoever creates it. */
public interface ManagedPlatformPackageSource extends ManagedExtensionSource {
    /** Empty turns platform packages off. */
    List<Entry> platformPackages();

    record Entry(Reference reference, ManagedExtensionPackages.Target target, Map<String, String> settings) {
        public Entry {
            settings = settings == null ? Map.of() : Map.copyOf(settings);
        }

        @Override
        public String toString() {
            return "Entry[reference=" + reference + ", target=" + target + ", settings=redacted]";
        }
    }
}
