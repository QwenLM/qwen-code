package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.api.ApiExceptionHandler;
import com.alibaba.qwen.code.managedagent.api.ExternalStorageRegistrationController;
import com.alibaba.qwen.code.managedagent.api.RequestIdFilter;
import com.alibaba.qwen.code.managedagent.api.TenantContextFilter;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration.ExternalStorageIdentity;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration.StorageAlias;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.boot.autoconfigure.web.ServerProperties;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

import javax.sql.DataSource;

import java.net.InetAddress;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

public class ExternalStorageRegistrationTest {
    private static final String ROUTE = "/internal/managed-workspaces/v1/storage:register-external";
    private final ObjectMapper json = new ObjectMapper();
    private ManagedSchemaJdbcTemplate jdbc;
    private DataSourceTransactionManager manager;
    private ExternalStorageRegistrationStore store;
    private ManagedAgentProperties properties;
    private ServerProperties server;
    private MockMvc mvc;

    public DataSource source() {
        return new DriverManagerDataSource("jdbc:h2:mem:external-storage-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
    }

    @BeforeEach
    public void setUp() throws Exception {
        var source = source();
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        manager = new DataSourceTransactionManager(source);
        store = new ExternalStorageRegistrationStore(jdbc, manager);
        properties = new ManagedAgentProperties();
        properties.getRuntimeBroker().setToken("operator-secret");
        server = new ServerProperties();
        server.setAddress(InetAddress.getByName("127.0.0.1"));
        mvc = MockMvcBuilders.standaloneSetup(new ExternalStorageRegistrationController(store,
                new ExternalWorkspaceMaterializationStore(jdbc, manager), properties, server))
                .setControllerAdvice(new ApiExceptionHandler())
                .addFilters(new RequestIdFilter(), new TenantContextFilter(json)).build();
    }

    @Test
    public void registrationSurvivesRestartAndCorrelationChangesWithoutMutatingOwnership()
            throws Exception {
        var registration = registration("provider", "volume", "workspace", "/aliases/one");
        String body = body(registration, "key", "request-one");
        var first = mvc.perform(operator().content(body)).andExpect(status().isOk())
                .andExpect(header().string("X-Request-Id", "request-one"))
                .andExpect(header().string("Cache-Control", "no-store"))
                .andExpect(jsonPath("$.storageKind").value("EXTERNAL"))
                .andReturn().getResponse().getContentAsString();
        var owner = jdbc.queryForMap("SELECT * FROM ma_storage_owner");
        assertThat(owner.get("mount_state")).isEqualTo("UNVERIFIED");
        assertThat(owner.get("holder_id")).isNull();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_runtime_binding", Integer.class)).isZero();
        ManagedSchema.initialize(jdbc.getDataSource());
        var replay = new ExternalStorageRegistrationStore(jdbc, manager)
                .registerExternalStorage("tenant", "key", registration);
        assertThat(replay.registrationId()).isEqualTo(json.readTree(first).path("registrationId").asText());
        assertThat(replay.registeredAt()).isEqualTo(json.readTree(first).path("registeredAt").asLong()).isPositive();
        mvc.perform(operator().content(body(registration, "key", "request-two")))
                .andExpect(status().isOk()).andExpect(header().string("X-Request-Id", "request-two"))
                .andExpect(jsonPath("$.registrationId").value(replay.registrationId()));
        assertThat(jdbc.queryForMap("SELECT * FROM ma_storage_owner")).isEqualTo(owner);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt", Integer.class)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT result_json FROM ma_request_receipt", String.class))
                .doesNotContain("request-one", "request-two", "operator-secret");
    }

    @Test
    public void conflictsNeverRebindAliasesPhysicalOwnersOrIdempotencyKeys() {
        var original = registration("provider", "volume", "workspace", "/aliases/one");
        store.registerExternalStorage("tenant", "key", original);
        var owner = jdbc.queryForMap("SELECT * FROM ma_storage_owner");
        var alias = jdbc.queryForMap("SELECT * FROM ma_storage");
        for (var changed : List.of(
                registration("provider", "other-volume", "workspace", "/aliases/one"),
                registration("other-provider", "volume", "workspace", "/aliases/one"),
                new ExternalStorageRegistration(new ExternalStorageIdentity("provider", "volume", 2), original.alias()),
                new ExternalStorageRegistration(original.identity(), new StorageAlias(
                        original.alias().tenantWorkspaceId(), original.alias().aliasPath(), original.alias().mountRoot(), "workspace")),
                registration("provider", "volume", "other-workspace", "/aliases/two"))) {
            assertConflict(() -> store.registerExternalStorage("tenant", "key", changed), "idempotency_conflict");
            assertConflict(() -> store.registerExternalStorage("tenant", "other-key", changed), "alias_conflict");
        }
        assertConflict(() -> store.registerExternalStorage("other-tenant", "key",
                registration("provider", "volume", "other-workspace", "/aliases/two")), "alias_conflict");
        assertConflict(() -> store.registerExternalStorage("other-tenant", "key",
                registration("other-provider", "other-volume", "other-workspace", "/aliases/one")), "alias_conflict");
        assertThat(jdbc.queryForMap("SELECT * FROM ma_storage_owner")).isEqualTo(owner);
        assertThat(jdbc.queryForMap("SELECT * FROM ma_storage")).isEqualTo(alias);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt", Integer.class)).isEqualTo(1);
        store.registerExternalStorage("other-tenant", "key",
                registration("other-provider", "volume", "other-workspace", "/aliases/two"));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage_owner", Integer.class)).isEqualTo(2);
    }

    @Test
    public void concurrentCrossTenantAliasRegistrationHasExactlyOneWinner() throws Exception {
        var start = new CountDownLatch(1);
        try (var pool = Executors.newFixedThreadPool(2)) {
            var attempts = List.of("one", "two").stream().map(tenant -> pool.submit(() -> {
                start.await(5, TimeUnit.SECONDS);
                try {
                    store.registerExternalStorage(tenant, "key", registration("provider", tenant, "workspace", "/shared"));
                    return "registered";
                } catch (RuntimeBrokerException error) {
                    return error.getCode();
                }
            })).toList();
            start.countDown();
            assertThat(List.of(attempts.get(0).get(10, TimeUnit.SECONDS), attempts.get(1).get(10, TimeUnit.SECONDS)))
                    .containsExactlyInAnyOrder("registered", "alias_conflict");
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage", Integer.class)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage_owner", Integer.class)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt", Integer.class)).isEqualTo(1);
    }

    @Test
    public void externalRegistrationCannotEnterLocalExecutionAndCannotAdoptLegacyAliases() {
        for (String kind : List.of("LOCAL", "UNREGISTERED")) {
            jdbc.update("INSERT INTO ma_storage (tenant_id, storage_id, storage_kind) VALUES (?, ?, ?)",
                    "tenant", kind, kind);
            assertThat(LocalStorageOwners.alias(jdbc, "tenant", kind, false).get("storage_kind")).isEqualTo(kind);
            WorkspaceStorageKindGuard.requireLocalAlias(jdbc, "tenant", kind);
            WorkspaceStorageKindGuard.requireExecutionAlias(jdbc, "tenant", kind);
            assertConflict(() -> store.registerExternalStorage("tenant", kind,
                    registration("provider", kind, kind, "/aliases/" + kind)), "alias_conflict");
        }
        store.registerExternalStorage("tenant", "key", registration("provider", "volume", "workspace", "/aliases/one"));
        assertThatThrownBy(() -> WorkspaceStorageKindGuard.requireLocalAlias(jdbc, "tenant", "workspace"))
                .isInstanceOf(RuntimeBrokerException.class);
        assertThatThrownBy(() -> WorkspaceStorageKindGuard.requireExecutionAlias(jdbc, "tenant", "workspace"))
                .isInstanceOf(RuntimeBrokerException.class);
        assertThatThrownBy(() -> LocalStorageOwners.key(jdbc, "tenant", "workspace"))
                .isInstanceOf(RuntimeBrokerException.class);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage_owner", Integer.class)).isEqualTo(1);
    }

    @Test
    public void onlyLoopbackOperatorCanRegisterAndForwardedHeadersGrantNoAccess()
            throws Exception {
        String body = body(registration("provider", "volume", "workspace", "/aliases/one"), "key", "request");
        mvc.perform(post(ROUTE).header("X-Qwen-Tenant-Id", "tenant").contentType("application/json").content(body))
                .andExpect(status().isForbidden()).andExpect(header().string("Cache-Control", "no-store"));
        mvc.perform(operator().content(body).with(request -> {
            request.setRemoteAddr("192.0.2.1");
            return request;
        }).header("X-Forwarded-For", "127.0.0.1")).andExpect(status().isForbidden());
        properties.getInternalServer().setPort(9091);
        properties.getInternalServer().setAddress("127.0.0.1");
        mvc.perform(operator().content(body)).andExpect(status().isForbidden());
        properties.getInternalServer().setPort(0);
        server.setAddress(InetAddress.getByName("0.0.0.0"));
        mvc.perform(operator().content(body)).andExpect(status().isForbidden());
        server.setAddress(InetAddress.getByName("127.0.0.1"));
        properties.getRuntimeBroker().setToken("");
        mvc.perform(operator().content(body)).andExpect(status().isForbidden());
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage", Integer.class)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt", Integer.class)).isZero();
    }

    @Test
    public void unsafePathsAndNonStorageIdentitiesAreRejectedWithoutLeakingInput()
            throws Exception {
        String valid = body(registration("provider", "volume", "workspace", "/aliases/one"), "key", "request");
        for (String invalid : List.of("/", "/a/../b", "/a//b", "/a/", "relative", "C:\\private")) {
            var document = json.readTree(valid);
            ((ObjectNode) document.path("alias")).put("mountRoot", invalid);
            mvc.perform(operator().content(document.toString())).andExpect(status().isBadRequest())
                    .andExpect(jsonPath("$.error.code").value("invalid_external_storage_registration"))
                    .andExpect(jsonPath("$.error.message").value("Invalid external storage registration."));
        }
        mvc.perform(operator().content(valid.replace("\"registrationRevision\":1", "\"registrationRevision\":1.5")))
                .andExpect(status().isBadRequest());
        mvc.perform(operator().content(valid.replace("\"volume\"", "\"sandbox/id\"")))
                .andExpect(status().isBadRequest());
        mvc.perform(operator().content(valid.replace("\"identity\":", "\"identity\":{},\"identity\":")))
                .andExpect(status().isBadRequest());
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage", Integer.class)).isZero();
    }

    @Test
    public void theProvisionerReadPathResolvesOnlyTheTenantBoundAlias() {
        var registration = registration("provider", "volume", "workspace", "/aliases/one");
        store.registerExternalStorage("tenant", "key", registration);
        int storage = jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage", Integer.class);
        int owners = jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage_owner", Integer.class);
        int receipts = jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt", Integer.class);

        var found = store.find("tenant", "workspace");
        assertThat(found).isPresent();
        assertThat(found.get().providerId()).isEqualTo("provider");
        assertThat(found.get().physicalKey()).isEqualTo("volume");
        assertThat(found.get().registrationRevision()).isEqualTo(1);
        assertThat(found.get().tenantWorkspaceId()).isEqualTo("workspace");
        assertThat(found.get().aliasPath()).isEqualTo("/aliases/one");
        assertThat(found.get().mountRoot()).isEqualTo("/worker/workspace");
        assertThat(found.get().toString()).isEqualTo("RegisteredExternalStorage[redacted]");

        // The read path resolves no other tenant and no other alias, and writes nothing.
        assertThat(store.find("tenant-other", "workspace")).isEmpty();
        assertThat(store.find("tenant", "workspace-other")).isEmpty();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage", Integer.class)).isEqualTo(storage);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage_owner", Integer.class)).isEqualTo(owners);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt", Integer.class)).isEqualTo(receipts);
        assertThatThrownBy(() -> store.find(null, "workspace"))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getStatusCode()).isEqualTo(400);
                    assertThat(error.getCode()).isEqualTo("invalid_external_storage_registration");
                });
    }

    @Test
    public void batchStatesUseCanonicalAliasesForEachPageAndIgnoreDuplicateInputs() {
        store.registerExternalStorage("tenant", "one", registration("provider", "one", "one", "/aliases/one"));
        store.registerExternalStorage("tenant", "two", registration("provider", "two", "two", "/aliases/two"));
        store.registerExternalStorage("other-tenant", "one", registration("other-provider", "one", "one", "/other/one"));
        var trace = new StoreLockTrace(jdbc.getDataSource());
        var reader = new ExternalStorageRegistrationStore(new ManagedSchemaJdbcTemplate(trace), manager);
        assertThat(reader.states("tenant", List.of())).isEmpty();
        assertThat(trace.events()).isEmpty();
        assertThat(reader.states("tenant", List.of("one", "one", "missing")))
                .containsOnlyKeys("one").containsEntry("one",
                        new ExternalStorageRegistrationStore.RegistrationState(true, "provider", "one", null, true));
        assertThat(reader.states("tenant", List.of("two"))).containsOnlyKeys("two");
        assertThat(reader.states("other-tenant", List.of("one", "two")))
                .containsOnlyKeys("one").containsEntry("one",
                        new ExternalStorageRegistrationStore.RegistrationState(true, "other-provider", "one", null, true));
        assertThat(trace.events().stream().filter(event -> event.phase() == StoreLockTrace.Phase.SUCCEEDED)
                .map(StoreLockTrace.Event::sql)).hasSize(3).allSatisfy(sql -> assertThat(sql)
                        .contains("s.tenant_id = ?", "s.storage_id in ("));
    }

    @Test
    public void findAllBatchesFindRowsAndSharesItsValidationFailures() {
        store.registerExternalStorage("tenant", "one", registration("provider", "one", "one", "/aliases/one"));
        store.registerExternalStorage("tenant", "two", registration("provider", "two", "two", "/aliases/two"));
        store.registerExternalStorage("other-tenant", "one", registration("other-provider", "one", "one", "/other/one"));
        assertThat(store.findAll("tenant", List.of("one", "two", "one", "missing")))
                .containsOnlyKeys("one", "two");
        assertThat(store.findAll("tenant", List.of("two")).get("two").providerId()).isEqualTo("provider");
        assertThat(store.findAll("tenant", List.of())).isEmpty();
        var trace = new StoreLockTrace(jdbc.getDataSource());
        var reader = new ExternalStorageRegistrationStore(new ManagedSchemaJdbcTemplate(trace), manager);
        assertThat(reader.findAll("tenant", List.of("one", "two", "one"))).containsOnlyKeys("one", "two");
        assertThat(trace.events().stream().filter(event -> event.phase() == StoreLockTrace.Phase.SUCCEEDED)
                .map(StoreLockTrace.Event::sql)).hasSize(1)
                .allSatisfy(sql -> assertThat(sql).contains("s.tenant_id = ?", "s.storage_id in ("));
        jdbc.update("UPDATE ma_storage SET registration_json = 'not-json' WHERE tenant_id = 'tenant' AND storage_id = 'one'");
        assertThatThrownBy(() -> store.findAll("tenant", List.of("two", "one")))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getStatusCode()).isEqualTo(503);
                    assertThat(error.getCode()).isEqualTo("runtime_external_unavailable");
                });
        String otherJson = jdbc.queryForObject("SELECT registration_json FROM ma_storage"
                + " WHERE tenant_id = 'other-tenant' AND storage_id = 'one'", String.class);
        jdbc.update("UPDATE ma_storage SET registration_json = ? WHERE tenant_id = 'tenant' AND storage_id = 'one'",
                otherJson);
        assertThatThrownBy(() -> store.findAll("tenant", List.of("one")))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getStatusCode()).isEqualTo(409);
                    assertThat(error.getCode()).isEqualTo("external_storage_registration_mismatch");
                });
    }

    @org.junit.jupiter.params.ParameterizedTest
    @org.junit.jupiter.params.provider.ValueSource(strings = {"alias", "tenant", "storage", "json", "revision", "owner", "mount", "retired"})
    public void batchStatesIsolateCorruptOrMismatchedRegistrations(String corruption) {
        store.registerExternalStorage("tenant", "good", registration("provider", "good", "good", "/aliases/good"));
        store.registerExternalStorage("tenant", "bad", registration("provider", "bad", "bad", "/aliases/bad"));
        switch (corruption) {
            // The alias identity is the raw (tenant_id, storage_id) tuple now; the
            // remaining alias-level drift is a physical mapping with no owner row.
            case "alias" -> jdbc.update("UPDATE ma_storage SET physical_id = ? WHERE tenant_id = ? AND storage_id = ?",
                    WorkspaceTestStorage.key("other-tenant", "bad"), "tenant", "bad");
            case "tenant" -> jdbc.update("UPDATE ma_storage SET tenant_id = 'other-tenant' WHERE tenant_id = ? AND storage_id = ?", "tenant", "bad");
            case "storage" -> jdbc.update("UPDATE ma_storage SET storage_id = 'other-storage' WHERE tenant_id = ? AND storage_id = ?", "tenant", "bad");
            case "json" -> jdbc.update("UPDATE ma_storage SET registration_json = 'not-json' WHERE tenant_id = ? AND storage_id = ?", "tenant", "bad");
            case "revision" -> jdbc.update("UPDATE ma_storage SET registration_revision = 2 WHERE tenant_id = ? AND storage_id = ?", "tenant", "bad");
            case "owner" -> jdbc.update("UPDATE ma_storage SET physical_id = ? WHERE tenant_id = ? AND storage_id = ?",
                    registration("provider", "good", "good", "/aliases/good").identity().ownerKey(), "tenant", "bad");
            case "mount" -> jdbc.update("UPDATE ma_storage_owner SET mount_root = '/changed' WHERE physical_id = ?",
                    registration("provider", "bad", "bad", "/aliases/bad").identity().ownerKey());
            case "retired" -> jdbc.update("UPDATE ma_storage SET registration_state = 'RETIRED' WHERE tenant_id = ? AND storage_id = ?", "tenant", "bad");
            default -> throw new AssertionError(corruption);
        }
        assertThat(store.states("tenant", List.of("bad", "good", "bad"))).containsOnlyKeys("good");
        assertThat(store.states("tenant", List.of("good"))).containsOnlyKeys("good");
        assertThat(store.states("tenant", List.of("bad"))).isEmpty();
    }

    @Test
    public void theProvisionerReadPathRefusesADurableRowThatDisagreesWithItself() {
        store.registerExternalStorage("tenant", "key",
                registration("provider", "volume", "workspace", "/aliases/one"));
        // A revision or mount root that drifted away from the persisted JSON is
        // never reconciled by picking one side.
        jdbc.update("UPDATE ma_storage SET registration_revision = 2");
        assertReadPathMismatch();
        jdbc.update("UPDATE ma_storage SET registration_revision = 1");
        jdbc.update("UPDATE ma_storage_owner SET mount_root = '/worker/other'");
        assertReadPathMismatch();
    }

    @Test
    public void aRetiredOrRetiringRegistrationResolvesEmpty() {
        store.registerExternalStorage("tenant", "key",
                registration("provider", "volume", "workspace", "/aliases/one"));
        assertThat(store.find("tenant", "workspace")).isPresent();
        for (String state : List.of("RETIRING", "RETIRED")) {
            jdbc.update("UPDATE ma_storage SET registration_state = ?", state);
            assertThat(store.find("tenant", "workspace"))
                    .as("a %s row is not a registration", state).isEmpty();
        }
        jdbc.update("UPDATE ma_storage SET registration_state = 'REGISTERED'");
        assertThat(store.find("tenant", "workspace")).isPresent();
    }

    @Test
    public void aRegistrationRevisionMustStayInsideTheExactJsonRange() {
        long max = ExternalStorageRegistration.ExternalStorageIdentity
                .MAX_REGISTRATION_REVISION;
        assertThat(max).isEqualTo(9_007_199_254_740_991L);
        assertThat(new ExternalStorageRegistration.ExternalStorageIdentity(
                "provider", "volume", max).registrationRevision()).isEqualTo(max);
        assertThatThrownBy(() -> new ExternalStorageRegistration.ExternalStorageIdentity(
                "provider", "volume", max + 1))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessage("Invalid external storage registration.");
        // The registry record mirrors the same bound without importing the DTO.
        assertThat(com.alibaba.qwen.code.runtimebroker.spi.ExternalStorageRegistry
                .RegisteredExternalStorage.MAX_REGISTRATION_REVISION).isEqualTo(max);
        assertThatThrownBy(() -> new com.alibaba.qwen.code.runtimebroker.spi.ExternalStorageRegistry.RegisteredExternalStorage("provider", "volume",
                        max + 1, "workspace", "/aliases/one", "/worker/workspace"))
                .isInstanceOf(IllegalArgumentException.class);
    }

    @Test
    public void registrationUsesAliasPathHashWithoutScanningRegistrationJson() {
        var trace = new StoreLockTrace(jdbc.getDataSource());
        var tracedStore = new ExternalStorageRegistrationStore(new ManagedSchemaJdbcTemplate(trace), manager);
        tracedStore.registerExternalStorage("tenant", "key",
                registration("provider", "volume", "workspace", "/aliases/indexed"));
        String storedHash = jdbc.queryForObject(
                "SELECT alias_path_hash FROM ma_storage WHERE tenant_id = ? AND storage_id = ?",
                String.class, "tenant", "workspace");
        assertThat(storedHash).hasSize(64).matches("[0-9a-f]{64}");
        assertThat(trace.events().stream()
                .map(StoreLockTrace.Event::sql)
                .filter(sql -> sql != null))
                .anySatisfy(sql -> assertThat(sql).contains("alias_path_hash"))
                .noneMatch(sql -> sql.contains("SELECT registration_json FROM ma_storage"));
    }

    @Test
    public void anUnreadableRegistrationIsRetryableInsteadOfPermanent() {
        store.registerExternalStorage("tenant", "key",
                registration("provider", "volume", "workspace", "/aliases/one"));
        jdbc.update("UPDATE ma_storage SET registration_json = 'not-json'");
        assertThatThrownBy(() -> store.find("tenant", "workspace"))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getStatusCode()).isEqualTo(503);
                    assertThat(error.getCode()).isEqualTo("runtime_external_unavailable");
                    assertThat(error.isRetryable()).isTrue();
                });
    }

    private void assertReadPathMismatch() {
        assertThatThrownBy(() -> store.find("tenant", "workspace"))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getStatusCode()).isEqualTo(409);
                    assertThat(error.getCode())
                            .isEqualTo("external_storage_registration_mismatch");
                });
    }

    @Test
    public void batchStatesMapsAllowsForegroundShellFromPersistedRegistration() {
        String pwWorkspace = "pw_" + "b".repeat(16);
        String pwPhysical = "pwk_" + "a".repeat(48);
        store.registerExternalStorage("tenant", "no-shell", new ExternalStorageRegistration(
                new ExternalStorageIdentity("worker-gateway", "phys-no-shell", 1),
                new StorageAlias("ws-no-shell", "/aliases/no-shell", "/worker/no-shell",
                        "session", null, null, false)));
        store.registerExternalStorage("tenant", "shell", new ExternalStorageRegistration(
                new ExternalStorageIdentity("worker-gateway", "phys-shell", 1),
                new StorageAlias("ws-shell", "/aliases/shell", "/worker/shell",
                        "session", null, null, true)));
        store.registerExternalStorage("tenant", "pw-pending", new ExternalStorageRegistration(
                new ExternalStorageIdentity("worker-gateway", pwPhysical, 1),
                new StorageAlias(pwWorkspace, "/personal/" + pwWorkspace, "/personal/" + pwWorkspace,
                        "session", null, null, null)));

        var states = store.states("tenant", List.of("ws-no-shell", "ws-shell", pwWorkspace));
        assertThat(states).containsOnlyKeys("ws-no-shell", "ws-shell", pwWorkspace);
        assertThat(states.get("ws-no-shell"))
                .isEqualTo(new ExternalStorageRegistrationStore.RegistrationState(
                        true, "worker-gateway", "ws-no-shell", "session", false));
        assertThat(states.get("ws-shell"))
                .isEqualTo(new ExternalStorageRegistrationStore.RegistrationState(
                        true, "worker-gateway", "ws-shell", "session", true));
        assertThat(states.get(pwWorkspace))
                .isEqualTo(new ExternalStorageRegistrationStore.RegistrationState(
                        true, "worker-gateway", pwWorkspace, "session", false));
    }

    @Test
    public void registrationJsonWithUnknownOptionalAliasKeyRemainsReadable() throws Exception {
        store.registerExternalStorage("tenant", "key",
                registration("provider", "volume", "workspace", "/aliases/one"));
        var root = (ObjectNode) json.readTree(
                jdbc.queryForObject("SELECT registration_json FROM ma_storage"
                        + " WHERE tenant_id = 'tenant' AND storage_id = 'workspace'", String.class));
        ((ObjectNode) root.get("alias"))
                .putObject("futureOptionalSetting").put("version", 2);
        jdbc.update("UPDATE ma_storage SET registration_json = ? WHERE tenant_id = 'tenant' AND storage_id = 'workspace'",
                json.writeValueAsString(root));

        assertThat(store.states("tenant", List.of("workspace"))).containsKey("workspace");
        assertThat(store.find("tenant", "workspace")).isPresent()
                .get().satisfies(found -> assertThat(found.tenantWorkspaceId()).isEqualTo("workspace"));

        String stored = json.writeValueAsString(root);
        String withShellString = stored.replace(
                "\"tenantWorkspaceId\"", "\"foregroundShellSupported\":\"yes\",\"tenantWorkspaceId\"");
        assertThatThrownBy(() -> com.alibaba.qwen.code.runtimebroker.spi.ExternalStorageRegistry
                .decodeRegistration(withShellString))
                .isInstanceOf(IllegalArgumentException.class);
        ((ObjectNode) root.get("alias")).remove("mountRoot");
        assertThatThrownBy(() -> com.alibaba.qwen.code.runtimebroker.spi.ExternalStorageRegistry
                .decodeRegistration(json.writeValueAsString(root)))
                .isInstanceOf(IllegalArgumentException.class);
    }

    @Test
    public void updateExternalStorageCapabilitiesPreservesUnknownOptionalAliasKeys() throws Exception {
        store.registerExternalStorage("tenant", "key",
                registration("provider", "volume", "workspace", "/aliases/one"));
        String select = "SELECT registration_json FROM ma_storage"
                + " WHERE tenant_id = 'tenant' AND storage_id = 'workspace'";
        String update = "UPDATE ma_storage SET registration_json = ?"
                + " WHERE tenant_id = 'tenant' AND storage_id = 'workspace'";

        var root = json.readTree(jdbc.queryForObject(select, String.class));
        var alias = (ObjectNode) root.get("alias");
        alias.putObject("futureOptionalSetting").put("version", 2).put("tag", "retained");
        alias.put("foregroundShellSupported", false);
        jdbc.update(update, json.writeValueAsString(root));

        for (boolean enabled : List.of(true, false)) {
            assertThat(store.updateExternalStorageCapabilities("tenant", "provider", "workspace", enabled).updated())
                    .isTrue();
            alias.put("foregroundShellSupported", enabled);
            assertThat(json.readTree(jdbc.queryForObject(select, String.class))).isEqualTo(root);
            assertThat(store.updateExternalStorageCapabilities("tenant", "provider", "workspace", enabled).updated())
                    .isFalse();
            assertThat(json.readTree(jdbc.queryForObject(select, String.class))).isEqualTo(root);
        }
    }

    @Test
    public void updateExternalStorageCapabilitiesRejectsMalformedAliasesBeforeComparingFlags() throws Exception {
        store.registerExternalStorage("tenant", "key",
                registration("provider", "volume", "workspace", "/aliases/one"));
        String select = "SELECT registration_json FROM ma_storage"
                + " WHERE tenant_id = 'tenant' AND storage_id = 'workspace'";
        String update = "UPDATE ma_storage SET registration_json = ?"
                + " WHERE tenant_id = 'tenant' AND storage_id = 'workspace'";
        var root = json.readTree(jdbc.queryForObject(select, String.class));
        var alias = (ObjectNode) root.get("alias");
        for (Object invalid : List.of("true", "false", 1, 0, "yes")) {
            alias.set("foregroundShellSupported", json.valueToTree(invalid));
            String encoded = json.writeValueAsString(root);
            jdbc.update(update, encoded);
            assertThatThrownBy(() -> store.updateExternalStorageCapabilities("tenant", "provider", "workspace", true))
                    .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                        assertThat(error.getStatusCode()).isEqualTo(409);
                        assertThat(error.getCode()).isEqualTo("workspace_unavailable");
                    });
            assertThat(jdbc.queryForObject(select, String.class)).isEqualTo(encoded);
        }

        // A missing required alias key is still rejected.
        alias.remove("foregroundShellSupported");
        alias.remove("mountRoot");
        jdbc.update(update, json.writeValueAsString(root));
        assertThatThrownBy(() -> store.updateExternalStorageCapabilities("tenant", "provider", "workspace", true))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getStatusCode()).isEqualTo(409);
                    assertThat(error.getCode()).isEqualTo("workspace_unavailable");
                });
    }

    @Test
    public void updateExternalStorageCapabilitiesNoOpTakesNoPlacementLockOrTransaction() {
        store.registerExternalStorage("tenant", "key",
                registration("provider", "volume", "workspace", "/aliases/one"));
        var trace = new StoreLockTrace(jdbc.getDataSource());
        var tracedStore = new ExternalStorageRegistrationStore(new ManagedSchemaJdbcTemplate(trace), manager);

        assertThat(tracedStore.updateExternalStorageCapabilities(
                "tenant", "provider", "workspace", true).updated()).isTrue();
        List<String> firstSql = trace.events().stream()
                .filter(event -> event.phase() == StoreLockTrace.Phase.SUCCEEDED)
                .map(StoreLockTrace.Event::sql).toList();
        assertThat(firstSql).anyMatch(sql -> sql.startsWith("update ma_storage "))
                .noneMatch(sql -> sql.contains("ma_tenant_guard"));

        trace.clear();
        var noop = tracedStore.updateExternalStorageCapabilities("tenant", "provider", "workspace", true);
        assertThat(noop.updated()).isFalse();
        List<String> noopSql = trace.events().stream()
                .filter(event -> event.phase() == StoreLockTrace.Phase.SUCCEEDED)
                .map(StoreLockTrace.Event::sql).toList();
        assertThat(noopSql).isNotEmpty()
                .noneMatch(sql -> sql.contains("ma_tenant_guard"))
                .anyMatch(sql -> sql.startsWith("update ma_storage set gmt_modified = greatest(gmt_modified + 1, ?)"))
                .noneMatch(sql -> sql.startsWith("update ma_storage set registration_json"));
        assertThat(trace.events()).noneMatch(event -> event.phase() == StoreLockTrace.Phase.BEGIN);

        assertThatThrownBy(() -> tracedStore.updateExternalStorageCapabilities(
                "tenant", "other-provider", "workspace", true))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error ->
                        assertThat(error.getStatusCode()).isEqualTo(403));
        assertThatThrownBy(() -> tracedStore.updateExternalStorageCapabilities(
                "tenant", "provider", "workspace-missing", true))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error ->
                        assertThat(error.getStatusCode()).isEqualTo(404));
    }

    @Test
    public void updateExternalStorageCapabilitiesNoOpIsLinearizableUnderConcurrentWriter() throws Exception {
        store.registerExternalStorage("tenant", "key",
                registration("provider", "volume", "workspace", "/aliases/one"));
        store.updateExternalStorageCapabilities("tenant", "provider", "workspace", false);

        var selected = new CountDownLatch(1);
        var proceed = new CountDownLatch(1);
        var once = new java.util.concurrent.atomic.AtomicBoolean(false);
        var slowJdbc = new ManagedSchemaJdbcTemplate(jdbc.getDataSource()) {
            @Override
            public List<java.util.Map<String, Object>> queryForList(String sql, Object... args) {
                List<java.util.Map<String, Object>> rows = super.queryForList(sql, args);
                if (sql.contains("FROM ma_storage s") && once.compareAndSet(false, true)) {
                    selected.countDown();
                    try {
                        proceed.await(5, TimeUnit.SECONDS);
                    } catch (InterruptedException error) {
                        Thread.currentThread().interrupt();
                    }
                }
                return rows;
            }
        };
        var slowStore = new ExternalStorageRegistrationStore(slowJdbc, manager);
        var executor = Executors.newSingleThreadExecutor();
        try {
            var pending = executor.submit(() -> slowStore.updateExternalStorageCapabilities(
                    "tenant", "provider", "workspace", false));
            assertThat(selected.await(5, TimeUnit.SECONDS)).isTrue();
            var concurrent = store.updateExternalStorageCapabilities(
                    "tenant", "provider", "workspace", true);
            assertThat(concurrent.updated()).isTrue();
            proceed.countDown();
            var second = pending.get(5, TimeUnit.SECONDS);
            assertThat(second.updated()).isTrue();
            assertThat(second.foregroundShellSupported()).isFalse();
            assertThat(store.find("tenant", "workspace").orElseThrow().foregroundShellSupported())
                    .isEqualTo(Boolean.FALSE);
        } finally {
            proceed.countDown();
            executor.shutdownNow();
        }
    }

    @Test
    public void updateExternalStorageCapabilitiesRejectsRowDriftLikeFind() {
        store.registerExternalStorage("tenant", "key",
                registration("provider", "volume", "workspace", "/aliases/one"));
        String before = jdbc.queryForObject(
                "SELECT registration_json FROM ma_storage WHERE storage_id = ?", String.class, "workspace");

        jdbc.update("UPDATE ma_storage SET registration_revision = registration_revision + 1 WHERE storage_id = ?",
                "workspace");
        assertRowDriftRejected(before);

        jdbc.update("UPDATE ma_storage SET registration_revision = registration_revision - 1 WHERE storage_id = ?",
                "workspace");
        jdbc.update("UPDATE ma_storage_owner SET mount_root = '/drifted'");
        assertRowDriftRejected(before);
    }

    private void assertRowDriftRejected(String expectedJson) {
        assertThatThrownBy(() -> store.updateExternalStorageCapabilities(
                "tenant", "provider", "workspace", true))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getStatusCode()).isEqualTo(409);
                    assertThat(error.getCode()).isEqualTo("external_storage_registration_mismatch");
                    assertThat(error.isRetryable()).isFalse();
                });
        assertThat(jdbc.queryForObject(
                "SELECT registration_json FROM ma_storage WHERE storage_id = ?", String.class, "workspace"))
                .isEqualTo(expectedJson);
    }

    @Test
    public void updateExternalStorageCapabilitiesCasExhaustionReturnsRetryableConflict() {
        store.registerExternalStorage("tenant", "key",
                registration("provider", "volume", "workspace", "/aliases/one"));
        String before = jdbc.queryForObject(
                "SELECT registration_json FROM ma_storage WHERE storage_id = ?", String.class, "workspace");
        var attempts = new java.util.concurrent.atomic.AtomicInteger();
        var alwaysConflictJdbc = new ManagedSchemaJdbcTemplate(jdbc.getDataSource()) {
            @Override
            public List<java.util.Map<String, Object>> queryForList(String sql, Object... args) {
                List<java.util.Map<String, Object>> rows = super.queryForList(sql, args);
                if (sql.contains("FROM ma_storage s")) {
                    int round = attempts.incrementAndGet();
                    if (round <= 4) {
                        // Commit a real competing write on the normal store before every CAS.
                        store.updateExternalStorageCapabilities("tenant", "provider", "workspace",
                                round % 2 == 1);
                    }
                }
                return rows;
            }
        };
        var conflictingStore = new ExternalStorageRegistrationStore(alwaysConflictJdbc, manager);

        assertThatThrownBy(() -> conflictingStore.updateExternalStorageCapabilities(
                "tenant", "provider", "workspace", false))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getStatusCode()).isEqualTo(409);
                    assertThat(error.getCode()).isEqualTo("external_storage_conflict");
                    assertThat(error.isRetryable()).isTrue();
                });
        assertThat(attempts.get()).isEqualTo(4);
        assertThat(jdbc.queryForObject(
                "SELECT registration_json FROM ma_storage WHERE storage_id = ?", String.class, "workspace"))
                .isNotNull();
    }

    @Test
    public void registrationRequiresABooleanGrepFlag() throws Exception {
        var request = json.readTree(body(registration("provider", "volume", "workspace", "/aliases/one"),
                "key", "request"));
        var alias = (ObjectNode) request.get("alias");
        for (Object value : List.of(-1, 0, "true", "false", "")) {
            alias.set("grepSupported", json.valueToTree(value));
            mvc.perform(operator().content(json.writeValueAsBytes(request)))
                    .andExpect(status().isBadRequest())
                    .andExpect(jsonPath("$.error.code").value("invalid_external_storage_registration"));
        }
        assertThat(store.find("tenant", "workspace")).isEmpty();
        alias.put("grepSupported", true);
        mvc.perform(operator().content(json.writeValueAsBytes(request))).andExpect(status().isOk());
        assertThat(store.find("tenant", "workspace").orElseThrow().allowsGrep()).isTrue();
    }

    @Test
    public void grepSupportedFailsClosedWhenNullOrFalsePersistsInAliasJsonAndRejectsMalformed() throws Exception {
        var legacy = registration("provider", "volume", "workspace", "/aliases/one");
        assertThat(legacy.alias().grepSupported()).isNull();
        assertThat(legacy.allowsGrep()).isFalse();
        assertThat(json.writeValueAsString(legacy)).doesNotContain("grepSupported");

        var explicitFalse = new ExternalStorageRegistration(
                new ExternalStorageIdentity("provider", "volume", 1),
                new StorageAlias("workspace", "/aliases/one", "/worker/workspace",
                        "session", null, null, true, false));
        assertThat(explicitFalse.allowsGrep()).isFalse();
        var explicitTrue = new ExternalStorageRegistration(
                new ExternalStorageIdentity("provider", "volume", 1),
                new StorageAlias("workspace", "/aliases/one", "/worker/workspace",
                        "session", null, null, true, true));
        assertThat(explicitTrue.allowsGrep()).isTrue();

        assertThatThrownBy(() -> new com.alibaba.qwen.code.runtimebroker.spi.ExternalStorageRegistry
                .RegisteredExternalStorage("provider", null, 1, "ephemeral",
                        "/worker/workspace", "/worker/workspace", "tenant", null, null, false, null, true))
                .isInstanceOf(IllegalArgumentException.class);

        store.registerExternalStorage("tenant", "key", legacy);
        var initial = store.find("tenant", "workspace").orElseThrow();
        assertThat(initial.grepSupported()).isNull();
        assertThat(initial.allowsGrep()).isFalse();

        // Legacy 4-arg update omits grepSupported and keeps it unset.
        var shellOnly = store.updateExternalStorageCapabilities("tenant", "provider", "workspace", true);
        assertThat(shellOnly.updated()).isTrue();
        assertThat(shellOnly.grepSupported()).isNull();
        assertThat(store.find("tenant", "workspace").orElseThrow().allowsGrep()).isFalse();

        // Enabling grepSupported persists in alias JSON; repeating is a no-op.
        var enabled = store.updateExternalStorageCapabilities("tenant", "provider", "workspace", true, true);
        assertThat(enabled.updated()).isTrue();
        assertThat(enabled.grepSupported()).isTrue();
        var afterEnable = store.find("tenant", "workspace").orElseThrow();
        assertThat(afterEnable.grepSupported()).isTrue();
        assertThat(afterEnable.allowsGrep()).isTrue();
        assertThat(store.updateExternalStorageCapabilities("tenant", "provider", "workspace", true, true).updated())
                .isFalse();

        // Legacy 4-arg update (grepSupported=null) preserves existing grepSupported=true.
        var legacyAfterEnable = store.updateExternalStorageCapabilities("tenant", "provider", "workspace", false);
        assertThat(legacyAfterEnable.updated()).isTrue();
        assertThat(legacyAfterEnable.grepSupported()).isTrue();
        assertThat(store.find("tenant", "workspace").orElseThrow().allowsGrep()).isTrue();

        // Downgrading grepSupported to false persists and flips allowsGrep() to false.
        var disabled = store.updateExternalStorageCapabilities("tenant", "provider", "workspace", false, false);
        assertThat(disabled.updated()).isTrue();
        assertThat(disabled.grepSupported()).isFalse();
        assertThat(store.find("tenant", "workspace").orElseThrow().allowsGrep()).isFalse();

        // Malformed grepSupported in registration_json is rejected before comparing flags.
        String select = "SELECT registration_json FROM ma_storage"
                + " WHERE tenant_id = 'tenant' AND storage_id = 'workspace'";
        var root = (ObjectNode) json.readTree(jdbc.queryForObject(select, String.class));
        ((ObjectNode) root.get("alias")).put("grepSupported", "yes");
        String malformed = json.writeValueAsString(root);
        assertThatThrownBy(() -> com.alibaba.qwen.code.runtimebroker.spi.ExternalStorageRegistry
                .decodeRegistration(malformed))
                .isInstanceOf(IllegalArgumentException.class);
        jdbc.update("UPDATE ma_storage SET registration_json = ? WHERE tenant_id = 'tenant' AND storage_id = 'workspace'",
                malformed);
        assertThatThrownBy(() -> store.updateExternalStorageCapabilities("tenant", "provider", "workspace", true, true))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getStatusCode()).isEqualTo(409);
                    assertThat(error.getCode()).isEqualTo("workspace_unavailable");
                });
    }

    @Test
    public void legacyPersonalWorkerRegistrationReplayToleratesSyncedGrepSupported() {
        var registration = new ExternalStorageRegistration(
                new ExternalStorageIdentity("worker-gateway", "pwk_" + "a".repeat(48), 1),
                new StorageAlias("pw_" + "b".repeat(16), "/personal/ws", "/personal/ws",
                        "session", "actor-alice", true));
        store.registerExternalStorage("tenant", "pw-storage-" + "1".repeat(32), registration);
        store.updateExternalStorageCapabilities("tenant", "worker-gateway", "pw_" + "b".repeat(16), true, true);

        var replayed = store.registerExternalStorage("tenant", "pw-storage-" + "2".repeat(32), registration);
        assertThat(replayed.storageKind()).isEqualTo("EXTERNAL");
        assertThat(store.find("tenant", "pw_" + "b".repeat(16)).orElseThrow().allowsGrep()).isTrue();
    }

    private MockHttpServletRequestBuilder operator() {
        return post(ROUTE).contentType("application/json").header("X-Qwen-Tenant-Id", "tenant")
                .header("Authorization", "Bearer operator-secret").with(request -> {
                    request.setLocalAddr("127.0.0.1");
                    request.setRemoteAddr("127.0.0.1");
                    return request;
                });
    }

    private String body(ExternalStorageRegistration registration, String key, String requestId) throws Exception {
        return json.writeValueAsString(new ExternalStorageRegistrationController.Request(
                registration.identity(), registration.alias(), key, requestId));
    }

    private static ExternalStorageRegistration registration(String provider, String physical, String workspace, String path) {
        return new ExternalStorageRegistration(new ExternalStorageIdentity(provider, physical, 1),
                new StorageAlias(workspace, path, "/worker/workspace"));
    }

    private static void assertConflict(Runnable action, String code) {
        assertThatThrownBy(action::run).isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
            assertThat(error.getStatusCode()).isEqualTo(409);
            assertThat(error.getCode()).isEqualTo(code);
            assertThat(error.getMessage()).isEqualTo("External storage registration conflicts with existing ownership.");
        });
    }
}
