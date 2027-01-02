package com.alibaba.qwen.code.managedagent.catalog;

import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Pin;
import com.alibaba.qwen.code.managedagent.contracts.session.DisabledSkillsStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellSessionSkills;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellSkill;
import com.alibaba.qwen.code.managedagent.repository.ExtensionPackageRepository;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionSkills;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;

@Service
public class ManagedSkillCatalogService {
    private final ManagedAgentService sessions;
    private final ManagedSessionSkills skills;
    private final ManagedSessionResourcesService resources;
    private final ExtensionPackageRepository packages;
    private final DisabledSkillsStore disabledSkills;
    private final ObjectMapper json;

    public ManagedSkillCatalogService(ManagedAgentService sessions, ManagedSessionSkills skills, ManagedSessionResourcesService resources,
            ExtensionPackageRepository packages, DisabledSkillsStore disabledSkills, @Qualifier("managedAgentObjectMapper") ObjectMapper json) {
        this.sessions = sessions;
        this.skills = skills;
        this.resources = resources;
        this.packages = packages;
        this.disabledSkills = disabledSkills;
        this.json = json;
    }

    @Transactional(transactionManager = "managedAgentTransactionManager", readOnly = true, isolation = Isolation.REPEATABLE_READ)
    public WebShellSessionSkills get(String tenantId, String actorId, String sessionId) {
        var session = sessions.requireReadableSession(tenantId, actorId, sessionId);
        if (session.workspace() == null
                || WorkspaceToolProfiles.READ.equals(session.toolProfile())) {
            return new WebShellSessionSkills(List.of());
        }
        Set<String> disabled = new HashSet<>();
        if (disabledSkills.enabled()) {
            disabledSkills.read(tenantId, sessionId).names().forEach(name -> disabled.add(lower(name)));
        }
        var visible = new ArrayList<>(skills.effective(session).stream()
                .filter(skill -> !Boolean.FALSE.equals(skill.get("user_invocable")))
                .map(skill -> new WebShellSkill((String) skill.get("name"), (String) skill.get("description")))
                .filter(skill -> !disabled.contains(lower(skill.name())))
                .toList());
        List<WebShellSkill> extensions = new ArrayList<>();
        var installed = resources.installedSkills(session);
        if (installed.isPresent()) {
            extensions.addAll(installed.get());
        } else {
            var initial = skills.initialSelection(tenantId, sessionId);
            if (initial != null) {
                List<Pin> pins = json.convertValue(initial.get("extensions"), new TypeReference<List<Pin>>() { });
                for (Pin pin : pins) {
                    var skill = packages.standaloneSkill(tenantId, session.workspace().getWorkspaceId(), pin);
                    if (skill != null && skill.userInvocable()) {
                        extensions.add(new WebShellSkill(skill.name(), skill.description()));
                    }
                }
            }
        }
        extensions.stream().filter(skill -> !extensionSkillDisabled(disabled, skill.name())).forEach(visible::add);
        if (visible.size() > 256 || visible.stream().anyMatch(skill -> skill.name().length() > 128 || skill.description().length() > 4096)) {
            throw new ManagedAgentException(409, "session_skills_unavailable", "The Skill catalog exceeds its supported limits.");
        }
        return new WebShellSessionSkills(List.copyOf(visible));
    }

    /** An Extension prefixes its Skill names, and an Extension name has no colon. Either spelling disables. */
    private static boolean extensionSkillDisabled(Set<String> disabled, String name) {
        String full = lower(name);
        return disabled.contains(full) || disabled.contains(full.substring(full.indexOf(':') + 1));
    }

    private static String lower(String name) {
        return name.toLowerCase(Locale.ROOT);
    }
}
