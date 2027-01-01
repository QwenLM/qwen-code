package com.alibaba.qwen.code.runtimebroker.spi;

import com.alibaba.qwen.code.runtimebroker.JsonCodec;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;

import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Map;
import java.util.Optional;
import java.util.Set;

/**
 * Read-only view over the durable EXTERNAL storage registrations an operator
 * wrote through {@code /internal/managed-workspaces/v1/storage:register-external}.
 *
 * <p>This is the only trusted source of external storage identity: the provision
 * request and the boot document never carry a provider identity, and the worker
 * compares the boot against its own adapter-written descriptor. An implementation
 * must return only a row bound to the caller's tenant and alias, and must fail
 * closed (a permanent {@code RuntimeBrokerException}) when the durable record is
 * ambiguous or internally inconsistent rather than picking one.
 */
public interface ExternalStorageRegistry {
    /**
     * Resolves the persisted registration for one tenant-bound alias.
     *
     * @param tenantId          the tenant the placement request is scoped to
     * @param tenantWorkspaceId the alias/Workspace id the request selected
     * @return the registration, or empty when this tenant registered no such alias
     */
    public Optional<RegisteredExternalStorage> find(String tenantId, String tenantWorkspaceId);

    /** Decodes the persisted identity/alias document, never provider-supplied evidence. */
    static RegisteredExternalStorage decodeRegistration(String encoded) {
        var root = JsonCodec.parseObject(
                encoded.getBytes(StandardCharsets.UTF_8), "External registration");
        if ("ephemeral".equals(root.get("kind"))) {
            if (!root.keySet().equals(Set.of("kind", "tenantId", "providerId", "workspaceId",
                    "mountRoot", "registrationRevision"))
                    || !(root.get("registrationRevision") instanceof Number revision)
                    || !(revision instanceof Long || revision instanceof Integer)) {
                throw new IllegalArgumentException("Invalid ephemeral Workspace registration.");
            }
            return new RegisteredExternalStorage((String) root.get("providerId"), null,
                    revision.longValue(), (String) root.get("workspaceId"), (String) root.get("mountRoot"),
                    (String) root.get("mountRoot"), (String) root.get("tenantId"));
        }
        Set<String> aliasRequiredKeys = Set.of("tenantWorkspaceId", "aliasPath", "mountRoot");
        // Optional alias keys written by newer builds must not invalidate the row
        // for older replicas or a rolled-back binary sharing the same catalog.
        if (!root.keySet().equals(Set.of("identity", "alias"))
                || !(root.get("identity") instanceof Map<?, ?> identity)
                || !(root.get("alias") instanceof Map<?, ?> alias)
                || !identity.keySet().equals(Set.of("providerId", "physicalKey", "registrationRevision"))
                || !alias.keySet().containsAll(aliasRequiredKeys)
                || (alias.containsKey("isolationClass") && !(alias.get("isolationClass") instanceof String))
                || (alias.containsKey("privateOwnerActorId") && !(alias.get("privateOwnerActorId") instanceof String))
                || (alias.containsKey("ownerSelfRecovery") && !(alias.get("ownerSelfRecovery") instanceof Boolean))
                || (alias.containsKey("foregroundShellSupported")
                        && !(alias.get("foregroundShellSupported") instanceof Boolean))
                || (alias.containsKey("grepSupported")
                        && !(alias.get("grepSupported") instanceof Boolean))
                || !(identity.get("registrationRevision") instanceof Number revision)
                || !(revision instanceof Long || revision instanceof Integer)) {
            throw new IllegalArgumentException("Invalid external storage registration.");
        }
        return new RegisteredExternalStorage((String) identity.get("providerId"),
                (String) identity.get("physicalKey"), revision.longValue(),
                (String) alias.get("tenantWorkspaceId"), (String) alias.get("aliasPath"),
                (String) alias.get("mountRoot"), null, (String) alias.get("isolationClass"),
                (String) alias.get("privateOwnerActorId"), Boolean.TRUE.equals(alias.get("ownerSelfRecovery")),
                (Boolean) alias.get("foregroundShellSupported"),
                (Boolean) alias.get("grepSupported"));
    }

    /** One persisted registration, in the shape the boot document needs. */
    public record RegisteredExternalStorage(String providerId, String physicalKey,
            long registrationRevision, String tenantWorkspaceId,
            String aliasPath, String mountRoot, String ephemeralTenantId, String isolationClass,
            String privateOwnerActorId, boolean ownerSelfRecovery, Boolean foregroundShellSupported,
            Boolean grepSupported) {
        /**
         * Largest integer both sides of the wire represent exactly (2^53-1),
         * mirrored from the persisted registration record; the two must agree
         * or a revision could round on one side only.
         */
        public static final long MAX_REGISTRATION_REVISION = 9_007_199_254_740_991L;

        public RegisteredExternalStorage(String providerId, String physicalKey, long registrationRevision,
                String tenantWorkspaceId, String aliasPath, String mountRoot) {
            this(providerId, physicalKey, registrationRevision, tenantWorkspaceId, aliasPath, mountRoot,
                    null, null, null, false, null, null);
        }

        public RegisteredExternalStorage(String providerId, String physicalKey, long registrationRevision,
                String tenantWorkspaceId, String aliasPath, String mountRoot, String ephemeralTenantId) {
            this(providerId, physicalKey, registrationRevision, tenantWorkspaceId, aliasPath, mountRoot,
                    ephemeralTenantId, null, null, false, null, null);
        }

        public RegisteredExternalStorage(String providerId, String physicalKey, long registrationRevision,
                String tenantWorkspaceId, String aliasPath, String mountRoot, String ephemeralTenantId,
                String isolationClass) {
            this(providerId, physicalKey, registrationRevision, tenantWorkspaceId, aliasPath, mountRoot,
                    ephemeralTenantId, isolationClass, null, false, null, null);
        }

        public RegisteredExternalStorage(String providerId, String physicalKey, long registrationRevision,
                String tenantWorkspaceId, String aliasPath, String mountRoot, String ephemeralTenantId,
                String isolationClass, String privateOwnerActorId, boolean ownerSelfRecovery) {
            this(providerId, physicalKey, registrationRevision, tenantWorkspaceId, aliasPath, mountRoot,
                    ephemeralTenantId, isolationClass, privateOwnerActorId, ownerSelfRecovery, null, null);
        }

        public RegisteredExternalStorage(String providerId, String physicalKey, long registrationRevision,
                String tenantWorkspaceId, String aliasPath, String mountRoot, String ephemeralTenantId,
                String isolationClass, String privateOwnerActorId, boolean ownerSelfRecovery,
                Boolean foregroundShellSupported) {
            this(providerId, physicalKey, registrationRevision, tenantWorkspaceId, aliasPath, mountRoot,
                    ephemeralTenantId, isolationClass, privateOwnerActorId, ownerSelfRecovery,
                    foregroundShellSupported, null);
        }

        public RegisteredExternalStorage {
            if (providerId == null || !providerId.matches("[A-Za-z0-9._-]{1,128}")
                    || (ephemeralTenantId == null
                            ? physicalKey == null || !physicalKey.matches("[A-Za-z0-9._-]{1,128}")
                            : physicalKey != null || !ephemeralTenantId.matches("[A-Za-z0-9._:-]{1,128}"))
                    || tenantWorkspaceId == null || !tenantWorkspaceId.matches("[A-Za-z0-9._-]{1,128}")
                    || isolationClass != null && (ephemeralTenantId != null || !"session".equals(isolationClass) && !"workspace".equals(isolationClass))
                    || privateOwnerActorId != null && (ephemeralTenantId != null || !actor(privateOwnerActorId))
                    || ownerSelfRecovery && (ephemeralTenantId != null || privateOwnerActorId == null)
                    || foregroundShellSupported != null && ephemeralTenantId != null
                    || grepSupported != null && ephemeralTenantId != null
                    || !registeredPath(aliasPath) || !registeredPath(mountRoot) || registrationRevision < 1
                    || registrationRevision > MAX_REGISTRATION_REVISION) {
                throw new IllegalArgumentException(
                        "Invalid external storage registration record.");
            }
        }

        public boolean allowsForegroundShell() {
            if (foregroundShellSupported != null) {
                return foregroundShellSupported;
            }
            // Personal Worker registration and the first capability update are separate writes.
            // Other external providers retain their legacy default.
            return !(physicalKey != null && physicalKey.matches("pwk_[0-9a-f]{48}")
                    && tenantWorkspaceId.matches("pw_[0-9a-f]{16}"));
        }

        public boolean allowsGrep() {
            return Boolean.TRUE.equals(grepSupported);
        }

        private static boolean actor(String value) {
            return !value.isBlank() && value.length() <= 256
                    && value.codePoints().noneMatch(Character::isISOControl);
        }

        public boolean ephemeral() {
            return ephemeralTenantId != null;
        }

        public String storageKind() {
            return ephemeral() ? "EPHEMERAL" : "EXTERNAL";
        }

        public Map<String, Object> bootStorage(RuntimeProvisionSeed seed) {
            if (ephemeral()) {
                return Map.of("kind", "ephemeral", "workspaceId", tenantWorkspaceId,
                        "mountRoot", mountRoot, "registrationRevision", registrationRevision,
                        "provisionRequestId", seed.getProvisionRequestId(),
                        "runtimeIncarnation", seed.getGatewayIncarnation());
            }
            return Map.of("kind", "external", "physicalKey", physicalKey,
                    "aliasPath", aliasPath, "mountRoot", mountRoot,
                    "registrationRevision", registrationRevision);
        }

        public String ownerKey() {
            if (ephemeral()) {
                // Ephemeral workspaces share the canonical physical-ref encoding
                // used for the physical_id column, not the former hashed-key form.
                return ManagedIdentityRefs.ref(
                        ManagedIdentityRefs.PHYSICAL_REF_BYTES,
                        "ephemeral-workspace/1", providerId, ephemeralTenantId, tenantWorkspaceId);
            }
            return ManagedIdentityRefs.ref(
                    ManagedIdentityRefs.PHYSICAL_REF_BYTES,
                    "external-storage/1", providerId, physicalKey);
        }

        private static boolean registeredPath(String value) {
            return value != null && value.length() <= 2048 && value.startsWith("/")
                    && !value.equals("/") && Arrays.stream(value.substring(1).split("/", -1))
                            .allMatch(part -> part.matches("[A-Za-z0-9._-]+")
                                    && !part.equals(".") && !part.equals(".."));
        }

        /** Registration content never belongs in a log line or an error body. */
        @Override
        public String toString() {
            return "RegisteredExternalStorage[redacted]";
        }
    }
}
