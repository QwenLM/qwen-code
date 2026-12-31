package com.alibaba.qwen.code.managedagent.contracts.session;

import java.util.List;
import java.util.Map;

/** What the host sets for one Turn only; a null member leaves the Session's setting in effect. */
public record TurnOverrides(Map<String, String> shellEnvironment, String hostInstructions,
        List<String> disabledSkills) {
    public static final TurnOverrides NONE = new TurnOverrides(null, null, null);
}
