package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceGitHubCredentialStore;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.security.ProtectedSecret;
import com.alibaba.qwen.code.runtimebroker.security.SecretProtector;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.function.Supplier;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Zero-migration encrypted GitHub credential store backed by {@code ma_extension_settings}
 * and {@link SecretProtector}, resolving workspace explicit tokens first and falling back
 * to active GitHub Channel tokens bound to the same workspace before local {@code gh} fallback.
 */
public class JdbcWorkspaceGitHubCredentialStore implements WorkspaceGitHubCredentialStore {
    public static final String WORKSPACE_EXTENSION_ID = "__qwen_workspace_github__";
    public static final String CHANNEL_EXTENSION_PREFIX = "__qwen_ch_gh__:";
    private static final String KEY_ACCOUNT_GENERATION = "accountGeneration";
    private static final Pattern HOST_PATTERN = Pattern.compile(
            "^(\\[(?=[0-9a-f:.]*:)[0-9a-f:.]+\\]|[a-z0-9](?:[a-z0-9.-]{0,253}[a-z0-9])?\\.?)(?::([1-9]\\d{0,4}))?$",
            Pattern.CASE_INSENSITIVE);
    private static final TypeReference<Map<String, String>> MAP_TYPE = new TypeReference<>() { };

    private final JdbcTemplate jdbc;
    private final TransactionTemplate transaction;
    private final ObjectMapper json;
    private final SecretProtector secrets;

    public JdbcWorkspaceGitHubCredentialStore(
            JdbcTemplate jdbc,
            PlatformTransactionManager transactionManager,
            ObjectMapper json,
            SecretProtector secrets) {
        this.jdbc = jdbc;
        this.transaction = new TransactionTemplate(transactionManager);
        this.json = json;
        this.secrets = secrets;
    }

    @Override
    public CredentialStatus status(String tenantId, String workspaceId, boolean localGithubAuthEnabled) {
        ResolvedCredential resolved = resolve(tenantId, workspaceId, localGithubAuthEnabled);
        return new CredentialStatus(
                resolved.source() != Source.NONE,
                resolved.source(),
                resolved.host(),
                localGithubAuthEnabled);
    }

    @Override
    public ResolvedCredential resolve(String tenantId, String workspaceId, boolean localGithubAuthEnabled) {
        if (tenantId == null || workspaceId == null || workspaceId.isBlank()) {
            return localGithubAuthEnabled
                    ? new ResolvedCredential(Source.LOCAL_GH, null, null)
                    : new ResolvedCredential(Source.NONE, null, null);
        }
        Map<String, String> workspaceValues = readLatestValues(tenantId, workspaceId, WORKSPACE_EXTENSION_ID);
        String workspaceToken = trimToNull(workspaceValues.get("token"));
        if (workspaceToken != null) {
            return new ResolvedCredential(Source.WORKSPACE, workspaceToken, trimToNull(workspaceValues.get("host")));
        }

        List<ActiveChannelRow> activeChannels = jdbc.query(
                "SELECT channel_id, account_generation FROM ma_channel_instance"
                        + " WHERE tenant_id = ? AND workspace_id = ? AND LOWER(platform) = 'github'"
                        + " AND state <> 'disconnected' ORDER BY gmt_modified DESC, channel_id ASC",
                (rs, index) -> new ActiveChannelRow(rs.getString(1), rs.getLong(2)),
                tenantId, workspaceId);
        for (ActiveChannelRow channel : activeChannels) {
            if (channel.channelId() == null || channel.channelId().isBlank()) {
                continue;
            }
            Map<String, String> channelValues =
                    readLatestValues(tenantId, workspaceId, channelExtensionId(channel.channelId()));
            Long storedGeneration = parseGeneration(channelValues.get(KEY_ACCOUNT_GENERATION));
            if (storedGeneration == null || storedGeneration.longValue() != channel.accountGeneration()) {
                continue;
            }
            String channelToken = trimToNull(channelValues.get("token"));
            if (channelToken != null) {
                return new ResolvedCredential(Source.CHANNEL, channelToken, trimToNull(channelValues.get("host")));
            }
        }

        if (localGithubAuthEnabled) {
            return new ResolvedCredential(Source.LOCAL_GH, null, null);
        }
        return new ResolvedCredential(Source.NONE, null, null);
    }

    @Override
    public CredentialStatus setWorkspaceCredential(String tenantId, String workspaceId,
            String token, String host, boolean localGithubAuthEnabled) {
        String normalizedToken = validateToken(token);
        String normalizedHost = validateHost(host);
        Map<String, String> values = new LinkedHashMap<>();
        values.put("token", normalizedToken);
        if (normalizedHost != null) {
            values.put("host", normalizedHost);
        }
        writeValues(tenantId, workspaceId, WORKSPACE_EXTENSION_ID, values);
        return new CredentialStatus(true, Source.WORKSPACE, normalizedHost, localGithubAuthEnabled);
    }

    @Override
    public CredentialStatus clearWorkspaceCredential(String tenantId, String workspaceId,
            boolean localGithubAuthEnabled) {
        writeValues(tenantId, workspaceId, WORKSPACE_EXTENSION_ID, Map.of());
        return status(tenantId, workspaceId, localGithubAuthEnabled);
    }

    @Override
    public void validateChannelCredential(String token, String host) {
        String normalizedToken = trimToNull(token);
        if (normalizedToken == null) {
            throw new ManagedAgentException(400, "invalid_request", "GitHub token is required.");
        }
        validateToken(normalizedToken);
        validateHost(host);
    }

    @Override
    public <T> T runInTransaction(Supplier<T> action) {
        return transaction.execute(status -> action.get());
    }

    @Override
    public void syncChannelCredential(String tenantId, String workspaceId, String channelId,
            long accountGeneration, String token, String host) {
        if (secrets == null || channelId == null || channelId.isBlank() || accountGeneration < 1) {
            return;
        }
        String trimmedChannelId = channelId.trim();
        Map<String, String> values = buildChannelPayload(trimmedChannelId, accountGeneration, token, host);
        writeChannelValues(tenantId, workspaceId, trimmedChannelId,
                channelExtensionId(trimmedChannelId), accountGeneration, values, false);
    }

    @Override
    public void setChannelCredential(String tenantId, String workspaceId, String channelId,
            long accountGeneration, String token, String host) {
        if (channelId == null || channelId.isBlank() || accountGeneration < 1) {
            throw new ManagedAgentException(400, "invalid_request",
                    "channelId and positive accountGeneration are required.");
        }
        String trimmedChannelId = channelId.trim();
        Map<String, String> values = buildChannelPayload(trimmedChannelId, accountGeneration, token, host);
        writeChannelValues(tenantId, workspaceId, trimmedChannelId,
                channelExtensionId(trimmedChannelId), accountGeneration, values, true);
    }

    private static Map<String, String> buildChannelPayload(String trimmedChannelId,
            long accountGeneration, String token, String host) {
        String normalizedToken = trimToNull(token);
        Map<String, String> values = new LinkedHashMap<>();
        values.put(KEY_ACCOUNT_GENERATION, Long.toString(accountGeneration));
        values.put("channelId", trimmedChannelId);
        if (normalizedToken != null) {
            values.put("token", validateToken(normalizedToken));
            String normalizedHost = validateHost(host);
            if (normalizedHost != null) {
                values.put("host", normalizedHost);
            }
        }
        return values;
    }

    static String channelExtensionId(String channelId) {
        return CHANNEL_EXTENSION_PREFIX + DigestUtils.sha256Hex(channelId.trim());
    }

    private void writeChannelValues(String tenantId, String workspaceId, String channelId,
            String extensionId, long accountGeneration, Map<String, String> values,
            boolean failOnStale) {
        if (secrets == null) {
            if (!failOnStale) {
                return;
            }
            throw new ManagedAgentException(409, "github_credentials_unavailable",
                    "Encrypted credential storage requires an enabled Runtime credential key.");
        }
        transaction.executeWithoutResult(status -> {
            List<ChannelLockRow> lockedChannels = jdbc.query(
                    "SELECT workspace_id, account_generation, state FROM ma_channel_instance"
                            + " WHERE tenant_id = ? AND channel_id = ? FOR UPDATE",
                    (rs, index) -> new ChannelLockRow(rs.getString(1), rs.getLong(2), rs.getString(3)),
                    tenantId, channelId);
            if (lockedChannels.isEmpty()) {
                if (!failOnStale) {
                    return;
                }
                throw new ManagedAgentException(409, "stale_channel_generation",
                        "GitHub channel instance no longer exists for credential update.");
            }
            ChannelLockRow locked = lockedChannels.getFirst();
            if ("disconnected".equalsIgnoreCase(locked.state())
                    || !workspaceId.equals(locked.workspaceId())
                    || locked.accountGeneration() != accountGeneration) {
                if (!failOnStale) {
                    return;
                }
                throw new ManagedAgentException(409, "stale_channel_generation",
                        "GitHub channel registration was superseded before credential storage.");
            }
            Map<String, String> existing = readLatestValues(tenantId, workspaceId, extensionId);
            Long storedGeneration = parseGeneration(existing.get(KEY_ACCOUNT_GENERATION));
            if (storedGeneration != null && accountGeneration < storedGeneration.longValue()) {
                if (!failOnStale) {
                    return;
                }
                throw new ManagedAgentException(409, "stale_channel_generation",
                        "Cannot overwrite a newer GitHub channel credential generation.");
            }
            insertRevisionLocked(tenantId, workspaceId, extensionId, values);
        });
    }

    private void writeValues(String tenantId, String workspaceId, String extensionId, Map<String, String> values) {
        if (secrets == null) {
            throw new ManagedAgentException(409, "github_credentials_unavailable",
                    "Encrypted credential storage requires an enabled Runtime credential key.");
        }
        transaction.executeWithoutResult(status -> {
            jdbc.queryForList(
                    "SELECT workspace_id FROM ma_workspace WHERE tenant_id = ? AND workspace_id = ? FOR UPDATE",
                    String.class, tenantId, workspaceId);
            insertRevisionLocked(tenantId, workspaceId, extensionId, values);
        });
    }

    private void insertRevisionLocked(String tenantId, String workspaceId, String extensionId,
            Map<String, String> values) {
        Long latest = jdbc.queryForObject(
                "SELECT MAX(settings_revision) FROM ma_extension_settings"
                        + " WHERE tenant_id = ? AND workspace_id = ? AND extension_id = ?",
                Long.class, tenantId, workspaceId, extensionId);
        long nextRevision = (latest == null ? 0L : latest) + 1L;
        byte[] plaintext;
        String keysJson;
        try {
            plaintext = json.writeValueAsBytes(values);
            keysJson = json.writeValueAsString(new ArrayList<>(values.keySet()));
        } catch (IOException error) {
            throw new IllegalStateException("Failed to encode GitHub credential payload", error);
        }
        ProtectedSecret encrypted = secrets.protect(
                context(tenantId, workspaceId, extensionId, nextRevision), plaintext);
        jdbc.update(
                "INSERT INTO ma_extension_settings (tenant_id, workspace_id, extension_id,"
                        + " settings_revision, encryption_key_id, encrypted_values, configured_keys_json, gmt_create)"
                        + " VALUES (?, ?, ?, ?, ?, ?, ?, " + ManagedSchemaTime.SQL_NOW + ")",
                tenantId, workspaceId, extensionId, nextRevision,
                encrypted.getKeyId().getBytes(StandardCharsets.UTF_8),
                encrypted.getCiphertext(), keysJson);
    }

    @Override
    public WorkspaceToken workspaceToken(String tenantId, String workspaceId) {
        EncryptedRow row = latestRow(tenantId, workspaceId, WORKSPACE_EXTENSION_ID);
        if (row == null || row.revision() < 1) {
            return null;
        }
        var values = decrypt(tenantId, workspaceId, WORKSPACE_EXTENSION_ID, row);
        String token = trimToNull(values.get("token"));
        String host = values.get("host");
        if (token == null || (host != null && !"github.com".equals(host))) {
            return null;
        }
        return new WorkspaceToken(validateToken(token), row.revision() + ":" + DigestUtils.sha256Hex(row.secret().getCiphertext()));
    }

    private Map<String, String> readLatestValues(String tenantId, String workspaceId, String extensionId) {
        EncryptedRow row = latestRow(tenantId, workspaceId, extensionId);
        return row == null ? Map.of() : decrypt(tenantId, workspaceId, extensionId, row);
    }

    private EncryptedRow latestRow(String tenantId, String workspaceId, String extensionId) {
        if (secrets == null) {
            return null;
        }
        List<EncryptedRow> rows = jdbc.query(
                "SELECT settings_revision, encryption_key_id, encrypted_values FROM ma_extension_settings"
                        + " WHERE tenant_id = ? AND workspace_id = ? AND extension_id = ?"
                        + " ORDER BY settings_revision DESC LIMIT 1",
                (rs, index) -> new EncryptedRow(
                        rs.getLong(1),
                        new ProtectedSecret(
                                new String(rs.getBytes(2), StandardCharsets.UTF_8),
                                rs.getString(3))),
                tenantId, workspaceId, extensionId);
        return rows.isEmpty() ? null : rows.getFirst();
    }

    private Map<String, String> decrypt(String tenantId, String workspaceId, String extensionId, EncryptedRow row) {
        byte[] plaintext = secrets.unprotect(
                context(tenantId, workspaceId, extensionId, row.revision()), row.secret());
        try {
            Map<String, String> parsed = json.readValue(plaintext, MAP_TYPE);
            return parsed == null ? Map.of() : parsed;
        } catch (IOException error) {
            throw new IllegalStateException("Invalid stored GitHub credential payload", error);
        }
    }

    private static String context(String tenantId, String workspaceId, String extensionId, long revision) {
        String raw = tenantId + "\0" + workspaceId + "\0" + extensionId + "\0" + revision;
        return "workspace-github-cred-v1:" + DigestUtils.sha256Hex(raw);
    }

    private static String validateToken(String raw) {
        String trimmed = trimToNull(raw);
        if (trimmed == null || trimmed.length() > 4096
                || trimmed.indexOf('\n') >= 0 || trimmed.indexOf('\r') >= 0 || trimmed.indexOf('\0') >= 0) {
            throw new ManagedAgentException(400, "invalid_request", "GitHub token is invalid.");
        }
        return trimmed;
    }

    private static String validateHost(String raw) {
        String trimmed = trimToNull(raw);
        if (trimmed == null) {
            return null;
        }
        String normalized = trimmed.toLowerCase(Locale.ROOT);
        Matcher matcher = HOST_PATTERN.matcher(normalized);
        if (!matcher.matches()) {
            throw new ManagedAgentException(400, "invalid_request", "GitHub host is invalid.");
        }
        String hostname = matcher.group(1);
        if (!hostname.startsWith("[") && hostname.endsWith(".")) {
            hostname = hostname.substring(0, hostname.length() - 1);
        }
        String portRaw = matcher.group(2);
        String result = hostname;
        if (portRaw != null) {
            int port;
            try {
                port = Integer.parseInt(portRaw);
            } catch (NumberFormatException error) {
                throw new ManagedAgentException(400, "invalid_request", "GitHub host port is invalid.");
            }
            if (port < 1 || port > 65535) {
                throw new ManagedAgentException(400, "invalid_request", "GitHub host port is invalid.");
            }
            if (port != 443) {
                result = hostname + ":" + port;
            }
        }
        if ("www.github.com".equals(result)) {
            return "github.com";
        }
        return result;
    }

    private static Long parseGeneration(String raw) {
        if (raw == null || raw.isBlank()) {
            return null;
        }
        try {
            long value = Long.parseLong(raw.trim());
            return value >= 1 ? value : null;
        } catch (NumberFormatException ignored) {
            return null;
        }
    }

    private static String trimToNull(String value) {
        if (value == null) {
            return null;
        }
        String trimmed = value.trim();
        return trimmed.isEmpty() ? null : trimmed;
    }

    private record ActiveChannelRow(String channelId, long accountGeneration) { }

    private record ChannelLockRow(String workspaceId, long accountGeneration, String state) { }

    private record EncryptedRow(long revision, ProtectedSecret secret) { }
}
