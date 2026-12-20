package com.alibaba.qwen.code.managedagent.personalworker;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;
import java.util.Base64;
import java.util.HexFormat;
import java.util.Locale;

/** Cryptographic token and pairing-code helpers for Personal NAT Workers. */
public final class PersonalWorkerTokens {
    public static final String DEVICE_TOKEN_PREFIX = "qw_wrk_";
    public static final String ENROLLMENT_TOKEN_PREFIX = "qw_enr_";
    private static final String USER_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    private static final SecureRandom RANDOM = new SecureRandom();
    private static final HexFormat HEX = HexFormat.of();

    private PersonalWorkerTokens() {}

    public static String newNodeId() {
        return "pwn_" + randomHex(8);
    }

    public static String newPairingId() {
        return "pwp_" + randomHex(10);
    }

    public static String newRequestId() {
        return "pwr_" + randomHex(12);
    }

    public static String newDeviceCode() {
        return randomBase64Url(32);
    }

    public static String newEnrollmentToken() {
        return ENROLLMENT_TOKEN_PREFIX + randomBase64Url(24);
    }

    public static String newDeviceToken(String nodeId) {
        return DEVICE_TOKEN_PREFIX + nodeId + "." + randomBase64Url(32);
    }

    public static String newUserCode() {
        StringBuilder builder = new StringBuilder(9);
        for (int i = 0; i < 8; i++) {
            if (i == 4) {
                builder.append('-');
            }
            int idx = RANDOM.nextInt(USER_CODE_ALPHABET.length());
            builder.append(USER_CODE_ALPHABET.charAt(idx));
        }
        return builder.toString();
    }

    public static String normalizeUserCode(String raw) {
        if (raw == null) {
            return "";
        }
        StringBuilder normalized = new StringBuilder(8);
        String upper = raw.trim().toUpperCase(Locale.ROOT);
        for (int i = 0; i < upper.length(); i++) {
            char c = upper.charAt(i);
            if (c == '-' || Character.isWhitespace(c)) {
                continue;
            }
            normalized.append(c);
        }
        return normalized.toString();
    }

    public static String sha256Hex(String value) {
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            return HEX.formatHex(digest.digest(value.getBytes(StandardCharsets.UTF_8)));
        } catch (NoSuchAlgorithmException error) {
            throw new IllegalStateException("SHA-256 is unavailable", error);
        }
    }

    public static boolean constantTimeEquals(String left, String right) {
        if (left == null || right == null) {
            return false;
        }
        return MessageDigest.isEqual(
                left.getBytes(StandardCharsets.UTF_8), right.getBytes(StandardCharsets.UTF_8));
    }

    private static String randomHex(int byteCount) {
        byte[] bytes = new byte[byteCount];
        RANDOM.nextBytes(bytes);
        return HEX.formatHex(bytes);
    }

    private static String randomBase64Url(int byteCount) {
        byte[] bytes = new byte[byteCount];
        RANDOM.nextBytes(bytes);
        return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
    }
}
