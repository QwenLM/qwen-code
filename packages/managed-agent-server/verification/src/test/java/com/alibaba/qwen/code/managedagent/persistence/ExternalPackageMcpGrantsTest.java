package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.ExtensionRecordJournal;
import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitResource;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.TestInstance;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.util.Base64;
import java.util.List;
import java.util.Set;

import static org.assertj.core.api.Assertions.assertThatThrownBy;

@TestInstance(TestInstance.Lifecycle.PER_CLASS)
class ExternalPackageMcpGrantsTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String DEFINITION_DIGEST = "b".repeat(64);
    private static final String SCHEMA_DIGEST = DigestUtils.sha256Hex("{\"properties\":{},\"type\":\"object\"}");
    private static final Set<String> OPERATIONS = Set.of("mcp__files__read", "mcp__files__list");
    private static final String EXTENSIONS_MEMBER = "extensions-" + "a".repeat(64);
    private static final String MCP_MEMBER = "mcp-" + "b".repeat(64);
    private ExternalWorkspaceOwnershipTest.SharedPackageRuntime runtime;
    private TransactionTemplate tx;
    private JdbcManagedExtensionRecordStore records;
    private ObjectNode catalogRef;
    private ObjectNode owner;
    private ObjectNode agent;
    private ObjectNode bundle;
    private ObjectNode contributions;
    private ArrayNode grants;

    @BeforeAll
    void commitParentCatalog() throws Exception {
        runtime = ExternalWorkspaceOwnershipTest.preparePackageMembers(EXTENSIONS_MEMBER, MCP_MEMBER);
        var jdbc = runtime.jdbc();
        tx = new TransactionTemplate(new DataSourceTransactionManager(jdbc.getDataSource()));
        records = new JdbcManagedExtensionRecordStore(jdbc);
        var store = VerificationFixtures.managedSessionStore(jdbc, records);
        var journal = tx.execute(status -> new ExtensionRecordJournal(store, "tenant", "workspace", runtime.parent().sessionId()).open());
        var fixture = VerificationFixtures.moduleRoot().resolve("../core/src/managed-runtime/contracts/managed-mcp-record-v1.fixtures.json");
        ObjectNode config = JSON.readTree(fixture.toFile()).at("/templates/mcp_configuration").deepCopy();
        config.put("serverId", "suite:files").put("runtimeSessionId", MCP_MEMBER);
        config.withObject("/run/definition").put("definitionId", "suite:files");
        commit(tx, journal, "open", config, List.of());
        config.withObject("/run").put("state", "running").put("execution", "dispatch_started")
                .putObject("runtime").put("runtimeBindingId", runtime.binding().getBindingId())
                .put("generation", Long.toString(runtime.binding().getGeneration()));
        commit(tx, journal, "dispatch", config, List.of());

        var catalog = JSON.createObjectNode().put("serverId", "suite:files").put("serverRevision", 1)
                .put("definitionDigest", DEFINITION_DIGEST).put("configRevision", 1).put("catalogRevision", 1).put("connectionGeneration", 1);
        var tools = catalog.putArray("tools");
        for (String name : List.of("read", "list")) {
            tools.addObject().put("name", name).putObject("inputSchema").put("type", "object").putObject("properties");
        }
        catalog.putArray("resources");
        catalog.putArray("prompts");
        catalog.putObject("discovery").put("tools", "complete").put("resources", "complete").put("prompts", "complete");
        byte[] content = JSON.writeValueAsBytes(catalog);
        var resource = new CommitResource("catalog", "managed-mcp-catalog", 1, content.length, DigestUtils.sha256Hex(content),
                Base64.getEncoder().encodeToString(content));
        catalogRef = JSON.createObjectNode().put("resourceId", resource.resourceId()).put("kind", resource.kind())
                .put("schemaVersion", 1).put("byteLength", content.length).put("digest", resource.digest());
        config.withObject("/run").put("state", "settled").put("execution", "settled");
        config.put("catalogRevision", 1).put("connectionGeneration", 1).set("catalogRef", catalogRef);
        commit(tx, journal, "settle", config, List.of(resource));
    }

    private static void commit(TransactionTemplate tx, ExtensionRecordJournal journal, String command, ObjectNode config, List<CommitResource> resources) {
        var request = journal.requestDomain(command, "mcp_configuration", config, resources, 1000);
        tx.executeWithoutResult(status -> journal.commit(request));
        journal.committed(request);
    }

    @BeforeEach
    void selectParentOperations() {
        owner = JSON.createObjectNode().put("runtimeSessionId", EXTENSIONS_MEMBER).put("executionMode", "developer-process-group");
        owner.putObject("runtime").put("bindingId", runtime.binding().getBindingId())
                .put("generation", Long.toString(runtime.binding().getGeneration())).put("workspaceGeneration", "1");
        agent = JSON.createObjectNode();
        agent.putObject("pin").put("extensionId", "suite");
        grants = agent.putArray("mcpGrants");
        grants.add(grant("read"));
        bundle = JSON.createObjectNode();
        var servers = bundle.putArray("mcpServers");
        for (String server : List.of("suite:files", "suite:other", "other-suite:files")) {
            servers.addObject().put("serverId", server).put("serverRevision", 1).put("definitionDigest", DEFINITION_DIGEST);
        }
        contributions = JSON.createObjectNode();
        var contributed = contributions.putObject("mcpServers");
        contributed.putObject("files");
        contributed.putObject("other");
    }

    private ObjectNode grant(String operation) {
        var grant = JSON.createObjectNode().put("operationName", operation).put("serverName", "files").put("configurationId", "configure-1")
                .put("definitionDigest", DEFINITION_DIGEST).put("inputSchemaDigest", SCHEMA_DIGEST);
        grant.set("catalogRef", catalogRef.deepCopy());
        return grant;
    }

    private void verify(Set<String> allowed, Set<String> denied) {
        ExternalPackageMcpGrants.require(runtime.jdbc(), records, runtime.parent(), owner, bundle, contributions, agent, allowed, denied);
    }

    private void expectRefused(Set<String> allowed, Set<String> denied) {
        assertThatThrownBy(() -> verify(allowed, denied)).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> org.assertj.core.api.Assertions.assertThat(error.getCode()).isEqualTo("child_launch_snapshot_invalid"));
    }

    @Test
    void twoDistinctOperationsMayShareTheExactCommittedCatalog() {
        grants.add(grant("list"));
        verify(OPERATIONS, Set.of());
    }

    @Test
    void aGrantBelongsToItsOriginalRuntimeMemberBindingAndGeneration() {
        // Keep the extension owner intact while changing only the catalog's member.
        tx.executeWithoutResult(status -> {
            var jdbc = runtime.jdbc();
            jdbc.update("UPDATE ma_runtime_session SET harness_session_id='foreign' WHERE runtime_session_id=?", MCP_MEMBER);
            expectRefused(OPERATIONS, Set.of());
            jdbc.update("UPDATE ma_runtime_session SET harness_session_id=?, runtime_generation=? WHERE runtime_session_id=?",
                    runtime.parent().sessionId(), runtime.binding().getGeneration() + 1, MCP_MEMBER);
            expectRefused(OPERATIONS, Set.of());
            jdbc.update("DELETE FROM ma_runtime_session WHERE runtime_session_id=?", MCP_MEMBER);
            expectRefused(OPERATIONS, Set.of());
            status.setRollbackOnly();
        });
    }

    @Test
    void matchingDefinitionDigestsCannotTransferCatalogsBetweenServersOrPackages() {
        ((ObjectNode) grants.get(0)).put("serverName", "other");
        expectRefused(Set.of("mcp__other__read"), Set.of());
        ((ObjectNode) grants.get(0)).put("serverName", "files");
        agent.withObject("/pin").put("extensionId", "other-suite");
        expectRefused(OPERATIONS, Set.of());
    }

    @Test
    void denialAndChangedInputSchemaBothRefuseAnOtherwiseAuthorizedTool() {
        expectRefused(OPERATIONS, Set.of("mcp__files__read"));
        ((ObjectNode) grants.get(0)).put("inputSchemaDigest", DigestUtils.sha256Hex("{\"type\":\"string\"}"));
        expectRefused(OPERATIONS, Set.of());
    }

    @Test
    void qualifiedServerIdSelectorsAreAdmittedAndDeniedConsistently() {
        Set<String> qualified = Set.of("mcp__suite:files__read", "mcp__suite:files__list");
        grants.add(grant("list"));
        verify(qualified, Set.of());
        expectRefused(qualified, Set.of("mcp__suite:files__read"));
        expectRefused(qualified, Set.of("mcp__suite:files"));
        expectRefused(qualified, Set.of("mcp__suite:files__*"));
        expectRefused(qualified, Set.of("mcp__files__read"));
        expectRefused(OPERATIONS, Set.of("mcp__suite:files__read"));
    }

    @Test
    void flattenedAndDottedServerSpellingsDenyConsistently() {
        Set<String> qualified = Set.of("mcp__suite:files__read", "mcp__suite:files__list");
        grants.add(grant("list"));
        expectRefused(qualified, Set.of("mcp__suite_files__*"));
        expectRefused(qualified, Set.of("mcp__suite.files__*"));
        expectRefused(qualified, Set.of("mcp__suite_files__read"));
    }

    @Test
    void denyAllMcpSpellingsRefuseEveryGrant() {
        expectRefused(OPERATIONS, Set.of("mcp__*__*"));
        expectRefused(OPERATIONS, Set.of("mcp__*"));
    }

    @Test
    void eachGrantMustCarryTheCommittedReferenceEvenWhenItsConfigurationWasAlreadyRead() {
        var forged = grant("list");
        forged.withObject("/catalogRef").put("digest", "e".repeat(64));
        grants.add(forged);
        expectRefused(OPERATIONS, Set.of());
        grants.remove(0);
        expectRefused(OPERATIONS, Set.of());
    }
}
