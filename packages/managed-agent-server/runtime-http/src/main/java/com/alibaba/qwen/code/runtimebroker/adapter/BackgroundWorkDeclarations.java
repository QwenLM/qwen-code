package com.alibaba.qwen.code.runtimebroker.adapter;

import java.net.http.HttpHeaders;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Set;

/**
 * The Workers whose latest answer declared that they supervise work that outlives its call. It is not saved with
 * the binding, because another version of the Worker can start in the same place.
 */
final class BackgroundWorkDeclarations {
    private static final String HEADER = "X-Qwen-Managed-Background-Work";
    private static final int MAX_LEASES = 4096;

    private final Set<String> leases = Collections.newSetFromMap(Collections.synchronizedMap(
            new LinkedHashMap<>(16, 0.75f, true) {
                @Override
                protected boolean removeEldestEntry(Map.Entry<String, Boolean> eldest) {
                    return size() > MAX_LEASES;
                }
            }));

    void record(String leaseId, HttpHeaders headers) {
        if ("1".equals(headers.firstValue(HEADER).orElse(null))) {
            leases.add(leaseId);
        } else {
            leases.remove(leaseId);
        }
    }

    boolean contains(String leaseId) {
        return leases.contains(leaseId);
    }
}
