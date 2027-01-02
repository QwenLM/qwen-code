package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.api.AuthenticatedTenantActor;
import com.alibaba.qwen.code.managedagent.api.TenantContextFilter;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ItemPartRecord;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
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
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:managed-session-title-history;MODE=MySQL;"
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
class ManagedSessionTitleHistoryTest {
    private static final String HISTORY_PATH = "/api/agent/web-shell/v1/sessions/title-history";
    private static final String RENAME_PATH = "/api/agent/web-shell/v1/sessions/rename";
    private static final String SEARCH_PATH = "/api/agent/web-shell/v1/sessions/search";

    @Autowired
    private MockMvc mvc;

    @Autowired
    @Qualifier("managedJdbcTemplate")
    private JdbcTemplate jdbc;

    @Autowired
    @Qualifier("managedAgentObjectMapper")
    private ObjectMapper objectMapper;

    @Test
    void recordsDisplacedTitlesPreservesEarliestPromptAndMatchesInSearch() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String actor = "alice";
        String sessionId = insertSession(
                tenant, actor, null, "Local Managed Agent dogfooding prompt",
                "Latest follow-up preview", 1000L);

        // First rename displaces the immutable opening prompt, never ma_session.preview.
        rename(tenant, actor, sessionId, "Off-topic worktree title");
        // Idempotent duplicate rename does not add a duplicate history row.
        rename(tenant, actor, sessionId, "Off-topic worktree title");
        // Second rename displaces the previous explicit title.
        rename(tenant, actor, sessionId, "Local Managed Parent");

        JsonNode response = fetchHistory(tenant, actor, sessionId);
        assertThat(OpenApiContract.load().validate(
                "/components/schemas/WebShellSessionTitleHistoryResponse", response)).isEmpty();
        assertThat(response.path("sessionId").asText()).isEqualTo(sessionId);
        assertThat(response.path("current").path("displayName").asText()).isEqualTo("Local Managed Parent");
        assertThat(response.path("current").path("source").asText()).isEqualTo("manual");
        JsonNode history = response.path("history");
        assertThat(history).hasSize(2);
        assertThat(history.get(0).path("displayName").asText()).isEqualTo("Off-topic worktree title");
        assertThat(history.get(0).path("source").asText()).isEqualTo("manual");
        assertThat(history.get(1).path("displayName").asText())
                .isEqualTo("Local Managed Agent dogfooding prompt");
        assertThat(history.get(1).path("source").asText()).isEqualTo("prompt");

        // Searching by a former explicit title absent from the opening prompt finds title_history.
        JsonNode formerSearch = search(tenant, actor, "Off-topic worktree");
        assertThat(formerSearch.path("truncated").asBoolean()).isFalse();
        assertThat(formerSearch.path("data")).hasSize(1);
        JsonNode formerHit = formerSearch.path("data").get(0);
        assertThat(formerHit.path("session").path("sessionId").asText()).isEqualTo(sessionId);
        assertThat(formerHit.path("match").path("field").asText()).isEqualTo("title_history");
        assertThat(formerHit.path("match").path("snippet").asText())
                .contains("Off-topic worktree title");

        // Searching by the prompt finds title_history with exact offsets.
        JsonNode search = search(tenant, actor, "dogfooding prompt");
        assertThat(search.path("data")).hasSize(1);
        JsonNode hit = search.path("data").get(0);
        assertThat(hit.path("session").path("sessionId").asText()).isEqualTo(sessionId);
        assertThat(hit.path("match").path("field").asText()).isEqualTo("title_history");
        JsonNode match = hit.path("match");
        String snippet = match.path("snippet").asText();
        int matchStart = match.path("matchStart").asInt(-1);
        int matchEnd = match.path("matchEnd").asInt(-1);
        assertThat(snippet).contains("dogfooding prompt");
        assertThat(matchStart).isGreaterThanOrEqualTo(0);
        assertThat(matchEnd - matchStart).isEqualTo("dogfooding prompt".length());
        assertThat(snippet.substring(matchStart, matchEnd).toLowerCase(Locale.ROOT))
                .isEqualTo("dogfooding prompt");

        // updatedAt is pinned to the rename time even after gmt_modified advances.
        String currentUpdatedAt = response.path("current").path("updatedAt").asText();
        jdbc.update("UPDATE ma_session SET gmt_modified = gmt_modified + 500000"
                        + " WHERE tenant_id = ? AND session_id = ?",
                tenant, sessionId);
        assertThat(fetchHistory(tenant, actor, sessionId).path("current").path("updatedAt").asText())
                .isEqualTo(currentUpdatedAt);

        // Exceeding 20 renames caps history at 20 while pinning the earliest prompt.
        for (int i = 0; i < 23; i++) {
            rename(tenant, actor, sessionId, "Iteration " + i);
        }
        JsonNode capped = fetchHistory(tenant, actor, sessionId);
        assertThat(capped.path("history")).hasSize(20);
        assertThat(capped.path("history").get(19).path("source").asText()).isEqualTo("prompt");
        assertThat(capped.path("history").get(19).path("displayName").asText())
                .isEqualTo("Local Managed Agent dogfooding prompt");
    }

    @Test
    void returnsNullCurrentAndEmptyHistoryWhenSessionHasNoTitleOrPreview() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String actor = "alice";
        String sessionId = insertSession(tenant, actor, null, null, "", 3000L);

        JsonNode response = fetchHistory(tenant, actor, sessionId);
        assertThat(OpenApiContract.load().validate(
                "/components/schemas/WebShellSessionTitleHistoryResponse", response)).isEmpty();
        assertThat(response.path("sessionId").asText()).isEqualTo(sessionId);
        assertThat(response.path("current").isNull()).isTrue();
        assertThat(response.path("history")).isEmpty();
    }

    @Test
    void titledNeverRenamedSessionWithLatestPreviewHasNoFabricatedPromptHistory() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String actor = "alice";
        String sessionId = insertSession(
                tenant, actor, "Titled current", null, "Latest user message", 2000L);

        JsonNode response = fetchHistory(tenant, actor, sessionId);
        assertThat(response.path("current").path("displayName").asText()).isEqualTo("Titled current");
        assertThat(response.path("history")).isEmpty();

        JsonNode search = search(tenant, actor, "Latest user message");
        for (JsonNode hit : search.path("data")) {
            if (hit.path("session").path("sessionId").asText().equals(sessionId)) {
                assertThat(hit.path("match").path("field").asText()).isNotEqualTo("title_history");
            }
        }
    }

    @Test
    void multiTurnUntitledSessionRenameStoresFirstPromptNotLatestMessage() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String actor = "alice";
        String sessionId = createSession(
                tenant, actor, null, List.of(Map.of("type", "input_text", "text", "First opening prompt")));
        jdbc.update("UPDATE ma_session SET preview = ? WHERE tenant_id = ? AND session_id = ?",
                "Latest follow-up message", tenant, sessionId);

        rename(tenant, actor, sessionId, "Renamed parent");

        JsonNode response = fetchHistory(tenant, actor, sessionId);
        assertThat(response.path("history")).hasSize(1);
        assertThat(response.path("history").get(0).path("displayName").asText())
                .isEqualTo("First opening prompt");
        assertThat(response.path("history").get(0).path("source").asText()).isEqualTo("prompt");
    }

    @Test
    void truncatesLongOpeningPromptCurrentDisplayNameToSchemaLimit() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String actor = "alice";
        String longPrompt = "长".repeat(600);
        String sessionId = insertSession(tenant, actor, null, longPrompt, longPrompt, 2500L);

        JsonNode response = fetchHistory(tenant, actor, sessionId);
        assertThat(OpenApiContract.load().validate(
                "/components/schemas/WebShellSessionTitleHistoryResponse", response)).isEmpty();
        assertThat(response.path("current").path("displayName").asText()).hasSize(512);
        assertThat(response.path("current").path("source").asText()).isEqualTo("prompt");
    }

    @Test
    void unicodeFormerTitleSearchHighlightsOriginalTextAtExactOffsets() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String actor = "alice";
        String sessionId = insertSession(tenant, actor, null, "İstanbul deployment", "", 1000L);
        rename(tenant, actor, sessionId, "Renamed away");

        for (String query : List.of("bul", "stan")) {
            JsonNode search = search(tenant, actor, query);
            assertThat(search.path("data")).hasSize(1);
            JsonNode hit = search.path("data").get(0);
            assertThat(hit.path("session").path("sessionId").asText()).isEqualTo(sessionId);
            assertThat(hit.path("match").path("field").asText()).isEqualTo("title_history");
            String snippet = hit.path("match").path("snippet").asText();
            int start = hit.path("match").path("matchStart").asInt(-1);
            int end = hit.path("match").path("matchEnd").asInt(-1);
            assertThat(snippet.substring(start, end)).isEqualTo(query);
        }
    }

    @Test
    void displacedTitleKeepsItsOwnTitleUpdatedAtTimestamp() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String actor = "alice";
        String sessionId = insertSession(tenant, actor, "First title", null, "", 5000L);
        jdbc.update("UPDATE ma_session SET title_updated_at = 5000 WHERE tenant_id = ? AND session_id = ?",
                tenant, sessionId);

        rename(tenant, actor, sessionId, "Second title");

        JsonNode history = fetchHistory(tenant, actor, sessionId).path("history");
        assertThat(history).hasSize(1);
        assertThat(history.get(0).path("displayName").asText()).isEqualTo("First title");
        assertThat(Instant.parse(history.get(0).path("updatedAt").asText()).toEpochMilli())
                .isEqualTo(5000L);
    }

    @Test
    void legacyNullTitleSourceAndTimestampFallBackToManualAndGmtModified() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String actor = "alice";
        String sessionId = insertSession(tenant, actor, "Legacy title", null, "", 6000L);
        jdbc.update(
                "UPDATE ma_session SET title_source = NULL, title_updated_at = NULL,"
                        + " gmt_modified = 4321 WHERE tenant_id = ? AND session_id = ?",
                tenant, sessionId);

        JsonNode response = fetchHistory(tenant, actor, sessionId);
        assertThat(response.path("current").path("displayName").asText()).isEqualTo("Legacy title");
        assertThat(response.path("current").path("source").asText()).isEqualTo("manual");
        assertThat(Instant.parse(response.path("current").path("updatedAt").asText()).toEpochMilli())
                .isEqualTo(4321L);
    }

    @Test
    void creationTitleUpdatedAtStaysStableAcrossLaterActivity() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String actor = "alice";
        String sessionId = createSession(
                tenant, actor, "Creation title",
                List.of(Map.of("type", "input_text", "text", "Opening prompt")));

        Map<String, Object> row = jdbc.queryForMap(
                "SELECT title_source, title_updated_at FROM ma_session"
                        + " WHERE tenant_id = ? AND session_id = ?",
                tenant, sessionId);
        assertThat(row.get("title_source")).isEqualTo("manual");
        assertThat(row.get("title_updated_at")).isNotNull();
        String before = fetchHistory(tenant, actor, sessionId).path("current").path("updatedAt").asText();
        jdbc.update("UPDATE ma_session SET gmt_modified = gmt_modified + 500000"
                        + " WHERE tenant_id = ? AND session_id = ?",
                tenant, sessionId);
        assertThat(fetchHistory(tenant, actor, sessionId).path("current").path("updatedAt").asText())
                .isEqualTo(before);
    }

    @Test
    void limitOnePageReturnsOnlyTitleHitAndMarksTruncated() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String actor = "alice";
        String titleHit = insertSession(tenant, actor, "needle current title", null, "", 3000L);
        String formerHit = insertSession(tenant, actor, "Renamed away", "needle opening prompt", "", 2000L);
        rename(tenant, actor, formerHit, "Final title B");
        String contentHit = insertSession(tenant, actor, "Content only", null, "", 1000L);
        String parts = objectMapper.writeValueAsString(List.of(
                new ItemPartRecord("p1", "input_text", "body carries needle", 1L, 1L, 1L, 1L, 1L)));
        jdbc.update("INSERT INTO ma_message (tenant_id, session_id, item_id, turn_id,"
                        + " item_type, item_role, item_status, attributes_json,"
                        + " first_sequence, last_sequence, gmt_create, gmt_modified,"
                        + " revision, parts_json)"
                        + " VALUES (?, ?, 'item-1', 'turn-1', 'message', 'user', 'completed',"
                        + " '{}', 1, 1, 1, 1, 1, ?)",
                tenant, contentHit, parts);

        JsonNode search = search(tenant, actor, "needle", 1);
        assertThat(search.path("truncated").asBoolean()).isTrue();
        assertThat(search.path("data")).hasSize(1);
        assertThat(search.path("data").get(0).path("session").path("sessionId").asText())
                .isEqualTo(titleHit);
        assertThat(search.path("data").get(0).path("match").path("field").asText()).isEqualTo("title");
    }

    @Test
    void synthesizesPromptFallbackForPreExistingRenamedSessionsAndEnforcesAuthorization() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String owner = "alice";
        String stranger = "bob";
        String sessionId = insertSession(
                tenant, owner, "Pre-existing renamed title",
                "Legacy original prompt text", "Latest preview after rename", 2000L);

        JsonNode response = fetchHistory(tenant, owner, sessionId);
        assertThat(response.path("current").path("displayName").asText())
                .isEqualTo("Pre-existing renamed title");
        assertThat(response.path("history")).hasSize(1);
        assertThat(response.path("history").get(0).path("displayName").asText())
                .isEqualTo("Legacy original prompt text");
        assertThat(response.path("history").get(0).path("source").asText()).isEqualTo("prompt");

        // Legacy renamed session is searchable by its displaced opening prompt.
        JsonNode search = search(tenant, owner, "Legacy original");
        assertThat(search.path("data")).hasSize(1);
        assertThat(search.path("data").get(0).path("match").path("field").asText())
                .isEqualTo("title_history");

        // The first post-deploy rename keeps the opening prompt before the displaced title.
        rename(tenant, owner, sessionId, "Post-deploy title");
        JsonNode afterRename = fetchHistory(tenant, owner, sessionId);
        assertThat(afterRename.path("current").path("displayName").asText())
                .isEqualTo("Post-deploy title");
        assertThat(afterRename.path("history")).hasSize(2);
        assertThat(afterRename.path("history").get(0).path("displayName").asText())
                .isEqualTo("Pre-existing renamed title");
        assertThat(afterRename.path("history").get(0).path("source").asText()).isEqualTo("manual");
        assertThat(afterRename.path("history").get(1).path("displayName").asText())
                .isEqualTo("Legacy original prompt text");
        assertThat(afterRename.path("history").get(1).path("source").asText()).isEqualTo("prompt");

        // Another user in the same tenant cannot read a private session's title history.
        mvc.perform(withPrincipal(post(HISTORY_PATH), tenant, stranger)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(objectMapper.writeValueAsString(Map.of("sessionId", sessionId))))
                .andExpect(status().isNotFound());
    }

    private void rename(String tenant, String actor, String sessionId, String title) throws Exception {
        mvc.perform(withPrincipal(post(RENAME_PATH), tenant, actor)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(objectMapper.writeValueAsString(Map.of(
                                "idempotencyKey", "rename-" + UUID.randomUUID(),
                                "sessionId", sessionId,
                                "title", title))))
                .andExpect(status().isOk());
    }

    private JsonNode fetchHistory(String tenant, String actor, String sessionId) throws Exception {
        String body = mvc.perform(withPrincipal(post(HISTORY_PATH), tenant, actor)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(objectMapper.writeValueAsString(Map.of("sessionId", sessionId))))
                .andExpect(status().isOk())
                .andExpect(header().string("Cache-Control", "no-store"))
                .andReturn().getResponse().getContentAsString();
        return objectMapper.readTree(body);
    }

    private JsonNode search(String tenant, String actor, String query) throws Exception {
        return search(tenant, actor, query, null);
    }

    private JsonNode search(String tenant, String actor, String query, Integer limit) throws Exception {
        Map<String, Object> request = new LinkedHashMap<>();
        request.put("query", query);
        if (limit != null) {
            request.put("limit", limit);
        }
        String body = mvc.perform(withPrincipal(post(SEARCH_PATH), tenant, actor)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(objectMapper.writeValueAsString(request)))
                .andExpect(status().isOk())
                .andReturn().getResponse().getContentAsString();
        return objectMapper.readTree(body);
    }

    private String createSession(String tenant, String actor, String title,
            List<Map<String, Object>> input) throws Exception {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("idempotencyKey", "title-history-" + UUID.randomUUID());
        body.put("agentId", "qwen-code");
        body.put("input", input);
        if (title != null) {
            body.put("title", title);
        }
        String response = mvc.perform(withPrincipal(
                        post("/api/agent/web-shell/v1/sessions/create"), tenant, actor)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(objectMapper.writeValueAsString(body)))
                .andExpect(status().isAccepted())
                .andReturn().getResponse().getContentAsString(StandardCharsets.UTF_8);
        return objectMapper.readTree(response).path("sessionId").asText();
    }

    private String insertSession(
            String tenant, String actor, String title, String preview, long nowMs)
            throws Exception {
        return insertSession(tenant, actor, title, null, preview, nowMs);
    }

    private String insertSession(String tenant, String actor, String title,
            String openingPrompt, String preview, long nowMs) throws Exception {
        String sessionId = createSession(tenant, actor, title, List.of());
        boolean hasTitle = title != null && !title.isBlank();
        jdbc.update(
                "UPDATE ma_session SET title = ?, title_source = ?, title_updated_at = ?,"
                        + " opening_prompt = ?, preview = ?, gmt_create = ?, gmt_modified = ?"
                        + " WHERE tenant_id = ? AND session_id = ?",
                title, hasTitle ? "manual" : null, hasTitle ? nowMs : null,
                openingPrompt, preview, nowMs, nowMs, tenant, sessionId);
        return sessionId;
    }

    private MockHttpServletRequestBuilder withPrincipal(
            MockHttpServletRequestBuilder builder, String tenant, String actor) {
        return builder
                .header(TenantContextFilter.HEADER, tenant)
                .principal(new AuthenticatedTenantActor() {
                    @Override
                    public String tenantId() {
                        return tenant;
                    }

                    @Override
                    public String actorId() {
                        return actor;
                    }

                    @Override
                    public String getName() {
                        return actor;
                    }
                });
    }
}
