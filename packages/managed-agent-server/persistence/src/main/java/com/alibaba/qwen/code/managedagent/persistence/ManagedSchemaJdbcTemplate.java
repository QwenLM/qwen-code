package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import org.springframework.jdbc.core.ArgumentPreparedStatementSetter;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.PreparedStatementSetter;
import org.springframework.jdbc.core.RowMapper;

import javax.sql.DataSource;

import java.sql.ParameterMetaData;
import java.sql.PreparedStatement;
import java.sql.SQLException;
import java.sql.Timestamp;
import java.sql.Types;
import java.util.Map;

/** Preserves byte-exact schema identities at the JDBC map boundary. */
public class ManagedSchemaJdbcTemplate extends JdbcTemplate {
    private volatile Boolean h2;

    public ManagedSchemaJdbcTemplate(DataSource source) {
        super(source);
    }

    @Override
    public void setDataSource(DataSource dataSource) {
        super.setDataSource(dataSource);
        this.h2 = null;
    }

    /**
     * Renders a text identity comparable with a binary column. MySQL coerces
     * the non-binary operand of a binary comparison to bytes itself; H2
     * refuses VARCHAR = VARBINARY outright, so the text is converted to its
     * exact UTF-8 bytes there. Only the binary column's index stays usable:
     * a binary value probing a VARCHAR index drops that column from the
     * lookup, so such a join must convert the binary side to text instead.
     */
    public static String binaryIdentity(String expression, boolean h2) {
        return h2 ? "STRINGTOUTF8(" + expression + ")" : expression;
    }

    @Override
    protected RowMapper<Map<String, Object>> getColumnMapRowMapper() {
        return (row, index) -> ManagedSchemaRows.read(row);
    }

    @Override
    protected <T> RowMapper<T> getSingleColumnRowMapper(Class<T> requiredType) {
        if (requiredType == Timestamp.class) {
            return (row, index) -> requiredType.cast(ManagedSchemaTime.timestamp(row, 1));
        }
        return super.getSingleColumnRowMapper(requiredType);
    }

    @Override
    protected PreparedStatementSetter newArgPreparedStatementSetter(Object[] arguments) {
        return new ArgumentPreparedStatementSetter(arguments) {
            private ParameterMetaData parameters;

            @Override
            protected void doSetValue(PreparedStatement statement, int index, Object value)
                    throws SQLException {
                if (value instanceof Timestamp timestamp) {
                    super.doSetValue(statement, index, timestamp.getTime());
                    return;
                }
                if (value instanceof String text) {
                    // H2 does not implement MySQL's contextual string-to-binary coercion.
                    if (isH2(statement)) {
                        if (parameters == null) {
                            parameters = statement.getParameterMetaData();
                        }
                        int type = parameters.getParameterType(index);
                        if (type == Types.BINARY
                                || type == Types.VARBINARY
                                || type == Types.LONGVARBINARY) {
                            super.doSetValue(statement, index, ManagedSchemaKeys.identity(text));
                            return;
                        }
                    }
                    requireValidUnicode(text);
                }
                super.doSetValue(statement, index, value);
            }
        };
    }

    private boolean isH2(PreparedStatement statement) throws SQLException {
        Boolean cached = this.h2;
        if (cached == null) {
            cached = "H2".equals(statement.getConnection().getMetaData().getDatabaseProductName());
            this.h2 = cached;
        }
        return cached;
    }

    private static void requireValidUnicode(String value) {
        int length = value.length();
        for (int index = 0; index < length; index++) {
            char current = value.charAt(index);
            if (Character.isSurrogate(current)) {
                if (Character.isHighSurrogate(current)
                        && index + 1 < length
                        && Character.isLowSurrogate(value.charAt(index + 1))) {
                    index++;
                } else {
                    ManagedSchemaKeys.identity(value);
                }
            }
        }
    }
}
