package com.alibaba.qwen.code.managedagent.artifact;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.ManagedDeliverableStore.ContentProvenance;
import com.alibaba.qwen.code.managedagent.repository.ManagedDeliverableStore.UpsertCommand;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.apache.commons.lang3.StringUtils;

import java.net.URI;
import java.net.URISyntaxException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * Strict validation and canonicalization rules for Deliverable Artifacts.
 */
public final class DeliverableValidation {
    public static final int MAX_TITLE_LENGTH = 200;
    public static final int MAX_DESCRIPTION_LENGTH = 2000;
    public static final int MAX_WORKSPACE_PATH_LENGTH = 500;
    public static final int MAX_MANAGED_ID_LENGTH = 256;
    public static final int MAX_URL_LENGTH = 2048;
    public static final int MAX_MIME_TYPE_LENGTH = 255;
    public static final int MAX_TURN_ID_LENGTH = 64;
    public static final int MAX_TURN_IDS_FILTER = 100;
    public static final int MAX_METADATA_KEYS = 64;
    public static final int MAX_METADATA_KEY_LENGTH = 128;
    public static final int MAX_METADATA_VALUE_STRING_LENGTH = 2048;
    public static final int MAX_METADATA_JSON_BYTES = 16 * 1024;
    public static final int MAX_DELIVERABLE_ID_LENGTH = 64;
    public static final int MAX_TOOL_NAME_LENGTH = 128;
    public static final int MAX_TOOL_CALL_ID_LENGTH = 128;
    public static final int MAX_HOOK_EVENT_NAME_LENGTH = 64;

    private static final Set<String> KINDS = Set.of(
            "file", "link", "html", "image", "video", "audio",
            "pdf", "notebook", "document", "other");
    private static final Set<String> STORAGES = Set.of(
            "workspace", "managed", "external_url", "published");
    private static final Set<String> SOURCES = Set.of("tool", "hook", "client");
    private static final Set<String> RECORD_CONTENT_STATUSES = Set.of(
            "none", "oversized", "unavailable");
    private static final Set<String> FORBIDDEN_METADATA_KEYS = Set.of(
            "__proto__", "constructor", "prototype");
    private static final Pattern MIME_TYPE_PATTERN = Pattern.compile(
            "^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}$");
    private static final Pattern SAFE_FILENAME = Pattern.compile(
            "^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$");
    private static final Pattern SHA256_HEX = Pattern.compile("^[0-9a-f]{64}$");

    private DeliverableValidation() {
    }

    public static UpsertCommand validateUpsert(
            String rawTitle,
            String rawKind,
            String rawStorage,
            String rawSource,
            String rawContentStatus,
            String rawDescription,
            String rawWorkspacePath,
            String rawManagedId,
            String rawUrl,
            String rawMimeType,
            Long sizeBytes,
            Map<String, Object> rawMetadata,
            String rawToolName,
            String rawToolCallId,
            String rawHookEventName,
            boolean updateOnly,
            ObjectMapper objectMapper) {
        String title = requireSafeText(rawTitle, "title", MAX_TITLE_LENGTH, false);
        String workspacePath = normalizeOptional(rawWorkspacePath);
        String managedId = normalizeOptional(rawManagedId);
        String url = normalizeOptional(rawUrl);

        int locatorCount = (workspacePath != null ? 1 : 0)
                + (managedId != null ? 1 : 0)
                + (url != null ? 1 : 0);
        if (locatorCount != 1) {
            throw badRequest("invalid_deliverable_locator",
                    "Exactly one of workspace_path, managed_id, or url must be provided.");
        }

        String storage = resolveStorage(rawStorage, workspacePath, managedId, url);
        validateLocatorMatchesStorage(storage, workspacePath, managedId, url);

        if (workspacePath != null) {
            workspacePath = validateWorkspacePath(workspacePath);
        }
        if (managedId != null) {
            managedId = requireSafeText(managedId, "managed_id",
                    MAX_MANAGED_ID_LENGTH, false);
        }
        if (url != null) {
            url = validateHttpUrl(url);
        }

        String kind = resolveKind(rawKind, storage, workspacePath);
        String source = resolveSource(rawSource);
        String contentStatus = resolveRecordContentStatus(rawContentStatus);
        String description = optionalSafeText(rawDescription, "description",
                MAX_DESCRIPTION_LENGTH, true);
        String mimeType = validateOptionalMimeType(rawMimeType);
        if (sizeBytes != null && sizeBytes < 0) {
            throw badRequest("invalid_deliverable_size",
                    "size_bytes must be non-negative.");
        }
        Map<String, Object> metadata = validateMetadata(rawMetadata, objectMapper);
        String toolName = optionalSafeText(rawToolName, "tool_name",
                MAX_TOOL_NAME_LENGTH, false);
        String toolCallId = optionalSafeText(rawToolCallId, "tool_call_id",
                MAX_TOOL_CALL_ID_LENGTH, false);
        String hookEventName = optionalSafeText(rawHookEventName,
                "hook_event_name", MAX_HOOK_EVENT_NAME_LENGTH, false);

        String canonicalLocator = workspacePath != null
                ? workspacePath : (managedId != null ? managedId : url);
        String dedupeKey = DigestUtils.sha256Hex(storage + "\0" + canonicalLocator);
        String deliverableId = "dlv_" + dedupeKey.substring(0, 32);

        return new UpsertCommand(deliverableId, dedupeKey, kind, storage,
                source, contentStatus, title, description, workspacePath,
                managedId, url, mimeType, sizeBytes, metadata, toolName,
                toolCallId, hookEventName, updateOnly);
    }

    public static String validateDeliverableId(String rawId) {
        return requireSafeText(rawId, "deliverable_id",
                MAX_DELIVERABLE_ID_LENGTH, false);
    }

    static ContentProvenance validateContentProvenance(ContentProvenance raw) {
        if (raw == null || (raw.turnId() == null && raw.source() == null
                && raw.toolName() == null && raw.toolCallId() == null
                && raw.hookEventName() == null)) {
            return null;
        }
        String turnId = requireSafeText(raw.turnId(), "turn_id", MAX_TURN_ID_LENGTH, false);
        String source = resolveSource(raw.source());
        if (!"tool".equals(source) && !"hook".equals(source)) {
            throw badRequest("invalid_deliverable_source", "Content provenance requires a tool or hook source.");
        }
        String hookEventName = optionalSafeText(raw.hookEventName(),
                "hook_event_name", MAX_HOOK_EVENT_NAME_LENGTH, false);
        return new ContentProvenance(turnId, source,
                optionalSafeText(raw.toolName(), "tool_name", MAX_TOOL_NAME_LENGTH, false),
                optionalSafeText(raw.toolCallId(), "tool_call_id", MAX_TOOL_CALL_ID_LENGTH, false),
                "hook".equals(source) ? hookEventName : null);
    }

    public static String validateOptionalTurnId(String rawTurnId) {
        if (rawTurnId == null) {
            return null;
        }
        if (StringUtils.isBlank(rawTurnId)) {
            throw badRequest("invalid_turn_id", "turn_id must not be blank.");
        }
        return requireSafeText(rawTurnId, "turn_id", MAX_TURN_ID_LENGTH, false);
    }

    public static List<String> normalizeTurnIdFilter(String singleTurnId,
            List<String> multipleTurnIds) {
        LinkedHashSet<String> merged = new LinkedHashSet<>();
        if (singleTurnId != null) {
            merged.add(requireSafeText(singleTurnId, "turnId",
                    MAX_TURN_ID_LENGTH, false));
        }
        if (multipleTurnIds != null) {
            for (String entry : multipleTurnIds) {
                if (entry == null) {
                    throw badRequest("invalid_turn_id",
                            "turnIds entries must not be null.");
                }
                for (String part : entry.split(",", -1)) {
                    String trimmed = part.trim();
                    if (trimmed.isEmpty()) {
                        throw badRequest("invalid_turn_id",
                                "turnIds must not contain empty entries.");
                    }
                    merged.add(requireSafeText(trimmed, "turnIds",
                            MAX_TURN_ID_LENGTH, false));
                    if (merged.size() > MAX_TURN_IDS_FILTER) {
                        throw badRequest("invalid_turn_id",
                                "At most " + MAX_TURN_IDS_FILTER
                                        + " turnIds may be supplied.");
                    }
                }
            }
        }
        return merged.isEmpty() ? List.of() : List.copyOf(merged);
    }

    public static String validateOptionalSha256(String rawSha256) {
        if (rawSha256 == null) {
            return null;
        }
        String normalized = rawSha256.trim().toLowerCase(Locale.ROOT);
        if (!SHA256_HEX.matcher(normalized).matches()) {
            throw badRequest("invalid_deliverable_digest",
                    "sha256 must be a 64-character lowercase hexadecimal digest.");
        }
        return normalized;
    }

    public static String validateOptionalMimeType(String rawMimeType) {
        if (rawMimeType == null) {
            return null;
        }
        String trimmed = rawMimeType.trim();
        if (trimmed.isEmpty()) {
            return null;
        }
        if (trimmed.length() > MAX_MIME_TYPE_LENGTH
                || containsControlChars(trimmed, false)) {
            throw badRequest("invalid_deliverable_mime_type",
                    "mime_type is invalid.");
        }
        String essence = trimmed.split(";", 2)[0].trim();
        if (!MIME_TYPE_PATTERN.matcher(essence).matches()) {
            throw badRequest("invalid_deliverable_mime_type",
                    "mime_type must follow type/subtype syntax.");
        }
        return trimmed;
    }

    public static String validateHttpUrl(String rawUrl) {
        if (rawUrl.length() > MAX_URL_LENGTH
                || containsControlChars(rawUrl, false)) {
            throw badRequest("invalid_deliverable_url",
                    "Deliverable URL is invalid or exceeds maximum length.");
        }
        for (int index = 0; index < rawUrl.length(); index++) {
            if (Character.isWhitespace(rawUrl.charAt(index))) {
                throw badRequest("invalid_deliverable_url",
                        "Deliverable URL must not contain whitespace.");
            }
        }
        URI parsed;
        try {
            parsed = new URI(rawUrl);
        } catch (URISyntaxException error) {
            throw badRequest("invalid_deliverable_url",
                    "Deliverable URL is not a valid URI.");
        }
        String scheme = parsed.getScheme();
        if (scheme == null) {
            throw badRequest("invalid_deliverable_url",
                    "Deliverable URL must specify http or https.");
        }
        String lowerScheme = scheme.toLowerCase(Locale.ROOT);
        if (!"http".equals(lowerScheme) && !"https".equals(lowerScheme)) {
            throw badRequest("invalid_deliverable_url",
                    "Deliverable URL scheme must be http or https.");
        }
        if (parsed.getRawUserInfo() != null
                || (parsed.getRawAuthority() != null
                        && parsed.getRawAuthority().indexOf('@') >= 0)) {
            throw badRequest("invalid_deliverable_url",
                    "Deliverable URL must not contain userinfo credentials.");
        }
        if (StringUtils.isBlank(parsed.getHost())) {
            throw badRequest("invalid_deliverable_url",
                    "Deliverable URL must include a valid host.");
        }
        int port = parsed.getPort();
        if (port < -1 || port > 65535) {
            throw badRequest("invalid_deliverable_url",
                    "Deliverable URL port is out of range.");
        }
        return rawUrl;
    }

    public static String validateWorkspacePath(String rawPath) {
        if (rawPath.length() > MAX_WORKSPACE_PATH_LENGTH
                || containsControlChars(rawPath, false)) {
            throw badRequest("invalid_workspace_path",
                    "workspace_path is invalid or exceeds maximum length.");
        }
        if (rawPath.startsWith("/") || rawPath.indexOf('\\') >= 0) {
            throw badRequest("invalid_workspace_path",
                    "workspace_path must be a relative POSIX path.");
        }
        String[] segments = rawPath.split("/", -1);
        List<String> normalized = new ArrayList<>(segments.length);
        for (String segment : segments) {
            if (segment.isEmpty() || ".".equals(segment) || "..".equals(segment)) {
                throw badRequest("invalid_workspace_path",
                        "workspace_path must not contain empty, '.', or '..' segments.");
            }
            normalized.add(segment);
        }
        return String.join("/", normalized);
    }

    public static String safeAttachmentFilename(String workspacePath,
            String title) {
        String candidate = null;
        if (StringUtils.isNotBlank(workspacePath)) {
            int slash = workspacePath.lastIndexOf('/');
            candidate = slash >= 0
                    ? workspacePath.substring(slash + 1) : workspacePath;
        } else if (StringUtils.isNotBlank(title)) {
            candidate = title.trim();
        }
        if (candidate != null && SAFE_FILENAME.matcher(candidate).matches()) {
            return candidate;
        }
        return null;
    }

    private static String resolveStorage(String rawStorage,
            String workspacePath, String managedId, String url) {
        if (StringUtils.isBlank(rawStorage)) {
            if (workspacePath != null) {
                return "workspace";
            }
            if (managedId != null) {
                return "managed";
            }
            return "external_url";
        }
        String normalized = rawStorage.trim();
        if (!STORAGES.contains(normalized)) {
            throw badRequest("invalid_deliverable_storage",
                    "storage must be one of: workspace, managed, external_url, published.");
        }
        return normalized;
    }

    private static void validateLocatorMatchesStorage(String storage,
            String workspacePath, String managedId, String url) {
        switch (storage) {
            case "workspace" -> {
                if (workspacePath == null) {
                    throw badRequest("invalid_deliverable_locator",
                            "storage 'workspace' requires workspace_path.");
                }
            }
            case "managed" -> {
                if (managedId == null) {
                    throw badRequest("invalid_deliverable_locator",
                            "storage 'managed' requires managed_id.");
                }
            }
            case "external_url", "published" -> {
                if (url == null) {
                    throw badRequest("invalid_deliverable_locator",
                            "storage '" + storage + "' requires url.");
                }
            }
            default -> throw badRequest("invalid_deliverable_storage",
                    "Unsupported deliverable storage.");
        }
    }

    private static String resolveKind(String rawKind, String storage,
            String workspacePath) {
        if (StringUtils.isBlank(rawKind)) {
            if ("external_url".equals(storage) || "published".equals(storage)) {
                return "link";
            }
            if ("workspace".equals(storage) && workspacePath != null) {
                return inferKindFromPath(workspacePath);
            }
            return "other";
        }
        String normalized = rawKind.trim();
        if (!KINDS.contains(normalized)) {
            throw badRequest("invalid_deliverable_kind",
                    "Unsupported deliverable kind: " + normalized);
        }
        return normalized;
    }

    private static String inferKindFromPath(String workspacePath) {
        String lower = workspacePath.toLowerCase(Locale.ROOT);
        if (lower.endsWith(".html") || lower.endsWith(".htm")) {
            return "html";
        }
        if (lower.endsWith(".png") || lower.endsWith(".jpg")
                || lower.endsWith(".jpeg") || lower.endsWith(".gif")
                || lower.endsWith(".webp") || lower.endsWith(".svg")) {
            return "image";
        }
        if (lower.endsWith(".mp4") || lower.endsWith(".webm")
                || lower.endsWith(".mov")) {
            return "video";
        }
        if (lower.endsWith(".mp3") || lower.endsWith(".wav")
                || lower.endsWith(".ogg") || lower.endsWith(".m4a")) {
            return "audio";
        }
        if (lower.endsWith(".pdf")) {
            return "pdf";
        }
        if (lower.endsWith(".ipynb")) {
            return "notebook";
        }
        if (lower.endsWith(".doc") || lower.endsWith(".docx")
                || lower.endsWith(".xls") || lower.endsWith(".xlsx")
                || lower.endsWith(".ppt") || lower.endsWith(".pptx")) {
            return "document";
        }
        return "file";
    }

    private static String resolveSource(String rawSource) {
        if (StringUtils.isBlank(rawSource)) {
            return "client";
        }
        String normalized = rawSource.trim();
        if (!SOURCES.contains(normalized)) {
            throw badRequest("invalid_deliverable_source",
                    "source must be one of: tool, hook, client.");
        }
        return normalized;
    }

    private static String resolveRecordContentStatus(String rawContentStatus) {
        if (StringUtils.isBlank(rawContentStatus)) {
            return "none";
        }
        String normalized = rawContentStatus.trim();
        if (!RECORD_CONTENT_STATUSES.contains(normalized)) {
            throw badRequest("invalid_deliverable_content_status",
                    "content_status on record must be none, oversized, or unavailable.");
        }
        return normalized;
    }

    private static Map<String, Object> validateMetadata(
            Map<String, Object> rawMetadata, ObjectMapper objectMapper) {
        if (rawMetadata == null) {
            return null;
        }
        if (rawMetadata.isEmpty()) {
            return Map.of();
        }
        if (rawMetadata.size() > MAX_METADATA_KEYS) {
            throw badRequest("invalid_deliverable_metadata",
                    "metadata may contain at most " + MAX_METADATA_KEYS + " entries.");
        }
        Map<String, Object> validated = new LinkedHashMap<>(rawMetadata.size());
        for (Map.Entry<String, Object> entry : rawMetadata.entrySet()) {
            String key = entry.getKey();
            if (StringUtils.isBlank(key) || key.length() > MAX_METADATA_KEY_LENGTH
                    || containsControlChars(key, false)
                    || FORBIDDEN_METADATA_KEYS.contains(key)) {
                throw badRequest("invalid_deliverable_metadata",
                        "metadata contains an invalid key.");
            }
            Object value = entry.getValue();
            if (value == null || value instanceof Boolean) {
                validated.put(key, value);
            } else if (value instanceof String text) {
                if (text.length() > MAX_METADATA_VALUE_STRING_LENGTH
                        || text.indexOf('\0') >= 0) {
                    throw badRequest("invalid_deliverable_metadata",
                            "metadata string value is invalid or too long.");
                }
                validated.put(key, text);
            } else if (value instanceof Number number) {
                if ((number instanceof Double d && !Double.isFinite(d))
                        || (number instanceof Float f && !Float.isFinite(f))) {
                    throw badRequest("invalid_deliverable_metadata",
                            "metadata numeric value must be finite.");
                }
                validated.put(key, number);
            } else {
                throw badRequest("invalid_deliverable_metadata",
                        "metadata values must be primitive JSON scalars or null.");
            }
        }
        try {
            byte[] encoded = objectMapper.writeValueAsBytes(validated);
            if (encoded.length > MAX_METADATA_JSON_BYTES) {
                throw badRequest("invalid_deliverable_metadata",
                        "metadata exceeds the " + MAX_METADATA_JSON_BYTES
                                + " byte limit.");
            }
        } catch (JsonProcessingException error) {
            throw badRequest("invalid_deliverable_metadata",
                    "metadata could not be serialized.");
        }
        return validated;
    }

    private static String normalizeOptional(String value) {
        if (value == null) {
            return null;
        }
        String trimmed = value.trim();
        return trimmed.isEmpty() ? null : trimmed;
    }

    private static String requireSafeText(String raw, String field,
            int maxLength, boolean allowNewlines) {
        if (StringUtils.isBlank(raw)) {
            throw badRequest("invalid_deliverable",
                    field + " is required and must not be blank.");
        }
        String trimmed = raw.trim();
        if (trimmed.length() > maxLength
                || containsControlChars(trimmed, allowNewlines)) {
            throw badRequest("invalid_deliverable",
                    field + " is invalid or exceeds " + maxLength + " characters.");
        }
        return trimmed;
    }

    private static String optionalSafeText(String raw, String field,
            int maxLength, boolean allowNewlines) {
        if (raw == null) {
            return null;
        }
        String trimmed = raw.trim();
        if (trimmed.isEmpty()) {
            return null;
        }
        if (trimmed.length() > maxLength
                || containsControlChars(trimmed, allowNewlines)) {
            throw badRequest("invalid_deliverable",
                    field + " is invalid or exceeds " + maxLength + " characters.");
        }
        return trimmed;
    }

    private static boolean containsControlChars(String value,
            boolean allowNewlines) {
        for (int index = 0; index < value.length(); index++) {
            char ch = value.charAt(index);
            if (ch == '\0' || ch == 0x7F) {
                return true;
            }
            if (ch < 0x20) {
                if (allowNewlines && (ch == '\n' || ch == '\r' || ch == '\t')) {
                    continue;
                }
                return true;
            }
        }
        return false;
    }

    private static ManagedAgentException badRequest(String code, String message) {
        return new ManagedAgentException(400, code, message);
    }

    public static String filterDigest(List<String> turnIds,
            boolean includeRemoved) {
        StringBuilder key = new StringBuilder();
        key.append(includeRemoved ? "1:" : "0:");
        if (turnIds != null) {
            for (String turnId : turnIds) {
                key.append(turnId).append('\0');
            }
        }
        return DigestUtils.sha256Hex(key.toString().getBytes(StandardCharsets.UTF_8));
    }
}
