package com.alibaba.qwen.code.managedagent.contracts.persistence;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.Test;

import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class ManagedHistoryMaintenanceRecordsTest {
    private final ObjectMapper json = new ObjectMapper();

    @Test
    void requiresDurableCandidateBeforeACompressedTerminalOutcome() {
        ObjectNode admitted = record("admitted", "admitted", 0);
        ObjectNode generating = record("generating", "running", 1);
        ObjectNode candidate = record("candidate", "running", 1);
        candidate.set("candidateRef", ref("candidate"));
        ObjectNode settled = candidate.deepCopy().put("phase", "settled")
                .put("outcome", "compressed").put("compactionRevision", 8);
        settled.withObject("/run").put("state", "settled");
        assertThat(ManagedHistoryMaintenanceRecords.isStart(admitted)).isTrue();
        assertThat(ManagedHistoryMaintenanceRecords.isSuccessor(admitted, generating)).isTrue();
        assertThat(ManagedHistoryMaintenanceRecords.isSuccessor(generating, candidate)).isTrue();
        assertThat(ManagedHistoryMaintenanceRecords.isSuccessor(candidate, settled)).isTrue();
        assertThat(ManagedHistoryMaintenanceRecords.isSuccessor(generating, settled)).isFalse();
        assertThat(ManagedHistoryMaintenanceRecords.isSuccessor(settled, settled)).isFalse();
    }

    @Test
    void regenerationKeepsItsHistoryAndRequestPin() {
        ObjectNode generating = record("generating", "running", 1);
        ObjectNode retry = generating.deepCopy().put("attempt", 2);
        assertThat(ManagedHistoryMaintenanceRecords.isSuccessor(generating, retry)).isTrue();
        retry.put("historyCutSequence", 7);
        assertThat(ManagedHistoryMaintenanceRecords.isSuccessor(generating, retry)).isFalse();
    }

    @Test
    void newOperationsCarryStatisticsWithoutMigratingLegacyChains() {
        ObjectNode legacy = record("admitted", "admitted", 0);
        ObjectNode current = legacy.deepCopy().put("schemaVersion", 2).putNull("modelStatsRef");
        assertThat(ManagedHistoryMaintenanceRecords.isStart(current)).isTrue();
        ObjectNode generating = record("generating", "running", 1).put("schemaVersion", 2).putNull("modelStatsRef");
        assertThat(ManagedHistoryMaintenanceRecords.isSuccessor(current, generating)).isTrue();
        assertThat(ManagedHistoryMaintenanceRecords.isSuccessor(legacy, generating)).isFalse();
        ObjectNode candidate = generating.deepCopy().put("phase", "candidate");
        candidate.set("candidateRef", ref("candidate"));
        candidate.set("modelStatsRef", ref("statistics").put("kind", ManagedModelDiagnostics.STATS_KIND));
        assertThat(ManagedHistoryMaintenanceRecords.isSuccessor(generating, candidate)).isTrue();
        candidate.withObject("/modelStatsRef").put("kind", ManagedModelDiagnostics.MAIN_KIND);
        assertThatThrownBy(() -> ManagedHistoryMaintenanceRecords.requireRecord(candidate))
                .isInstanceOf(ManagedExtensionRecords.InvalidRecordException.class);
    }

    @Test
    void v3CarriesApiErrorDetailOnlyOnFailedSettlement() {
        ObjectNode active = record("generating", "running", 1).put("schemaVersion", 3).putNull("modelStatsRef")
                .putNull("apiErrorDetail");
        ManagedHistoryMaintenanceRecords.requireRecord(active);
        ObjectNode failed = record("settled", "failed", 1).put("schemaVersion", 3).putNull("modelStatsRef")
                .put("outcome", "failed").put("failureCode", "context_compression_failed")
                .put("apiErrorDetail", "HTTP 429 (rate-limit)");
        ManagedHistoryMaintenanceRecords.requireRecord(failed);
        assertThat(ManagedHistoryMaintenanceRecords.isSuccessor(active, failed)).isTrue();
        ObjectNode activeWithDetail = active.deepCopy().put("apiErrorDetail", "unexpected");
        assertThatThrownBy(() -> ManagedHistoryMaintenanceRecords.requireRecord(activeWithDetail))
                .isInstanceOf(ManagedExtensionRecords.InvalidRecordException.class);
        ObjectNode noop = failed.deepCopy().put("outcome", "noop").putNull("failureCode")
                .put("apiErrorDetail", "unexpected");
        noop.withObject("/run").put("state", "settled");
        assertThatThrownBy(() -> ManagedHistoryMaintenanceRecords.requireRecord(noop))
                .isInstanceOf(ManagedExtensionRecords.InvalidRecordException.class);
    }

    @Test
    void noopAndKnownFailureCannotCarryACompactionRevision() {
        for (String outcome : List.of("noop", "failed")) {
            ObjectNode settled = record("settled", outcome.equals("failed") ? "failed" : "settled", 1);
            settled.put("outcome", outcome);
            if ("failed".equals(outcome)) {
                settled.put("failureCode", "model_failed");
            }
            ManagedHistoryMaintenanceRecords.requireRecord(settled);
            settled.put("compactionRevision", 8);
            assertThatThrownBy(() -> ManagedHistoryMaintenanceRecords.requireRecord(settled))
                    .isInstanceOf(ManagedExtensionRecords.InvalidRecordException.class);
        }
    }

    private ObjectNode record(String phase, String state, int attempt) {
        ObjectNode body = json.createObjectNode().put("schemaVersion", 1)
                .put("kind", "context_compression").put("operationId", "operation")
                .put("expectedCompactionRevision", 0).put("historyCutSequence", 5)
                .put("phase", phase).put("attempt", attempt);
        body.set("requestRef", ref("request"));
        for (String key : List.of("candidateRef", "outcome", "failureCode", "compactionRevision")) {
            body.putNull(key);
        }
        ObjectNode run = body.putObject("run").put("state", state);
        for (String key : List.of("reason", "definition", "executionCallId", "effectId", "dispatchId",
                "deliveryId", "execution", "runtime", "delivery")) {
            run.putNull(key);
        }
        return body;
    }

    private ObjectNode ref(String id) {
        return json.createObjectNode().put("resourceId", id).put("kind", "managed-message")
                .put("schemaVersion", 1).put("byteLength", 2).put("digest", "a".repeat(64));
    }
}
