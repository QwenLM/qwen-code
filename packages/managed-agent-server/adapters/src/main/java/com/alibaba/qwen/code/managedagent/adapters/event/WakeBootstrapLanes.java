package com.alibaba.qwen.code.managedagent.adapters.event;

import org.apache.commons.lang3.StringUtils;

import java.util.ArrayList;
import java.util.List;
import java.util.Objects;

/**
 * Deterministic sharding for the shared wake-bootstrap LiteTopic lane (#14251).
 * When {@code shards == 1}, the configured base name is used directly for
 * backward compatibility; when {@code shards > 1}, wakes are partitioned across
 * {@code <base>-0 .. <base>-(shards - 1)} by Session id so a single node crash
 * holding an unacknowledged wake only stalls one shard instead of the cluster.
 */
public final class WakeBootstrapLanes {
    public static final int DEFAULT_SHARDS = 16;
    public static final int MAX_SHARDS = 256;
    static final int MAX_LITE_TOPIC_LENGTH = 64;

    private WakeBootstrapLanes() {
    }

    public static void validate(String baseLiteTopic, int shards) {
        if (StringUtils.isBlank(baseLiteTopic)) {
            throw new IllegalStateException(
                    "qwen.managed-agent.event-transport.wake-bootstrap-lite-topic must be set"
                            + " when event-transport is enabled");
        }
        if (shards < 1 || shards > MAX_SHARDS) {
            throw new IllegalStateException(
                    "qwen.managed-agent.event-transport.wake-bootstrap-shards must be between 1 and "
                            + MAX_SHARDS + " (got " + shards + ")");
        }
        String base = baseLiteTopic.trim();
        String longest = shardTopic(base, shards, shards - 1);
        if (longest.length() > MAX_LITE_TOPIC_LENGTH) {
            throw new IllegalStateException(
                    "qwen.managed-agent.event-transport.wake-bootstrap-lite-topic " + longest
                            + " exceeds the " + MAX_LITE_TOPIC_LENGTH
                            + "-character lite-topic limit; shorten the base name or reduce wake-bootstrap-shards");
        }
    }

    public static List<String> liteTopics(String baseLiteTopic, int shards) {
        validate(baseLiteTopic, shards);
        String base = baseLiteTopic.trim();
        if (shards == 1) {
            return List.of(base);
        }
        List<String> topics = new ArrayList<>(shards);
        for (int shard = 0; shard < shards; shard++) {
            topics.add(shardTopic(base, shards, shard));
        }
        return List.copyOf(topics);
    }

    public static String liteTopicFor(String baseLiteTopic, int shards, String sessionId) {
        validate(baseLiteTopic, shards);
        return liteTopicForValidated(baseLiteTopic.trim(), shards, sessionId);
    }

    static String liteTopicForValidated(String trimmedBase, int shards, String sessionId) {
        if (shards == 1) {
            return trimmedBase;
        }
        Objects.requireNonNull(sessionId, "sessionId");
        int hash = sessionId.hashCode();
        int spread = hash ^ (hash >>> 16);
        int shard = Math.floorMod(spread, shards);
        return shardTopic(trimmedBase, shards, shard);
    }

    private static String shardTopic(String trimmedBase, int shards, int shard) {
        return shards == 1 ? trimmedBase : trimmedBase + "-" + shard;
    }
}
