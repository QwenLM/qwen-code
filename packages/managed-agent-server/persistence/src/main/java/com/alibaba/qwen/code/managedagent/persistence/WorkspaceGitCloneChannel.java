package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.workspace.LocalGitCloneSupervisor;
import com.alibaba.qwen.code.managedagent.contracts.workspace.LocalGitCloneSupervisor.Domain;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitJournal.Entry;
import com.fasterxml.jackson.core.JsonParser;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.SerializationFeature;

import java.io.IOException;
import java.util.Map;
import java.util.Objects;

public final class WorkspaceGitCloneChannel {
    private static final ObjectMapper JSON = new ObjectMapper().enable(SerializationFeature.ORDER_MAP_ENTRIES_BY_KEYS)
            .enable(JsonParser.Feature.STRICT_DUPLICATE_DETECTION).enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS);
    private final LocalGitCloneSupervisor supervisor;
    private final String version;
    private final ThreadLocal<Entry> stopped = new ThreadLocal<>();

    public WorkspaceGitCloneChannel(LocalGitCloneSupervisor supervisor, String version) {
        this.supervisor = Objects.requireNonNull(supervisor);
        require(!version.isBlank());
        this.version = version;
    }

    public WorkspaceGitCloneLedger ledger(WorkspaceGitJournal journal) {
        return new WorkspaceGitCloneLedger(journal, supervisor.hostId(), supervisor.bootId(), this::proof);
    }

    public boolean verify(Entry entry, Map<String, Object> proof) {
        return entry.cloneJob() && !proof.isEmpty() && proof.equals(proof(entry));
    }

    private Map<String, Object> proof(Entry entry) {
        var facts = (Map<?, ?>) entry.data().get("evidence");
        Entry bound = stopped.get();
        if (!facts.containsKey("isolationId")) {
            // Cancellation closes the isolation CAS. A running claim needs a local rejection before dispatch.
            if (("cancelling".equals(entry.state()) || entry.equals(bound))
                    && ((Map<?, ?>) entry.data().get("intent")).containsKey("receiptKey")
                    && supervisor.hostId().equals(facts.get("hostId")) && supervisor.bootId().equals(facts.get("bootId"))) {
                return Map.of("operationId", entry.operationId(), "generation", Math.toIntExact(entry.generation()),
                        "executionId", facts.get("executionId"), "hostId", supervisor.hostId(),
                        "bootId", supervisor.bootId(), "kind", "notDispatched");
            }
            return Map.of();
        }
        if (bound == null) {
            return Map.of();
        }
        var observed = (Map<?, ?>) bound.data().get("evidence");
        return observed.containsKey("isolationId") && bound.operationId().equals(entry.operationId())
                && bound.generation() == entry.generation()
                && bound.tenant().equals(entry.tenant()) && bound.actor().equals(entry.actor())
                && bound.data().get("intent").equals(entry.data().get("intent"))
                && facts.entrySet().containsAll(observed.entrySet())
                ? Map.of("operationId", bound.operationId(), "generation", Math.toIntExact(bound.generation()),
                        "executionId", observed.get("executionId"), "hostId", supervisor.hostId(),
                        "bootId", supervisor.bootId(), "kind", "exited", "isolationId", observed.get("isolationId"))
                : Map.of();
    }

    public void execute(WorkspaceGitClone service, WorkspaceGitJournal journal, String tenant, String actor, String jobId) {
        require(stopped.get() == null);
        try {
            service.execute(tenant, actor, jobId, ledger(journal), (root, url, progress, cancelled) -> {
                Entry claim = journal.get(tenant, actor, jobId);
                var facts = (Map<?, ?>) claim.data().get("evidence");
                var intent = (Map<?, ?>) claim.data().get("intent");
                require("running".equals(claim.state()) && !facts.containsKey("isolationId")
                        && supervisor.hostId().equals(facts.get("hostId")) && supervisor.bootId().equals(facts.get("bootId"))
                        && url.equals(intent.get("url")) && root.getFileName().toString().equals(intent.get("receiptKey")));
                Domain domain;
                try {
                    require(!cancelled.getAsBoolean());
                    domain = supervisor.reserve(root);
                } catch (RuntimeException rejected) {
                    stopped.set(claim);
                    throw rejected;
                }
                try (domain) {
                    String id = domain.id();
                    Entry bound = journal.move(claim, "running", Map.of("isolationId", id), () -> {});
                    var request = Map.of("protocolVersion", 1, "gitClone", Map.of("protocolVersion", 1,
                            "operation", "cloneStart", "url", url));
                    byte[] reply;
                    try {
                        reply = domain.dispatch(JSON.writeValueAsBytes(request), percent -> {
                            if (percent != 100) {
                                progress.accept(percent);
                            }
                        }, cancelled);
                    } finally {
                        if (domain.sealed() && id.equals(domain.id())) {
                            stopped.set(bound);
                        }
                    }
                    require(stopped.get() != null && reply.length > 0 && reply.length <= 65536 && reply[reply.length - 1] == '\n');
                    var response = JSON.readTree(reply);
                    String head = response.at("/result/gitClone/data/head").textValue();
                    require(head != null && head.matches("[0-9a-f]{40}|[0-9a-f]{64}"));
                    require(response.equals(JSON.valueToTree(Map.of("protocolVersion", 1, "ok", true,
                            "result", Map.of("qwenVersion", version, "gitClone", Map.of("protocolVersion", 1,
                                    "operation", "cloneStart", "data", Map.of("v", 1, "head", head)))))));
                    return head;
                } catch (IOException error) {
                    throw new IllegalStateException("Clone transport unavailable.", error);
                }
            });
        } finally {
            stopped.remove();
        }
    }

    private static void require(boolean condition) {
        if (!condition) {
            throw new IllegalStateException("Clone channel unavailable.");
        }
    }
}
