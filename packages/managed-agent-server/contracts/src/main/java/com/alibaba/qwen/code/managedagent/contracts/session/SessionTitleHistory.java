package com.alibaba.qwen.code.managedagent.contracts.session;

import java.time.Instant;
import java.util.List;
import java.util.Objects;

/**
 * Current title and bounded, newest-first displaced title history of a Managed Session.
 */
public record SessionTitleHistory(
        String sessionId,
        Entry current,
        List<Entry> history) {
    public SessionTitleHistory {
        Objects.requireNonNull(sessionId, "sessionId");
        history = history == null ? List.of() : List.copyOf(history);
    }

    /**
     * One title entry in a Managed Session's title history.
     *
     * @param displayName normalized title text
     * @param source      origin of the title: {@code prompt}, {@code auto}, or {@code manual}
     * @param updatedAt   timestamp when this title took effect
     */
    public record Entry(
            String displayName,
            String source,
            Instant updatedAt) {
        public Entry {
            Objects.requireNonNull(displayName, "displayName");
            Objects.requireNonNull(source, "source");
        }
    }
}
