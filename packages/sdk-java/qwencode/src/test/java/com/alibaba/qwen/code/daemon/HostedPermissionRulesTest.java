package com.alibaba.qwen.code.daemon;

import org.junit.jupiter.api.Test;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class HostedPermissionRulesTest {
    @Test
    void acceptsPortableRulesAndSnapshotsCallerOwnedLists() {
        var allow = new ArrayList<>(List.of("Read", "run_shell_command", "Bash(npm test*)", "monitor(echo (hello))",
                "mcp__docs__*", "WebFetch(domain:*.example.com)"));
        var rules = HostedPermissionRules.copyOf(Map.of("allow", allow, "ask", List.of("Write"), "deny", List.of("Bash(rm *)")));
        allow.clear();
        assertEquals(6, rules.get("allow").size());
        assertThrows(UnsupportedOperationException.class, () -> rules.get("allow").clear());
        assertThrows(UnsupportedOperationException.class, rules::clear);
        assertNull(HostedPermissionRules.nonEmpty(HostedPermissionRules.copyOf(empty())));
    }

    @Test
    void rejectsPathPredicatesUnknownShapesDuplicatesAndWhitespace() {
        for (String invalid : List.of("", " Read", "Read ", "Read(/tmp/**)", "Skill(name:build)", "Bash()",
                "WebFetch(domain:https://example.com)", "mcp__docs*__tool", "Bash(echo hi)\n", "Read\u00a0")) {
            assertThrows(IllegalArgumentException.class,
                    () -> HostedPermissionRules.copyOf(Map.of("allow", List.of(invalid), "ask", List.of(), "deny", List.of())));
        }
        assertThrows(IllegalArgumentException.class, () -> HostedPermissionRules.copyOf(Map.of("allow", List.of("Read"))));
        assertThrows(IllegalArgumentException.class, () -> HostedPermissionRules.copyOf(Map.of("allow", List.of(true), "ask", List.of(), "deny", List.of())));
        assertThrows(IllegalArgumentException.class, () -> HostedPermissionRules.copyOf(Map.of("allow", List.of("Read", "Read"), "ask", List.of(), "deny", List.of())));
    }

    @Test
    @SuppressWarnings("unchecked")
    void matchesSharedCrossLanguageBoundaryFixtures() throws IOException {
        Path fixturePath = findSharedFixture();
        Map<String, Object> suite = JsonSupport.parseObject(
                Files.readString(fixturePath, StandardCharsets.UTF_8), "permission-rules fixtures");
        assertEquals("permission-rules/1", suite.get("contract"));
        Map<String, Object> limits = (Map<String, Object>) suite.get("limits");
        assertEquals(64, ((Number) limits.get("allowMaxItems")).intValue());
        assertEquals(32, ((Number) limits.get("askMaxItems")).intValue());
        assertEquals(32, ((Number) limits.get("denyMaxItems")).intValue());
        assertEquals(64, ((Number) limits.get("totalMaxItems")).intValue());
        assertEquals(512, ((Number) limits.get("ruleMaxUtf8Bytes")).intValue());
        assertEquals(8192, ((Number) limits.get("compactJsonMaxUtf8Bytes")).intValue());

        List<Map<String, Object>> accepted = (List<Map<String, Object>>) suite.get("accepted");
        assertTrue(!accepted.isEmpty());
        for (Map<String, Object> entry : accepted) {
            String id = (String) entry.get("id");
            Map<String, Object> input = (Map<String, Object>) entry.get("rules");
            Map<String, List<String>> copied = HostedPermissionRules.copyOf(input);
            assertEquals(input, copied, "accepted fixture " + id);
            int actualBytes = JsonSupport.encode(copied).getBytes(StandardCharsets.UTF_8).length;
            assertEquals(((Number) entry.get("compactJsonUtf8Bytes")).intValue(), actualBytes, "bytes for " + id);
            if (Boolean.TRUE.equals(entry.get("nonEmpty"))) {
                assertNotNull(HostedPermissionRules.nonEmpty(copied), "nonEmpty for " + id);
            } else {
                assertNull(HostedPermissionRules.nonEmpty(copied), "empty for " + id);
            }
        }

        List<Map<String, Object>> rejected = (List<Map<String, Object>>) suite.get("rejected");
        assertTrue(!rejected.isEmpty());
        for (Map<String, Object> entry : rejected) {
            String id = (String) entry.get("id");
            Map<?, ?> input = (Map<?, ?>) entry.get("rules");
            assertThrows(IllegalArgumentException.class, () -> HostedPermissionRules.copyOf(input),
                    "rejected fixture " + id);
        }
    }

    private static Path findSharedFixture() {
        Path current = Path.of(System.getProperty("user.dir")).toAbsolutePath();
        for (int depth = 0; depth < 6 && current != null; depth++) {
            Path candidate = current.resolve(Path.of("packages", "core", "src", "managed-runtime", "contracts",
                    "managed-permission-rules-v1.fixtures.json"));
            if (Files.isRegularFile(candidate)) {
                return candidate;
            }
            current = current.getParent();
        }
        throw new AssertionError("Cannot locate managed-permission-rules-v1.fixtures.json");
    }

    private Map<String, List<String>> empty() {
        return Map.of("allow", List.of(), "ask", List.of(), "deny", List.of());
    }
}
