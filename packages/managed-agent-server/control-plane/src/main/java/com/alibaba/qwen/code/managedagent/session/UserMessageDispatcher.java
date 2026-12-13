package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.ManagedUserMessageStore;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

@Component
public class UserMessageDispatcher {
    private static final Logger LOG = LoggerFactory.getLogger(UserMessageDispatcher.class);
    // Closing a Session withdraws its queued messages in the same transaction, so the retirement round only
    // repairs what that missed and need not run on every tick.
    private static final int RETIREMENT_TICKS = 10;
    private final ManagedUserMessageStore messages;
    private final ManagedAgentService sessions;
    private final HarnessConnector harness;
    private int ticks;

    public UserMessageDispatcher(ManagedUserMessageStore messages, ManagedAgentService sessions,
            HarnessConnector harness) {
        this.messages = messages;
        this.sessions = sessions;
        this.harness = harness;
    }

    @Scheduled(scheduler = "managedAgentScheduler", fixedDelay = 1000)
    public void dispatch() {
        // An instance without a Harness (a Session Store replica) leaves queue
        // repair to one that can dispatch the recovered message. Availability,
        // not feature negotiation, is the gate, so failover repair starts as
        // soon as a replica has a Harness. Per-replica ownership of a shared
        // datasource stays a follow-up tracked by #19229.
        if (!harness.isAvailable()) {
            return;
        }
        if (ticks++ % RETIREMENT_TICKS == 0) {
            messages.retireClosed();
        }
        for (var session : messages.readySessions()) {
            try {
                messages.startNext(session.get("tenant"), session.get("session"),
                        sessions::submitQueuedTurn);
            } catch (ManagedAgentException unavailable) {
                LOG.debug("User message dispatch deferred for Session {}", session.get("session"), unavailable);
            } catch (RuntimeException failure) {
                LOG.warn("User message dispatch failed for Session {}", session.get("session"), failure);
            } finally {
                messages.attempted(session.get("tenant"), session.get("session"));
            }
        }
    }
}
