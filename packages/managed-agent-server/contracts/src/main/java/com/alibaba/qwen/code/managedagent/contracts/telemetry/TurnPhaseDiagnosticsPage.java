package com.alibaba.qwen.code.managedagent.contracts.telemetry;

import java.util.List;

/**
 * One keyset-paginated slice of sanitized Turn phase diagnostics ordered by
 * {@code gmt_create ASC, turn_id ASC}.
 */
public record TurnPhaseDiagnosticsPage(
        List<TurnPhaseDiagnostics> items,
        boolean hasMore) {
    public TurnPhaseDiagnosticsPage {
        items = items == null ? List.of() : List.copyOf(items);
    }
}
