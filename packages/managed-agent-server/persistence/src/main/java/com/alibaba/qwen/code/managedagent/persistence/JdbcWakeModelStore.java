package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnModelSelection;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.ReceiptNamespace;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.ReceiptScope;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;

import java.time.Clock;

/**
 * The model of a Turn that the Harness started itself, frozen when the Turn first asks for it.
 * See docs/design/2026-12-31-managed-wake-model-selection.md.
 */
@Repository
public class JdbcWakeModelStore {
    private static final String BIND_WAKE = "BIND_MODEL_SELECTION";
    private static final ReceiptNamespace NAMESPACE = ReceiptNamespace.SESSION_COMMAND;
    private static final ObjectMapper JSON = new ObjectMapper();
    private final JdbcTemplate jdbc;
    private final Clock clock;
    private final ManagedModelCatalogStore modelCatalog;

    /** {@code selection} is null when the Session selected no model, or when it may not use the selected one. */
    record WakeModel(TurnModelSelection selection, boolean unavailable) {
    }

    private record Row(String status, String actorId, boolean child, TurnModelSelection selection) {
    }

    public JdbcWakeModelStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentClock") Clock clock, ManagedModelCatalogStore modelCatalog) {
        this.jdbc = jdbc;
        this.clock = clock;
        this.modelCatalog = modelCatalog;
    }

    /** Runs in the transaction that checked the writer. A refusal is not recorded, because it ends the Turn. */
    WakeModel bindWake(String tenantId, String sessionId, String inputId) {
        WakeModel bound = find(jdbc, tenantId, sessionId, inputId);
        if (bound != null) {
            return bound;
        }
        // No caller stands behind the Turn, so a catalog is checked for the owner and a direct selection for the
        // actor it was made for.
        Row session = jdbc.queryForObject("SELECT status, COALESCE(model_grant_actor_key, owner_actor_key,"
                + " creator_actor_key) AS actor_id, parent_session_id, " + ManagedModelCatalogStore.SELECTION_COLUMNS
                + " FROM ma_session WHERE tenant_id = ? AND session_id = ? FOR UPDATE",
                (row, index) -> new Row(row.getString("status"), row.getString("actor_id"),
                        row.getString("parent_session_id") != null, ManagedModelCatalogStore.readSelection(row)),
                tenantId, sessionId);
        TurnModelSelection selection = session.selection();
        // A child keeps the model of its launch, which a catalog need not list.
        if (!session.child()) {
            try {
                selection = modelCatalog.refreshSessionSelectionForNewWork(tenantId, session.actorId(), sessionId);
            } catch (ManagedAgentException refused) {
                if (!"model_unavailable".equals(refused.getCode())) {
                    throw refused;
                }
                return new WakeModel(null, true);
            }
        }
        String key = ManagedSchemaKeys.key(BIND_WAKE, inputId);
        ManagedReceipts.insert(jdbc, NAMESPACE, tenantId, ReceiptScope.SESSION, sessionId, key, "", BIND_WAKE,
                null, sessionId, null, "COMPLETED", session.status(), true, clock.millis());
        if (selection != null) {
            jdbc.update("UPDATE ma_request_receipt SET result_json = ? WHERE receipt_key = ?", write(selection),
                    ManagedSchemaKeys.receiptKey(NAMESPACE, tenantId, ReceiptScope.SESSION, sessionId, key));
        }
        return new WakeModel(selection, false);
    }

    /** The model recorded for an input, or null when the Harness never asked for one. */
    static WakeModel find(JdbcTemplate jdbc, String tenantId, String sessionId, String inputId) {
        ManagedReceipts.Receipt bound = ManagedReceipts.find(jdbc, NAMESPACE, tenantId, ReceiptScope.SESSION, sessionId,
                ManagedSchemaKeys.key(BIND_WAKE, inputId), false);
        return bound == null ? null : new WakeModel(read(bound.resultJson()), false);
    }

    private static String write(TurnModelSelection selection) {
        try {
            return JSON.writeValueAsString(ManagedSessionModelConfigs.selectionPayload(selection));
        } catch (JsonProcessingException error) {
            throw new IllegalStateException("The model selection cannot be serialized.", error);
        }
    }

    private static TurnModelSelection read(String raw) {
        try {
            return raw == null ? null : JSON.readValue(raw, TurnModelSelection.class);
        } catch (JsonProcessingException error) {
            throw new IllegalStateException("The stored model selection is invalid.", error);
        }
    }
}
