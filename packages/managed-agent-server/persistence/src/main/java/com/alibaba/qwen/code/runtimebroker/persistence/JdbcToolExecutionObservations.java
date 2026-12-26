package com.alibaba.qwen.code.runtimebroker.persistence;

import com.alibaba.qwen.code.runtimebroker.RuntimeToolMeasurements;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;

import javax.sql.DataSource;

import java.time.Instant;
import java.util.Map;

import static com.alibaba.qwen.code.runtimebroker.persistence.ToolExecutionRows.selectByExecutionId;
import static com.alibaba.qwen.code.runtimebroker.persistence.ToolExecutionRows.updateExecutionIfVersion;

final class JdbcToolExecutionObservations {
    private JdbcToolExecutionObservations() { }

    static ToolExecutionRecord attachMeasurements(
            DataSource dataSource, ToolExecutionRecord expected,
            RuntimeToolMeasurements.Metadata metadata) {
        return JdbcRepositorySupport.transaction(
                dataSource,
                connection -> {
                    ToolExecutionRecord current =
                            selectByExecutionId(connection, expected.getExecutionCallId(), false);
                    if (current == null
                            || !current.sameIdentity(expected)
                            || !current.sameAuthorization(expected)
                            || current.getVersion() != expected.getVersion()
                            || !current.isSettled()) {
                        return null;
                    }
                    ToolExecutionRecord updated =
                            current.withMeasurements(metadata)
                                    .withVersion(current.getVersion() + 1);
                    return updateExecutionIfVersion(connection, updated, expected.getVersion())
                            ? updated : null;
                });
    }

    static ToolExecutionRecord resolve(DataSource dataSource, ToolExecutionRecord expected,
            Map<String, Object> resolutionResult, Instant resolutionTime,
            boolean unknownOnly) {
        if (expected == null) {
            throw new IllegalArgumentException("expected is required");
        }
        return JdbcRepositorySupport.transaction(
                dataSource,
                connection -> {
                    ToolExecutionRecord current =
                            selectByExecutionId(connection, expected.getExecutionCallId(), false);
                    if (current == null
                            || !current.sameIdentity(expected)
                            || current.getVersion() != expected.getVersion()
                            || !current.needsReconciliation()
                            || unknownOnly
                                    && current.getState() != ToolExecutionRecord.State.UNKNOWN) {
                        return null;
                    }
                    ToolExecutionRecord resolved =
                            current.resolveUnsettled(resolutionResult, resolutionTime)
                                    .withVersion(current.getVersion() + 1);
                    return updateExecutionIfVersion(connection, resolved, expected.getVersion())
                            ? resolved : null;
                });
    }

    static ToolExecutionRecord abandonFenced(DataSource dataSource, ToolExecutionRecord expected,
            String evidenceId, Instant time) {
        return JdbcRepositorySupport.transaction(
                dataSource,
                connection -> {
                    ToolExecutionRecord current =
                            selectByExecutionId(connection, expected.getExecutionCallId(), false);
                    if (current == null
                            || !current.sameIdentity(expected)
                            || current.getVersion() != expected.getVersion()
                            || current.getState() != ToolExecutionRecord.State.UNKNOWN) {
                        return null;
                    }
                    ToolExecutionRecord abandoned = current.abandonFenced(evidenceId, time)
                            .withVersion(current.getVersion() + 1);
                    return updateExecutionIfVersion(connection, abandoned, expected.getVersion())
                            ? abandoned : null;
                });
    }
}
