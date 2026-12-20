package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.event.ManagedEventEnvelopes;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionRecords;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.fasterxml.jackson.databind.JsonNode;
import org.apache.commons.codec.digest.DigestUtils;
import org.springframework.jdbc.core.JdbcTemplate;

import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.regex.Pattern;

/** Binds a delegated MCP operation to the catalog the parent's own runtime member published. */
final class ExternalPackageMcpGrants {
    private static final Pattern MCP_NAME = Pattern.compile("[A-Za-z0-9_.-]{1,128}");
    private static final Pattern SHA256_HEX = Pattern.compile("[a-f0-9]{64}");
    private static final Pattern CONFIGURATION_ID = Pattern.compile("[A-Za-z0-9._:-]{1,160}");
    private static final Set<String> GRANT_FIELDS = Set.of(
            "serverName", "operationName", "definitionDigest", "inputSchemaDigest",
            "configurationId", "catalogRef");
    private static final Set<String> CATALOG_FIELDS = Set.of(
            "serverId", "serverRevision", "configRevision", "catalogRevision",
            "connectionGeneration");

    private ExternalPackageMcpGrants() { }

    private record CatalogKey(String configurationId, JsonNode ref) { }

    static void require(JdbcTemplate jdbc, JdbcManagedExtensionRecordStore records, SessionRecord parent, JsonNode owner,
            JsonNode bundle, JsonNode contributions, JsonNode agent, Set<String> allowed, Set<String> denied) {
        JsonNode grants = agent.get("mcpGrants");
        if (!grants.isArray() || grants.isEmpty() || grants.size() > 256) {
            throw invalid();
        }
        String extensionId = agent.path("pin").required("extensionId").asText();
        List<String> normalizedDenied = denied.isEmpty()
                ? List.of() : denied.stream().map(ExternalPackageMcpGrants::normalizeMcpSpelling).toList();
        var seen = new HashSet<String>();
        var catalogs = new HashMap<CatalogKey, JsonNode>();
        for (JsonNode grant : grants) {
            ManagedExtensionRecords.closed(grant, GRANT_FIELDS, "Package MCP operation grant");
            String server = grant.path("serverName").asText("");
            String operation = grant.path("operationName").asText("");
            String serverId = extensionId + ":" + server;
            String localSelector = "mcp__" + server + "__" + operation;
            String qualifiedSelector = "mcp__" + serverId + "__" + operation;
            if (!grant.path("serverName").isTextual() || !MCP_NAME.matcher(server).matches() || server.contains("__")
                    || !grant.path("operationName").isTextual() || !MCP_NAME.matcher(operation).matches()
                    || !seen.add(localSelector)
                    || (!allowed.contains(qualifiedSelector) && !allowed.contains(localSelector))
                    || isDenied(normalizedDenied, server, operation) || isDenied(normalizedDenied, serverId, operation)
                    || !contributions.path("mcpServers").path(server).isObject()
                    || !SHA256_HEX.matcher(grant.path("definitionDigest").asText("")).matches()
                    || !SHA256_HEX.matcher(grant.path("inputSchemaDigest").asText("")).matches()) {
                throw invalid();
            }
            JsonNode pin = unique(bundle.path("mcpServers"), "serverId", serverId);
            if (!grant.get("definitionDigest").equals(pin.path("definitionDigest"))) {
                throw invalid();
            }
            String configurationId = grant.path("configurationId").textValue();
            if (configurationId == null || !CONFIGURATION_ID.matcher(configurationId).matches()) {
                throw invalid();
            }
            var ref = grant.get("catalogRef");
            ManagedExtensionRecords.durableRef(ref, "catalogRef");
            if (!"managed-mcp-catalog".equals(ref.path("kind").textValue()) || ref.path("schemaVersion").asInt() != 1) {
                throw invalid();
            }
            JsonNode catalog = catalogs.computeIfAbsent(new CatalogKey(configurationId, ref), key -> {
                JsonNode config = records.findRecord(parent.tenantId(), parent.sessionId(), "mcp_configuration", configurationId)
                        .orElseThrow(ExternalPackageMcpGrants::invalid);
                JsonNode run = config.path("run");
                if (!"active".equals(config.path("releaseState").textValue()) || !ref.equals(config.path("catalogRef"))
                        || !owner.path("runtime").required("bindingId").equals(run.path("runtime").path("runtimeBindingId"))
                        || !owner.path("runtime").required("generation").equals(run.path("runtime").path("generation"))
                        || !grant.get("definitionDigest").equals(run.path("definition").path("definitionDigest"))) {
                    throw invalid();
                }
                // The package installer and the MCP catalog use distinct members of the same parent Session.
                ManagedExtensionAgentLaunch.requireRuntimeOwner(jdbc, parent, owner, config.required("runtimeSessionId").textValue());
                JsonNode saved = records.readRecordResource(parent.tenantId(), parent.sessionId(), ref);
                for (String field : CATALOG_FIELDS) {
                    if (!config.required(field).equals(saved.path(field))) {
                        throw invalid();
                    }
                }
                return saved;
            });
            if (!pin.path("serverId").equals(catalog.path("serverId")) || !pin.path("serverRevision").equals(catalog.path("serverRevision"))
                    || !pin.path("definitionDigest").equals(catalog.path("definitionDigest"))
                    || !"complete".equals(catalog.path("discovery").path("tools").textValue())) {
                throw invalid();
            }
            JsonNode schema = unique(catalog.path("tools"), "name", operation).path("inputSchema");
            if (!schema.isObject() || !DigestUtils.sha256Hex(ManagedEventEnvelopes.canonicalJson(schema)).equals(grant.get("inputSchemaDigest").textValue())) {
                throw invalid();
            }
        }
    }

    private static JsonNode unique(JsonNode entries, String key, String value) {
        JsonNode match = null;
        for (JsonNode entry : entries) {
            if (value.equals(entry.path(key).textValue())) {
                if (match != null) {
                    throw invalid();
                }
                match = entry;
            }
        }
        if (match == null) {
            throw invalid();
        }
        return match;
    }

    private static boolean isDenied(List<String> normalizedDenied, String server, String operation) {
        if (normalizedDenied.isEmpty()) {
            return false;
        }
        String selector = normalizeMcpSpelling("mcp__" + server + "__" + operation);
        String prefix = normalizeMcpSpelling("mcp__" + server);
        for (String normalized : normalizedDenied) {
            if (normalized.equals(selector) || normalized.equals(prefix)
                    || normalized.equals("mcp__*") || normalized.equals("mcp__*__*")
                    || (normalized.endsWith("*") && selector.startsWith(normalized.substring(0, normalized.length() - 1)))) {
                return true;
            }
        }
        return false;
    }

    // The canonical MCP matcher treats `.`, `:` and `_` as one spelling inside a
    // server or tool segment; a deny rule written in the flattened form must
    // cover a grant minted under the raw selector and vice versa. `*` stays
    // literal so deny-all (`mcp__*`, `mcp__*__*`) and trailing-`*` prefixes
    // keep their meaning.
    private static final Pattern NORMALIZE_MCP_SPELLING = Pattern.compile("[^A-Za-z0-9_*-]");

    private static String normalizeMcpSpelling(String spelling) {
        return NORMALIZE_MCP_SPELLING.matcher(spelling).replaceAll("_");
    }

    private static ManagedAgentException invalid() {
        return new ManagedAgentException(409, "child_launch_snapshot_invalid", "The delegated MCP operation is not authorized by the parent's package and active catalog.");
    }
}
