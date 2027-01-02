package com.alibaba.qwen.code.runtimebroker.provisioning.local;

import com.alibaba.qwen.code.managedagent.contracts.workspace.LocalGitSupervisor;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Nested;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.mockito.ArgumentCaptor;
import org.springframework.test.util.ReflectionTestUtils;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import java.util.function.Consumer;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.argThat;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.CALLS_REAL_METHODS;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.mockStatic;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

@Timeout(5)
class LinuxGitSupervisorTest {
    private final LinuxRuntimeCgroup group = mock(LinuxRuntimeCgroup.class);

    @Test
    void ordinaryDirectoryIsNotAnIsolationDomain(@TempDir Path temp) {
        assertThrows(IOException.class, () -> new LinuxGitSupervisor(temp, temp));
    }

    @Test
    void waitsForPopulationToClearAfterProcessExit() throws Exception {
        when(group.empty()).thenReturn(false, true);
        LinuxGitSupervisor.awaitEmpty(group, Duration.ofSeconds(2));
        verify(group, times(2)).empty();
    }

    @Test
    void refusesPersistentPopulation() throws Exception {
        when(group.empty()).thenReturn(false);
        assertThrows(IllegalStateException.class, () -> LinuxGitSupervisor.awaitEmpty(group, Duration.ofMillis(50)));
    }

    @Test
    void defaultReserveSwitchBranchFailsClosed() {
        var supervisor = mock(LocalGitSupervisor.class, CALLS_REAL_METHODS);
        assertThrows(IllegalStateException.class, () -> supervisor.reserveSwitchBranch(Path.of("/repo")));
    }

    @Test
    void neverRetriesAnUnverifiableGroup() throws Exception {
        var failure = new IOException("original cgroup changed");
        when(group.empty()).thenThrow(failure).thenReturn(true);
        assertSame(failure, assertThrows(IOException.class, () -> LinuxGitSupervisor.awaitEmpty(group, Duration.ofSeconds(2))));
        verify(group).empty();
    }

    @Nested
    @DisabledOnOs(OS.WINDOWS)
    class Dispatch {
        private Path root;
        private Path checkout;
        private Path unit;
        private String mount = "27 1 0:1 / /worker-image ro";

        @BeforeEach
        void setUp(@TempDir Path temp) throws IOException {
            root = temp.toRealPath();
            checkout = Files.createDirectory(root.resolve("repo"));
            Files.createDirectory(checkout.resolve(".git"));
            unit = Files.createDirectory(root.resolve("qwen-runtime-test"));
            when(group.resourceId()).thenReturn("test");
            when(group.onlyMember(anyLong())).thenReturn(true);
            when(group.empty()).thenReturn(true);
        }

        // Substitute the Linux deployment and enrollment, but use real pipes, process exit and directory removal.
        private void withWorker(String script, Consumer<LinuxGitSupervisor> test) throws IOException {
            var host = DurableLocalProcessRuntimeProvisionerTest.HOST;
            Path image = Path.of("/worker-image");
            var supervisor = mock(LinuxGitSupervisor.class, CALLS_REAL_METHODS);
            ReflectionTestUtils.setField(supervisor, "host", host);
            ReflectionTestUtils.setField(supervisor, "groups", root);
            ReflectionTestUtils.setField(supervisor, "image", image);
            ReflectionTestUtils.setField(supervisor, "imageMount", "27");
            when(group.prepare(any())).thenReturn(new ProcessBuilder("/bin/sh", "-c",
                    "read -r gate && [ \"$gate\" = start ] || exit 125; bytes=$(wc -c); " + script));
            try (var hosts = mockStatic(LocalRuntimeStore.HostIdentity.class);
                    var groups = mockStatic(LinuxRuntimeCgroup.class);
                    var files = mockStatic(Files.class, CALLS_REAL_METHODS)) {
                hosts.when(LocalRuntimeStore.HostIdentity::linux).thenReturn(host);
                groups.when(() -> LinuxRuntimeCgroup.create(eq(root), anyString())).thenReturn(group);
                files.when(() -> Files.readAllLines(Path.of("/proc/self/mountinfo")))
                        .thenReturn(List.of(mount + " - tmpfs tmpfs ro"));
                test.accept(supervisor);
            }
        }

        @Test
        void onlyCapabilitiesMayOmitTheCheckout() throws IOException {
            withWorker("printf ok", supervisor -> {
                assertThrows(IllegalStateException.class, () -> supervisor.read(null, new byte[0]));
                assertThrows(IllegalStateException.class, () -> supervisor.reserve(null));
                assertThrows(IllegalStateException.class, () -> supervisor.reserveSwitchBranch(null));
                assertEquals(2, supervisor.capabilities().length);
            });
            verify(group).prepare(argThat(builder -> builder.command().getLast().equals("--help")));
        }

        @Test
        void rejectsCheckoutAliasesAndGitFiles() throws IOException {
            Path alias = Files.createSymbolicLink(root.resolve("alias"), checkout);
            Path linked = Files.createDirectory(root.resolve("linked"));
            Files.writeString(linked.resolve(".git"), "gitdir: ../repo/.git");
            withWorker("exit 0", supervisor -> {
                assertThrows(IllegalStateException.class, () -> supervisor.reserve(alias));
                assertThrows(IllegalStateException.class, () -> supervisor.reserve(linked));
                assertThrows(IllegalStateException.class, () -> supervisor.reserveSwitchBranch(alias));
                assertThrows(IllegalStateException.class, () -> supervisor.reserveSwitchBranch(linked));
            });
        }

        @Test
        void switchBranchReadPlanRemainsStrictlyReadOnly() throws IOException {
            byte[] switchPlan = ("{\"protocolVersion\":1,\"operation\":\"probe\",\"root\":\"/checkout\","
                    + "\"cwdRelative\":\".\",\"allowedRoots\":[\"/checkout\"],"
                    + "\"gitPlan\":{\"protocolVersion\":1,\"phase\":\"prepare\","
                    + "\"input\":{\"operation\":\"switchBranch\",\"name\":\"topic\"}}}")
                    .getBytes(StandardCharsets.UTF_8);
            withWorker("printf ok", supervisor -> assertEquals(2, supervisor.read(checkout, switchPlan).length));
            var captor = ArgumentCaptor.forClass(ProcessBuilder.class);
            verify(group).prepare(captor.capture());
            List<String> command = captor.getValue().command();
            assertTrue(hasFlagTriple(command, "--ro-bind", checkout.toString(), "/checkout"));
            assertEquals(0, countFlag(command, "--bind"));
            assertEquals(2, countFlag(command, "--ro-bind"));
            assertTrue(command.contains("--unshare-net"));
            assertFalse(command.contains("--share-net"));
        }

        @Test
        void standardReserveKeepsCheckoutReadOnlyWithWritableGitDir() throws IOException {
            withWorker("printf ok", supervisor -> {
                try (var standard = supervisor.reserve(checkout)) {
                    assertEquals(2, standard.dispatch(new byte[1]).length);
                    assertTrue(standard.sealed());
                }
            });
            var captor = ArgumentCaptor.forClass(ProcessBuilder.class);
            verify(group).prepare(captor.capture());
            List<String> command = captor.getValue().command();
            assertTrue(hasFlagTriple(command, "--ro-bind", checkout.toString(), "/checkout"));
            assertTrue(hasFlagTriple(command, "--bind", checkout.resolve(".git").toString(), "/checkout/.git"));
            assertFalse(hasFlagTriple(command, "--bind", checkout.toString(), "/checkout"));
            assertEquals(1, countFlag(command, "--bind"));
            assertEquals(2, countFlag(command, "--ro-bind"));
            assertTrue(command.contains("--unshare-net"));
            assertFalse(command.contains("--share-net"));
        }

        @Test
        void switchBranchReserveMountsWritableCheckoutWithoutNetworkOrEgress() throws IOException {
            byte[] switchWrite = ("{\"protocolVersion\":1,\"operation\":\"probe\",\"nodeId\":\"local-files\","
                    + "\"root\":\"/checkout\",\"cwdRelative\":\".\",\"allowedRoots\":[\"/checkout\"],"
                    + "\"stateDirectory\":\"/tmp/state\",\"localRootIdentity\":{\"device\":\"1\",\"inode\":\"2\"},"
                    + "\"gitRefs\":{\"protocolVersion\":1,\"operation\":\"switchBranch\",\"name\":\"topic\","
                    + "\"expectedHead\":\"" + "a".repeat(40) + "\",\"refsVersion\":\"" + "b".repeat(64) + "\"}}")
                    .getBytes(StandardCharsets.UTF_8);
            withWorker("printf ok", supervisor -> {
                try (var switchDomain = supervisor.reserveSwitchBranch(checkout)) {
                    assertEquals(2, switchDomain.dispatch(switchWrite).length);
                    assertTrue(switchDomain.sealed());
                }
            });
            var captor = ArgumentCaptor.forClass(ProcessBuilder.class);
            verify(group).prepare(captor.capture());
            List<String> command = captor.getValue().command();
            assertTrue(hasFlagTriple(command, "--bind", checkout.toString(), "/checkout"));
            assertFalse(hasFlagTriple(command, "--ro-bind", checkout.toString(), "/checkout"));
            assertEquals(1, countFlag(command, "--bind"));
            assertEquals(1, countFlag(command, "--ro-bind"));
            assertTrue(command.contains("--unshare-net"));
            assertFalse(command.contains("--share-net"));
            assertFalse(command.contains("--dev-bind"));
            assertFalse(command.contains("--bind-try"));
            assertFalse(command.contains("--rbind"));
            assertFalse(command.contains("--ro-bind-try"));
            assertFalse(command.contains("--overlay"));
            assertFalse(command.contains("--tmp-overlay"));
            assertTrue(hasFlagPair(command, "--cap-drop", "ALL"));
            assertTrue(hasFlagTriple(command, "--ro-bind", "/worker-image", "/"));
            assertTrue(hasFlagPair(command, "--tmpfs", "/tmp"));
            int image = indexOfTriple(command, "--ro-bind", "/worker-image", "/");
            int bind = indexOfTriple(command, "--bind", checkout.toString(), "/checkout");
            assertTrue(image >= 0 && bind > image && command.indexOf("/usr/bin/node") > bind);
        }

        @ParameterizedTest
        @ValueSource(strings = {
                "{}",
                "not-json",
                "{\"gitPlan\":{\"protocolVersion\":1,\"phase\":\"prepare\",\"input\":{\"operation\":\"switchBranch\"}}}",
                "{\"gitRefs\":{\"protocolVersion\":1,\"operation\":\"createBranch\",\"name\":\"topic\"}}",
                "{\"gitRefs\":{\"protocolVersion\":1,\"operation\":\"fetch\"}}",
                "{\"gitIndex\":{\"protocolVersion\":1,\"operation\":\"stage\"}}",
                "{\"gitRefs\":{\"protocolVersion\":1,\"operation\":\"switchBranch\"},\"gitPlan\":{\"phase\":\"prepare\"}}",
                "{\"gitRefs\":{\"protocolVersion\":1,\"operation\":\"switchBranch\"},\"sessionFileScope\":{\"worktreeId\":\"wt\"}}",
                "{\"gitRefs\":{\"protocolVersion\":1,\"operation\":\"switchBranch\"},\"egressSocket\":\"/tmp/egress.sock\"}",
                "{\"root\":\"/etc\",\"gitRefs\":{\"protocolVersion\":1,\"operation\":\"switchBranch\"}}",
                "{\"gitRefs\":{\"operation\":\"createBranch\",\"operation\":\"switchBranch\"}}",
                "{\"gitRefs\":{\"operation\":\"switchBranch\"}}{\"gitPlan\":{}}",
                "{\"gitRefs\":{\"operation\":\"switchBranch\",\"remoteUrl\":\"https://example.com/repo.git\"}}",
                "{\"operation\":\"actual\",\"gitRefs\":{\"operation\":\"switchBranch\"}}",
                "{\"cwdRelative\":\"..\",\"gitRefs\":{\"operation\":\"switchBranch\"}}",
                "{\"allowedRoots\":[\"/\"],\"gitRefs\":{\"operation\":\"switchBranch\"}}",
                "{\"allowedRoots\":[\"/checkout\",\"/tmp\"],\"gitRefs\":{\"operation\":\"switchBranch\"}}"
        })
        void rejectsNonOfflineSwitchBranchPayloadsBeforeLaunch(String payload) throws IOException {
            withWorker("exit 0", supervisor -> {
                try (var domain = supervisor.reserveSwitchBranch(checkout)) {
                    assertThrows(IllegalStateException.class,
                            () -> domain.dispatch(payload.getBytes(StandardCharsets.UTF_8)));
                    assertFalse(domain.sealed());
                }
            });
            verify(group, never()).prepare(any());
        }

        private boolean hasFlagPair(List<String> command, String flag, String value) {
            for (int i = 0; i + 1 < command.size(); i++) {
                if (flag.equals(command.get(i)) && value.equals(command.get(i + 1))) {
                    return true;
                }
            }
            return false;
        }

        private boolean hasFlagTriple(List<String> command, String flag, String source, String target) {
            return indexOfTriple(command, flag, source, target) >= 0;
        }

        private int countFlag(List<String> command, String flag) {
            int count = 0;
            for (String argument : command) {
                if (flag.equals(argument)) {
                    count++;
                }
            }
            return count;
        }

        private int indexOfTriple(List<String> command, String flag, String source, String target) {
            for (int i = 0; i + 2 < command.size(); i++) {
                if (flag.equals(command.get(i)) && source.equals(command.get(i + 1))
                        && target.equals(command.get(i + 2))) {
                    return i;
                }
            }
            return -1;
        }

        @ParameterizedTest
        @ValueSource(strings = {"28 1 0:1 / /worker-image ro", "27 1 0:1 /sub /worker-image ro",
                "27 1 0:1 / /worker-image rw"})
        void rejectsChangedOrUnsuitableImageMountBeforeLaunch(String mountInfo) throws IOException {
            mount = mountInfo;
            withWorker("exit 0", supervisor -> {
                try (var domain = supervisor.reserve(checkout)) {
                    assertThrows(IllegalStateException.class, () -> domain.dispatch(new byte[1]));
                    assertFalse(domain.sealed());
                }
            });
            verify(group, never()).prepare(any());
        }

        @Test
        void oversizedRequestConsumesTheDomainWithoutStartingAWorker() throws IOException {
            withWorker("exit 0", supervisor -> {
                try (var domain = supervisor.reserve(checkout)) {
                    assertThrows(IllegalStateException.class, () -> domain.dispatch(new byte[65537]));
                    assertThrows(IllegalStateException.class, () -> domain.dispatch(new byte[1]));
                    assertFalse(domain.sealed());
                }
            });
            verify(group, never()).prepare(any());
        }

        @Test
        void acceptsBoundarySizesAndSealsOnlyOnce() throws IOException {
            withWorker("[ \"$bytes\" -eq 65536 ] && head -c 2097152 /dev/zero", supervisor -> {
                try (var domain = supervisor.reserve(checkout)) {
                    assertEquals(2097152, domain.dispatch(new byte[65536]).length);
                    assertTrue(domain.sealed());
                    assertTrue(Files.notExists(unit));
                    assertThrows(IllegalStateException.class, () -> domain.dispatch(new byte[0]));
                }
            });
            verify(group).prepare(any());
        }

        private void assertUnsealed(String script) throws IOException {
            withWorker(script, supervisor -> {
                var domain = supervisor.reserve(checkout);
                try (domain) {
                    assertThrows(IllegalStateException.class, () -> domain.dispatch(new byte[1]));
                }
                assertFalse(domain.sealed());
            });
            verify(group).killAndWait(Duration.ofSeconds(2));
            verify(group).removeEmpty();
        }

        @Test
        void rejectsOversizedResponse() throws IOException {
            assertUnsealed("head -c 2097153 /dev/zero");
        }

        @Test
        void rejectsReplyFromFailedWorker() throws IOException {
            assertUnsealed("printf ok; exit 1");
        }

        @Test
        void refusesToReleaseTheGateForMultipleMembers() throws IOException {
            when(group.onlyMember(anyLong())).thenReturn(false);
            assertUnsealed("exit 0");
            verify(group, never()).empty();
        }

        @Test
        void cleanupPreservesInterruptAndOriginalFailure() throws IOException {
            var failure = new IllegalStateException("enrollment failed");
            when(group.onlyMember(anyLong())).thenAnswer(call -> {
                Thread.currentThread().interrupt();
                throw failure;
            });
            doAnswer(call -> {
                assertFalse(Thread.currentThread().isInterrupted());
                throw new IOException("cleanup failed");
            }).when(group).killAndWait(any());
            doAnswer(call -> {
                assertFalse(Thread.currentThread().isInterrupted());
                return null;
            }).when(group).removeEmpty();
            withWorker("exit 0", supervisor -> {
                try {
                    try (var domain = supervisor.reserve(checkout)) {
                        assertSame(failure, assertThrows(IllegalStateException.class, () -> domain.dispatch(new byte[1])));
                        assertTrue(Thread.currentThread().isInterrupted());
                        assertFalse(domain.sealed());
                    }
                    assertTrue(Thread.currentThread().isInterrupted());
                } finally {
                    Thread.interrupted();
                }
            });
            verify(group).killAndWait(any());
            verify(group).removeEmpty();
        }

        @Test
        void missingDirectoryCannotProveSealing() throws IOException {
            Files.delete(unit);
            assertUnsealed("exit 0");
            verify(group).empty();
        }
    }
}
