package com.alibaba.qwen.code.managedagent.workspace.runtime;

import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;

import java.util.List;
import java.util.Map;
import java.util.Set;

public interface SessionListPlacement {
    record LocalHints(boolean close, boolean terminal) {}

    Map<String, LocalHints> localHints(String tenant, List<SessionRecord> sessions, Set<String> terminalCandidates);
}
