package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.runtimebroker.JsonCodec;
import com.alibaba.qwen.code.runtimebroker.RuntimeAttestation;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.protocol.ManagedContextProtocol;
import com.alibaba.qwen.code.runtimebroker.provisioning.external.ExternalRuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.provisioning.external.ExternalWorkspaceProvisioner;
import com.alibaba.qwen.code.runtimebroker.provisioning.ssh.SshRuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.service.DeploymentEvidence.Scope;
import com.alibaba.qwen.code.runtimebroker.service.DeploymentEvidence.Snapshot;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalRuntimeClient;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalStorageRegistry;
import com.alibaba.qwen.code.runtimebroker.spi.SshConnections;
import com.alibaba.qwen.code.runtimebroker.spi.SshRuntimeNode;
import com.alibaba.qwen.code.runtimebroker.spi.SshRuntimeStorage;
import com.sun.net.httpserver.HttpServer;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;

import java.net.InetSocketAddress;
import java.net.URI;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import java.util.concurrent.CompletionException;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static java.util.concurrent.CompletableFuture.completedFuture;
import static java.util.concurrent.CompletableFuture.failedFuture;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertInstanceOf;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class DeploymentEvidenceProviderTest {
    private static final Scope TARGET = new Scope("provider-a", "pool-a", "build-1", "policy-1", "trusted-local");
    private static final Instant START = Instant.parse("2026-12-27T00:00:00Z");
    private static final Instant END = START.plusSeconds(60);
    private static final Snapshot VALID = new Snapshot(TARGET, END, END);
    private static final RuntimeScope SSH_SCOPE = new RuntimeScope("tenant", "workspace", "1",
            "/workspace/project", WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");
    private static final RuntimeScope EXTERNAL_SCOPE = new RuntimeScope("tenant", "workspace", "1", "/workspace",
            WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");
    private static final SshRuntimeNode NODE = new SshRuntimeNode("mac", "Mac", "worker-mac",
            "/opt/node", "/opt/qwen/cli.js", "/var/tmp/qwen-worker", List.of("/workspace"), 34561);
    private static final SshRuntimeStorage STORAGE = new SshRuntimeStorage("mac", "storage:a", "/workspace/project",
            Map.of("qwenVersion", "0.25.1", "identity",
                    Map.of("root", "/workspace/project", "hostId", "host", "device", "1", "inode", "2",
                            "birthTime", "3"),
                    "marker", Map.of("version", 2, "tenantId", "tenant", "storageId", "storage:a",
                            "root", "/workspace/project", "hostId", "host", "device", "1", "inode", "2",
                            "birthTime", "3", "registrationId", "registered")));

    @Test
    @DisabledOnOs(OS.WINDOWS)
    void sshPreservesFirstHandleForSameSeedRetryAfterWithdrawal() throws Exception {
        var clock = mock(Clock.class);
        when(clock.instant()).thenReturn(START);
        var evidence = new AtomicReference<DeploymentEvidence>();
        var revoke = new AtomicBoolean(true);
        var launches = new AtomicInteger();
        var boot = new AtomicReference<Map<String, Object>>();
        var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/internal/managed-runtime/v3/attest", exchange -> {
            byte[] response = JsonCodec.encode(ManagedContextProtocol.attestationResponse(boot.get()));
            exchange.getResponseHeaders().set("Cache-Control", "no-store");
            exchange.getResponseHeaders().set("Content-Type", "application/json");
            exchange.sendResponseHeaders(200, response.length);
            exchange.getResponseBody().write(response);
            exchange.close();
        });
        server.start();
        try {
            var endpoint = URI.create("http://127.0.0.1:" + server.getAddress().getPort());
            var transport = new HttpRuntimeTransport(ignored -> endpoint);
            var connections = new SshConnections() {
                @Override
                public Map<String, Object> bootstrap(SshRuntimeNode node, Map<String, Object> fields) {
                    var operation = (String) fields.get("operation");
                    var launch = Boolean.TRUE.equals(fields.get("launch"));
                    if ("ensure".equals(operation)) {
                        @SuppressWarnings("unchecked")
                        var current = (Map<String, Object>) fields.get("boot");
                        boot.set(current);
                        if (!launch && revoke.getAndSet(false)) {
                            evidence.get().replace(2, null);
                        }
                        if (launch) {
                            launches.incrementAndGet();
                        }
                    }
                    var result = new LinkedHashMap<String, Object>();
                    result.put("resourceId", fields.get("resourceId"));
                    result.put("state", launch ? "READY" : "INTENT");
                    if (launch) {
                        var b = boot.get();
                        result.put("pid", 4321);
                        result.put("ready", Map.of("type", "ready", "version", 2,
                                "managedContext", "managed-context/1",
                                "runtimeInstanceId", b.get("runtimeInstanceId"),
                                "runtimeIncarnation", b.get("runtimeIncarnation"),
                                "leaseId", b.get("leaseId"), "epoch", b.get("epoch"),
                                "url", "http://127.0.0.1:30001"));
                    }
                    return result;
                }

                @Override
                public Map<String, Object> upload(SshRuntimeNode node, Map<String, Object> fields) {
                    throw new AssertionError("Unexpected upload");
                }

                @Override
                public void register(RuntimeLease lease, SshRuntimeNode node) {
                }

                @Override
                public void registerDirect(RuntimeLease lease) {
                }

                @Override
                public URI resolveEndpoint(RuntimeLease lease) {
                    return lease.getEndpoint();
                }

                @Override
                public URI publicationEndpoint(SshRuntimeNode node) {
                    return endpoint;
                }

                @Override
                public void forget(RuntimeLease lease) {
                }

                @Override
                public void close() {
                }
            };
            var provisioner = new SshRuntimeProvisioner(
                    id -> id.equals(NODE.nodeId()) ? NODE : null, scope -> STORAGE, connections, transport);
            try (var broker = broker(SSH_SCOPE, provisioner, transport, clock)) {
                evidence.set(broker.requireDeploymentEvidence(TARGET));
                evidence.get().replace(1, VALID);
                denied(broker.warm("harness"));
                var pending = await(broker.findBindingForHarnessSession("tenant", "harness"));
                assertEquals(RuntimeBindingRecord.State.PROVISIONING, pending.getState());
                assertNotNull(pending.getResourceHandle());
                assertEquals(0, launches.get());

                evidence.get().replace(3, VALID);
                var ready = await(broker.warm("harness"));
                assertEquals(RuntimeBindingRecord.State.READY, ready.getState());
                assertEquals(1, launches.get());
                assertEquals(pending.getResourceHandle(), ready.getResourceHandle());
                assertEquals(pending.getProvisionSeed().getProvisionRequestId(),
                        ready.getProvisionSeed().getProvisionRequestId());
            }
        } finally {
            server.stop(0);
        }
    }

    @Test
    void scratchExpiryDuringObservationDeniesReuseWithoutReplacingPlacement() throws Exception {
        var clock = mock(Clock.class);
        var now = new AtomicReference<>(START);
        when(clock.instant()).thenAnswer(invocation -> now.get());
        var boundary = START.plusSeconds(1);
        var expire = new AtomicBoolean();
        var provisions = new AtomicInteger();
        var client = externalClient(provisions, () -> {
            if (expire.getAndSet(false)) {
                now.set(boundary);
            }
        });
        var transport = attestingTransport();
        var provisioner = new ExternalRuntimeProvisioner(client, "provider-a", Duration.ofSeconds(5), transport);
        var scratch = new RuntimeScope("tenant", "workspace", "1", "/workspace", "sha256:" + "a".repeat(64), "session");
        try (var broker = broker(scratch, provisioner, transport, clock)) {
            var evidence = broker.requireDeploymentEvidence(TARGET);
            denied(broker.warm("harness"));
            assertEquals(0, provisions.get());
            evidence.replace(1, new Snapshot(TARGET, END, boundary));
            var original = await(broker.warm("harness"));
            expire.set(true);
            denied(broker.warm("harness"));
            evidence.replace(2, VALID);
            var reused = await(broker.warm("harness"));
            assertEquals(original.getLease().getLeaseId(), reused.getLease().getLeaseId());
            assertEquals(1, provisions.get());
        }
    }

    private static RuntimeTransport attestingTransport() {
        var transport = mock(RuntimeTransport.class);
        when(transport.attest(any(), any(), any())).thenAnswer(invocation -> {
            var lease = invocation.getArgument(0, RuntimeLease.class);
            var request = invocation.getArgument(1, RuntimeProvisionRequest.class);
            var seed = invocation.getArgument(2, RuntimeProvisionSeed.class);
            return completedFuture(new RuntimeAttestation(lease.getRuntimeInstanceId(),
                    seed.getGatewayIncarnation(), lease.getLeaseId(), lease.getEpoch(),
                    request.getScope(), seed.getProvisionRequestId(), request.getStorageId()));
        });
        return transport;
    }

    private static ExternalRuntimeClient externalClient(AtomicInteger provisions, Runnable onObserve) {
        return new ExternalRuntimeClient() {
            @Override
            public CompletionStage<Map<String, Object>> provision(Map<String, Object> request) {
                provisions.incrementAndGet();
                return completedFuture(Map.of("protocolVersion", 1,
                        "handle", request.get("handle"), "endpoint", "http://127.0.0.1:43190"));
            }

            @Override
            public CompletionStage<Map<String, Object>> observe(Map<String, Object> request) {
                onObserve.run();
                return completedFuture(Map.of("protocolVersion", 1, "state", "RUNNING",
                        "endpoint", "http://127.0.0.1:43190"));
            }

            @Override
            public CompletionStage<Map<String, Object>> reattach(Map<String, Object> request) {
                return failedFuture(new AssertionError("Unexpected reattach"));
            }
        };
    }

    @Test
    void externalWorkspacePreservesFirstHandleForSameSeedRetryAfterWithdrawal() throws Exception {
        var clock = mock(Clock.class);
        when(clock.instant()).thenReturn(START);
        var transport = attestingTransport();
        var evidence = new AtomicReference<DeploymentEvidence>();
        var lookups = new AtomicInteger();
        var provisions = new AtomicInteger();
        var registration = new ExternalStorageRegistry.RegisteredExternalStorage(
                "provider-a", "physical-a", 1, "workspace", "/alias/workspace", "/workspace");
        ExternalStorageRegistry registry = (tenant, alias) -> {
            if (lookups.incrementAndGet() == 2) {
                evidence.get().replace(2, null);
            }
            return "workspace".equals(alias) ? Optional.of(registration) : Optional.empty();
        };
        var client = externalClient(provisions, () -> { });
        var provisioner = new ExternalWorkspaceProvisioner(client, registry, "provider-a", Duration.ofSeconds(5));
        try (var broker = broker(EXTERNAL_SCOPE, provisioner, transport, clock)) {
            evidence.set(broker.requireDeploymentEvidence(TARGET));
            evidence.get().replace(1, VALID);
            denied(broker.warm("harness"));
            var pending = await(broker.findBindingForHarnessSession("tenant", "harness"));
            assertEquals(RuntimeBindingRecord.State.PROVISIONING, pending.getState());
            assertNotNull(pending.getResourceHandle());
            assertEquals(0, provisions.get());

            evidence.get().replace(3, VALID);
            var ready = await(broker.warm("harness"));
            assertEquals(RuntimeBindingRecord.State.READY, ready.getState());
            assertEquals(1, provisions.get());
            assertEquals(pending.getResourceHandle(), ready.getResourceHandle());
            assertEquals(pending.getProvisionSeed().getProvisionRequestId(),
                    ready.getProvisionSeed().getProvisionRequestId());
        }
    }

    private static RuntimeBrokerService broker(RuntimeScope scope, RuntimeProvisioner provisioner,
            RuntimeTransport transport, Clock clock) {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:" + UUID.randomUUID() + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        ManagedSchema.initialize(source);
        return new RuntimeBrokerService(id -> completedFuture(scope), provisioner, transport,
                new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32])),
                new JdbcRuntimeSessionRepository(source), new JdbcToolExecutionRepository(source), "broker",
                Duration.ofMinutes(1), Duration.ofMinutes(1), clock, () -> UUID.randomUUID().toString());
    }

    private static <T> T await(CompletionStage<T> stage) throws Exception {
        return stage.toCompletableFuture().get(10, TimeUnit.SECONDS);
    }

    private static void denied(CompletionStage<?> operation) {
        var failure = assertThrows(CompletionException.class, () -> operation.toCompletableFuture().join());
        assertEquals("runtime_deployment_evidence_required",
                assertInstanceOf(RuntimeBrokerException.class, failure.getCause()).getCode());
    }
}
