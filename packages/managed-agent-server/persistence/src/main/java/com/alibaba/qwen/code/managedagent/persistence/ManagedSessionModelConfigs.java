package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellModelOption;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellModelSelection;
import com.alibaba.qwen.code.managedagent.model.SessionModelConfig;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnModelSelection;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.alibaba.qwen.code.runtimebroker.security.ProtectedSecret;
import com.alibaba.qwen.code.runtimebroker.security.SecretProtector;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.lang3.StringUtils;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;

import java.io.IOException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

@Repository
public class ManagedSessionModelConfigs {
    private final JdbcTemplate jdbc;
    private final ObjectMapper json;
    private final ObjectProvider<SecretProtector> secrets;
    private final ManagedAgentSettings settings;
    private final ManagedModelCatalogStore catalogStore;

    public ManagedSessionModelConfigs(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentObjectMapper") ObjectMapper json,
            ObjectProvider<SecretProtector> secrets, ManagedAgentSettings settings) {
        this(jdbc, json, secrets, settings, new ManagedModelCatalogStore(jdbc, json, settings));
    }

    @Autowired
    public ManagedSessionModelConfigs(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentObjectMapper") ObjectMapper json,
            ObjectProvider<SecretProtector> secrets, ManagedAgentSettings settings,
            ManagedModelCatalogStore catalogStore) {
        this.jdbc = jdbc;
        this.json = json;
        this.secrets = secrets;
        this.settings = settings;
        this.catalogStore = catalogStore == null
                ? new ManagedModelCatalogStore(jdbc, json, settings) : catalogStore;
    }

    ManagedModelCatalogStore catalogStore() {
        return catalogStore;
    }

    static List<WebShellModelOption> catalog(ManagedAgentSettings settings) {
        var modelIds = new HashSet<String>();
        return settings.getModelCatalog().stream().map(option -> {
            String id = option.getModelId();
            String label = option.getLabel() == null ? id : option.getLabel();
            Long contextWindowSize = option.getContextWindowSize();
            // model_id is a VARCHAR(128) column counted in characters; the
            // catalog bound matches it (Java length counts UTF-16 units, the
            // stricter of the two engines' length semantics).
            if (StringUtils.isBlank(id) || id.length() > 128
                    || id.chars().anyMatch(Character::isISOControl) || !modelIds.add(id)
                    || StringUtils.isBlank(label) || label.length() > 512
                    || label.chars().anyMatch(Character::isISOControl)
                    || (contextWindowSize != null
                            && (contextWindowSize < 1L
                                    || contextWindowSize > ManagedModelCatalogStore.MAX_SAFE_INTEGER))) {
                throw new IllegalArgumentException("Invalid or duplicate Managed model catalog entry");
            }
            List<String> rawEfforts = option.getReasoningEfforts();
            List<String> efforts = null;
            if (rawEfforts != null && !rawEfforts.isEmpty()) {
                var seenEfforts = new HashSet<String>();
                var validated = new ArrayList<String>(rawEfforts.size());
                for (String effort : rawEfforts) {
                    if (!SessionModelConfig.isValidReasoningEffort(effort) || !seenEfforts.add(effort)) {
                        throw new IllegalArgumentException("Invalid or duplicate Managed model catalog entry");
                    }
                    validated.add(effort);
                }
                efforts = List.copyOf(validated);
            }
            return new WebShellModelOption(id, label, efforts, contextWindowSize);
        }).toList();
    }

    static void validateInitialSelection(List<WebShellModelOption> catalog, boolean workspaceFilesEnabled,
            SessionModelConfig modelConfig, String modelId, String reasoningEffort,
            boolean reasoningEffortSupported) {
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
            return;
        }
        if (!workspaceFilesEnabled) {
            throw new ManagedAgentException(400, "unsupported_model",
                    "Model selection requires Workspace files.");
        }
        WebShellModelOption option = catalog.stream()
                .filter(candidate -> candidate.modelId().equals(modelId))
                .findFirst()
                .orElseThrow(() -> new ManagedAgentException(400, "unsupported_model",
                        "The model is not published for this caller."));
        if (reasoningEffort != null) {
            if (!reasoningEffortSupported) {
                throw new ManagedAgentException(409, "unsupported_feature",
                        "Reasoning effort selection is unavailable.");
            }
            if (option.reasoningEfforts() == null || !option.reasoningEfforts().contains(reasoningEffort)) {
                throw new ManagedAgentException(400, "unsupported_reasoning_effort",
                        "The selected model does not support the requested reasoning effort.");
            }
        }
    }

    static void validateCatalogChange(List<WebShellModelOption> catalog, String modelId,
            String reasoningEffort, boolean reasoningEffortSupported) {
        if (reasoningEffort != null && !SessionModelConfig.isValidReasoningEffort(reasoningEffort)) {
            throw new ManagedAgentException(400, "invalid_reasoning_effort", "Invalid reasoning effort.");
        }
        if (reasoningEffort != null && !reasoningEffortSupported) {
            throw new ManagedAgentException(409, "unsupported_feature",
                    "Reasoning effort selection is unavailable");
        }
        WebShellModelOption option = catalog.stream()
                .filter(candidate -> candidate.modelId().equals(modelId))
                .findFirst()
                .orElseThrow(() -> new ManagedAgentException(400, "unsupported_model",
                        "The model is not published by this host"));
        if (reasoningEffort != null
                && (option.reasoningEfforts() == null || !option.reasoningEfforts().contains(reasoningEffort))) {
            throw new ManagedAgentException(400, "unsupported_reasoning_effort",
                    "The selected model does not support the requested reasoning effort.");
        }
    }

    static Map<String, Object> selectionPayload(String modelId, long revision, String reasoningEffort) {
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("modelId", modelId);
        payload.put("revision", revision);
        if (reasoningEffort != null) {
            payload.put("reasoningEffort", reasoningEffort);
        }
        return Collections.unmodifiableMap(payload);
    }

    static Map<String, Object> selectionPayload(TurnModelSelection selection) {
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("modelId", selection.modelId());
        payload.put("revision", selection.revision());
        if (selection.reasoningEffort() != null) {
            payload.put("reasoningEffort", selection.reasoningEffort());
        }
        if (selection.contextWindowSize() != null) {
            payload.put("contextWindowSize", selection.contextWindowSize());
        }
        if (selection.requiresHostModelCatalog()
                && selection.reasoningEfforts() != null
                && !selection.reasoningEfforts().isEmpty()) {
            payload.put("reasoningEfforts", selection.reasoningEfforts());
        }
        if (selection.hostCatalog()) {
            payload.put("hostCatalog", true);
        }
        if (selection.reasoning() != null) {
            payload.put("reasoning", selection.reasoning().wireValue());
        }
        return Collections.unmodifiableMap(payload);
    }

    static WebShellModelSelection selectionFromMap(Map<String, Object> result) {
        return new WebShellModelSelection((String) result.get("modelId"),
                ((Number) result.get("revision")).longValue(),
                (String) result.get("reasoningEffort"));
    }

    public void requireAdmission(SessionModelConfig config) {
        if (!settings.getSessionStore().isEnabled() || secrets.getIfAvailable() == null) {
            throw unavailable();
        }
        if (!settings.getModelConfigBaseUrls().contains(config.baseUrl())) {
            throw new ManagedAgentException(400, "model_endpoint_not_allowed", "The model endpoint is not permitted.");
        }
    }

    public void save(String tenant, String session, SessionModelConfig config) {
        try {
            SecretProtector protector = secrets.getIfAvailable();
            if (protector == null) {
                throw unavailable();
            }
            ProtectedSecret encrypted = protector.protect(context(tenant, session), json.writeValueAsBytes(config.wireValue()));
            if (jdbc.update("UPDATE ma_session SET model_config_digest=?, model_config_key_id=?, model_config_ciphertext=?,"
                    + " is_model_config_reasoning=?"
                    + " WHERE tenant_id=? AND session_id=? AND model_config_digest IS NULL",
                    config.digest(), encrypted.getKeyId(), encrypted.getCiphertext(),
                    config.reasoningEffort() != null ? 1 : 0, tenant, session) != 1) {
                throw unavailable();
            }
        } catch (JsonProcessingException error) {
            throw unavailable();
        }
    }

    public String digest(String tenant, String session) {
        var values = jdbc.query("SELECT model_config_digest FROM ma_session WHERE tenant_id=? AND session_id=?",
                (row, index) -> row.getString(1), tenant, session);
        return values.isEmpty() ? null : values.getFirst();
    }

    public SessionModelConfig read(String tenant, String session, String expectedDigest) {
        var values = jdbc.query("SELECT model_config_digest, model_config_key_id, model_config_ciphertext"
                + " FROM ma_session WHERE tenant_id=? AND session_id=?", (row, index) -> {
                    if (expectedDigest == null || !expectedDigest.equals(row.getString(1))) {
                        throw unavailable();
                    }
                    SecretProtector protector = secrets.getIfAvailable();
                    if (protector == null) {
                        throw unavailable();
                    }
                    try {
                        byte[] bytes = protector.unprotect(context(tenant, session),
                                new ProtectedSecret(row.getString(2), row.getString(3)));
                        SessionModelConfig config = SessionModelConfig.parse(json.readTree(bytes));
                        if (config == null || !expectedDigest.equals(config.digest())) {
                            throw unavailable();
                        }
                        return config;
                    } catch (IOException | RuntimeException error) {
                        throw unavailable();
                    }
                }, tenant, session);
        if (values.size() != 1) {
            throw unavailable();
        }
        return values.getFirst();
    }

    public void inherit(String tenant, String parent, String child) {
        String digest = digest(tenant, parent);
        if (digest != null) {
            save(tenant, child, read(tenant, parent, digest));
        }
    }

    private static String context(String tenant, String session) {
        return "managed-session-model-config/1:" + ManagedSchemaKeys.key(tenant, session);
    }

    private static ManagedAgentException unavailable() {
        return new ManagedAgentException(409, "model_config_unavailable", "The Session model configuration is unavailable.");
    }
}
