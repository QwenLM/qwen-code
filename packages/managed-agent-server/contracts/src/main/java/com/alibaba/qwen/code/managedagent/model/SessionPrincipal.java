package com.alibaba.qwen.code.managedagent.model;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;

import java.nio.charset.StandardCharsets;

/**
 * The immutable, verified owner of a non-Workspace Session: the tenant, the
 * user and an optional business actor subject. It is always constructed at a
 * trusted boundary from the verified request context and never from a client
 * body. A null {@code actorSubjectId} means the caller carries no business
 * actor; an empty or blank one is rejected.
 */
public record SessionPrincipal(String tenantId, String userId,
        String actorSubjectId) {
    private static final int MAX_TENANT_CODE_POINTS = 36;
    private static final int MAX_USER_CODE_POINTS = 36;
    private static final int MAX_SUBJECT_CODE_POINTS = 255;

    public SessionPrincipal {
        if (tenantId == null || tenantId.isBlank()
                || userId == null || userId.isBlank()) {
            throw actorRequired();
        }
        checkComponent("tenant", tenantId, MAX_TENANT_CODE_POINTS);
        checkComponent("actor", userId, MAX_USER_CODE_POINTS);
        if (actorSubjectId != null) {
            if (actorSubjectId.isBlank()) {
                throw new ManagedAgentException(400,
                        "invalid_actor",
                        "An actor subject must not be empty or blank.");
            }
            checkComponent("actor subject", actorSubjectId,
                    MAX_SUBJECT_CODE_POINTS);
        }
    }

    /** An ownership principal with no business actor. */
    public static SessionPrincipal ofUser(String tenantId, String userId) {
        return new SessionPrincipal(tenantId, userId, null);
    }

    /** An ownership principal carrying the business actor subject. */
    public static SessionPrincipal of(String tenantId, String userId,
            String actorSubjectId) {
        return new SessionPrincipal(tenantId, userId, actorSubjectId);
    }

    /** Whether this principal carries a business actor subject. */
    public boolean actorPresent() {
        return actorSubjectId != null;
    }

    /**
     * The receipt actor stamp for a principal-carried entry, sized to fit
     * {@code VARCHAR(36)} actor columns. A subject-less principal uses the raw
     * UTF-8 user id so rolling deploys interoperate with raw-actor paths; a
     * subject-bearing principal writes a fixed-width {@code "p:" + sha256[:32]}
     * digest, with ownership authority enforced by {@code ma_session_principal}.
     */
    public byte[] receiptActorKey() {
        if (!actorPresent()) {
            return userId.getBytes(StandardCharsets.UTF_8);
        }
        String joined = userId + "\0" + "1" + "\0" + actorSubjectId;
        return ("p:" + sha256Hex(joined).substring(0, 32))
                .getBytes(StandardCharsets.US_ASCII);
    }

    private static String sha256Hex(String value) {
        try {
            byte[] digest = java.security.MessageDigest.getInstance("SHA-256")
                    .digest(value.getBytes(StandardCharsets.UTF_8));
            return java.util.HexFormat.of().formatHex(digest);
        } catch (java.security.NoSuchAlgorithmException impossible) {
            throw new IllegalStateException(impossible);
        }
    }

    /**
     * The user a principal-encoded receipt stamp names, or null when the
     * bytes are not a principal encoding. A rolling deploy replays through
     * either recording twin, so the raw actor key of the same user must
     * still answer a principal-stamped receipt. The flag and subject
     * members are not re-validated here: the stamp was written by a trusted
     * boundary, and this match only widens replay admission to the user the
     * stamp itself recorded.
     */
    public static String replayUserId(byte[] stamp) {
        if (stamp == null || stamp.length == 0) {
            return null;
        }
        int firstNul = -1;
        int secondNul = -1;
        for (int index = 0; index < stamp.length; index++) {
            if (stamp[index] != 0) {
                continue;
            }
            if (firstNul < 0) {
                firstNul = index;
            } else {
                secondNul = index;
                break;
            }
        }
        // Digest stamps ("p:" prefix) are one-way; ownership rows enforce subject isolation.
        if (stamp.length >= 2 && stamp[0] == 'p' && stamp[1] == ':') {
            return null;
        }
        if (firstNul <= 0 || secondNul < 0
                || secondNul - firstNul != 2
                || (stamp[firstNul + 1] != '0' && stamp[firstNul + 1] != '1')) {
            return null;
        }
        String userId = new String(stamp, 0, firstNul, StandardCharsets.UTF_8);
        try {
            new SessionPrincipal("replay", userId, null);
        } catch (ManagedAgentException invalid) {
            return null;
        }
        return userId;
    }

    private static void checkComponent(String name, String value,
            int maxCodePoints) {
        for (int index = 0; index < value.length(); index++) {
            char character = value.charAt(index);
            if (character <= 0x1f || (character >= 0x7f && character <= 0x9f)) {
                throw new ManagedAgentException(400,
                        "invalid_actor",
                        "The " + name + " must not contain control characters.");
            }
        }
        if (value.codePointCount(0, value.length()) > maxCodePoints) {
            throw new ManagedAgentException(400,
                    "invalid_actor",
                    "The " + name + " is too long.");
        }
    }

    private static ManagedAgentException actorRequired() {
        return new ManagedAgentException(401,
                "actor_required", "A trusted actor is required.");
    }
}
