package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.persistence.IsolatedManagedSchemaMySqlTestDatabase;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.file.Path;
import java.util.Map;

import static com.alibaba.qwen.code.managedagent.config.ManagedSchemaCompatibleMigrationTest.COMPATIBLE_MIGRATION;
import static com.alibaba.qwen.code.managedagent.config.ManagedSchemaCompatibleMigrationTest.COMPATIBLE_SQL;
import static com.alibaba.qwen.code.managedagent.config.ManagedSchemaCompatibleMigrationTest.DROPPED_COLUMN_MIGRATION;
import static com.alibaba.qwen.code.managedagent.config.ManagedSchemaCompatibleMigrationTest.DROPPED_COLUMN_SQL;
import static com.alibaba.qwen.code.managedagent.config.ManagedSchemaCompatibleMigrationTest.LITERAL_NULL_DEFAULT_MIGRATION;
import static com.alibaba.qwen.code.managedagent.config.ManagedSchemaCompatibleMigrationTest.LITERAL_NULL_DEFAULT_SQL;
import static com.alibaba.qwen.code.managedagent.config.ManagedSchemaCompatibleMigrationTest.REQUIRED_COLUMN_MIGRATION;
import static com.alibaba.qwen.code.managedagent.config.ManagedSchemaCompatibleMigrationTest.REQUIRED_COLUMN_SQL;
import static com.alibaba.qwen.code.managedagent.config.ManagedSchemaCompatibleMigrationTest.applyNewer;
import static com.alibaba.qwen.code.managedagent.config.ManagedSchemaCompatibleMigrationTest.applyNewerWithFlywayOnly;
import static com.alibaba.qwen.code.managedagent.config.ManagedSchemaCompatibleMigrationTest.assertDroppedColumnRefused;
import static com.alibaba.qwen.code.managedagent.config.ManagedSchemaCompatibleMigrationTest.assertLiteralNullDefaultAdmitted;
import static com.alibaba.qwen.code.managedagent.config.ManagedSchemaCompatibleMigrationTest.assertRequiredColumnRefused;
import static com.alibaba.qwen.code.managedagent.config.ManagedSchemaCompatibleMigrationTest.assertWritesStillSucceed;
import static com.alibaba.qwen.code.managedagent.config.ManagedSchemaCompatibleMigrationTest.history;
import static com.alibaba.qwen.code.managedagent.config.ManagedSchemaCompatibleMigrationTest.startShipped;
import static org.assertj.core.api.Assertions.assertThat;

class ManagedSchemaCompatibleMigrationMySqlIT {
    @Test
    void shippedDistributionStartsOnACompatibleNewerSchemaWithoutMigrating(@TempDir Path tempDir)
            throws Exception {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            var source = database.source();
            applyNewer(source, tempDir, Map.of(COMPATIBLE_MIGRATION, COMPATIBLE_SQL));
            var history = history(source);

            startShipped(source);
            ManagedSchema.initialize(source);

            assertThat(history(source)).isEqualTo(history);
            assertWritesStillSucceed(source);
        }
    }

    @Test
    void refusesACompatibleMigrationThatAddsARequiredColumnWithoutADefault(@TempDir Path tempDir)
            throws Exception {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            applyNewer(database.source(), tempDir, Map.of(REQUIRED_COLUMN_MIGRATION, REQUIRED_COLUMN_SQL));

            assertRequiredColumnRefused(database.source());
        }
    }

    @Test
    void admitsACompatibleMigrationWithLiteralStringNullDefault(@TempDir Path tempDir)
            throws Exception {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            applyNewer(
                    database.source(),
                    tempDir,
                    Map.of(LITERAL_NULL_DEFAULT_MIGRATION, LITERAL_NULL_DEFAULT_SQL));

            assertLiteralNullDefaultAdmitted(database.source());
        }
    }

    @Test
    void refusesACompatibleMigrationThatDropsAShippedColumn(@TempDir Path tempDir)
            throws Exception {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            applyNewerWithFlywayOnly(
                    database.source(),
                    tempDir,
                    Map.of(DROPPED_COLUMN_MIGRATION, DROPPED_COLUMN_SQL));

            assertDroppedColumnRefused(database.source());
        }
    }
}
