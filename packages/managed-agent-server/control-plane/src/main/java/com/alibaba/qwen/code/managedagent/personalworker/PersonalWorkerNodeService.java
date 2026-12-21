package com.alibaba.qwen.code.managedagent.personalworker;

import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.AuthenticatedWorkerNode;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.EnrollResult;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.EnrollmentTokenResult;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.PairingPollResult;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.PairingSession;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.PairingStartResult;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.WorkerNode;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.WorkerPollCommand;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.PersonalWorkerNodeRepository;
import com.alibaba.qwen.code.managedagent.repository.PersonalWorkerPairingRepository;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.stereotype.Service;

import java.time.Clock;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.function.BiConsumer;

/**
 * Lifecycle, pairing, authentication, and ownership enforcement for Personal
 * NAT Worker devices across both self-hosted and multi-tenant deployments.
 */
@Service
public class PersonalWorkerNodeService {
    private static final int MAX_DISPLAY_NAME_LENGTH = 128;
    private static final int MAX_PAIRING_ATTEMPTS = 240;
    private static final int MAX_PENDING_PAIRINGS = 1_000;
    private static final int MAX_CONNECTION_ID_LENGTH = 64;
    private static final Duration PAIRING_RETENTION = Duration.ofHours(1);
    private static final int DEFAULT_PAIRING_POLL_INTERVAL_SECONDS = 3;

    private final PersonalWorkerNodeRepository nodes;
    private final PersonalWorkerPairingRepository pairings;
    private final ManagedAgentSettings settings;
    private final Clock clock;
    private final CopyOnWriteArrayList<BiConsumer<String, String>> revocationListeners =
            new CopyOnWriteArrayList<>();

    public PersonalWorkerNodeService(
            PersonalWorkerNodeRepository nodes,
            PersonalWorkerPairingRepository pairings,
            ManagedAgentSettings settings,
            @Qualifier("managedAgentClock") Clock clock) {
        this.nodes = Objects.requireNonNull(nodes, "nodes");
        this.pairings = Objects.requireNonNull(pairings, "pairings");
        this.settings = Objects.requireNonNull(settings, "settings");
        this.clock = Objects.requireNonNull(clock, "clock");
    }

    public boolean enabled() {
        return settings.getPersonalWorker().isEnabled();
    }

    public PairingStartResult startPairing(
            String displayName, String platform, String clientVersion, int protocolVersion) {
        requireEnabled();
        var config = settings.getPersonalWorker();
        if (!config.isAllowAnonymousDevicePairing()) {
            throw new ManagedAgentException(
                    403,
                    "personal_worker_device_pairing_disabled",
                    "Anonymous device pairing is disabled on this server; use an enrollment token.");
        }
        requireProtocolSupported(protocolVersion);
        requireClientVersionSupported(clientVersion);
        long now = clock.millis();
        if (pairings.countActivePending(now) >= MAX_PENDING_PAIRINGS) {
            throw new ManagedAgentException(
                    429,
                    "personal_worker_pairing_rate_limited",
                    "Too many pending personal worker pairing sessions; retry later.");
        }
        String cleanName = sanitizeDisplayName(displayName, platform);
        String cleanPlatform = sanitizeShort(platform, 32);
        String cleanVersion = sanitizeShort(clientVersion, 64);
        long expiresAt = now + config.getPairingTtl().toMillis();
        String pairingId = PersonalWorkerTokens.newPairingId();
        String deviceCode = PersonalWorkerTokens.newDeviceCode();
        String userCode = PersonalWorkerTokens.newUserCode();
        pairings.insert(
                new PairingSession(
                        pairingId,
                        PersonalWorkerModels.PAIRING_DEVICE_CODE,
                        PersonalWorkerTokens.sha256Hex(deviceCode),
                        PersonalWorkerTokens.sha256Hex(
                                PersonalWorkerTokens.normalizeUserCode(userCode)),
                        null,
                        null,
                        cleanName,
                        cleanPlatform,
                        cleanVersion,
                        protocolVersion,
                        PersonalWorkerModels.PAIRING_PENDING,
                        null,
                        0,
                        expiresAt,
                        now,
                        now));
        return new PairingStartResult(
                pairingId,
                deviceCode,
                userCode,
                "/personal-workers/pair?code=" + userCode,
                DEFAULT_PAIRING_POLL_INTERVAL_SECONDS,
                expiresAt);
    }

    public PairingSession approvePairing(
            String tenantId, String actorId, String userCode, String displayNameOverride) {
        requireActor(tenantId, actorId);
        requireEnabled();
        enforceQuotas(tenantId, actorId);
        String normalized = PersonalWorkerTokens.normalizeUserCode(userCode);
        if (normalized.length() != 8) {
            throw new ManagedAgentException(
                    400, "invalid_pairing_code", "Pairing code must contain 8 characters.");
        }
        String cleanOverride =
                displayNameOverride == null || displayNameOverride.isBlank()
                        ? null
                        : sanitizeDisplayName(displayNameOverride, "");
        String userCodeHash = PersonalWorkerTokens.sha256Hex(normalized);
        long now = clock.millis();
        PairingSession pending = pairings.findPendingByUserCodeHash(userCodeHash);
        if (pending == null || pending.expiresAt() <= now) {
            throw new ManagedAgentException(
                    404,
                    "personal_worker_pairing_not_found",
                    "Pairing code was not found or has expired.");
        }
        boolean approved =
                pairings.approveByUserCodeHash(userCodeHash, tenantId, actorId, cleanOverride, now);
        if (!approved) {
            throw new ManagedAgentException(
                    409,
                    "personal_worker_pairing_conflict",
                    "Pairing code could not be approved because its state changed.");
        }
        return pairings.findByDeviceCodeHash(pending.deviceCodeHash());
    }

    public void denyPairing(String tenantId, String actorId, String userCode) {
        requireActor(tenantId, actorId);
        requireEnabled();
        String normalized = PersonalWorkerTokens.normalizeUserCode(userCode);
        if (normalized.length() != 8) {
            throw new ManagedAgentException(
                    400, "invalid_pairing_code", "Pairing code must contain 8 characters.");
        }
        String userCodeHash = PersonalWorkerTokens.sha256Hex(normalized);
        boolean denied = pairings.denyByUserCodeHash(userCodeHash, clock.millis());
        if (!denied) {
            throw new ManagedAgentException(
                    404,
                    "personal_worker_pairing_not_found",
                    "Pairing code was not found or is no longer pending.");
        }
    }

    public PairingPollResult pollPairing(String deviceCode) {
        requireEnabled();
        if (deviceCode == null || deviceCode.isBlank()) {
            throw new ManagedAgentException(
                    400, "invalid_request", "deviceCode is required.");
        }
        String deviceCodeHash = PersonalWorkerTokens.sha256Hex(deviceCode.trim());
        PairingSession session = pairings.findByDeviceCodeHash(deviceCodeHash);
        if (session == null
                || !PersonalWorkerModels.PAIRING_DEVICE_CODE.equals(session.kind())) {
            throw new ManagedAgentException(
                    404,
                    "personal_worker_pairing_not_found",
                    "Pairing session was not found.");
        }
        long now = clock.millis();
        if (session.attemptCount() >= MAX_PAIRING_ATTEMPTS) {
            throw new ManagedAgentException(
                    429,
                    "personal_worker_pairing_rate_limited",
                    "Pairing poll attempt budget exceeded.");
        }
        pairings.incrementAttempt(session.pairingId(), now);
        if (PersonalWorkerModels.PAIRING_DENIED.equals(session.state())) {
            return new PairingPollResult("denied", null, null, session.displayName(), session.expiresAt());
        }
        if (PersonalWorkerModels.PAIRING_CONSUMED.equals(session.state())) {
            throw new ManagedAgentException(
                    409,
                    "personal_worker_pairing_consumed",
                    "Pairing session has already been consumed.");
        }
        if (PersonalWorkerModels.PAIRING_EXPIRED.equals(session.state())
                || session.expiresAt() <= now) {
            return new PairingPollResult("expired", null, null, session.displayName(), session.expiresAt());
        }
        if (PersonalWorkerModels.PAIRING_PENDING.equals(session.state())) {
            return new PairingPollResult("pending", null, null, session.displayName(), session.expiresAt());
        }
        enforceQuotas(session.tenantId(), session.actorId());
        String nodeId = PersonalWorkerTokens.newNodeId();
        PairingSession consumed =
                pairings.consumeApprovedByDeviceCodeHash(
                        deviceCodeHash, PersonalWorkerModels.PAIRING_DEVICE_CODE, nodeId, now);
        if (consumed == null) {
            throw new ManagedAgentException(
                    409,
                    "personal_worker_pairing_consumed",
                    "Pairing session is no longer available to claim.");
        }
        String deviceToken = PersonalWorkerTokens.newDeviceToken(nodeId);
        nodes.insert(
                new WorkerNode(
                        consumed.tenantId(),
                        consumed.actorId(),
                        nodeId,
                        consumed.displayName(),
                        PersonalWorkerTokens.sha256Hex(deviceToken),
                        1L,
                        PersonalWorkerModels.NODE_ACTIVE,
                        PersonalWorkerModels.OFFLINE,
                        null,
                        null,
                        null,
                        consumed.protocolVersion(),
                        consumed.clientVersion(),
                        consumed.platform(),
                        List.of(),
                        List.of(),
                        0L,
                        0L,
                        0L,
                        now,
                        now));
        return new PairingPollResult(
                "approved", nodeId, deviceToken, consumed.displayName(), consumed.expiresAt());
    }

    public EnrollmentTokenResult createEnrollmentToken(
            String tenantId, String actorId, String displayName) {
        requireActor(tenantId, actorId);
        requireEnabled();
        enforceQuotas(tenantId, actorId);
        long now = clock.millis();
        long expiresAt = now + settings.getPersonalWorker().getEnrollmentTokenTtl().toMillis();
        String pairingId = PersonalWorkerTokens.newPairingId();
        String token = PersonalWorkerTokens.newEnrollmentToken();
        String cleanName =
                displayName == null || displayName.isBlank()
                        ? ""
                        : sanitizeDisplayName(displayName, "");
        pairings.insert(
                new PairingSession(
                        pairingId,
                        PersonalWorkerModels.PAIRING_ENROLLMENT_TOKEN,
                        PersonalWorkerTokens.sha256Hex(token),
                        null,
                        tenantId,
                        actorId,
                        cleanName,
                        "",
                        "",
                        1,
                        PersonalWorkerModels.PAIRING_APPROVED,
                        null,
                        0,
                        expiresAt,
                        now,
                        now));
        return new EnrollmentTokenResult(pairingId, token, cleanName, expiresAt);
    }

    public EnrollResult enrollWithToken(
            String enrollmentToken,
            String displayName,
            String platform,
            String clientVersion,
            int protocolVersion) {
        requireEnabled();
        if (enrollmentToken == null || enrollmentToken.isBlank()) {
            throw new ManagedAgentException(
                    400, "invalid_request", "enrollmentToken is required.");
        }
        requireProtocolSupported(protocolVersion);
        requireClientVersionSupported(clientVersion);
        String tokenHash = PersonalWorkerTokens.sha256Hex(enrollmentToken.trim());
        PairingSession candidate = pairings.findByDeviceCodeHash(tokenHash);
        long now = clock.millis();
        if (candidate == null
                || !PersonalWorkerModels.PAIRING_ENROLLMENT_TOKEN.equals(candidate.kind())
                || !PersonalWorkerModels.PAIRING_APPROVED.equals(candidate.state())
                || candidate.expiresAt() <= now) {
            throw new ManagedAgentException(
                    401,
                    "invalid_enrollment_token",
                    "Enrollment token is invalid, expired, or already used.");
        }
        enforceQuotas(candidate.tenantId(), candidate.actorId());
        String nodeId = PersonalWorkerTokens.newNodeId();
        PairingSession consumed =
                pairings.consumeApprovedByDeviceCodeHash(
                        tokenHash, PersonalWorkerModels.PAIRING_ENROLLMENT_TOKEN, nodeId, now);
        if (consumed == null) {
            throw new ManagedAgentException(
                    401,
                    "invalid_enrollment_token",
                    "Enrollment token has already been used.");
        }
        String resolvedName =
                !consumed.displayName().isBlank()
                        ? consumed.displayName()
                        : sanitizeDisplayName(displayName, platform);
        String deviceToken = PersonalWorkerTokens.newDeviceToken(nodeId);
        nodes.insert(
                new WorkerNode(
                        consumed.tenantId(),
                        consumed.actorId(),
                        nodeId,
                        resolvedName,
                        PersonalWorkerTokens.sha256Hex(deviceToken),
                        1L,
                        PersonalWorkerModels.NODE_ACTIVE,
                        PersonalWorkerModels.OFFLINE,
                        null,
                        null,
                        null,
                        protocolVersion,
                        sanitizeShort(clientVersion, 64),
                        sanitizeShort(platform, 32),
                        List.of(),
                        List.of(),
                        0L,
                        0L,
                        0L,
                        now,
                        now));
        return new EnrollResult(
                nodeId, deviceToken, resolvedName, consumed.tenantId(), consumed.actorId());
    }

    public AuthenticatedWorkerNode authenticateBearerToken(String rawBearerToken) {
        if (!enabled() || rawBearerToken == null || rawBearerToken.isBlank()) {
            return null;
        }
        String trimmed = rawBearerToken.trim();
        if (!trimmed.startsWith(PersonalWorkerTokens.DEVICE_TOKEN_PREFIX)) {
            return null;
        }
        String hash = PersonalWorkerTokens.sha256Hex(trimmed);
        WorkerNode node = nodes.findActiveByTokenHash(hash);
        if (node == null || !node.active()) {
            return null;
        }
        if (!PersonalWorkerTokens.constantTimeEquals(hash, node.tokenHash())) {
            return null;
        }
        return new AuthenticatedWorkerNode(
                node.tenantId(), node.actorId(), node.nodeId(), node.tokenGeneration());
    }

    public List<WorkerNode> listNodes(String tenantId, String actorId, boolean includeRevoked) {
        requireActor(tenantId, actorId);
        requireEnabled();
        return nodes.listByOwner(tenantId, actorId, includeRevoked);
    }

    public WorkerNode requireOwnedNode(String tenantId, String actorId, String nodeId) {
        requireActor(tenantId, actorId);
        requireEnabled();
        WorkerNode node = nodes.findById(tenantId, nodeId);
        if (node == null || !actorId.equals(node.actorId())) {
            throw new ManagedAgentException(
                    404,
                    "personal_worker_not_found",
                    "Personal worker device was not found.");
        }
        return node;
    }

    public WorkerNode renameNode(
            String tenantId, String actorId, String nodeId, String displayName) {
        WorkerNode existing = requireOwnedNode(tenantId, actorId, nodeId);
        if (!existing.active()) {
            throw new ManagedAgentException(
                    404,
                    "personal_worker_not_found",
                    "Personal worker device was not found.");
        }
        String cleanName = sanitizeDisplayName(displayName, existing.platform());
        boolean updated = nodes.rename(tenantId, actorId, nodeId, cleanName, clock.millis());
        if (!updated) {
            throw new ManagedAgentException(
                    404,
                    "personal_worker_not_found",
                    "Personal worker device was not found.");
        }
        return nodes.findById(tenantId, nodeId);
    }

    public AutoCloseable addRevocationListener(BiConsumer<String, String> listener) {
        Objects.requireNonNull(listener, "listener");
        revocationListeners.add(listener);
        return () -> revocationListeners.remove(listener);
    }

    public WorkerNode revokeNode(String tenantId, String actorId, String nodeId) {
        WorkerNode existing = requireOwnedNode(tenantId, actorId, nodeId);
        if (existing.active()) {
            nodes.revoke(tenantId, actorId, nodeId, clock.millis());
            notifyRevocationListeners(tenantId, nodeId);
        }
        return nodes.findById(tenantId, nodeId);
    }

    public String rotateToken(AuthenticatedWorkerNode worker) {
        requireEnabled();
        String newToken = PersonalWorkerTokens.newDeviceToken(worker.nodeId());
        boolean rotated =
                nodes.rotateToken(
                        worker.tenantId(),
                        worker.nodeId(),
                        worker.tokenGeneration(),
                        PersonalWorkerTokens.sha256Hex(newToken),
                        clock.millis());
        if (!rotated) {
            throw new ManagedAgentException(
                    401,
                    "worker_token_revoked",
                    "Worker credential is no longer active.");
        }
        notifyRevocationListeners(worker.tenantId(), worker.nodeId());
        return newToken;
    }

    private void notifyRevocationListeners(String tenantId, String nodeId) {
        for (BiConsumer<String, String> listener : revocationListeners) {
            try {
                listener.accept(tenantId, nodeId);
            } catch (RuntimeException ignored) {
                // Best-effort live connection eviction.
            }
        }
    }

    public boolean isActiveTokenGeneration(String tenantId, String nodeId, long tokenGeneration) {
        return enabled() && nodes.isTokenGenerationActive(tenantId, nodeId, tokenGeneration);
    }

    public WorkerNode recordHeartbeat(AuthenticatedWorkerNode worker, WorkerPollCommand command) {
        requireEnabled();
        requireProtocolSupported(command.protocolVersion());
        requireClientVersionSupported(command.clientVersion());
        String connectionId =
                command.connectionId() == null ? "" : command.connectionId().trim();
        if (connectionId.isEmpty() || connectionId.length() > MAX_CONNECTION_ID_LENGTH) {
            throw new ManagedAgentException(
                    400,
                    "invalid_connection_id",
                    "Worker connectionId must be 1..64 characters.");
        }
        long now = clock.millis();
        boolean updated =
                nodes.recordHeartbeat(
                        worker.tenantId(),
                        worker.nodeId(),
                        worker.tokenGeneration(),
                        connectionId,
                        sanitizeShort(command.agentBootId(), 64),
                        sanitizeShort(command.hostBootId(), 128),
                        command.protocolVersion(),
                        sanitizeShort(command.clientVersion(), 64),
                        sanitizeShort(command.platform(), 32),
                        command.capabilities() == null ? List.of() : command.capabilities(),
                        command.allowedRoots() == null ? List.of() : command.allowedRoots(),
                        now);
        if (!updated) {
            throw new ManagedAgentException(
                    401,
                    "worker_token_revoked",
                    "Worker credential is no longer active.");
        }
        return nodes.findById(worker.tenantId(), worker.nodeId());
    }

    public WorkerNode findNodeForBroker(String tenantId, String nodeId) {
        return nodes.findById(tenantId, nodeId);
    }

    public int sweepStaleState() {
        long now = clock.millis();
        long staleBefore = now - settings.getPersonalWorker().getOfflineGracePeriod().toMillis();
        int offlined = nodes.markStaleNodesOffline(staleBefore, now);
        int expired = pairings.expireStale(now);
        int pruned = pairings.deleteTerminatedBefore(now - PAIRING_RETENTION.toMillis(), 500);
        return offlined + expired + pruned;
    }

    private void requireEnabled() {
        if (!enabled()) {
            throw new ManagedAgentException(
                    503,
                    "personal_worker_disabled",
                    "Personal NAT Worker support is disabled on this server.");
        }
    }

    private void requireProtocolSupported(int protocolVersion) {
        int minProtocol = Math.max(1, settings.getPersonalWorker().getMinProtocolVersion());
        if (protocolVersion < minProtocol) {
            throw new ManagedAgentException(
                    426,
                    "upgrade_required",
                    "Personal worker protocol version is below the server minimum.",
                    Map.of("minProtocolVersion", minProtocol));
        }
    }

    private void requireClientVersionSupported(String clientVersion) {
        String floor = settings.getPersonalWorker().getMinClientVersion();
        if (floor == null || floor.isBlank()) {
            return;
        }
        String reported = clientVersion == null ? "" : clientVersion.trim();
        if (compareSemver(reported, floor.trim()) < 0) {
            throw new ManagedAgentException(
                    426,
                    "upgrade_required",
                    "Personal worker CLI version is below the server minimum.",
                    Map.of("minClientVersion", floor.trim(), "clientVersion", reported));
        }
    }

    static int compareSemver(String left, String right) {
        int[] a = parseSemverCore(left);
        int[] b = parseSemverCore(right);
        if (a == null && b == null) {
            return 0;
        }
        if (a == null) {
            return -1;
        }
        if (b == null) {
            return 1;
        }
        for (int i = 0; i < 3; i++) {
            if (a[i] != b[i]) {
                return Integer.compare(a[i], b[i]);
            }
        }
        return 0;
    }

    private static int[] parseSemverCore(String version) {
        if (version == null || version.isBlank()) {
            return null;
        }
        String clean = version.trim();
        if (clean.startsWith("v") || clean.startsWith("V")) {
            clean = clean.substring(1);
        }
        int dash = clean.indexOf('-');
        if (dash >= 0) {
            clean = clean.substring(0, dash);
        }
        int plus = clean.indexOf('+');
        if (plus >= 0) {
            clean = clean.substring(0, plus);
        }
        String[] parts = clean.split("\\.");
        if (parts.length < 2 || parts.length > 3) {
            return null;
        }
        int[] out = new int[3];
        try {
            for (int i = 0; i < parts.length; i++) {
                out[i] = Integer.parseInt(parts[i]);
                if (out[i] < 0) {
                    return null;
                }
            }
        } catch (NumberFormatException ignored) {
            return null;
        }
        return out;
    }

    private void enforceQuotas(String tenantId, String actorId) {
        var config = settings.getPersonalWorker();
        int maxPerActor = config.getMaxNodesPerActor();
        if (maxPerActor > 0 && nodes.countActiveByOwner(tenantId, actorId) >= maxPerActor) {
            throw new ManagedAgentException(
                    409,
                    "personal_worker_quota_exceeded",
                    "Maximum active personal worker devices reached for this user.",
                    Map.of("maxNodesPerActor", maxPerActor));
        }
        int maxPerTenant = config.getMaxNodesPerTenant();
        if (maxPerTenant > 0 && nodes.countActiveByTenant(tenantId) >= maxPerTenant) {
            throw new ManagedAgentException(
                    409,
                    "personal_worker_tenant_quota_exceeded",
                    "Maximum active personal worker devices reached for this tenant.",
                    Map.of("maxNodesPerTenant", maxPerTenant));
        }
    }

    private static void requireActor(String tenantId, String actorId) {
        if (tenantId == null || tenantId.isBlank() || actorId == null || actorId.isBlank()) {
            throw new ManagedAgentException(
                    401, "actor_required", "An authenticated tenant actor is required.");
        }
    }

    private static String sanitizeDisplayName(String displayName, String platform) {
        String trimmed = displayName == null ? "" : displayName.trim();
        if (trimmed.isEmpty()) {
            trimmed = platform == null || platform.isBlank() ? "Personal Device" : platform.trim();
        }
        if (trimmed.length() > MAX_DISPLAY_NAME_LENGTH) {
            trimmed = trimmed.substring(0, MAX_DISPLAY_NAME_LENGTH);
        }
        return trimmed;
    }

    private static String sanitizeShort(String value, int maxLength) {
        if (value == null) {
            return "";
        }
        String trimmed = value.trim();
        return trimmed.length() > maxLength ? trimmed.substring(0, maxLength) : trimmed;
    }
}
