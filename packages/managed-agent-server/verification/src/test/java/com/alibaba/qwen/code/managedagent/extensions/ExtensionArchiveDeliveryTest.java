package com.alibaba.qwen.code.managedagent.extensions;

import com.alibaba.qwen.code.managedagent.api.ManagedExtensionPackageController;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ExtensionArchives;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ExtensionPackages;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionQueryStore;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionSkills;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.workspace.runtime.ManagedRuntimeCoordinator;
import com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceRuntimeResolver;
import com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerOperations;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.WorkspacePhysicalTransport;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;

import java.io.IOException;
import java.net.URI;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyInt;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class ExtensionArchiveDeliveryTest {
    private final ManagedExtensionPackages.Pin pin = new ManagedExtensionPackages.Pin("ext_source", 1, "a".repeat(64), null);
    private final ManagedExtensionPackages.Package descriptor = new ManagedExtensionPackages.Package(pin,
            new ManagedExtensionPackages.Manifest(1, 1, "source", "1", new ManagedExtensionPackages.Target("linux", "any"), List.of("skills")), 3);
    private final WorkspacePhysicalTransport transport = mock(WorkspacePhysicalTransport.class);
    private final AtomicReference<WorkspacePhysicalTransport.ExtensionPreparation> preparation = new AtomicReference<>();
    private final RuntimeBindingRepository bindings = mock(RuntimeBindingRepository.class);
    private final RuntimeBindingRecord binding = mock(RuntimeBindingRecord.class);
    private final ExtensionPackages packages = mock(ExtensionPackages.class);
    private final SessionQueryStore sessions = mock(SessionQueryStore.class);
    private final WorkspaceExecutionStore authority = mock(WorkspaceExecutionStore.class);
    private final SessionRecord session = mock(SessionRecord.class);
    private final RuntimeBrokerOperations broker = mock(RuntimeBrokerOperations.class);
    private final ManagedSessionSkills sessionSkills = mock(ManagedSessionSkills.class);
    private ManagedRuntimeCoordinator coordinator;

    private void configurePreparation(String isolation) {
        doAnswer(call -> {
            preparation.set(call.getArgument(0));
            return null;
        }).when(transport).configureExtensionPreparation(any());
        when(binding.getBindingId()).thenReturn("binding");
        when(binding.getState()).thenReturn(RuntimeBindingRecord.State.READY);
        boolean shared = "workspace".equals(isolation);
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST, isolation);
        when(binding.getRequest()).thenReturn(new RuntimeProvisionRequest(scope, shared ? null : "session",
                shared ? RuntimeProviderKinds.EXTERNAL_WORKSPACE : RuntimeProviderKinds.LOCAL_PROCESS, "workspace"));
        when(binding.getLease()).thenReturn(new RuntimeLease("runtime", URI.create("http://localhost:1"), "token", "lease", 1));
        when(bindings.findById("binding")).thenReturn(binding);
        when(session.tenantId()).thenReturn("tenant");
        when(session.sessionId()).thenReturn("session");
        when(session.status()).thenReturn("ACTIVE");
        var context = mock(ContextBinding.class);
        when(context.getWorkspaceId()).thenReturn("workspace");
        when(context.getWorkspaceGeneration()).thenReturn(1L);
        when(context.getStorageId()).thenReturn("storage-1");
        when(session.workspace()).thenReturn(context);
        when(session.toolProfile()).thenReturn("hosted-workspace-shell/1");
        when(sessions.requireSession("tenant", "session")).thenReturn(session);
        when(sessions.findSessionById("session")).thenReturn(Optional.of(session));
        when(sessions.findSession("tenant", "session")).thenReturn(Optional.of(session));
        var workspaces = new WorkspaceRuntimeResolver(sessions, authority, new ManagedAgentProperties());
        coordinator = new ManagedRuntimeCoordinator(broker, sessions, workspaces, null, null, null, bindings, transport);
        coordinator.configureExtensions(packages, sessionSkills);
    }

    private CompletableFuture<Map<String, Object>> prepare() {
        return preparation.get().prepare(binding, "session", Map.of("extensions", List.of(Map.of(
                "extensionId", pin.extensionId(), "packageRevision", pin.packageRevision(), "packageDigest", pin.packageDigest()))))
                .toCompletableFuture();
    }

    @ParameterizedTest
    @CsvSource({"workspace,true,true,true", "workspace,false,true,false", "workspace,true,false,false", "session,true,true,false"})
    void workerPrepareUsesTheSavedPackageAdmissionAndSharedRegistration(String isolation, boolean admitted,
            boolean registered, boolean expected) {
        configurePreparation(isolation);
        when(session.publicChildAgentsVersion()).thenReturn(1);
        when(session.agentDefinitionDigest()).thenReturn("b".repeat(64));
        when(sessions.hasExternalPackageChildAdmission("tenant", "session")).thenReturn(admitted);
        when(authority.isExternalPackageWorkspace(session.workspace())).thenReturn(registered);
        var result = preparation.get().prepare(binding, "session", Map.of("extensions", List.of(),
                "externalPackageChildren", true, "externalPackageChildMcpServers", List.of("forged"))).toCompletableFuture();
        if (admitted && !expected) {
            assertThat(result).isCompletedExceptionally();
            return;
        }
        var prepared = result.join();
        assertThat(prepared).doesNotContainKey("externalPackageChildMcpServers");
        if (expected) {
            assertThat(prepared).containsEntry("externalPackageChildren", true);
        } else {
            assertThat(prepared).doesNotContainKey("externalPackageChildren");
        }
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void childPrepareReplacesForgedServerNamesWithThePinnedGrant(boolean granted) throws Exception {
        configurePreparation("workspace");
        when(session.publicChildAgentsVersion()).thenReturn(1);
        when(session.agentDefinitionDigest()).thenReturn("b".repeat(64));
        when(sessions.hasExternalPackageChildAdmission("tenant", "session")).thenReturn(true);
        when(authority.isExternalPackageWorkspace(session.workspace())).thenReturn(true);
        var selected = List.of(Map.<String, Object>of("extensionId", pin.extensionId(), "packageRevision", pin.packageRevision(),
                "packageDigest", pin.packageDigest()));
        List<String> saved = granted ? List.of("docs") : List.of();
        when(sessions.externalPackageChildMcpServers(session, binding, selected)).thenReturn(java.util.Optional.of(saved));
        Path file = Files.createTempFile("extension-child-test-", ".archive");
        Files.write(file, new byte[] {1, 2, 3});
        var lease = new ExtensionArchives.Archive(file, () -> {
            try {
                Files.deleteIfExists(file);
            } catch (IOException error) {
                throw new java.io.UncheckedIOException(error);
            }
        });
        when(packages.resolvePin("tenant", "workspace", pin)).thenReturn(new ExtensionPackages.ResolvedPackage(descriptor, lease, Map.of()));
        when(transport.installExtensionPackage(eq(binding), eq(pin.packageDigest()), eq(file)))
                .thenReturn(CompletableFuture.completedFuture(Map.of()));
        var prepared = preparation.get().prepare(binding, "session", Map.of("extensions", selected,
                "externalPackageChildMcpServers", List.of("forged"))).toCompletableFuture().join();
        assertThat(prepared).containsEntry("externalPackageChildMcpServers", saved);
        assertThat(Files.exists(file)).isFalse();
    }

    @ParameterizedTest
    @CsvSource({"session,success", "session,failure", "session,consumer-cancelled", "workspace,success"})
    void asynchronousUploadRetainsTheFileUntilActualDeliverySettles(String isolation, String outcome) throws Exception {
        configurePreparation(isolation);
        Path file = Files.createTempFile("extension-delivery-test-", ".archive");
        Files.write(file, new byte[] {1, 2, 3});
        var lease = new ExtensionArchives.Archive(file, () -> {
            try {
                Files.deleteIfExists(file);
            } catch (IOException error) {
                throw new java.io.UncheckedIOException(error);
            }
        });
        when(packages.resolvePin("tenant", "workspace", pin)).thenReturn(new ExtensionPackages.ResolvedPackage(descriptor, lease, Map.of()));
        var upload = new CompletableFuture<Map<String, Object>>();
        when(transport.installExtensionPackage(eq(binding), eq(pin.packageDigest()), eq(file))).thenReturn(upload);
        try {
            var delivered = prepare();
            assertThat(Files.exists(file)).isTrue();
            assertThat(delivered.isDone()).isFalse();
            if ("consumer-cancelled".equals(outcome)) {
                delivered.cancel(false);
                assertThat(Files.exists(file)).isTrue();
                assertThat(upload.isDone()).isFalse();
            }
            if ("failure".equals(outcome)) {
                upload.completeExceptionally(new IOException("upload failed"));
                assertThat(delivered.isCompletedExceptionally()).isTrue();
            } else {
                upload.complete(Map.of());
            }
            assertThat(Files.exists(file)).isFalse();
        } finally {
            upload.completeExceptionally(new IOException("test cleanup"));
            lease.close();
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"success", "worker-failure", "stale-before-upload", "stale-after-upload"})
    void uploadRequiresCurrentBindingBeforeAndAfterDelivery(String outcome) throws Exception {
        configurePreparation("workspace");
        Path file = Files.createTempFile("extension-binding-test-", ".archive");
        Files.write(file, new byte[] {1, 2, 3});
        var lease = new ExtensionArchives.Archive(file, () -> {
            try {
                Files.deleteIfExists(file);
            } catch (IOException error) {
                throw new java.io.UncheckedIOException(error);
            }
        });
        var resolved = new ExtensionPackages.ResolvedPackage(descriptor, lease, Map.of("setting", "value"));
        when(packages.resolvePin("tenant", "workspace", pin)).thenReturn(resolved);
        var upload = new CompletableFuture<Map<String, Object>>();
        when(transport.installExtensionPackage(binding, pin.packageDigest(), file)).thenReturn(upload);
        try {
            if ("stale-before-upload".equals(outcome)) {
                when(bindings.findById("binding")).thenReturn(null);
            }
            var prepared = prepare();
            if ("stale-before-upload".equals(outcome)) {
                verify(transport, never()).installExtensionPackage(any(), any(), any());
            } else {
                assertThat(prepared.isDone()).isFalse();
                if ("stale-after-upload".equals(outcome)) {
                    when(bindings.findById("binding")).thenReturn(null);
                }
                if ("worker-failure".equals(outcome)) {
                    upload.completeExceptionally(new IOException("Worker upload outcome unknown"));
                } else {
                    upload.complete(Map.of("protocolVersion", 1, "packageDigest", pin.packageDigest()));
                }
                verify(transport).installExtensionPackage(binding, pin.packageDigest(), file);
            }
            if ("success".equals(outcome)) {
                assertThat(prepared.join()).containsEntry("settings", Map.of(pin.extensionId(), resolved.settings()));
            } else {
                assertThat(prepared.isCompletedExceptionally()).isTrue();
            }
        } finally {
            upload.completeExceptionally(new IOException("test cleanup"));
            lease.close();
        }
    }

    @Test
    void disconnectedHttpStreamClosesItsLazilyAcquiredArchive() throws Exception {
        var service = mock(ManagedExtensionPackageService.class);
        when(service.get("tenant", "actor", "workspace", pin.extensionId(), 1, pin.packageDigest())).thenReturn(descriptor);
        var controller = new ManagedExtensionPackageController(service);
        var response = controller.archive(new TenantContext("tenant", "actor"), "workspace", pin.extensionId(), 1, pin.packageDigest());
        verify(service, never()).archive(any(), any(), any(), any(), org.mockito.ArgumentMatchers.anyLong(), any());
        Path file = Files.createTempFile("extension-http-test-", ".archive");
        Files.write(file, new byte[] {1, 2, 3});
        var lease = new ExtensionArchives.Archive(file, () -> {
            try {
                Files.deleteIfExists(file);
            } catch (IOException error) {
                throw new java.io.UncheckedIOException(error);
            }
        });
        when(service.archive("tenant", "actor", "workspace", pin.extensionId(), 1, pin.packageDigest())).thenReturn(lease);
        try {
            assertThatThrownBy(() -> response.getBody().writeTo(new java.io.OutputStream() {
                @Override public void write(int value) throws IOException { throw new IOException("client disconnected"); }
            })).isInstanceOf(IOException.class);
            assertThat(Files.exists(file)).isFalse();
        } finally {
            lease.close();
        }
    }

    @Test
    void invalidateConfirmedDigestsForcesReprobeAfterWorkerCacheLoss() throws Exception {
        configurePreparation("workspace");
        when(packages.resolvePinMetadata("tenant", "workspace", pin))
                .thenReturn(new ExtensionPackages.PinMetadata(descriptor, Map.of()));
        when(transport.probeExtensionPackages(eq(binding), any(), eq(false)))
                .thenReturn(CompletableFuture.completedFuture(java.util.Set.of(pin.packageDigest())));

        prepare().toCompletableFuture().join();
        prepare().toCompletableFuture().join();
        verify(transport, org.mockito.Mockito.times(1)).probeExtensionPackages(eq(binding), any(), eq(false));

        assertThat(preparation.get().invalidateConfirmedDigests(binding.getLease().getLeaseId())).isTrue();
        assertThat(preparation.get().invalidateConfirmedDigests(binding.getLease().getLeaseId())).isFalse();

        prepare().toCompletableFuture().join();
        verify(transport, times(2)).probeExtensionPackages(eq(binding), any(), eq(false));
    }

    @Test
    void prewarmExtensionPackagesProbesWithPrematerializeAndEliminatesFirstPromptProbeAndUpload() throws Exception {
        configurePreparation("workspace");
        Path file = Files.createTempFile("extension-prewarm-test-", ".archive");
        Files.write(file, new byte[] {1, 2, 3});
        var lease = new ExtensionArchives.Archive(file, () -> {
            try {
                Files.deleteIfExists(file);
            } catch (IOException error) {
                throw new java.io.UncheckedIOException(error);
            }
        });
        when(transport.probeExtensionPackages(eq(binding), any(), eq(true)))
                .thenReturn(CompletableFuture.completedFuture(Set.of()));
        when(packages.resolvePin("tenant", "workspace", pin))
                .thenReturn(new ExtensionPackages.ResolvedPackage(descriptor, lease, Map.of("k", "v")));
        when(transport.installExtensionPackage(eq(binding), eq(pin.packageDigest()), eq(file)))
                .thenReturn(CompletableFuture.completedFuture(Map.of("protocolVersion", 1)));
        when(packages.resolvePinMetadata("tenant", "workspace", pin))
                .thenReturn(new ExtensionPackages.PinMetadata(descriptor, Map.of("k", "v")));

        Set<String> confirmed = coordinator.prewarmExtensionPackages(binding, List.of(pin))
                .toCompletableFuture().join();
        assertThat(confirmed).containsExactly(pin.packageDigest());
        assertThat(Files.exists(file)).isFalse();
        verify(transport, times(1)).probeExtensionPackages(eq(binding), eq(List.of(pin.packageDigest())), eq(true));
        verify(transport, times(1)).installExtensionPackage(eq(binding), eq(pin.packageDigest()), eq(file));

        var prepared = prepare().join();
        assertThat(prepared).containsEntry("settings", Map.of(pin.extensionId(), Map.of("k", "v")));
        verify(transport, never()).probeExtensionPackages(any(), any(), eq(false));
        verify(transport, times(1)).installExtensionPackage(any(), any(), any());
    }

    @Test
    void warmTriggersBestEffortPrewarmFromInitialSelectionWithoutFailingWarm() throws Exception {
        configurePreparation("workspace");
        when(broker.warm("session")).thenReturn(CompletableFuture.completedFuture(binding));
        when(sessionSkills.initialSelection("tenant", "session")).thenReturn(Map.of(
                "extensions", List.of(Map.of(
                        "extensionId", pin.extensionId(),
                        "packageRevision", pin.packageRevision(),
                        "packageDigest", pin.packageDigest()))));
        when(transport.probeExtensionPackages(eq(binding), eq(List.of(pin.packageDigest())), eq(true)))
                .thenReturn(CompletableFuture.completedFuture(Set.of(pin.packageDigest())));
        when(packages.resolvePinMetadata("tenant", "workspace", pin))
                .thenReturn(new ExtensionPackages.PinMetadata(descriptor, Map.of("token", "ok")));

        coordinator.warm("session").toCompletableFuture().join();

        verify(transport, times(1)).probeExtensionPackages(eq(binding), eq(List.of(pin.packageDigest())), eq(true));
        verify(transport, never()).installExtensionPackage(any(), any(), any());

        var prepared = prepare().join();
        assertThat(prepared).containsEntry("settings", Map.of(pin.extensionId(), Map.of("token", "ok")));
        verify(transport, never()).probeExtensionPackages(any(), any(), eq(false));
    }

    @Test
    void prepareExtensionsCoalescesWithInFlightPrewarmUploadAndFallsBackOnPrewarmFailure() throws Exception {
        configurePreparation("workspace");
        Path file1 = Files.createTempFile("extension-coalesce-1-", ".archive");
        Files.write(file1, new byte[] {1, 2, 3});
        var lease1 = new ExtensionArchives.Archive(file1, () -> {
            try {
                Files.deleteIfExists(file1);
            } catch (IOException error) {
                throw new java.io.UncheckedIOException(error);
            }
        });
        when(transport.probeExtensionPackages(eq(binding), any(), eq(true)))
                .thenReturn(CompletableFuture.completedFuture(Set.of()));
        when(packages.resolvePin("tenant", "workspace", pin))
                .thenReturn(new ExtensionPackages.ResolvedPackage(descriptor, lease1, Map.of("k", "v")));
        when(packages.resolvePinMetadata("tenant", "workspace", pin))
                .thenReturn(new ExtensionPackages.PinMetadata(descriptor, Map.of("k", "v")));
        var inFlightUpload = new CompletableFuture<Map<String, Object>>();
        when(transport.installExtensionPackage(eq(binding), eq(pin.packageDigest()), eq(file1)))
                .thenReturn(inFlightUpload);
        try {
            var prewarmFuture = coordinator.prewarmExtensionPackages(binding, List.of(pin)).toCompletableFuture();
            assertThat(prewarmFuture.isDone()).isFalse();

            // First-prompt prepare arrives while prewarm upload is still in flight: must join, not re-probe or re-upload.
            var preparedFuture = prepare();
            assertThat(preparedFuture.isDone()).isFalse();
            verify(transport, never()).probeExtensionPackages(any(), any(), eq(false));
            verify(transport, times(1)).installExtensionPackage(any(), any(), any());

            inFlightUpload.complete(Map.of("protocolVersion", 1));
            assertThat(prewarmFuture.join()).containsExactly(pin.packageDigest());
            assertThat(preparedFuture.join()).containsEntry("settings", Map.of(pin.extensionId(), Map.of("k", "v")));
            verify(transport, times(1)).installExtensionPackage(any(), any(), any());
        } finally {
            inFlightUpload.completeExceptionally(new IOException("cleanup"));
            lease1.close();
        }

        // Now verify fallback when an in-flight prewarm upload fails: prepare must upload cleanly itself.
        coordinator.invalidateConfirmedDigests(binding.getLease().getLeaseId());
        Path file2 = Files.createTempFile("extension-coalesce-2-", ".archive");
        Path file3 = Files.createTempFile("extension-coalesce-3-", ".archive");
        Files.write(file2, new byte[] {4, 5, 6});
        Files.write(file3, new byte[] {7, 8, 9});
        var lease2 = new ExtensionArchives.Archive(file2, () -> {
            try {
                Files.deleteIfExists(file2);
            } catch (IOException error) {
                throw new java.io.UncheckedIOException(error);
            }
        });
        var lease3 = new ExtensionArchives.Archive(file3, () -> {
            try {
                Files.deleteIfExists(file3);
            } catch (IOException error) {
                throw new java.io.UncheckedIOException(error);
            }
        });
        when(packages.resolvePin("tenant", "workspace", pin))
                .thenReturn(
                        new ExtensionPackages.ResolvedPackage(descriptor, lease2, Map.of("k", "v")),
                        new ExtensionPackages.ResolvedPackage(descriptor, lease3, Map.of("k", "v")));
        var failedPrewarmUpload = new CompletableFuture<Map<String, Object>>();
        when(transport.installExtensionPackage(eq(binding), eq(pin.packageDigest()), eq(file2)))
                .thenReturn(failedPrewarmUpload);
        when(transport.installExtensionPackage(eq(binding), eq(pin.packageDigest()), eq(file3)))
                .thenReturn(CompletableFuture.completedFuture(Map.of("protocolVersion", 1)));
        try {
            var prewarmFuture = coordinator.prewarmExtensionPackages(binding, List.of(pin)).toCompletableFuture();
            var preparedFuture = prepare();
            failedPrewarmUpload.completeExceptionally(new IOException("transient prewarm failure"));

            assertThat(prewarmFuture.join()).isEmpty();
            assertThat(preparedFuture.join()).containsEntry("settings", Map.of(pin.extensionId(), Map.of("k", "v")));
            verify(transport, times(1)).installExtensionPackage(eq(binding), eq(pin.packageDigest()), eq(file3));
        } finally {
            failedPrewarmUpload.completeExceptionally(new IOException("cleanup"));
            lease2.close();
            lease3.close();
        }
    }

    @Test
    void prewarmReadyWorkspaceExtensionsUsesOnlyAlreadyReadyBindings() {
        configurePreparation("workspace");
        when(bindings.findActiveByStorage(eq("tenant"), eq("storage-1"), eq(null), anyInt()))
                .thenReturn(List.of());
        coordinator.prewarmReadyWorkspaceExtensions("tenant", "session", List.of(pin));
        verify(transport, never()).probeExtensionPackages(any(), any(), eq(true));
        verify(broker, never()).warm(any());

        when(bindings.findActiveByStorage(eq("tenant"), eq("storage-1"), eq(null), anyInt()))
                .thenReturn(List.of(binding));
        when(transport.probeExtensionPackages(eq(binding), eq(List.of(pin.packageDigest())), eq(true)))
                .thenReturn(CompletableFuture.completedFuture(Set.of(pin.packageDigest())));
        coordinator.prewarmReadyWorkspaceExtensions("tenant", "session", List.of(pin));
        verify(transport, times(1)).probeExtensionPackages(eq(binding), eq(List.of(pin.packageDigest())), eq(true));
        verify(broker, never()).warm(any());
    }
}
