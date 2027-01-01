package com.alibaba.qwen.code.daemon;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;

/** Caller-owned prompt admission request for a Hosted Harness session. */
public final class SubmitHarnessTurn {
    private static final long MAXIMUM_DEADLINE_MILLIS = Integer.MAX_VALUE;

    private final HarnessSessionRef session;
    private final String promptId;
    private final List<Map<String, Object>> promptContent;
    private final String payloadDigest;
    private final Object wirePromptContent;
    private final Long deadlineMillis;
    private final Map<String, Object> modelSelection;
    private final Map<String, Object> approvalSelection;
    private final Map<String, String> shellEnvironment;
    private final Map<String, Object> hostInstructionsRef;
    private final List<String> disabledSkills;
    private final String ingestTurnId;

    private SubmitHarnessTurn(Builder builder) {
        if (builder.session == null) {
            throw new IllegalStateException("session must be provided");
        }
        if (builder.promptContent.isEmpty()) {
            throw new IllegalStateException(
                    "at least one prompt content block is required");
        }
        this.session = builder.session;
        this.promptId = HostedHarnessClient.requireUuid(
                builder.promptId, "promptId");
        List<Map<String, Object>> content = new ArrayList<>();
        for (Map<String, Object> block : builder.promptContent) {
            content.add(JsonSupport.immutableObject(block));
        }
        this.promptContent = Collections.unmodifiableList(content);
        this.payloadDigest = HostedHarnessClient.requireDigest(
                builder.payloadDigest, "payloadDigest");
        if (!computePayloadDigest(this.promptContent).equals(this.payloadDigest)) {
            throw new IllegalArgumentException(
                    "payloadDigest does not match promptContent");
        }
        this.wirePromptContent = canonicalForDigest(this.promptContent);
        this.deadlineMillis = builder.deadlineMillis;
        this.modelSelection = builder.modelSelection;
        this.approvalSelection = builder.approvalSelection;
        this.shellEnvironment = builder.shellEnvironment;
        this.hostInstructionsRef = builder.hostInstructionsRef;
        this.disabledSkills = builder.disabledSkills;
        this.ingestTurnId = builder.ingestTurnId;
    }

    public static Builder builder() {
        return new Builder();
    }

    public static String computePayloadDigest(
            List<Map<String, Object>> promptContent) {
        if (promptContent == null || promptContent.isEmpty()) {
            throw new IllegalArgumentException(
                    "promptContent must not be empty");
        }
        // The hosted route recomputes this value by re-serializing the
        // parsed `prompt` member (JavaScript `JSON.stringify`
        // semantics: compact separators, literal non-ASCII) and hashing
        // those bytes, so the digest must cover exactly the canonical
        // form toJson() also emits. Iteration order is only
        // canonicalized recursively because fastjson2 does not sort
        // maps nested in a collection.
        return digestOver(canonicalForDigest(promptContent));
    }

    private static String digestOver(Object value) {
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            byte[] bytes = JsonSupport.encode(value)
                    .getBytes(StandardCharsets.UTF_8);
            byte[] hashed = digest.digest(bytes);
            StringBuilder result = new StringBuilder("sha256:");
            for (byte b : hashed) {
                result.append(String.format("%02x", b & 0xff));
            }
            return result.toString();
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException("SHA-256 is unavailable", e);
        }
    }

    private static Object canonicalForDigest(Object value) {
        if (value instanceof Map<?, ?>) {
            Map<String, Object> sorted = new TreeMap<>();
            for (Map.Entry<?, ?> entry : ((Map<?, ?>) value).entrySet()) {
                sorted.put(String.valueOf(entry.getKey()),
                        canonicalForDigest(entry.getValue()));
            }
            return sorted;
        }
        if (value instanceof List<?>) {
            List<?> source = (List<?>) value;
            List<Object> ordered = new ArrayList<>(source.size());
            for (Object item : source) {
                ordered.add(canonicalForDigest(item));
            }
            return ordered;
        }
        return value;
    }

    HarnessSessionRef getSession() {
        return session;
    }

    String getPromptId() {
        return promptId;
    }

    String getPayloadDigest() {
        return payloadDigest;
    }

    Map<String, Object> getModelSelection() { return modelSelection; }

    Map<String, Object> getApprovalSelection() { return approvalSelection; }

    Map<String, String> getShellEnvironment() { return shellEnvironment; }

    Map<String, Object> getHostInstructionsRef() { return hostInstructionsRef; }

    List<String> getDisabledSkills() { return disabledSkills; }

    List<Map<String, Object>> getPromptContent() { return promptContent; }

    Map<String, Object> toJson() {
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("prompt", wirePromptContent);
        result.put("promptId", promptId);
        result.put("payloadDigest", payloadDigest);
        if (deadlineMillis != null) {
            result.put("deadlineMs", deadlineMillis);
        }
        if (modelSelection != null) {
            result.put("modelSelection", modelSelection);
        }
        if (approvalSelection != null) {
            result.put("approvalSelection", approvalSelection);
        }
        if (shellEnvironment != null) {
            result.put("shellEnvironment", shellEnvironment);
        }
        if (hostInstructionsRef != null) {
            result.put("hostInstructionsRef", hostInstructionsRef);
        }
        if (disabledSkills != null) {
            result.put("disabledSkills", disabledSkills);
        }
        if (ingestTurnId != null) {
            result.put("eventDelivery", Map.of("mode", "ingest", "turnId", ingestTurnId));
        }
        return result;
    }

    public static final class Builder {
        private HarnessSessionRef session;
        private String promptId;
        private final List<Map<String, Object>> promptContent =
                new ArrayList<>();
        private String payloadDigest;
        private Long deadlineMillis;
        private Map<String, Object> modelSelection;
        private Map<String, Object> approvalSelection;
        private Map<String, String> shellEnvironment;
        private Map<String, Object> hostInstructionsRef;
        private List<String> disabledSkills;
        private String ingestTurnId;

        private Builder() {
        }

        /** Asks the Harness to push the admitted Turn's events to the Session Store. */
        public Builder eventIngest(String turnId) {
            if (turnId == null || turnId.isEmpty() || turnId.length() > 64) {
                throw new IllegalArgumentException("Invalid Hosted event ingest Turn");
            }
            this.ingestTurnId = turnId;
            return this;
        }

        public Builder session(HarnessSessionRef session) {
            this.session = session;
            return this;
        }

        public Builder promptId(String promptId) {
            this.promptId = promptId;
            return this;
        }

        public Builder addText(String text) {
            if (text == null || text.isEmpty()) {
                throw new IllegalArgumentException("text must not be empty");
            }
            Map<String, Object> block = new LinkedHashMap<>();
            block.put("type", "text");
            block.put("text", text);
            promptContent.add(block);
            return this;
        }

        public Builder addContent(Map<String, Object> block) {
            if (block == null || block.isEmpty()) {
                throw new IllegalArgumentException(
                        "content block must not be empty");
            }
            promptContent.add(JsonSupport.immutableObject(block));
            return this;
        }

        public Builder payloadDigest(String payloadDigest) {
            this.payloadDigest = payloadDigest;
            return this;
        }

        private static final List<String> VALID_REASONING_EFFORTS =
                List.of("low", "medium", "high", "xhigh", "max");
        private static final long MAX_SAFE_INTEGER = 9_007_199_254_740_991L;

        public Builder modelSelection(String modelId, long revision) {
            return modelSelection(modelId, revision, null);
        }

        public Builder modelSelection(String modelId, long revision, String reasoningEffort) {
            return modelSelection(modelId, revision, reasoningEffort, null, null, false);
        }

        public Builder modelSelection(
                String modelId,
                long revision,
                String reasoningEffort,
                Long contextWindowSize,
                List<String> reasoningEfforts,
                boolean hostCatalog) {
            return modelSelection(modelId, revision, reasoningEffort, contextWindowSize, reasoningEfforts,
                    hostCatalog, null);
        }

        /**
         * @param reasoning how the model's gateway turns thinking on and off, or null. A selection that has it
         *         also accepts the effort {@code none}, which turns thinking off. The Harness validates its content.
         */
        public Builder modelSelection(
                String modelId,
                long revision,
                String reasoningEffort,
                Long contextWindowSize,
                List<String> reasoningEfforts,
                boolean hostCatalog,
                Map<String, Object> reasoning) {
            if (modelId == null || modelId.isBlank()
                    || modelId.getBytes(StandardCharsets.UTF_8).length > 512
                    || modelId.chars().anyMatch(Character::isISOControl)
                    || revision < 1 || revision > MAX_SAFE_INTEGER
                    || (contextWindowSize != null
                            && (contextWindowSize < 1L || contextWindowSize > MAX_SAFE_INTEGER))) {
                throw new IllegalArgumentException("Invalid Hosted model selection");
            }
            List<String> normalizedEfforts = null;
            if (reasoningEfforts != null && !reasoningEfforts.isEmpty()) {
                Set<String> seen = new HashSet<>();
                List<String> copy = new ArrayList<>(reasoningEfforts.size());
                for (String tier : reasoningEfforts) {
                    if (tier == null || !VALID_REASONING_EFFORTS.contains(tier) || !seen.add(tier)) {
                        throw new IllegalArgumentException("Invalid Hosted model selection");
                    }
                    copy.add(tier);
                }
                normalizedEfforts = Collections.unmodifiableList(copy);
            }
            if (reasoningEffort != null
                    && !supportsEffort(reasoningEffort, reasoning, normalizedEfforts, hostCatalog)) {
                throw new IllegalArgumentException("Invalid Hosted model selection");
            }
            Map<String, Object> fields = new LinkedHashMap<>();
            fields.put("modelId", modelId);
            fields.put("revision", revision);
            if (reasoningEffort != null) {
                fields.put("reasoningEffort", reasoningEffort);
            }
            if (contextWindowSize != null) {
                fields.put("contextWindowSize", contextWindowSize);
            }
            if (normalizedEfforts != null) {
                fields.put("reasoningEfforts", normalizedEfforts);
            }
            if (hostCatalog) {
                fields.put("hostCatalog", true);
            }
            if (reasoning != null) {
                fields.put("reasoning", JsonSupport.immutableObject(reasoning));
            }
            modelSelection = Collections.unmodifiableMap(fields);
            return this;
        }

        private static boolean supportsEffort(String effort, Map<String, Object> reasoning,
                List<String> efforts, boolean hostCatalog) {
            if (reasoning != null && "none".equals(effort)) {
                return !Boolean.FALSE.equals(reasoning.get("canDisable"));
            }
            if (!VALID_REASONING_EFFORTS.contains(effort)) {
                return false;
            }
            if (reasoning != null) {
                return reasoning.get("efforts") instanceof List
                        && ((List<?>) reasoning.get("efforts")).contains(effort);
            }
            return efforts == null ? !hostCatalog : efforts.contains(effort);
        }

        public Builder approvalSelection(String mode, long revision) {
            return approvalSelection(mode, revision, false);
        }

        public Builder approvalSelection(String mode, long revision, boolean planMode) {
            return approvalSelection(mode, revision, planMode, null);
        }

        public Builder approvalSelection(String mode, long revision, boolean planMode, Map<String, ? extends List<String>> permissionRules) {
            if (mode == null || !List.of("default", "auto", "auto-edit", "yolo").contains(mode)
                    || revision < 0 || revision > 9_007_199_254_740_991L || (planMode || "auto".equals(mode)) && revision == 0) {
                throw new IllegalArgumentException("Invalid Hosted approval selection");
            }
            Map<String, Object> fields = new LinkedHashMap<>(Map.of("mode", mode, "revision", revision));
            if (planMode) {
                fields.put("planMode", true);
            }
            var rules = HostedPermissionRules.nonEmpty(HostedPermissionRules.copyOf(permissionRules));
            if (rules != null) {
                if (revision == 0) {
                    throw new IllegalArgumentException("Permission rules require a selected approval revision");
                }
                fields.put("permissionRules", rules);
            }
            approvalSelection = Collections.unmodifiableMap(fields);
            return this;
        }

        /**
         * The Turn's environment for Shell children: a string sets a variable,
         * a null value removes it. Null sends no environment.
         */
        public Builder shellEnvironment(Map<String, String> environment) {
            shellEnvironment = environment == null ? null
                    : Collections.unmodifiableMap(new TreeMap<>(environment));
            return this;
        }

        /** The Session resource with the host's instructions for this Turn; null sends none. */
        public Builder hostInstructionsRef(Map<String, Object> value) {
            hostInstructionsRef = value == null ? null : Map.copyOf(value);
            return this;
        }

        /** The names of the Skills that this Turn may not use; null sends none. */
        public Builder disabledSkills(List<String> value) {
            disabledSkills = value == null ? null : List.copyOf(value);
            return this;
        }

        public Builder deadline(Duration deadline) {
            if (deadline == null || deadline.isZero()
                    || deadline.isNegative()) {
                throw new IllegalArgumentException(
                        "deadline must be positive");
            }
            long millis;
            try {
                millis = deadline.toMillis();
            } catch (ArithmeticException e) {
                throw new IllegalArgumentException(
                        "deadline is outside the millisecond range", e);
            }
            if (millis <= 0 || millis > MAXIMUM_DEADLINE_MILLIS) {
                throw new IllegalArgumentException(
                        "deadline must be between 1 and 2147483647 milliseconds");
            }
            this.deadlineMillis = millis;
            return this;
        }

        public SubmitHarnessTurn build() {
            return new SubmitHarnessTurn(this);
        }
    }
}
