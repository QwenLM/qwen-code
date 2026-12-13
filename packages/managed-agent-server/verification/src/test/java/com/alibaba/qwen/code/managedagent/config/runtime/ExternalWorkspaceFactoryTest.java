package com.alibaba.qwen.code.managedagent.config.runtime;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.provisioning.external.ExternalRuntimeProviderFactory;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalStorageRegistry;
import com.alibaba.qwen.code.runtimebroker.spi.RuntimeProviderDependencies;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;

import java.time.Duration;
import java.time.Instant;
import java.util.Optional;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * The provisioner factory must select the new kind, fail closed without its
 * durable registry, and leave every other kind exactly as it was (#15512 step 3a).
 */
class ExternalWorkspaceFactoryTest {
    private static final RuntimeProviderDependencies EMPTY = new RuntimeProviderDependencies() {
        @Override
        public ExternalStorageRegistry externalStorage() { return (tenant, alias) -> Optional.empty(); }
    };

    private static ManagedAgentProperties broker(String kind) {
        var properties = new ManagedAgentProperties();
        var broker = properties.getRuntimeBroker();
        broker.setWorkspaceId("fixture-workspace");
        broker.setWorkspaceCwd("/workspace");
        broker.setProvisioner(kind);
        broker.setTrustedLocalRebootRecovery(false);
        broker.setExternalProviderUrl("http://provider.invalid/api");
        broker.setExternalProviderToken("provider-token-for-tests");
        broker.setExternalProviderId("placement-service");
        broker.setExternalRequestTimeout(Duration.ofSeconds(7));
        broker.setExternalStartupTimeout(Duration.ofSeconds(90));
        return properties;
    }

    @Test
    void theWorkspaceKindGetsTheStorageBoundProvisioner() {
        try (RuntimeProvisioner provisioner = EmbeddedRuntimeBroker.provisioner(
                broker(com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE), new HttpRuntimeTransport(), EMPTY)) {
            assertEquals(com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE, provisioner.kind());
            assertTrue(provisioner.supportsKind(com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE));
            assertFalse(provisioner.supportsKind(com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_SCRATCH));
            assertFalse(provisioner.supportsDrainedStop());
            assertTrue(provisioner.supportsDrainedStopKind("external-workspace"));
            assertFalse(provisioner.supportsDrainedStopKind("external-scratch"));
            assertFalse(provisioner.supportsDrainedStop((com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord) null));
        }
    }

    @Test
    void theWorkspaceKindRefusesToStartWithoutItsRegistry() {
        var error = assertThrows(IllegalStateException.class, () -> EmbeddedRuntimeBroker
                .provisioner(broker(com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE), new HttpRuntimeTransport(), RuntimeProviderDependencies.NONE));
        assertTrue(error.getMessage().contains("Managed Session Store"), error.getMessage());
    }

    @Test
    void externalExtensionExecutionRequiresAnAbsoluteCacheDirectory() {
        var properties = broker("external-workspace");
        properties.getRuntimeBroker().setEnabled(true);
        properties.getHarness().setEnabled(true);
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setWorkspaceShellEnabled(true);
        properties.getSessionStore().setEnabled(true);
        properties.getExtensions().setEnabled(true);
        properties.getToolPublication().setEnabled(true);
        properties.getManagedExtensions().setEnabled(true);
        properties.getManagedExtensions().setMode("developer-process-group");

        var factory = new ExternalRuntimeProviderFactory();
        for (String cache : java.util.List.of("", "relative/cache", "/cache\0invalid")) {
            properties.getManagedExtensions().setCacheDirectory(cache);
            assertFalse(properties.isExternalWorkspaceExecutionConfigured());
            assertTrue(assertThrows(IllegalStateException.class, () -> factory.validate(properties))
                    .getMessage().contains("absolute cache directory"));
        }
        properties.getManagedExtensions().setCacheDirectory("/worker/extension-cache");
        assertTrue(properties.isExternalWorkspaceExecutionConfigured());
        try (var provisioner = factory.create(properties, new HttpRuntimeTransport(), EMPTY)) {
            assertEquals("external-workspace", provisioner.kind());
        }
    }

    @Test
    void theScratchKindKeepsItsOwnProvisioner() {
        try (RuntimeProvisioner provisioner = EmbeddedRuntimeBroker.provisioner(
                broker(com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_SCRATCH), new HttpRuntimeTransport(), EMPTY)) {
            assertEquals(com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_SCRATCH, provisioner.kind());
            assertFalse(provisioner.supportsKind(com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE));
        }
    }

    @Test
    void anUnknownKindStillFailsClosedAndNamesBothKinds() {
        var error = assertThrows(IllegalStateException.class, () -> EmbeddedRuntimeBroker
                .provisioner(broker("external-workspace-typo"), new HttpRuntimeTransport(), EMPTY));
        assertTrue(error.getMessage().contains(com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_SCRATCH), error.getMessage());
        assertTrue(error.getMessage().contains(com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE), error.getMessage());
    }

    @Test
    void externalFactoryWiresOptionalBindingRepositoryWhenAvailable() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:external-factory-bindings-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        ManagedSchema.initialize(source);
        var bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
        var lookups = new AtomicInteger();
        var dependencies = new RuntimeProviderDependencies() {
            @Override
            public RuntimeBindingRepository bindings() {
                lookups.incrementAndGet();
                return bindings;
            }

            @Override
            public ExternalStorageRegistry externalStorage() {
                return (tenant, alias) -> Optional.empty();
            }
        };
        try (RuntimeProvisioner scratch = EmbeddedRuntimeBroker.provisioner(
                broker(com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_SCRATCH),
                new HttpRuntimeTransport(), dependencies);
                RuntimeProvisioner workspace = EmbeddedRuntimeBroker.provisioner(
                        broker(com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE),
                        new HttpRuntimeTransport(), dependencies)) {
            assertEquals("external-scratch", scratch.kind());
            assertEquals("external-workspace", workspace.kind());
            assertEquals(2, lookups.get());

            RuntimeBindingRecord first = null;
            for (int n = 0; n < 1024; n++) {
                var req = scratch.createRequest(new RuntimeScope("tenant", "workspace", "1", "/workspace",
                        "sha256:" + "a".repeat(64), "session"), "harness-" + n);
                var record = bindings.findOrCreate(req);
                if (n == 0) {
                    first = record;
                }
                scratch.ensureResource(req, record.getProvisionSeed(), null).toCompletableFuture().join();
            }
            var claimed = bindings.claimOperation(first.getBindingId(), "peer", Duration.ofMinutes(1));
            bindings.compareAndSet(claimed, claimed.withState(
                    RuntimeBindingRecord.State.RELEASED, null, Instant.now()));
            var extraReq = scratch.createRequest(new RuntimeScope("tenant", "workspace", "1", "/workspace",
                    "sha256:" + "a".repeat(64), "session"), "harness-extra");
            var extra = bindings.findOrCreate(extraReq);
            // Factory-wired repository lets the scratch provisioner reclaim the RELEASED slot without restart.
            scratch.ensureResource(extraReq, extra.getProvisionSeed(), null).toCompletableFuture().join();
        }
    }
}
