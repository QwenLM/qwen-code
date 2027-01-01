package com.alibaba.qwen.code.managedagent.contracts.persistence;

import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

import java.nio.charset.StandardCharsets;

import static org.assertj.core.api.Assertions.assertThatCode;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class ManagedHostedRecoveryRecordsTest {
    private final ObjectMapper json = new ObjectMapper();

    @ParameterizedTest
    @ValueSource(strings = {"context_search", "context_remember", "context_get", "context_forget"})
    void acceptsMemoryContinuationWithoutRuntimeAndRejectsOtherTools(String tool) {
        var resources = new java.util.HashMap<String, ManagedSessionStoreModels.StoredResource>();
        for (var entry : java.util.Map.of("definition", "managed-definition", "root", "managed-root",
                "assistant", "managed-message", "input", "managed-tool-input", "tool", "managed-tool-definition").entrySet()) {
            resources.put(entry.getKey(), stored(entry.getKey(), entry.getValue(), json.createObjectNode()));
        }
        ObjectNode body = json.createObjectNode().put("v", 1).put("promptId", "prompt").putNull("runtime")
                .put("batchId", "batch").put("model", "fixture").put("round", 0)
                .put("stage", "final").put("approvalOrdinal", 0).putNull("actionId");
        body.putObject("sessionKey").put("tenantId", "tenant").put("workspaceId", "workspace").put("sessionId", "session");
        body.putObject("sourceActivation").put("activationId", "activation").put("epoch", 1);
        body.set("definitionRef", reference(resources.get("definition")));
        body.set("rootSnapshotRef", reference(resources.get("root")));
        body.set("assistantRef", reference(resources.get("assistant")));
        ObjectNode call = body.putArray("calls").addObject().put("runtimeCallId", "call")
                .put("requestDigest", "a".repeat(64)).put("argsDigest", "sha256:" + "a".repeat(64))
                .put("prepareKey", "prompt:call").put("partIndex", 0).putNull("refusal").putNull("actionId");
        call.putObject("call").put("name", tool).put("callId", "call").putObject("args");
        call.putObject("prepareReference").put("sessionId", "prompt").put("promptId", "prompt")
                .put("callId", "call").put("argsDigest", "a".repeat(64));
        call.set("inputRef", reference(resources.get("input")));
        call.set("definitionRef", reference(resources.get("tool")));
        org.assertj.core.api.ThrowableAssert.ThrowingCallable validate = () ->
                ManagedHostedRecoveryRecords.validateResource(stored("continuation", "hosted-approval-continuation", body),
                        "tenant", "workspace", "session", resources::get);
        assertThatCode(validate).doesNotThrowAnyException();
        call.put("prepareKey", "foreign:call");
        assertThatThrownBy(validate).hasMessageContaining("correlation");
        call.put("prepareKey", "prompt:call");
        ((ObjectNode) call.get("call")).put("name", "run_shell_command");
        assertThatThrownBy(validate).hasMessageContaining("another tool");
        ((ObjectNode) call.get("call")).put("name", tool);
        body.remove("runtime");
        assertThatThrownBy(validate).hasMessageContaining("exactly");
    }

    @Test
    void rejectsHookResultsInMemoryOnlyContinuation() {
        ObjectNode body = nativeContinuation("context_search")
                .putNull("runtime").put("stage", "final").putNull("actionId");
        ObjectNode call = (ObjectNode) body.path("calls").get(0);
        call.putNull("actionId");
        ObjectNode memoryCall = (ObjectNode) call.get("call");
        memoryCall.remove("prompt_id");
        memoryCall.putObject("args");
        assertThatCode(() -> validateNativeContinuation(body)).doesNotThrowAnyException();

        call.putArray("hookResults").addObject()
                .put("event", "PreToolUse").put("resultDigest", "b".repeat(64));
        assertThatThrownBy(() -> validateNativeContinuation(body))
                .hasMessage("Memory continuation cannot name Runtime work.");
    }

    private ObjectNode cleanup() {
        ObjectNode body = json.createObjectNode().put("v", 1).put("promptId", "prompt")
                .put("runtimeSessionId", "prompt").put("bindingId", "binding")
                .put("generation", "1").put("workspaceGeneration", "1").put("fileHistoryTurnId", "prompt");
        body.putObject("sessionKey").put("tenantId", "tenant").put("workspaceId", "workspace").put("sessionId", "session");
        return body;
    }

    private void validate(String kind, ObjectNode body) {
        byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
        ManagedHostedRecoveryRecords.validateResource(new ManagedSessionStoreModels.StoredResource(
                "resource", kind, 1, bytes.length, "a".repeat(64), bytes), "tenant", "workspace", "session",
                id -> { throw new AssertionError("No nested resource belongs to this cleanup descriptor"); });
    }

    @Test
    void requiresCompleteClosedRecoveryEnvelopes() {
        for (String kind : ManagedHostedRecoveryRecords.KINDS) {
            ObjectNode incomplete = cleanup();
            incomplete.remove("bindingId");
            assertThatThrownBy(() -> validate(kind, incomplete)).isInstanceOf(RuntimeException.class);
        }
        ObjectNode extra = cleanup().put("unexpected", true);
        assertThatThrownBy(() -> validate("hosted-turn-cleanup", extra)).isInstanceOf(RuntimeException.class);
        assertThatCode(() -> validate("hosted-turn-cleanup", cleanup())).doesNotThrowAnyException();
    }

    @Test
    void rejectsCoercedVersionsForeignScopesAndWrongOwners() {
        assertThatThrownBy(() -> validate("hosted-turn-cleanup", cleanup().put("v", "1"))).isInstanceOf(RuntimeException.class);
        assertThatThrownBy(() -> validate("hosted-turn-cleanup", cleanup().put("v", 1.5))).isInstanceOf(RuntimeException.class);
        ObjectNode foreign = cleanup();
        ((ObjectNode) foreign.get("sessionKey")).put("sessionId", "foreign");
        assertThatThrownBy(() -> validate("hosted-turn-cleanup", foreign)).isInstanceOf(RuntimeException.class);
        assertThatThrownBy(() -> validate("hosted-turn-cleanup", cleanup().put("runtimeSessionId", "other"))).isInstanceOf(RuntimeException.class);
        assertThatThrownBy(() -> validate("hosted-turn-cleanup", cleanup().put("generation", "9223372036854775808"))).isInstanceOf(RuntimeException.class);
    }

    @Test
    void validatesTypedReferencesBeforeResolvingThem() {
        var partial = json.createObjectNode().put("resourceId", "missing").put("kind", "hosted-model-request");
        assertThatThrownBy(() -> ManagedHostedRecoveryRecords.reference(partial, "hosted-model-request", "tenant", "workspace", "session",
                id -> {
                    throw new AssertionError("Malformed ref reached storage");
                })).isInstanceOf(RuntimeException.class);
        var ref = partial.put("schemaVersion", 2).put("byteLength", 2).put("digest", "a".repeat(64));
        assertThatThrownBy(() -> ManagedHostedRecoveryRecords.reference(ref, "hosted-model-request", "tenant", "workspace", "session",
                id -> {
                    throw new AssertionError("Unsupported ref reached storage");
                })).isInstanceOf(RuntimeException.class);
    }

    @Test
    void acceptsCanonicalWakeRuntimeOwner() {
        String prompt = "monitor:wake:run";
        ObjectNode body = cleanup().put("promptId", prompt).put("fileHistoryTurnId", prompt)
                .put("runtimeSessionId", "wake-" + ToolPublicationContract.sha256(prompt.getBytes(StandardCharsets.UTF_8)));
        assertThatCode(() -> validate("hosted-turn-cleanup", body)).doesNotThrowAnyException();
        assertThatThrownBy(() -> validate("hosted-turn-cleanup", body.put("runtimeSessionId", prompt)))
                .isInstanceOf(RuntimeException.class);
    }

    @Test
    void acceptsLegacyQuestionsAndLocalQuestionProviderPins() {
        ObjectNode body = nativeContinuation("ask_user_question");
        assertThatCode(() -> validateNativeContinuation(body)).doesNotThrowAnyException();
        ((ObjectNode) body.get("runtime")).put("provisionerKind", "local-process");
        assertThatCode(() -> validateNativeContinuation(body)).doesNotThrowAnyException();
        assertThatCode(() -> validateNativeContinuation(nativeContinuation("read_file"))).doesNotThrowAnyException();
    }

    @ParameterizedTest
    @ValueSource(strings = {"extensions-components-", "mcp-"})
    void acceptsDurableRuntimeOwnersWithHookResults(String prefix) {
        ObjectNode body = nativeContinuation("read_file");
        setNativeRuntimeOwner(body, prefix + "a".repeat(64));
        ObjectNode call = (ObjectNode) body.path("calls").get(0);
        var results = call.putArray("hookResults");
        results.addObject().put("event", "PreToolUse").put("resultDigest", "b".repeat(64));
        results.addObject().put("event", "PermissionRequest").put("resultDigest", "c".repeat(64));
        assertThatCode(() -> validateNativeContinuation(body)).doesNotThrowAnyException();

        results.add(results.get(0).deepCopy());
        assertThatThrownBy(() -> validateNativeContinuation(body)).hasMessageContaining("Hook result order");
        results.remove(2);
        ((ObjectNode) results.get(0)).put("resultDigest", "invalid");
        assertThatThrownBy(() -> validateNativeContinuation(body)).hasMessageContaining("Hook result digest");
        ((ObjectNode) results.get(0)).put("resultDigest", "b".repeat(64));
        ((com.fasterxml.jackson.databind.node.ArrayNode) body.get("calls"))
                .add(nativeContinuation("read_file").path("calls").get(0));
        assertThatThrownBy(() -> validateNativeContinuation(body)).hasMessageContaining("Hook results");
    }

    @Test
    void enforcesDurableNativeOwnerAndPrepareCorrelation() {
        ObjectNode body = nativeContinuation("mcp_" + "a".repeat(32));
        String owner = "mcp-" + "1".repeat(64);
        setNativeRuntimeOwner(body, owner);
        assertThatCode(() -> validateNativeContinuation(body)).doesNotThrowAnyException();
        ObjectNode call = (ObjectNode) body.path("calls").get(0);
        call.put("prepareKey", "different:call");
        assertThatThrownBy(() -> validateNativeContinuation(body)).hasMessageContaining("Runtime correlation");
        setNativeRuntimeOwner(body, "mcp-not-a-durable-id");
        assertThatThrownBy(() -> validateNativeContinuation(body)).hasMessageContaining("Runtime owner");

        ObjectNode activationScoped = nativeContinuation("read_file");
        ((ObjectNode) activationScoped.path("calls").get(0)).putArray("hookResults");
        assertThatThrownBy(() -> validateNativeContinuation(activationScoped)).hasMessageContaining("Runtime owner");

        ObjectNode question = nativeContinuation("ask_user_question");
        setNativeRuntimeOwner(question, owner);
        ((ObjectNode) question.get("runtime")).put("provisionerKind", "local-process");
        assertThatThrownBy(() -> validateNativeContinuation(question)).hasMessageContaining("Runtime owner");
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void validatesVersionZeroShellIdentityAgainstPinnedDefinition(boolean publicationLane) {
        String publicationId = "01234567-89ab-cdef-0123-456789abcdef";
        ObjectNode body = nativeContinuation("run_shell_command");
        ObjectNode definition = json.createObjectNode().put("toolProfile", "hosted-workspace-shell/1");
        ObjectNode call = (ObjectNode) body.path("calls").get(0);
        if (publicationLane) {
            definition.put("captureBytes", 1024);
            call.put("publicationId", publicationId);
        } else {
            call.putNull("publicationId");
        }
        assertThatCode(() -> validateNativeContinuation(body, definition)).doesNotThrowAnyException();

        if (publicationLane) {
            call.putNull("publicationId");
        } else {
            call.put("publicationId", publicationId);
        }
        assertThatThrownBy(() -> validateNativeContinuation(body, definition)).hasMessageContaining("publication identity");
        call.remove("publicationId");
        assertThatThrownBy(() -> validateNativeContinuation(body, definition)).hasMessageContaining("publication identity");
    }

    @ParameterizedTest
    @ValueSource(strings = {"approval", "final"})
    void validatesConfinedNativeShellWithoutPublicationIdentity(String stage) {
        ObjectNode body = nativeContinuation("run_shell_command").put("stage", stage);
        ObjectNode definition = json.createObjectNode()
                .put("toolProfile", WorkspaceToolProfiles.CONFINED_SHELL)
                .put("foregroundOnly", true);
        ObjectNode call = (ObjectNode) body.path("calls").get(0);
        assertThatCode(() -> validateNativeContinuation(body, definition)).doesNotThrowAnyException();

        call.putNull("publicationId");
        assertThatThrownBy(() -> validateNativeContinuation(body, definition))
                .hasMessageContaining("publication identity");
        call.remove("publicationId");

        definition.put("captureBytes", 1024);
        assertThatThrownBy(() -> validateNativeContinuation(body, definition))
                .hasMessageContaining("confined Shell definition");
        definition.remove("captureBytes");

        definition.put("foregroundOnly", false);
        assertThatThrownBy(() -> validateNativeContinuation(body, definition))
                .hasMessageContaining("confined Shell definition");
    }

    @Test
    void requiresPublicShellProfileAndToolForPublicationIdentity() {
        ObjectNode definition = json.createObjectNode().put("toolProfile", "hosted-workspace-files/1");
        ObjectNode body = nativeContinuation("run_shell_command");
        ObjectNode call = (ObjectNode) body.path("calls").get(0);
        call.putNull("publicationId");
        assertThatThrownBy(() -> validateNativeContinuation(body, definition)).hasMessageContaining("public Shell profile");

        definition.put("toolProfile", "hosted-workspace-shell/1");
        ((ObjectNode) call.get("call")).put("name", "read_file");
        assertThatThrownBy(() -> validateNativeContinuation(body, definition)).hasMessageContaining("publication identity");
    }

    @ParameterizedTest
    @ValueSource(strings = {"ssh-process", "external-workspace", "static", "", "local-process-extra"})
    void rejectsUnsupportedNativeQuestionProviders(String provider) {
        ObjectNode body = nativeContinuation("ask_user_question");
        ((ObjectNode) body.get("runtime")).put("provisionerKind", provider);
        assertThatThrownBy(() -> validateNativeContinuation(body)).isInstanceOf(RuntimeException.class);
    }

    @Test
    void requiresProviderPinsToNameOnlyOneNativeQuestion() {
        ObjectNode invalidType = nativeContinuation("ask_user_question");
        ObjectNode runtime = (ObjectNode) invalidType.get("runtime");
        runtime.putNull("provisionerKind");
        assertThatThrownBy(() -> validateNativeContinuation(invalidType)).isInstanceOf(RuntimeException.class);
        runtime.put("provisionerKind", true);
        assertThatThrownBy(() -> validateNativeContinuation(invalidType)).isInstanceOf(RuntimeException.class);
        runtime.put("provisionerKind", "local-process").put("unexpected", true);
        assertThatThrownBy(() -> validateNativeContinuation(invalidType)).isInstanceOf(RuntimeException.class);

        ObjectNode ordinary = nativeContinuation("read_file");
        ((ObjectNode) ordinary.get("runtime")).put("provisionerKind", "local-process");
        assertThatThrownBy(() -> validateNativeContinuation(ordinary)).isInstanceOf(RuntimeException.class)
                .hasMessageContaining("Native Runtime provider pin requires a single question.");

        ObjectNode mixed = nativeContinuation("ask_user_question");
        ((ObjectNode) mixed.get("runtime")).put("provisionerKind", "local-process");
        ((com.fasterxml.jackson.databind.node.ArrayNode) mixed.get("calls"))
                .add(nativeContinuation("read_file").get("calls").get(0));
        assertThatThrownBy(() -> validateNativeContinuation(mixed)).isInstanceOf(RuntimeException.class)
                .hasMessageContaining("Native Runtime provider pin requires a single question.");

        ObjectNode command = nativeContinuation("ask_user_question");
        ((ObjectNode) command.get("runtime")).put("provisionerKind", "local-process");
        command.putObject("commandStep").put("toolStageId", "stage").put("toolName", "shell")
                .put("configRevision", 1).set("inputRef", reference(stored("command", "managed-extension-command-input", json.createObjectNode())));
        assertThatThrownBy(() -> validateNativeContinuation(command)).isInstanceOf(RuntimeException.class)
                .hasMessageContaining("Native Runtime provider pin requires a single question.");
    }

    private ObjectNode nativeContinuation(String toolName) {
        ObjectNode body = json.createObjectNode().put("v", 1).put("promptId", "prompt")
                .put("batchId", "batch").put("model", "model").put("round", 0).put("stage", "approval")
                .put("approvalOrdinal", 0).put("actionId", "action");
        body.set("sessionKey", cleanup().get("sessionKey"));
        body.putObject("sourceActivation").put("activationId", "activation").put("epoch", 1);
        body.putObject("runtime").put("runtimeSessionId", "prompt").put("bindingId", "binding")
                .put("generation", "1").put("workspaceGeneration", "1");
        body.set("definitionRef", reference(stored("definition", "managed-definition", json.createObjectNode())));
        body.set("rootSnapshotRef", reference(stored("root", "managed-root", json.createObjectNode())));
        body.set("assistantRef", reference(stored("assistant", "managed-message", json.createObjectNode())));
        ObjectNode call = body.putArray("calls").addObject().put("runtimeCallId", "call")
                .put("requestDigest", "sha256:" + "a".repeat(64)).put("argsDigest", "sha256:" + "b".repeat(64))
                .put("prepareKey", "prompt:call").put("partIndex", 0).putNull("refusal").put("actionId", "action");
        call.putObject("call").put("name", toolName).put("callId", "call").put("prompt_id", "prompt");
        call.putObject("prepareReference").put("sessionId", "prompt").put("promptId", "prompt")
                .put("callId", "call").put("argsDigest", "sha256:" + "a".repeat(64));
        call.set("inputRef", reference(stored("input", "managed-tool-input", json.createObjectNode())));
        call.set("definitionRef", reference(stored("tool", "managed-tool-definition", json.createObjectNode())));
        return body;
    }

    private static void setNativeRuntimeOwner(ObjectNode body, String runtimeSessionId) {
        ((ObjectNode) body.get("runtime")).put("runtimeSessionId", runtimeSessionId);
        ObjectNode call = (ObjectNode) body.path("calls").get(0);
        call.put("prepareKey", runtimeSessionId + ":" + call.path("runtimeCallId").asText());
        ((ObjectNode) call.get("prepareReference")).put("sessionId", runtimeSessionId);
    }

    private void validateNativeContinuation(ObjectNode body) {
        validateNativeContinuation(body, json.createObjectNode());
    }

    private void validateNativeContinuation(ObjectNode body, ObjectNode pinnedDefinition) {
        var definition = stored("definition", "managed-definition", pinnedDefinition);
        body.set("definitionRef", reference(definition));
        var kinds = java.util.Map.of("definition", "managed-definition", "root", "managed-root",
                "assistant", "managed-message", "input", "managed-tool-input", "tool", "managed-tool-definition");
        ManagedHostedRecoveryRecords.validateResource(stored("continuation", "hosted-approval-continuation", body),
                "tenant", "workspace", "session",
                id -> id.equals("definition") ? definition : stored(id, kinds.get(id), json.createObjectNode()));
    }

    @ParameterizedTest
    @ValueSource(ints = {3, 4})
    void sharesClosureMemoAcrossRootsAndStillRejectsConflictingMetadata(int version) {
        byte[] bytes = "{}".getBytes(StandardCharsets.UTF_8);
        var nested = new ManagedSessionStoreModels.StoredResource("shared", "managed-definition", 1,
                bytes.length, "a".repeat(64), bytes);
        var ref = json.createObjectNode().put("resourceId", "shared").put("kind", nested.kind())
                .put("schemaVersion", 1).put("byteLength", bytes.length).put("digest", nested.digest());
        var seen = new java.util.HashMap<String, com.fasterxml.jackson.databind.JsonNode>();
        var reads = new java.util.concurrent.atomic.AtomicInteger();
        java.util.function.Function<String, ManagedSessionStoreModels.StoredResource> reader = id -> {
            reads.incrementAndGet();
            return nested;
        };
        for (int i = 0; i < 12; i++) {
            ObjectNode rootBody = json.createObjectNode().put("v", version);
            rootBody.set("definitionRef", ref);
            rootBody.set("continuationRef", ref);
            byte[] root = rootBody.toString().getBytes(StandardCharsets.UTF_8);
            ManagedHostedRecoveryRecords.validateResource(new ManagedSessionStoreModels.StoredResource(
                    "root-" + i, "managed-action-options", 1, root.length, "b".repeat(64), root),
                    "tenant", "workspace", "session", reader, seen);
        }
        org.assertj.core.api.Assertions.assertThat(reads.get()).isEqualTo(1);
        assertThatThrownBy(() -> ManagedHostedRecoveryRecords.reference(ref.deepCopy().put("digest", "c".repeat(64)),
                "managed-definition", "tenant", "workspace", "session", reader, seen))
                .isInstanceOf(RuntimeException.class);
        org.assertj.core.api.Assertions.assertThat(reads.get()).isEqualTo(1);
    }

    @Test
    void validatesAgentSkillReferencesInsideTheManagedDefinitionClosure() {
        byte[] bytes = "[{\"name\":\"review\",\"description\":\"Review\",\"body\":\"Read the diff.\"}]"
                .getBytes(StandardCharsets.UTF_8);
        var skills = new ManagedSessionStoreModels.StoredResource("skills", "managed-agent-skills", 1,
                bytes.length, ToolPublicationContract.sha256(bytes), bytes);
        ObjectNode agent = json.createObjectNode();
        agent.set("skillsRef", reference(skills));
        ObjectNode body = json.createObjectNode();
        body.set("agentDefinition", agent);
        var definition = stored("definition", "managed-definition", body);
        var ref = reference(definition);
        java.util.function.Function<String, ManagedSessionStoreModels.StoredResource> reader = id -> {
            if (id.equals(definition.resourceId())) {
                return definition;
            }
            if (id.equals(skills.resourceId())) {
                return skills;
            }
            throw new IllegalStateException("Missing nested resource");
        };
        assertThatCode(() -> ManagedHostedRecoveryRecords.reference(ref, "managed-definition",
                "tenant", "workspace", "session", reader)).doesNotThrowAnyException();
        assertThatThrownBy(() -> ManagedHostedRecoveryRecords.reference(ref, "managed-definition",
                "tenant", "workspace", "session", id -> {
                    if (id.equals(definition.resourceId())) {
                        return definition;
                    }
                    throw new IllegalStateException("Missing skills");
                })).hasMessageContaining("Missing skills");
        assertThatThrownBy(() -> ManagedHostedRecoveryRecords.reference(ref, "managed-definition",
                "tenant", "workspace", "session", id -> id.equals(definition.resourceId()) ? definition
                        : new ManagedSessionStoreModels.StoredResource("skills", skills.kind(), 1,
                                skills.byteLength(), "0".repeat(64), bytes)))
                .hasMessageContaining("Hosted nested resource conflicts");
    }

    @Test
    void acceptsDigestCleanupIdentityForTheMaximumStablePrompt() {
        String prompt = "a".repeat(512);
        String original = "hosted-cleanup:" + prompt + ":" + prompt;
        String cleanupId = "hosted-cleanup:" + ToolPublicationContract.sha256(original.getBytes(StandardCharsets.UTF_8));
        ObjectNode body = cleanup().put("promptId", prompt).put("runtimeSessionId", prompt).put("fileHistoryTurnId", prompt);
        var resource = stored("cleanup", "hosted-turn-cleanup", body);
        ObjectNode payload = json.createObjectNode().put("cleanupId", cleanupId).put("state", "owed");
        payload.set("descriptorRef", reference(resource));
        for (String state : java.util.List.of("owed", "confirmed")) {
            payload.put("state", state);
            assertThatCode(() -> ManagedHostedRecoveryRecords.validateEvent("hosted.cleanup", payload,
                    "tenant", "workspace", "session", id -> resource)).doesNotThrowAnyException();
        }
        payload.put("cleanupId", original);
        assertThatThrownBy(() -> ManagedHostedRecoveryRecords.validateEvent("hosted.cleanup", payload,
                "tenant", "workspace", "session", id -> resource)).hasMessageContaining("512 UTF-8 bytes");
    }

    @Test
    void acceptsLegacyAndBooleanPreparedRetryPolicies() {
        ObjectNode legacy = modelRequest();
        assertThatCode(() -> validateModel(legacy)).doesNotThrowAnyException();
        for (boolean allow : new boolean[] {true, false}) {
            ObjectNode body = modelRequest();
            ((ObjectNode) body.get("prepared")).put("allowPersistentRetry", allow);
            assertThatCode(() -> validateModel(body)).doesNotThrowAnyException();
        }
    }

    @ParameterizedTest
    @ValueSource(ints = {0, 1, 2, 3, 4, 5})
    void acceptsOptionalPreparedContextBoundaries(int prefixLength) {
        for (boolean allow : new boolean[] {true, false}) {
            ObjectNode body = modelRequest();
            ObjectNode prepared = (ObjectNode) body.get("prepared");
            prepared.put("allowPersistentRetry", allow).put("contextPrefixLength", prefixLength);
            for (int i = 0; i < prefixLength; i++) {
                prepared.withArray("history").addObject().put("role", "user").putArray("parts");
            }
            assertThatCode(() -> validateModel(body)).doesNotThrowAnyException();
            prepared.put("unexpected", true);
            assertThatThrownBy(() -> validateModel(body)).hasMessageContaining("exactly");
        }
    }

    @Test
    void rejectsInvalidPreparedContextBoundaries() {
        for (var value : java.util.List.of(json.getNodeFactory().numberNode(-1),
                json.getNodeFactory().numberNode(6), json.getNodeFactory().numberNode(0.5),
                json.getNodeFactory().textNode("0"), json.getNodeFactory().booleanNode(false),
                json.getNodeFactory().nullNode(), json.createObjectNode(), json.createArrayNode())) {
            ObjectNode body = modelRequest();
            ((ObjectNode) body.get("prepared")).set("contextPrefixLength", value);
            assertThatThrownBy(() -> validateModel(body)).hasMessageContaining("contextPrefixLength");
        }
        ObjectNode shortHistory = modelRequest();
        ((ObjectNode) shortHistory.get("prepared")).put("contextPrefixLength", 1);
        assertThatThrownBy(() -> validateModel(shortHistory)).hasMessageContaining("contextPrefixLength");
    }

    @ParameterizedTest
    @ValueSource(longs = {0, 15, 16, 20, ManagedSessionStoreModels.MAX_SAFE_COUNTER})
    void acceptsNonnegativeSafeModelRoundCounters(long round) {
        assertThatCode(() -> validateModel(modelRequest().put("round", round))).doesNotThrowAnyException();
    }

    @Test
    void rejectsInvalidModelRoundCounters() {
        for (var value : java.util.List.of(json.getNodeFactory().numberNode(-1),
                json.getNodeFactory().numberNode(1.5), json.getNodeFactory().textNode("16"),
                json.getNodeFactory().numberNode(ManagedSessionStoreModels.MAX_SAFE_COUNTER + 1))) {
            ObjectNode body = modelRequest();
            body.set("round", value);
            assertThatThrownBy(() -> validateModel(body)).hasMessageContaining("round");
        }
    }

    @Test
    void rejectsInvalidPreparedRetryTypesAndUnknownFields() {
        for (var value : java.util.List.of(json.getNodeFactory().nullNode(), json.getNodeFactory().textNode("true"),
                json.getNodeFactory().numberNode(1), json.createObjectNode(), json.createArrayNode())) {
            ObjectNode body = modelRequest();
            ((ObjectNode) body.get("prepared")).set("allowPersistentRetry", value);
            assertThatThrownBy(() -> validateModel(body)).hasMessageContaining("retry policy");
        }
        ObjectNode legacyExtra = modelRequest();
        ((ObjectNode) legacyExtra.get("prepared")).put("unexpected", true);
        assertThatThrownBy(() -> validateModel(legacyExtra)).hasMessageContaining("exactly");
        ObjectNode currentExtra = modelRequest();
        ((ObjectNode) currentExtra.get("prepared")).put("allowPersistentRetry", true).put("unexpected", true);
        assertThatThrownBy(() -> validateModel(currentExtra)).hasMessageContaining("exactly");
    }

    @Test
    void closesOverChunkedHookInputPartsThroughHookPlan() {
        byte[] inputBytes = ("{\"tool_name\":\"skill\",\"tool_response\":{\"output\":\""
                + "中文Skill正文".repeat(6_000) + "\"}}").getBytes(StandardCharsets.UTF_8);
        var part1 = storedBytes("input-part-1", "managed-hook-input-part",
                java.util.Arrays.copyOfRange(inputBytes, 0, 60 * 1024));
        var part2 = storedBytes("input-part-2", "managed-hook-input-part",
                java.util.Arrays.copyOfRange(inputBytes, 60 * 1024, inputBytes.length));
        ObjectNode manifestBody = json.createObjectNode();
        manifestBody.putArray("parts").add(reference(part1)).add(reference(part2));
        var manifest = stored("input-chunks", "managed-hook-input-chunks", manifestBody);
        ObjectNode planBody = json.createObjectNode();
        planBody.set("inputRef", reference(manifest));
        var plan = stored("plan", "managed-hook-plan", planBody);
        var resources = new java.util.HashMap<String, ManagedSessionStoreModels.StoredResource>();
        resources.put("plan", plan);
        resources.put("input-chunks", manifest);
        resources.put("input-part-1", part1);
        resources.put("input-part-2", part2);
        assertThatCode(() -> ManagedHostedRecoveryRecords.reference(reference(plan), "managed-hook-plan",
                "tenant", "workspace", "session", resources::get)).doesNotThrowAnyException();
        resources.remove("input-part-2");
        assertThatThrownBy(() -> ManagedHostedRecoveryRecords.reference(reference(plan), "managed-hook-plan",
                "tenant", "workspace", "session", resources::get)).isInstanceOf(RuntimeException.class);
    }

    @Test
    void acceptsRequestSavedAsMessageIdsAndHistoryIndexes() {
        ObjectNode body = modelRequest();
        ObjectNode prepared = (ObjectNode) body.get("prepared");
        ArrayNode history = prepared.putArray("history");
        history.addArray().add("first-message").add("second-message");
        history.addObject().put("role", "user").putArray("parts");
        ((ObjectNode) prepared.get("request")).putArray("contents").add(0).add(1);
        prepared.put("contextPrefixLength", 2);
        assertThatCode(() -> validateModel(body)).doesNotThrowAnyException();
    }

    private ObjectNode modelRequest() {
        ObjectNode body = json.createObjectNode().put("v", 1).put("promptId", "prompt")
                .put("sourceBootId", "boot").put("sourceEventEpoch", "epoch").put("messageId", "message")
                .put("round", 0).put("throughSequence", 1).put("pendingToolResults", false).putNull("workspaceContext");
        body.putObject("sessionKey").put("tenantId", "tenant").put("workspaceId", "workspace").put("sessionId", "session");
        body.set("definitionRef", reference(stored("definition", "managed-definition", json.createObjectNode())));
        body.set("rootSnapshotRef", reference(stored("root", "managed-root", json.createObjectNode())));
        body.putObject("sourceActivation").put("activationId", "activation").put("epoch", 1);
        ObjectNode prepared = body.putObject("prepared").put("routeSelector", "openai:fixture")
                .put("providerPin", "a".repeat(64)).put("promptTokensForClamp", 0);
        ObjectNode request = prepared.putObject("request").put("model", "fixture");
        request.putArray("contents");
        request.putObject("config");
        prepared.putArray("history");
        prepared.putArray("completedToolCallIds");
        return body;
    }

    private void validateModel(ObjectNode body) {
        body.put("requestDigest", ToolPublicationContract.sha256(body.get("prepared").toString().getBytes(StandardCharsets.UTF_8)));
        var resources = java.util.Map.of(
                "definition", stored("definition", "managed-definition", json.createObjectNode()),
                "root", stored("root", "managed-root", json.createObjectNode()));
        ManagedHostedRecoveryRecords.validateResource(stored("request", "hosted-model-request", body),
                "tenant", "workspace", "session", resources::get);
    }

    private ManagedSessionStoreModels.StoredResource stored(String id, String kind, ObjectNode body) {
        return storedBytes(id, kind, body.toString().getBytes(StandardCharsets.UTF_8));
    }

    private ManagedSessionStoreModels.StoredResource storedBytes(String id, String kind, byte[] bytes) {
        return new ManagedSessionStoreModels.StoredResource(id, kind, 1, bytes.length, ToolPublicationContract.sha256(bytes), bytes);
    }

    private ObjectNode reference(ManagedSessionStoreModels.StoredResource resource) {
        return json.createObjectNode().put("resourceId", resource.resourceId()).put("kind", resource.kind())
                .put("schemaVersion", resource.schemaVersion()).put("byteLength", resource.byteLength()).put("digest", resource.digest());
    }
}
