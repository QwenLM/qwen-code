package com.alibaba.qwen.code.managedagent.repository;

import com.alibaba.qwen.code.managedagent.model.ApiModels;
import com.alibaba.qwen.code.managedagent.model.ApiModels.InputBlock;

import java.util.List;
import java.util.Map;

public interface ManagedUserMessageStore {
    public record Message(String id, long sequence, long revision, String state,
            List<Map<String, Object>> input, String turnId) { }

    public record Receipt(String id, long sequence, long revision, String state,
            String turnId, Long consumedSequence) { }

    public record Snapshot(boolean paused, long queueRevision, List<Message> messages) { }

    public record Command(String action, String messageId, Long expectedRevision, List<InputBlock> input) { }

    public Snapshot queryMessages(String tenant, String actor, String session);

    public Receipt findMessageReceipt(String tenant, String actor, String session, String messageId);

    public Snapshot command(String tenant, String actor, String session, String key, Command command);

    public List<Message> claim(String tenant, String session, String promptId, boolean initialOnly);

    public List<Map<String, String>> readySessions();

    public void attempted(String tenant, String session);

    @FunctionalInterface
    public interface QueuedTurnSubmitter {
        public ApiModels.CommandAdmission submit(String tenantId,
                String actorId, String idempotencyKey, String sessionId,
                List<ApiModels.InputBlock> input);
    }

    public void startNext(String tenant, String session, QueuedTurnSubmitter submitter);

    public void retireClosed();
}
