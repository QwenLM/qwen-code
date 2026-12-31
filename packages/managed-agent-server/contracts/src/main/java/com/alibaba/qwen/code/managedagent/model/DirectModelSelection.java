package com.alibaba.qwen.code.managedagent.model;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;

import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * A model that an embedding Java host selects for one actor without publishing it in a catalog. The host
 * vouches for the actor's access, so no HTTP request may carry this type. An instance is always valid.
 *
 * @param contextWindowSize the model's window in tokens, or null when the host does not know it
 * @param reasoningEffort a tier or {@link ReasoningDeclaration#OFF}; it needs {@code reasoning}
 */
public record DirectModelSelection(String modelId, Long contextWindowSize, String reasoningEffort,
        ReasoningDeclaration reasoning) {
    private static final long MAX_SAFE_INTEGER = 9_007_199_254_740_991L;

    public DirectModelSelection {
        if (modelId == null || modelId.isBlank() || modelId.length() > 128
                || modelId.chars().anyMatch(Character::isISOControl)) {
            throw new ManagedAgentException(400, "invalid_model_selection", "The model ID is invalid.");
        }
        if (contextWindowSize != null && (contextWindowSize < 1L || contextWindowSize > MAX_SAFE_INTEGER)) {
            throw new ManagedAgentException(400, "invalid_model_selection", "The context window size is invalid.");
        }
        if (reasoningEffort != null) {
            if (!ReasoningDeclaration.OFF.equals(reasoningEffort)
                    && !SessionModelConfig.isValidReasoningEffort(reasoningEffort)) {
                throw new ManagedAgentException(400, "invalid_reasoning_effort", "Invalid reasoning effort.");
            }
            if (reasoning == null || !reasoning.supports(reasoningEffort)) {
                throw new ManagedAgentException(400, "unsupported_reasoning_effort",
                        "The selected model does not support the requested reasoning effort.");
            }
        }
    }

    /** The semantic content for request digests. */
    public Map<String, Object> wireValue() {
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("modelId", modelId);
        if (contextWindowSize != null) {
            result.put("contextWindowSize", contextWindowSize);
        }
        if (reasoningEffort != null) {
            result.put("reasoningEffort", reasoningEffort);
        }
        if (reasoning != null) {
            result.put("reasoning", reasoning.wireValue());
        }
        return Collections.unmodifiableMap(result);
    }
}
