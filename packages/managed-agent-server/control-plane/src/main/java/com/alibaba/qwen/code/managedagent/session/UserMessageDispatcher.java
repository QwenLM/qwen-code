package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.ManagedUserMessageStore;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;

@Component
public class UserMessageDispatcher {
    private static final Logger LOG = LoggerFactory.getLogger(UserMessageDispatcher.class);
    // Closing a Session withdraws its queued messages in the same transaction, so the retirement round only
    // repairs what that missed and need not run on every tick.
    private static final int RETIREMENT_TICKS = 10;
    private final ManagedUserMessageStore messages;
    private final ManagedAgentService sessions;
    private final HarnessConnector harness;
    private final ExecutorService executor;
    private final Set<String> inFlight = ConcurrentHashMap.newKeySet();
    private int ticks;

    public UserMessageDispatcher(ManagedUserMessageStore messages, ManagedAgentService sessions,
            HarnessConnector harness) {
        this(messages, sessions, harness, null);
    }

    @Autowired
    public UserMessageDispatcher(ManagedUserMessageStore messages, ManagedAgentService sessions,
            HarnessConnector harness,
            @Qualifier("managedAgentExecutor") ExecutorService executor) {
        this.messages = messages;
        this.sessions = sessions;
        this.harness = harness;
        this.executor = executor;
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
            String tenant = session.get("tenant");
            String sessionId = session.get("session");
            if (executor == null) {
                startSession(tenant, sessionId);
                continue;
            }
            String key = tenant + "\0" + sessionId;
            if (!inFlight.add(key)) {
                continue;
            }
            try {
                executor.execute(() -> {
                    try {
                        startSession(tenant, sessionId);
                    } finally {
                        inFlight.remove(key);
                    }
                });
            } catch (RuntimeException rejected) {
                inFlight.remove(key);
                LOG.debug("User message dispatch skipped for Session {}", sessionId, rejected);
            }
        }
    }

    private void startSession(String tenant, String sessionId) {
        try {
            messages.startNext(tenant, sessionId, sessions::submitTurn);
        } catch (ManagedAgentException unavailable) {
            LOG.debug("User message dispatch deferred for Session {}", sessionId, unavailable);
        } catch (RuntimeException failure) {
            LOG.warn("User message dispatch failed for Session {}", sessionId, failure);
        } finally {
            messages.attempted(tenant, sessionId);
        }
    }
}
