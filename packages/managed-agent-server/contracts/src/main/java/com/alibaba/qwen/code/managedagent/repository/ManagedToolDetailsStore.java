package com.alibaba.qwen.code.managedagent.repository;

import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellToolDetails;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellToolDetailsBatchResponse;

import java.util.List;

public interface ManagedToolDetailsStore {
    WebShellToolDetails read(String tenant, String workspace,
            String session, String itemId);

    WebShellToolDetailsBatchResponse readBatch(String tenant, String workspace,
            String session, List<String> itemIds);
}
