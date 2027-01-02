package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.workspace.LocalGitCloneSupervisor;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Map;
import java.util.function.IntConsumer;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class WorkspaceGitCloneChannelTest {
    @ParameterizedTest
    @CsvSource({"valid,succeeded", "unknown,blocked", "different,blocked", "missing,failed", "wrongVersion,failed"})
    void requiresSealedDomainAndMatchingCheckout(String scenario, String expected, @TempDir Path temp) throws Exception {
        var database = new WorkspaceCreationStoreTest().dataSource();
        var fixture = WorkspaceGitCloneTest.fixture(temp, database);
        var service = new WorkspaceGitClone(fixture.store(fixture.guard), fixture.guard, (tenant, actor) -> true);
        var supervisor = mock(LocalGitCloneSupervisor.class);
        when(supervisor.hostId()).thenReturn("host");
        when(supervisor.bootId()).thenReturn("boot");
        var channel = new WorkspaceGitCloneChannel(supervisor, "fixture");
        var journal = new WorkspaceGitJournal(fixture.jdbc, new DataSourceTransactionManager(database), channel::verify);
        String url = "https://github.com/example/project.git";
        String job = (String) service.handle("t", "a", Map.of("operation", "cloneStart", "requestId", "start",
                "name", "Project", "url", url), channel.ledger(journal)).get("jobId");
        when(supervisor.reserve(any())).thenAnswer(reserve -> {
            Path root = reserve.getArgument(0);
            assertThat(Files.isDirectory(root)).isTrue();
            var domain = mock(LocalGitCloneSupervisor.Domain.class);
            when(domain.id()).thenReturn("domain");
            when(domain.sealed()).thenReturn(!"unknown".equals(scenario));
            when(domain.dispatch(any(), any(), any())).thenAnswer(call -> {
                byte[] request = call.getArgument(0);
                assertThat(new String(request, StandardCharsets.UTF_8)).isEqualTo("""
                        {"gitClone":{"operation":"cloneStart","protocolVersion":1,"url":"%s"},"protocolVersion":1}""".formatted(url));
                IntConsumer progress = call.getArgument(1);
                progress.accept(75);
                progress.accept(100);
                String head = WorkspaceGitCloneTest.checkout(root, url);
                String field = "missing".equals(scenario) ? "" : ",\"head\":\"" + ("different".equals(scenario) ? "0".repeat(40) : head) + "\"";
                return """
                        {"protocolVersion":1,"ok":true,"result":{"qwenVersion":"%s","gitClone":{"protocolVersion":1,"operation":"cloneStart","data":{"v":1%s}}}}
                        """.formatted("wrongVersion".equals(scenario) ? "other" : "fixture", field).getBytes(StandardCharsets.UTF_8);
            });
            return domain;
        });
        channel.execute(service, journal, "t", "a", job);
        var entry = journal.get("t", "a", job);
        assertThat(entry.state()).isEqualTo(expected);
        assertThat(fixture.jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace", Integer.class))
                .isEqualTo("succeeded".equals(expected) ? 1 : 0);
        assertThat(((Map<?, ?>) entry.data().get("evidence")).get("percent")).isEqualTo(75);
    }
}
