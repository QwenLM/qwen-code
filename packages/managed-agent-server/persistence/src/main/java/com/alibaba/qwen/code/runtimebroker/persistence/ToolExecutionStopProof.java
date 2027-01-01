package com.alibaba.qwen.code.runtimebroker.persistence;

import com.alibaba.qwen.code.runtimebroker.RuntimeRecoveryEvidence;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;

/** Tells whether nothing that a Tool call started can still write to the Workspace. */
public final class ToolExecutionStopProof {
    private ToolExecutionStopProof() {
    }

    /**
     * A settled call has ended. A call that was given up with its lost Runtime needs the stop evidence of that
     * Runtime: the loss alone leaves its commands unaccounted for. A call that a restarted Worker gave up carries
     * the evidence of that Worker instead of the binding's, and it is given only once the earlier process and its
     * commands are gone.
     */
    public static boolean holds(Connection connection, ToolExecutionRecord execution) throws SQLException {
        if (execution.getState() != ToolExecutionRecord.State.ABANDONED) {
            return execution.isSettled();
        }
        try (PreparedStatement statement = connection.prepareStatement("SELECT loss_evidence_json, stop_evidence_json"
                + " FROM ma_runtime_binding WHERE binding_id = ? AND runtime_generation = ?")) {
            JdbcRepositorySupport.setIdentity(statement, 1, execution.getBindingId());
            statement.setLong(2, execution.getRuntimeGeneration());
            try (ResultSet binding = statement.executeQuery()) {
                if (!binding.next()) {
                    return false;
                }
                RuntimeRecoveryEvidence loss = RuntimeRecoveryEvidence.fromJson(binding.getString("loss_evidence_json"));
                return loss == null || !loss.evidenceId().equals(execution.getLossEvidenceId())
                        || binding.getString("stop_evidence_json") != null;
            }
        }
    }
}
