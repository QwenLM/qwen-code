package com.alibaba.qwen.code.managedagent.contracts.session;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.ToolResultResourceRef;
import com.fasterxml.jackson.annotation.JsonInclude;

import java.util.List;
import java.util.Map;

/**
 * Everything that is frozen for a Turn that the Harness started itself; a member without a value is left out.
 * {@code modelUnavailable} means that the Session selected a model that the Turn may not use.
 */
@JsonInclude(JsonInclude.Include.NON_NULL)
public record TurnSettings(Map<String, String> shellEnvironment, ToolResultResourceRef hostInstructionsRef,
        List<String> disabledSkills, Map<String, Object> modelSelection, Boolean modelUnavailable) {
}
