package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.api.AuthenticatedTenantActor;
import com.alibaba.qwen.code.managedagent.api.TenantContextFilter;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ItemPartRecord;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.autoconfigure.web.servlet.MockMvcPrint;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.context.annotation.Import;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;

import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:managed-session-search;MODE=MySQL;"
                + "DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.driver-class-name=org.h2.Driver",
        "spring.datasource.username=sa",
        "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false",
        "qwen.managed-agent.dispatch.scan-delay=60000ms",
        "qwen.managed-agent.events.poll-interval=60000ms",
        "qwen.managed-agent.events.materialize-interval=60000ms",
        "qwen.managed-agent.artifacts.projection-interval=86400000"
})
@AutoConfigureMockMvc(print = MockMvcPrint.NONE)
@Import(ManagedAgentServerIntegrationTest.FixtureConfiguration.class)
class ManagedSessionSearchTest {
    private static final String SEARCH_PATH = "/api/agent/web-shell/v1/sessions/search";
    private static final String TENANT_HEADER = TenantContextFilter.HEADER;

    @Autowired
    private MockMvc mvc;

    @Autowired
    @Qualifier("managedJdbcTemplate")
    private JdbcTemplate jdbc;

    @Autowired
    @Qualifier("managedAgentObjectMapper")
    private ObjectMapper objectMapper;

    @Test
    void matchesTitlesAndUserOrAssistantMessagesWithoutDuplicatingTitleHits() throws Exception {
        String tenant = newTenant();
        String actor = "alice";
        String titleAndContent = createSession(tenant, actor, null, "Kubernetes rollout plan", 3000L);
        String userMatch = createSession(tenant, actor, null, "Cluster notes", 2000L);
        String assistantMatch = createSession(tenant, actor, null, "Ops handbook", 1000L);

        insertMessage(tenant, titleAndContent, "item-1", "user", 1L,
                List.of(textPart("p1", "input_text", "Also mentions kubernetes inside the body.")));
        insertMessage(tenant, userMatch, "item-2", "user", 2L,
                List.of(textPart("p2", "input_text", "Please inspect Kubernetes pod eviction metrics.")));
        insertMessage(tenant, assistantMatch, "item-3", "assistant", 3L,
                List.of(textPart("p3", "output_text", "The KUBERNETES scheduler logged a taint warning.")));

        JsonNode body = search(tenant, actor, Map.of("query", "kubernetes"));
        assertThat(body.path("truncated").asBoolean()).isFalse();
        JsonNode data = body.path("data");
        assertThat(data).hasSize(3);

        assertThat(data.get(0).path("session").path("sessionId").asText()).isEqualTo(titleAndContent);
        assertThat(data.get(0).path("match").path("field").asText()).isEqualTo("title");
        assertThat(data.get(0).path("match").path("snippet").isNull()).isTrue();
        assertThat(data.get(0).path("match").path("matchStart").isNull()).isTrue();
        assertThat(data.get(0).path("match").path("matchEnd").isNull()).isTrue();
        assertThat(data.get(0).path("match").path("role").isNull()).isTrue();

        assertThat(data.get(1).path("session").path("sessionId").asText()).isEqualTo(userMatch);
        assertMatchSnippet(data.get(1).path("match"), "user", "Kubernetes");

        assertThat(data.get(2).path("session").path("sessionId").asText()).isEqualTo(assistantMatch);
        assertMatchSnippet(data.get(2).path("match"), "assistant", "KUBERNETES");
    }

    @Test
    void extractsAccurateUtf16SnippetOffsetsForCjkEmojiAndLongText() throws Exception {
        String tenant = newTenant();
        String actor = "bob";
        String longSession = createSession(tenant, actor, null, "Long trace", 2000L);
        String unicodeSession = createSession(tenant, actor, null, "Unicode log", 1000L);

        String longText = "a".repeat(90) + "CriticalMarker" + "b".repeat(180);
        insertMessage(tenant, longSession, "item-long", "assistant", 1L,
                List.of(textPart("p-long", "output_text", longText)));

        String unicodeText = "前文说明🚀排查记录\n\n目标关键词：数据库连接池耗尽，请立即检查配置。";
        insertMessage(tenant, unicodeSession, "item-uni", "user", 2L,
                List.of(textPart("p-uni", "input_text", unicodeText)));

        JsonNode longResult = search(tenant, actor, Map.of("query", "criticalmarker"));
        assertThat(longResult.path("data")).hasSize(1);
        JsonNode longMatch = longResult.path("data").get(0).path("match");
        String longSnippet = longMatch.path("snippet").asText();
        assertThat(longSnippet).startsWith("\u2026").endsWith("\u2026");
        assertMatchSnippet(longMatch, "assistant", "CriticalMarker");
        assertThat(longMatch.path("matchStart").asInt()).isEqualTo(61);
        assertThat(longMatch.path("matchEnd").asInt()).isEqualTo(75);

        JsonNode unicodeResult = search(tenant, actor, Map.of("query", "连接池耗尽"));
        assertThat(unicodeResult.path("data")).hasSize(1);
        JsonNode uniMatch = unicodeResult.path("data").get(0).path("match");
        assertMatchSnippet(uniMatch, "user", "连接池耗尽");
        assertThat(uniMatch.path("snippet").asText()).doesNotContain("\n");
    }

    @Test
    void keepsSurrogatePairsIntactWhenTheSnippetWindowCutsThroughAnEmoji() throws Exception {
        String tenant = newTenant();
        String actor = "bob";
        String sessionId = createSession(tenant, actor, null, "Boundary log", 1000L);

        // 🚀 straddles matchStart-60 and 🛰 straddles matchEnd+140, so both window
        // edges land inside a surrogate pair rather than beside one.
        String text = "a".repeat(10) + "🚀" + "c".repeat(59)
                + "NEEDLE" + "d".repeat(139) + "🛰" + "e".repeat(10);
        insertMessage(tenant, sessionId, "item-boundary", "user", 1L,
                List.of(textPart("p-boundary", "input_text", text)));

        JsonNode result = search(tenant, actor, Map.of("query", "needle"));
        assertThat(result.path("data")).hasSize(1);
        JsonNode match = result.path("data").get(0).path("match");
        assertMatchSnippet(match, "user", "NEEDLE");
        assertThat(match.path("matchStart").asInt()).isEqualTo(60);
        assertThat(match.path("matchEnd").asInt()).isEqualTo(66);
        assertThat(match.path("snippet").asText())
                .isEqualTo("\u2026" + "c".repeat(59) + "NEEDLE" + "d".repeat(139) + "\u2026");
    }

    @Test
    void doesNotFalseMatchJsonStructureKeysOrNonTextParts() throws Exception {
        String tenant = newTenant();
        String actor = "carol";
        String sessionId = createSession(tenant, actor, null, "Alpha notes", 1000L);
        insertMessage(tenant, sessionId, "item-json", "assistant", 1L,
                List.of(
                        textPart("part-alpha", "reasoning", "hidden reasoning secretword"),
                        textPart("part-beta", "tool_result", "tool payload secretword"),
                        textPart("part-gamma", "output_text", "hello world")));

        for (String noise : List.of("output_text", "input_text", "partId", "type", "text", "secretword")) {
            JsonNode result = search(tenant, actor, Map.of("query", noise));
            assertThat(result.path("data"))
                    .as("query '%s' must not false-match JSON structure or non-text parts", noise)
                    .isEmpty();
        }
    }

    @Test
    void skipsMessagePartsWithoutATypeInsteadOfFailingTheSearch() throws Exception {
        String tenant = newTenant();
        String actor = "carol";
        String sessionId = createSession(tenant, actor, null, "Malformed part", 1000L);
        insertMessage(tenant, sessionId, "item-untyped", "assistant", 1L,
                List.of(textPart("part-untyped", null, "untyped-shape-needle"),
                        textPart("part-typed", "output_text", "typed-shape-needle")));

        assertThat(search(tenant, actor, Map.of("query", "untyped-shape-needle")).path("data"))
                .isEmpty();
        assertThat(hitIds(search(tenant, actor, Map.of("query", "typed-shape-needle"))))
                .containsExactly(sessionId);
    }

    @Test
    void searchesExternalizedMessageBodyAndSkipsCorruptResourceGracefully() throws Exception {
        String tenant = newTenant();
        String actor = "dave";
        String validSession = createSession(tenant, actor, null, "External valid", 1000L);
        String corruptSession = createSession(tenant, actor, null, "External corrupt", 2000L);

        insertExternalMessage(tenant, validSession, "item-ext-ok", "res-ok", "assistant", 1L,
                List.of(textPart("p-ext", "output_text", "Externalized needle: aurora-borealis-42.")),
                false);
        insertExternalMessage(tenant, corruptSession, "item-ext-bad", "res-bad", "assistant", 2L,
                List.of(textPart("p-bad", "output_text", "Corrupt body aurora-borealis-42.")),
                true);

        JsonNode result = search(tenant, actor, Map.of("query", "aurora-borealis-42"));
        assertThat(result.path("truncated").asBoolean()).isFalse();
        assertThat(result.path("data")).hasSize(1);
        assertThat(result.path("data").get(0).path("session").path("sessionId").asText())
                .isEqualTo(validSession);
        assertMatchSnippet(result.path("data").get(0).path("match"), "assistant", "aurora-borealis-42");
    }

    @Test
    void readsEachExternalizedBodyFromItsOwnSessionWhenResourceIdsCollide() throws Exception {
        String tenant = newTenant();
        String actor = "dave";
        String twinA = createSession(tenant, actor, null, "Twin A", 2000L);
        String twinB = createSession(tenant, actor, null, "Twin B", 1000L);

        insertExternalMessage(tenant, twinA, "item-twin-a", "res-twin", "user", 1L,
                List.of(textPart("pt-a", "input_text", "Twin body alpha-needle-11.")), false);
        insertExternalMessage(tenant, twinB, "item-twin-b", "res-twin", "assistant", 2L,
                List.of(textPart("pt-b", "output_text", "Twin body beta-needle-22.")), false);

        JsonNode alpha = search(tenant, actor, Map.of("query", "alpha-needle-11"));
        assertThat(hitIds(alpha)).containsExactly(twinA);
        assertMatchSnippet(alpha.path("data").get(0).path("match"), "user", "alpha-needle-11");

        JsonNode beta = search(tenant, actor, Map.of("query", "beta-needle-22"));
        assertThat(hitIds(beta)).containsExactly(twinB);
        assertMatchSnippet(beta.path("data").get(0).path("match"), "assistant", "beta-needle-22");
    }

    @Test
    void enforcesTenantOwnerOnlyAndWorkspaceGrantIsolation() throws Exception {
        String tenantA = newTenant();
        String tenantB = newTenant();
        String workspace = "ws-secure";
        seedWorkspace(tenantA, workspace);
        grantWorkspace(tenantA, workspace, "owner-a", "OWNER");
        grantWorkspace(tenantA, workspace, "reader-a", "READER");

        String wsSession = createSession(tenantA, "owner-a", workspace, "Workspace doc", 3000L);
        String ownerOnlySession = createSession(tenantA, "owner-a", null, "Private doc", 2000L);
        String sharedLegacy = createSession(tenantA, "owner-a", null, "Shared doc", 1000L);
        jdbc.update("UPDATE ma_session SET owner_only = 0 WHERE tenant_id = ? AND session_id = ?",
                tenantA, sharedLegacy);

        insertMessage(tenantA, wsSession, "m-ws", "user", 1L,
                List.of(textPart("p1", "input_text", "Shared keyword: zephyr-token")));
        insertMessage(tenantA, ownerOnlySession, "m-own", "user", 2L,
                List.of(textPart("p2", "input_text", "Shared keyword: zephyr-token")));
        insertMessage(tenantA, sharedLegacy, "m-sh", "user", 3L,
                List.of(textPart("p3", "input_text", "Shared keyword: zephyr-token")));

        List<String> ownerHits = hitIds(search(tenantA, "owner-a", Map.of("query", "zephyr-token")));
        assertThat(ownerHits).containsExactlyInAnyOrder(wsSession, ownerOnlySession, sharedLegacy);

        List<String> readerHits = hitIds(search(tenantA, "reader-a", Map.of("query", "zephyr-token")));
        assertThat(readerHits).containsExactlyInAnyOrder(wsSession, sharedLegacy);

        List<String> strangerHits = hitIds(search(tenantA, "stranger-a", Map.of("query", "zephyr-token")));
        assertThat(strangerHits).containsExactly(sharedLegacy);

        List<String> strangerWorkspaceHits = hitIds(search(tenantA, "stranger-a",
                Map.of("query", "zephyr-token", "workspaceId", workspace)));
        assertThat(strangerWorkspaceHits).isEmpty();

        List<String> foreignTenantHits = hitIds(search(tenantB, "owner-a", Map.of("query", "zephyr-token")));
        assertThat(foreignTenantHits).isEmpty();
    }

    @Test
    void filtersByArchiveStateWorkspaceIdAndExcludesDeletedSessions() throws Exception {
        String tenant = newTenant();
        String actor = "erin";
        String wsA = "ws-alpha";
        String wsB = "ws-beta";
        seedWorkspace(tenant, wsA);
        seedWorkspace(tenant, wsB);
        grantWorkspace(tenant, wsA, actor, "OWNER");
        grantWorkspace(tenant, wsB, actor, "OWNER");

        String activeWsA = createSession(tenant, actor, wsA, "Phoenix active A", 4000L);
        String archivedWsA = createSession(tenant, actor, wsA, "Phoenix archived A", 3000L);
        String activeWsB = createSession(tenant, actor, wsB, "Phoenix active B", 2000L);
        String deletedWsA = createSession(tenant, actor, wsA, "Phoenix deleted A", 1000L);

        jdbc.update("UPDATE ma_session SET status = 'ARCHIVED' WHERE tenant_id = ? AND session_id = ?",
                tenant, archivedWsA);
        jdbc.update("UPDATE ma_session SET status = 'DELETED' WHERE tenant_id = ? AND session_id = ?",
                tenant, deletedWsA);

        assertThat(hitIds(search(tenant, actor, Map.of("query", "phoenix", "archiveState", "all"))))
                .containsExactly(activeWsA, archivedWsA, activeWsB);
        assertThat(hitIds(search(tenant, actor, Map.of("query", "phoenix", "archiveState", "unarchived"))))
                .containsExactly(activeWsA, activeWsB);
        assertThat(hitIds(search(tenant, actor, Map.of("query", "phoenix", "archiveState", "archived"))))
                .containsExactly(archivedWsA);
        assertThat(hitIds(search(tenant, actor,
                Map.of("query", "phoenix", "archiveState", "all", "workspaceId", wsA))))
                .containsExactly(activeWsA, archivedWsA);
        assertThat(hitIds(search(tenant, actor,
                Map.of("query", "phoenix", "workspaceId", "ws-does-not-exist"))))
                .isEmpty();
    }

    @Test
    void setsTruncatedWhenTitleOrContentHitsExceedLimit() throws Exception {
        String tenant = newTenant();
        String actor = "frank";
        String t1 = createSession(tenant, actor, null, "Cobalt title 1", 4000L);
        String t2 = createSession(tenant, actor, null, "Cobalt title 2", 3000L);
        String c1 = createSession(tenant, actor, null, "Plain 1", 2000L);
        String c2 = createSession(tenant, actor, null, "Plain 2", 1000L);

        insertMessage(tenant, c1, "mc-1", "user", 1L,
                List.of(textPart("pc1", "input_text", "Body mentions cobalt-content.")));
        insertMessage(tenant, c2, "mc-2", "assistant", 2L,
                List.of(textPart("pc2", "output_text", "Body also mentions cobalt-content.")));

        JsonNode titleCapped = search(tenant, actor, Map.of("query", "cobalt title", "limit", 1));
        assertThat(hitIds(titleCapped)).containsExactly(t1);
        assertThat(titleCapped.path("truncated").asBoolean()).isTrue();

        JsonNode titleExact = search(tenant, actor, Map.of("query", "cobalt title", "limit", 2));
        assertThat(hitIds(titleExact)).containsExactly(t1, t2);
        assertThat(titleExact.path("truncated").asBoolean()).isFalse();

        JsonNode contentCapped = search(tenant, actor, Map.of("query", "cobalt-content", "limit", 1));
        assertThat(hitIds(contentCapped)).containsExactly(c1);
        assertThat(contentCapped.path("truncated").asBoolean()).isTrue();

        JsonNode contentExact = search(tenant, actor, Map.of("query", "cobalt-content", "limit", 2));
        assertThat(hitIds(contentExact)).containsExactly(c1, c2);
        assertThat(contentExact.path("truncated").asBoolean()).isFalse();

        // Exactly 1 title match + 1 separate content match with limit=1 must report truncated=true.
        String mixedTitle = createSession(tenant, actor, null, "Obsidian mixed", 6000L);
        String mixedContent = createSession(tenant, actor, null, "Other topic", 5000L);
        insertMessage(tenant, mixedContent, "mc-mix", "user", 3L,
                List.of(textPart("pm1", "input_text", "Contains obsidian mixed inside body.")));
        JsonNode mixedCapped = search(tenant, actor, Map.of("query", "obsidian mixed", "limit", 1));
        assertThat(hitIds(mixedCapped)).containsExactly(mixedTitle);
        assertThat(mixedCapped.path("truncated").asBoolean()).isTrue();
    }

    @Test
    void reportsTruncatedWhenCandidateRowsOverflowTheScanCap() throws Exception {
        String tenant = newTenant();
        String actor = "heidi";
        String matching = createSession(tenant, actor, null, "Overflow match", 2000L);
        String noise = createSession(tenant, actor, null, "Overflow noise", 1000L);

        insertMessage(tenant, matching, "m-hit", "user", 1L,
                List.of(textPart("p-hit", "input_text", "Body carries overflow-needle.")));
        // 500 unconditional body-ref rows plus the one matching row is 501 candidates,
        // one past the scan cap, while the hit cap of 20 is never reached.
        for (int i = 0; i < 500; i++) {
            insertBodyRefMessage(tenant, noise, "m-noise-" + i, i + 1L);
        }

        JsonNode result = search(tenant, actor, Map.of("query", "overflow-needle", "limit", 20));
        assertThat(hitIds(result)).containsExactly(matching);
        assertThat(result.path("truncated").asBoolean()).isTrue();
    }

    @Test
    void filtersUnassignedOnlyBeforeTitleAndContentLimits() throws Exception {
        String tenant = newTenant();
        String actor = "frank";
        String beta = "ws-beta-full";
        seedWorkspace(tenant, beta);
        grantWorkspace(tenant, beta, actor, "OWNER");

        // 50 Beta title matches fill the global 50-hit page ahead of the unassigned body match.
        for (int i = 0; i < 50; i++) {
            createSession(tenant, actor, beta, "Beta unassigned-probe #" + i, 20_000L - i);
        }
        String unassignedBody = createSession(tenant, actor, null, "Unassigned notes", 5_000L);
        insertMessage(tenant, unassignedBody, "m-unassigned", "assistant", 1L,
                List.of(textPart("p-u", "output_text", "Only unassigned carries unassigned-probe.")));

        JsonNode global = search(tenant, actor, Map.of("query", "unassigned-probe", "limit", 50));
        assertThat(global.path("data")).hasSize(50);
        assertThat(hitIds(global)).doesNotContain(unassignedBody);
        assertThat(global.path("truncated").asBoolean()).isTrue();

        JsonNode unassigned = search(tenant, actor,
                Map.of("query", "unassigned-probe", "unassignedOnly", true, "limit", 50));
        assertThat(hitIds(unassigned)).containsExactly(unassignedBody);
        assertThat(unassigned.path("truncated").asBoolean()).isFalse();
        assertMatchSnippet(unassigned.path("data").get(0).path("match"),
                "assistant", "unassigned-probe");
    }

    @Test
    void rejectsInvalidRequestsWithBadRequestErrorCodes() throws Exception {
        String tenant = newTenant();
        String actor = "grace";

        assertBadRequest(tenant, actor, Map.of("query", "   "), "invalid_search_query");
        assertBadRequest(tenant, actor, Map.of(), "invalid_search_query");
        assertBadRequest(tenant, actor, Map.of("query", "q".repeat(513)), "invalid_search_query");
        assertBadRequest(tenant, actor, Map.of("query", "ok", "archiveState", "bogus"),
                "invalid_archive_state");
        assertBadRequest(tenant, actor, Map.of("query", "ok", "limit", 0), "invalid_limit");
        assertBadRequest(tenant, actor, Map.of("query", "ok", "limit", 51), "invalid_limit");
        assertBadRequest(tenant, actor, Map.of("query", "ok", "workspaceId", "w".repeat(513)),
                "invalid_workspace_id");
        assertBadRequest(tenant, actor,
                Map.of("query", "ok", "workspaceId", "ws-1", "unassignedOnly", true),
                "invalid_workspace_filter");
    }

    private JsonNode search(String tenant, String actorId, Map<String, Object> payload) throws Exception {
        MockHttpServletRequestBuilder request = post(SEARCH_PATH)
                .header(TENANT_HEADER, tenant)
                .contentType(MediaType.APPLICATION_JSON)
                .content(objectMapper.writeValueAsString(payload));
        if (actorId != null) {
            request.principal(actor(tenant, actorId));
        }
        String raw = mvc.perform(request)
                .andExpect(status().isOk())
                .andReturn().getResponse().getContentAsString(StandardCharsets.UTF_8);
        return objectMapper.readTree(raw);
    }

    private void assertBadRequest(String tenant, String actorId, Map<String, Object> payload,
            String expectedCode) throws Exception {
        String raw = mvc.perform(post(SEARCH_PATH)
                        .header(TENANT_HEADER, tenant)
                        .principal(actor(tenant, actorId))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(objectMapper.writeValueAsString(payload)))
                .andExpect(status().isBadRequest())
                .andReturn().getResponse().getContentAsString(StandardCharsets.UTF_8);
        assertThat(objectMapper.readTree(raw).at("/error/code").asText()).isEqualTo(expectedCode);
    }

    private static void assertMatchSnippet(JsonNode match, String expectedRole, String expectedSubstring) {
        assertThat(match.path("field").asText()).isEqualTo("content");
        assertThat(match.path("role").asText()).isEqualTo(expectedRole);
        String snippet = match.path("snippet").asText();
        int start = match.path("matchStart").asInt();
        int end = match.path("matchEnd").asInt();
        assertThat(start).isGreaterThanOrEqualTo(0);
        assertThat(end).isGreaterThan(start).isLessThanOrEqualTo(snippet.length());
        assertThat(snippet.substring(start, end)).isEqualTo(expectedSubstring);
    }

    private static List<String> hitIds(JsonNode response) {
        return response.path("data").findValues("session").stream()
                .map(node -> node.path("sessionId").asText())
                .toList();
    }

    private String createSession(String tenant, String actorId, String workspaceId,
            String title, long modifiedAt) throws Exception {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("idempotencyKey", "search-" + UUID.randomUUID());
        body.put("agentId", "qwen-code");
        body.put("input", List.of());
        body.put("metadata", Map.of("title", title));
        if (workspaceId != null) {
            body.put("workspace", Map.of("workspaceId", workspaceId));
        }
        String response = mvc.perform(post("/api/agent/web-shell/v1/sessions/create")
                        .header(TENANT_HEADER, tenant)
                        .principal(actor(tenant, actorId))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(objectMapper.writeValueAsString(body)))
                .andExpect(status().isAccepted())
                .andReturn().getResponse().getContentAsString(StandardCharsets.UTF_8);
        String sessionId = objectMapper.readTree(response).path("sessionId").asText();
        jdbc.update("UPDATE ma_session SET title = ?, gmt_modified = ? WHERE tenant_id = ? AND session_id = ?",
                title, modifiedAt, tenant, sessionId);
        return sessionId;
    }

    private void seedWorkspace(String tenant, String workspaceId) {
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation,"
                        + " storage_id, display_name, config_ref, policy_ref, state)"
                        + " VALUES (?, ?, 1, ?, ?, 'config', 'policy', 'ACTIVE')",
                tenant, workspaceId, "storage-" + workspaceId, workspaceId);
    }

    private void grantWorkspace(String tenant, String workspaceId, String actorId, String role) {
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                        + " VALUES (?, ?, ?, ?)",
                tenant, workspaceId, actorId.getBytes(StandardCharsets.UTF_8), role);
    }

    private void insertMessage(String tenant, String sessionId, String itemId,
            String role, long sequence, List<ItemPartRecord> parts) throws Exception {
        String partsJson = objectMapper.writeValueAsString(parts);
        jdbc.update("INSERT INTO ma_message (tenant_id, session_id, item_id, turn_id,"
                        + " item_type, item_role, item_status, attributes_json,"
                        + " first_sequence, last_sequence, gmt_create, gmt_modified,"
                        + " revision, parts_json)"
                        + " VALUES (?, ?, ?, ?, 'message', ?, 'completed', '{}', ?, ?, ?, ?, 1, ?)",
                tenant, sessionId, itemId, "turn-" + itemId, role,
                sequence, sequence, sequence, sequence, partsJson);
    }

    private void insertBodyRefMessage(String tenant, String sessionId, String itemId, long sequence) {
        jdbc.update("INSERT INTO ma_message (tenant_id, session_id, item_id, turn_id,"
                        + " item_type, item_role, item_status, attributes_json,"
                        + " first_sequence, last_sequence, gmt_create, gmt_modified,"
                        + " revision, parts_json, body_resource_ref)"
                        + " VALUES (?, ?, ?, ?, 'message', 'assistant', 'completed', '{}',"
                        + " ?, ?, ?, ?, 1, '[]', ?)",
                tenant, sessionId, itemId, "turn-" + itemId,
                sequence, sequence, sequence, sequence,
                ManagedIdentityRefs.resourceRef(tenant, sessionId, "res-" + itemId));
    }

    private void insertExternalMessage(String tenant, String sessionId, String itemId,
            String resourceId, String role, long sequence, List<ItemPartRecord> parts,
            boolean corruptDigest) throws Exception {
        byte[] bodyBytes = objectMapper.writeValueAsBytes(parts);
        String sha256 = corruptDigest ? "0".repeat(64) : DigestUtils.sha256Hex(bodyBytes);
        jdbc.update("INSERT INTO ma_resource (tenant_id, session_id, resource_id, kind,"
                        + " schema_version, byte_length, sha256, storage_kind, inline_bytes,"
                        + " state, gmt_create)"
                        + " VALUES (?, ?, ?, 'managed-message-parts', 1, ?, ?, 'MYSQL_INLINE', ?,"
                        + " 'REFERENCED', ?)",
                tenant, sessionId, resourceId, bodyBytes.length, sha256, bodyBytes, sequence);
        String resourceRef = ManagedIdentityRefs.resourceRef(tenant, sessionId, resourceId);
        jdbc.update("INSERT INTO ma_message (tenant_id, session_id, item_id, turn_id,"
                        + " item_type, item_role, item_status, attributes_json,"
                        + " first_sequence, last_sequence, gmt_create, gmt_modified,"
                        + " revision, parts_json, body_resource_ref)"
                        + " VALUES (?, ?, ?, ?, 'message', ?, 'completed', '{}', ?, ?, ?, ?, 1, '[]', ?)",
                tenant, sessionId, itemId, "turn-" + itemId, role,
                sequence, sequence, sequence, sequence, resourceRef);
    }

    private static ItemPartRecord textPart(String partId, String type, String text) {
        return new ItemPartRecord(partId, type, text, 1L, 1L, 1L, 1L, 1L);
    }

    private static String newTenant() {
        return UUID.randomUUID().toString();
    }

    private static AuthenticatedTenantActor actor(String tenant, String actorId) {
        return new AuthenticatedTenantActor() {
            @Override
            public String tenantId() {
                return tenant;
            }

            @Override
            public String actorId() {
                return actorId;
            }

            @Override
            public String getName() {
                return actorId;
            }
        };
    }
}
