package com.alibaba.qwen.code.managedagent.api;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.test.context.TestPropertySource;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;

import java.nio.charset.StandardCharsets;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.hamcrest.Matchers.containsString;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

@SpringBootTest
@AutoConfigureMockMvc
@TestPropertySource(properties = {
        "spring.datasource.url=jdbc:h2:mem:managed-ops-s5-ui;MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
        "spring.datasource.driver-class-name=org.h2.Driver",
        "spring.datasource.username=sa",
        "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false",
        "qwen.managed-agent.runtime-broker.enabled=false",
        "qwen.managed-agent.dispatch.enabled=false",
        "qwen.managed-agent.events.enabled=false",
        "server.address=127.0.0.1",
        "qwen.managed-agent.runtime-broker.token=ops-console-secret"
})
class ManagedOpsConsoleControllerTest {
    private static final String BASE = "/internal/managed-ops/v1/ui";
    private static final String TOKEN = "ops-console-secret";

    @Autowired
    private MockMvc mvc;

    @Test
    void consoleEndpointsRejectMissingWrongTokenAndNonLoopbackWith403() throws Exception {
        for (String path : List.of(BASE, BASE + "/styles.css", BASE + "/app.js")) {
            mvc.perform(get(path))
                    .andExpect(status().isForbidden())
                    .andExpect(jsonPath("$.error.code").value("operator_credential_required"));

            mvc.perform(get(path)
                            .header("Authorization", "Bearer wrong-token"))
                    .andExpect(status().isForbidden())
                    .andExpect(jsonPath("$.error.code").value("operator_credential_required"));

            mvc.perform(get(path)
                            .header("Authorization", "Bearer " + TOKEN)
                            .with(req -> {
                                req.setRemoteAddr("10.0.0.42");
                                return req;
                            }))
                    .andExpect(status().isForbidden())
                    .andExpect(jsonPath("$.error.code").value("operator_credential_required"));
        }
    }

    @Test
    void authenticatedLoopbackServesSelfContainedAssetsWithStrictSecurityHeaders() throws Exception {
        MvcResult htmlRes = mvc.perform(get(BASE)
                        .header("Authorization", "Bearer " + TOKEN))
                .andExpect(status().isOk())
                .andExpect(content().contentTypeCompatibleWith("text/html"))
                .andExpect(header().string("Cache-Control", containsString("no-store")))
                .andExpect(header().string("X-Content-Type-Options", "nosniff"))
                .andExpect(header().string("Referrer-Policy", "no-referrer"))
                .andExpect(header().string("X-Frame-Options", "DENY"))
                .andExpect(header().string("Content-Security-Policy", containsString("default-src 'self'")))
                .andExpect(header().string("Content-Security-Policy", containsString("frame-ancestors 'none'")))
                .andReturn();
        String html = htmlRes.getResponse().getContentAsString(StandardCharsets.UTF_8);
        assertThat(html).contains("/internal/managed-ops/v1/ui/styles.css");
        assertThat(html).contains("/internal/managed-ops/v1/ui/app.js");
        assertThat(html).doesNotContain("http://");
        assertThat(html).doesNotContain("https://");
        assertThat(html).doesNotContain(TOKEN);

        MvcResult cssRes = mvc.perform(get(BASE + "/styles.css")
                        .header("Authorization", "Bearer " + TOKEN))
                .andExpect(status().isOk())
                .andExpect(content().contentTypeCompatibleWith("text/css"))
                .andExpect(header().string("Cache-Control", containsString("no-store")))
                .andExpect(header().string("X-Content-Type-Options", "nosniff"))
                .andReturn();
        String css = cssRes.getResponse().getContentAsString(StandardCharsets.UTF_8);
        assertThat(css).contains(".ops-shell");
        assertThat(css).doesNotContain("http://");
        assertThat(css).doesNotContain("https://");

        MvcResult jsRes = mvc.perform(get(BASE + "/app.js")
                        .header("Authorization", "Bearer " + TOKEN))
                .andExpect(status().isOk())
                .andExpect(content().contentTypeCompatibleWith("application/javascript"))
                .andExpect(header().string("Cache-Control", containsString("no-store")))
                .andExpect(header().string("X-Content-Type-Options", "nosniff"))
                .andReturn();
        String js = jsRes.getResponse().getContentAsString(StandardCharsets.UTF_8);
        assertThat(js).contains("/internal/managed-ops/v1");
        assertThat(js).contains("/cluster/summary");
        assertThat(js).contains("/harness/fleet");
        assertThat(js).contains(":drain");
        assertThat(js).contains("/recovery/inbox");
        assertThat(js).contains("/tenants/top");
        assertThat(js).contains("/throttle");
        assertThat(js).contains("/queues/summary");
        assertThat(js).doesNotContain("localStorage");
        assertThat(js).doesNotContain("document.cookie");
        assertThat(js).doesNotContain("style=\"");
        assertThat(js).doesNotContain(TOKEN);
    }
}
