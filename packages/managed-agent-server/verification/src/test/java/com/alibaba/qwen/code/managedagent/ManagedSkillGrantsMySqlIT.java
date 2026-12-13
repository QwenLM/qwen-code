package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.api.TenantContextFilter;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.MediaType;
import org.springframework.test.web.servlet.MockMvc;

import java.util.UUID;

import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

@SpringBootTest(properties = {
        "spring.datasource.url=${mysql.url}",
        "spring.datasource.driver-class-name=com.mysql.cj.jdbc.Driver",
        "spring.datasource.username=${mysql.user}",
        "spring.datasource.password=${mysql.password:}",
        "qwen.managed-agent.harness.enabled=false",
        "qwen.managed-agent.session-store.enabled=true"
})
@AutoConfigureMockMvc
class ManagedSkillGrantsMySqlIT {
    @Autowired
    private MockMvc mvc;

    @Test
    void skillGrantsQueryCanLockSessionRootAndChecksWriterGeneration() throws Exception {
        String base = "/internal/managed-session-store/v1/sessions/" + UUID.randomUUID();
        String token = "a".repeat(32);
        mvc.perform(post(base + "/writers:acquire")
                        .header(TenantContextFilter.HEADER, "tenant-skill-grants")
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, token)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {"workspaceId":"workspace","writerId":"writer","leaseMillis":60000}
                                """))
                .andExpect(status().isOk());

        String query = """
                {"workspaceId":"workspace","writerId":"writer","writerGeneration":%d,"pins":[]}
                """;
        mvc.perform(post(base + "/skill-grants:query")
                        .header(TenantContextFilter.HEADER, "tenant-skill-grants")
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, token)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(query.formatted(1)))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.skills").isEmpty());
        mvc.perform(post(base + "/skill-grants:query")
                        .header(TenantContextFilter.HEADER, "tenant-skill-grants")
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, token)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(query.formatted(2)))
                .andExpect(status().isConflict());
    }
}
