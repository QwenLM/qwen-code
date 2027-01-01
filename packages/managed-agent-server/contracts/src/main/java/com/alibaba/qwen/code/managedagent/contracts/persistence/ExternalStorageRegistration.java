package com.alibaba.qwen.code.managedagent.contracts.persistence;

import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.core.JsonParser;
import com.fasterxml.jackson.databind.DeserializationContext;
import com.fasterxml.jackson.databind.JsonDeserializer;
import com.fasterxml.jackson.databind.annotation.JsonDeserialize;

import java.io.IOException;

/** Operator metadata only; registration does not attest or mount storage. */
public record ExternalStorageRegistration(ExternalStorageIdentity identity, StorageAlias alias) {
    public ExternalStorageRegistration {
        if (identity == null || alias == null) {
            throw invalid();
        }
    }

    public boolean allowsGrep() {
        return alias.allowsGrep();
    }

    public record ExternalStorageIdentity(String providerId, String physicalKey, long registrationRevision) {
        /**
         * The largest integer both sides of the wire represent exactly (2^53-1):
         * above it a JSON number may round, so a revision would stop identifying
         * one registration.
         */
        public static final long MAX_REGISTRATION_REVISION = 9_007_199_254_740_991L;

        public ExternalStorageIdentity {
            identifier(providerId);
            identifier(physicalKey);
            if (registrationRevision < 1
                    || registrationRevision > MAX_REGISTRATION_REVISION) {
                throw invalid();
            }
        }

        public String ownerKey() {
            // A revision must never create a second owner for the same provider storage.
            return ManagedIdentityRefs.ref(ManagedIdentityRefs.PHYSICAL_REF_BYTES,
                    "external-storage/1", providerId, physicalKey);
        }

        @Override
        public String toString() {
            return "ExternalStorageIdentity[redacted]";
        }
    }

    public static final class GrepFlag extends JsonDeserializer<Boolean> {
        @Override
        public Boolean deserialize(JsonParser parser, DeserializationContext context) throws IOException {
            return parser.getBooleanValue();
        }
    }

    public record StorageAlias(String tenantWorkspaceId, String aliasPath, String mountRoot,
            @JsonInclude(JsonInclude.Include.NON_NULL) String isolationClass,
            @JsonInclude(JsonInclude.Include.NON_NULL) String privateOwnerActorId,
            @JsonInclude(JsonInclude.Include.NON_NULL) Boolean ownerSelfRecovery,
            @JsonInclude(JsonInclude.Include.NON_NULL) Boolean foregroundShellSupported,
            @JsonInclude(JsonInclude.Include.NON_NULL) @JsonDeserialize(using = GrepFlag.class) Boolean grepSupported) {
        public StorageAlias(String tenantWorkspaceId, String aliasPath, String mountRoot) {
            this(tenantWorkspaceId, aliasPath, mountRoot, null, null, null, null, null);
        }

        public StorageAlias(String tenantWorkspaceId, String aliasPath, String mountRoot,
                String isolationClass) {
            this(tenantWorkspaceId, aliasPath, mountRoot, isolationClass, null, null, null, null);
        }

        public StorageAlias(String tenantWorkspaceId, String aliasPath, String mountRoot,
                String isolationClass, String privateOwnerActorId, Boolean ownerSelfRecovery) {
            this(tenantWorkspaceId, aliasPath, mountRoot, isolationClass, privateOwnerActorId, ownerSelfRecovery, null, null);
        }

        public StorageAlias(String tenantWorkspaceId, String aliasPath, String mountRoot,
                String isolationClass, String privateOwnerActorId, Boolean ownerSelfRecovery,
                Boolean foregroundShellSupported) {
            this(tenantWorkspaceId, aliasPath, mountRoot, isolationClass, privateOwnerActorId, ownerSelfRecovery,
                    foregroundShellSupported, null);
        }

        public StorageAlias {
            identifier(tenantWorkspaceId);
            path(aliasPath);
            path(mountRoot);
            if (isolationClass != null && !"session".equals(isolationClass) && !"workspace".equals(isolationClass)) {
                throw invalid();
            }
            if (privateOwnerActorId != null && !actor(privateOwnerActorId)) {
                throw invalid();
            }
            if (Boolean.TRUE.equals(ownerSelfRecovery) && privateOwnerActorId == null) {
                throw invalid();
            }
        }

        public boolean allowsGrep() {
            return Boolean.TRUE.equals(grepSupported);
        }

        @Override
        public String toString() {
            return "StorageAlias[redacted]";
        }
    }

    private static boolean actor(String value) {
        return !value.isBlank() && value.length() <= 256
                && value.codePoints().noneMatch(Character::isISOControl);
    }

    private static void identifier(String value) {
        if (value == null || !value.matches("[A-Za-z0-9._-]{1,128}")) {
            throw invalid();
        }
    }

    private static void path(String value) {
        if (value == null || value.length() > 2048 || !value.startsWith("/") || value.equals("/")) {
            throw invalid();
        }
        for (String part : value.substring(1).split("/", -1)) {
            if (!part.matches("[A-Za-z0-9._-]+") || part.equals(".") || part.equals("..")) {
                throw invalid();
            }
        }
    }

    private static IllegalArgumentException invalid() {
        return new IllegalArgumentException("Invalid external storage registration.");
    }
}
