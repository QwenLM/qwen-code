package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.api.HarnessWorkController;
import com.alibaba.qwen.code.managedagent.api.TenantContextFilter;
import com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy;
import org.junit.jupiter.api.Test;
import org.springframework.boot.autoconfigure.AutoConfigurations;
import org.springframework.boot.autoconfigure.jackson.JacksonAutoConfiguration;
import org.springframework.boot.autoconfigure.task.TaskSchedulingAutoConfiguration;
import org.springframework.boot.autoconfigure.web.servlet.WebMvcAutoConfiguration;
import org.springframework.boot.test.context.runner.WebApplicationContextRunner;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.MediaType;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.asyncDispatch;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.request;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

class ManagedAgentInternalEmbeddingTest {
    private WebApplicationContextRunner runner() {
        return new WebApplicationContextRunner()
                .withConfiguration(AutoConfigurations.of(JacksonAutoConfiguration.class,
                        TaskSchedulingAutoConfiguration.class, WebMvcAutoConfiguration.class,
                        org.springframework.boot.autoconfigure.http.HttpMessageConvertersAutoConfiguration.class))
                .withUserConfiguration(ManagedAgentConfiguration.class, ManagedAgentInternalConfiguration.class, Host.class)
                .withPropertyValues("qwen.managed-agent.datasource.url=jdbc:h2:mem:internal-" + UUID.randomUUID()
                                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
                        "qwen.managed-agent.session-store.enabled=true",
                        "spring.jackson.property-naming-strategy=SNAKE_CASE");
    }

    @Test
    void refusesUnboundCallbacks() {
        runner().run(context -> {
            assertThat(context).hasFailed();
            assertThat(context.getStartupFailure()).hasStackTraceContaining("Embedded callbacks require");
        });
    }

    @Test
    void authenticatesInternalWriterAndPreservesHostSerializationAndAdvice() {
        runner().withPropertyValues("qwen.managed-agent.session-store.binding-key=" + "k".repeat(32)).run(context -> {
            assertThat(context).hasNotFailed();
            var mvc = MockMvcBuilders.webAppContextSetup(context)
                    .addFilters(context.getBean(TenantContextFilter.class)).build();
            mvc.perform(get("/host")).andExpect(status().isOk()).andExpect(jsonPath("$.host_value").value("host"));
            String endpoint = "/internal/managed-session-store/v1/sessions/session/writers:acquire";
            String body = "{\"workspaceId\":\"workspace\",\"writerId\":\"writer\",\"leaseMillis\":30000}";
            mvc.perform(post(endpoint).header("X-Qwen-Tenant-Id", "tenant")
                            .header("X-Qwen-Managed-Writer-Token", "forged").contentType(MediaType.APPLICATION_JSON).content(body))
                    .andExpect(status().is4xxClientError());
            String token = context.getBean(WriterCredentialPolicy.class).issue("tenant", "workspace", "session");
            mvc.perform(post(endpoint).header("X-Qwen-Tenant-Id", "tenant")
                            .header("X-Qwen-Managed-Writer-Token", token).contentType(MediaType.APPLICATION_JSON).content(body))
                    .andExpect(status().isOk()).andExpect(jsonPath("$.writerGeneration").exists());
            assertThat(context.containsBean("managedAgentController")).isFalse();
        });
    }

    @Test
    void hostPublicRouteMustRemainAccessible() {
        runner().withPropertyValues("qwen.managed-agent.session-store.binding-key=" + "k".repeat(32)).run(context -> {
            var mvc = MockMvcBuilders.webAppContextSetup(context)
                    .addFilters(context.getBean(TenantContextFilter.class)).build();
            mvc.perform(get("/v1/agents")).andExpect(status().isOk());
        });
    }

    @Test
    void mountsTheInternalAutomationRoutesWithBodyValidation() {
        runner().withPropertyValues("qwen.managed-agent.session-store.binding-key=" + "k".repeat(32)).run(context -> {
            assertThat(context).hasNotFailed();
            var mvc = MockMvcBuilders.webAppContextSetup(context)
                    .addFilters(context.getBean(TenantContextFilter.class)).build();
            String token = context.getBean(WriterCredentialPolicy.class).issue("tenant", "workspace", "session");
            String endpoint = "/internal/managed-session-store/v1/sessions/session/automations:list";
            // A body missing writerId must answer the validation 400, not Spring's
            // routing 404: the embedded deployment mounts the automation controller
            // through the explicit @Import (the api package stays out of the scan),
            // and dropping it from that list kills the fixed-interval /loop routes.
            String body = "{\"workspaceId\":\"workspace\",\"writerGeneration\":1}";
            mvc.perform(post(endpoint).header("X-Qwen-Tenant-Id", "tenant")
                            .header("X-Qwen-Managed-Writer-Token", token).contentType(MediaType.APPLICATION_JSON).content(body))
                    .andExpect(status().isBadRequest())
                    .andExpect(jsonPath("$.error.code").value("invalid_request"));
        });
    }

    @Test
    void mountsTheInternalPrRecordRouteWithControllerValidation() {
        runner().withPropertyValues("qwen.managed-agent.session-store.binding-key=" + "k".repeat(32)).run(context -> {
            assertThat(context).hasNotFailed();
            var mvc = MockMvcBuilders.webAppContextSetup(context)
                    .addFilters(context.getBean(TenantContextFilter.class)).build();
            String token = context.getBean(WriterCredentialPolicy.class).issue("tenant", "workspace", "session");
            String endpoint = "/internal/managed-session-store/v1/sessions/session/prs:record";
            String body = "{\"workspaceId\":\"workspace\",\"writerId\":\"writer\","
                    + "\"writerGeneration\":1,\"prs\":[]}";
            mvc.perform(post(endpoint).header("X-Qwen-Tenant-Id", "tenant")
                            .header("X-Qwen-Managed-Writer-Token", "forged")
                            .contentType(MediaType.APPLICATION_JSON).content(body))
                    .andExpect(status().is4xxClientError());
            mvc.perform(post(endpoint).header("X-Qwen-Tenant-Id", "tenant")
                            .header("X-Qwen-Managed-Writer-Token", token)
                            .contentType(MediaType.APPLICATION_JSON).content("{\"writerGeneration\":1,\"prs\":[]}"))
                    .andExpect(status().isBadRequest())
                    .andExpect(jsonPath("$.error.code").value("invalid_request"));
        });
    }

    @Test
    void mountsTheInternalSessionImportRoutesWithCredentialCheck() {
        runner().withPropertyValues("qwen.managed-agent.session-store.binding-key=" + "k".repeat(32)).run(context -> {
            assertThat(context).hasNotFailed();
            var mvc = MockMvcBuilders.webAppContextSetup(context)
                    .addFilters(context.getBean(TenantContextFilter.class)).build();
            String endpoint = "/internal/managed-session-store/v1/session-imports/imp_embed_1/heartbeat";
            String body = "{\"workspaceId\":\"workspace\",\"claimGeneration\":1,"
                    + "\"phase\":\"INDEXING\",\"processedBytes\":0,\"totalBytes\":10}";
            // Forged Bearer token must answer 403 import_credential_invalid, not Spring's routing 404.
            mvc.perform(post(endpoint).header("X-Qwen-Tenant-Id", "tenant")
                            .header("Authorization", "Bearer forged")
                            .contentType(MediaType.APPLICATION_JSON).content(body))
                    .andExpect(status().isForbidden())
                    .andExpect(jsonPath("$.error.code").value("import_credential_invalid"));
            String token = context.getBean(WriterCredentialPolicy.class)
                    .sessionImportToken("tenant", "imp_embed_1", 1L);
            mvc.perform(post(endpoint).header("X-Qwen-Tenant-Id", "tenant")
                            .header("Authorization", "Bearer " + token)
                            .contentType(MediaType.APPLICATION_JSON).content(body))
                    .andExpect(status().isConflict())
                    .andExpect(jsonPath("$.error.code").value("session_import_disabled"));
        });
    }

    @Test
    void mountsHarnessWorkRoutesIsolatedFromStrictAndSnakeCaseHostJacksonConfig() {
        String digest = "sha256:" + "a".repeat(64);
        runner().withUserConfiguration(HarnessWorkController.class)
                .withPropertyValues(
                        "qwen.managed-agent.session-store.binding-key=" + "k".repeat(32),
                        "qwen.managed-agent.harness.token=test-harness-token",
                        "qwen.managed-agent.harness.capability-digest=" + digest,
                        "spring.jackson.deserialization.fail-on-unknown-properties=true")
                .run(context -> {
                    assertThat(context).hasNotFailed();
                    var mvc = MockMvcBuilders.webAppContextSetup(context)
                            .addFilters(context.getBean(TenantContextFilter.class)).build();
                    // Host routes keep both SNAKE_CASE and strict FAIL_ON_UNKNOWN_PROPERTIES.
                    mvc.perform(get("/host"))
                            .andExpect(status().isOk())
                            .andExpect(jsonPath("$.host_value").value("host"));
                    mvc.perform(post("/host")
                                    .contentType(MediaType.APPLICATION_JSON)
                                    .content("{\"host_value\":\"ok\",\"unknown_field\":1}"))
                            .andExpect(status().isBadRequest());

                    // Hosted Harness poll sends camelCase fields plus forward-compatible additions
                    // such as freeImportSlots; it must stay isolated from the host's Jackson settings.
                    String pollBody = "{\"instanceId\":\"pod-a\",\"bootId\":\"boot-a\","
                            + "\"capabilityDigest\":\"" + digest + "\","
                            + "\"features\":[\"work-pull/1\",\"harness-pool-owner/1\","
                            + "\"harness-instance-lifecycle/1\",\"holder-channel/1\","
                            + "\"event-ingest/1\",\"first-placement/1\",\"boot-lease/1\"],"
                            + "\"freeSlots\":2,\"preparationSlots\":1,\"freeImportSlots\":2,"
                            + "\"waitMillis\":0,\"capabilities\":{\"v\":1},"
                            + "\"startedClaims\":[{\"tenantId\":\"t\",\"sessionId\":\"s\","
                            + "\"placementEpoch\":1,\"futureClaimField\":true}],"
                            + "\"suspension\":{\"cleanSuspensions\":0,\"futureMetric\":1},"
                            + "\"futureTopLevelField\":true}";
                    var pollResult = mvc.perform(post("/internal/managed-harness-work/v1/poll")
                                    .header("Authorization", "Bearer test-harness-token")
                                    .contentType(MediaType.APPLICATION_JSON)
                                    .content(pollBody))
                            .andExpect(request().asyncStarted())
                            .andReturn();
                    mvc.perform(asyncDispatch(pollResult))
                            .andExpect(status().isOk())
                            .andExpect(jsonPath("$.claims").isArray())
                            .andExpect(jsonPath("$.requests").isArray())
                            .andExpect(jsonPath("$.bootLeaseEpoch").isNumber())
                            .andExpect(jsonPath("$.boot_lease_epoch").doesNotExist());

                    String abandonBody = "{\"tenantId\":\"t\",\"sessionId\":\"s\","
                            + "\"placementEpoch\":1,\"instanceId\":\"pod-a\",\"bootId\":\"boot-a\","
                            + "\"futureReason\":\"skew\"}";
                    mvc.perform(post("/internal/managed-harness-work/v1/claims:abandon")
                                    .header("Authorization", "Bearer test-harness-token")
                                    .contentType(MediaType.APPLICATION_JSON)
                                    .content(abandonBody))
                            .andExpect(status().isNoContent());

                    String replyBody = "{\"tenantId\":\"t\",\"instanceId\":\"pod-a\","
                            + "\"bootId\":\"boot-a\",\"status\":200,\"headers\":{},"
                            + "\"body\":\"\",\"futureReplyField\":true}";
                    mvc.perform(post("/internal/managed-harness-work/v1/requests/req-1:reply")
                                    .header("Authorization", "Bearer test-harness-token")
                                    .contentType(MediaType.APPLICATION_JSON)
                                    .content(replyBody))
                            .andExpect(status().isConflict())
                            .andExpect(jsonPath("$.error.code").value("harness_request_not_open"));
                });
    }

    record HostResponse(String hostValue) { }

    @Configuration(proxyBeanMethods = false)
    static class Host {
        @Bean
        HostController hostController() {
            return new HostController();
        }
    }

    @RestController
    static class HostController {
        @GetMapping({"/host", "/v1/agents"})
        HostResponse response() {
            return new HostResponse("host");
        }

        @PostMapping("/host")
        HostResponse echo(@RequestBody HostResponse body) {
            return body;
        }
    }
}
