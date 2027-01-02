package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationDataStore.VerificationBudget;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.jdbc.core.JdbcTemplate;

import java.time.Duration;

/** Sizes one publication slot's verification window and classifies a narrowed budget. */
final class ToolPublicationVerificationWindows {
    private static final Logger LOG = LoggerFactory.getLogger(ToolPublicationVerificationWindows.class);

    private ToolPublicationVerificationWindows() {
    }

    static Duration required(JdbcTemplate jdbc, VerificationBudget budget, Duration operationTimeout,
            String scope, String publicationId, String slot) {
        if (!"terminal".equals(slot) && !slot.startsWith("seal:") && !slot.startsWith("prefix:")) {
            return operationTimeout;
        }
        Long bytes;
        if ("terminal".equals(slot)) {
            bytes = jdbc.queryForObject("SELECT COALESCE(SUM(byte_length), 0) FROM ma_resource"
                    + " WHERE scope_ref = ? AND publication_id = ? AND slot_key <> 'admission'",
                    Long.class, scope, publicationId);
        } else {
            String stream = slot.substring(slot.indexOf(':') + 1);
            bytes = jdbc.queryForObject("SELECT COALESCE(SUM(byte_length), 0) FROM ma_resource"
                    + " WHERE scope_ref = ? AND publication_id = ? AND capture_state = 'VERIFIED'"
                    + " AND slot_key LIKE ?", Long.class, scope, publicationId, "segment:" + stream + ":%");
        }
        Duration window = budget.requiredWindow(operationTimeout, bytes);
        if (window.compareTo(budget.maximumTimeout()) <= 0) {
            return window;
        }
        LOG.warn("Tool publication verification budget exceeded publication={} slot={} bytes={}"
                        + " requiredSeconds={} maxTimeoutSeconds={} bytesPerSecond={}",
                publicationId, slot, bytes, window.toSeconds(), budget.maximumTimeout().toSeconds(),
                budget.bytesPerSecond());
        throw new ManagedAgentException(409,
                "managed_tool_publication_verification_budget_exceeded",
                "Publication verification exceeds its configured budget");
    }
}
