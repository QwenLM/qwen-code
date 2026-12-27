package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import org.junit.jupiter.api.Test;

import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class GitHubListResultTest {
    @Test
    void liveFallbackPreservesKnownErrorsWithoutCacheMetadata() {
        for (var kind : List.of("not_a_repo", "cli_unavailable")) {
            var error = Map.<String, Object>of("protocolVersion", 1, "kind", kind);
            assertThat(GitHubListResult.live(error, 30)).isEqualTo(error);
        }
        var failed = Map.<String, Object>of("protocolVersion", 1, "kind", "failed", "message", "Repository unavailable");
        assertThat(GitHubListResult.live(failed, 30)).isEqualTo(failed);
        assertThatThrownBy(() -> GitHubListResult.live(Map.of("protocolVersion", 1, "kind", "unknown"), 30))
                .isInstanceOf(ManagedAgentException.class);
    }
}
