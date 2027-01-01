package com.alibaba.qwen.code.managedagent.repository;

import org.apache.commons.codec.digest.MurmurHash3;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HexFormat;
import java.util.List;
import java.util.stream.IntStream;

public record AutomationShards(List<Integer> ids) {
    public static final AutomationShards ALL = new AutomationShards(IntStream.range(0, 256).boxed().toList());

    public AutomationShards {
        ids = List.copyOf(ids);
    }

    public static int shardFor(String scheduleId) {
        if (!scheduleId.startsWith("asch_") || scheduleId.length() < 7
                || !HexFormat.isHexDigit(scheduleId.charAt(5))
                || !HexFormat.isHexDigit(scheduleId.charAt(6))) {
            return 0;
        }
        return HexFormat.fromHexDigits(scheduleId, 5, 7);
    }

    public static AutomationShards ownedBy(List<String> owners, String owner) {
        if (!owners.contains(owner)) {
            return new AutomationShards(List.of());
        }
        if (owners.size() == 1) {
            return ALL;
        }
        // Rendezvous scores do not depend on membership. Missing a peer can
        // add duplicate scans, but cannot make the winning node drop its shard.
        byte[] local = owner.getBytes(StandardCharsets.UTF_8);
        var owned = new ArrayList<>(ALL.ids());
        for (String peer : owners) {
            if (peer.equals(owner)) {
                continue;
            }
            byte[] remote = peer.getBytes(StandardCharsets.UTF_8);
            owned.removeIf(id -> {
                int mine = MurmurHash3.hash32x86(local, 0, local.length, id);
                int theirs = MurmurHash3.hash32x86(remote, 0, remote.length, id);
                return theirs > mine || (theirs == mine && peer.compareTo(owner) < 0);
            });
            if (owned.isEmpty()) {
                break;
            }
        }
        return new AutomationShards(owned);
    }

    public boolean isEmpty() {
        return ids.isEmpty();
    }
}
