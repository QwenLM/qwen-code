package com.alibaba.qwen.code.managedagent.contracts.clientfiles;

import org.apache.commons.codec.digest.DigestUtils;

import java.security.SecureRandom;
import java.util.Base64;

/** Creates relay credentials while keeping only their hashes durable. */
public final class ClientFilesCredentials {
    private static final SecureRandom RANDOM = new SecureRandom();

    public static String mint() {
        byte[] secret = new byte[32];
        RANDOM.nextBytes(secret);
        return Base64.getUrlEncoder().withoutPadding().encodeToString(secret);
    }

    public static String hash(String token) {
        return DigestUtils.sha256Hex(token);
    }

    private ClientFilesCredentials() {}
}
