package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellModelOption;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellModelReasoning;
import com.alibaba.qwen.code.managedagent.model.DirectModelSelection;
import com.alibaba.qwen.code.managedagent.model.ReasoningDeclaration;
import com.alibaba.qwen.code.managedagent.model.SessionModelConfig;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnModelSelection;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.lang3.StringUtils;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.annotation.Transactional;

import java.io.IOException;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.Clock;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;

@Repository
public class ManagedModelCatalogStore {
    static final long MAX_SAFE_INTEGER = 9_007_199_254_740_991L;
    private static final int MAX_CATALOG_ENTRIES = 256;
    private static final int MAX_ALLOWED_ACTORS = 256;
    private static final TypeReference<List<CatalogEntry>> ENTRY_LIST = new TypeReference<>() { };
    private static final ObjectMapper REASONING_JSON = new ObjectMapper();
    /** The columns of {@code ma_session} and {@code ma_turn} that {@link #readSelection} reads. */
    static final String SELECTION_COLUMNS = "model_id, model_revision, reasoning_effort, model_context_window,"
            + " model_reasoning_efforts, is_host_catalog_model, model_reasoning";

    private final JdbcTemplate jdbc;
    private final ObjectMapper json;
    private final Clock clock;
    private final List<CatalogEntry> staticEntries;

    @Autowired
    public ManagedModelCatalogStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentObjectMapper") ObjectMapper json,
            ManagedAgentSettings settings) {
        this(jdbc, json, settings, Clock.systemUTC());
    }

    ManagedModelCatalogStore(JdbcTemplate jdbc, ObjectMapper json,
            ManagedAgentSettings settings, Clock clock) {
        this.jdbc = jdbc;
        this.json = json;
        this.clock = clock == null ? Clock.systemUTC() : clock;
        this.staticEntries = ManagedSessionModelConfigs.catalog(settings).stream()
                .map(opt -> new CatalogEntry(opt.modelId(), opt.label(),
                        opt.contextWindowSize(), opt.reasoningEfforts(), null))
                .toList();
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record CatalogEntry(String modelId, String label, Long contextWindowSize,
            List<String> reasoningEfforts, List<String> allowedActorIds, ReasoningDeclaration reasoning) {
        public CatalogEntry(String modelId, String label, Long contextWindowSize,
                List<String> reasoningEfforts, List<String> allowedActorIds) {
            this(modelId, label, contextWindowSize, reasoningEfforts, allowedActorIds, null);
        }

        public WebShellModelOption toWebShellOption() {
            return new WebShellModelOption(modelId, label, reasoningEfforts, contextWindowSize,
                    reasoning == null ? null : new WebShellModelReasoning(
                            reasoning.supports(ReasoningDeclaration.OFF), reasoning.efforts() == null,
                            reasoning.defaultEffort()));
        }

        /** Whether {@code effort}, a tier or {@link ReasoningDeclaration#OFF}, can be selected. */
        boolean supports(String effort) {
            return reasoning != null ? reasoning.supports(effort)
                    : reasoningEfforts != null && reasoningEfforts.contains(effort);
        }

        public boolean allowsActor(String actorId) {
            return allowedActorIds == null
                    || (actorId != null && allowedActorIds.contains(actorId));
        }
    }

    public record CatalogSnapshot(Long revision, String source, List<CatalogEntry> models) {
        public CatalogSnapshot {
            models = models == null ? List.of() : List.copyOf(models);
        }
    }

    /**
     * A selection that passed its checks. {@code grantActor} is set when the host selected the model directly:
     * only that actor may start new work on it, and no catalog is consulted.
     */
    record ResolvedSelection(TurnModelSelection model, String grantActor) { }

    private record DynamicRow(long revision, List<CatalogEntry> entries) { }

    public CatalogSnapshot getCatalog(String tenantId) {
        requireTenant(tenantId);
        DynamicRow dynamic = findDynamicRow(tenantId);
        if (dynamic != null) {
            return new CatalogSnapshot(dynamic.revision(), "dynamic", dynamic.entries());
        }
        return new CatalogSnapshot(null, "static", staticEntries);
    }

    @Transactional("managedAgentTransactionManager")
    public CatalogSnapshot putCatalog(String tenantId, Long expectedRevision, List<CatalogEntry> rawModels) {
        requireTenant(tenantId);
        if (expectedRevision != null && (expectedRevision < 0L || expectedRevision >= MAX_SAFE_INTEGER)) {
            throw invalidCatalog("Invalid expectedRevision.");
        }
        List<CatalogEntry> normalized = validateDynamicEntries(rawModels);
        String serialized = writeEntries(normalized);
        long now = clock.millis();
        if (expectedRevision == null || expectedRevision == 0L) {
            try {
                jdbc.update("INSERT INTO ma_model_catalog (tenant_id, revision, catalog_json, gmt_create, gmt_modified)"
                        + " VALUES (?, 1, ?, ?, ?)", tenantId, serialized, now, now);
                return new CatalogSnapshot(1L, "dynamic", normalized);
            } catch (DuplicateKeyException conflict) {
                DynamicRow current = findDynamicRow(tenantId);
                if (current != null && current.revision() == 1L && current.entries().equals(normalized)) {
                    return new CatalogSnapshot(1L, "dynamic", current.entries());
                }
                throw catalogConflict();
            }
        }
        long next = expectedRevision + 1L;
        int updated = jdbc.update("UPDATE ma_model_catalog SET revision = ?, catalog_json = ?, gmt_modified = ?"
                + " WHERE tenant_id = ? AND revision = ?", next, serialized, now, tenantId, expectedRevision);
        if (updated == 1) {
            return new CatalogSnapshot(next, "dynamic", normalized);
        }
        DynamicRow current = findDynamicRow(tenantId);
        if (current != null && current.revision() == next && current.entries().equals(normalized)) {
            return new CatalogSnapshot(next, "dynamic", current.entries());
        }
        throw catalogConflict();
    }

    @Transactional("managedAgentTransactionManager")
    public CatalogSnapshot deleteCatalog(String tenantId, Long expectedRevision) {
        requireTenant(tenantId);
        if (expectedRevision != null) {
            if (expectedRevision < 1L || expectedRevision > MAX_SAFE_INTEGER) {
                throw invalidCatalog("Invalid expectedRevision.");
            }
            int deleted = jdbc.update("DELETE FROM ma_model_catalog WHERE tenant_id = ? AND revision = ?",
                    tenantId, expectedRevision);
            if (deleted == 0) {
                throw catalogConflict();
            }
        } else {
            jdbc.update("DELETE FROM ma_model_catalog WHERE tenant_id = ?", tenantId);
        }
        return new CatalogSnapshot(null, "static", staticEntries);
    }

    List<WebShellModelOption> staticOptions() {
        return staticEntries.stream().map(CatalogEntry::toWebShellOption).toList();
    }

    List<WebShellModelOption> visibleOptions(String tenantId, String actorId) {
        return visibleOptions(tenantId, actorId, true, true);
    }

    List<WebShellModelOption> visibleOptions(
            String tenantId, String actorId, boolean hostModelCatalogSupported, boolean modelReasoningSupported) {
        if (StringUtils.isBlank(tenantId)) {
            return staticEntries.stream()
                    .filter(entry -> hostModelCatalogSupported || entry.contextWindowSize() == null)
                    .map(CatalogEntry::toWebShellOption)
                    .toList();
        }
        DynamicRow dynamic = findDynamicRow(tenantId);
        if (dynamic != null) {
            if (!hostModelCatalogSupported) {
                return List.of();
            }
            return dynamic.entries().stream()
                    .filter(entry -> entry.allowsActor(actorId)
                            && (modelReasoningSupported || entry.reasoning() == null))
                    .map(CatalogEntry::toWebShellOption)
                    .toList();
        }
        return staticEntries.stream()
                .filter(entry -> entry.allowsActor(actorId)
                        && (hostModelCatalogSupported || entry.contextWindowSize() == null))
                .map(CatalogEntry::toWebShellOption)
                .toList();
    }

    ResolvedSelection resolveInitialSelection(SessionCreationCommand command, boolean workspaceFilesEnabled) {
        if (command.directModel() != null) {
            return resolveDirectSelection(command.directModel(), command.actorId(), 1L, workspaceFilesEnabled);
        }
        String modelId = command.modelId();
        DynamicRow dynamic = modelId != null ? findDynamicRow(command.tenantId()) : null;
        List<CatalogEntry> visible = modelId == null ? List.of()
                : (dynamic != null ? dynamic.entries() : staticEntries).stream()
                        .filter(entry -> entry.allowsActor(command.actorId()))
                        .toList();
        ManagedSessionModelConfigs.validateInitialSelection(visible, workspaceFilesEnabled,
                command.modelConfig(), modelId,
                command.reasoningEffort(), command.reasoningEffortSupported());
        if (modelId == null) {
            return null;
        }
        return resolve(visible, modelId, command.reasoningEffort(), dynamic != null, 1L,
                command.hostModelCatalogSupported(), command.modelReasoningSupported());
    }

    private static ResolvedSelection resolve(List<CatalogEntry> visible, String modelId,
            String reasoningEffort, boolean hostCatalog, long revision, boolean hostModelCatalogSupported,
            boolean modelReasoningSupported) {
        CatalogEntry matched = visible.stream()
                .filter(entry -> entry.modelId().equals(modelId))
                .findFirst()
                .orElseThrow();
        TurnModelSelection model = new TurnModelSelection(modelId, revision, reasoningEffort,
                matched.contextWindowSize(), matched.reasoningEfforts(), hostCatalog, matched.reasoning());
        if (model.requiresHostModelCatalog() && !hostModelCatalogSupported) {
            throw new ManagedAgentException(409, "unsupported_feature",
                    "Host model catalog metadata is unavailable.");
        }
        if (model.reasoning() != null && !modelReasoningSupported) {
            throw new ManagedAgentException(409, "unsupported_feature",
                    "Model reasoning declarations are unavailable.");
        }
        return new ResolvedSelection(model, null);
    }

    ResolvedSelection resolveDirectSelection(DirectModelSelection direct, String actorId, long revision,
            boolean supported) {
        if (!supported) {
            throw new ManagedAgentException(409, "unsupported_feature", "Direct model selection is unavailable.");
        }
        ReasoningDeclaration reasoning = direct.reasoning();
        return new ResolvedSelection(new TurnModelSelection(direct.modelId(), revision, direct.reasoningEffort(),
                direct.contextWindowSize(), reasoning == null ? null : reasoning.efforts(), true, reasoning), actorId);
    }

    ResolvedSelection resolveCatalogChange(String tenantId, String actorId,
            boolean workspaceFilesEnabled, boolean modelSelectionSupported,
            String modelId, long revision, String reasoningEffort, boolean reasoningEffortSupported,
            boolean hostModelCatalogSupported, boolean modelReasoningSupported) {
        if (!modelSelectionSupported || !workspaceFilesEnabled) {
            throw new ManagedAgentException(409, "unsupported_feature", "Model selection is unavailable");
        }
        DynamicRow dynamic = findDynamicRow(tenantId);
        if (dynamic == null && staticEntries.isEmpty()) {
            throw new ManagedAgentException(409, "unsupported_feature", "Model selection is unavailable");
        }
        List<CatalogEntry> visible = (dynamic != null ? dynamic.entries() : staticEntries).stream()
                .filter(entry -> entry.allowsActor(actorId))
                .toList();
        ManagedSessionModelConfigs.validateCatalogChange(visible, modelId, reasoningEffort, reasoningEffortSupported);
        return resolve(visible, modelId, reasoningEffort, dynamic != null, revision, hostModelCatalogSupported,
                modelReasoningSupported);
    }

    TurnModelSelection refreshSessionSelectionForNewWork(String tenantId, String actorId, String sessionId) {
        var rows = jdbc.query("SELECT " + SELECTION_COLUMNS + ", model_grant_actor_key FROM ma_session"
                + " WHERE tenant_id = ? AND session_id = ?",
                (row, index) -> new ResolvedSelection(readSelection(row), row.getString("model_grant_actor_key")),
                tenantId, sessionId);
        if (rows.isEmpty() || rows.getFirst().model() == null) {
            return null;
        }
        TurnModelSelection current = rows.getFirst().model();
        if (rows.getFirst().grantActor() != null) {
            requireModelGrant(rows.getFirst().grantActor(), actorId);
            return current;
        }
        DynamicRow dynamic = findDynamicRow(tenantId);
        List<CatalogEntry> source = dynamic != null ? dynamic.entries() : staticEntries;
        CatalogEntry entry = source.stream()
                .filter(candidate -> candidate.modelId().equals(current.modelId()) && candidate.allowsActor(actorId))
                .findFirst()
                .orElseThrow(() -> new ManagedAgentException(409, "model_unavailable",
                        "The selected model is no longer available in the host catalog."));
        if (current.reasoningEffort() != null && !entry.supports(current.reasoningEffort())) {
            throw new ManagedAgentException(409, "model_unavailable",
                    "The selected reasoning effort is no longer supported by the model.");
        }
        Long refreshedWindow = entry.contextWindowSize();
        String refreshedEfforts = encodeReasoningEfforts(entry.reasoningEfforts());
        boolean hostCatalog = dynamic != null;
        if (!Objects.equals(refreshedWindow, current.contextWindowSize())
                || !Objects.equals(entry.reasoningEfforts(), current.reasoningEfforts())
                || hostCatalog != current.hostCatalog()
                || !Objects.equals(entry.reasoning(), current.reasoning())) {
            jdbc.update("UPDATE ma_session SET model_context_window = ?, model_reasoning_efforts = ?,"
                    + " is_host_catalog_model = ?, model_reasoning = ? WHERE tenant_id = ? AND session_id = ?",
                    refreshedWindow, refreshedEfforts, hostCatalog ? 1 : 0, encodeReasoning(entry.reasoning()),
                    tenantId, sessionId);
        }
        return new TurnModelSelection(current.modelId(), current.revision(), current.reasoningEffort(),
                refreshedWindow, entry.reasoningEfforts(), hostCatalog, entry.reasoning());
    }

    void putCompressionModelSelection(Map<String, Object> request,
            String tenantId, String actorId, String sessionId) {
        TurnModelSelection selection = refreshSessionSelectionForNewWork(tenantId, actorId, sessionId);
        if (selection != null) {
            request.put("modelSelection", ManagedSessionModelConfigs.selectionPayload(selection));
        }
    }

    /** Refuses new work of an actor other than the one that a direct selection was made for. */
    static void requireModelGrant(String grantActor, String actorId) {
        if (grantActor != null && !grantActor.equals(actorId)) {
            throw new ManagedAgentException(409, "model_unavailable",
                    "The selected model is available only to the actor it was selected for.");
        }
    }

    /** Reads {@link #SELECTION_COLUMNS}, or null when no model is selected. */
    static TurnModelSelection readSelection(ResultSet row) throws SQLException {
        String modelId = row.getString("model_id");
        if (modelId == null) {
            return null;
        }
        long window = row.getLong("model_context_window");
        Long contextWindow = row.wasNull() ? null : window;
        return new TurnModelSelection(modelId, row.getLong("model_revision"), row.getString("reasoning_effort"),
                contextWindow, decodeReasoningEfforts(row.getString("model_reasoning_efforts")),
                row.getInt("is_host_catalog_model") != 0, decodeReasoning(row.getString("model_reasoning")));
    }

    static String encodeReasoning(ReasoningDeclaration reasoning) {
        try {
            return reasoning == null ? null : REASONING_JSON.writeValueAsString(reasoning.wireValue());
        } catch (JsonProcessingException error) {
            throw new IllegalStateException("The reasoning declaration cannot be serialized.", error);
        }
    }

    private static ReasoningDeclaration decodeReasoning(String raw) {
        try {
            return raw == null ? null : REASONING_JSON.readValue(raw, ReasoningDeclaration.class);
        } catch (JsonProcessingException error) {
            throw new IllegalStateException("The stored reasoning declaration is invalid.", error);
        }
    }

    static String encodeReasoningEfforts(List<String> efforts) {
        return efforts == null || efforts.isEmpty() ? null : String.join(",", efforts);
    }

    static List<String> decodeReasoningEfforts(String encoded) {
        return StringUtils.isBlank(encoded) ? null : List.copyOf(Arrays.asList(encoded.split(",")));
    }

    private DynamicRow findDynamicRow(String tenantId) {
        if (StringUtils.isBlank(tenantId)) {
            return null;
        }
        var rows = jdbc.query("SELECT revision, catalog_json FROM ma_model_catalog WHERE tenant_id = ?",
                (row, index) -> new DynamicRow(row.getLong("revision"), readEntries(row.getString("catalog_json"))),
                tenantId);
        return rows.isEmpty() ? null : rows.getFirst();
    }

    private List<CatalogEntry> readEntries(String raw) {
        try {
            List<CatalogEntry> parsed = json.readValue(raw, ENTRY_LIST);
            return parsed == null ? List.of() : List.copyOf(parsed);
        } catch (IOException error) {
            throw new IllegalStateException("Stored host model catalog JSON is invalid.", error);
        }
    }

    private String writeEntries(List<CatalogEntry> entries) {
        try {
            return json.writeValueAsString(entries);
        } catch (JsonProcessingException error) {
            throw new IllegalStateException("Host model catalog cannot be serialized.", error);
        }
    }

    private static List<CatalogEntry> validateDynamicEntries(List<CatalogEntry> rawModels) {
        if (rawModels == null || rawModels.size() > MAX_CATALOG_ENTRIES) {
            throw invalidCatalog("Invalid host model catalog.");
        }
        var seenModelIds = new HashSet<String>();
        var validated = new ArrayList<CatalogEntry>(rawModels.size());
        for (CatalogEntry entry : rawModels) {
            if (entry == null) {
                throw invalidCatalog("Catalog entry must not be null.");
            }
            String id = entry.modelId();
            String label = entry.label() == null ? id : entry.label();
            if (StringUtils.isBlank(id) || id.length() > 128
                    || id.chars().anyMatch(Character::isISOControl) || !seenModelIds.add(id)
                    || StringUtils.isBlank(label) || label.length() > 512
                    || label.chars().anyMatch(Character::isISOControl)) {
                throw invalidCatalog("Invalid or duplicate model catalog entry.");
            }
            Long window = entry.contextWindowSize();
            if (window != null && (window < 1L || window > MAX_SAFE_INTEGER)) {
                throw invalidCatalog("Invalid model contextWindowSize.");
            }
            List<String> efforts = null;
            if (entry.reasoningEfforts() != null && !entry.reasoningEfforts().isEmpty()) {
                var seenEfforts = new HashSet<String>();
                var tierList = new ArrayList<String>(entry.reasoningEfforts().size());
                for (String effort : entry.reasoningEfforts()) {
                    if (!SessionModelConfig.isValidReasoningEffort(effort) || !seenEfforts.add(effort)) {
                        throw invalidCatalog("Invalid or duplicate reasoning effort.");
                    }
                    tierList.add(effort);
                }
                efforts = List.copyOf(tierList);
            }
            ReasoningDeclaration reasoning = entry.reasoning();
            if (reasoning != null) {
                if (efforts != null && !efforts.equals(reasoning.efforts())) {
                    throw invalidCatalog("reasoningEfforts must match the reasoning declaration.");
                }
                efforts = reasoning.efforts();
            }
            List<String> actors = null;
            if (entry.allowedActorIds() != null) {
                if (entry.allowedActorIds().size() > MAX_ALLOWED_ACTORS) {
                    throw invalidCatalog("Too many allowedActorIds on model catalog entry.");
                }
                var seenActors = new HashSet<String>();
                var actorList = new ArrayList<String>(entry.allowedActorIds().size());
                for (String actor : entry.allowedActorIds()) {
                    if (StringUtils.isBlank(actor) || actor.length() > 128
                            || actor.chars().anyMatch(Character::isISOControl) || !seenActors.add(actor)) {
                        throw invalidCatalog("Invalid or duplicate allowedActorId.");
                    }
                    actorList.add(actor);
                }
                actors = List.copyOf(actorList);
            }
            validated.add(new CatalogEntry(id, label, window, efforts, actors, reasoning));
        }
        return List.copyOf(validated);
    }

    private static void requireTenant(String tenantId) {
        if (StringUtils.isBlank(tenantId) || tenantId.length() > 36
                || tenantId.chars().anyMatch(Character::isISOControl)) {
            throw new ManagedAgentException(400, "invalid_tenant", "A valid X-Qwen-Tenant-Id header is required.");
        }
    }

    private static ManagedAgentException invalidCatalog(String message) {
        return new ManagedAgentException(400, "invalid_model_catalog", message);
    }

    private static ManagedAgentException catalogConflict() {
        return new ManagedAgentException(409, "model_catalog_conflict",
                "The model catalog revision changed.");
    }
}
