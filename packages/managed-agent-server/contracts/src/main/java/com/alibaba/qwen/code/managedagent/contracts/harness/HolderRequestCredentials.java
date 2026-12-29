package com.alibaba.qwen.code.managedagent.contracts.harness;

import com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.JsonNodeFactory;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.apache.commons.lang3.StringUtils;

import java.io.IOException;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.function.Supplier;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * A holder request body is stored without credentials: the Session Store writer token, a side query's claim and
 * store tokens, and a client-files registration token. The poll that delivers the item issues each again: the
 * writer token for the delivering placement, the store token from settings, and the claim and registration tokens
 * from the fields that stay in the body or its path. Other bodies pass through byte for byte.
 */
public final class HolderRequestCredentials {
    private static final ObjectMapper JSON = new ObjectMapper()
            .enable(DeserializationFeature.USE_BIG_DECIMAL_FOR_FLOATS)
            .setNodeFactory(JsonNodeFactory.withExactBigDecimals(true));
    private static final String STORE = "managedSessionStore";
    private static final String TOKEN = "writerToken";
    // A submit names its query in the body; a status read or cancellation only in its path.
    private static final Pattern SIDE_QUERY = Pattern.compile("^/side-queries(?:/([^/]+)/(?:status|cancel))?$");
    private static final Pattern CLIENT_FILES = Pattern.compile("^/session/[^/]+/client-files$");

    private final WriterCredentialPolicy policy;
    private final String storeToken;

    public HolderRequestCredentials(WriterCredentialPolicy policy, String storeToken) {
        this.policy = policy;
        this.storeToken = storeToken;
    }

    /** The body without its credentials. */
    public static byte[] strip(String path, byte[] body) {
        ObjectNode root = root(body);
        if (root == null) {
            return body;
        }
        boolean stripped = root.get(STORE) instanceof ObjectNode store && store.remove(TOKEN) != null;
        if (sideQuery(path) != null) {
            stripped |= root.get("claim") instanceof ObjectNode claim && claim.remove("token") != null;
            stripped |= root.get("store") instanceof ObjectNode store && store.remove("token") != null;
        } else if (registration(path, root)) {
            stripped |= root.remove("token") != null;
        }
        return stripped ? write(root) : body;
    }

    /** The body with each credential issued again for the item that delivers it. */
    public byte[] restore(String tenantId, String sessionId, String path, byte[] body, Supplier<String> writerToken) {
        ObjectNode root = root(body);
        if (root == null) {
            return body;
        }
        boolean restored = false;
        if (root.get(STORE) instanceof ObjectNode store) {
            store.put(TOKEN, writerToken.get());
            restored = true;
        }
        Matcher query = sideQuery(path);
        if (query != null) {
            String queryId = query.group(1) == null ? root.path("queryId").asText()
                    : URLDecoder.decode(query.group(1), StandardCharsets.UTF_8);
            if (root.get("claim") instanceof ObjectNode claim) {
                claim.put("token", policy.sideQueryClaim(tenantId, queryId, claim.path("instanceId").asText(),
                        claim.path("bootId").asText(), claim.path("generation").asLong()));
                restored = true;
            }
            if (query.group(1) == null && root.get("store") instanceof ObjectNode store) {
                store.put("token", storeToken);
                restored = true;
            }
        } else if (registration(path, root)) {
            root.put("token", policy.clientFilesToken(tenantId, sessionId, root.path("serverId").asText(),
                    root.path("tokenNonce").asText()));
            restored = true;
        }
        return restored ? write(root) : body;
    }

    private static Matcher sideQuery(String path) {
        if (path == null) {
            return null;
        }
        Matcher matcher = SIDE_QUERY.matcher(StringUtils.substringBefore(path, '?'));
        return matcher.matches() ? matcher : null;
    }

    private static boolean registration(String path, ObjectNode root) {
        return path != null && CLIENT_FILES.matcher(StringUtils.substringBefore(path, '?')).matches()
                && "register".equals(root.path("action").asText());
    }

    private static ObjectNode root(byte[] body) {
        if (body == null || body.length == 0 || body[0] != '{') {
            return null;
        }
        try {
            return JSON.readTree(body) instanceof ObjectNode root ? root : null;
        } catch (IOException notJson) {
            return null;
        }
    }

    private static byte[] write(ObjectNode root) {
        try {
            return JSON.writeValueAsBytes(root);
        } catch (IOException failure) {
            throw new IllegalStateException("Holder request body is not serializable", failure);
        }
    }
}
