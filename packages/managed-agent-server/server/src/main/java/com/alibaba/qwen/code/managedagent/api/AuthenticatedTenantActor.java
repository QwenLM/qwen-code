package com.alibaba.qwen.code.managedagent.api;

import java.security.Principal;

/**
 * Tenant-scoped identity supplied by a trusted authentication adapter. In open mode,
 * {@link TrustedActorHeaderFilter} can supply a missing principal from a configured
 * header for local deployments where untrusted clients cannot reach the server.
 */
public interface AuthenticatedTenantActor extends Principal {
    String tenantId();

    String actorId();
}
