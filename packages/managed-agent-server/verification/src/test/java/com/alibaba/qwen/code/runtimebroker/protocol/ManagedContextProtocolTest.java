package com.alibaba.qwen.code.runtimebroker.protocol;

import com.alibaba.qwen.code.runtimebroker.JsonCodec;
import com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.adapter.ManagedRuntimeAttestationConformanceTest;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.provisioning.local.LocalProcessRuntimeProvisioner;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;

import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertDoesNotThrow;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

public class ManagedContextProtocolTest {
    private static final ObjectMapper JSON = new ObjectMapper()
            .enable(DeserializationFeature.USE_BIG_DECIMAL_FOR_FLOATS);

    @Test
    void validatesEverySharedBootAndReadyFixtureWithProductionRules()
            throws Exception {
        JsonNode suite = fixtures();
        for (JsonNode item : suite.required("bootCases")) {
            String id = item.required("id").asText();
            if (item.required("valid").asBoolean()) {
                assertDoesNotThrow(() -> ManagedContextProtocol.validateBoot(
                        map(item.required("boot"))), id);
            } else {
                assertThrows(Exception.class, () -> ManagedContextProtocol
                        .validateBoot(map(item.required("boot"))), id);
            }
        }
        ManagedContextProtocol.Boot boot = ManagedContextProtocol.parseBoot(
                map(suite.required("boot")));
        for (JsonNode item : suite.required("readyCases")) {
            String id = item.required("id").asText();
            if (item.required("valid").asBoolean()) {
                ManagedContextProtocol.Ready ready = assertDoesNotThrow(
                        () -> ManagedContextProtocol.ready(
                                map(item.required("ready")), boot), id);
                assertEquals(boot.runtimeInstanceId(), ready.runtimeInstanceId(), id);
                assertEquals(boot.epoch(), ready.epoch(), id);
                assertTrue(ready.url().isAbsolute(), id);
            } else {
                assertThrows(Exception.class, () -> ManagedContextProtocol.ready(
                        map(item.required("ready")), boot), id);
            }
        }
    }

    @Test
    void validatesNegotiatedWorkerEnvironmentWithoutRelaxingIdentity() throws Exception {
        var expected = ManagedContextProtocol.receipt(seed(), "op-1", "session-1", binding());
        var receipt = new LinkedHashMap<>(expected);
        for (JsonNode item : fixtures().required("workerEnvironmentCases")) {
            receipt.put("workerEnvironment", JSON.treeToValue(item.required("value"), Object.class));
            if (item.required("valid").asBoolean()) {
                ManagedContextProtocol.verifyReceipt(receipt, expected);
                assertThrows(RuntimeBrokerException.class, () -> ManagedContextProtocol.verify(receipt, expected));
                receipt.put("epoch", 5);
                assertThrows(RuntimeBrokerException.class, () -> ManagedContextProtocol.verifyReceipt(receipt, expected));
                receipt.put("epoch", expected.get("epoch"));
            } else {
                assertThrows(RuntimeBrokerException.class, () -> ManagedContextProtocol.verifyReceipt(receipt, expected));
            }
        }
    }

    @Test
    void encodesInstallationAndReceiptExactlyLikeTheSharedFixture()
            throws Exception {
        JsonNode suite = fixtures();
        JsonNode expected = suite.required("installationSequences").get(0)
                .required("steps").get(0);
        ContextBinding binding = binding();
        assertEquals(expected.required("request"), JSON.readTree(JsonCodec.encode(
                ManagedContextProtocol.installation(request(), "op-1", "session-1", binding))));
        assertEquals(expected.required("expected").required("body"), JSON.readTree(JsonCodec.encode(
                ManagedContextProtocol.receipt(seed(), "op-1", "session-1", binding))));
        ManagedContextProtocol.Boot boot = ManagedContextProtocol.boot(request(), seed());
        assertEquals(suite.required("boot"), JSON.readTree(JsonCodec.encode(boot.toWire())));
        assertEquals(suite.required("boot"), JSON.readTree(JsonCodec.encode(
                ManagedContextProtocol.parseBoot(boot.toWire()).toWire())));
        assertEquals(suite.required("attestationResponse"), JSON.readTree(JsonCodec.encode(
                ManagedContextProtocol.attestationResponse(boot.toWire()))));
    }

    @Test
    void typedBootSnapshotsExtensionsAndRedactsToken() {
        String cacheDirectory = Path.of("managed-cache").toAbsolutePath().toString();
        String cgroupRoot = Path.of("managed-cgroup").toAbsolutePath().toString();
        for (String digest : List.of(
                ManagedExtensionExecutionProfile.LINUX_CAPABILITY_DIGEST,
                ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST)) {
            Map<String, Object> configuration = new LinkedHashMap<>(
                    ManagedExtensionExecutionProfile.configuration(digest,
                            cacheDirectory,
                            ManagedExtensionExecutionProfile.LINUX_CAPABILITY_DIGEST
                                    .equals(digest) ? cgroupRoot : null));
            Map<String, Object> original = Map.copyOf(configuration);
            ManagedContextProtocol.Boot boot = ManagedContextProtocol.boot(
                    request(digest), seed(), configuration);
            configuration.put("cacheDirectory", "/tmp/changed");
            assertEquals(original, boot.managedExtensions());
            assertEquals(boot, ManagedContextProtocol.parseBoot(boot.toWire()));
            assertFalse(boot.toString().contains(seed().getToken()));
            assertThrows(UnsupportedOperationException.class,
                    () -> boot.managedExtensions().put("enabled", false));
            Map<String, Object> raw = new LinkedHashMap<>(boot.toWire());
            ManagedContextProtocol.Boot parsed = ManagedContextProtocol.parseBoot(raw);
            raw.put("mountRoot", "/tmp/changed");
            assertEquals("/runtime/workspaces/workspace-a", parsed.mountRoot());
        }
    }

    @Test
    void preservesDeveloperExtensionCgroupRootAdmission() {
        String cacheDirectory = Path.of("managed-cache").toAbsolutePath().toString();
        String cgroupRoot = Path.of("managed-cgroup").toAbsolutePath().toString();
        Map<String, Object> configuration = new LinkedHashMap<>(
                ManagedExtensionExecutionProfile.configuration(
                        ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST,
                        cacheDirectory, null));
        configuration.put("cgroupRoot", cgroupRoot);
        var boot = ManagedContextProtocol.boot(request(
                ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST),
                seed(), configuration);
        assertEquals(cgroupRoot, boot.managedExtensions().get("cgroupRoot"));
    }

    @Test
    void typedConfinedBootPreservesAndRequiresThePrivateRoot() {
        var confined = new RuntimeProvisionRequest(new RuntimeScope("tenant-a", "workspace-a",
                "7", "/runtime/workspaces/workspace-a", WorkspaceExecutionProfile.PRIVATE_ROOT_CAPABILITY_DIGEST,
                "session"), "session-a", "local-process", "storage://pvc/workspace-a");
        Map<String, Object> recipe = Map.of("version", 1,
                "rootfs", Path.of("rootfs").toAbsolutePath().toString(),
                "rootfsIdentity", "12:34", "bwrapIdentity", "56:78");
        var input = new LinkedHashMap<>(recipe);
        var boot = ManagedContextProtocol.boot(confined, seed(), null, input);
        input.put("rootfsIdentity", "90:12");

        assertEquals(recipe, boot.toWire().get("privateRoot"));
        assertEquals(boot, ManagedContextProtocol.parseBoot(boot.toWire()));
        var withoutRecipe = new LinkedHashMap<>(boot.toWire());
        withoutRecipe.remove("privateRoot");
        assertThrows(IllegalArgumentException.class, () -> ManagedContextProtocol.parseBoot(withoutRecipe));
        assertThrows(IllegalArgumentException.class, () -> ManagedContextProtocol.boot(request(), seed(), null, recipe));
    }

    @Test
    void optInCannotSilentlyFallBackOrAcceptInvalidScope() {
        try (LocalProcessRuntimeProvisioner legacy = new LocalProcessRuntimeProvisioner(
                List.of("node"), Path.of("."), new HttpRuntimeTransport());
                LocalProcessRuntimeProvisioner managed = new LocalProcessRuntimeProvisioner(
                        List.of("node"), Path.of("."), new HttpRuntimeTransport(),
                        scope -> "storage://pvc/workspace-a");
                LocalProcessRuntimeProvisioner empty = new LocalProcessRuntimeProvisioner(
                        List.of("node"), Path.of("."), new HttpRuntimeTransport(), scope -> null)) {
            assertFalse(legacy.createRequest(request().getScope(), null).isManagedContext());
            assertTrue(managed.createRequest(request().getScope(), null).isManagedContext());
            assertThrows(IllegalArgumentException.class,
                    () -> empty.createRequest(request().getScope(), null));
        }
        for (String generation : List.of("01", "+1", "١", "9223372036854775808")) {
            assertThrows(IllegalArgumentException.class, () -> new RuntimeProvisionRequest(
                    new RuntimeScope("tenant-a", "workspace-a", generation,
                            "/root", "sha256:" + "a".repeat(64), "workspace"),
                    null, "local-process", "storage"));
        }
        assertThrows(IllegalArgumentException.class, () -> new RuntimeProvisionRequest(
                request().getScope(), null, "static", "storage"));
    }

    @Test
    void installationPreservesUnicodeAndRejectsMalformedSessionBeforeSending() {
        String sessionId = "会话-𝄞";
        Map<String, Object> body = ManagedContextProtocol.installation(request(),
                "op", sessionId, binding());
        assertEquals(sessionId, ManagedContextProtocol.parse(JsonCodec.encode(body)).get("sessionId"));
        for (String invalid : List.of("\ud800", "\udfff", "x\0y", "a".repeat(513))) {
            assertThrows(IllegalArgumentException.class, () -> ManagedContextProtocol.installation(
                    request(), "op", invalid, binding()));
        }
        assertThrows(IllegalArgumentException.class, () -> ManagedContextProtocol.installation(
                request(), "op", sessionId, new ContextBinding("tenant-a", "workspace-b",
                        7, "storage://pvc/workspace-a", "", "config", 1)));
        assertThrows(RuntimeBrokerException.class,
                () -> ManagedContextProtocol.parse(new byte[] {(byte) 0xff}));
        Map<String, Object> fractional = ManagedContextProtocol.parse(
                "{\"epoch\":4.0000000000000000001}".getBytes(StandardCharsets.UTF_8));
        assertThrows(RuntimeBrokerException.class,
                () -> ManagedContextProtocol.verify(fractional, Map.of("epoch", 4)));
    }

    public static RuntimeProvisionRequest request() {
        return request("sha256:" + "a".repeat(64));
    }

    private static RuntimeProvisionRequest request(String capabilityDigest) {
        return new RuntimeProvisionRequest(new RuntimeScope("tenant-a", "workspace-a",
                "7", "/runtime/workspaces/workspace-a", capabilityDigest,
                "workspace"), null, "local-process", "storage://pvc/workspace-a");
    }

    public static RuntimeProvisionSeed seed() {
        return new RuntimeProvisionSeed("provision-01", "runtime-01", "boot-01",
                "lease-01", 4, "fixture-token");
    }

    public static ContextBinding binding() {
        return new ContextBinding("tenant-a", "workspace-a", 7,
                "storage://pvc/workspace-a", "services/api", "config:bundle-3@r12", 1);
    }

    private static JsonNode fixtures() throws Exception {
        return JSON.readTree(ManagedRuntimeAttestationConformanceTest.contractDirectory()
                .resolve("managed-context-v1.fixtures.json").toFile());
    }

    private static Map<String, Object> map(JsonNode value) throws Exception {
        return JSON.readValue(value.toString(), new TypeReference<>() { });
    }
}
