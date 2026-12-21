package com.alibaba.qwen.code.runtimebroker.managedschema;

import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.UUID;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

class ManagedSchemaProjectionTest {
    @Test
    void declaresEveryExistingColumnWithoutSelectingFutureSchemaAdditions() throws Exception {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:explicit-projections-" + UUID.randomUUID() + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        ManagedSchema.initialize(source);
        try (var connection = source.getConnection(); var statement = connection.createStatement()) {
            for (ManagedSchemaProjection projection : ManagedSchemaProjection.values()) {
                String table = "ma_" + projection.name().toLowerCase(Locale.ROOT);
                List<String> existing = new ArrayList<>();
                try (var columns = connection.getMetaData().getColumns(null, null, table, null)) {
                    while (columns.next()) {
                        if (!"id".equals(columns.getString("COLUMN_NAME"))) {
                            existing.add(columns.getString("COLUMN_NAME"));
                        }
                    }
                }
                assertEquals(existing, List.of(projection.columns().split(", ")), table);
                statement.execute("ALTER TABLE " + table + " ADD COLUMN future_column INT");
                try (var result = statement.executeQuery("SELECT " + projection.columns("t")
                        + " FROM " + table + " t WHERE 1 = 0")) {
                    var metadata = result.getMetaData();
                    List<String> selected = new ArrayList<>();
                    for (int index = 1; index <= metadata.getColumnCount(); index++) {
                        selected.add(metadata.getColumnLabel(index));
                    }
                    assertEquals(existing, selected, table);
                    assertFalse(selected.contains("future_column"));
                }
            }
        }
    }

    @Test
    void columnsWithoutOmitsOptionalPhaseTimingsColumnWhenAbsent() throws Exception {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:explicit-projections-without-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        ManagedSchema.initialize(source);
        try (var connection = source.getConnection(); var statement = connection.createStatement()) {
            statement.execute("ALTER TABLE ma_turn DROP COLUMN phase_timings_json");
            statement.execute("ALTER TABLE ma_tool_execution DROP COLUMN phase_timings_json");
            String turnCols = ManagedSchemaProjection.TURN.columnsWithout(
                    ManagedSchemaContract.COLUMN_PHASE_TIMINGS_JSON);
            String toolCols = ManagedSchemaProjection.TOOL_EXECUTION.columnsWithout(
                    "e", ManagedSchemaContract.COLUMN_PHASE_TIMINGS_JSON);
            assertFalse(turnCols.contains(ManagedSchemaContract.COLUMN_PHASE_TIMINGS_JSON));
            assertFalse(toolCols.contains(ManagedSchemaContract.COLUMN_PHASE_TIMINGS_JSON));
            assertTrue(toolCols.contains("e.execution_call_id"));
            try (var turnRs = statement.executeQuery("SELECT " + turnCols + " FROM ma_turn WHERE 1 = 0")) {
                assertTrue(turnRs.getMetaData().getColumnCount() > 0);
            }
            try (var toolRs = statement.executeQuery(
                    "SELECT " + toolCols + " FROM ma_tool_execution e WHERE 1 = 0")) {
                assertTrue(toolRs.getMetaData().getColumnCount() > 0);
            }
        }
    }
}
