package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.event.MessageMaterializer;
import com.alibaba.qwen.code.managedagent.persistence.ManagedToolResultProjector;
import com.alibaba.qwen.code.managedagent.session.ActionResponseCoordinator;
import com.alibaba.qwen.code.managedagent.session.HarnessCoordinator;
import com.alibaba.qwen.code.managedagent.session.HostedCleanupRetryCoordinator;
import com.alibaba.qwen.code.managedagent.session.SessionLifecycleCoordinator;
import com.alibaba.qwen.code.managedagent.session.WakeRecovery;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.managedagent.workspace.ChildResultRelay;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;
import org.springframework.boot.test.system.CapturedOutput;
import org.springframework.boot.test.system.OutputCaptureExtension;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.annotation.MergedAnnotation;
import org.springframework.core.type.AnnotationMetadata;
import org.springframework.core.type.classreading.SimpleMetadataReaderFactory;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.scheduling.annotation.Schedules;

import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.TimeUnit;
import java.util.function.Consumer;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatCode;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

public class ManagedAgentPropertiesTest {
    private static final String DURABLE_KEY = "qwen.managed-agent.runtime-broker.durable-local-process";
    private static final String TRUSTED_KEY =
            "qwen.managed-agent.runtime-broker.trusted-local-reboot-recovery";

    @Test
    void actionParkingRequiresWakeDispatchAtStartup() {
        var environment = new org.springframework.mock.env.MockEnvironment()
                .withProperty("qwen.managed-agent.action-parking.enabled", "true");
        var properties = new ManagedAgentProperties();
        properties.setEnvironment(environment);
        assertThatThrownBy(properties::validateWorkspaceFiles)
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("wake-dispatch.enabled");

        environment.setProperty("qwen.managed-agent.wake-dispatch.enabled", "true");
        assertThatCode(properties::validateWorkspaceFiles).doesNotThrowAnyException();
    }

    @Test
    void actionParkingIdleDelayBindsInSecondsAndEnforcesRange() {
        new ApplicationContextRunner()
                .withUserConfiguration(PropertiesConfiguration.class)
                .withPropertyValues(
                        "qwen.managed-agent.wake-dispatch.enabled=true",
                        "qwen.managed-agent.action-parking.enabled=true",
                        "qwen.managed-agent.action-parking.idle-delay=45")
                .run(started -> {
                    assertThat(started).hasNotFailed();
                    var properties = started.getBean(ManagedAgentProperties.class);
                    assertThat(properties.getActionParking().isEnabled()).isTrue();
                    assertThat(properties.getActionParking().getIdleDelay())
                            .isEqualTo(Duration.ofSeconds(45));
                });

        var tooShort = new ManagedAgentProperties();
        tooShort.getActionParking().setIdleDelay(Duration.ofMillis(999));
        assertThatThrownBy(tooShort::validateWorkspaceFiles)
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("action-parking.idle-delay");

        var tooLong = new ManagedAgentProperties();
        tooLong.getActionParking().setIdleDelay(Duration.ofMinutes(10).plusSeconds(1));
        assertThatThrownBy(tooLong::validateWorkspaceFiles)
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("action-parking.idle-delay");

        var atBounds = new ManagedAgentProperties();
        atBounds.getActionParking().setIdleDelay(Duration.ofSeconds(1));
        assertThatCode(atBounds::validateWorkspaceFiles).doesNotThrowAnyException();
        atBounds.getActionParking().setIdleDelay(Duration.ofMinutes(10));
        assertThatCode(atBounds::validateWorkspaceFiles).doesNotThrowAnyException();
    }

    @Test
    void generatedAccessorsKeepNestedBindingAndInternalStatePrivate() {
        new ApplicationContextRunner()
                .withUserConfiguration(PropertiesConfiguration.class)
                .withPropertyValues(
                        "qwen.managed-agent.service-user=  worker  ",
                        "qwen.managed-agent.model-catalog[0].model-id=model-one",
                        "qwen.managed-agent.model-catalog[0].label=Model One",
                        "qwen.managed-agent.harness.enabled=false",
                        "qwen.managed-agent.harness.load-timeout=12",
                        "qwen.managed-agent.automation.scan-delay=1200",
                        "qwen.managed-agent.runtime-broker.retention.batch-size=42",
                        "qwen.managed-agent.harness-credentials-applied=true",
                        "qwen.managed-agent.harness-broker-url=http://untrusted")
                .run(started -> {
                    assertThat(started).hasNotFailed();
                    var properties = started.getBean(ManagedAgentProperties.class);
                    assertThat(properties.getServiceUser()).isEqualTo("worker");
                    assertThat(properties.getModelCatalog()).singleElement().satisfies(model -> {
                        assertThat(model.getModelId()).isEqualTo("model-one");
                        assertThat(model.getLabel()).isEqualTo("Model One");
                    });
                    assertThat(properties.getHarness().getLoadTimeout()).isEqualTo(Duration.ofSeconds(12));
                    assertThat(properties.getAutomation().getScanDelay()).isEqualTo(Duration.ofMillis(1200));
                    assertThat(properties.getRuntimeBroker().getRetention().getBatchSize()).isEqualTo(42);
                    assertThat(properties.harnessCredentialsApplied()).isFalse();
                    assertThat(properties.harnessBrokerUrl()).isEmpty();
                });
    }

    @Test
    void customAccessorsKeepNormalizationCopiesAndSharedCollections() {
        var properties = new ManagedAgentProperties();
        properties.setServiceUser(null);
        assertThat(properties.getServiceUser()).isEmpty();
        properties.setServiceUser("  worker  ");
        assertThat(properties.getServiceUser()).isEqualTo("worker");
        properties.getInternalServer().setAddress("  ");
        assertThat(properties.getInternalServer().getAddress()).isEqualTo("127.0.0.1");

        var model = new ManagedAgentProperties.ModelOption();
        model.setModelId("model-one");
        var catalog = new ArrayList<>(List.of(model));
        properties.setModelCatalog(catalog);
        catalog.clear();
        assertThat(properties.getModelCatalog()).containsExactly(model);
        var actors = new ArrayList<>(List.of("actor"));
        properties.getExtensions().setAllowedActors(actors);
        actors.clear();
        assertThat(properties.getExtensions().getAllowedActors()).containsExactly("actor");

        var mounts = new ArrayList<ManagedAgentProperties.RuntimeBroker.WorkspaceMount>();
        properties.getRuntimeBroker().setWorkspaceMounts(mounts);
        assertThat(properties.getRuntimeBroker().getWorkspaceMounts()).isSameAs(mounts);
        var nodes = new ArrayList<SshRuntimeSettings.Node>();
        properties.getRuntimeBroker().getSsh().setNodes(nodes);
        assertThat(properties.getRuntimeBroker().getSsh().getNodes()).isNotSameAs(nodes).isEmpty();
    }

    @Test
    public void verifiedFileRuntimeCanResolvePersistedImportsWithNewImportsDisabled() {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getHarness().setEnabled(true);
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getSessionStore().setEnabled(true);
        properties.getRuntimeBroker().setEnabled(true);
        properties.getRuntimeBroker().setVerifiedWorkspaceRecoveryEnabled(true);
        assertThat(properties.getRuntimeBroker().isLocalDirectoryImportEnabled()).isFalse();
        assertThat(properties.getRuntimeBroker().getWorkspaceMounts()).isEmpty();
        assertThatCode(properties::validateWorkspaceFiles).doesNotThrowAnyException();
        properties.getRuntimeBroker().setVerifiedWorkspaceRecoveryEnabled(false);
        assertThatThrownBy(properties::validateWorkspaceFiles).isInstanceOf(IllegalStateException.class);
    }

    @Test
    void clientFilesEnabledWithoutADerivableRelayUrlFailsTheBoot() {
        var properties = new ManagedAgentProperties();
        properties.getClientFiles().setEnabled(true);
        // No relay-url and no environment to derive one from: the boot must
        // refuse rather than answer 503 on every registration silently.
        assertThatThrownBy(properties::validateWorkspaceFiles)
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("client-files.relay-url");
        properties.getClientFiles().setRelayUrl("http://127.0.0.1:4170");
        assertThatCode(properties::validateWorkspaceFiles).doesNotThrowAnyException();
    }

    @Test
    void clientFilesRelayUrlDerivesFromTheInternalListener() {
        var properties = new ManagedAgentProperties();
        properties.setEnvironment(new org.springframework.mock.env.MockEnvironment());
        properties.getInternalServer().setPort(4170);
        properties.getClientFiles().setEnabled(true);
        assertThatCode(properties::validateWorkspaceFiles).doesNotThrowAnyException();
        assertThat(properties.getClientFiles().getRelayUrl()).isEqualTo("http://127.0.0.1:4170");
    }

    @Test
    void clientFilesNumericSettingsAreRangeCheckedAtBoot() {
        var properties = new ManagedAgentProperties();
        properties.getClientFiles().setEnabled(true);
        properties.getClientFiles().setRelayUrl("http://127.0.0.1:4170");
        // A zero queue-depth would refuse every admission and silently disable
        // the feature; the boot must refuse it instead.
        properties.getClientFiles().setQueueDepth(0);
        assertThatThrownBy(properties::validateWorkspaceFiles)
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("queue-depth");
        properties.getClientFiles().setQueueDepth(32);
        properties.getClientFiles().setMaxPayloadBytes(0);
        assertThatThrownBy(properties::validateWorkspaceFiles)
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("max-payload-bytes");
        properties.getClientFiles().setMaxPayloadBytes(ManagedAgentSettings.ClientFiles.MAX_PAYLOAD_BYTES + 1);
        assertThatThrownBy(properties::validateWorkspaceFiles)
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("max-payload-bytes");
        properties.getClientFiles().setMaxPayloadBytes(ManagedAgentSettings.ClientFiles.MAX_PAYLOAD_BYTES);
        assertThatCode(properties::validateWorkspaceFiles).doesNotThrowAnyException();
        properties.getClientFiles().setMaxPayloadBytes(61440);
        properties.getClientFiles().setRequestTtl(java.time.Duration.ZERO);
        assertThatThrownBy(properties::validateWorkspaceFiles)
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("request-ttl");
        properties.getClientFiles().setRequestTtl(java.time.Duration.ofSeconds(25));
        properties.getClientFiles().setBindingTtl(java.time.Duration.ofSeconds(-1));
        assertThatThrownBy(properties::validateWorkspaceFiles)
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("binding-ttl");
        properties.getClientFiles().setBindingTtl(java.time.Duration.ofHours(8));
        assertThatCode(properties::validateWorkspaceFiles).doesNotThrowAnyException();
    }

    @Test
    void preflightValidatesTheSelectedProviderAfterLoadingHarnessCredentials(@TempDir Path directory) throws Exception {
        for (String digest : List.of("SHA256:" + "A".repeat(64), "sha256:" + "a".repeat(64))) {
            var properties = new ManagedAgentProperties();
            Path file = Files.writeString(directory.resolve("harness.env"), "QWEN_SERVER_TOKEN=" + "a".repeat(64)
                    + "\nQWEN_HOSTED_HARNESS_CAPABILITY_DIGEST=" + digest + "\n");
            properties.getHarness().setEnabled(true);
            properties.getHarness().setCredentialsFile(file.toString());
            properties.getSessionStore().setEnabled(true);
            var broker = properties.getRuntimeBroker();
            broker.setEnabled(true);
            broker.setProvisioner("external-scratch");
            broker.setTrustedLocalRebootRecovery(false);
            broker.setExternalProviderUrl("http://provider.invalid/api");
            broker.setExternalProviderToken("provider-token-for-tests");
            broker.setWorkspaceId("scratch");
            broker.setWorkspaceCwd("/worker/scratch");
            if (digest.startsWith("SHA256:")) {
                assertThatThrownBy(properties::validateForPreflight).isInstanceOf(IllegalStateException.class)
                        .hasMessageContaining("External Runtime Harness capability digest");
            } else {
                assertThatCode(properties::validateForPreflight).doesNotThrowAnyException();
            }
            assertThat(properties.getHarness().getCapabilityDigest()).isEqualTo(digest);
        }
    }

    @Test
    public void applicationYmlBindsTheDurableAndTrustedDefaults() throws java.io.IOException {
        var values = applicationYmlValues();
        // The named contract itself: reverting either fallback flips the
        // binding below red; renaming or typoing either variable shows up here.
        assertThat(values).containsEntry(DURABLE_KEY,
                "${QWEN_MANAGED_AGENT_RUNTIME_DURABLE_LOCAL_PROCESS:true}");
        assertThat(values).containsEntry(TRUSTED_KEY,
                "${QWEN_MANAGED_AGENT_RUNTIME_TRUSTED_LOCAL_REBOOT_RECOVERY:true}");
        new ApplicationContextRunner()
                .withPropertyValues(
                        DURABLE_KEY + "=" + values.get(DURABLE_KEY),
                        TRUSTED_KEY + "=" + values.get(TRUSTED_KEY))
                .withUserConfiguration(PropertiesConfiguration.class)
                .run(started -> {
                    assertThat(started).hasNotFailed();
                    var broker = started.getBean(ManagedAgentProperties.class)
                            .getRuntimeBroker();
                    assertThat(broker.isDurableLocalProcess()).isTrue();
                    assertThat(broker.isTrustedLocalRebootRecovery()).isTrue();
                });
    }

    @Test
    public void theDocumentedEnvNamesOverrideTheYmlDefaults() throws java.io.IOException {
        var values = applicationYmlValues();
        var ambient = new java.util.LinkedHashMap<String, Object>();
        System.getenv().forEach((name, value) -> {
            if (!"QWEN_MANAGED_AGENT_RUNTIME_DURABLE_LOCAL_PROCESS".equals(name)
                    && !"QWEN_MANAGED_AGENT_RUNTIME_TRUSTED_LOCAL_REBOOT_RECOVERY".equals(name)) {
                ambient.put(name, value);
            }
        });
        ambient.put("QWEN_MANAGED_AGENT_RUNTIME_DURABLE_LOCAL_PROCESS", "false");
        ambient.put("QWEN_MANAGED_AGENT_RUNTIME_TRUSTED_LOCAL_REBOOT_RECOVERY", "false");
        new ApplicationContextRunner()
                .withPropertyValues(
                        DURABLE_KEY + "=" + values.get(DURABLE_KEY),
                        TRUSTED_KEY + "=" + values.get(TRUSTED_KEY))
                .withInitializer(ctx -> ctx.getEnvironment().getPropertySources().replace(
                        "systemEnvironment",
                        new org.springframework.core.env.MapPropertySource("systemEnvironment", ambient)))
                .withUserConfiguration(PropertiesConfiguration.class)
                .run(started -> {
                    assertThat(started).hasNotFailed();
                    var broker = started.getBean(ManagedAgentProperties.class)
                            .getRuntimeBroker();
                    assertThat(broker.isDurableLocalProcess()).isFalse();
                    assertThat(broker.isTrustedLocalRebootRecovery()).isFalse();
                });
    }

    private static final String PROVIDER_ID_KEY =
            "qwen.managed-agent.runtime-broker.external-provider-id";
    private static final String REQUEST_TIMEOUT_KEY =
            "qwen.managed-agent.runtime-broker.external-request-timeout";
    private static final String STARTUP_TIMEOUT_KEY =
            "qwen.managed-agent.runtime-broker.external-startup-timeout";

    @Test
    public void applicationYmlBindsTheExternalRuntimeDefaults() throws java.io.IOException {
        var values = applicationYmlValues();
        // The named contract itself: renaming or typoing a variable shows up
        // here, and dropping the '2m' unit flips the startup bind to PT2S
        // instead of PT2M while every duration floor keeps passing.
        assertThat(values).containsEntry(PROVIDER_ID_KEY,
                "${QWEN_MANAGED_AGENT_EXTERNAL_RUNTIME_PROVIDER_ID:external}");
        assertThat(values).containsEntry(REQUEST_TIMEOUT_KEY,
                "${QWEN_MANAGED_AGENT_EXTERNAL_RUNTIME_REQUEST_TIMEOUT:30s}");
        assertThat(values).containsEntry(STARTUP_TIMEOUT_KEY,
                "${QWEN_MANAGED_AGENT_EXTERNAL_RUNTIME_STARTUP_TIMEOUT:2m}");
        new ApplicationContextRunner()
                .withPropertyValues(
                        PROVIDER_ID_KEY + "=" + values.get(PROVIDER_ID_KEY),
                        REQUEST_TIMEOUT_KEY + "=" + values.get(REQUEST_TIMEOUT_KEY),
                        STARTUP_TIMEOUT_KEY + "=" + values.get(STARTUP_TIMEOUT_KEY))
                .withUserConfiguration(PropertiesConfiguration.class)
                .run(started -> {
                    assertThat(started).hasNotFailed();
                    var broker = started.getBean(ManagedAgentProperties.class)
                            .getRuntimeBroker();
                    assertThat(broker.getExternalProviderId()).isEqualTo("external");
                    assertThat(broker.getExternalRequestTimeout())
                            .isEqualTo(java.time.Duration.ofSeconds(30));
                    assertThat(broker.getExternalStartupTimeout())
                            .isEqualTo(java.time.Duration.ofMinutes(2));
                });
    }

    private static java.util.Map<String, Object> applicationYmlValues() throws java.io.IOException {
        var loaded = new org.springframework.boot.env.YamlPropertySourceLoader().load(
                "application.yml",
                new org.springframework.core.io.ClassPathResource("application.yml"));
        var values = new java.util.LinkedHashMap<String, Object>();
        for (var source : loaded) {
            var enumerable = (org.springframework.core.env.EnumerablePropertySource<?>) source;
            for (String name : enumerable.getPropertyNames()) {
                values.put(name, enumerable.getProperty(name));
            }
        }
        return values;
    }

    // Retention.maxAge uses DAYS; these fields use MILLIS, and every other
    // Duration field binds suffix-less numbers as seconds.
    private static final java.util.Set<String> MILLIS_BINDINGS =
            java.util.Set.of(
                    "Auth.allowedDrift",
                    "Events.materializeInterval",
                    "RuntimeBroker.childWorkspaceGitTimeout",
                    "Retention.scanDelay",
                    "McpParking.idleDuration",
                    "McpParking.scanDelay",
                    "Automation.scanDelay",
                    "Automation.lease",
                    "Automation.lateTolerance",
                    "Automation.lookback");

    @Test
    public void everyDurationFieldDeclaresABindingUnit() {
        // A unit-less numeric override binds as milliseconds unless the
        // field declares its unit; this pin keeps the sweep complete for
        // future fields too. getDeclaredClasses() sees direct members only,
        // so walk the graph transitively, starting at the outer class
        // itself (a top-level Duration, or one on a depth-2 type such as
        // RuntimeBroker.WorkspaceMount, must not slip the sweep).
        var pending = new java.util.ArrayDeque<Class<?>>();
        var seen = java.util.Collections.newSetFromMap(
                new java.util.IdentityHashMap<Class<?>, Boolean>());
        var visited = new java.util.LinkedHashSet<String>();
        pending.add(ManagedAgentProperties.class);
        while (!pending.isEmpty()) {
            Class<?> current = pending.removeFirst();
            if (!seen.add(current)) {
                continue;
            }
            for (java.lang.reflect.Field field : current
                    .getDeclaredFields()) {
                if (field.getType() == java.time.Duration.class) {
                    // Presence is not enough — the declared VALUE is the
                    // binding contract, so each field is pinned against the
                    // table: only the documented millisecond
                    // exceptions expect MILLIS, and flipping
                    // SessionStore.writerLeaseDuration to MILLIS goes red.
                    String name = current.getSimpleName() + "."
                            + field.getName();
                    visited.add(name);
                    var unit = field.getAnnotation(
                            org.springframework.boot.convert.DurationUnit.class);
                    assertThat(unit).as(name).isNotNull();
                    assertThat(unit.value()).as(name).isEqualTo(
                            name.equals("Retention.maxAge")
                                    ? java.time.temporal.ChronoUnit.DAYS
                                    : MILLIS_BINDINGS.contains(name)
                                    ? java.time.temporal.ChronoUnit.MILLIS
                                    : java.time.temporal.ChronoUnit.SECONDS);
                }
            }
            pending.addAll(java.util.List.of(current.getDeclaredClasses()));
        }
        // The walk must not pass vacuously: extracting a group out of
        // the properties class empties it and the millisecond
        // exceptions would go unchecked. 50 is the current field
        // inventory — update it in the same change that adds or
        // removes a Duration field.
        assertThat(visited).containsAll(MILLIS_BINDINGS).hasSize(51);
    }

    @Test
    public void unitLessNumericOverridesBindInTheDeclaredUnit() {
        // Without @DurationUnit this binds PT0.12S — a 120 ms lease renewed
        // every 20 s invites double execution. The v3 result window is the
        // documented case: a stale milliseconds-style 1800000 meant as 30
        // minutes binds as PT500H, so the suffix is mandatory.
        // Auth.allowedDrift declares MILLIS on purpose: a suffix-less
        // override must keep binding milliseconds — 120000 reads as PT2M,
        // where a SECONDS flip would widen the signature-replay window to
        // PT33H20M and still pass the 1s floor, so this arm goes red if
        // the field flips. Every value here differs from its field
        // default, so a property that silently stops binding goes red too.
        new ApplicationContextRunner()
                .withPropertyValues(
                        "qwen.managed-agent.dispatch.lease-duration=120",
                        "qwen.managed-agent.runtime-broker.v3-result-window=1800000",
                        "qwen.managed-agent.auth.allowed-drift=120000",
                        "qwen.managed-agent.events.materialize-interval=250")
                .withUserConfiguration(PropertiesConfiguration.class)
                .run(started -> {
                    assertThat(started).hasNotFailed();
                    assertThat(started.getBean(ManagedAgentProperties.class)
                            .getDispatch().getLeaseDuration())
                            .isEqualTo(java.time.Duration.ofSeconds(120));
                    assertThat(started.getBean(ManagedAgentProperties.class)
                            .getRuntimeBroker().getV3ResultWindow())
                            .isEqualTo(java.time.Duration.ofSeconds(1_800_000));
                    assertThat(started.getBean(ManagedAgentProperties.class)
                            .getAuth().getAllowedDrift())
                            .isEqualTo(java.time.Duration.ofMinutes(2));
                    assertThat(started.getBean(ManagedAgentProperties.class)
                            .getEvents().getMaterializeInterval())
                            .isEqualTo(java.time.Duration.ofMillis(250));
                });
    }

    @Test
    @ExtendWith(OutputCaptureExtension.class)
    public void retiredRetentionEnabledKeyWarnsWithoutFailingStartup(
            CapturedOutput output) {
        new ApplicationContextRunner()
                .withUserConfiguration(PropertiesConfiguration.class)
                .run(started -> {
                    assertThat(started).hasNotFailed();
                    assertThat(output)
                            .doesNotContain("qwen.managed-agent.runtime-broker.retention.enabled")
                            .doesNotContain("QWEN_MANAGED_AGENT_RUNTIME_RETENTION_ENABLED");
                });
        int beforeProperty = output.getAll().length();
        new ApplicationContextRunner()
                .withPropertyValues("qwen.managed-agent.runtime-broker.retention.enabled=false")
                .withUserConfiguration(PropertiesConfiguration.class)
                .run(started -> {
                    assertThat(started).hasNotFailed();
                    assertThat(output.getAll().substring(beforeProperty))
                            .contains("qwen.managed-agent.runtime-broker.retention.enabled=false")
                            .contains("qwen.managed-agent.runtime-broker.enabled")
                            .contains("qwen.managed-agent.runtime-broker.retention.max-age");
                });
        int beforeEnv = output.getAll().length();
        new ApplicationContextRunner()
                .withPropertyValues("QWEN_MANAGED_AGENT_RUNTIME_RETENTION_ENABLED=false")
                .withUserConfiguration(PropertiesConfiguration.class)
                .run(started -> {
                    assertThat(started).hasNotFailed();
                    assertThat(output.getAll().substring(beforeEnv))
                            .contains("QWEN_MANAGED_AGENT_RUNTIME_RETENTION_ENABLED=false")
                            .contains("qwen.managed-agent.runtime-broker.enabled")
                            .contains("qwen.managed-agent.runtime-broker.retention.max-age");
                });
    }

    @Test
    @ExtendWith(OutputCaptureExtension.class)
    public void
            aMillisecondScaleOverrideWarnsAtStartup(CapturedOutput output) {
        // A bare 1800000 meant as 30 minutes in milliseconds binds PT500H
        // under the seconds convention — the stale-override signature the
        // startup warning names.
        new ApplicationContextRunner()
                .withUserConfiguration(PropertiesConfiguration.class)
                .run(started -> {
                    assertThat(started).hasNotFailed();
                    assertThat(output).doesNotContain(
                            "qwen.managed-agent.harness.turn-deadline");
                });
        new ApplicationContextRunner()
                .withPropertyValues(
                        "qwen.managed-agent.harness.turn-deadline=1800000")
                .withUserConfiguration(PropertiesConfiguration.class)
                .run(started -> {
                    assertThat(started).hasNotFailed();
                    assertThat(output).contains(
                            "qwen.managed-agent.harness.turn-deadline");
                });
        // A stale 600000 (10 minutes in milliseconds) for the approval
        // timeout is past the 24h range ceiling, so the sweep runs first
        // and the boot still fails with the range message.
        new ApplicationContextRunner()
                .withPropertyValues(
                        "qwen.managed-agent.harness.approval-timeout=600000")
                .withUserConfiguration(PropertiesConfiguration.class)
                .run(failed -> {
                    assertThat(failed).hasFailed()
                            .getFailure().hasRootCauseMessage(
                                    "Hosted approval timeout must be between"
                                            + " 1s and 24h; a suffix-less"
                                            + " number binds as seconds, so"
                                            + " write 300s rather than"
                                            + " 300000");
                    assertThat(output).contains(
                            "qwen.managed-agent.harness.approval-timeout");
                });
        // A stale 300000 (5 minutes in milliseconds) binds PT83H20M: past
        // the 24h ceiling, so the boot refuses and the message itself must
        // carry the unit convention.
        new ApplicationContextRunner()
                .withPropertyValues(
                        "qwen.managed-agent.harness.approval-timeout=300000")
                .withUserConfiguration(PropertiesConfiguration.class)
                .run(failed -> {
                    assertThat(failed).hasFailed()
                            .getFailure().hasRootCauseMessage(
                                    "Hosted approval timeout must be between"
                                            + " 1s and 24h; a suffix-less"
                                            + " number binds as seconds, so"
                                            + " write 300s rather than"
                                            + " 300000");
                });
        // The required publication deadlines ship no default to compare
        // against; a bare value warns on its written shape like any other.
        new ApplicationContextRunner()
                .withPropertyValues(
                        "qwen.managed-agent.tool-publication.operation-timeout=1800000")
                .withUserConfiguration(PropertiesConfiguration.class)
                .run(started -> {
                    assertThat(started).hasNotFailed();
                    assertThat(output).contains(
                            "qwen.managed-agent.tool-publication.operation-timeout");
                });
        // The mirror band: a bare 30 meant as minutes binds PT30S, 60x
        // below the 30m default — the direction that settles slow v3 tool
        // results UNKNOWN.
        new ApplicationContextRunner()
                .withPropertyValues(
                        "qwen.managed-agent.runtime-broker.v3-result-window=30")
                .withUserConfiguration(PropertiesConfiguration.class)
                .run(started -> {
                    assertThat(started).hasNotFailed();
                    assertThat(output).contains(
                            "qwen.managed-agent.runtime-broker.v3-result-window");
                });
    }

    @Test
    @ExtendWith(OutputCaptureExtension.class)
    public void
            theUnitSweepKeysOnTheWrittenShapeNotTheMagnitude(CapturedOutput output) {
        // 600000 binds PT166H40M — only ~333x the 30m default, inside no
        // magnitude band, so the written shape is the only signal that
        // names it stale.
        new ApplicationContextRunner()
                .withPropertyValues(
                        "qwen.managed-agent.harness.turn-deadline=600000")
                .withUserConfiguration(PropertiesConfiguration.class)
                .run(started -> {
                    assertThat(started).hasNotFailed();
                    assertThat(output).contains(
                            "qwen.managed-agent.harness.turn-deadline=600000");
                });
        // Suffixed overrides never warn, however far below the default
        // they land — these are this repository's own E2E failover
        // settings, which the mirror band used to warn on.
        new ApplicationContextRunner()
                .withPropertyValues(
                        "qwen.managed-agent.dispatch.lease-duration=2s",
                        "qwen.managed-agent.dispatch.lease-renew-interval=500ms",
                        "qwen.managed-agent.session-store.writer-lease-duration=1s")
                .withUserConfiguration(PropertiesConfiguration.class)
                .run(started -> {
                    assertThat(started).hasNotFailed();
                    assertThat(output).doesNotContain(
                            "qwen.managed-agent.dispatch.lease-duration");
                    assertThat(output).doesNotContain(
                            "qwen.managed-agent.dispatch.lease-renew-interval");
                    assertThat(output).doesNotContain(
                            "qwen.managed-agent.session-store.writer-lease-duration");
                });
    }

    @Test
    @ExtendWith(OutputCaptureExtension.class)
    public void aZeroOverrideStaysOutsideTheSweep(
            CapturedOutput output) {
        // PT0S is the documented per-chunk / per-event re-verification
        // setting; the sweep must never name it.
        new ApplicationContextRunner()
                .withPropertyValues(
                        "qwen.managed-agent.artifacts.read-revalidation-interval=0s",
                        "qwen.managed-agent.events.read-grant-recheck-interval=0s")
                .withUserConfiguration(PropertiesConfiguration.class)
                .run(started -> {
                    assertThat(started).hasNotFailed();
                    assertThat(output).doesNotContain(
                            "read-revalidation-interval");
                    assertThat(output).doesNotContain(
                            "read-grant-recheck-interval");
                });
        // With no Environment the magnitude bands are the fallback, and
        // PT0S satisfies 0 <= default / 10 — only the zero guard keeps it
        // out of the mirror band.
        ManagedAgentProperties plain = new ManagedAgentProperties();
        plain.getArtifacts().setReadRevalidationInterval(
                java.time.Duration.ZERO);
        plain.getEvents().setReadGrantRecheckInterval(
                java.time.Duration.ZERO);
        plain.validateWorkspaceFiles();
        assertThat(output).doesNotContain("read-revalidation-interval");
        assertThat(output).doesNotContain("read-grant-recheck-interval");
    }

    @Test
    public void materializeIntervalDrivesTheScheduledCadence() throws java.io.IOException {
        // The typed field is the cadence's only driving source:
        // ManagedArtifactConfiguration.messageMaterializerTrigger spaces
        // passes by it on the dedicated single-thread scheduler, and a
        // property-less boot keeps the shipped 100 ms default.
        assertThat(new ManagedAgentProperties().getEvents()
                .getMaterializeInterval())
                .isEqualTo(java.time.Duration.ofMillis(100));
        // A property-less boot never sees the yml, so pin the shipped
        // entry too — it, not the field default, is the deployed
        // cadence.
        assertThat(applicationYmlValues()).containsEntry(
                "qwen.managed-agent.events.materialize-interval", "100ms");
        assertThat(new ManagedAgentProperties().getEvents()
                .getDeltaMaterializeDelay())
                .isEqualTo(java.time.Duration.ofSeconds(2));
        assertThat(applicationYmlValues()).containsEntry(
                "qwen.managed-agent.events.delta-materialize-delay", "2s");
        // An empty fragment matches every schedule attribute on every
        // declared method, so any reintroduced @Scheduled — package-private
        // or repeated — fails here.
        assertThat(schedulesOn(MessageMaterializer.class, "")).isEmpty();
    }

    @Test
    public void deltaMaterializeDelayAcceptsZeroAndRejectsNegative() {
        ManagedAgentProperties zero = new ManagedAgentProperties();
        zero.getEvents().setDeltaMaterializeDelay(java.time.Duration.ZERO);
        assertThatCode(zero::validateWorkspaceFiles).doesNotThrowAnyException();

        ManagedAgentProperties negative = new ManagedAgentProperties();
        negative.getEvents().setDeltaMaterializeDelay(java.time.Duration.ofMillis(-1));
        assertThatThrownBy(negative::validateWorkspaceFiles)
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("delta-materialize-delay");
    }

    @Test
    public void theProjectionIntervalTicksOnTheArtifactScheduler() {
        // The configuration reference publishes the :1000 fallback as the
        // projection-interval default and reads it as milliseconds, a 1s
        // cadence; @Scheduled reads a bare number as timeUnit() —
        // milliseconds by default — so the placeholder, the scheduler
        // qualifier and the unit are pinned together: adding
        // timeUnit = SECONDS stretches the pass to ~17 minutes and must go
        // red here.
        var schedules = schedulesOn(ManagedToolResultProjector.class,
                "artifacts.projection-interval");
        assertThat(schedules).hasSize(1).allSatisfy(scheduled -> {
            assertThat(scheduled.fixedDelayString()).isEqualTo(
                    "${qwen.managed-agent.artifacts.projection-interval:1000}");
            assertThat(scheduled.scheduler()).isEqualTo(
                    "managedArtifactScheduler");
            assertThat(scheduled.timeUnit())
                    .isEqualTo(TimeUnit.MILLISECONDS);
        });
    }

    @Test
    public void theChildRelayScanDelayReadsBareNumbersAsMilliseconds() {
        // The third @Scheduled placeholder cadence the README's unit
        // rule names: it has no typed field, so the annotation fallback
        // is the deployed default and the startup sweep can never see
        // an override — placeholder, dedicated scheduler and the
        // millisecond timeUnit are pinned together.
        var schedules = schedulesOn(ChildResultRelay.class,
                "child-relay.scan-delay");
        assertThat(schedules).hasSize(1).allSatisfy(scheduled -> {
            assertThat(scheduled.fixedDelayString()).isEqualTo(
                    "${qwen.managed-agent.child-relay.scan-delay:2s}");
            assertThat(scheduled.scheduler()).isEqualTo(
                    "childRelayScheduler");
            assertThat(scheduled.timeUnit())
                    .isEqualTo(TimeUnit.MILLISECONDS);
        });
    }

    @Test
    public void theWakeRecoveryScanUsesItsDedicatedSchedulerAndMillisecondCadence() {
        assertThat(schedulesOn(WakeRecovery.class, "wake-recovery.scan-delay"))
                .hasSize(1).allSatisfy(scheduled -> {
                    assertThat(scheduled.fixedDelayString()).isEqualTo(
                            "${qwen.managed-agent.wake-recovery.scan-delay:2s}");
                    assertThat(scheduled.scheduler()).isEqualTo("wakeRecoveryScheduler");
                    assertThat(scheduled.timeUnit()).isEqualTo(TimeUnit.MILLISECONDS);
                });
    }

    @Test
    public void theFourScanDelaySchedulesShareOneFallback() throws java.io.IOException {
        // The Dispatch comment claims the four sites read the identical
        // "${...scan-delay:1s}" placeholder; only this pin keeps the claim
        // true when one fallback is retuned without the others. The unit
        // is half of the claim: @Scheduled reads a bare number as
        // timeUnit() — milliseconds by default — so these placeholders
        // deliberately did not move to seconds with the typed Duration
        // fields, and a one-sided timeUnit change turns this red too.
        // hasSize(1) is load-bearing: getDeclaredMethods() order is
        // unspecified, so a second scan-delay sweep on one coordinator
        // must fail here, not slip past a sampled first match.
        String expected = "${qwen.managed-agent.dispatch.scan-delay:1s}";
        // application.yml supplies the key in a packaged server, making
        // the annotation fallback inert there — pin the shipped value
        // the Dispatch comment names as the deployed default.
        assertThat(applicationYmlValues()).containsEntry(
                "qwen.managed-agent.dispatch.scan-delay", "1s");
        for (Class<?> coordinator : List.of(ActionResponseCoordinator.class,
                HarnessCoordinator.class, SessionLifecycleCoordinator.class,
                HostedCleanupRetryCoordinator.class)) {
            assertThat(schedulesOn(coordinator, "dispatch.scan-delay"))
                    .as(coordinator.getSimpleName())
                    .hasSize(1)
                    .allSatisfy(scheduled -> {
                        assertThat(scheduled.fixedDelayString())
                                .isEqualTo(expected);
                        assertThat(scheduled.timeUnit())
                                .isEqualTo(TimeUnit.MILLISECONDS);
                    });
        }
    }

    @Test
    public void theReadmeNamesEveryPlaceholderOnlyCadence() throws Exception {
        // The README's unit rule names the cadences that live only in
        // @Scheduled placeholders. A hand-maintained list goes stale the
        // next time the base adds one — it already falsified the sentence
        // once — so pin the sentence against a sweep of every
        // ${qwen.managed-agent.*} schedule placeholder in the module: the
        // sentence covers exactly the swept keys that have no typed
        // Duration field — the startup warning cannot see those —
        // while a typed cadence such as automation.scan-delay stays
        // out. The exact swept set is pinned too: a new placeholder
        // cadence fails here until the README and this set are updated
        // in the same change.
        var swept = new java.util.TreeSet<String>();
        var placeholder = java.util.regex.Pattern.compile(
                "\\$\\{(qwen\\.managed-agent\\.[^}:]+)");
        for (AnnotationMetadata owner : moduleClassMetadata()) {
            for (var method : owner.getDeclaredMethods()) {
                var annotations = method.getAnnotations();
                var schedules = new ArrayList<Scheduled>();
                var single = annotations.get(Scheduled.class, MergedAnnotation::isDirectlyPresent);
                if (single.isPresent()) {
                    schedules.add(single.synthesize());
                }
                var repeated = annotations.get(Schedules.class, MergedAnnotation::isDirectlyPresent);
                if (repeated.isPresent()) {
                    schedules.addAll(List.of(repeated.synthesize().value()));
                }
                for (Scheduled scheduled : schedules) {
                    for (String attribute : new String[] {
                            scheduled.fixedDelayString(),
                            scheduled.fixedRateString(),
                            scheduled.initialDelayString(),
                            scheduled.cron()}) {
                        var matcher = placeholder.matcher(attribute);
                        while (matcher.find()) {
                            swept.add(matcher.group(1).substring(
                                    "qwen.managed-agent.".length()));
                        }
                    }
                }
            }
        }
        assertThat(swept).containsExactlyInAnyOrder(
                "artifacts.projection-interval",
                "automation.scan-delay",
                "channels.scan-delay",
                "child-relay.scan-delay",
                "child-workspace.scan-delay",
                "dispatch.scan-delay",
                "events.replay-floor-interval",
                "message-relay.scan-delay",
                "runtime-broker.mcp-parking.scan-delay",
                "runtime-broker.retention.scan-delay",
                "session-resources.scan-delay",
                "session-worktree.scan-delay",
                "wake-recovery.scan-delay");
        var placeholderOnly = new java.util.TreeSet<String>();
        for (String key : swept) {
            if (!hasTypedField(key)) {
                placeholderOnly.add(key);
            }
        }
        assertThat(readmeNamedCadences())
                .containsExactlyInAnyOrderElementsOf(placeholderOnly);
    }

    @Test
    public void theReadmeNamesEveryMillisBoundSetting() throws Exception {
        // The unit rule's millisecond exceptions are only true while the
        // sentence names every MILLIS-bound field, so derive the expected
        // set from the properties graph instead of pinning names: dropping
        // `automation.lookback` from the sentence, annotating another field
        // MILLIS without documenting it, or naming a seconds-bound key in
        // the span all turn this red.
        var millisKeys = new java.util.TreeSet<String>();
        collectMillisKeys(ManagedAgentProperties.class, "", millisKeys);
        assertThat(readmeNamedMillisSettings())
                .containsExactlyInAnyOrderElementsOf(millisKeys);
    }

    private static List<AnnotationMetadata> moduleClassMetadata() throws Exception {
        // Method signatures can reference optional libraries such as Actuator.
        // Read annotations from bytecode without resolving those signatures.
        var classes = new ArrayList<AnnotationMetadata>();
        for (Class<?> marker : List.of(ManagedAgentProperties.class,
                com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings.class,
                com.alibaba.qwen.code.managedagent.session.ManagedAgentService.class,
                com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService.class,
                com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore.class,
                com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules.class)) {
            var root = java.nio.file.Path.of(marker.getProtectionDomain().getCodeSource().getLocation().toURI());
            List<String> names;
            if (java.nio.file.Files.isDirectory(root)) {
                try (var paths = java.nio.file.Files.walk(root)) {
                    names = paths.map(root::relativize)
                            .map(path -> path.toString().replace(java.io.File.separatorChar, '/'))
                            .toList();
                }
            } else {
                try (var jar = new java.util.jar.JarFile(root.toFile())) {
                    names = jar.stream().map(java.util.jar.JarEntry::getName).toList();
                }
            }
            var classNames = names.stream().filter(name -> name.endsWith(".class"))
                    .filter(name -> !name.equals("module-info.class")).toList();
            assertThat(classNames).as("classes containing %s", marker).isNotEmpty();
            var reader = new SimpleMetadataReaderFactory(marker.getClassLoader());
            for (String name : classNames) {
                var className = name.substring(0, name.length() - ".class".length()).replace('/', '.');
                classes.add(reader.getMetadataReader(className).getAnnotationMetadata());
            }
        }
        return classes;
    }

    private static boolean hasTypedField(String key) {
        // Walk the properties graph segment by segment: a placeholder key
        // with a matching field at every hop is a typed setting, however
        // its cadence is driven.
        Class<?> current = ManagedAgentProperties.class;
        for (String segment : key.split("\\.")) {
            var camel = new StringBuilder(segment);
            int dash;
            while ((dash = camel.indexOf("-")) >= 0) {
                camel.replace(dash, dash + 2, Character.toString(
                        Character.toUpperCase(camel.charAt(dash + 1))));
            }
            java.lang.reflect.Field field = null;
            for (java.lang.reflect.Field candidate
                    : current.getDeclaredFields()) {
                if (candidate.getName().contentEquals(camel)) {
                    field = candidate;
                    break;
                }
            }
            if (field == null) {
                return false;
            }
            current = field.getType();
        }
        return true;
    }

    private static void collectMillisKeys(Class<?> type, String prefix,
            java.util.Set<String> millisKeys) {
        // Field-path walk, not getDeclaredClasses: the README names property
        // keys, so the path of fields is the key's source — a depth-2 group
        // such as RuntimeBroker.WorkspaceMount binds under its field's name.
        // everyDurationFieldDeclaresABindingUnit already pins the full
        // inventory and each field's declared unit; this collects the
        // MILLIS-declared keys only.
        for (java.lang.reflect.Field field : type.getDeclaredFields()) {
            if (java.lang.reflect.Modifier.isStatic(field.getModifiers())) {
                continue;
            }
            if (field.getType() == java.time.Duration.class) {
                var unit = field.getAnnotation(
                        org.springframework.boot.convert.DurationUnit.class);
                if (unit != null
                        && unit.value()
                                == java.time.temporal.ChronoUnit.MILLIS) {
                    millisKeys.add(prefix + kebab(field.getName()));
                }
                continue;
            }
            Class<?> group = null;
            if (isNestedInProperties(field.getType())) {
                group = field.getType();
            } else if (field.getGenericType()
                            instanceof java.lang.reflect.ParameterizedType list
                    && list.getActualTypeArguments()[0]
                            instanceof Class<?> element
                    && isNestedInProperties(element)) {
                group = element;
            }
            if (group != null) {
                collectMillisKeys(group,
                        prefix + kebab(field.getName()) + ".", millisKeys);
            }
        }
    }

    private static boolean isNestedInProperties(Class<?> candidate) {
        for (Class<?> enclosing = candidate.getEnclosingClass();
                enclosing != null;
                enclosing = enclosing.getEnclosingClass()) {
            if (enclosing == ManagedAgentProperties.class) {
                return true;
            }
        }
        return false;
    }

    private static String kebab(String camel) {
        var out = new StringBuilder();
        for (int i = 0; i < camel.length(); i++) {
            char c = camel.charAt(i);
            if (Character.isUpperCase(c)) {
                out.append('-').append(Character.toLowerCase(c));
            } else {
                out.append(c);
            }
        }
        return out.toString();
    }

    private static String readmeText() throws java.io.IOException {
        // Surefire runs from the module directory; an IDE run from the
        // repository root needs the module path spelled out.
        var path = java.nio.file.Path.of("..", "README.md");
        if (!java.nio.file.Files.exists(path)) {
            path = java.nio.file.Path.of("packages", "managed-agent-server", "README.md");
        }
        // Whitespace-normalized: the sentence wraps mid-list, so a raw
        // indexOf would miss a phrase split across lines.
        return java.nio.file.Files.readString(path)
                .replaceAll("\\s+", " ");
    }

    private static java.util.Set<String> readmeNamedCadences()
            throws java.io.IOException {
        var text = readmeText();
        int start = text.indexOf("Cadences bound through");
        int end = text.indexOf("also read", start);
        assertThat(start).isGreaterThanOrEqualTo(0);
        assertThat(end).isGreaterThan(start);
        return readmeBacktickedKeys(text, start, end);
    }

    private static java.util.Set<String> readmeNamedMillisSettings()
            throws java.io.IOException {
        var text = readmeText();
        int start = text.indexOf("Millisecond-bound settings");
        int end = text.indexOf(
                "bind a suffix-less number as milliseconds", start);
        assertThat(start).isGreaterThanOrEqualTo(0);
        assertThat(end).isGreaterThan(start);
        return readmeBacktickedKeys(text, start, end);
    }

    private static java.util.Set<String> readmeBacktickedKeys(String text,
            int start, int end) {
        var named = new java.util.TreeSet<String>();
        var backtick = java.util.regex.Pattern.compile("`([^`]+)`")
                .matcher(text.substring(start, end));
        while (backtick.find()) {
            // "@Scheduled" carries no dot; the setting keys all do.
            if (backtick.group(1).contains(".")) {
                named.add(backtick.group(1));
            }
        }
        return named;
    }

    private static List<Scheduled> schedulesOn(Class<?> owner,
            String placeholderFragment) {
        // getDeclaredMethods, not getMethods: Spring schedules
        // package-private methods too. getAnnotationsByType, not
        // getAnnotation: javac emits only the @Schedules container for a
        // repeated annotation, so getAnnotation would drop a doubled sweep
        // entirely. Matching every schedule attribute keeps a
        // fixedRateString or cron twin on the same placeholder visible to
        // hasSize(1) too.
        return java.util.Arrays.stream(owner.getDeclaredMethods())
                .map(method -> method.getAnnotationsByType(Scheduled.class))
                .flatMap(java.util.Arrays::stream)
                .filter(scheduled -> scheduled.fixedDelayString()
                        .contains(placeholderFragment)
                        || scheduled.fixedRateString()
                                .contains(placeholderFragment)
                        || scheduled.cron().contains(placeholderFragment))
                .toList();
    }

    @Test
    public void droppedConfigSurfacesStayDropped() {
        // The kubernetes* and cliEntry blocks had no consumer; they come
        // back only together with their provisioner/invocation. The
        // Dispatch and Channels scanDelay fields are the other dropped
        // surfaces: each cadence lives only in application.yml and its
        // @Scheduled placeholders, which read a bare number as
        // milliseconds — a typed field would only certify a unit the
        // placeholder never reads.
        assertThat(ManagedAgentProperties.Dispatch.class
                .getDeclaredFields()).noneMatch(field -> field.getName()
                        .equals("scanDelay"));
        assertThat(ManagedAgentProperties.Channels.class
                .getDeclaredFields()).noneMatch(field -> field.getName()
                        .equals("scanDelay"));
        assertThat(ManagedAgentProperties.RuntimeBroker.class
                .getDeclaredFields()).noneMatch(field -> field.getName()
                        .startsWith("kubernetes"))
                .noneMatch(field -> field.getName().equals("cliEntry"));
    }

    @Test
    public void
            sshCatalogBindsAndRetainsExistingRuntimeConfigurationWhenNewAdmissionIsDisabled() {
        var remote = new ApplicationContextRunner().withUserConfiguration(PropertiesConfiguration.class)
                .withPropertyValues("qwen.managed-agent.harness.enabled=true",
                        "qwen.managed-agent.harness.workspace-files-enabled=true",
                        "qwen.managed-agent.session-store.enabled=true",
                        "qwen.managed-agent.runtime-broker.enabled=true",
                        "qwen.managed-agent.runtime-broker.ssh.enabled=true",
                        "qwen.managed-agent.runtime-broker.ssh.nodes[0].node-id=mac",
                        "qwen.managed-agent.runtime-broker.ssh.nodes[0].display-name=Build Mac",
                        "qwen.managed-agent.runtime-broker.ssh.nodes[0].ssh-host=build-mac",
                        "qwen.managed-agent.runtime-broker.ssh.nodes[0].node-executable=/node",
                        "qwen.managed-agent.runtime-broker.ssh.nodes[0].qwen-entry=/cli.js",
                        "qwen.managed-agent.runtime-broker.ssh.nodes[0].state-directory=/state",
                        "qwen.managed-agent.runtime-broker.ssh.nodes[0].allowed-roots[0]=/work",
                        "qwen.managed-agent.runtime-broker.ssh.nodes[0].publication-port=41270",
                        "qwen.managed-agent.runtime-broker.ssh.nodes[0].qwen-version=0.25.1",
                        "qwen.managed-agent.runtime-broker.ssh.nodes[0].access[0].tenant-id=tenant",
                        "qwen.managed-agent.runtime-broker.ssh.nodes[0].access[0].actor-id=actor");
        remote.run(started -> {
            assertThat(started).hasNotFailed();
            var ssh = started.getBean(ManagedAgentProperties.class).getRuntimeBroker().getSsh();
            assertThat(ssh.isEnabled()).isTrue();
            assertThat(ssh.getNodes().getFirst().admits("tenant", "actor")).isTrue();
            assertThat(ssh.getNodes().getFirst().admits("tenant", "other")).isFalse();
        });
        remote.withPropertyValues("qwen.managed-agent.runtime-broker.ssh.enabled=false")
                .run(started -> assertThat(started).hasNotFailed());
        if (ManagedAgentProperties.childWorkspacesSupportedOn(System.getProperty("os.name"))
                && ManagedAgentProperties.utf8FileNames(System.getProperty("sun.jnu.encoding"))) {
            var mixed = remote.withPropertyValues("qwen.managed-agent.runtime-broker.child-workspaces-enabled=true",
                    "qwen.managed-agent.runtime-broker.workspace-mounts[0].tenant-id=tenant",
                    "qwen.managed-agent.runtime-broker.workspace-mounts[0].storage-id=local-storage",
                    "qwen.managed-agent.runtime-broker.workspace-mounts[0].root=/workspace");
            mixed.run(started -> {
                assertThat(started).hasNotFailed();
                var broker = started.getBean(ManagedAgentProperties.class).getRuntimeBroker();
                assertThat(broker.getSsh().isEnabled()).isTrue();
                assertThat(broker.isChildWorkspacesEnabled()).isTrue();
            });
            mixed.withPropertyValues(DURABLE_KEY + "=false").run(started -> assertThat(started).hasFailed());
        }
        for (String invalid : List.of("runtime-broker.child-workspaces-enabled=true", "harness.workspace-files-enabled=false")) {
            remote.withPropertyValues("qwen.managed-agent." + invalid).run(started -> assertThat(started).hasFailed());
        }
    }

    @Test
    public void validatesWorkspaceFilesWhenSpringInitializesTheProperties() {
        ApplicationContextRunner context = new ApplicationContextRunner()
                .withUserConfiguration(PropertiesConfiguration.class);
        context.run(started -> assertThat(started).hasNotFailed());
        ApplicationContextRunner enabled = context.withPropertyValues(
                "qwen.managed-agent.harness.enabled=true",
                "qwen.managed-agent.harness.workspace-files-enabled=true",
                "qwen.managed-agent.session-store.enabled=true",
                "qwen.managed-agent.runtime-broker.enabled=true",
                "qwen.managed-agent.runtime-broker.workspace-mounts[0].tenant-id=tenant",
                "qwen.managed-agent.runtime-broker.workspace-mounts[0].storage-id=storage",
                "qwen.managed-agent.runtime-broker.workspace-mounts[0].root=/workspace");
        enabled.run(started -> assertThat(started).hasNotFailed());
        enabled.withPropertyValues("qwen.managed-agent.runtime-broker.isolation-class=workspace")
                .run(started -> assertThat(started).hasFailed()
                        .getFailure().hasRootCauseInstanceOf(IllegalStateException.class)
                        .hasRootCauseMessage("Hosted Workspace files require"
                                + " a supported Harness, Session Store and Session-isolated"
                                + " local-process Broker with Workspace mounts or an SSH-only Broker"));
        // A definition Session publishes instructions through the Session
        // Store at Harness create, so the Harness implies the Store even
        // when Workspace files are off.
        context.withPropertyValues(
                "qwen.managed-agent.harness.enabled=true",
                "qwen.managed-agent.session-store.enabled=false")
                .run(started -> assertThat(started).hasFailed()
                        .getFailure().hasRootCauseInstanceOf(IllegalStateException.class)
                        .hasRootCauseMessage("Hosted Harness requires the Managed Session Store"));
    }

    @Test
    public void publicChildrenDefaultOnWithoutEnablingUnsupportedRuntimeProfiles() {
        var properties = new ManagedAgentProperties();
        assertThat(properties.getHarness().isWorkspaceChildAgentsEnabled()).isTrue();
        assertThatCode(properties::validateWorkspaceFiles).doesNotThrowAnyException();
        assertThat(properties.admitsPublicChildAgents()).isFalse();
        properties.getHarness().setWorkspaceShellEnabled(true);
        assertThat(properties.admitsPublicChildAgents()).isTrue();
        properties.getHarness().setWorkspaceChildAgentsEnabled(false);
        assertThat(properties.admitsPublicChildAgents()).isFalse();
        properties.getHarness().setWorkspaceChildAgentsEnabled(true);
        properties.getRuntimeBroker().setDurableLocalProcess(false);
        assertThat(properties.admitsPublicChildAgents()).isFalse();
        properties.getRuntimeBroker().setDurableLocalProcess(true);
        properties.getRuntimeBroker().setBoundSessionIsolationClass("workspace");
        assertThat(properties.admitsPublicChildAgents()).isFalse();
        properties.getRuntimeBroker().setBoundSessionIsolationClass("session");
        properties.getRuntimeBroker().setProvisioner("static");
        assertThat(properties.admitsPublicChildAgents()).isFalse();
    }

    @Test
    public void publicChildrenAdmitAnSshBrokerWithNodesAndSessionIsolation() {
        var properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceShellEnabled(true);
        properties.getRuntimeBroker().setProvisioner("ssh-process");
        // D5′: the SSH arm mirrors the sshFiles capability expression — a
        // configured node and session isolation on both classes.
        assertThat(properties.admitsPublicChildAgents()).isFalse();
        properties.getRuntimeBroker().getSsh().setNodes(List.of(new SshRuntimeSettings.Node(
                "remote", "Remote", "remote-host", "/node", "/cli.js", "/state",
                List.of("/work"), 41270, "0.25.1", List.of())));
        assertThat(properties.admitsPublicChildAgents()).isTrue();
        properties.getRuntimeBroker().setIsolationClass("workspace");
        assertThat(properties.admitsPublicChildAgents()).isFalse();
        properties.getRuntimeBroker().setIsolationClass("session");
        properties.getRuntimeBroker().setBoundSessionIsolationClass("workspace");
        assertThat(properties.admitsPublicChildAgents()).isFalse();
        properties.getRuntimeBroker().setBoundSessionIsolationClass("session");
        assertThat(properties.admitsPublicChildAgents()).isTrue();
        // durable-local-process belongs to the local arm only.
        properties.getRuntimeBroker().setDurableLocalProcess(false);
        assertThat(properties.admitsPublicChildAgents()).isTrue();
        properties.getRuntimeBroker().setProvisioner("external-scratch");
        assertThat(properties.admitsPublicChildAgents()).isFalse();
    }

    @Test
    public void publicChildEnvironmentOverrideDisablesTheShippedDefault() throws Exception {
        String key = "qwen.managed-agent.harness.workspace-child-agents-enabled";
        String variable = "QWEN_MANAGED_AGENT_WORKSPACE_CHILD_AGENTS_ENABLED";
        var values = applicationYmlValues();
        assertThat(values).containsEntry(key, "${" + variable + ":true}");
        for (boolean disabled : List.of(false, true)) {
            new ApplicationContextRunner()
                    .withPropertyValues(key + "=" + values.get(key))
                    .withInitializer(ctx -> {
                        var ambient = new java.util.LinkedHashMap<String, Object>(System.getenv());
                        ambient.remove(variable);
                        if (disabled) {
                            ambient.put(variable, "false");
                        }
                        ctx.getEnvironment().getPropertySources().replace("systemEnvironment",
                                new org.springframework.core.env.MapPropertySource("systemEnvironment", ambient));
                    })
                    .withUserConfiguration(PropertiesConfiguration.class)
                    .run(started -> {
                        assertThat(started).hasNotFailed();
                        var bound = started.getBean(ManagedAgentProperties.class);
                        assertThat(bound.getHarness().isWorkspaceChildAgentsEnabled()).isEqualTo(!disabled);
                        assertThat(bound.admitsPublicChildAgents()).isFalse();
                    });
        }
    }

    @Test
    public void shellAdmissionIsDefaultOffAndRequiresAnAskingModeAndFiles() throws Exception {
        String key = "qwen.managed-agent.harness.workspace-shell-enabled";
        assertThat(applicationYmlValues()).containsEntry(key,
                "${QWEN_MANAGED_AGENT_WORKSPACE_SHELL_ENABLED:false}");
        assertThat(new ManagedAgentProperties().getHarness().isWorkspaceShellEnabled()).isFalse();
        ApplicationContextRunner supported = new ApplicationContextRunner()
                .withUserConfiguration(PropertiesConfiguration.class)
                .withPropertyValues(
                        key + "=true",
                        "qwen.managed-agent.harness.enabled=true",
                        "qwen.managed-agent.harness.workspace-files-enabled=true",
                        "qwen.managed-agent.harness.approval-mode=default",
                        "qwen.managed-agent.session-store.enabled=true",
                        "qwen.managed-agent.runtime-broker.enabled=true",
                        "qwen.managed-agent.runtime-broker.workspace-mounts[0].tenant-id=tenant",
                        "qwen.managed-agent.runtime-broker.workspace-mounts[0].storage-id=storage",
                        "qwen.managed-agent.runtime-broker.workspace-mounts[0].root=/workspace");
        for (String mode : List.of("default", "auto-edit", "DEFAULT")) {
            supported.withPropertyValues("qwen.managed-agent.harness.approval-mode=" + mode)
                    .run(started -> assertThat(started).hasNotFailed());
        }
        for (String mode : List.of("yolo", "", " ", "plan", "unknown")) {
            supported.withPropertyValues("qwen.managed-agent.harness.approval-mode=" + mode)
                    .run(started -> assertThat(started).hasFailed());
        }
        for (String invalid : List.of("harness.workspace-files-enabled=false", "harness.enabled=false",
                "session-store.enabled=false", "runtime-broker.enabled=false",
                "runtime-broker.isolation-class=workspace", "runtime-broker.provisioner=static")) {
            supported.withPropertyValues("qwen.managed-agent." + invalid)
                    .run(started -> assertThat(started).hasFailed());
        }
        ManagedAgentProperties missing = new ManagedAgentProperties();
        missing.getHarness().setWorkspaceShellEnabled(true);
        missing.getHarness().setWorkspaceFilesEnabled(true);
        missing.getHarness().setApprovalMode(null);
        assertThatThrownBy(missing::validateWorkspaceFiles).isInstanceOf(IllegalStateException.class);
    }

    @Test
    public void
            boundSessionIsolationDefaultsToSessionAndWorkspaceRequiresADurableLocalBrokerWithoutChildren() {
        ManagedAgentProperties plain = new ManagedAgentProperties();
        assertThat(plain.getRuntimeBroker().getBoundSessionIsolationClass()).isEqualTo("session");
        plain.validateWorkspaceFiles();

        ManagedAgentProperties workspace = new ManagedAgentProperties();
        workspace.getRuntimeBroker().setBoundSessionIsolationClass("workspace");
        workspace.validateWorkspaceFiles();

        ManagedAgentProperties unknown = new ManagedAgentProperties();
        unknown.getRuntimeBroker().setBoundSessionIsolationClass("tenant");
        assertThatThrownBy(unknown::validateWorkspaceFiles).isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("session or workspace");

        ManagedAgentProperties notDurable = new ManagedAgentProperties();
        notDurable.getRuntimeBroker().setBoundSessionIsolationClass("workspace");
        notDurable.getRuntimeBroker().setDurableLocalProcess(false);
        assertThatThrownBy(notDurable::validateWorkspaceFiles).isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("durable");

        ManagedAgentProperties withChildren = new ManagedAgentProperties();
        withChildren.getRuntimeBroker().setBoundSessionIsolationClass("workspace");
        withChildren.getRuntimeBroker().setChildWorkspacesEnabled(true);
        assertThatThrownBy(withChildren::validateWorkspaceFiles).isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("child Workspaces");

        ManagedAgentProperties nonLocal = new ManagedAgentProperties();
        nonLocal.getRuntimeBroker().setBoundSessionIsolationClass("workspace");
        nonLocal.getRuntimeBroker().setProvisioner("static");
        assertThatThrownBy(nonLocal::validateWorkspaceFiles).isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("local-process");

        ManagedAgentProperties externalWorkspace = new ManagedAgentProperties();
        externalWorkspace.getRuntimeBroker().setProvisioner("external-workspace");
        externalWorkspace.getRuntimeBroker().setBoundSessionIsolationClass("workspace");
        externalWorkspace.getRuntimeBroker().setDurableLocalProcess(false);
        externalWorkspace.getRuntimeBroker().setTrustedLocalRebootRecovery(false);
        externalWorkspace.getRuntimeBroker().setExternalProviderUrl("https://provider.example");
        externalWorkspace.getRuntimeBroker().setExternalProviderToken("test-provider-token");
        externalWorkspace.getRuntimeBroker().setWorkspaceId("workspace");
        externalWorkspace.getRuntimeBroker().setWorkspaceCwd("/workspace");
        assertThatCode(externalWorkspace::validateWorkspaceFiles).doesNotThrowAnyException();
    }

    @Configuration(proxyBeanMethods = false)
    @EnableConfigurationProperties(
            ManagedAgentProperties.class)
    public static class PropertiesConfiguration {}

    @Test
    public void relaxationDefaultsMatchTheShippedConfiguration() throws Exception {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        assertThat(properties.getEvents().getReadGrantRecheckInterval())
                .isEqualTo(java.time.Duration.ofSeconds(5));
        assertThat(properties.getArtifacts().getReadRevalidationInterval())
                .isEqualTo(java.time.Duration.ofSeconds(5));
        // ... and the shipped application.yml mirrors the same values.
        var yaml = new org.springframework.boot.env.YamlPropertySourceLoader()
                .load("application.yml",
                        new org.springframework.core.io.ClassPathResource(
                                "application.yml"));
        // The flattened keys must exist: a renamed or dropped key would
        // bind nothing, and the value assertions below would pass on the
        // Java defaults.
        assertThat(yaml).anySatisfy(source -> {
            assertThat(source.containsProperty("qwen.managed-agent.events"
                    + ".read-grant-recheck-interval")).isTrue();
            assertThat(source.containsProperty("qwen.managed-agent.artifacts"
                    + ".read-revalidation-interval")).isTrue();
        });
        new ApplicationContextRunner()
                .withUserConfiguration(PropertiesConfiguration.class)
                .withInitializer(ctx -> {
                    // The yaml's ${QWEN_*} placeholders must resolve to
                    // their shipped defaults regardless of the ambient shell.
                    java.util.Map<String, Object> ambient =
                            new java.util.LinkedHashMap<>(System.getenv());
                    ambient.keySet().removeIf(name -> name
                            .startsWith("QWEN_MANAGED_AGENT_"));
                    ctx.getEnvironment().getPropertySources().replace(
                            "systemEnvironment",
                            new org.springframework.core.env.MapPropertySource(
                                    "systemEnvironment", ambient));
                    yaml.forEach(ctx.getEnvironment().getPropertySources()
                            ::addLast);
                })
                .run(started -> {
                    assertThat(started).hasNotFailed();
                    ManagedAgentProperties bound = started
                            .getBean(ManagedAgentProperties.class);
                    assertThat(bound.getEvents().getReadGrantRecheckInterval())
                            .isEqualTo(java.time.Duration.ofSeconds(5));
                    assertThat(bound.getArtifacts()
                            .getReadRevalidationInterval())
                            .isEqualTo(java.time.Duration.ofSeconds(5));
                });
    }

    @Test
    public void fileAdmissionRequiresTheCompleteTrustedLocalDeployment() {
        assertThatCode(() -> new ManagedAgentProperties().validateWorkspaceFiles()).doesNotThrowAnyException();
        List<Consumer<ManagedAgentProperties>> invalid = List.of(
                p -> p.getHarness().setEnabled(false),
                p -> p.getSessionStore().setEnabled(false),
                p -> p.getRuntimeBroker().setEnabled(false),
                p -> p.getRuntimeBroker().setProvisioner("static"),
                p -> p.getRuntimeBroker().setIsolationClass("workspace"),
                p -> p.getRuntimeBroker().setWorkspaceMounts(List.of()),
                p -> p.getHarness().setApprovalMode("plan"),
                p -> p.getHarness().setApprovalMode("auto"),
                p -> p.getHarness().setApprovalTimeout(java.time.Duration.ofMillis(999)));
        for (Consumer<ManagedAgentProperties> change : invalid) {
            ManagedAgentProperties properties = new ManagedAgentProperties();
            properties.getHarness().setEnabled(true);
            properties.getHarness().setWorkspaceFilesEnabled(true);
            properties.getSessionStore().setEnabled(true);
            properties.getRuntimeBroker().setEnabled(true);
            properties.getRuntimeBroker().setWorkspaceMounts(List.of(
                    new ManagedAgentProperties.RuntimeBroker.WorkspaceMount("tenant", "storage", "/workspace")));
            assertThatCode(properties::validateWorkspaceFiles).doesNotThrowAnyException();
            properties.getHarness().setApprovalMode("default");
            assertThatCode(properties::validateWorkspaceFiles).doesNotThrowAnyException();
            properties.getHarness().setApprovalMode("auto-edit");
            assertThatCode(properties::validateWorkspaceFiles).doesNotThrowAnyException();
            change.accept(properties);
            assertThatThrownBy(properties::validateWorkspaceFiles).isInstanceOf(IllegalStateException.class);
        }
    }

    @Test
    public void automationTunablesBindFromTheShippedConfiguration() throws Exception {
        assertThat(new ManagedAgentProperties().getAutomation().isEnabled())
                .isTrue();
        var yaml = new org.springframework.boot.env.YamlPropertySourceLoader()
                .load("application.yml",
                        new org.springframework.core.io.ClassPathResource(
                                "application.yml"));
        // The flattened keys must exist: a renamed or dropped key binds
        // nothing, and the Java defaults below would silently win.
        assertThat(yaml).anySatisfy(source -> {
            assertThat(source.containsProperty("qwen.managed-agent.automation"
                    + ".enabled")).isTrue();
            assertThat(source.containsProperty("qwen.managed-agent.automation"
                    + ".scan-delay")).isTrue();
            assertThat(source.containsProperty("qwen.managed-agent.automation"
                    + ".lease")).isTrue();
            assertThat(source.containsProperty("qwen.managed-agent.automation"
                    + ".late-tolerance")).isTrue();
            assertThat(source.containsProperty("qwen.managed-agent.automation"
                    + ".lookback")).isTrue();
            assertThat(source.containsProperty("qwen.managed-agent.automation"
                    + ".max-slots-per-tick")).isTrue();
            assertThat(source.containsProperty("qwen.managed-agent.automation"
                    + ".concurrency")).isTrue();
            assertThat(source.containsProperty("qwen.managed-agent.automation"
                    + ".scanner-threads")).isTrue();
            assertThat(source.containsProperty("qwen.managed-agent.automation"
                    + ".scanner-queue-capacity")).isTrue();
            assertThat(source.containsProperty("qwen.managed-agent.automation"
                    + ".scanner-pages-per-scan")).isTrue();
            assertThat(source.containsProperty("qwen.managed-agent.automation"
                    + ".sharding-enabled")).isTrue();
        });
        var runner = new ApplicationContextRunner()
                .withUserConfiguration(PropertiesConfiguration.class)
                .withInitializer(ctx -> {
                    java.util.Map<String, Object> ambient =
                            new java.util.LinkedHashMap<>(System.getenv());
                    ambient.keySet().removeIf(name -> name
                            .startsWith("QWEN_MANAGED_AGENT_"));
                    ctx.getEnvironment().getPropertySources().replace(
                            "systemEnvironment",
                            new org.springframework.core.env.MapPropertySource(
                                    "systemEnvironment", ambient));
                    yaml.forEach(ctx.getEnvironment().getPropertySources()
                            ::addLast);
                });
        runner.run(started -> {
            assertThat(started).hasNotFailed();
            var automation = started.getBean(ManagedAgentProperties.class)
                    .getAutomation();
            assertThat(automation.isEnabled()).isTrue();
            assertThat(automation.getScanDelay())
                    .isEqualTo(java.time.Duration.ofSeconds(10));
            assertThat(automation.getLease())
                    .isEqualTo(java.time.Duration.ofSeconds(60));
            assertThat(automation.getLateTolerance())
                    .isEqualTo(java.time.Duration.ofMinutes(5));
            assertThat(automation.getLookback())
                    .isEqualTo(java.time.Duration.ofHours(24));
            assertThat(automation.getMaxSlotsPerTick()).isEqualTo(1000);
            assertThat(automation.getConcurrency()).isEqualTo(4);
            assertThat(automation.getScannerThreads()).isEqualTo(4);
            assertThat(automation.getScannerQueueCapacity()).isEqualTo(100);
            assertThat(automation.getScannerPagesPerScan()).isEqualTo(1);
            assertThat(automation.isShardingEnabled()).isFalse();
        });
        runner.withPropertyValues("QWEN_MANAGED_AGENT_AUTOMATION_SHARDING_ENABLED=true")
                .run(started -> assertThat(started.getBean(ManagedAgentProperties.class)
                        .getAutomation().isShardingEnabled()).isTrue());
        for (String override : List.of(
                "QWEN_MANAGED_AGENT_AUTOMATION_ENABLED=false",
                "qwen.managed-agent.automation.enabled=false")) {
            runner.withPropertyValues(override).run(started -> {
                assertThat(started).hasNotFailed();
                assertThat(started.getBean(ManagedAgentProperties.class)
                        .getAutomation().isEnabled()).isFalse();
            });
        }
    }

    @Test
    public void onlyActiveShardingRequiresTheHeartbeatToOutlastTheScanDelay() {
        var properties = new ManagedAgentProperties();
        var automation = properties.getAutomation();
        automation.setLease(automation.getScanDelay());
        assertThatCode(properties::validateWorkspaceFiles).doesNotThrowAnyException();
        automation.setShardingEnabled(true);
        assertThatThrownBy(properties::validateWorkspaceFiles)
                .isInstanceOf(IllegalStateException.class).hasMessageContaining("lease to exceed scan-delay");
        automation.setEnabled(false);
        assertThatCode(properties::validateWorkspaceFiles).doesNotThrowAnyException();
    }

    @Test
    public void automationTunablesRefuseNonPositiveValuesAtStartup() {
        List<Consumer<ManagedAgentProperties>> invalid = List.of(
                p -> p.getAutomation().setMaxSlotsPerTick(0),
                p -> p.getAutomation().setConcurrency(0),
                p -> p.getAutomation().setScannerThreads(0),
                p -> p.getAutomation().setScannerQueueCapacity(0),
                p -> p.getAutomation().setScannerPagesPerScan(0),
                p -> p.getAutomation().setScanDelay(
                        java.time.Duration.ZERO),
                p -> p.getAutomation().setLease(java.time.Duration.ZERO),
                p -> p.getAutomation().setLateTolerance(
                        java.time.Duration.ZERO),
                p -> p.getAutomation().setLookback(java.time.Duration.ZERO));
        for (Consumer<ManagedAgentProperties> change : invalid) {
            ManagedAgentProperties properties = new ManagedAgentProperties();
            // The complete values bind cleanly: the offender alone throws.
            assertThatCode(properties::validateWorkspaceFiles)
                    .doesNotThrowAnyException();
            change.accept(properties);
            assertThatThrownBy(properties::validateWorkspaceFiles)
                    .isInstanceOf(IllegalStateException.class);
        }
        // And automation OFF may carry any values untouched.
        ManagedAgentProperties off = new ManagedAgentProperties();
        off.getAutomation().setEnabled(false);
        off.getAutomation().setMaxSlotsPerTick(0);
        assertThatCode(off::validateWorkspaceFiles).doesNotThrowAnyException();
    }

    // #13753 I3: snapshots are read-only child Workspaces, so their own
    // switch needs the capability's.
    @Test
    public void childSnapshotsAreOffByDefaultAndNeedChildWorkspaces() {
        assertThat(new ManagedAgentProperties().getRuntimeBroker().isChildSnapshotsEnabled()).isFalse();
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getRuntimeBroker().setChildSnapshotsEnabled(true);
        assertThatThrownBy(properties::validateWorkspaceFiles).isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("Child snapshots require child Workspaces");
        // Beside a valid child-Workspaces configuration, the switch boots.
        properties.getRuntimeBroker().setEnabled(true);
        properties.getRuntimeBroker().setChildWorkspacesEnabled(true);
        properties.getRuntimeBroker().setWorkspaceMounts(List.of(
                new ManagedAgentProperties.RuntimeBroker.WorkspaceMount("tenant", "storage", "/workspace")));
        if (ManagedAgentProperties.childWorkspacesSupportedOn(System.getProperty("os.name"))
                && ManagedAgentProperties.utf8FileNames(System.getProperty("sun.jnu.encoding"))) {
            assertThatCode(properties::validateWorkspaceFiles).doesNotThrowAnyException();
        }
    }

    @Test
    public void childWorkspacesAreOffByDefaultAndNeedTheMountingBroker() {
        assertThat(new ManagedAgentProperties().getRuntimeBroker().isChildWorkspacesEnabled()).isFalse();
        assertThat(new ManagedAgentProperties().getRuntimeBroker().getChildWorkspaceGitTimeout())
                .isEqualTo(java.time.Duration.ofMinutes(2));
        List<Consumer<ManagedAgentProperties>> invalid = List.of(
                p -> p.getRuntimeBroker().setEnabled(false),
                p -> p.getRuntimeBroker().setProvisioner("static"),
                p -> p.getRuntimeBroker().setIsolationClass("workspace"),
                // A merge waits for the child's close, which only a durable Broker runs.
                p -> p.getRuntimeBroker().setDurableLocalProcess(false),
                p -> p.getRuntimeBroker().setWorkspaceMounts(List.of()));
        for (Consumer<ManagedAgentProperties> change : invalid) {
            ManagedAgentProperties properties = new ManagedAgentProperties();
            properties.getRuntimeBroker().setEnabled(true);
            properties.getRuntimeBroker().setChildWorkspacesEnabled(true);
            properties.getRuntimeBroker().setWorkspaceMounts(List.of(
                    new ManagedAgentProperties.RuntimeBroker.WorkspaceMount("tenant", "storage", "/workspace")));
            if (ManagedAgentProperties.childWorkspacesSupportedOn(System.getProperty("os.name"))
                    && ManagedAgentProperties.utf8FileNames(System.getProperty("sun.jnu.encoding"))) {
                assertThatCode(properties::validateWorkspaceFiles).doesNotThrowAnyException();
            } else {
                assertThatThrownBy(properties::validateWorkspaceFiles).isInstanceOf(IllegalStateException.class);
            }
            change.accept(properties);
            assertThatThrownBy(properties::validateWorkspaceFiles).isInstanceOf(IllegalStateException.class)
                    .hasMessageContaining("Child Workspaces require");
        }
        for (java.time.Duration timeout : List.of(java.time.Duration.ofMillis(30),
                java.time.Duration.ofMillis(999), java.time.Duration.ofHours(2))) {
            ManagedAgentProperties properties = new ManagedAgentProperties();
            properties.getRuntimeBroker().setEnabled(true);
            properties.getRuntimeBroker().setChildWorkspacesEnabled(true);
            properties.getRuntimeBroker().setWorkspaceMounts(List.of(
                    new ManagedAgentProperties.RuntimeBroker.WorkspaceMount("tenant", "storage", "/workspace")));
            properties.getRuntimeBroker().setChildWorkspaceGitTimeout(timeout);
            assertThatThrownBy(properties::validateWorkspaceFiles).as(timeout.toString())
                    .isInstanceOf(IllegalStateException.class)
                    .hasMessageContaining("child-workspace-git-timeout");
        }
        assertThat(ManagedAgentProperties.childWorkspacesSupportedOn("Linux")).isTrue();
        assertThat(ManagedAgentProperties.childWorkspacesSupportedOn("Mac OS X")).isTrue();
        assertThat(ManagedAgentProperties.childWorkspacesSupportedOn("Windows Server 2022")).isFalse();
        assertThat(ManagedAgentProperties.utf8FileNames("UTF-8")).isTrue();
        assertThat(ManagedAgentProperties.utf8FileNames("ANSI_X3.4-1968")).isFalse();
    }

    @Test
    public void localGithubAuthFallbackRequiresLocalProcessWithoutSsh() {
        ManagedAgentProperties valid = new ManagedAgentProperties();
        valid.getRuntimeBroker().setEnabled(true);
        valid.getRuntimeBroker().setProvisioner("local-process");
        valid.getRuntimeBroker().setCredentialKeyId("k1");
        valid.getRuntimeBroker().setCredentialKey("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=");
        valid.getRuntimeBroker().setLocalGithubAuthEnabled(true);
        valid.validateWorkspaceFiles();

        ManagedAgentProperties nonLocal = new ManagedAgentProperties();
        nonLocal.getRuntimeBroker().setEnabled(true);
        nonLocal.getRuntimeBroker().setProvisioner("static");
        nonLocal.getRuntimeBroker().setCredentialKeyId("k1");
        nonLocal.getRuntimeBroker().setCredentialKey("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=");
        nonLocal.getRuntimeBroker().setLocalGithubAuthEnabled(true);
        assertThatThrownBy(nonLocal::validateWorkspaceFiles)
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("Local GitHub auth fallback");

        ManagedAgentProperties brokerOff = new ManagedAgentProperties();
        brokerOff.getRuntimeBroker().setEnabled(false);
        brokerOff.getRuntimeBroker().setLocalGithubAuthEnabled(true);
        assertThatThrownBy(brokerOff::validateWorkspaceFiles)
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("Local GitHub auth fallback");

        ManagedAgentProperties sshEnabled = new ManagedAgentProperties();
        sshEnabled.getHarness().setEnabled(true);
        sshEnabled.getHarness().setWorkspaceFilesEnabled(true);
        sshEnabled.getSessionStore().setEnabled(true);
        sshEnabled.getRuntimeBroker().setEnabled(true);
        sshEnabled.getRuntimeBroker().setProvisioner("local-process");
        sshEnabled.getRuntimeBroker().setIsolationClass("session");
        sshEnabled.getRuntimeBroker().setCredentialKeyId("k1");
        sshEnabled.getRuntimeBroker().setCredentialKey("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=");
        sshEnabled.getRuntimeBroker().setLocalGithubAuthEnabled(true);
        sshEnabled.getRuntimeBroker().getSsh().setEnabled(true);
        sshEnabled.getRuntimeBroker().getSsh().setNodes(List.of(new SshRuntimeSettings.Node(
                "remote", "Remote", "remote-host", "/node", "/cli.js", "/state",
                List.of("/work"), 41270, "0.25.1", List.of())));
        assertThatThrownBy(sshEnabled::validateWorkspaceFiles)
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("Local GitHub auth fallback");
    }

    @Test
    void validatesLocalWarmPoolSizeDefaultAndRange() {
        ManagedAgentProperties defaults = new ManagedAgentProperties();
        assertThat(defaults.getRuntimeBroker().getLocalWarmPoolSize()).isZero();

        for (int invalid : List.of(-1,
                com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings.RuntimeBroker.MAX_LOCAL_WARM_POOL_SIZE + 1)) {
            ManagedAgentProperties properties = new ManagedAgentProperties();
            properties.getRuntimeBroker().setLocalWarmPoolSize(invalid);
            assertThatThrownBy(properties::validateWorkspaceFiles)
                    .isInstanceOf(IllegalStateException.class)
                    .hasMessageContaining("local-warm-pool-size");
        }
    }
}
