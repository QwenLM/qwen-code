package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellModelOption;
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
            List<String> reasoningEfforts, List<String> allowedActorIds) {
        public WebShellModelOption toWebShellOption() {
            return new WebShellModelOption(modelId, label, reasoningEfforts, contextWindowSize);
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

    record ResolvedSelection(WebShellModelOption option, boolean hostCatalog) {
        boolean requiresHostModelCatalog() {
            return hostCatalog || option.contextWindowSize() != null;
        }

        String encodedReasoningEfforts() {
            return encodeReasoningEfforts(option.reasoningEfforts());
        }
    }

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
        if (StringUtils.isBlank(tenantId)) {
            return staticOptions();
        }
        DynamicRow dynamic = findDynamicRow(tenantId);
        List<CatalogEntry> source = dynamic != null ? dynamic.entries() : staticEntries;
        return source.stream()
                .filter(entry -> entry.allowsActor(actorId))
                .map(CatalogEntry::toWebShellOption)
                .toList();
    }

    ResolvedSelection resolveInitialSelection(SessionCreationCommand command, boolean workspaceFilesEnabled) {
        SessionModelConfig modelConfig = command.modelConfig();
        String modelId = command.modelId();
        String reasoningEffort = command.reasoningEffort();
        if (modelConfig != null && (modelId != null || reasoningEffort != null)) {
            throw new ManagedAgentException(400, "invalid_model_config",
                    "Choose either a model ID or a complete configuration.");
        }
        if (reasoningEffort != null && modelId == null) {
            throw new ManagedAgentException(400, "invalid_reasoning_effort",
                    "Reasoning effort requires selecting a catalog model.");
        }
        if (reasoningEffort != null && !SessionModelConfig.isValidReasoningEffort(reasoningEffort)) {
            throw new ManagedAgentException(400, "invalid_reasoning_effort", "Invalid reasoning effort.");
        }
        if (modelId == null) {
            return null;
        }
        if (!"qwen-code".equals(command.agentId()) || !workspaceFilesEnabled) {
            throw new ManagedAgentException(400, "unsupported_model",
                    "The model is not published for this Agent.");
        }
        DynamicRow dynamic = findDynamicRow(command.tenantId());
        List<WebShellModelOption> visible = (dynamic != null ? dynamic.entries() : staticEntries).stream()
                .filter(entry -> entry.allowsActor(command.actorId()))
                .map(CatalogEntry::toWebShellOption)
                .toList();
        ManagedSessionModelConfigs.validateInitialSelection(visible, workspaceFilesEnabled,
                command.agentId(), modelConfig, modelId, reasoningEffort, command.reasoningEffortSupported());
        WebShellModelOption matched = visible.stream()
                .filter(opt -> opt.modelId().equals(modelId))
                .findFirst()
                .orElseThrow();
        ResolvedSelection resolved = new ResolvedSelection(matched, dynamic != null);
        if (resolved.requiresHostModelCatalog() && !command.hostModelCatalogSupported()) {
            throw new ManagedAgentException(409, "unsupported_feature",
                    "Host model catalog metadata is unavailable.");
        }
        return resolved;
    }

    ResolvedSelection resolveCatalogChange(String tenantId, String actorId,
            boolean workspaceFilesEnabled, boolean modelSelectionSupported,
            String modelId, String reasoningEffort, boolean reasoningEffortSupported,
            boolean hostModelCatalogSupported) {
        if (!modelSelectionSupported || !workspaceFilesEnabled) {
            throw new ManagedAgentException(409, "unsupported_feature", "Model selection is unavailable");
        }
        DynamicRow dynamic = findDynamicRow(tenantId);
        if (dynamic == null && staticEntries.isEmpty()) {
            throw new ManagedAgentException(409, "unsupported_feature", "Model selection is unavailable");
        }
        List<WebShellModelOption> visible = (dynamic != null ? dynamic.entries() : staticEntries).stream()
                .filter(entry -> entry.allowsActor(actorId))
                .map(CatalogEntry::toWebShellOption)
                .toList();
        ManagedSessionModelConfigs.validateCatalogChange(visible, modelId, reasoningEffort, reasoningEffortSupported);
        WebShellModelOption matched = visible.stream()
                .filter(opt -> opt.modelId().equals(modelId))
                .findFirst()
                .orElseThrow();
        ResolvedSelection resolved = new ResolvedSelection(matched, dynamic != null);
        if (resolved.requiresHostModelCatalog() && !hostModelCatalogSupported) {
            throw new ManagedAgentException(409, "unsupported_feature",
                    "Host model catalog metadata is unavailable");
        }
        return resolved;
    }

    TurnModelSelection refreshSessionSelectionForNewWork(String tenantId, String actorId, String sessionId) {
        var rows = jdbc.query("SELECT model_id, model_revision, reasoning_effort, model_context_window,"
                + " model_reasoning_efforts, is_host_catalog_model FROM ma_session"
                + " WHERE tenant_id = ? AND session_id = ?",
                (row, index) -> {
                    String modelId = row.getString("model_id");
                    if (modelId == null) {
                        return null;
                    }
                    long window = row.getLong("model_context_window");
                    Long contextWindow = row.wasNull() ? null : window;
                    return new TurnModelSelection(modelId, row.getLong("model_revision"),
                            row.getString("reasoning_effort"), contextWindow,
                            decodeReasoningEfforts(row.getString("model_reasoning_efforts")),
                            row.getInt("is_host_catalog_model") != 0);
                }, tenantId, sessionId);
        if (rows.isEmpty() || rows.getFirst() == null) {
            return null;
        }
        TurnModelSelection current = rows.getFirst();
        DynamicRow dynamic = findDynamicRow(tenantId);
        List<CatalogEntry> source = dynamic != null ? dynamic.entries() : staticEntries;
        CatalogEntry entry = source.stream()
                .filter(candidate -> candidate.modelId().equals(current.modelId()) && candidate.allowsActor(actorId))
                .findFirst()
                .orElseThrow(() -> new ManagedAgentException(409, "model_unavailable",
                        "The selected model is no longer available in the host catalog."));
        if (current.reasoningEffort() != null
                && (entry.reasoningEfforts() == null || !entry.reasoningEfforts().contains(current.reasoningEffort()))) {
            throw new ManagedAgentException(409, "model_unavailable",
                    "The selected reasoning effort is no longer supported by the model.");
        }
        Long refreshedWindow = entry.contextWindowSize();
        String refreshedEfforts = encodeReasoningEfforts(entry.reasoningEfforts());
        boolean hostCatalog = dynamic != null;
        if (!Objects.equals(refreshedWindow, current.contextWindowSize())
                || !Objects.equals(entry.reasoningEfforts(), current.reasoningEfforts())
                || hostCatalog != current.hostCatalog()) {
            jdbc.update("UPDATE ma_session SET model_context_window = ?, model_reasoning_efforts = ?,"
                    + " is_host_catalog_model = ? WHERE tenant_id = ? AND session_id = ?",
                    refreshedWindow, refreshedEfforts, hostCatalog ? 1 : 0, tenantId, sessionId);
        }
        return new TurnModelSelection(current.modelId(), current.revision(), current.reasoningEffort(),
                refreshedWindow, entry.reasoningEfforts(), hostCatalog);
    }

    void putCompressionModelSelection(Map<String, Object> request,
            String tenantId, String actorId, String sessionId) {
        TurnModelSelection selection = refreshSessionSelectionForNewWork(tenantId, actorId, sessionId);
        if (selection != null) {
            request.put("modelSelection", ManagedSessionModelConfigs.selectionPayload(selection));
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
            validated.add(new CatalogEntry(id, label, window, efforts, actors));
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
