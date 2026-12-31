package com.alibaba.qwen.code.managedagent.model;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.fasterxml.jackson.annotation.JsonInclude;

import java.util.Collections;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * How a model's gateway turns thinking on and off: a strict subset of the {@code capabilities.reasoning}
 * that the TypeScript core reads. An instance is always valid.
 *
 * @param profile the request format
 * @param efforts the tiers of a profile that has tiers, otherwise null
 * @param defaultEffort the tier used when none is selected; set exactly when {@code efforts} is
 * @param canDisable null, or {@code false} for a model that always thinks
 */
@JsonInclude(JsonInclude.Include.NON_NULL)
public record ReasoningDeclaration(String profile, List<String> efforts, String defaultEffort, Boolean canDisable) {
    /** The selection that turns thinking off. It is not a tier. */
    public static final String OFF = "none";
    private static final Set<String> TIERED_PROFILES = Set.of("openai-effort", "dashscope-effort",
            "openai-reasoning", "deepseek-openai");
    private static final Set<String> TOGGLE_PROFILES = Set.of("dashscope-thinking", "qwen-chat-template");

    public ReasoningDeclaration {
        boolean valid = !Boolean.TRUE.equals(canDisable);
        if (profile != null && TIERED_PROFILES.contains(profile)) {
            valid &= efforts != null && !efforts.isEmpty()
                    && efforts.stream().allMatch(SessionModelConfig::isValidReasoningEffort)
                    && new HashSet<>(efforts).size() == efforts.size()
                    && defaultEffort != null && efforts.contains(defaultEffort);
        } else {
            valid &= profile != null && TOGGLE_PROFILES.contains(profile) && efforts == null && defaultEffort == null;
        }
        if (!valid) {
            throw new ManagedAgentException(400, "invalid_model_selection", "The reasoning declaration is invalid.");
        }
        efforts = efforts == null ? null : List.copyOf(efforts);
    }

    /** Whether {@code effort} is a tier or {@link #OFF}, which only a model selection accepts. */
    public static boolean isSelectableEffort(String effort) {
        return OFF.equals(effort) || SessionModelConfig.isValidReasoningEffort(effort);
    }

    /** Whether {@code effort}, a tier or {@link #OFF}, can be selected. */
    public boolean supports(String effort) {
        return OFF.equals(effort) ? canDisable == null : efforts != null && effort != null && efforts.contains(effort);
    }

    public Map<String, Object> wireValue() {
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("profile", profile);
        if (efforts != null) {
            result.put("efforts", efforts);
            result.put("defaultEffort", defaultEffort);
        }
        if (canDisable != null) {
            result.put("canDisable", canDisable);
        }
        return Collections.unmodifiableMap(result);
    }
}
