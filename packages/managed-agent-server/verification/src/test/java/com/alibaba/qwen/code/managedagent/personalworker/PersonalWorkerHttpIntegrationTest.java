package com.alibaba.qwen.code.managedagent.personalworker;

import com.alibaba.qwen.code.managedagent.ManagedAgentServerApplication;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.AuthenticatedWorkerNode;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.RelayRequest;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.WorkerPollCommand;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.WorkerReplyCommand;
import com.alibaba.qwen.code.runtimebroker.RuntimeAttestation;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.adapter.PersonalWorkerHttpAdapter;
import com.alibaba.qwen.code.runtimebroker.adapter.WorkerHttpAdapter;
import com.alibaba.qwen.code.runtimebroker.protocol.ManagedContextProtocol;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import com.alibaba.qwen.code.runtimebroker.provisioning.personal.PersonalWorkerRuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.spi.RuntimeBackendSelection;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.MediaType;
import org.springframework.test.web.servlet.MockMvc;

import java.net.http.HttpClient;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.delete;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

@SpringBootTest(
        classes = ManagedAgentServerApplication.class,
        properties = {
            "spring.datasource.url=jdbc:h2:mem:pw-http-test;MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
            "spring.datasource.driver-class-name=org.h2.Driver",
            "spring.datasource.username=sa",
            "spring.datasource.password=",
            "server.address=127.0.0.1",
            "qwen.managed-agent.auth.mode=open",
            "qwen.managed-agent.trusted-actor-header=X-Qwen-Actor-Id",
            "qwen.managed-agent.personal-worker.enabled=true",
            "qwen.managed-agent.runtime-broker.enabled=false",
            "qwen.managed-agent.runtime-broker.credential-key-id=k-http",
            "qwen.managed-agent.runtime-broker.credential-key=MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY="
        })
@AutoConfigureMockMvc
class PersonalWorkerHttpIntegrationTest {
    private static final TypeReference<Map<String, Object>> MAP_TYPE = new TypeReference<>() {};

    @Autowired private MockMvc mockMvc;
    @Autowired private ObjectMapper objectMapper;
    @Autowired private PersonalWorkerNodeService nodeService;
    @Autowired private PersonalWorkerRelayService relayService;

    @Test
    void backendSelectionSupportsStandaloneAndCoexistenceWithLocalAndExternal() {
        ManagedAgentProperties standalone = new ManagedAgentProperties();
        standalone.getRuntimeBroker().setEnabled(true);
        standalone.getRuntimeBroker().setProvisioner(RuntimeProviderKinds.PERSONAL_WORKER);
        assertThat(RuntimeBackendSelection.from(standalone).kinds())
                .containsExactly(RuntimeProviderKinds.PERSONAL_WORKER);

        ManagedAgentProperties withExternal = new ManagedAgentProperties();
        withExternal.getRuntimeBroker().setEnabled(true);
        withExternal.getRuntimeBroker().setProvisioner(RuntimeProviderKinds.EXTERNAL_WORKSPACE);
        withExternal.getPersonalWorker().setEnabled(true);
        assertThat(RuntimeBackendSelection.from(withExternal).kinds())
                .containsExactlyInAnyOrder(
                        RuntimeProviderKinds.EXTERNAL_WORKSPACE,
                        RuntimeProviderKinds.PERSONAL_WORKER);

        ManagedAgentProperties withLocal = new ManagedAgentProperties();
        withLocal.getRuntimeBroker().setEnabled(true);
        withLocal.getRuntimeBroker().setProvisioner(RuntimeProviderKinds.LOCAL_PROCESS);
        withLocal.getPersonalWorker().setEnabled(true);
        assertThat(RuntimeBackendSelection.from(withLocal).kinds())
                .containsExactlyInAnyOrder(
                        RuntimeProviderKinds.LOCAL_PROCESS, RuntimeProviderKinds.PERSONAL_WORKER);

        // Synthetic origins remain collision-free across long common prefixes and case differences
        String longPrefix = "rt-personal-worker-very-long-shared-prefix-0123456789abcdef-";
        assertThat(PersonalWorkerHttpAdapter.syntheticOrigin(longPrefix + "a"))
                .isNotEqualTo(PersonalWorkerHttpAdapter.syntheticOrigin(longPrefix + "b"));
        assertThat(PersonalWorkerHttpAdapter.syntheticOrigin("rt-Case-A"))
                .isNotEqualTo(PersonalWorkerHttpAdapter.syntheticOrigin("rt-case-a"));
    }

    @Test
    void fullHttpPairingDirectoryProbeWorkspaceRegistrationAndRuntimeAttestationOverRelay()
            throws Exception {
        // 1. Device Flow start (anonymous outbound from NAT machine)
        String startBody =
                mockMvc.perform(
                                post("/v1/worker/v1/pairing/start")
                                        .contentType(MediaType.APPLICATION_JSON)
                                        .content(
                                                "{\"displayName\":\"Alice Laptop\",\"platform\":\"darwin\","
                                                        + "\"clientVersion\":\"0.31.0\",\"protocolVersion\":1}"))
                        .andExpect(status().isOk())
                        .andReturn()
                        .getResponse()
                        .getContentAsString();
        Map<String, Object> started = objectMapper.readValue(startBody, MAP_TYPE);
        String deviceCode = (String) started.get("deviceCode");
        String userCode = (String) started.get("userCode");

        // 2. Owner approves in Web Shell
        mockMvc.perform(
                        post("/api/agent/web-shell/v1/personal-workers/pairings/approve")
                                .header("X-Qwen-Tenant-Id", "tenant-1")
                                .header("X-Qwen-Actor-Id", "alice")
                                .contentType(MediaType.APPLICATION_JSON)
                                .content("{\"userCode\":\"" + userCode + "\"}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.state").value("APPROVED"));

        // 3. Worker polls and receives device token once
        String pollBody =
                mockMvc.perform(
                                post("/v1/worker/v1/pairing/poll")
                                        .contentType(MediaType.APPLICATION_JSON)
                                        .content("{\"deviceCode\":\"" + deviceCode + "\"}"))
                        .andExpect(status().isOk())
                        .andExpect(jsonPath("$.status").value("approved"))
                        .andReturn()
                        .getResponse()
                        .getContentAsString();
        Map<String, Object> polled = objectMapper.readValue(pollBody, MAP_TYPE);
        String nodeId = (String) polled.get("nodeId");
        String deviceToken = (String) polled.get("deviceToken");
        assertThat(deviceToken).startsWith("qw_wrk_");

        // 4. Unauthenticated worker poll is rejected with 401
        mockMvc.perform(
                        post("/v1/worker/v1/poll")
                                .contentType(MediaType.APPLICATION_JSON)
                                .content("{\"connectionId\":\"c1\",\"waitMillis\":0}"))
                .andExpect(status().isUnauthorized());

        // 5. Cross-actor GET returns 404
        mockMvc.perform(
                        get("/v1/agents/personal-workers/" + nodeId)
                                .header("X-Qwen-Tenant-Id", "tenant-1")
                                .header("X-Qwen-Actor-Id", "bob"))
                .andExpect(status().isNotFound());

        // 6. Worker registers online via /v1/worker/v1/poll
        mockMvc.perform(
                        post("/v1/worker/v1/poll")
                                .header("Authorization", "Bearer " + deviceToken)
                                .contentType(MediaType.APPLICATION_JSON)
                                .content(
                                        "{\"connectionId\":\"conn-http-1\",\"agentBootId\":\"boot-1\","
                                                + "\"protocolVersion\":1,\"clientVersion\":\"0.31.0\","
                                                + "\"platform\":\"darwin\",\"capabilities\":[\"files/1\",\"fg-shell/1\"],"
                                                + "\"allowedRoots\":[\"/Users/alice/projects\"],\"waitMillis\":0}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.nodeId").value(nodeId));

        // 7. Register Workspace via WebShell endpoint while simulated worker answers register-storage
        ExecutorService workerPool = Executors.newSingleThreadExecutor();
        try {
            AuthenticatedWorkerNode auth = nodeService.authenticateBearerToken(deviceToken);
            Future<String> registerCall =
                    workerPool.submit(
                            () ->
                                    mockMvc.perform(
                                                    post(
                                                                    "/api/agent/web-shell/v1/personal-workers/workspaces/register")
                                                            .header("X-Qwen-Tenant-Id", "tenant-1")
                                                            .header("X-Qwen-Actor-Id", "alice")
                                                            .contentType(MediaType.APPLICATION_JSON)
                                                            .content(
                                                                    "{\"nodeId\":\""
                                                                            + nodeId
                                                                            + "\",\"path\":\"/Users/alice/projects/demo\","
                                                                            + "\"displayName\":\"Demo Repo\"}"))
                                            .andExpect(status().isOk())
                                            .andReturn()
                                            .getResponse()
                                            .getContentAsString());

            List<RelayRequest> claimed =
                    relayService.poll(
                            auth,
                            new WorkerPollCommand(
                                    "conn-http-1",
                                    "boot-1",
                                    "host-1",
                                    1,
                                    "0.31.0",
                                    "darwin",
                                    List.of("files/1", "fg-shell/1"),
                                    List.of("/Users/alice/projects"),
                                    4,
                                    3000L));
            assertThat(claimed).hasSize(1);
            assertThat(claimed.getFirst().kind()).isEqualTo(PersonalWorkerModels.KIND_REGISTER_STORAGE);
            relayService.reply(
                    auth,
                    claimed.getFirst().requestId(),
                    new WorkerReplyCommand(
                            "conn-http-1",
                            200,
                            Map.of("content-type", "application/json"),
                            "{\"allowed\":true,\"canonicalRoot\":\"/Users/alice/projects/demo\",\"markerId\":\"m1\"}",
                            null));

            Map<String, Object> registered =
                    objectMapper.readValue(registerCall.get(5, TimeUnit.SECONDS), MAP_TYPE);
            String workspaceId = (String) registered.get("workspaceId");
            String storageId = (String) registered.get("storageId");
            assertThat(workspaceId).startsWith("ws_");
            assertThat(storageId).startsWith("pw_");

            // 8. Provision + attest over PersonalWorkerHttpAdapter + HttpRuntimeTransport
            try (PersonalWorkerHttpAdapter pwAdapter =
                    new PersonalWorkerHttpAdapter(
                            WorkerHttpAdapter.fromHttpClient(HttpClient.newHttpClient()),
                            relayService)) {
                HttpRuntimeTransport transport = new HttpRuntimeTransport(pwAdapter);
                PersonalWorkerRuntimeProvisioner provisioner =
                        new PersonalWorkerRuntimeProvisioner(relayService, transport, pwAdapter);
                try {
                    RuntimeScope scope =
                            new RuntimeScope(
                                    "tenant-1",
                                    workspaceId,
                                    "1",
                                    "/Users/alice/projects/demo",
                                    WorkspaceExecutionProfile.CAPABILITY_DIGEST,
                                    "session");
                    RuntimeProvisionRequest provReq =
                            new RuntimeProvisionRequest(
                                    scope, "iso-1", RuntimeProviderKinds.PERSONAL_WORKER, storageId);
                    RuntimeProvisionSeed seed =
                            new RuntimeProvisionSeed(
                                    "prov-" + UUID.randomUUID(),
                                    "rt-" + UUID.randomUUID(),
                                    "inc-" + UUID.randomUUID(),
                                    "lease-" + UUID.randomUUID(),
                                    1L,
                                    "tok-" + UUID.randomUUID());

                    Future<RuntimeLease> leaseFuture =
                            provisioner.provision(provReq, seed).toCompletableFuture();
                    List<RelayRequest> provClaimed =
                            relayService.poll(
                                    auth,
                                    new WorkerPollCommand(
                                            "conn-http-1",
                                            "boot-1",
                                            "host-1",
                                            1,
                                            "0.31.0",
                                            "darwin",
                                            List.of("files/1", "fg-shell/1"),
                                            List.of("/Users/alice/projects"),
                                            4,
                                            3000L));
                    assertThat(provClaimed).hasSize(1);
                    assertThat(provClaimed.getFirst().kind())
                            .isEqualTo(PersonalWorkerModels.KIND_PROVISION);
                    String readyJson =
                            objectMapper.writeValueAsString(
                                    Map.of(
                                            "runtimeInstanceId", seed.getProvisionalRuntimeId(),
                                            "runtimeIncarnation", seed.getGatewayIncarnation(),
                                            "leaseId", seed.getLeaseId(),
                                            "epoch", seed.getEpoch()));
                    relayService.reply(
                            auth,
                            provClaimed.getFirst().requestId(),
                            new WorkerReplyCommand(
                                    "conn-http-1",
                                    200,
                                    Map.of("content-type", "application/json"),
                                    readyJson,
                                    null));

                    RuntimeLease lease = leaseFuture.get(5, TimeUnit.SECONDS);
                    assertThat(lease.getEndpoint().getHost())
                            .endsWith(PersonalWorkerHttpAdapter.HOST_SUFFIX);

                    // Attest through standard HttpRuntimeTransport -> PersonalWorkerHttpAdapter -> outbound relay!
                    ManagedContextProtocol.Boot expectedBoot =
                            ManagedContextProtocol.boot(provReq, seed, null, null);
                    Future<RuntimeAttestation> attestFuture =
                            transport.attest(lease, provReq, seed).toCompletableFuture();
                    List<RelayRequest> attestClaimed =
                            relayService.poll(
                                    auth,
                                    new WorkerPollCommand(
                                            "conn-http-1",
                                            "boot-1",
                                            "host-1",
                                            1,
                                            "0.31.0",
                                            "darwin",
                                            List.of("files/1", "fg-shell/1"),
                                            List.of("/Users/alice/projects"),
                                            4,
                                            3000L));
                    assertThat(attestClaimed).hasSize(1);
                    assertThat(attestClaimed.getFirst().kind())
                            .isEqualTo(PersonalWorkerModels.KIND_RUNTIME_HTTP);
                    assertThat(attestClaimed.getFirst().path())
                            .isEqualTo(ManagedContextProtocol.ATTEST_PATH);
                    String attestRespJson =
                            objectMapper.writeValueAsString(
                                    ManagedContextProtocol.attestationResponse(
                                            expectedBoot.toWire()));
                    relayService.reply(
                            auth,
                            attestClaimed.getFirst().requestId(),
                            new WorkerReplyCommand(
                                    "conn-http-1",
                                    200,
                                    Map.of(
                                            "Content-Type", "application/json",
                                            "Cache-Control", "no-store"),
                                    attestRespJson,
                                    null));

                    RuntimeAttestation attested = attestFuture.get(5, TimeUnit.SECONDS);
                    assertThat(attested.getRuntimeInstanceId())
                            .isEqualTo(seed.getProvisionalRuntimeId());
                    assertThat(attested.getLeaseId()).isEqualTo(seed.getLeaseId());
                } finally {
                    provisioner.close();
                }
            }
        } finally {
            workerPool.shutdownNow();
        }

        // 9. Revoking node via Public API immediately rejects the worker's next poll with 401
        mockMvc.perform(
                        delete("/v1/agents/personal-workers/" + nodeId)
                                .header("X-Qwen-Tenant-Id", "tenant-1")
                                .header("X-Qwen-Actor-Id", "alice"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.state").value("REVOKED"));

        mockMvc.perform(
                        post("/v1/worker/v1/poll")
                                .header("Authorization", "Bearer " + deviceToken)
                                .contentType(MediaType.APPLICATION_JSON)
                                .content("{\"connectionId\":\"conn-http-1\",\"waitMillis\":0}"))
                .andExpect(status().isUnauthorized());
    }
}
