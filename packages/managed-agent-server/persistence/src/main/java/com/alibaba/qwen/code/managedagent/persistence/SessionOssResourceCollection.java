package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import org.springframework.jdbc.core.JdbcTemplate;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

/**
 * Resource-page selection and two-phase {@code OSS_OBJECT} collection helpers for
 * {@link SessionResourceCollectionCollector}.
 */
final class SessionOssResourceCollection {
    private static final String RESOURCE_PAGE_PREFIX =
            "SELECT resource_id, byte_length, object_key, deletion_operation_ref,"
                    + " CASE WHEN state IN ('PUBLISHED', 'REFERENCED') AND storage_kind = 'MYSQL_INLINE'"
                    + " AND publication_id IS NULL AND object_key IS NULL AND object_version_id IS NULL"
                    + " AND encryption_key_id IS NULL AND deletion_operation_ref IS NULL"
                    + " AND NOT EXISTS (SELECT 1 FROM ma_resource_ref f"
                    + " WHERE f.resource_id = ma_resource.resource_id AND f.tenant_id = ma_resource.tenant_id"
                    + " AND f.session_id = ma_resource.session_id) THEN 1 ELSE 0 END AS inline_collectible,"
                    + " CASE WHEN state IN ('ALLOCATED', 'PUBLISHED', 'REFERENCED') AND storage_kind = 'OSS_OBJECT'"
                    + " AND publication_id IS NULL AND object_key IS NOT NULL AND object_version_id IS NULL"
                    + " AND encryption_key_id IS NULL"
                    + " AND NOT EXISTS (SELECT 1 FROM ma_resource_ref f"
                    + " WHERE f.resource_id = ma_resource.resource_id AND f.tenant_id = ma_resource.tenant_id"
                    + " AND f.session_id = ma_resource.session_id) THEN 1 ELSE 0 END AS oss_collectible"
                    + " FROM ma_resource /*! FORCE INDEX (uk_ma_resource_id) */ WHERE"
                    + " tenant_id = ? AND session_id = ? AND resource_id > ? ORDER BY resource_id LIMIT ";

    private SessionOssResourceCollection() {
    }

    static boolean hasExternalResourceObjects(JdbcTemplate jdbc, String tenant, String session) {
        return Boolean.TRUE.equals(jdbc.queryForObject(
                "SELECT EXISTS (SELECT 1 FROM ma_resource WHERE tenant_id = ? AND session_id = ?"
                        + " AND storage_kind = 'OSS_OBJECT' AND publication_id IS NULL"
                        + " AND object_key IS NOT NULL AND object_version_id IS NULL"
                        + " AND encryption_key_id IS NULL"
                        + " AND state IN ('ALLOCATED', 'PUBLISHED', 'REFERENCED'))",
                Boolean.class, tenant, session));
    }

    static boolean hasCollectibleExternalResourceObjects(
            JdbcTemplate jdbc, String tenant, String session, String operationKey) {
        var rows = jdbc.query(
                "SELECT resource_id, deletion_operation_ref FROM ma_resource"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " AND storage_kind = 'OSS_OBJECT' AND publication_id IS NULL"
                        + " AND object_key IS NOT NULL AND object_version_id IS NULL"
                        + " AND encryption_key_id IS NULL"
                        + " AND state IN ('ALLOCATED', 'PUBLISHED', 'REFERENCED')"
                        + " AND NOT EXISTS (SELECT 1 FROM ma_resource_ref f"
                        + " WHERE f.resource_id = ma_resource.resource_id"
                        + " AND f.tenant_id = ma_resource.tenant_id"
                        + " AND f.session_id = ma_resource.session_id)",
                (row, index) -> new String[] {
                        row.getString("resource_id"),
                        ManagedSchemaRows.identity(row, "deletion_operation_ref")},
                tenant, session);
        for (String[] row : rows) {
            if (canCollectExternalIntent(tenant, session, row[0], operationKey, row[1])) {
                return true;
            }
        }
        return false;
    }

    static ResourceBatch selectPage(JdbcTemplate jdbc, String tenant, String session,
            String startCursor, String operationKey, int pageRows, long pageBytes) {
        var rows = jdbc.query(RESOURCE_PAGE_PREFIX + (pageRows + 1),
                (schemaRow, schemaIndex) -> ManagedSchemaRows.read(schemaRow),
                tenant, session, startCursor);
        long bytes = 0;
        var inlineIds = new ArrayList<String>(pageRows);
        var externalResources = new ArrayList<ExternalResource>();
        String cursor = startCursor;
        boolean more = rows.size() > pageRows;
        for (var candidate : rows.subList(0, Math.min(rows.size(), pageRows))) {
            String resourceId = (String) candidate.get("resource_id");
            boolean inlineCollectible = ToolPublicationRetentionStore.flag(candidate, "inline_collectible");
            boolean ossCollectible = !inlineCollectible
                    && ToolPublicationRetentionStore.flag(candidate, "oss_collectible")
                    && canCollectExternalIntent(tenant, session, resourceId, operationKey,
                            (String) candidate.get("deletion_operation_ref"));
            long length = (inlineCollectible || ossCollectible)
                    ? ToolPublicationRetentionStore.number(candidate, "byte_length") : 0;
            if ((!inlineIds.isEmpty() || !externalResources.isEmpty()) && bytes + length > pageBytes) {
                more = true;
                break;
            }
            if (inlineCollectible) {
                inlineIds.add(resourceId);
                bytes += length;
            } else if (ossCollectible) {
                externalResources.add(new ExternalResource(resourceId, text(candidate.get("object_key"))));
                bytes += length;
            }
            cursor = resourceId;
        }
        return new ResourceBatch(List.copyOf(inlineIds), List.copyOf(externalResources), cursor, more);
    }

    static long collectInline(JdbcTemplate jdbc, String tenant, String session, List<String> ids) {
        if (ids.isEmpty()) {
            return 0;
        }
        var args = new ArrayList<Object>(ids.size() + 2);
        args.add(tenant);
        args.add(session);
        args.addAll(ids);
        String in = String.join(", ", Collections.nCopies(ids.size(), "?"));
        // Retirement fences new references; only this operation can collect these SQL bodies.
        jdbc.update(
                "UPDATE ma_resource SET state = 'COLLECTED', inline_bytes = NULL,"
                        + " retention_until = NULL WHERE tenant_id = ? AND session_id = ? AND inline_bytes IS"
                        + " NOT NULL AND resource_id IN (" + in + ")",
                args.toArray());
        Long freed = jdbc.queryForObject(
                "SELECT COALESCE(SUM(byte_length), 0) FROM ma_resource WHERE"
                        + " tenant_id = ? AND session_id = ? AND state = 'COLLECTED' AND resource_id"
                        + " IN (" + in + ")",
                Long.class, args.toArray());
        return freed == null ? 0 : freed;
    }

    static void stampExternalDeletionIntent(JdbcTemplate jdbc, String tenant, String session,
            String operationKey, List<ExternalResource> resources) {
        if (resources.isEmpty()) {
            return;
        }
        var args = new ArrayList<Object>(resources.size() + 3);
        args.add(ManagedSchemaKeys.identity(operationKey));
        args.add(tenant);
        args.add(session);
        for (ExternalResource resource : resources) {
            args.add(resource.resourceId());
        }
        String in = String.join(", ", Collections.nCopies(resources.size(), "?"));
        jdbc.update(
                "UPDATE ma_resource SET deletion_operation_ref = ?"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " AND storage_kind = 'OSS_OBJECT' AND publication_id IS NULL"
                        + " AND state IN ('ALLOCATED', 'PUBLISHED', 'REFERENCED')"
                        + " AND resource_id IN (" + in + ")",
                args.toArray());
    }

    static long markExternalCollected(JdbcTemplate jdbc, String tenant, String session,
            String operationKey, List<ExternalResource> resources) {
        if (resources.isEmpty()) {
            return 0;
        }
        var args = new ArrayList<Object>(resources.size() + 3);
        args.add(tenant);
        args.add(session);
        args.add(ManagedSchemaKeys.identity(operationKey));
        for (ExternalResource resource : resources) {
            args.add(resource.resourceId());
        }
        String in = String.join(", ", Collections.nCopies(resources.size(), "?"));
        Long freed = jdbc.queryForObject(
                "SELECT COALESCE(SUM(byte_length), 0) FROM ma_resource"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " AND storage_kind = 'OSS_OBJECT' AND publication_id IS NULL"
                        + " AND state IN ('ALLOCATED', 'PUBLISHED', 'REFERENCED')"
                        + " AND deletion_operation_ref = ?"
                        + " AND resource_id IN (" + in + ")",
                Long.class, args.toArray());
        jdbc.update(
                "UPDATE ma_resource SET state = 'COLLECTED', retention_until = NULL"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " AND storage_kind = 'OSS_OBJECT' AND publication_id IS NULL"
                        + " AND state IN ('ALLOCATED', 'PUBLISHED', 'REFERENCED')"
                        + " AND deletion_operation_ref = ?"
                        + " AND resource_id IN (" + in + ")",
                args.toArray());
        return freed == null ? 0 : freed;
    }

    private static boolean canCollectExternalIntent(String tenant, String session,
            String resourceId, String operationKey, String existingIntent) {
        return existingIntent == null
                || operationKey.equals(existingIntent)
                || ManagedProjectionResourceCollector.deletionIntentRef(tenant, session, resourceId)
                        .equals(existingIntent);
    }

    private static String text(Object value) {
        return value instanceof byte[] bytes ? new String(bytes, StandardCharsets.UTF_8) : (String) value;
    }

    record ExternalResource(String resourceId, String objectKey) {}

    record ResourceBatch(List<String> inlineIds, List<ExternalResource> externalResources,
            String cursor, boolean more) {}
}
