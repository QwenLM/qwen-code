package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import lombok.Getter;
import lombok.Setter;

import java.time.Duration;

/** Configuration properties under {@code qwen.managed-agent.personal-worker.*}. */
@Getter
@Setter
public class PersonalWorkerSettings implements ManagedAgentSettings.PersonalWorker {
    private boolean enabled;
    private int maxNodesPerActor = 16;
    private int maxNodesPerTenant;
    private Duration pairingTtl = Duration.ofMinutes(10);
    private Duration enrollmentTokenTtl = Duration.ofMinutes(15);
    private Duration pollHoldTimeout = Duration.ofSeconds(25);
    private Duration offlineGracePeriod = Duration.ofSeconds(45);
    private int maxQueueDepthPerNode = 64;
    private Duration requestTtl = Duration.ofSeconds(120);
    private int maxPayloadBytes = 1_048_576;
    private int minProtocolVersion = 1;
    private String minClientVersion = "";
    private boolean allowAnonymousDevicePairing = true;
}
