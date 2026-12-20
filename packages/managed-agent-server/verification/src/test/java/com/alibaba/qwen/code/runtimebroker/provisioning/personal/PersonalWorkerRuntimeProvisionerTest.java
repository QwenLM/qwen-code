package com.alibaba.qwen.code.runtimebroker.provisioning.personal;

import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.RelayResponse;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.WorkerNode;
import com.alibaba.qwen.code.runtimebroker.RuntimeObservation;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeRecoveryEvidence;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import com.alibaba.qwen.code.runtimebroker.spi.PersonalWorkerRelayPort;
import org.junit.jupiter.api.Test;

import java.lang.reflect.Proxy;
import java.util.List;
import java.util.Map;
import java.util.concurrent.TimeUnit;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;

class PersonalWorkerRuntimeProvisionerTest {
    private static final RuntimeScope SCOPE =
            new RuntimeScope(
                    "tenant-1",
                    "workspace-1",
                    "1",
                    "/workspace",
                    WorkspaceExecutionProfile.CAPABILITY_DIGEST,
                    "session");
    private static final RuntimeProvisionRequest REQUEST =
            new RuntimeProvisionRequest(
                    SCOPE, "harness-1", RuntimeProviderKinds.PERSONAL_WORKER, "storage-1");
    private static final RuntimeProvisionSeed SEED =
            new RuntimeProvisionSeed(
                    "prov-1", "rt-1", "inc-1", "lease-1", 1L, "token-1");
    private static final RuntimeResourceHandle HANDLE =
            new RuntimeResourceHandle(
                    RuntimeProviderKinds.PERSONAL_WORKER, 1, Map.of("nodeId", "node-1"));
    private static final WorkerNode NODE =
            new WorkerNode(
                    "tenant-1",
                    "alice",
                    "node-1",
                    "Box",
                    "hash",
                    1L,
                    PersonalWorkerModels.NODE_ACTIVE,
                    PersonalWorkerModels.ONLINE,
                    "conn-1",
                    "boot-1",
                    "host-1",
                    1,
                    "0.31.0",
                    "linux",
                    List.of("files/1"),
                    List.of("/workspace"),
                    1L,
                    1L,
                    0L,
                    1L,
                    1L);

    @Test
    void absentReplyForAnotherRuntimeKeepsBindingUnknown() throws Exception {
        RuntimeObservation observation =
                reconcile("{\"state\":\"absent\",\"runtimeInstanceId\":\"rt-other\"}");
        assertEquals(RuntimeObservation.Outcome.UNKNOWN, observation.getOutcome());
    }

    @Test
    void absentReplyWithoutRuntimeIdentityKeepsBindingUnknown() throws Exception {
        RuntimeObservation observation =
                reconcile("{\"state\":\"absent\"}");
        assertEquals(RuntimeObservation.Outcome.UNKNOWN, observation.getOutcome());
    }

    @Test
    void unreadableObserveReplyKeepsBindingUnknown() throws Exception {
        RuntimeObservation observation = reconcile("not-json");
        assertEquals(RuntimeObservation.Outcome.UNKNOWN, observation.getOutcome());
    }

    @Test
    void aliveReplyForAnotherIncarnationKeepsBindingUnknown() throws Exception {
        RuntimeObservation observation =
                reconcile(
                        "{\"state\":\"alive\",\"runtimeInstanceId\":\"rt-1\","
                                + "\"runtimeIncarnation\":\"inc-other\"}");
        assertEquals(RuntimeObservation.Outcome.UNKNOWN, observation.getOutcome());
    }

    @Test
    void matchingAbsentReplyReportsLossAndWriterStopEvidence() throws Exception {
        RuntimeObservation observation =
                reconcile("{\"state\":\"absent\",\"runtimeInstanceId\":\"rt-1\"}");
        assertEquals(RuntimeObservation.Outcome.NOT_FOUND, observation.getOutcome());
        assertNotNull(observation.getLossEvidence());
        assertEquals(
                RuntimeRecoveryEvidence.Fact.JOURNAL_LOST,
                observation.getLossEvidence().fact());
        assertNotNull(observation.getStopEvidence());
        assertEquals(
                RuntimeRecoveryEvidence.Fact.WRITERS_STOPPED,
                observation.getStopEvidence().fact());
    }

    private static RuntimeObservation reconcile(String responseBody) throws Exception {
        PersonalWorkerRelayPort relay = new PersonalWorkerRelayPort() {
            @Override
            public WorkerNode findNode(String tenantId, String nodeId) {
                return NODE;
            }

            @Override
            public PersonalWorkerStorage findStorage(
                    String tenantId, String workspaceId, String storageId) {
                return null;
            }

            @Override
            public RelayResponse send(
                    String tenantId,
                    String nodeId,
                    String bindingId,
                    long runtimeGeneration,
                    String kind,
                    String method,
                    String path,
                    Map<String, String> headers,
                    String bodyPayload,
                    java.time.Duration timeout) {
                return new RelayResponse(
                        "relay-1",
                        200,
                        Map.of("content-type", "application/json"),
                        responseBody,
                        null);
            }
        };
        RuntimeTransport transport =
                (RuntimeTransport)
                        Proxy.newProxyInstance(
                                RuntimeTransport.class.getClassLoader(),
                                new Class<?>[] {RuntimeTransport.class},
                                (proxy, method, args) -> {
                                    throw new AssertionError(
                                            "Unexpected transport call: " + method.getName());
                                });
        RuntimeProvisioner provisioner =
                new PersonalWorkerRuntimeProvisioner(relay, transport, null);
        try {
            return provisioner
                    .reconcile(REQUEST, SEED, HANDLE, null)
                    .toCompletableFuture()
                    .get(5, TimeUnit.SECONDS);
        } finally {
            provisioner.close();
        }
    }
}
