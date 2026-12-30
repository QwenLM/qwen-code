/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.automation.AutomationScanner;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.persistence.JdbcAutomationLedgerStore;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceStorageGuard;
import com.alibaba.qwen.code.managedagent.repository.AutomationLedgerStore.OccurrenceRow;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import org.apache.commons.codec.digest.DigestUtils;
import org.springframework.beans.factory.config.BeanPostProcessor;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.boot.web.servlet.context.ServletWebServerApplicationContext;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Primary;
import org.springframework.jdbc.core.JdbcTemplate;

import java.io.IOException;
import java.io.UncheckedIOException;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Proxy;
import java.net.InetSocketAddress;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.StandardOpenOption;
import java.nio.file.attribute.FileTime;
import java.nio.file.attribute.PosixFilePermissions;
import java.util.AbstractMap;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;

// FG11c slice 2 (issue #14446): the killable control plane of the automation
// crash gates. Sibling of HostedChannelCrashFixtureMain (FG7c) with the
// scanner enabled, so the test can SIGKILL a Spring that is mid-fire and
// prove from the durable rows that no second run appears.
//
// The control surface stays minimal on purpose: one endpoint drives a
// scanner tick so the two-scanner race is deterministic, and ready.json
// carries the ports the test needs. Everything else is ordinary traffic
// through the internal server.
public final class HostedAutomationCrashFixtureMain {
    private static final AtomicBoolean ARMED = new AtomicBoolean();
    private static final CountDownLatch FIRE_REACHED =
            new CountDownLatch(1);
    private static final CountDownLatch FIRE_RELEASE =
            new CountDownLatch(1);
    private static final AtomicBoolean ARM_WATERMARK = new AtomicBoolean();
    private static final CountDownLatch WATERMARK_REACHED =
            new CountDownLatch(1);
    private static final CountDownLatch WATERMARK_RELEASE =
            new CountDownLatch(1);
    private static final AtomicBoolean ARM_RECORD = new AtomicBoolean();
    private static final CountDownLatch RECORD_REACHED =
            new CountDownLatch(1);
    private static final CountDownLatch RECORD_RELEASE =
            new CountDownLatch(1);
    private static final AtomicBoolean RECORD_FINISHED = new AtomicBoolean();
    private static final AtomicReference<String> PUT_HOLD_MODE =
            new AtomicReference<>("");
    private static final AtomicBoolean PUT_HELD = new AtomicBoolean();
    private static final AtomicReference<String> PUT_KEY =
            new AtomicReference<>("");
    private static final CountDownLatch PUT_REACHED = new CountDownLatch(1);
    private static final CountDownLatch PUT_RELEASE = new CountDownLatch(1);

    public static void main(String[] args) throws Exception {
        Path root = Path.of(args[0]);
        String node = args[1];
        String cli = args[2];
        String tenant = args[3];
        int internalPort = Integer.parseInt(args[4]);
        int publicPort = Integer.parseInt(args[6]);
        int storeBasePort = Integer.parseInt(args[7]);
        String ossDirEnv = System.getenv("FG11F_OSS_DIR");
        boolean publication = ossDirEnv != null && !ossDirEnv.isBlank();
        boolean publisherOnly = "publisher".equals(System.getenv("FG11F_ROLE"));
        String pubPortEnv = System.getenv("FG11F_PUBLICATION_PORT");
        int publicationPort = pubPortEnv != null && !pubPortEnv.isBlank()
                ? Integer.parseInt(pubPortEnv) : internalPort;
        Path ossDir = publication ? Files.createDirectories(Path.of(ossDirEnv)) : null;
        ObjectMapper mapper = new ObjectMapper();
        Path workspaceMount = Files.createDirectories(root.resolve("workspace-mount"));
        Path runtimeDir = root.resolve("runtime");
        if (publication && !publisherOnly) {
            Files.createDirectories(workspaceMount.resolve("child"));
            if (!Files.exists(runtimeDir)) {
                // Keep the initialized root's mtime distinct from its birth time without sleeping.
                Files.setLastModifiedTime(workspaceMount, FileTime.fromMillis(1));
                Files.createDirectories(runtimeDir);
            }
            Files.setPosixFilePermissions(runtimeDir,
                    PosixFilePermissions.fromString("rwx------"));
        }
        String scanDelay = System.getenv().getOrDefault("FG11C_SCAN_DELAY", "1s");
        String lease = System.getenv().getOrDefault("FG11C_LEASE", "15s");
        String lateTolerance = System.getenv().getOrDefault(
                "FG11C_LATE_TOLERANCE", "30s");
        List<String> springArgs = new ArrayList<>(List.of(
                "--server.address=127.0.0.1", "--server.port=" + publicPort,
                "--spring.datasource.url=" + System.getenv("FG11C_MYSQL_URL"),
                "--spring.datasource.driver-class-name=com.mysql.cj.jdbc.Driver",
                "--spring.datasource.username=" + System.getenv("FG11C_MYSQL_USER"),
                "--spring.datasource.password=" + System.getenv().getOrDefault(
                        "FG11C_MYSQL_PASSWORD", ""),
                "--qwen.managed-agent.session-store.enabled=true",
                "--qwen.managed-agent.session-store.base-url=http://127.0.0.1:" + storeBasePort,
                "--qwen.managed-agent.session-store.binding-key=" + HostedGateTestSupport.PULL_BINDING_KEY,
                "--qwen.managed-agent.session-store.workspace-id=workspace-0",
                "--qwen.managed-agent.harness.enabled=" + !publisherOnly,
                "--qwen.managed-agent.harness.token=fg11-harness-token",
                "--qwen.managed-agent.harness.capability-digest=sha256:"
                        + "a".repeat(64),
                "--qwen.managed-agent.harness.workspace-files-enabled=" + !publisherOnly,
                "--qwen.managed-agent.runtime-broker.enabled=true",
                "--qwen.managed-agent.runtime-broker.token=fg11-broker-token",
                "--qwen.managed-agent.runtime-broker.durable-local-process="
                        + (publication && !publisherOnly),
                "--qwen.managed-agent.runtime-broker.trusted-local-reboot-recovery=false",
                "--qwen.managed-agent.runtime-broker.workspace-cwd=" + workspaceMount,
                "--qwen.managed-agent.runtime-broker.state-directory=" + runtimeDir,
                "--qwen.managed-agent.runtime-broker.credential-key-id=test",
                "--qwen.managed-agent.runtime-broker.credential-key=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
                "--qwen.managed-agent.runtime-broker.node-executable=" + node,
                "--qwen.managed-agent.runtime-broker.worker-entry=" + cli,
                "--qwen.managed-agent.runtime-broker.workspace-mounts[0].tenant-id=" + tenant,
                "--qwen.managed-agent.runtime-broker.workspace-mounts[0].storage-id=storage-0",
                "--qwen.managed-agent.runtime-broker.workspace-mounts[0].root=" + workspaceMount,
                "--qwen.managed-agent.automation.enabled=" + !publisherOnly,
                "--qwen.managed-agent.trusted-actor-header=x-qwen-actor",
                "--qwen.managed-agent.automation.scan-delay=" + scanDelay,
                "--qwen.managed-agent.automation.lease=" + lease,
                "--qwen.managed-agent.automation.late-tolerance=" + lateTolerance,
                "--qwen.managed-agent.automation.lookback=10m",
                "--qwen.managed-agent.internal-server.address=127.0.0.1",
                "--qwen.managed-agent.internal-server.port=" + internalPort));
        if (publication) {
            if (!publisherOnly) {
                springArgs.add("--qwen.managed-agent.runtime-broker.verified-workspace-recovery-enabled=true");
                springArgs.add("--qwen.managed-agent.definition-tool-profiles=hosted-workspace-shell/1");
                springArgs.add("--qwen.managed-agent.harness.workspace-shell-enabled=true");
                springArgs.add("--qwen.managed-agent.harness.approval-mode=default");
            }
            springArgs.addAll(HostedGateTestSupport.toolPublicationArgs(
                    publicationPort, "fg11f-bucket", 4L * 1024 * 1024));
        }
        SpringApplicationBuilder application = new SpringApplicationBuilder(
                ManagedAgentServerApplication.class, FireHold.class);
        if (publication) {
            application.initializers(context -> HostedGateTestSupport.stubPublicationOss(
                    context, new FileBackedObjects(ossDir), "fg11f2-oss",
                    publicationFaults(ossDir), null));
        }
        var spring = (ServletWebServerApplicationContext) application.run(
                springArgs.toArray(String[]::new));
        JdbcTemplate jdbc = spring.getBean(JdbcTemplate.class);
        if (!publisherOnly && jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace"
                + " WHERE tenant_id = ? AND workspace_id = 'workspace-0'",
                Integer.class, tenant) == 0) {
            jdbc.update("INSERT INTO ma_workspace (tenant_id,"
                    + " workspace_id, workspace_generation, storage_id,"
                    + " display_name, config_ref, policy_ref, state) VALUES"
                    + " (?, 'workspace-0', 1, 'storage-0', 'Workspace', ?, ?,"
                    + " 'ACTIVE')", tenant, WorkspaceExecutionProfile.CONFIG_REF,
                    WorkspaceExecutionProfile.POLICY_REF);
            jdbc.update("INSERT INTO ma_workspace_access (tenant_id,"
                    + " workspace_id, actor_id, role) VALUES (?, 'workspace-0',"
                    + " ?, 'OPERATOR')", tenant,
                    "actor".getBytes(StandardCharsets.UTF_8));
        }
        if (publication && !publisherOnly) {
            Integer registered = jdbc.queryForObject(
                    "SELECT COUNT(*) FROM ma_storage WHERE tenant_id = ?"
                            + " AND storage_id = 'storage-0'"
                            + " AND registration_state = 'REGISTERED'",
                    Integer.class, tenant);
            if (registered == null || registered == 0) {
                spring.getBean(WorkspaceStorageGuard.class).register(
                        tenant, "storage-0", UUID.randomUUID().toString());
            }
        }
        HttpServer control = HttpServer.create(
                new InetSocketAddress("127.0.0.1", 0), 0);
        control.createContext("/control/arm-fire", exchange -> {
            ARMED.set(true);
            exchange.sendResponseHeaders(204, -1);
            exchange.close();
        });
        control.createContext("/control/fire-reached", exchange -> {
            byte[] body = ("{\"reached\":"
                    + (FIRE_REACHED.getCount() == 0) + "}")
                    .getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().set("Content-Type",
                    "application/json");
            exchange.sendResponseHeaders(200, body.length);
            exchange.getResponseBody().write(body);
            exchange.close();
        });
        control.createContext("/control/arm-watermark", exchange -> {
            ARM_WATERMARK.set(true);
            exchange.sendResponseHeaders(204, -1);
            exchange.close();
        });
        control.createContext("/control/watermark-reached", exchange -> {
            byte[] body = ("{\"reached\":"
                    + (WATERMARK_REACHED.getCount() == 0) + "}")
                    .getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().set("Content-Type",
                    "application/json");
            exchange.sendResponseHeaders(200, body.length);
            exchange.getResponseBody().write(body);
            exchange.close();
        });
        control.createContext("/control/arm-put", exchange -> {
            String query = exchange.getRequestURI().getRawQuery();
            String mode = query != null && query.startsWith("mode=")
                    ? query.substring("mode=".length()) : "";
            PUT_HOLD_MODE.set(mode);
            exchange.sendResponseHeaders(204, -1);
            exchange.close();
        });
        control.createContext("/control/put-reached", exchange -> {
            byte[] body = mapper.writeValueAsBytes(Map.of(
                    "reached", PUT_REACHED.getCount() == 0,
                    "key", PUT_KEY.get()));
            exchange.getResponseHeaders().set("Content-Type",
                    "application/json");
            exchange.sendResponseHeaders(200, body.length);
            exchange.getResponseBody().write(body);
            exchange.close();
        });
        control.createContext("/control/arm-record", exchange -> {
            ARM_RECORD.set(true);
            exchange.sendResponseHeaders(204, -1);
            exchange.close();
        });
        control.createContext("/control/record-status", exchange -> {
            byte[] body = mapper.writeValueAsBytes(Map.of(
                    "reached", RECORD_REACHED.getCount() == 0,
                    "finished", RECORD_FINISHED.get()));
            exchange.getResponseHeaders().set("Content-Type",
                    "application/json");
            exchange.sendResponseHeaders(200, body.length);
            exchange.getResponseBody().write(body);
            exchange.close();
        });
        control.createContext("/control/release-record", exchange -> {
            RECORD_RELEASE.countDown();
            exchange.sendResponseHeaders(204, -1);
            exchange.close();
        });
        control.createContext("/control/scan", exchange -> {
            try {
                spring.getBean(AutomationScanner.class).scan();
                exchange.sendResponseHeaders(204, -1);
            } catch (RuntimeException failure) {
                respondFailure(exchange, failure);
            }
            exchange.close();
        });
        control.createContext("/control/harness-ready", exchange -> {
            int status = spring.getBean(HarnessConnector.class).awaitsContract() ? 503 : 204;
            exchange.sendResponseHeaders(status, -1);
            exchange.close();
        });
        control.setExecutor(Executors.newVirtualThreadPerTaskExecutor());
        control.start();
        Path ready = root.resolve("ready.tmp");
        Map<String, Object> advertised = new LinkedHashMap<>();
        advertised.put("publicUrl", "http://127.0.0.1:" + publicPort);
        advertised.put("controlUrl", "http://127.0.0.1:"
                + control.getAddress().getPort());
        if (internalPort > 0) {
            advertised.put("internalUrl", "http://127.0.0.1:" + internalPort);
        }
        mapper.writeValue(ready.toFile(), advertised);
        Files.move(ready, root.resolve("ready.json"),
                StandardCopyOption.ATOMIC_MOVE,
                StandardCopyOption.REPLACE_EXISTING);
    }

    // FG11c slice 2: the fire window. The scanner writes the occurrence as
    // `firing` and then calls runAutomationOperation; holding that call
    // leaves the occurrence in exactly the state a Spring crash between the
    // occurrence and its answer produces, without touching the wire.
    // Ignore empty-window initialization: only park after a durable firing decision.
    static class HoldStore extends JdbcAutomationLedgerStore {
        private volatile long heldFence = -1;

        HoldStore(JdbcTemplate jdbc) {
            super(jdbc);
        }

        @Override
        public Optional<OccurrenceRow> recordOccurrence(OccurrenceRow row,
                String owner) {
            if (ARM_RECORD.compareAndSet(true, false)) {
                heldFence = row.fence();
                RECORD_REACHED.countDown();
                try {
                    RECORD_RELEASE.await(180, TimeUnit.SECONDS);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                }
            }
            return super.recordOccurrence(row, owner);
        }

        @Override
        public void release(String tenantId, String scheduleId, String owner,
                long fence, long now) {
            super.release(tenantId, scheduleId, owner, fence, now);
            if (fence == heldFence) {
                RECORD_FINISHED.set(true);
            }
        }

        @Override
        public boolean advanceWatermark(String tenantId, String scheduleId,
                String owner, long fence, long revision, long slot, long nextFireAt, long now) {
            if (ARM_WATERMARK.get() && !findFiring(tenantId, scheduleId, now).isEmpty()) {
                WATERMARK_REACHED.countDown();
                try {
                    WATERMARK_RELEASE.await(180, TimeUnit.SECONDS);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                }
            }
            return super.advanceWatermark(tenantId, scheduleId, owner, fence,
                    revision, slot, nextFireAt, now);
        }
    }

    @TestConfiguration
    static class FireHold {
        @Bean
        @Primary
        JdbcAutomationLedgerStore holdStore(JdbcTemplate jdbc) {
            return new HoldStore(jdbc);
        }

        @Bean
        static BeanPostProcessor holdHarnessConnector() {
            return new BeanPostProcessor() {
                @Override
                public Object postProcessAfterInitialization(Object bean,
                        String name) {
                    if (!(bean instanceof HarnessConnector connector)) {
                        return bean;
                    }
                    return Proxy.newProxyInstance(
                            HarnessConnector.class.getClassLoader(),
                            new Class<?>[] {HarnessConnector.class},
                            (proxy, method, args) -> {
                                Object result;
                                try {
                                    result = method.invoke(connector, args);
                                } catch (InvocationTargetException
                                        failure) {
                                    throw failure.getCause();
                                }
                                // Hold the answer after the Harness committed:
                                // Spring still sees the occurrence as `firing`,
                                // which is the ambiguous-answer window.
                                if ("runAutomationOperation".equals(
                                        method.getName())
                                        && ARMED.get()) {
                                    FIRE_REACHED.countDown();
                                    try {
                                        FIRE_RELEASE.await(180,
                                                TimeUnit.SECONDS);
                                    } catch (InterruptedException interrupted) {
                                        Thread.currentThread().interrupt();
                                    }
                                }
                                return result;
                            });
                }
            };
        }
    }

    private static HostedGateTestSupport.PublicationFaults publicationFaults(
            Path ossDir) {
        Path putsLog = ossDir.resolve("puts.log");
        return new HostedGateTestSupport.PublicationFaults() {
            @Override
            public void beforePut(String key, byte[] bytes) {
                try {
                    Files.writeString(putsLog, key + "\n",
                            StandardCharsets.UTF_8,
                            StandardOpenOption.CREATE,
                            StandardOpenOption.APPEND,
                            StandardOpenOption.SYNC);
                } catch (IOException error) {
                    throw new UncheckedIOException(error);
                }
                if ("before-write".equals(PUT_HOLD_MODE.get())
                        && PUT_HELD.compareAndSet(false, true)) {
                    PUT_KEY.set(key);
                    PUT_REACHED.countDown();
                    parkPut();
                }
            }

            @Override
            public void afterPut(String key, byte[] bytes) {
                if ("after-write".equals(PUT_HOLD_MODE.get())
                        && PUT_HELD.compareAndSet(false, true)) {
                    PUT_KEY.set(key);
                    PUT_REACHED.countDown();
                    parkPut();
                }
            }
        };
    }

    private static void parkPut() {
        try {
            PUT_RELEASE.await(180, TimeUnit.SECONDS);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
        }
    }

    static Path objectFile(Path ossDir, String key) {
        return ossDir.resolve(DigestUtils.sha256Hex(key) + ".bin");
    }

    private static final class FileBackedObjects
            extends AbstractMap<String, byte[]> {
        private final Path dir;

        private FileBackedObjects(Path dir) {
            this.dir = dir;
        }

        @Override
        public synchronized byte[] putIfAbsent(String key, byte[] value) {
            Path target = objectFile(dir, key);
            try {
                if (Files.exists(target)) {
                    return Files.readAllBytes(target);
                }
                Path tmp = dir.resolve(
                        DigestUtils.sha256Hex(key) + "." + UUID.randomUUID() + ".tmp");
                try (FileChannel channel = FileChannel.open(tmp,
                        StandardOpenOption.CREATE_NEW,
                        StandardOpenOption.WRITE)) {
                    ByteBuffer buffer = ByteBuffer.wrap(value);
                    while (buffer.hasRemaining()) {
                        channel.write(buffer);
                    }
                    channel.force(true);
                }
                Files.move(tmp, target, StandardCopyOption.ATOMIC_MOVE);
                return null;
            } catch (IOException error) {
                throw new UncheckedIOException(error);
            }
        }

        @Override
        public byte[] get(Object key) {
            if (!(key instanceof String name)) {
                return null;
            }
            Path target = objectFile(dir, name);
            if (!Files.exists(target)) {
                return null;
            }
            try {
                return Files.readAllBytes(target);
            } catch (IOException error) {
                throw new UncheckedIOException(error);
            }
        }

        @Override
        public byte[] remove(Object key) {
            if (!(key instanceof String name)) {
                return null;
            }
            Path target = objectFile(dir, name);
            try {
                byte[] existing = Files.exists(target)
                        ? Files.readAllBytes(target) : null;
                Files.deleteIfExists(target);
                return existing;
            } catch (IOException error) {
                throw new UncheckedIOException(error);
            }
        }

        @Override
        public Set<Entry<String, byte[]>> entrySet() {
            return Set.of();
        }
    }

    private static void respondFailure(HttpExchange exchange,
            RuntimeException failure) throws IOException {
        byte[] body = String.valueOf(failure)
                .getBytes(StandardCharsets.UTF_8);
        exchange.sendResponseHeaders(500, body.length);
        exchange.getResponseBody().write(body);
    }

    private HostedAutomationCrashFixtureMain() {
    }
}
