package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.flywaydb.core.Flyway;
import org.junit.jupiter.api.Test;

import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;

class ManagedModelPreferenceMySqlIT {
    @Test
    void savesAndResetsOnlyTheSelectedActorAndWorkspaceAcrossStores() throws Exception {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            var source = database.source();
            Flyway.configure().dataSource(source).locations(ManagedSchema.FLYWAY_LOCATION).load().migrate();
            ManagedSchema.validate(source);
            var writer = new ManagedModelPreferenceStore(new ManagedSchemaJdbcTemplate(source));
            var reader = new ManagedModelPreferenceStore(new ManagedSchemaJdbcTemplate(source));
            writer.update("tenant", "actor", null, "a", "high");
            writer.update("tenant", "actor", "ws", "a", "low");
            writer.update("tenant", "actor", "ws", "b", null);
            writer.update("tenant", "other", null, "c", null);
            writer.update("tenant", "other", "ws", "d", null);
            writer.update("other-tenant", "actor", "ws", "e", null);
            writer.update("tenant", "actor", "WS", "c", null);
            assertThat(reader.read("tenant", "actor", "ws"))
                    .containsEntry("user", Map.of("modelId", "a", "reasoningEffort", "high"))
                    .containsEntry("workspace", Map.of("modelId", "b"));
            assertThat(reader.read("tenant", "actor", null))
                    .containsOnlyKeys("user")
                    .containsEntry("user", Map.of("modelId", "a", "reasoningEffort", "high"));
            assertThat(reader.read("tenant", "Actor", "ws")).isEmpty();
            assertThat(reader.read("Tenant", "actor", "ws")).isEmpty();
            assertThat(reader.read("tenant", "other", "ws"))
                    .containsEntry("user", Map.of("modelId", "c"))
                    .containsEntry("workspace", Map.of("modelId", "d"));
            assertThat(reader.read("other-tenant", "actor", "ws"))
                    .containsEntry("workspace", Map.of("modelId", "e"));
            writer.update("tenant", "actor", "ws", "a", "high");
            assertThat(reader.read("tenant", "actor", "ws"))
                    .containsEntry("workspace", Map.of("modelId", "a", "reasoningEffort", "high"));
            writer.update("tenant", "actor", null, null, null);
            writer.update("tenant", "actor", "ws", null, null);
            assertThat(reader.read("tenant", "actor", "ws")).isEmpty();
            assertThat(reader.read("tenant", "actor", null)).isEmpty();
            assertThat(reader.read("tenant", "other", "ws"))
                    .containsEntry("user", Map.of("modelId", "c"))
                    .containsEntry("workspace", Map.of("modelId", "d"));
            assertThat(reader.read("other-tenant", "actor", "ws"))
                    .containsEntry("workspace", Map.of("modelId", "e"));
            assertThat(reader.read("tenant", "actor", "WS")).containsEntry("workspace", Map.of("modelId", "c"));
        }
    }
}
