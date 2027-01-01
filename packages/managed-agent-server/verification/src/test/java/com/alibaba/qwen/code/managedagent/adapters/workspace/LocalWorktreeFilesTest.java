package com.alibaba.qwen.code.managedagent.adapters.workspace;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyList;
import static org.mockito.Mockito.mockConstruction;
import static org.mockito.Mockito.mockStatic;
import static org.mockito.Mockito.when;

import com.alibaba.qwen.code.managedagent.contracts.workspace.ChildWorktreeOperations;
import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore.Plan;
import org.junit.jupiter.api.Test;

import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.atomic.AtomicInteger;

class LocalWorktreeFilesTest {
    private static final String HEAD = "a".repeat(40);
    private static final String NEXT = "b".repeat(40);
    private static final Path ROOT = Path.of("/tmp/p10-local-worktree-files");
    private static final Path COMMON = ROOT.resolve("common");
    private static final Path GIT_DIR = ROOT.resolve("gitdir");
    private static final String IDENTITY = "{\"gitdir\":\"" + GIT_DIR + "\"}";
    private static final Plan PLAN = new Plan("tenant", "workspace", 1, "storage", "project", "config", 1,
            ROOT.toString(), "root-identity", "repository", ".", COMMON.toString(), "common-identity", null,
            HEAD, "worktree-id", "wt", "wt", "main");

    private static LocalWorktreeFiles files() {
        return new LocalWorktreeFiles();
    }

    @Test
    void rejectsCheckoutIdentityThatDivergesFromPlanOrSavedIdentity() {
        try (var staticGit = mockStatic(SessionWorktreeGit.class);
                var construction = mockConstruction(ChildWorktreeGit.class, (git, context) -> {
                    when(git.requireSupportedVersion()).thenReturn("git version 2.40.0");
                    when(git.sessionOpen(any(), any())).thenReturn(
                            new ChildWorktreeOperations.Repository(ROOT.resolve("wt"), GIT_DIR, ROOT.resolve("other")));
                })) {
            staticGit.when(() -> SessionWorktreeGit.verify(PLAN, IDENTITY)).thenReturn(IDENTITY);
            staticGit.when(() -> SessionWorktreeGit.currentBranch(IDENTITY)).thenReturn("main");
            assertThat(files().deliveryHead(PLAN, IDENTITY, "git", Duration.ofSeconds(5))).isNull();
        }
        try (var staticGit = mockStatic(SessionWorktreeGit.class);
                var construction = mockConstruction(ChildWorktreeGit.class, (git, context) -> {
                    when(git.requireSupportedVersion()).thenReturn("git version 2.40.0");
                    when(git.sessionOpen(any(), any())).thenReturn(
                            new ChildWorktreeOperations.Repository(ROOT.resolve("wt"), ROOT.resolve("other-git"), COMMON));
                })) {
            staticGit.when(() -> SessionWorktreeGit.verify(PLAN, IDENTITY)).thenReturn(IDENTITY);
            staticGit.when(() -> SessionWorktreeGit.currentBranch(IDENTITY)).thenReturn("main");
            assertThat(files().deliveryHead(PLAN, IDENTITY, "git", Duration.ofSeconds(5))).isNull();
        }
    }

    @Test
    void rejectsBlobHeadAndHeadMovementDuringVerification() {
        assertThat(deliveryHead(args -> args.getFirst().equals("cat-file") ? "blob" : HEAD, "main"))
                .isNull();
        AtomicInteger revParse = new AtomicInteger();
        assertThat(deliveryHead(args -> {
            if (args.getFirst().equals("cat-file")) {
                return "commit";
            }
            return revParse.getAndIncrement() == 0 ? HEAD : NEXT;
        }, "main")).isNull();
        assertThat(deliveryHead(args -> args.getFirst().equals("cat-file") ? "commit" : HEAD, "main", "other"))
                .isNull();
    }

    @Test
    void acceptsACommitWhoseResolvedHeadAndBranchStayStable() {
        assertThat(deliveryHead(args -> args.getFirst().equals("cat-file") ? "commit" : HEAD, "main"))
                .isEqualTo(HEAD);
    }

    private static String deliveryHead(
            java.util.function.Function<List<String>, String> answers, String... branches) {
        try (var staticGit = mockStatic(SessionWorktreeGit.class);
                var construction = mockConstruction(ChildWorktreeGit.class, (git, context) -> {
                    when(git.requireSupportedVersion()).thenReturn("git version 2.40.0");
                    when(git.sessionOpen(any(), any())).thenReturn(
                            new ChildWorktreeOperations.Repository(ROOT.resolve("wt"), GIT_DIR, COMMON));
                    when(git.sessionCommand(any(), any(), anyList())).thenAnswer(invocation ->
                            answers.apply(invocation.getArgument(2)).getBytes(StandardCharsets.UTF_8));
                })) {
            staticGit.when(() -> SessionWorktreeGit.verify(PLAN, IDENTITY)).thenReturn(IDENTITY);
            AtomicInteger branch = new AtomicInteger();
            staticGit.when(() -> SessionWorktreeGit.currentBranch(IDENTITY)).thenAnswer(invocation ->
                    branches[Math.min(branch.getAndIncrement(), branches.length - 1)]);
            return files().deliveryHead(PLAN, IDENTITY, "git", Duration.ofSeconds(5));
        }
    }
}
