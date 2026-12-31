package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.session.TurnOverrides;
import com.alibaba.qwen.code.managedagent.contracts.session.TurnSettings;
import com.alibaba.qwen.code.managedagent.model.StoreModels.Admission;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionLineage;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;

import java.util.List;

/** Freezes what a host sets for a Turn. Each setting keeps its own storage, revision and receipts. */
@Repository
@Qualifier("managedAgentTransactionManager")
public class JdbcTurnSettingsStore {
    private final JdbcShellEnvironmentStore environments;
    private final JdbcHostInstructionsStore instructions;
    private final JdbcDisabledSkillsStore disabledSkills;

    public JdbcTurnSettingsStore(JdbcShellEnvironmentStore environments, JdbcHostInstructionsStore instructions,
            JdbcDisabledSkillsStore disabledSkills) {
        this.environments = environments;
        this.instructions = instructions;
        this.disabledSkills = disabledSkills;
    }

    public boolean enabled() {
        return environments.enabled() || instructions.enabled() || disabledSkills.enabled();
    }

    /**
     * The settings of a Turn that the Harness started itself. The first answer for an input is recorded, so a
     * recovered Turn keeps its settings. {@code authorize} checks the writer and runs in the same transaction.
     */
    @Transactional(isolation = Isolation.READ_COMMITTED)
    public TurnSettings bindWake(String tenantId, String sessionId, String inputId, Runnable authorize) {
        authorize.run();
        return new TurnSettings(
                environments.enabled() ? environments.bindWake(tenantId, sessionId, inputId, () -> {}) : null,
                instructions.enabled() ? instructions.bindWake(tenantId, sessionId, inputId) : null,
                disabledSkills.enabled() ? disabledSkills.bindWake(tenantId, sessionId, inputId) : null);
    }

    Admission created(SessionCreationCommand command, Admission admission) {
        return disabledSkills.created(command,
                instructions.created(command, environments.created(command, admission)));
    }

    Admission created(String tenantId, Admission admission, String hostInstructions, List<String> skillNames) {
        return disabledSkills.created(tenantId, instructions.created(tenantId, admission, hostInstructions),
                skillNames);
    }

    Admission createdChild(String tenantId, Admission admission, SessionLineage lineage) {
        return disabledSkills.createdChild(tenantId, instructions.createdChild(tenantId,
                environments.createdChild(tenantId, admission, lineage.shellEnvironment()), lineage),
                lineage.disabledSkills());
    }

    Admission admitted(String tenantId, Admission admission, TurnOverrides overrides) {
        return disabledSkills.admitted(tenantId, instructions.admitted(tenantId,
                environments.admitted(tenantId, admission, overrides.shellEnvironment()), overrides.hostInstructions()),
                overrides.disabledSkills());
    }
}
