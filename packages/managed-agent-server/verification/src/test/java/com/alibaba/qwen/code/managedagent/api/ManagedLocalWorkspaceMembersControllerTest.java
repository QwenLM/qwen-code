package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.config.BrokerSecurity;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.persistence.ManagedLocalWorkspaceMembers;
import org.junit.jupiter.api.Test;

import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

class ManagedLocalWorkspaceMembersControllerTest {
    private final BrokerSecurity security = mock(BrokerSecurity.class);
    private final ManagedLocalWorkspaceMembers members = mock(ManagedLocalWorkspaceMembers.class);
    private final TenantContext owner = new TenantContext("tenant", "admin");
    private final Map<String, Object> query = Map.of("workspaceId", "w");
    private final Map<String, Object> set = Map.of("workspaceId", "w", "actorId", "member", "role", "READER");

    @Test
    void requiresOptInSignedModeAndLocalTenant() {
        var controller = new ManagedLocalWorkspaceMembersController(members, security, "tenant", "true");
        when(security.getMode()).thenReturn(BrokerSecurity.Mode.OPEN);
        assertThatThrownBy(() -> controller.set(owner, set)).isInstanceOf(ManagedAgentException.class);
        when(security.getMode()).thenReturn(BrokerSecurity.Mode.SIGNED);
        var disabled = new ManagedLocalWorkspaceMembersController(members, security, "tenant", "false");
        assertThatThrownBy(() -> disabled.query(owner, query)).isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> disabled.set(owner, set)).isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> controller.query(new TenantContext("other", "admin"), query))
                .isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> controller.set(new TenantContext("tenant", null), set))
                .isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> controller.query(owner, set)).isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> controller.set(owner, query)).isInstanceOf(ManagedAgentException.class);
        verifyNoInteractions(members);
    }

    @Test
    void returnsTheSameEnvelopeForBothOperations() {
        when(security.getMode()).thenReturn(BrokerSecurity.Mode.SIGNED);
        var controller = new ManagedLocalWorkspaceMembersController(members, security, "tenant", "true");
        var rows = List.of(Map.of("actorId", "member", "role", "READER"));
        when(members.set(owner, "w", "member", "READER")).thenReturn(rows);
        when(members.query(owner, "w")).thenReturn(rows);
        assertThat(controller.set(owner, set)).isEqualTo(Map.of("members", rows));
        assertThat(controller.query(owner, query)).isEqualTo(Map.of("members", rows));
    }
}
