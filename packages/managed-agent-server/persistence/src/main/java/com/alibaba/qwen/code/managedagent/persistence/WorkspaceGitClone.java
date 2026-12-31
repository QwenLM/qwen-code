package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.workspace.StorageIdentityReader.Identity;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceCreationRoots.Details;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitJournal.Entry;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.ReceiptNamespace;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.ReceiptScope;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import org.apache.commons.lang3.StringUtils;

import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.attribute.BasicFileAttributes;
import java.nio.file.attribute.FileTime;
import java.nio.file.attribute.PosixFilePermissions;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.function.BiPredicate;
import java.util.function.BooleanSupplier;
import java.util.function.IntConsumer;
import java.util.regex.Pattern;

public final class WorkspaceGitClone {
    private static final Pattern URL = Pattern.compile("https://github\\.com/([a-zA-Z0-9](?:-?[a-zA-Z0-9]){0,38})/"
            + "([a-zA-Z0-9._-]{1,100}?)(?:\\.git)?");
    private final WorkspaceCreationStore store;
    private final WorkspaceStorageGuard guard;
    private final BiPredicate<String, String> canCreate;

    public WorkspaceGitClone(WorkspaceCreationStore store, WorkspaceStorageGuard guard, BiPredicate<String, String> canCreate) {
        this.store = store;
        this.guard = guard;
        this.canCreate = canCreate;
    }

    public interface Runner {
        String run(Path root, String url, IntConsumer progress, BooleanSupplier cancelled);
    }

    public Map<String, Object> handle(String tenant, String actor, Map<String, Object> request, WorkspaceGitCloneLedger ledger) {
        WorkspaceStorageKindGuard.requireFreshTransaction();
        authorize(tenant, actor);
        String operation = text(request, "operation");
        if (!"cloneStatus".equals(operation) && !text(request, "requestId").matches("[!-~]{1,128}")) {
            throw invalid();
        }
        if ("cloneStart".equals(operation) && request.size() == 4) {
            return start(tenant, actor, request, ledger, request, null);
        }
        String id = text(request, "jobId");
        if (!id.matches("[a-f0-9]{32}")) {
            throw invalid();
        }
        if ("cloneStatus".equals(operation) && request.size() == 2) {
            return response(ledger.get(tenant, actor, id));
        }
        if (request.size() != 3) {
            throw invalid();
        }
        if ("cloneRetry".equals(operation)) {
            return start(tenant, actor, request, ledger, intent(ledger.get(tenant, actor, id)), id);
        }
        if (!"cloneCancel".equals(operation)) {
            throw invalid();
        }
        ledger.admit(tenant, actor, request, Map.of("sourceJobId", id), () -> {
            store.requireCloneTransaction();
            authorize(tenant, actor);
            var job = ledger.get(tenant, actor, id);
            if ("queued".equals(job.state())) {
                ledger.move(job, "cancelled", Map.of());
            } else if ("running".equals(job.state())) {
                ledger.move(job, "cancelling", Map.of());
            }
        });
        return response(ledger.get(tenant, actor, id));
    }

    private Map<String, Object> start(String tenant, String actor, Map<String, Object> request,
            WorkspaceGitCloneLedger ledger, Map<?, ?> input, String sourceId) {
        String name = WorkspaceCreationStore.workspaceName(text(input, "name"));
        String url = safeUrl(text(input, "url"));
        var parent = guard.identity(store.cloneParent(tenant, true));
        var reservation = new Reservation(tenant, actor, name, url, UUID.randomUUID().toString(), LocalStorageOwners.physicalKey(parent));
        Map<String, Object> intent = new HashMap<>(Map.of("name", name, "url", url,
                "receiptKey", reservation.receiptKey(), "registrationId", reservation.registrationId(),
                "parentId", reservation.parentId()));
        if (sourceId != null) {
            intent.put("sourceJobId", sourceId);
        }
        var entry = ledger.admit(tenant, actor, request, intent, () -> {
            store.requireCloneTransaction();
            authorize(tenant, actor);
            if (sourceId != null) {
                var source = ledger.get(tenant, actor, sourceId);
                boolean undispatched = "cancelled".equals(source.state()) && source.generation() == 0;
                if (!undispatched && !(evidence(source).get("proof") instanceof Map<?, ?>)) {
                    throw conflict();
                }
                var previous = reservation(source);
                previous.check(store, true);
                store.linkRetry(previous.receiptKey(), reservation.receiptKey());
            }
            store.reserveClone(tenant, actor, reservation.key(), reservation.digest(), reservation.details());
        });
        return response(entry);
    }

    public void execute(String tenant, String actor, String jobId, WorkspaceGitCloneLedger ledger, Runner runner) {
        WorkspaceStorageKindGuard.requireFreshTransaction();
        authorize(tenant, actor);
        var job = ledger.get(tenant, actor, jobId);
        if (!"queued".equals(job.state())) {
            return;
        }
        var reservation = reservation(job);
        var claim = ledger.claim(job, UUID.randomUUID().toString(), () -> {
            store.requireCloneTransaction();
            authorize(tenant, actor);
            reservation.check(store, true);
        });
        var run = new Execution(reservation, ledger, claim);
        try {
            run.dispatch(runner);
        } catch (RuntimeException uncertain) {
            var before = run.current();
            try {
                ledger.settle(before, false);
            } catch (ManagedAgentException conflict) {
                var current = run.current();
                if (!"workspace_git_conflict".equals(conflict.getCode()) || !"running".equals(before.state())
                        || !"cancelling".equals(current.state())) {
                    throw conflict;
                }
                ledger.settle(current, false);
            }
        }
    }

    private final class Execution {
        private final Reservation reservation;
        private final WorkspaceGitCloneLedger ledger;
        private final Entry claim;

        Execution(Reservation reservation, WorkspaceGitCloneLedger ledger, Entry claim) {
            this.reservation = reservation;
            this.ledger = ledger;
            this.claim = claim;
        }

        private Entry current() {
            var job = ledger.get(claim.tenant(), claim.actor(), claim.operationId());
            if (claim.generation() != job.generation() || !evidence(claim).get("executionId").equals(evidence(job).get("executionId"))) {
                throw conflict();
            }
            return job;
        }

        private Path destination() {
            Path parent = store.cloneParent(claim.tenant(), false);
            if (!reservation.parentId().equals(LocalStorageOwners.physicalKey(guard.identity(parent)))) {
                throw conflict();
            }
            return parent.resolve(reservation.receiptKey());
        }

        void dispatch(Runner runner) {
            authorize(claim.tenant(), claim.actor());
            Path root = destination();
            if (!"running".equals(current().state())) {
                throw conflict();
            }
            try {
                Files.createDirectory(root, PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rwx------")));
                if (!"Mac OS X".equals(System.getProperty("os.name"))) {
                    Files.setLastModifiedTime(root, FileTime.fromMillis(1));
                }
            } catch (IOException error) {
                throw conflict();
            }
            Identity identity = guard.identity(root);
            checkRoot(root, identity);
            String expectedHead;
            try {
                expectedHead = runner.run(root, reservation.url(), this::progress, () -> !store.enabled()
                        || !canCreate.test(claim.tenant(), claim.actor()) || !"running".equals(current().state()));
            } catch (RuntimeException failed) {
                ledger.settle(current(), true);
                return;
            }
            var job = current();
            var proof = ledger.verified(job);
            if (!"running".equals(job.state()) || !"exited".equals(proof.get("kind"))) {
                throw conflict();
            }
            authorize(claim.tenant(), claim.actor());
            reservation.check(store, false);
            checkRoot(root, identity);
            inspect(root, reservation.url(), expectedHead);
            checkRoot(root, identity);
            var details = reservation.details();
            guard.registerCreated(claim.tenant(), details.storageId(), details.registrationId());
            ledger.publish(job, proof, () -> {
                store.requireCloneTransaction();
                authorize(claim.tenant(), claim.actor());
                reservation.check(store, true);
                checkRoot(root, identity);
                store.publishClone(claim.tenant(), claim.actor(), reservation.receiptKey(), details,
                        LocalStorageOwners.physicalKey(identity));
            });
        }

        private void checkRoot(Path root, Identity identity) {
            if (!root.equals(destination()) || !Files.isDirectory(root, LinkOption.NOFOLLOW_LINKS)
                    || !identity.equals(guard.identity(root))) {
                throw conflict();
            }
        }

        private synchronized void progress(int percent) {
            if (percent < 0 || percent > 100) {
                throw conflict();
            }
            var job = current();
            if (percent < 100 && "running".equals(job.state())
                    && (!(evidence(job).get("percent") instanceof Integer previous) || percent > previous)) {
                ledger.move(job, "running", Map.of("percent", percent));
            }
        }
    }

    private record Reservation(String tenant, String actor, String name, String url, String registrationId, String parentId) {
        String key() {
            return "git-clone:" + registrationId;
        }

        String receiptKey() {
            String scope = ManagedReceipts.actorScope(ManagedWorkspaceRegistry.actorKey(tenant, actor));
            return ManagedSchemaKeys.receiptKey(ReceiptNamespace.WORKSPACE_CREATE, tenant, ReceiptScope.ACTOR, scope, key());
        }

        Details details() {
            return new Details("workspace-" + receiptKey(), "created-" + receiptKey(), name, registrationId);
        }

        String digest() {
            return ManagedSchemaKeys.key("workspace-git-clone/1", name, url, registrationId, parentId);
        }

        void check(WorkspaceCreationStore store, boolean lock) {
            store.checkClone(tenant, actor, key(), digest(), details(), lock);
        }
    }

    private static Reservation reservation(Entry job) {
        var data = intent(job);
        var value = new Reservation(job.tenant(), job.actor(), WorkspaceCreationStore.workspaceName(text(data, "name")),
                safeUrl(text(data, "url")), text(data, "registrationId"), text(data, "parentId"));
        if (!value.receiptKey().equals(data.get("receiptKey"))) {
            throw conflict();
        }
        return value;
    }

    private static Map<?, ?> intent(Entry job) {
        return (Map<?, ?>) job.data().get("intent");
    }

    private static Map<?, ?> evidence(Entry job) {
        return (Map<?, ?>) job.data().get("evidence");
    }

    private static Map<String, Object> response(Entry job) {
        Map<String, Object> result = new HashMap<>(Map.of("jobId", job.operationId(), "state", job.state()));
        if ("succeeded".equals(job.state())) {
            if (!Boolean.TRUE.equals(evidence(job).get("published")) || !(job.data().get("result") instanceof Map<?, ?> published)
                    || !(evidence(job).get("proof") instanceof Map<?, ?> proof) || !"exited".equals(proof.get("kind"))
                    || !("workspace-" + text(intent(job), "receiptKey")).equals(published.get("workspaceId"))) {
                throw conflict();
            }
            result.put("workspaceId", published.get("workspaceId"));
            result.put("percent", 100);
        } else if (evidence(job).get("percent") instanceof Integer percent && percent >= 0 && percent < 100) {
            result.put("percent", percent);
        }
        return Map.copyOf(result);
    }

    private void authorize(String tenant, String actor) {
        if (StringUtils.isAnyBlank(tenant, actor) || !canCreate.test(tenant, actor)) {
            throw new ManagedAgentException(403, "clone_denied", "Workspace creation denied.");
        }
        if (!store.enabled()) {
            throw conflict();
        }
    }

    private static String safeUrl(String url) {
        var match = URL.matcher(url);
        if (!match.matches() || match.group(1).length() > 39
                || Set.of(".", "..", ".git").contains(match.group(2).toLowerCase(Locale.ROOT))) {
            throw invalid();
        }
        return url;
    }

    private static String text(Map<?, ?> request, String field) {
        if (request.get(field) instanceof String value) {
            return value;
        }
        throw invalid();
    }

    private static void inspect(Path root, String url, String expectedHead) {
        if (!Files.isDirectory(root.resolve(".git"), LinkOption.NOFOLLOW_LINKS)) {
            throw conflict();
        }
        String head = git(root, "rev-parse", "--verify", "HEAD^{commit}").stripTrailing();
        if (!head.matches("[0-9a-f]{40}|[0-9a-f]{64}") || !head.equals(expectedHead)
                || !git(root, "remote", "get-url", "--all", "origin").equals(url + "\n")
                || !git(root, "remote", "get-url", "--push", "--all", "origin").equals(url + "\n")
                || !git(root, "--no-optional-locks", "status", "--porcelain=v1", "--untracked-files=no",
                        "--ignore-submodules=none").isEmpty()) {
            throw conflict();
        }
        Set<Object> files = new HashSet<>();
        for (String entry : git(root, "ls-files", "-v", "-z", "--cached", "--others").split("\0")) {
            if (entry.isEmpty()) {
                continue;
            }
            // A clean status can hide skip-worktree and assume-unchanged entries.
            if (!entry.startsWith("H ") && !entry.startsWith("? ")) {
                throw conflict();
            }
            String path = entry.substring(2);
            if (!WorkspaceGitProtocol.path(path)) {
                throw conflict();
            }
            if (entry.startsWith("? ")) {
                continue;
            }
            // A case-insensitive checkout can collapse equal blobs and still report a clean status.
            try {
                Object key = Files.readAttributes(root.resolve(path), BasicFileAttributes.class, LinkOption.NOFOLLOW_LINKS).fileKey();
                if (key == null || !files.add(key)) {
                    throw conflict();
                }
            } catch (IOException error) {
                throw conflict();
            }
        }
    }

    private static String git(Path root, String... args) {
        var builder = new ProcessBuilder("/usr/bin/git", "--no-replace-objects", "-c", "core.hooksPath=/dev/null",
                "-c", "core.fsmonitor=false", "-c", "credential.helper=");
        builder.command().addAll(List.of(args));
        builder.directory(root.toFile()).redirectError(ProcessBuilder.Redirect.DISCARD);
        builder.environment().clear();
        builder.environment().putAll(Map.of("PATH", "/usr/bin:/bin", "HOME", "/dev/null", "GIT_CONFIG_NOSYSTEM", "1",
                "GIT_CONFIG_GLOBAL", "/dev/null", "GIT_TERMINAL_PROMPT", "0", "GIT_ALLOW_PROTOCOL", "",
                "GIT_DIR", root.resolve(".git").toString(), "GIT_WORK_TREE", root.toString(), "GIT_NO_LAZY_FETCH", "1"));
        int limit = 8 * 1024 * 1024;
        try {
            Process process = builder.start();
            try (var output = process.getInputStream()) {
                var read = new FutureTask<>(() -> output.readNBytes(limit + 1));
                Thread.ofVirtual().name("workspace-clone-inspect").start(read);
                byte[] bytes = read.get(10, TimeUnit.SECONDS);
                if (bytes.length <= limit && process.waitFor(1, TimeUnit.SECONDS) && process.exitValue() == 0) {
                    return StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(bytes)).toString();
                }
            } finally {
                process.destroyForcibly();
            }
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
        } catch (IOException | TimeoutException | ExecutionException error) {
            throw conflict();
        }
        throw conflict();
    }

    private static ManagedAgentException invalid() {
        return new ManagedAgentException(400, "invalid_request", "Invalid clone request.");
    }

    private static ManagedAgentException conflict() {
        return new ManagedAgentException(409, "clone_unavailable", "Clone unavailable.");
    }
}
