package com.alibaba.qwen.code.managedagent;
import com.alibaba.qwen.code.managedagent.ManagedAgentServerIntegrationTest.FixtureHarness;
import com.alibaba.qwen.code.managedagent.OpenApiContract.Operation;
import com.alibaba.qwen.code.managedagent.api.ApiExceptionHandler;
import com.alibaba.qwen.code.managedagent.api.AuthenticatedTenantActor;
import com.alibaba.qwen.code.managedagent.api.RequestIdFilter;
import com.alibaba.qwen.code.managedagent.api.SshWorkspaceController;
import com.alibaba.qwen.code.managedagent.api.TenantContextArgumentResolver;
import com.alibaba.qwen.code.managedagent.api.TenantContextFilter;
import com.alibaba.qwen.code.managedagent.api.TerminalTicketController;
import com.alibaba.qwen.code.managedagent.api.TerminalTicketStore;
import com.alibaba.qwen.code.managedagent.api.UserShellController;
import com.alibaba.qwen.code.managedagent.api.WorkspaceDiscoveryController;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitCapabilities;
import com.alibaba.qwen.code.managedagent.model.ApiModels;
import com.alibaba.qwen.code.managedagent.model.ApiModels.CommandAdmission;
import com.alibaba.qwen.code.managedagent.model.ApiModels.CreateSessionRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.InputBlock;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicCommandOperation;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicContentPart;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicCwdOperation;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicEvent;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicItem;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicItemList;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicList;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicSession;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicTask;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicTaskEvent;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicTurn;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicWorkspace;
import com.alibaba.qwen.code.managedagent.model.ApiModels.SessionCapabilities;
import com.alibaba.qwen.code.managedagent.model.ApiModels.SessionEventRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.SessionResyncRequired;
import com.alibaba.qwen.code.managedagent.model.ApiModels.UpdateSessionRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellAdmission;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellCancelRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellCommandOperation;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellContentPart;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellCreateRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellCwdOperation;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellEvent;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellItem;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellLifecycleRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellListRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellOperationRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellPage;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellResyncRequired;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellSession;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellSessionCapabilities;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellSessionPr;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellSessionRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellStreamRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellSubmitRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellTask;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellTaskEvent;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellTaskEventQueryRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellTaskGetRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellTaskQueryRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellTranscript;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellTranscriptRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellTurn;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellWorkspace;
import com.alibaba.qwen.code.managedagent.model.SessionImportApiModels;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnSummary;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedTaskEventStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcSshWorkspaceStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationArtifactReader;
import com.alibaba.qwen.code.managedagent.repository.ManagedTaskEventStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedUserMessageStore;
import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore;
import com.alibaba.qwen.code.managedagent.workspace.SshWorkspaceService;
import com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceTerminalRelayService;
import com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceUserShellService;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerOperations;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.introspect.BeanPropertyDefinition;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.networknt.schema.Error;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.autoconfigure.web.servlet.MockMvcPrint;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Import;
import org.springframework.http.HttpMethod;
import org.springframework.http.MediaType;
import org.springframework.http.converter.json.MappingJackson2HttpMessageConverter;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.mock.web.MockHttpServletResponse;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.bind.annotation.RequestMethod;
import org.springframework.web.servlet.mvc.method.annotation.RequestMappingHandlerMapping;

import java.io.IOException;
import java.io.InputStream;
import java.io.UncheckedIOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;
import java.util.TreeSet;
import java.util.UUID;
import java.util.stream.Collectors;
import java.util.stream.StreamSupport;

import static java.util.Map.entry;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.fail;
import static org.awaitility.Awaitility.await;
import static org.mockito.ArgumentMatchers.anyList;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.delete;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.patch;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.put;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.request;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:managed-agent-contract;MODE=MySQL;"
                + "DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.driver-class-name=org.h2.Driver",
        "spring.datasource.username=sa",
        "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false",
        "qwen.managed-agent.automation.enabled=true",
        "qwen.managed-agent.session-store.enabled=true",
        "qwen.managed-agent.client-files.enabled=true",
        "qwen.managed-agent.dispatch.scan-delay=50ms",
        "qwen.managed-agent.events.poll-interval=10ms",
        "qwen.managed-agent.events.materialize-interval=10ms",
        "qwen.managed-agent.artifacts.projection-interval=86400000"
})
// SSE responses are still being written when MockMvc runs its result printer.
@AutoConfigureMockMvc(print = MockMvcPrint.NONE)
@Import(ManagedAgentServerIntegrationTest.FixtureConfiguration.class)
class ManagedAgentApiContractTest {
    private static final String KNOWN_GAPS = "openapi/contract-known-gaps.txt";
    private static final List<String> GAP_CATEGORIES = List.of("route",
            "record", "request", "response");
    private static final List<String> API_PREFIXES = List.of("/acp", "/v1/agent",
            "/api/agent/web-shell/v1");
    private static final String WEB_SHELL = "/api/agent/web-shell/v1";
    private static final String TENANT = TenantContextFilter.HEADER;
    private static final String IDEMPOTENCY_KEY = "Idempotency-Key";
    private static final String RESYNC = "agent.session.resync_required";
    private static final OpenApiContract CONTRACT = OpenApiContract.load();
    private static final Map<Class<?>, List<String>> RECORD_SCHEMAS =
            Map.<Class<?>, List<String>>ofEntries(
                    entry(com.alibaba.qwen.code.managedagent.model.SideQueryApiModels.PublicCreate.class, List.of("SideQueryCreateRequest")),
                    entry(com.alibaba.qwen.code.managedagent.model.SideQueryApiModels.PublicPrefix.class, List.of("SideQueryPrefix")),
                    entry(com.alibaba.qwen.code.managedagent.model.SideQueryApiModels.PublicQuery.class, List.of("SideQuery")),
                    entry(com.alibaba.qwen.code.managedagent.model.SideQueryApiModels.PublicContext.class, List.of("SideQueryContext")),
                    entry(com.alibaba.qwen.code.managedagent.model.SideQueryApiModels.PublicPage.class, List.of("SideQueryPage")),
                    entry(com.alibaba.qwen.code.managedagent.model.SideQueryApiModels.WebShellCreate.class, List.of("WebShellSideQueryCreateRequest")),
                    entry(com.alibaba.qwen.code.managedagent.model.SideQueryApiModels.WebShellQuery.class, List.of("WebShellSideQueryGetRequest")),
                    entry(com.alibaba.qwen.code.managedagent.model.SideQueryApiModels.WebShellList.class, List.of("WebShellSideQueryListRequest")),
                    entry(com.alibaba.qwen.code.managedagent.contracts.sidequery.ManagedSideQueryModels.Prefix.class, List.of("WebShellSideQueryPrefix")),
                    entry(com.alibaba.qwen.code.managedagent.contracts.sidequery.ManagedSideQueryModels.Query.class, List.of("WebShellSideQuery")),
                    entry(com.alibaba.qwen.code.managedagent.contracts.sidequery.ManagedSideQueryModels.Context.class, List.of("WebShellSideQueryContext")),
                    entry(com.alibaba.qwen.code.managedagent.contracts.sidequery.ManagedSideQueryModels.Page.class, List.of("WebShellSideQueryPage")),
                    entry(SessionImportApiModels.PublicCreateRequest.class, List.of("SessionImportCreateRequest")),
                    entry(SessionImportApiModels.PublicUploadUrlsRequest.class, List.of("SessionImportUploadUrlsRequest")),
                    entry(SessionImportApiModels.PublicStartPart.class, List.of("SessionImportStartPart")),
                    entry(SessionImportApiModels.PublicStartRequest.class, List.of("SessionImportStartRequest")),
                    entry(SessionImportApiModels.PublicUploadUrl.class, List.of("SessionImportUploadUrl")),
                    entry(SessionImportApiModels.PublicUploadPlan.class, List.of("SessionImportUploadPlan")),
                    entry(SessionImportApiModels.PublicProgress.class, List.of("SessionImportProgress")),
                    entry(SessionImportApiModels.PublicImport.class, List.of("SessionImport")),
                    entry(SessionImportApiModels.WebShellCreateRequest.class, List.of("WebShellSessionImportCreateRequest")),
                    entry(SessionImportApiModels.WebShellUploadUrlsRequest.class, List.of("WebShellSessionImportUploadUrlsRequest")),
                    entry(SessionImportApiModels.WebShellStartPart.class, List.of("WebShellSessionImportStartPart")),
                    entry(SessionImportApiModels.WebShellStartRequest.class, List.of("WebShellSessionImportStartRequest")),
                    entry(SessionImportApiModels.WebShellImportRequest.class, List.of("WebShellSessionImportRequest")),
                    entry(SessionImportApiModels.WebShellUploadUrl.class, List.of("WebShellSessionImportUploadUrl")),
                    entry(SessionImportApiModels.WebShellUploadPlan.class, List.of("WebShellSessionImportUploadPlan")),
                    entry(SessionImportApiModels.WebShellProgress.class, List.of("WebShellSessionImportProgress")),
                    entry(SessionImportApiModels.WebShellImport.class, List.of("WebShellSessionImport")),
                    entry(com.alibaba.qwen.code.managedagent.contracts.memory.MemoryModels.Store.class,
                            List.of("MemoryStore")),
                    entry(com.alibaba.qwen.code.managedagent.contracts.memory.MemoryModels.StoreList.class,
                            List.of("MemoryStoreList")),
                    entry(com.alibaba.qwen.code.managedagent.api.SessionWorktreeController.OptionsRequest.class, List.of("WebShellSessionWorktreeOptionsRequest")),
                    entry(com.alibaba.qwen.code.managedagent.api.SessionWorktreeController.QueryRequest.class, List.of("WebShellSessionWorktreeQueryRequest")),
                    entry(com.alibaba.qwen.code.managedagent.api.SessionWorktreeController.InspectRequest.class, List.of("WebShellSessionWorktreeInspectRequest")),
                    entry(com.alibaba.qwen.code.managedagent.api.SessionWorktreeController.CleanupRequest.class, List.of("WebShellSessionWorktreeCleanupRequest")),
                    entry(com.alibaba.qwen.code.managedagent.api.SessionWorktreeController.Page.class, List.of("WebShellSessionWorktreePage")),
                    entry(com.alibaba.qwen.code.managedagent.workspace.SessionWorktreeService.Options.class, List.of("WebShellSessionWorktreeOptions")),
                    entry(com.alibaba.qwen.code.managedagent.workspace.SessionWorktreeService.Inspection.class, List.of("WebShellSessionWorktreeInspection")),
                    entry(SessionWorktreeStore.Descriptor.class, List.of("WebShellSessionWorktree")),
                    entry(ApiModels.PublicSessionWorktree.class, List.of("SessionWorktree")),
                    entry(ManagedUserMessageStore.Receipt.class, List.of("UserMessageReceipt")),
                    entry(ApiModels.WebShellLifecycleOperation.class, List.of("WebShellLifecycleOperation")),
                    entry(ApiModels.WebShellExportRequest.class, List.of("WebShellExportRequest")),
                    entry(ApiModels.WebShellExportPage.class, List.of("WebShellExportPage")),
                    entry(ApiModels.AgentDefinitionRequest.class, List.of("AgentDefinitionRequest")),
                    entry(ApiModels.AgentDefinition.class, List.of("AgentDefinition")),
                    entry(ApiModels.PermissionResponse.class, List.of("ActionResponseRequest")),
                    entry(ApiModels.WebShellPermissionResponse.class, List.of("WebShellActionResponseRequest")),
                    entry(ApiModels.WebShellActionBatchRequest.class, List.of("WebShellActionBatchRequest")),
                    entry(ApiModels.WebShellActionBatchTarget.class, List.of("WebShellActionBatchTarget")),
                    entry(ApiModels.WebShellActionQueryRequest.class, List.of("WebShellActionQueryRequest")),
                    entry(ApiModels.WebShellActionGetRequest.class, List.of("WebShellActionGetRequest")),
                    entry(ApiModels.WebShellActionRespondRequest.class, List.of("WebShellActionRespondRequest")),
                    entry(ApiModels.PublicActionList.class, List.of("PublicActionList")),
                    entry(ApiModels.ArtifactAccess.class, List.of("ArtifactAccess")),
                    entry(ApiModels.ArtifactResponse.class, List.of("ArtifactResponse")),
                    entry(ApiModels.ToolResultResponse.class, List.of("ToolResultResponse")),
                    entry(ApiModels.WebShellToolDetails.class, List.of("WebShellToolDetails")),
                    entry(ApiModels.WebShellToolDetailsBatchEntry.class, List.of("WebShellToolDetailsBatchEntry")),
                    entry(ApiModels.WebShellToolDetailsBatchResponse.class, List.of("WebShellToolDetailsBatchResponse")),
                    entry(ApiModels.WebShellShellResult.class, List.of("WebShellShellResult")),
                    entry(ApiModels.WebShellArtifactQueryRequest.class, List.of("WebShellArtifactQueryRequest")),
                    entry(ApiModels.WebShellWorkspaceArtifactQueryRequest.class, List.of("WebShellWorkspaceArtifactQueryRequest")),
                    entry(ApiModels.WebShellArtifactRequest.class, List.of("WebShellArtifactRequest")),
                    entry(com.alibaba.qwen.code.managedagent.model.DeliverableApiModels.PublicDeliverableTurnAttribution.class,
                            List.of("PublicDeliverableTurnAttribution")),
                    entry(com.alibaba.qwen.code.managedagent.model.DeliverableApiModels.PublicDeliverableArtifact.class,
                            List.of("PublicDeliverableArtifact")),
                    entry(com.alibaba.qwen.code.managedagent.model.DeliverableApiModels.CreateDeliverableRequest.class,
                            List.of("CreateDeliverableRequest")),
                    entry(com.alibaba.qwen.code.managedagent.model.DeliverableApiModels.WebShellDeliverableQueryRequest.class,
                            List.of("WebShellDeliverableQueryRequest")),
                    entry(com.alibaba.qwen.code.managedagent.model.DeliverableApiModels.WebShellDeliverableGetRequest.class,
                            List.of("WebShellDeliverableGetRequest")),
                    entry(com.alibaba.qwen.code.managedagent.model.DeliverableApiModels.WebShellDeliverableCreateRequest.class,
                            List.of("WebShellDeliverableCreateRequest")),
                    entry(com.alibaba.qwen.code.managedagent.model.DeliverableApiModels.WebShellDeliverableDeleteRequest.class,
                            List.of("WebShellDeliverableDeleteRequest")),
                    entry(ApiModels.WebShellToolResultRequest.class, List.of("WebShellToolResultRequest")),
                    entry(ApiModels.WebShellToolDetailsBatchRequest.class, List.of("WebShellToolDetailsBatchRequest")),
                    entry(SshWorkspaceController.DirectoryRequest.class, List.of("WebShellWorkspaceDirectoryRequest")),
                    entry(WorkspaceDiscoveryController.DirectoryRequest.class, List.of("WebShellWorkspaceDirectoryQueryRequest")),
                    entry(com.alibaba.qwen.code.managedagent.api.WorkspaceOrderController.QueryRequest.class,
                            List.of("WebShellWorkspaceOrderQueryRequest")),
                    entry(com.alibaba.qwen.code.managedagent.api.WorkspaceOrderController.SetRequest.class,
                            List.of("WebShellWorkspaceOrderSetRequest")),
                    entry(com.alibaba.qwen.code.managedagent.api.WorkspaceOrderController.WorkspaceOrderResponse.class,
                            List.of("WebShellWorkspaceOrder")),
                    entry(com.alibaba.qwen.code.managedagent.api.WorkspaceFileController.QueryRequest.class,
                            List.of("WebShellWorkspaceFileQueryRequest")),
                    entry(com.alibaba.qwen.code.managedagent.api.WorkspaceFileController.ReadRequest.class,
                            List.of("WebShellWorkspaceFileReadRequest")),
                    entry(com.alibaba.qwen.code.managedagent.api.WorkspaceFileSaveController.SaveRequest.class,
                            List.of("WebShellWorkspaceFileSaveRequest")),
                    entry(com.alibaba.qwen.code.managedagent.api.WorkspaceFileController.UploadQueryRequest.class,
                            List.of("WebShellWorkspaceFileUploadQueryRequest")),
                    entry(com.alibaba.qwen.code.managedagent.persistence.WorkspaceFileStore.QueryResult.class,
                            List.of("WebShellWorkspaceFilePage")),
                    entry(com.alibaba.qwen.code.managedagent.persistence.WorkspaceFileStore.FileResult.class,
                            List.of("WebShellWorkspaceFileSnapshot")),
                    entry(com.alibaba.qwen.code.managedagent.persistence.WorkspaceFileStore.Entry.class,
                            List.of("WebShellWorkspaceFileEntry")),
                    entry(com.alibaba.qwen.code.managedagent.persistence.WorkspaceFileUploadStore.UploadResult.class,
                            List.of("WebShellWorkspaceFileUploadResult")),
                    entry(com.alibaba.qwen.code.managedagent.persistence.WorkspaceFileUploadStore.UploadStatus.class,
                            List.of("WebShellWorkspaceFileUploadStatus")),
                    entry(SshWorkspaceController.CreateRequest.class, List.of("WebShellWorkspaceRegisterRequest")),
                    entry(SshWorkspaceController.OperationRequest.class, List.of("WebShellWorkspaceOperationRequest")),
                    entry(SshWorkspaceService.NodeSummary.class, List.of("WebShellRuntimeNode")),
                    entry(SshWorkspaceService.NodePage.class, List.of("WebShellRuntimeNodePage")),
                    entry(SshWorkspaceService.Directory.class, List.of("WebShellWorkspaceDirectory")),
                    entry(JdbcSshWorkspaceStore.Operation.class, List.of("WebShellWorkspaceCreateOperation")),
                    entry(InputBlock.class, List.of("InputBlock")),
                    entry(CreateSessionRequest.class,
                            List.of("CreateSessionRequest")),
                    entry(SessionEventRequest.class,
                            List.of("SessionEventRequest")),
                    entry(ApiModels.PublicShellEnvironment.class, List.of("PublicShellEnvironment")),
                    entry(ApiModels.UpdateShellEnvironmentRequest.class, List.of("UpdateShellEnvironmentRequest")),
                    entry(ApiModels.PublicHostInstructions.class, List.of("PublicHostInstructions")),
                    entry(ApiModels.UpdateHostInstructionsRequest.class, List.of("UpdateHostInstructionsRequest")),
                    entry(ApiModels.PublicDisabledSkills.class, List.of("PublicDisabledSkills")),
                    entry(ApiModels.UpdateDisabledSkillsRequest.class, List.of("UpdateDisabledSkillsRequest")),
                    entry(UpdateSessionRequest.class,
                            List.of("UpdateSessionRequest")),
                    entry(ApiModels.CompressSessionRequest.class, List.of("CompressSessionRequest")),
                    entry(ApiModels.WebShellContextCompressionRequest.class, List.of("WebShellContextCompressionRequest")),
                    entry(ApiModels.PublicContextCompressionOperation.class, List.of("PublicContextCompressionOperation")),
                    entry(ApiModels.WebShellContextCompressionOperation.class, List.of("WebShellContextCompressionOperation")),
                    entry(PublicCwdOperation.class,
                            List.of("PublicCwdOperation")),
                    entry(WebShellCwdOperation.class,
                            List.of("WebShellCwdOperation")),
                    entry(CommandAdmission.class, List.of("CommandAdmission")),
                    entry(PublicTurn.class, List.of("PublicTurn")),
                    entry(PublicWorkspace.class, List.of("WorkspaceContext")),
                    entry(WebShellWorkspace.class,
                            List.of("WebShellWorkspaceContext")),
                    entry(PublicSession.class, List.of("PublicSession")),
                    entry(ApiModels.SessionRecovery.class, List.of("SessionRecovery")),
                    entry(ApiModels.SessionRecoveryActions.class, List.of("SessionRecoveryActions")),
                    entry(ApiModels.RecoveryRecheckRequest.class, List.of("RecoveryRecheckRequest")),
                    entry(ApiModels.WebShellRecoveryRecheckRequest.class, List.of("WebShellRecoveryRecheckRequest")),
                    entry(ApiModels.ConfirmExternalReattachRequest.class, List.of("ConfirmExternalReattachRequest")),
                    entry(ApiModels.WebShellConfirmExternalReattachRequest.class, List.of("WebShellConfirmExternalReattachRequest")),
                    entry(ApiModels.ExternalReattachResult.class, List.of("ExternalReattachResult")),
                    entry(PublicCommandOperation.class,
                            List.of("PublicCommandOperation")),
                    entry(ApiModels.PublicSessionCloseProof.class,
                            List.of("PublicSessionCloseProof")),
                    entry(SessionCapabilities.class,
                            List.of("SessionCapabilities")),
                    entry(PublicList.class, List.of("PublicSessionList",
                            "PublicEventList", "PublicTaskList",
                            "PublicTaskEventList", "PublicTurnList",
                            "PublicArtifactList", "PublicDeliverableArtifactList",
                            "PublicAutomationList",
                            "PublicAutomationRunList", "PublicChannelList",
                            "PublicChannelDeliveryList")),
                    entry(ApiModels.AutomationDefinitionRequest.class,
                            List.of("AutomationDefinitionRequest")),
                    entry(ApiModels.PublicAutomation.class,
                            List.of("PublicAutomation")),
                    entry(ApiModels.PublicAutomationGateStatus.class,
                            List.of("AutomationGateStatus")),
                    entry(ApiModels.PublicAutomationRun.class,
                            List.of("PublicAutomationRun")),
                    entry(ApiModels.PublicChannel.class,
                            List.of("PublicChannel")),
                    entry(ApiModels.PublicChannelRoute.class,
                            List.of("PublicChannelRoute")),
                    entry(ApiModels.PublicChannelDelivery.class,
                            List.of("PublicChannelDelivery")),
                    entry(ApiModels.PublicChannelDeliverySegment.class,
                            List.of("PublicChannelDeliverySegment")),
                    entry(PublicEvent.class, List.of("PublicEvent")),
                    entry(SessionResyncRequired.class,
                            List.of("SessionResyncRequired")),
                    entry(PublicContentPart.class,
                            List.of("PublicContentPart")),
                    entry(PublicItem.class, List.of("PublicItem")),
                    entry(PublicItemList.class, List.of("PublicItemList")),
                    entry(WebShellListRequest.class,
                            List.of("WebShellListRequest")),
                    entry(ApiModels.WebShellSessionSearchRequest.class,
                            List.of("WebShellSessionSearchRequest")),
                    entry(ApiModels.WebShellSessionSearchMatch.class,
                            List.of("WebShellSessionSearchMatch")),
                    entry(ApiModels.WebShellSessionSearchHit.class,
                            List.of("WebShellSessionSearchHit")),
                    entry(ApiModels.WebShellSessionSearchResponse.class,
                            List.of("WebShellSessionSearchResponse")),
                    entry(WebShellSessionRequest.class,
                            List.of("WebShellSessionRequest")),
                    entry(ApiModels.WebShellTerminalTicketRequest.class,
                            List.of("WebShellTerminalTicketRequest")),
                    entry(ApiModels.WebShellTerminalTicket.class,
                            List.of("WebShellTerminalTicket")),
                    entry(ApiModels.WebShellAcpTicket.class,
                            List.of("WebShellAcpTicket")),
                    entry(ApiModels.WebShellUserShellRequest.class,
                            List.of("WebShellUserShellRequest")),
                    entry(ApiModels.UserShellCommandResult.class,
                            List.of("UserShellCommandResult")),
                    entry(ApiModels.WebShellActivityQueryRequest.class,
                            List.of("WebShellActivityQueryRequest")),
                    entry(ApiModels.ManagedMcpServerPin.class,
                            List.of("ManagedMcpServerPin")),
                    entry(ApiModels.ManagedMcpManagementCommand.class,
                            List.of("ManagedMcpManagementCommand")),
                    entry(ApiModels.WebShellMcpManagementQuery.class,
                            List.of("WebShellMcpManagementQuery")),
                    entry(ApiModels.WebShellMcpManagementSubmit.class,
                            List.of("WebShellMcpManagementSubmit")),
                    entry(ApiModels.WebShellMcpManagementOperationQuery.class,
                            List.of("WebShellMcpManagementOperationQuery")),
                    entry(ApiModels.WebShellRenameRequest.class,
                            List.of("WebShellRenameRequest")),
                    entry(ApiModels.WebShellRenameResult.class,
                            List.of("WebShellRenameResult")),
                    entry(WebShellTranscriptRequest.class,
                            List.of("WebShellTranscriptRequest")),
                    entry(WebShellStreamRequest.class,
                            List.of("WebShellStreamRequest")),
                    entry(WebShellCreateRequest.class,
                            List.of("WebShellCreateRequest")),
                    entry(ApiModels.WebShellSessionOptionsRequest.class,
                            List.of("WebShellSessionOptionsRequest")),
                    entry(ApiModels.WebShellSessionOptions.class,
                            List.of("WebShellSessionOptions")),
                    entry(WebShellSubmitRequest.class,
                            List.of("WebShellSubmitRequest")),
                    entry(WebShellCancelRequest.class,
                            List.of("WebShellCancelRequest")),
                    entry(WebShellAdmission.class,
                            List.of("WebShellAdmission")),
                    entry(WebShellLifecycleRequest.class,
                            List.of("WebShellLifecycleRequest")),
                    entry(WebShellOperationRequest.class,
                            List.of("WebShellOperationRequest")),
                    entry(WebShellCommandOperation.class,
                            List.of("WebShellCommandOperation")),
                    entry(WebShellTurn.class, List.of("WebShellTurn")),
                    entry(WebShellSession.class, List.of("WebShellSession")),
                    entry(WebShellSessionPr.class, List.of("WebShellSessionPr")),
                    entry(ApiModels.WebShellModelContext.class,
                            List.of("WebShellModelContext")),
                    entry(ApiModels.WebShellModelOption.class, List.of("WebShellModelOption")),
                    entry(ApiModels.WebShellModelReasoning.class, List.of("WebShellModelReasoning")),
                    entry(ApiModels.WebShellModelSelection.class, List.of("WebShellModelSelection")),
                    entry(ApiModels.WebShellSessionApprovalRequest.class, List.of("WebShellSessionApprovalRequest")),
                    entry(ApiModels.WebShellSessionApproval.class, List.of("WebShellSessionApproval")),
                    entry(ApiModels.WebShellChangeApprovalRequest.class, List.of("WebShellChangeApprovalRequest")),
                    entry(ApiModels.WebShellApprovalChangeResult.class, List.of("WebShellApprovalChangeResult")),
                    entry(ApiModels.WebShellApprovalSelection.class, List.of("WebShellApprovalSelection")),
                    entry(ApiModels.WebShellSessionModelsRequest.class, List.of("WebShellSessionModelsRequest")),
                    entry(ApiModels.WebShellSessionModels.class, List.of("WebShellSessionModels")),
                    entry(ApiModels.WebShellSkill.class, List.of("WebShellSkill")),
                    entry(ApiModels.WebShellSessionSkills.class, List.of("WebShellSessionSkills")),
                    entry(ApiModels.WebShellChangeModelRequest.class, List.of("WebShellChangeModelRequest")),
                    entry(ApiModels.WebShellModelChangeResult.class, List.of("WebShellModelChangeResult")),
                    entry(WebShellSessionCapabilities.class,
                            List.of("WebShellSessionCapabilities")),
                    entry(ApiModels.WebShellTaskPage.class, List.of("WebShellTaskPage")),
                    entry(WebShellPage.class, List.of("WebShellSessionPage",
                            "WebShellTaskEventPage",
                            "WebShellActionPage", "WebShellArtifactPage",
                            "WebShellDeliverableArtifactPage")),
                    entry(PublicTask.class, List.of("PublicTask")),
                    entry(WebShellTask.class, List.of("WebShellTask")),
                    entry(PublicTaskEvent.class, List.of("PublicTaskEvent")),
                    entry(WebShellTaskEvent.class,
                            List.of("WebShellTaskEvent")),
                    entry(WebShellTaskQueryRequest.class,
                            List.of("WebShellTaskQueryRequest")),
                    entry(ApiModels.WebShellDiagnosticStatsRequest.class,
                            List.of("WebShellDiagnosticStatsRequest")),
                    entry(ApiModels.WebShellDiagnosticTraceRequest.class,
                            List.of("WebShellDiagnosticTraceRequest")),
                    entry(ApiModels.WebShellTurnTimingsQueryRequest.class,
                            List.of("WebShellTurnTimingsQueryRequest")),
                    entry(ApiModels.WebShellComponentTimingPhase.class,
                            List.of("WebShellComponentTimingPhase")),
                    entry(ApiModels.WebShellComponentTimingGroup.class,
                            List.of("WebShellComponentTimingGroup")),
                    entry(ApiModels.WebShellComponentTimingSlowCall.class,
                            List.of("WebShellComponentTimingSlowCall")),
                    entry(ApiModels.WebShellComponentTimingTurn.class,
                            List.of("WebShellComponentTimingTurn")),
                    entry(ApiModels.WebShellSessionComponentTimings.class,
                            List.of("WebShellSessionComponentTimings")),
                    entry(WebShellTaskGetRequest.class,
                            List.of("WebShellTaskGetRequest")),
                    entry(WebShellTaskEventQueryRequest.class,
                            List.of("WebShellTaskEventQueryRequest")),
                    entry(ApiModels.WebShellTaskCancelRequest.class,
                            List.of("WebShellTaskCancelRequest")),
                    entry(WebShellEvent.class, List.of("WebShellEvent")),
                    entry(WebShellResyncRequired.class,
                            List.of("WebShellResyncRequired")),
                    entry(WebShellContentPart.class,
                            List.of("WebShellContentPart")),
                    entry(WebShellItem.class, List.of("WebShellItem")),
                    entry(WebShellTranscript.class,
                            List.of("WebShellTranscript")));

    private final Set<String> exercised = new TreeSet<>();

    @Autowired
    private MockMvc mvc;

    @Autowired
    private ObjectMapper objectMapper;

    @Autowired
    private FixtureHarness harness;

    @Autowired
    @Qualifier("managedJdbcTemplate")
    private JdbcTemplate jdbc;

    @Autowired
    private ManagedAgentStore store;

    @Autowired
    private JdbcManagedSessionStore sessionStore;

    @Autowired
    private JdbcManagedTaskEventStore taskEvents;

    @Autowired
    private JdbcSshWorkspaceStore sshWorkspaces;

    @Autowired
    @Qualifier("requestMappingHandlerMapping")
    private RequestMappingHandlerMapping handlerMapping;

    @Autowired
    private ManagedAgentProperties properties;

    // The context has no publication data store, so the real reader answers
    // supported()=false; the mock keeps that default for every other probe
    // and only the admitted workspace-page exchange stubs it live.
    @MockitoBean
    private ToolPublicationArtifactReader artifactReader;

    private void exchangeApprovalOptions(Map<String, String> drift, String tenant) throws Exception {
        String request = "{\"agentId\":\"qwen-code\"}";
        exchange(drift, "queryWebShellSessionOptions", 401,
                post(WEB_SHELL + "/session-options/query").header(TENANT, tenant), request);
        String response = exchange(drift, "queryWebShellSessionOptions", 200,
                post(WEB_SHELL + "/session-options/query").header(TENANT, tenant).principal(actor(tenant)),
                request);
        assertThat(json(response).path("approvalMode").asText()).isEqualTo("yolo");
        assertThat(json(response).path("availableApprovalModes").size()).isEqualTo(3);
        assertThat(json(response).path("sessionImportSupported").isBoolean()).isTrue();
        assertThat(json(response).path("sessionImportSupported").asBoolean()).isFalse();
        exchange(drift, "queryWebShellSessionOptions", 400,
                post(WEB_SHELL + "/session-options/query").header(TENANT, tenant).principal(actor(tenant)), "{}");
        exchange(drift, "queryWebShellSessionOptions", 403,
                post(WEB_SHELL + "/session-options/query").header(TENANT, tenant).principal(actor("other")), request);
        exchange(drift, "queryWebShellSessionOptions", 404,
                post(WEB_SHELL + "/session-options/query").header(TENANT, tenant).principal(actor(tenant)),
                "{\"agentId\":\"unknown\"}");
    }

    @Test
    void migrationRefusalsDeclareTheActualErrorCodeAndRetryability() throws Exception {
        String tenant = UUID.randomUUID().toString();
        var actor = actor(tenant);
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, display_name,"
                + " workspace_generation, storage_id, config_ref, policy_ref, state)"
                + " VALUES (?, 'workspace', 'Workspace', 1, 'storage', 'config', 'policy', 'ACTIVE')", tenant);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                + " VALUES (?, 'workspace', ?, 'OPERATOR')", tenant, actor.actorId().getBytes(StandardCharsets.UTF_8));
        new JdbcRuntimeBindingRepository(jdbc.getDataSource(),
                new com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector("fixture", new byte[32]))
                .requestStorageFence(tenant, "storage", UUID.randomUUID().toString());
        assertThat(CONTRACT.node("/components/schemas/ErrorEnvelope/properties/error/properties/retryable/type").asText())
                .isEqualTo("boolean");
        assertThat(CONTRACT.node("/components/responses/Conflict/description").asText())
                .contains("workspace_unavailable", "retryable=false", "migration");
        Map<String, String> drift = new TreeMap<>();
        String publicBody = exchange(drift, "createSession", 409,
                post("/v1/agents/sessions").header(TENANT, tenant).principal(actor)
                        .header(IDEMPOTENCY_KEY, "fenced-public"),
                "{\"agent_id\":\"qwen-code\",\"input\":[],\"workspace\":{\"workspace_id\":\"workspace\"}}");
        String webBody = exchange(drift, "webShellCreateSession", 409,
                post(WEB_SHELL + "/sessions/create").header(TENANT, tenant).principal(actor),
                "{\"agentId\":\"qwen-code\",\"idempotencyKey\":\"fenced-web\",\"input\":[],\"workspace\":{\"workspaceId\":\"workspace\"}}");
        assertThat(drift).isEmpty();
        for (String body : List.of(publicBody, webBody)) {
            ObjectNode envelope = (ObjectNode) json(body);
            assertThat(envelope.at("/error/code").asText()).isEqualTo("workspace_unavailable");
            assertThat(envelope.at("/error/retryable").isBoolean()).isTrue();
            assertThat(envelope.at("/error/retryable").booleanValue()).isFalse();
            ((ObjectNode) envelope.required("error")).put("retryable", true);
            assertThat(CONTRACT.validate("/components/schemas/ErrorEnvelope", envelope)).isEmpty();
            ((ObjectNode) envelope.required("error"))
                    .putArray("availableApprovalModes")
                    .add("default")
                    .add("auto-edit");
            assertThat(CONTRACT.validate("/components/schemas/ErrorEnvelope", envelope)).isEmpty();
            ((ObjectNode) envelope.required("error"))
                    .putArray("availableApprovalModes")
                    .add("invalid");
            assertThat(CONTRACT.validate("/components/schemas/ErrorEnvelope", envelope)).isNotEmpty();
            ((ObjectNode) envelope.required("error")).remove("availableApprovalModes");
            ((ObjectNode) envelope.required("error")).putArray("reasons").add("manifest.workflows: unsupported");
            assertThat(CONTRACT.validate("/components/schemas/ErrorEnvelope", envelope)).isEmpty();
            ((ObjectNode) envelope.required("error")).put("retryable", "true");
            assertThat(CONTRACT.validate("/components/schemas/ErrorEnvelope", envelope)).isNotEmpty();
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE tenant_id = ?", Long.class, tenant))
                .isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation WHERE tenant_id = ?", Long.class, tenant))
                .isZero();
    }

    @Test
    void publicAutomationRunStateValidatesAsLegallyNull() throws Exception {
        ObjectNode run = (ObjectNode) json("""
                {"id":"arun_x","object":"agent.automation.run",
                 "automation_id":"asch_0123456789abcdef0123456789abcdef",
                 "session_id":"session-00000000000000000000000000000001",
                 "occurrence_key":"manual:k","trigger":"manual",
                 "outcome":"firing","reason":null,"definition_revision":1,
                 "state":null,"created_at":1,"updated_at":1}""");
        assertThat(CONTRACT.validate("/components/schemas/PublicAutomationRun", run))
                .isEmpty();
        run.put("state", "running");
        assertThat(CONTRACT.validate("/components/schemas/PublicAutomationRun", run))
                .isEmpty();
        run.put("state", "bogus");
        assertThat(CONTRACT.validate("/components/schemas/PublicAutomationRun", run))
                .isNotEmpty();
    }

    @Test
    void previewSummaryCacheSchemaFieldsBoundsAndCapabilityArePinned() {
        String preview = "/components/schemas/WebShellPrPreview";
        assertThat(CONTRACT.node(preview + "/properties/fromCache/type").asText())
                .isEqualTo("boolean");
        JsonNode cachedAt = CONTRACT.node(preview + "/properties/cachedAt");
        assertThat(cachedAt.path("type").asText()).isEqualTo("integer");
        assertThat(cachedAt.path("format").asText()).isEqualTo("int64");
        assertThat(cachedAt.path("minimum").isNumber()).isTrue();
        assertThat(cachedAt.path("minimum").asLong()).isEqualTo(1L);
        assertOptionalProperties(CONTRACT.node(preview), "fromCache", "cachedAt");

        String summaryRequest = "/components/schemas/WebShellPrPreviewRequest";
        assertThat(CONTRACT.node(summaryRequest + "/properties/summaryCacheMode/enum"))
                .isEqualTo(objectMapper.valueToTree(List.of("prefer", "refresh")));
        assertStringBounds(summaryRequest, "workspaceId", 128);
        assertStringBounds(summaryRequest, "cwdRelative", 1024);
        assertStringBounds(summaryRequest, "clientId", 256);
        assertOptionalProperties(CONTRACT.node(summaryRequest), "summaryCacheMode");

        String checksRequest = "/components/schemas/WebShellPrPreviewChecksRequest";
        assertStringBounds(checksRequest, "workspaceId", 128);
        assertStringBounds(checksRequest, "cwdRelative", 1024);
        assertStringBounds(checksRequest, "clientId", 256);
        assertStringBounds(checksRequest, "previewId", null);
        assertThat(CONTRACT.node(checksRequest + "/properties").has("summaryCacheMode"))
                .isFalse();

        String capabilities = "/components/schemas/WebShellWorkspacePage"
                + "/properties/capabilities";
        JsonNode cacheCapability = CONTRACT.node(
                capabilities + "/properties/githubPrPreviewCache");
        assertThat(cacheCapability.path("type").asText()).isEqualTo("integer");
        assertThat(cacheCapability.path("enum"))
                .isEqualTo(objectMapper.valueToTree(List.of(1)));
        assertOptionalProperties(CONTRACT.node(capabilities), "githubPrPreviewCache");
    }

    private void assertStringBounds(String schema, String property, Integer maxLength) {
        JsonNode node = CONTRACT.node(schema + "/properties/" + property);
        assertThat(node.path("minLength").asLong()).isEqualTo(1L);
        if (maxLength == null) {
            assertThat(node.path("maxLength").isMissingNode()).isTrue();
        } else {
            assertThat(node.path("maxLength").asLong()).isEqualTo(maxLength.longValue());
        }
    }

    private void assertOptionalProperties(JsonNode schema, String... properties) {
        for (String property : properties) {
            assertThat(schema.path("properties").has(property)).isTrue();
            for (JsonNode requiredName : schema.path("required")) {
                assertThat(requiredName.asText()).isNotEqualTo(property);
            }
        }
    }

    @Test
    void managedMcpSnapshotCountsOnlyLiveServersAgainstCapacity() {
        ObjectNode withRetainedRemoval = mcpManagementSnapshot(32, 1);
        assertThat(CONTRACT.validate(
                "/components/schemas/ManagedMcpManagementSnapshot",
                withRetainedRemoval)).isEmpty();

        // 16 enabled + 17 disabled = 33 live: exercises the disabled arm of
        // the live-only predicate, which a narrow "enabled"-only `contains`
        // enum would let through while the implementation rejects it.
        ObjectNode tooManyLive = mcpManagementSnapshot(33, 0);
        assertThat(CONTRACT.validate(
                "/components/schemas/ManagedMcpManagementSnapshot",
                tooManyLive)).isNotEmpty();

        assertThat(CONTRACT.validate(
                "/components/schemas/ManagedMcpManagementSnapshot",
                mcpManagementSnapshot(32, 64))).isEmpty();
        assertThat(CONTRACT.validate(
                "/components/schemas/ManagedMcpManagementSnapshot",
                mcpManagementSnapshot(32, 65))).isNotEmpty();
    }

    @Test
    void theCreateRequestRequiresACatchUpLimitOnlyWhenBounded() throws Exception {
        ObjectNode create = (ObjectNode) json("""
                {"session_id":"s","goal":"g","cron":"0 2 * * *",
                 "timezone":"UTC","prompt":"p","catch_up":"bounded"}""");
        assertThat(CONTRACT.validate(
                "/components/schemas/AutomationDefinitionCreateRequest",
                create)).isNotEmpty();
        create.put("catch_up_limit", 3);
        assertThat(CONTRACT.validate(
                "/components/schemas/AutomationDefinitionCreateRequest",
                create)).isEmpty();
    }

    @Test
    void tenantFilteredRoutesDeclareAndReturnTheActorScopeRefusal() throws Exception {
        Map<String, String> drift = new TreeMap<>();
        for (Operation operation : CONTRACT.operations()) {
            if (!operation.path().equals("/acp") && !operation.path().equals("/v1/agents")
                    && !operation.path().startsWith("/v1/agents/")
                    && !operation.path().startsWith(WEB_SHELL + "/")) {
                continue;
            }
            assertThat(operation.node().path("responses").path("403").path("$ref").asText())
                    .as("%s declares the tenant filter refusal", operation.operationId())
                    .isEqualTo("#/components/responses/Forbidden");
            if ("planned".equals(operation.status())) {
                continue;
            }
            String path = operation.path().replaceAll("\\{[^}]+}", "scope-probe");
            MockHttpServletRequestBuilder request = request(
                    HttpMethod.valueOf(operation.method()), path)
                    .header(TENANT, "contract-tenant").principal(actor("other-tenant"));
            exchange(drift, operation.operationId(), 403, request, null);
        }
        assertThat(drift)
                .as("Actor-scope drift is not deferrable; fix it instead of recording a gap in %s",
                        KNOWN_GAPS)
                .isEmpty();
    }

    @Test
    void everyMappedPublicRouteIsCoveredByTheSharedSurfacePredicate() {
        // A controller method added outside the predicate's prefixes would
        // silently skip both the tenant filter and the signature filter.
        Set<String> uncovered = new TreeSet<>();
        handlerMapping.getHandlerMethods().keySet().forEach(info -> {
            for (String pattern : info.getPatternValues()) {
                if (pattern.startsWith("/internal/")
                        || pattern.startsWith("/error")) {
                    continue;
                }
                if (!com.alibaba.qwen.code.managedagent.security.PublicSurface
                        .covers(pattern)) {
                    uncovered.add(pattern);
                }
            }
        });
        assertThat(uncovered)
                .as("every public route must satisfy PublicSurface.covers")
                .isEmpty();
    }

    @Test
    void theCreatorOnlyResponderContractNamesTheOwnerlessFallThrough() {
        // ManagedActionStore.admit answers through the create-command
        // actor recorded for a bound Session without an owner record, or
        // through the Workspace role arm, and admits a tenant caller on an
        // unbound Session with neither. The contract phrasing keeps both
        // halves: enumerate the responder operations structurally so a
        // reworded or newly added responder cannot escape the
        // qualification.
        Set<String> responderPaths = Set.of(
                "/v1/agents/sessions/{sessionId}/actions/{actionId}/responses",
                "/api/agent/web-shell/v1/actions/respond");
        int responders = 0;
        for (Operation operation : CONTRACT.operations()) {
            boolean responder = responderPaths.contains(operation.path());
            JsonNode node = operation.node();
            String description = node.path("description").asText();
            String forbidden = node.path("responses").path("403")
                    .path("description").asText();
            if (responder) {
                responders++;
                assertThat(description + "\n" + forbidden)
                        .as(operation.operationId())
                        .contains("no recorded creator and no recorded"
                                + " create command")
                        .contains("answers through the create-command"
                                + " actor recorded for it, or through the"
                                + " Workspace role arm");
            }
            // action_forbidden is documented only where requireOwner can
            // fire, and a 403 sibling description overrides the shared
            // Forbidden component, so it must name its other code.
            assertThat((description + forbidden).contains("action_forbidden"))
                    .as(operation.operationId()).isEqualTo(responder);
            if (!forbidden.isEmpty()) {
                assertThat(forbidden).as(operation.operationId())
                        .contains("actor_scope_mismatch");
            }
        }
        assertThat(responders).isEqualTo(2);
    }

    @Test
    void transcriptContractPromisesBoundedMessagesAndProjectedStreamHandoff() {
        String description = CONTRACT.operation("webShellTranscript").node()
                .path("description").asText();
        assertThat(description).contains("most recent limit current message Items");
        assertThat(description).contains("actual message projection coverage for SSE continuation");
    }

    @Test
    void userShellOutcomeSurvivesTranscriptMaterializationWithoutATurn() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String sessionId = json(mvc.perform(post(WEB_SHELL + "/sessions/create")
                .principal(actor(tenant)).header(TENANT, tenant).contentType(MediaType.APPLICATION_JSON)
                .content(objectMapper.writeValueAsString(Map.of(
                        "idempotencyKey", UUID.randomUUID().toString(), "agentId", "qwen-code", "input", List.of()))))
                .andExpect(status().isAccepted()).andReturn().getResponse().getContentAsString())
                .path("sessionId").asText();
        String executionId = "cmd-test-outcome";
        store.appendPublicEventIfAbsent(tenant, sessionId, null, "user_shell.completed",
                Map.of("id", executionId, "command", "printf marker", "output", "marker", "exitCode", 0),
                false, executionId);
        await().atMost(Duration.ofSeconds(5)).untilAsserted(() -> {
            JsonNode transcript = json(mvc.perform(post(WEB_SHELL + "/transcript/query")
                    .principal(actor(tenant)).header(TENANT, tenant).contentType(MediaType.APPLICATION_JSON)
                    .content("{\"sessionId\":\"%s\"}".formatted(sessionId)))
                    .andExpect(status().isOk()).andReturn().getResponse().getContentAsString());
            assertThat(transcript.path("items").size()).isEqualTo(1);
            JsonNode outcome = transcript.path("items").get(0);
            assertThat(outcome.path("itemId").asText()).isEqualTo(executionId);
            assertThat(outcome.path("turnId").asText()).isEmpty();
            assertThat(outcome.path("type").asText()).isEqualTo("user_shell");
            assertThat(outcome.path("attributes").path("output").asText()).isEqualTo("marker");
        });
    }

    @Test
    void contextCompactedOutcomeSurvivesTranscriptMaterializationWithoutATurn() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String sessionId = json(mvc.perform(post(WEB_SHELL + "/sessions/create")
                .principal(actor(tenant)).header(TENANT, tenant).contentType(MediaType.APPLICATION_JSON)
                .content(objectMapper.writeValueAsString(Map.of(
                        "idempotencyKey", UUID.randomUUID().toString(), "agentId", "qwen-code", "input", List.of()))))
                .andExpect(status().isAccepted()).andReturn().getResponse().getContentAsString())
                .path("sessionId").asText();
        store.appendPublicEventIfAbsent(tenant, sessionId, null, "context.compacted",
                Map.of("compactionRevision", 7L, "contextCompression", Map.of(
                        "phase", "done", "originalTokenCount", 200, "newTokenCount", 80,
                        "originalTokenCountIsEstimated", false, "newTokenCountIsEstimated", true)),
                false, "context.compacted:7");
        await().atMost(Duration.ofSeconds(5)).untilAsserted(() -> {
            JsonNode transcript = json(mvc.perform(post(WEB_SHELL + "/transcript/query")
                    .principal(actor(tenant)).header(TENANT, tenant).contentType(MediaType.APPLICATION_JSON)
                    .content("{\"sessionId\":\"%s\"}".formatted(sessionId)))
                    .andExpect(status().isOk()).andReturn().getResponse().getContentAsString());
            assertThat(transcript.path("items").size()).isEqualTo(1);
            JsonNode outcome = transcript.path("items").get(0);
            assertThat(outcome.path("itemId").asText()).isEqualTo("context_compaction_7");
            assertThat(outcome.path("turnId").asText()).isEmpty();
            assertThat(outcome.path("type").asText()).isEqualTo("context_compaction");
            assertThat(outcome.path("attributes").path("compactionRevision").asLong()).isEqualTo(7L);
            assertThat(outcome.path("attributes").path("contextCompression")
                    .path("newTokenCount").asInt()).isEqualTo(80);
        });
    }

    @Test
    void mappedRoutesMatchTheSpec() {
        Map<String, String> statuses = new TreeMap<>();
        for (Operation operation : CONTRACT.operations()) {
            statuses.put(operation.method() + " " + operation.path(),
                    operation.status());
        }
        Set<String> mapped = new TreeSet<>();
        handlerMapping.getHandlerMethods().keySet().forEach(info -> {
            for (String pattern : info.getPatternValues()) {
                if (API_PREFIXES.stream().anyMatch(pattern::startsWith)) {
                    for (RequestMethod method
                            : info.getMethodsCondition().getMethods()) {
                        mapped.add(method.name() + " " + pattern);
                    }
                }
            }
        });
        assertThat(mapped).isNotEmpty();
        Map<String, String> drift = new TreeMap<>();
        for (String route : mapped) {
            String status = statuses.get(route);
            if (status == null) {
                drift.put("route " + route + " is mapped but not in the spec",
                        "");
            } else if ("planned".equals(status)) {
                drift.put("route " + route + " is mapped but planned", "");
            }
        }
        statuses.forEach((route, status) -> {
            if (!"planned".equals(status) && !mapped.contains(route)) {
                drift.put("route " + route + " is " + status
                        + " but not mapped", "");
            }
        });
        assertKnownGaps(drift, "route");
    }

    @Test
    void recordsMatchTheirSchemas() {
        Map<String, String> drift = new TreeMap<>();
        Set<Class<?>> records = new LinkedHashSet<>(Arrays.asList(ApiModels.class.getDeclaredClasses()));
        records.addAll(RECORD_SCHEMAS.keySet());
        for (Class<?> type : records) {
            if (!type.isRecord()) {
                continue;
            }
            List<String> schemas = RECORD_SCHEMAS.get(type);
            if (schemas == null) {
                drift.put("record " + type.getSimpleName() + " has no schema",
                        "");
                continue;
            }
            Set<String> fields = jsonProperties(type);
            for (String schema : schemas) {
                Map<String, Boolean> planned =
                        CONTRACT.plannedByProperty(schema);
                // Only a property-less record (an empty request that rejects
                // unknown fields) may map to an empty schema; there the schema's
                // existence is all this loop can establish. Records with fields
                // are still pinned strictly: every field must be planned and no
                // planned property may be missing.
                if (fields.isEmpty()) {
                    assertThat(CONTRACT.hasSchema(schema)).as("schema %s", schema)
                            .isTrue();
                }
                String prefix = "record " + type.getSimpleName() + " -> "
                        + schema + ": ";
                planned.forEach((name, isPlanned) -> {
                    if (!isPlanned && !fields.contains(name)) {
                        drift.put(prefix + "missing " + name, "");
                    }
                });
                for (String field : fields) {
                    if (!planned.containsKey(field)) {
                        drift.put(prefix + "extra " + field, "");
                    }
                }
            }
        }
        assertKnownGaps(drift, "record");
    }

    @Test
    void archivedHistoryFiltersBeforePaginationAndBindsItsCursor() throws Exception {
        String tenant = UUID.randomUUID().toString();
        for (String state : List.of("ACTIVE", "ARCHIVED", "CLOSED", "ARCHIVED", "ACTIVE")) {
            String id = json(mvc.perform(post(WEB_SHELL + "/sessions/create").principal(actor(tenant)).header(TENANT, tenant)
                    .contentType(MediaType.APPLICATION_JSON).content(objectMapper.writeValueAsString(Map.of(
                            "idempotencyKey", UUID.randomUUID().toString(), "agentId", "qwen-code", "input", List.of()))))
                    .andExpect(status().isAccepted()).andReturn().getResponse().getContentAsString())
                    .path("sessionId").asText();
            legacyState(tenant, id);
            jdbc.update("UPDATE ma_session SET status = ? WHERE tenant_id = ? AND session_id = ?", state, tenant, id);
        }
        String firstBody = mvc.perform(post(WEB_SHELL + "/sessions/query").header(TENANT, tenant)
                .contentType(MediaType.APPLICATION_JSON).content("{\"archiveState\":\"archived\",\"limit\":1}"))
                .andExpect(status().isOk()).andReturn().getResponse().getContentAsString();
        JsonNode first = json(firstBody);
        assertThat(first.path("data")).hasSize(1);
        assertThat(first.at("/data/0/status").asText()).isEqualTo("archived");
        String cursor = first.path("nextCursor").asText();
        assertThat(cursor).isNotBlank();
        JsonNode next = json(mvc.perform(post(WEB_SHELL + "/sessions/query").header(TENANT, tenant)
                .contentType(MediaType.APPLICATION_JSON).content(objectMapper.writeValueAsString(Map.of(
                        "archiveState", "archived", "limit", 1, "cursor", cursor))))
                .andExpect(status().isOk()).andReturn().getResponse().getContentAsString());
        assertThat(next.path("data")).hasSize(1);
        assertThat(next.at("/data/0/sessionId").asText()).isNotEqualTo(first.at("/data/0/sessionId").asText());
        assertThat(next.path("nextCursor").isNull()).isTrue();
        mvc.perform(post(WEB_SHELL + "/sessions/query").header(TENANT, tenant)
                .contentType(MediaType.APPLICATION_JSON).content(objectMapper.writeValueAsString(Map.of(
                        "archiveState", "unarchived", "cursor", cursor))))
                .andExpect(status().isBadRequest());
        for (String filter : List.of("unarchived", "all")) {
            JsonNode page = json(mvc.perform(post(WEB_SHELL + "/sessions/query").header(TENANT, tenant)
                    .contentType(MediaType.APPLICATION_JSON).content(objectMapper.writeValueAsString(Map.of(
                            "archiveState", filter, "limit", 100))))
                    .andExpect(status().isOk()).andReturn().getResponse().getContentAsString());
            assertThat(page.path("data")).hasSize(filter.equals("all") ? 5 : 3);
        }
        JsonNode all = json(mvc.perform(post(WEB_SHELL + "/sessions/query").header(TENANT, tenant)
                .contentType(MediaType.APPLICATION_JSON).content("{\"limit\":1}"))
                .andExpect(status().isOk()).andReturn().getResponse().getContentAsString());
        String decoded = new String(java.util.Base64.getUrlDecoder().decode(all.path("nextCursor").asText()),
                StandardCharsets.UTF_8);
        String prefix = "v3:all:" + org.apache.commons.codec.digest.DigestUtils.sha256Hex("") + ":";
        assertThat(decoded).startsWith(prefix);
        mvc.perform(post(WEB_SHELL + "/sessions/query").header(TENANT, tenant)
                .contentType(MediaType.APPLICATION_JSON).content(objectMapper.writeValueAsString(
                        Map.of("cursor", all.path("nextCursor").asText()))))
                .andExpect(status().isOk());
        for (String oldPrefix : List.of("", "v2:all:")) {
            String legacy = java.util.Base64.getUrlEncoder().withoutPadding().encodeToString(
                    (oldPrefix + decoded.substring(prefix.length())).getBytes(StandardCharsets.UTF_8));
            mvc.perform(post(WEB_SHELL + "/sessions/query").header(TENANT, tenant)
                    .contentType(MediaType.APPLICATION_JSON).content(objectMapper.writeValueAsString(Map.of("cursor", legacy))))
                    .andExpect(status().isBadRequest());
            mvc.perform(get("/v1/agents/sessions").header(TENANT, tenant).param("cursor", legacy))
                    .andExpect(status().isBadRequest());
        }
        mvc.perform(post(WEB_SHELL + "/sessions/query").header(TENANT, tenant)
                .contentType(MediaType.APPLICATION_JSON).content("{\"archiveState\":\"bad\"}"))
                .andExpect(status().isBadRequest());
    }

    @Test
    void titleSearchIsLiteralAndBindsBothApisToTheirFilters() throws Exception {
        String tenant = UUID.randomUUID().toString();
        for (String title : List.of("Alpha_%", "Unrelated", "alpha_% next")) {
            String id = json(mvc.perform(post(WEB_SHELL + "/sessions/create").principal(actor(tenant)).header(TENANT, tenant)
                    .contentType(MediaType.APPLICATION_JSON).content(objectMapper.writeValueAsString(Map.of(
                            "idempotencyKey", UUID.randomUUID().toString(), "agentId", "qwen-code", "input", List.of()))))
                    .andExpect(status().isAccepted()).andReturn().getResponse().getContentAsString())
                    .path("sessionId").asText();
            legacyState(tenant, id);
            jdbc.update("UPDATE ma_session SET title = ?, status = ? WHERE tenant_id = ? AND session_id = ?",
                    title, title.equals("Alpha_%") ? "ARCHIVED" : "CLOSED", tenant, id);
        }
        JsonNode first = json(mvc.perform(get("/v1/agents/sessions").header(TENANT, tenant)
                .param("title_query", " ALPHA_% ").param("limit", "1"))
                .andExpect(status().isOk()).andReturn().getResponse().getContentAsString());
        assertThat(first.path("data")).hasSize(1);
        assertThat(first.path("has_more").asBoolean()).isTrue();
        String cursor = first.path("next_cursor").asText();
        JsonNode next = json(mvc.perform(get("/v1/agents/sessions").header(TENANT, tenant)
                .param("title_query", "ALPHA_%").param("limit", "1").param("cursor", cursor))
                .andExpect(status().isOk()).andReturn().getResponse().getContentAsString());
        assertThat(next.path("data")).hasSize(1);
        assertThat(next.at("/data/0/id").asText()).isNotEqualTo(first.at("/data/0/id").asText());
        assertThat(next.path("has_more").asBoolean()).isFalse();
        mvc.perform(get("/v1/agents/sessions").header(TENANT, tenant)
                .param("title_query", "Unrelated").param("cursor", cursor))
                .andExpect(status().isBadRequest());
        mvc.perform(get("/v1/agents/sessions").header(TENANT, tenant)
                .param("archive_state", "archived").param("title_query", "ALPHA_%").param("cursor", cursor))
                .andExpect(status().isBadRequest());
        for (String state : List.of("all", "unarchived", "archived")) {
            JsonNode web = json(mvc.perform(post(WEB_SHELL + "/sessions/query").header(TENANT, tenant)
                    .contentType(MediaType.APPLICATION_JSON).content(objectMapper.writeValueAsString(Map.of(
                            "titleQuery", "_%", "archiveState", state))))
                    .andExpect(status().isOk()).andReturn().getResponse().getContentAsString());
            JsonNode api = json(mvc.perform(get("/v1/agents/sessions").header(TENANT, tenant)
                    .param("title_query", "_%").param("archive_state", state))
                    .andExpect(status().isOk()).andReturn().getResponse().getContentAsString());
            assertThat(web.path("data")).hasSize(state.equals("all") ? 2 : 1);
            assertThat(api.path("data")).hasSize(state.equals("all") ? 2 : 1);
        }
        for (String query : List.of("\u00a0\ufeff _% \u00a0", "\u00a0\ufeff")) {
            int expected = query.contains("_%") ? 2 : 3;
            JsonNode web = json(mvc.perform(post(WEB_SHELL + "/sessions/query").header(TENANT, tenant)
                    .contentType(MediaType.APPLICATION_JSON).content(objectMapper.writeValueAsString(Map.of(
                            "titleQuery", query))))
                    .andExpect(status().isOk()).andReturn().getResponse().getContentAsString());
            JsonNode api = json(mvc.perform(get("/v1/agents/sessions").header(TENANT, tenant)
                    .param("title_query", query))
                    .andExpect(status().isOk()).andReturn().getResponse().getContentAsString());
            assertThat(web.path("data")).hasSize(expected);
            assertThat(api.path("data")).hasSize(expected);
        }
        JsonNode alias = json(mvc.perform(get("/v1/agents/sessions").header(TENANT, tenant)
                .param("archive_state", "unarchived").param("title_query", "_%"))
                .andExpect(status().isOk()).andReturn().getResponse().getContentAsString());
        assertThat(alias.path("data")).hasSize(1);
        mvc.perform(post(WEB_SHELL + "/sessions/query").header(TENANT, tenant)
                .contentType(MediaType.APPLICATION_JSON).content(objectMapper.writeValueAsString(Map.of(
                        "titleQuery", "other", "cursor", cursor))))
                .andExpect(status().isBadRequest());
        JsonNode other = json(mvc.perform(get("/v1/agents/sessions").header(TENANT, tenant.substring(0, 30) + "-other")
                .param("title_query", "_%"))
                .andExpect(status().isOk()).andReturn().getResponse().getContentAsString());
        assertThat(other.path("data")).isEmpty();
    }

    @Test
    void lifecycleCommandsEchoTraceIdentityAndExposeTheirOperation() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String id = json(mvc.perform(post(WEB_SHELL + "/sessions/create").principal(actor(tenant)).header(TENANT, tenant)
                .contentType(MediaType.APPLICATION_JSON).content(objectMapper.writeValueAsString(Map.of(
                        "idempotencyKey", UUID.randomUUID().toString(), "agentId", "qwen-code", "input", List.of()))))
                .andExpect(status().isAccepted()).andReturn().getResponse().getContentAsString()).path("sessionId").asText();
        legacyState(tenant, id);
        var response = mvc.perform(post(WEB_SHELL + "/sessions/close").header(TENANT, tenant)
                .contentType(MediaType.APPLICATION_JSON).content(objectMapper.writeValueAsString(Map.of(
                        "sessionId", id, "idempotencyKey", "close-ui", "requestId", "ui-trace"))))
                .andExpect(status().isAccepted()).andReturn().getResponse();
        assertThat(response.getHeader(RequestIdFilter.HEADER)).isEqualTo("ui-trace");
        assertThat(json(response.getContentAsString()).path("operationId").asText()).isNotBlank();
        var replay = mvc.perform(post(WEB_SHELL + "/sessions/close").header(TENANT, tenant)
                .contentType(MediaType.APPLICATION_JSON).content(objectMapper.writeValueAsString(Map.of(
                        "sessionId", id, "idempotencyKey", "close-ui", "requestId", "retry-trace"))))
                .andExpect(status().isAccepted()).andReturn().getResponse();
        assertThat(replay.getHeader(RequestIdFilter.HEADER)).isEqualTo("retry-trace");
        assertThat(json(replay.getContentAsString()).path("operationId").asText())
                .isEqualTo(json(response.getContentAsString()).path("operationId").asText());
        assertThat(json(replay.getContentAsString()).path("replayed").asBoolean()).isTrue();
        await().atMost(Duration.ofSeconds(5)).untilAsserted(() -> {
            JsonNode session = json(mvc.perform(post(WEB_SHELL + "/sessions/get").header(TENANT, tenant)
                    .contentType(MediaType.APPLICATION_JSON).content(objectMapper.writeValueAsString(Map.of("sessionId", id))))
                    .andExpect(status().isOk()).andReturn().getResponse().getContentAsString());
            assertThat(session.path("status").asText()).isEqualTo("closed");
            assertThat(session.hasNonNull("lifecycleOperation")).isFalse();
        });
    }

    @Test
    void routesAnswerWithTheirSchemas() throws Exception {
        Map<String, String> drift = new TreeMap<>();
        String tenant = UUID.randomUUID().toString();
        String otherTenant = UUID.randomUUID().toString();

        String sessionId = json(exchange(drift, "createSession", 202,
                post("/v1/agents/sessions").principal(actor(tenant)).header(TENANT, tenant)
                        .header(IDEMPOTENCY_KEY, "contract-create"),
                """
                {"agent_id":"qwen-code","metadata":{"title":"contract"},
                 "input":[{"type":"input_text","text":"hello"}]}
                """)).get("id").asText();
        legacyState(tenant, sessionId);
        exchange(drift, "retryInitialWorkspaceRuntime", 409,
                post("/v1/agents/sessions/{id}/runtime/retry", sessionId).header(TENANT, tenant).principal(actor(tenant)),
                null);
        exchange(drift, "getSessionEnvironment", 200,
                get("/v1/agents/sessions/{id}/environment", sessionId).header(TENANT, tenant), null);
        exchange(drift, "replaceSessionEnvironment", 409,
                put("/v1/agents/sessions/{id}/environment", sessionId).header(TENANT, tenant).principal(actor(tenant))
                        .header(IDEMPOTENCY_KEY, "contract-environment"),
                "{\"expected_revision\":0,\"environment\":{\"PROJECT_ID\":\"alpha\"}}");
        exchange(drift, "getSessionInstructions", 200,
                get("/v1/agents/sessions/{id}/instructions", sessionId).header(TENANT, tenant), null);
        exchange(drift, "replaceSessionInstructions", 409,
                put("/v1/agents/sessions/{id}/instructions", sessionId).header(TENANT, tenant).principal(actor(tenant))
                        .header(IDEMPOTENCY_KEY, "contract-instructions"),
                "{\"expected_revision\":0,\"additional_instructions\":\"Page: Alpha.\"}");
        // An omitted text must not clear the stored one, and null is never a text.
        for (String refused : List.of("", ",\"additional_instructions\":null")) {
            exchange(drift, "replaceSessionInstructions", 400,
                    put("/v1/agents/sessions/{id}/instructions", sessionId).header(TENANT, tenant)
                            .principal(actor(tenant)).header(IDEMPOTENCY_KEY, "contract-instructions-refused"),
                    "{\"expected_revision\":0" + refused + "}");
        }
        for (String refused : List.of(
                "\"agent.session.input.message\",\"input\":[{\"type\":\"input_text\",\"text\":\"hi\"}],"
                        + "\"additional_instructions\":null",
                "\"agent.session.cancel\",\"turn_id\":\"turn\",\"additional_instructions\":\"\"")) {
            exchange(drift, "postSessionEvent", 400,
                    post("/v1/agents/sessions/{id}/events", sessionId).header(TENANT, tenant).principal(actor(tenant))
                            .header(IDEMPOTENCY_KEY, "contract-event-instructions"),
                    "{\"type\":" + refused + "}");
        }
        exchange(drift, "getSessionDisabledSkills", 200,
                get("/v1/agents/sessions/{id}/disabled-skills", sessionId).header(TENANT, tenant), null);
        exchange(drift, "replaceSessionDisabledSkills", 409,
                put("/v1/agents/sessions/{id}/disabled-skills", sessionId).header(TENANT, tenant)
                        .principal(actor(tenant)).header(IDEMPOTENCY_KEY, "contract-disabled-skills"),
                "{\"expected_revision\":0,\"disabled_skills\":[\"export\"]}");
        for (String refused : List.of("", ",\"disabled_skills\":null")) {
            exchange(drift, "replaceSessionDisabledSkills", 400,
                    put("/v1/agents/sessions/{id}/disabled-skills", sessionId).header(TENANT, tenant)
                            .principal(actor(tenant)).header(IDEMPOTENCY_KEY, "contract-disabled-skills-refused"),
                    "{\"expected_revision\":0" + refused + "}");
        }
        for (String refused : List.of(
                "\"agent.session.input.message\",\"input\":[{\"type\":\"input_text\",\"text\":\"hi\"}],"
                        + "\"disabled_skills\":null",
                "\"agent.session.cancel\",\"turn_id\":\"turn\",\"disabled_skills\":[]")) {
            exchange(drift, "postSessionEvent", 400,
                    post("/v1/agents/sessions/{id}/events", sessionId).header(TENANT, tenant).principal(actor(tenant))
                            .header(IDEMPOTENCY_KEY, "contract-event-disabled-skills"),
                    "{\"type\":" + refused + "}");
        }
        exchange(drift, "getSessionRecovery", 200,
                get("/v1/agents/sessions/{id}/recovery", sessionId).header(TENANT, tenant), null);
        exchange(drift, "queryWebShellSessionRecovery", 200,
                post(WEB_SHELL + "/session-recovery/query").header(TENANT, tenant),
                "{\"sessionId\":\"" + sessionId + "\"}");
        exchange(drift, "recheckSessionRecovery", 409,
                post("/v1/agents/sessions/{id}/recovery/recheck", sessionId).header(TENANT, tenant),
                "{\"turnId\":\"turn_stale\"}");
        exchange(drift, "recheckWebShellSessionRecovery", 409,
                post(WEB_SHELL + "/session-recovery/recheck").header(TENANT, tenant),
                "{\"sessionId\":\"" + sessionId + "\",\"turnId\":\"turn_stale\"}");
        exchange(drift, "confirmExternalSessionReattach", 409,
                post("/v1/agents/sessions/{id}/recovery/confirm-reattach", sessionId)
                        .header(TENANT, tenant).header("Idempotency-Key", "contract-confirm-reattach-1"),
                "{\"reason\":\"contract probe\"}");
        exchange(drift, "confirmWebShellExternalSessionReattach", 409,
                post(WEB_SHELL + "/session-recovery/confirm-reattach").header(TENANT, tenant),
                "{\"sessionId\":\"" + sessionId
                        + "\",\"idempotencyKey\":\"contract-ws-confirm-reattach-1\",\"reason\":\"contract probe\"}");
        JsonNode createdDeliverable = objectMapper.readTree(exchange(drift, "createDeliverable", 200,
                post("/v1/agents/sessions/{id}/deliverables", sessionId).header(TENANT, tenant),
                "{\"title\":\"Contract Deliverable\",\"storage\":\"external_url\","
                        + "\"url\":\"https://example.com/contract-report\"}"));
        String deliverableId = createdDeliverable.path("id").asText();
        exchange(drift, "listDeliverables", 200,
                get("/v1/agents/sessions/{id}/deliverables", sessionId).header(TENANT, tenant), null);
        exchange(drift, "getDeliverable", 200,
                get("/v1/agents/sessions/{id}/deliverables/{deliverableId}",
                        sessionId, deliverableId).header(TENANT, tenant), null);
        exchange(drift, "getDeliverableContent", 404,
                get("/v1/agents/sessions/{id}/deliverables/{deliverableId}/content",
                        sessionId, deliverableId).header(TENANT, tenant), null);
        exchange(drift, "queryWebShellDeliverables", 200,
                post(WEB_SHELL + "/deliverables/query").header(TENANT, tenant),
                "{\"sessionId\":\"" + sessionId + "\"}");
        exchange(drift, "getWebShellDeliverable", 200,
                post(WEB_SHELL + "/deliverables/get").header(TENANT, tenant),
                "{\"sessionId\":\"" + sessionId + "\",\"deliverableId\":\"" + deliverableId + "\"}");
        JsonNode webDeliverable = objectMapper.readTree(exchange(drift, "createWebShellDeliverable", 200,
                post(WEB_SHELL + "/deliverables/create").header(TENANT, tenant),
                "{\"sessionId\":\"" + sessionId + "\",\"title\":\"WebShell Deliverable\","
                        + "\"storage\":\"workspace\",\"workspacePath\":\"reports/summary.md\"}"));
        String webDeliverableId = webDeliverable.path("id").asText();
        exchange(drift, "deleteDeliverable", 200,
                delete("/v1/agents/sessions/{id}/deliverables/{deliverableId}",
                        sessionId, deliverableId).header(TENANT, tenant), null);
        exchange(drift, "deleteWebShellDeliverable", 200,
                post(WEB_SHELL + "/deliverables/delete").header(TENANT, tenant),
                "{\"sessionId\":\"" + sessionId + "\",\"deliverableId\":\"" + webDeliverableId + "\"}");
        exchange(drift, "listArtifacts", 401,
                get("/v1/agents/sessions/%s/artifacts".formatted(sessionId))
                        .header(TENANT, tenant), null);
        exchange(drift, "getArtifactContent", 401,
                get("/v1/agents/sessions/%s/artifacts/artifact_missing/content".formatted(sessionId))
                        .header(TENANT, tenant), null);
        exchange(drift, "getWebShellToolDetails", 401,
                post("/api/agent/web-shell/v1/tool-details/get").header(TENANT, tenant),
                "{\"sessionId\":\"%s\",\"itemId\":\"item_missing\"}".formatted(sessionId));
        exchange(drift, "batchGetWebShellToolDetails", 401,
                post("/api/agent/web-shell/v1/tool-details/batch-get").header(TENANT, tenant),
                "{\"sessionId\":\"%s\",\"itemIds\":[\"item_missing\"]}".formatted(sessionId));
        exchange(drift, "getWebShellToolResult", 401,
                post("/api/agent/web-shell/v1/tool-results/get").header(TENANT, tenant),
                "{\"sessionId\":\"%s\",\"itemId\":\"item_missing\"}".formatted(sessionId));
        exchange(drift, "getWebShellArtifact", 401,
                post("/api/agent/web-shell/v1/artifacts/get").header(TENANT, tenant),
                "{\"sessionId\":\"%s\",\"artifactId\":\"artifact_missing\"}".formatted(sessionId));
        exchange(drift, "queryWebShellArtifacts", 401,
                post("/api/agent/web-shell/v1/artifacts/query").header(TENANT, tenant),
                "{\"sessionId\":\"%s\"}".formatted(sessionId));
        exchange(drift, "queryWebShellWorkspaceArtifacts", 401,
                post("/api/agent/web-shell/v1/workspaces/artifacts/query").header(TENANT, tenant),
                "{\"workspaceId\":\"workspace_missing\"}");
        // The admitted page: one seeded projection row so the 200 body is
        // schema-validated down to ArtifactResponse.access, not just the
        // envelope. The reader mock stands in for the publication data
        // store this context does not provision.
        String artifactWorkspace = "workspace-artifacts";
        String artifactSession = "session-contract-artifact";
        String resultId = "result-contract-artifact";
        String artifactId = "artifact_" + DigestUtils.sha256Hex("contract-artifact");
        String actorKey = new com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceActor(
                tenant, "actor-a").getActorId();
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, display_name,"
                + " workspace_generation, storage_id, config_ref, policy_ref, state)"
                + " VALUES (?, ?, 'Artifacts', 1, 'storage-artifacts', 'config', 'policy', 'ACTIVE')",
                tenant, artifactWorkspace);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                + " VALUES (?, ?, ?, 'READER')", tenant, artifactWorkspace,
                "actor-a".getBytes(StandardCharsets.UTF_8));
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status,"
                + " gmt_create, gmt_modified, workspace_id, workspace_generation, workspace_storage_id,"
                + " cwd_relative, context_config_ref, context_revision, workspace_config_ref,"
                + " workspace_policy_ref, creator_actor_key, owner_actor_key, owner_only, session_kind)"
                + " VALUES (?, ?, 'qwen-code', 'ACTIVE', 1, 1, ?, 1, 'storage-artifacts', '.', 'config', 1,"
                + " 'config', 'policy', ?, NULL, 0, 'PUBLIC')",
                tenant, artifactSession, artifactWorkspace, actorKey);
        ObjectNode source = objectMapper.createObjectNode()
                .put("id", resultId)
                .put("tenantId", tenant)
                .put("workspaceId", artifactWorkspace)
                .put("sessionId", artifactSession)
                .put("executionCallId", "exec-contract")
                .put("journalRevision", 1)
                .put("receiptSequence", 1)
                .put("sourceDigest", DigestUtils.sha256Hex("contract-source"));
        source.set("outcomeRef", objectMapper.createObjectNode());
        source.set("resultRef", objectMapper.createObjectNode());
        source.set("resources", objectMapper.createArrayNode());
        jdbc.update("INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, operation_id,"
                + " operation_kind, tenant_id, session_id, workspace_id, target_kind, target_id,"
                + " request_digest, request_json, state, phase, gmt_create, gmt_modified)"
                + " VALUES (?, 'SESSION', ?, ?, 'TOOL_RESULT_PROJECTION', ?, ?, ?, 'TOOL_RESULT', ?, ?, ?, 'READY',"
                + " 'COMPLETED', 1, 1)",
                com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs.operationRef(
                        "TOOL_RESULT_PROJECTION", tenant, "SESSION", artifactSession, "exec-contract", resultId),
                artifactSession,
                resultId.getBytes(StandardCharsets.UTF_8), tenant,
                artifactSession,
                artifactWorkspace,
                resultId.getBytes(StandardCharsets.UTF_8), "contract-digest", source.toString());
        ObjectNode descriptor = objectMapper.createObjectNode()
                .put("object", "agent.artifact")
                .put("id", artifactId)
                .put("session_id", artifactSession)
                .put("result_id", resultId)
                .put("revision", DigestUtils.sha256Hex("contract-revision"))
                .put("stream_role", "stdout")
                .put("byte_length", 5)
                .put("sha256", DigestUtils.sha256Hex("contract-bytes"))
                .put("media_type", "text/plain")
                .put("created_at", 1);
        jdbc.update("INSERT INTO ma_artifact (artifact_id, result_id, scope_ref, descriptor_json,"
                + " publication_id, binding_json, manifest_ref_json, stream_id, creation_sequence)"
                + " VALUES (?, ?, ?, ?, ?, '{}', '{}', ?, 1)",
                artifactId.getBytes(StandardCharsets.UTF_8), resultId.getBytes(StandardCharsets.UTF_8),
                com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs.ref(
                        com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs.PUBLICATION_SCOPE_REF_BYTES,
                        tenant, artifactSession),
                descriptor.toString(), "publication-contract".getBytes(StandardCharsets.UTF_8),
                "stdout".getBytes(StandardCharsets.UTF_8));
        boolean artifactsWereEnabled = properties.getArtifacts().isEnabled();
        properties.getArtifacts().setEnabled(true);
        when(artifactReader.supported()).thenReturn(true);
        when(artifactReader.availability(anyList())).thenReturn(Map.of(artifactId, true));
        try {
            String admitted = exchange(drift, "queryWebShellWorkspaceArtifacts", 200,
                    post(WEB_SHELL + "/workspaces/artifacts/query").header(TENANT, tenant)
                            .principal(actor(tenant)),
                    "{\"workspaceId\":\"" + artifactWorkspace + "\"}");
            var admittedRow = json(admitted).path("data").get(0);
            assertThat(admittedRow.path("artifact").path("id").asText()).isEqualTo(artifactId);
            assertThat(admittedRow.path("access").path("can_read_content").isBoolean()).isTrue();
        } finally {
            properties.getArtifacts().setEnabled(artifactsWereEnabled);
        }
        exchange(drift, "getToolResult", 401,
                get("/v1/agents/sessions/%s/items/item_missing/tool-result".formatted(sessionId))
                        .header(TENANT, tenant), null);
        exchange(drift, "getArtifact", 401,
                get("/v1/agents/sessions/%s/artifacts/artifact_missing".formatted(sessionId))
                        .header(TENANT, tenant), null);
        MockHttpServletResponse publicStream = stream(drift,
                "getSessionEvents",
                get("/v1/agents/sessions/{id}/events", sessionId)
                        .param("stream", "true").header(TENANT, tenant),
                null);
        exchange(drift, "createSession", 409,
                post("/v1/agents/sessions").principal(actor(tenant)).header(TENANT, tenant)
                        .header(IDEMPOTENCY_KEY, "contract-create"),
                "{\"agent_id\":\"qwen-code\"}");
        exchange(drift, "createSession", 400,
                post("/v1/agents/sessions").principal(actor(tenant)).header(TENANT, tenant)
                        .header(IDEMPOTENCY_KEY, "contract-revision"),
                "{\"agent_id\":\"qwen-code\",\"agent_revision\":\"other\"}");
        exchange(drift, "listSessions", 200, get("/v1/agents/sessions")
                .param("limit", "100").header(TENANT, tenant), null);
        exchange(drift, "listSessions", 400, get("/v1/agents/sessions")
                .param("limit", "0").header(TENANT, tenant), null);
        exchange(drift, "listSessions", 400, get("/v1/agents/sessions"),
                null);
        exchange(drift, "listSessions", 403, get("/v1/agents/sessions")
                .header(TENANT, tenant).principal(actor(otherTenant)), null);
        exchange(drift, "getSession", 404,
                get("/v1/agents/sessions/{id}", sessionId)
                        .header(TENANT, otherTenant), null);
        exchange(drift, "getSession", 400,
                get("/v1/agents/sessions/{id}", sessionId), null);
        exchange(drift, "getSession", 403,
                get("/v1/agents/sessions/{id}", sessionId)
                        .header(TENANT, tenant).principal(actor(otherTenant)),
                null);
        exchange(drift, "createSession", 401,
                post("/v1/agents/sessions").header(TENANT, tenant)
                        .header(IDEMPOTENCY_KEY, "contract-no-actor"),
                """
                {"agent_id":"qwen-code","workspace":{"workspace_id":"ws-a"}}
                """);
        harness.setAvailable(false);
        try {
            exchange(drift, "createSession", 503,
                    post("/v1/agents/sessions").principal(actor(tenant)).header(TENANT, tenant)
                            .header(IDEMPOTENCY_KEY, "contract-no-harness"),
                    """
                    {"agent_id":"qwen-code","environment":{},"additional_instructions":"","disabled_skills":[],
                     "input":[{"type":"input_text","text":"hi"}]}
                    """);
            exchange(drift, "createSession", 400,
                    post("/v1/agents/sessions").principal(actor(tenant)).header(TENANT, tenant)
                            .header(IDEMPOTENCY_KEY, "contract-environment"),
                    "{\"agent_id\":\"qwen-code\",\"environment\":{\"PROJECT_ID\":\"alpha\"}}");
            exchange(drift, "createSession", 409,
                    post("/v1/agents/sessions").principal(actor(tenant)).header(TENANT, tenant)
                            .header(IDEMPOTENCY_KEY, "contract-instructions"),
                    "{\"agent_id\":\"qwen-code\",\"additional_instructions\":\"Page: Alpha.\"}");
            exchange(drift, "createSession", 409,
                    post("/v1/agents/sessions").principal(actor(tenant)).header(TENANT, tenant)
                            .header(IDEMPOTENCY_KEY, "contract-disabled-skills"),
                    "{\"agent_id\":\"qwen-code\",\"disabled_skills\":[\"export\"]}");
            exchange(drift, "webShellCreateSession", 503,
                    post(WEB_SHELL + "/sessions/create").principal(actor(tenant)).header(TENANT, tenant),
                    """
                    {"idempotencyKey":"contract-web-no-harness",
                     "agentId":"qwen-code",
                     "input":[{"type":"input_text","text":"hi"}]}
                    """);
        } finally {
            harness.setAvailable(true);
        }
        awaitMaterialized(tenant, sessionId);
        exchange(drift, "getSession", 200,
                get("/v1/agents/sessions/{id}", sessionId)
                        .header(TENANT, tenant), null);
        exchange(drift, "getSessionEvents", 200,
                get("/v1/agents/sessions/{id}/events", sessionId)
                        .header(TENANT, tenant)
                        .accept(MediaType.APPLICATION_JSON), null);
        exchange(drift, "getSessionEvents", 200,
                get("/v1/agents/sessions/{id}/events", sessionId)
                        .param("limit", "1000").header(TENANT, tenant)
                        .accept(MediaType.APPLICATION_JSON), null);
        exchange(drift, "getSessionEvents", 404,
                get("/v1/agents/sessions/{id}/events", sessionId)
                        .param("stream", "true").header(TENANT, otherTenant)
                        .accept(MediaType.TEXT_EVENT_STREAM), null);
        exchange(drift, "getSessionEvents", 400,
                get("/v1/agents/sessions/{id}/events", sessionId)
                        .param("limit", "0").header(TENANT, tenant)
                        .accept(MediaType.APPLICATION_JSON), null);
        exchange(drift, "listItems", 200,
                get("/v1/agents/sessions/{id}/items", sessionId)
                        .param("limit", "100").header(TENANT, tenant), null);
        exchange(drift, "listItems", 400,
                get("/v1/agents/sessions/{id}/items", sessionId)
                        .param("limit", "0").header(TENANT, tenant), null);
        checkReplayFloor(drift, tenant);
        exchange(drift, "updateSession", 200,
                patch("/v1/agents/sessions/{id}", sessionId)
                        .header(TENANT, tenant)
                        .header(IDEMPOTENCY_KEY, "contract-rename"),
                "{\"title\":\"renamed\"}");
        exchange(drift, "archiveSession", 409,
                post("/v1/agents/sessions/{id}/archive", sessionId)
                        .header(TENANT, tenant)
                        .header(IDEMPOTENCY_KEY, "contract-archive-active"),
                null);
        exchange(drift, "closeSession", 400,
                post("/v1/agents/sessions/{id}/close", sessionId)
                        .header(TENANT, tenant)
                        .header(IDEMPOTENCY_KEY, "two words"), null);
        exchange(drift, "closeSession", 404,
                post("/v1/agents/sessions/{id}/close", sessionId)
                        .header(TENANT, otherTenant)
                        .header(IDEMPOTENCY_KEY, "contract-foreign-close"),
                null);
        exchange(drift, "closeSession", 403,
                post("/v1/agents/sessions/{id}/close", sessionId)
                        .header(TENANT, tenant).principal(actor(otherTenant))
                        .header(IDEMPOTENCY_KEY, "contract-foreign-close"),
                null);
        // The Harness fails every close, so the close waits and the Session
        // reads closing until the Harness closes it.
        String closeId;
        harness.failCloses(Integer.MAX_VALUE);
        try {
            JsonNode closing = json(exchange(drift, "closeSession", 202,
                    post("/v1/agents/sessions/{id}/close", sessionId)
                            .header(TENANT, tenant)
                            .header(IDEMPOTENCY_KEY, "contract-close"), null));
            assertThat(closing.get("status").asText()).isEqualTo("pending");
            closeId = closing.get("id").asText();
            await().atMost(Duration.ofSeconds(5)).until(() ->
                    jdbc.queryForObject("SELECT attempt_count FROM"
                                    + " ma_operation WHERE"
                                    + " operation_id = ?", Integer.class,
                            closeId) > 0);
            assertThat(json(exchange(drift, "getSession", 200,
                    get("/v1/agents/sessions/{id}", sessionId)
                            .header(TENANT, tenant), null))
                    .get("status").asText()).isEqualTo("closing");
            assertThat(json(exchange(drift, "getSessionCwdOperation", 200,
                    get("/v1/agents/sessions/{id}/operations/{op}",
                            sessionId, closeId).header(TENANT, tenant), null))
                    .get("status").asText()).isEqualTo("running");
            exchange(drift, "deleteSession", 409,
                    delete("/v1/agents/sessions/{id}", sessionId)
                            .header(TENANT, tenant)
                            .header(IDEMPOTENCY_KEY, "contract-delete-busy"),
                    null);
            exchange(drift, "deleteWebShellSession", 409,
                    post(WEB_SHELL + "/sessions/delete").header(TENANT, tenant),
                    """
                    {"sessionId":"%s","idempotencyKey":"contract-web-busy"}
                    """.formatted(sessionId));
        } finally {
            harness.failCloses(0);
        }
        awaitOperation(tenant, sessionId, closeId);
        JsonNode replayedClose = json(exchange(drift, "closeSession", 202,
                post("/v1/agents/sessions/{id}/close", sessionId)
                        .header(TENANT, tenant)
                        .header(IDEMPOTENCY_KEY, "contract-close"), null));
        assertThat(replayedClose.get("id").asText()).isEqualTo(closeId);
        assertThat(replayedClose.get("replayed").asBoolean()).isTrue();
        assertThat(replayedClose.get("admission_stage").asText())
                .isEqualTo("harness_confirmed");
        exchange(drift, "closeSession", 409,
                post("/v1/agents/sessions/{id}/close", sessionId)
                        .header(TENANT, tenant)
                        .header(IDEMPOTENCY_KEY, "contract-close-again"), null);
        exchange(drift, "getSessionCwdOperation", 404,
                get("/v1/agents/sessions/{id}/operations/{op}", sessionId,
                        closeId).header(TENANT, otherTenant), null);
        exchange(drift, "getSessionCwdOperation", 404,
                get("/v1/agents/sessions/{id}/operations/{op}", sessionId,
                        "op_missing").header(TENANT, tenant), null);
        exchange(drift, "getSessionCwdOperation", 403,
                get("/v1/agents/sessions/{id}/operations/{op}", sessionId,
                        closeId).header(TENANT, tenant)
                        .principal(actor(otherTenant)), null);
        exchange(drift, "getSessionCwdOperation", 400,
                get("/v1/agents/sessions/{id}/operations/{op}", sessionId,
                        closeId), null);
        assertThat(json(exchange(drift, "getSessionCwdOperation", 400,
                get("/v1/agents/sessions/{id}/operations/{op}", sessionId,
                        "op_" + "0".repeat(62)).header(TENANT, tenant), null))
                .path("error").path("code").asText())
                .isEqualTo("invalid_request");
        JsonNode archived = json(exchange(drift, "archiveSession", 202,
                post("/v1/agents/sessions/{id}/archive", sessionId)
                        .header(TENANT, tenant)
                        .header(IDEMPOTENCY_KEY, "contract-archive"), null));
        assertThat(archived.get("status").asText()).isEqualTo("completed");
        assertThat(json(exchange(drift, "getSession", 200,
                get("/v1/agents/sessions/{id}", sessionId)
                        .header(TENANT, tenant), null))
                .get("status").asText()).isEqualTo("archived");
        exchange(drift, "listSessions", 200, get("/v1/agents/sessions")
                .param("limit", "100").header(TENANT, tenant), null);
        assertThat(json(exchange(drift, "unarchiveSession", 200,
                post("/v1/agents/sessions/{id}/unarchive", sessionId)
                        .header(TENANT, tenant)
                        .header(IDEMPOTENCY_KEY, "contract-unarchive"), null))
                .get("status").asText()).isEqualTo("closed");

        String cancelledId = json(exchange(drift, "createSession", 202,
                post("/v1/agents/sessions").principal(actor(tenant)).header(TENANT, tenant)
                        .header(IDEMPOTENCY_KEY, "contract-create-idle"),
                """
                {"agent_id":"qwen-code","agent_revision":"1","input":[]}
                """)).get("id").asText();
        legacyState(tenant, cancelledId);
        String turnId = json(exchange(drift, "postSessionEvent", 202,
                post("/v1/agents/sessions/{id}/events", cancelledId)
                        .header(TENANT, tenant)
                        .header(IDEMPOTENCY_KEY, "contract-input"),
                """
                {"type":"agent.session.input.message",
                 "input":[{"type":"input_text","text":"hold"}]}
                """)).get("turn_id").asText();
        int cancels = awaitHeldTurn();
        exchange(drift, "postSessionEvent", 202,
                post("/v1/agents/sessions/{id}/events", cancelledId)
                        .header(TENANT, tenant)
                        .header(IDEMPOTENCY_KEY, "contract-cancel"),
                """
                {"type":"agent.session.cancel","turn_id":"%s"}
                """.formatted(turnId));
        JsonNode cancelling = json(exchange(drift, "getSession", 200,
                get("/v1/agents/sessions/{id}", cancelledId)
                        .header(TENANT, tenant), null)).get("active_turn");
        assertThat(cancelling.get("status").asText()).isEqualTo("cancelling");
        assertThat(cancelling.get("input_item_id").asText())
                .isEqualTo("item_" + turnId + "_input");
        settleCancelledTurn(tenant, cancelledId, cancels);
        // D7-1: the input and its cancel each read back as their own
        // command operation, settled from the Turn the Harness cancelled.
        for (String kind : List.of("SUBMIT_INPUT", "CANCEL")) {
            JsonNode command = json(exchange(drift, "getSessionCwdOperation",
                    200, get("/v1/agents/sessions/{id}/operations/{op}",
                            cancelledId, turnCommandOperation(cancelledId,
                                    kind)).header(TENANT, tenant), null));
            assertThat(command.get("type").asText())
                    .isEqualTo(kind.toLowerCase(Locale.ROOT));
            assertThat(command.get("status").asText()).isEqualTo("completed");
            assertThat(command.get("admission_stage").asText())
                    .isEqualTo("harness_confirmed");
        }

        String webSessionId = json(exchange(drift, "webShellCreateSession",
                202, post(WEB_SHELL + "/sessions/create").principal(actor(tenant))
                        .header(TENANT, tenant),
                """
                {"requestId":"contract-trace","idempotencyKey":"contract-web",
                 "agentId":"qwen-code","title":"web",
                 "metadata":{"clientId":"contract"},"input":[]}
                """)).get("sessionId").asText();
        legacyState(tenant, webSessionId);
        await().atMost(Duration.ofSeconds(5)).untilAsserted(() ->
                mvc.perform(get("/v1/agents/sessions/{id}/items", webSessionId)
                                .header(TENANT, tenant))
                        .andExpect(status().isOk()));
        exchange(drift, "webShellExportSession", 200,
                post(WEB_SHELL + "/sessions/export/query").header(TENANT, tenant),
                "{\"sessionId\":\"%s\",\"limit\":1}".formatted(webSessionId));
        exchange(drift, "webShellExportSession", 404,
                post(WEB_SHELL + "/sessions/export/query").header(TENANT, otherTenant),
                "{\"sessionId\":\"%s\"}".formatted(webSessionId));
        exchange(drift, "webShellRecentTranscriptItems", 200,
                post(WEB_SHELL + "/transcript/items/query").header(TENANT, tenant),
                "{\"sessionId\":\"%s\",\"limit\":1}".formatted(webSessionId));
        exchange(drift, "webShellRecentTranscriptItems", 404,
                post(WEB_SHELL + "/transcript/items/query").header(TENANT, otherTenant),
                "{\"sessionId\":\"%s\"}".formatted(webSessionId));
        String renameBody = """
                {"requestId":"contract-rename","sessionId":"%s",
                 "idempotencyKey":"contract-web-rename","title":"renamed web"}
                """.formatted(webSessionId);
        JsonNode renamed = json(exchange(drift, "webShellRenameSession", 200,
                post(WEB_SHELL + "/sessions/rename").header(TENANT, tenant), renameBody));
        assertThat(renamed.path("sessionId").asText()).isEqualTo(webSessionId);
        assertThat(renamed.path("title").asText()).isEqualTo("renamed web");
        assertThat(renamed.path("replayed").asBoolean()).isFalse();
        JsonNode renameReplay = json(exchange(drift, "webShellRenameSession", 200,
                post(WEB_SHELL + "/sessions/rename").header(TENANT, tenant), renameBody));
        assertThat(renameReplay.path("replayed").asBoolean()).isTrue();
        exchange(drift, "webShellRenameSession", 400,
                post(WEB_SHELL + "/sessions/rename").header(TENANT, tenant),
                renameBody.replace("renamed web", " "));
        exchange(drift, "webShellRenameSession", 404,
                post(WEB_SHELL + "/sessions/rename").header(TENANT, otherTenant), renameBody);
        // The widened metadata contract: a body with keys beyond clientId
        // is both served (202) and schema-valid. exchange() validates
        // sub-300 request bodies, so re-tightening WebShellMetadata to
        // additionalProperties: false turns this arm red.
        exchange(drift, "webShellCreateSession", 202,
                post(WEB_SHELL + "/sessions/create").principal(actor(tenant)).header(TENANT, tenant),
                """
                {"idempotencyKey":"contract-web-metadata",
                 "agentId":"qwen-code","input":[],
                 "metadata":{"clientId":"client-1","other":"trace"}}
                """);
        MockHttpServletResponse webShellStream = stream(drift,
                "webShellStreamEvents",
                post(WEB_SHELL + "/events/stream").header(TENANT, tenant),
                "{\"sessionId\":\"%s\",\"afterSequence\":0}"
                        .formatted(webSessionId));
        exchange(drift, "webShellListSessions", 200,
                post(WEB_SHELL + "/sessions/query").header(TENANT, tenant),
                "{\"limit\":100}");
        exchange(drift, "webShellListSessions", 400,
                post(WEB_SHELL + "/sessions/query").header(TENANT, tenant),
                "{\"limit\":0}");
        exchange(drift, "webShellGetSession", 404,
                post(WEB_SHELL + "/sessions/get").header(TENANT, otherTenant),
                "{\"sessionId\":\"%s\"}".formatted(webSessionId));
        exchange(drift, "webShellGetSession", 400,
                post(WEB_SHELL + "/sessions/get").header(TENANT, tenant),
                "{}");
        exchange(drift, "webShellGetSession", 403,
                post(WEB_SHELL + "/sessions/get").header(TENANT, tenant)
                        .principal(actor(otherTenant)),
                "{\"sessionId\":\"%s\"}".formatted(webSessionId));
        exchange(drift, "webShellListSessions", 403,
                post(WEB_SHELL + "/sessions/query").header(TENANT, tenant)
                        .principal(actor(otherTenant)), "{}");
        exchange(drift, "webShellSearchSessions", 200,
                post(WEB_SHELL + "/sessions/search").header(TENANT, tenant),
                "{\"query\":\"contract\",\"limit\":20}");
        exchange(drift, "webShellSearchSessions", 400,
                post(WEB_SHELL + "/sessions/search").header(TENANT, tenant),
                "{\"query\":\"   \"}");
        exchange(drift, "webShellSearchSessions", 403,
                post(WEB_SHELL + "/sessions/search").header(TENANT, tenant)
                        .principal(actor(otherTenant)),
                "{\"query\":\"contract\"}");
        exchange(drift, "webShellCreateSession", 401,
                post(WEB_SHELL + "/sessions/create").header(TENANT, tenant),
                """
                {"idempotencyKey":"contract-web-no-actor","agentId":"qwen-code",
                 "workspace":{"workspaceId":"ws-a"}}
                """);
        exchange(drift, "webShellTranscript", 404,
                post(WEB_SHELL + "/transcript/query")
                        .header(TENANT, otherTenant),
                "{\"sessionId\":\"%s\"}".formatted(webSessionId));
        exchange(drift, "webShellTranscript", 400,
                post(WEB_SHELL + "/transcript/query").header(TENANT, tenant),
                "{\"sessionId\":\"%s\",\"limit\":0}".formatted(webSessionId));
        exchange(drift, "webShellStreamEvents", 404,
                post(WEB_SHELL + "/events/stream").header(TENANT, otherTenant)
                        .accept(MediaType.TEXT_EVENT_STREAM),
                "{\"sessionId\":\"%s\"}".formatted(webSessionId));
        exchange(drift, "webShellStreamEvents", 400,
                post(WEB_SHELL + "/events/stream").header(TENANT, tenant)
                        .accept(MediaType.TEXT_EVENT_STREAM),
                "{}");
        exchange(drift, "webShellSubmitTurn", 404,
                post(WEB_SHELL + "/turns/submit").header(TENANT, otherTenant),
                """
                {"requestId":"contract-foreign-trace",
                 "idempotencyKey":"contract-foreign","sessionId":"%s",
                 "input":[{"type":"input_text","text":"hi"}]}
                """.formatted(webSessionId));
        exchange(drift, "webShellSubmitTurn", 400,
                post(WEB_SHELL + "/turns/submit").header(TENANT, tenant),
                """
                {"idempotencyKey":"contract-image","sessionId":"%s",
                 "input":[{"type":"image","text":"hi"}]}
                """.formatted(webSessionId));
        exchange(drift, "webShellCancelTurn", 404,
                post(WEB_SHELL + "/turns/cancel").header(TENANT, otherTenant),
                """
                {"idempotencyKey":"contract-foreign-stop","sessionId":"%s",
                 "turnId":"turn_missing"}
                """.formatted(webSessionId));
        exchange(drift, "webShellCancelTurn", 400,
                post(WEB_SHELL + "/turns/cancel").header(TENANT, tenant),
                """
                {"idempotencyKey":"contract-no-turn","sessionId":"%s"}
                """.formatted(webSessionId));
        String webTurnId = json(exchange(drift, "webShellSubmitTurn", 202,
                post(WEB_SHELL + "/turns/submit").header(TENANT, tenant),
                """
                {"requestId":"contract-trace","idempotencyKey":"contract-submit",
                 "sessionId":"%s","metadata":{"clientId":"contract"},
                 "input":[{"type":"input_text","text":"hold"}]}
                """.formatted(webSessionId))).get("turnId").asText();
        cancels = awaitHeldTurn();
        exchange(drift, "webShellCancelTurn", 202,
                post(WEB_SHELL + "/turns/cancel").header(TENANT, tenant),
                """
                {"requestId":"contract-trace","idempotencyKey":"contract-stop",
                 "sessionId":"%s","turnId":"%s"}
                """.formatted(webSessionId, webTurnId));
        settleCancelledTurn(tenant, webSessionId, cancels);
        for (String kind : List.of("SUBMIT_INPUT", "CANCEL")) {
            JsonNode command = json(exchange(drift,
                    "webShellQueryCwdOperation", 200,
                    post(WEB_SHELL + "/operations/query").header(TENANT, tenant),
                    """
                    {"sessionId":"%s","operationId":"%s"}
                    """.formatted(webSessionId,
                            turnCommandOperation(webSessionId, kind))));
            assertThat(command.get("type").asText())
                    .isEqualTo(kind.toLowerCase(Locale.ROOT));
            assertThat(command.get("deliveryState").asText())
                    .isEqualTo("confirmed");
        }
        awaitMaterialized(tenant, webSessionId);
        for (var operation : Map.of("webShellTranscript", "/transcript/query",
                "webShellExportSession", "/sessions/export/query",
                "webShellRecentTranscriptItems", "/transcript/items/query").entrySet()) {
            String liveRead = "{\"sessionId\":\"%s\",\"limit\":1}".formatted(webSessionId);
            exchange(drift, operation.getKey(), 200,
                    post(WEB_SHELL + operation.getValue()).header(TENANT, tenant), liveRead);
            // The removed selector is tolerated by MVC, outside the current request schema.
            var legacy = mvc.perform(post(WEB_SHELL + operation.getValue()).header(TENANT, tenant)
                    .contentType(MediaType.APPLICATION_JSON)
                    .content(liveRead.replace("\"limit\":1", "\"view\":\"messages\",\"limit\":1")))
                    .andReturn().getResponse();
            assertThat(legacy.getStatus()).isEqualTo(200);
            collect(drift, "legacy view response " + operation.getKey(), CONTRACT.validate(
                    CONTRACT.responsePointer(CONTRACT.operation(operation.getKey()), 200),
                    objectMapper.readTree(legacy.getContentAsString(StandardCharsets.UTF_8))));
            exchange(drift, operation.getKey(), 404,
                    post(WEB_SHELL + operation.getValue()).header(TENANT, otherTenant), liveRead);
            exchange(drift, operation.getKey(), 400,
                    post(WEB_SHELL + operation.getValue()).header(TENANT, tenant),
                    liveRead.replace("\"limit\":1", "\"limit\":101"));
        }
        exchange(drift, "webShellGetSession", 200,
                post(WEB_SHELL + "/sessions/get").header(TENANT, tenant),
                "{\"sessionId\":\"%s\"}".formatted(webSessionId));
        exchange(drift, "webShellTranscript", 200,
                post(WEB_SHELL + "/transcript/query").header(TENANT, tenant),
                "{\"sessionId\":\"%s\"}".formatted(webSessionId));
        exchange(drift, "webShellTranscript", 200,
                post(WEB_SHELL + "/transcript/query").header(TENANT, tenant),
                "{\"sessionId\":\"%s\",\"limit\":100}"
                        .formatted(webSessionId));

        String webInputId = json(exchange(drift, "webShellCreateSession",
                202, post(WEB_SHELL + "/sessions/create").principal(actor(tenant))
                        .header(TENANT, tenant),
                """
                {"requestId":"contract-trace","idempotencyKey":"contract-web-input",
                 "agentId":"qwen-code","input":[{"type":"input_text","text":"hello"}]}
                """)).get("sessionId").asText();
        legacyState(tenant, webInputId);
        awaitMaterialized(tenant, webInputId);

        exchange(drift, "closeWebShellSession", 400,
                post(WEB_SHELL + "/sessions/close").header(TENANT, tenant),
                "{\"sessionId\":\"%s\"}".formatted(webSessionId));
        exchange(drift, "closeWebShellSession", 404,
                post(WEB_SHELL + "/sessions/close").header(TENANT, otherTenant),
                """
                {"sessionId":"%s","idempotencyKey":"contract-web-foreign"}
                """.formatted(webSessionId));
        exchange(drift, "closeWebShellSession", 403,
                post(WEB_SHELL + "/sessions/close").header(TENANT, tenant)
                        .principal(actor(otherTenant)),
                """
                {"sessionId":"%s","idempotencyKey":"contract-web-foreign"}
                """.formatted(webSessionId));
        exchange(drift, "archiveWebShellSession", 409,
                post(WEB_SHELL + "/sessions/archive").header(TENANT, tenant),
                """
                {"sessionId":"%s","idempotencyKey":"contract-web-active"}
                """.formatted(webSessionId));
        String webCloseId = json(exchange(drift, "closeWebShellSession", 202,
                post(WEB_SHELL + "/sessions/close").header(TENANT, tenant),
                """
                {"sessionId":"%s","idempotencyKey":"contract-web-close"}
                """.formatted(webSessionId))).get("operationId").asText();
        awaitOperation(tenant, webSessionId, webCloseId);
        JsonNode webClosed = json(exchange(drift,
                "webShellQueryCwdOperation", 200,
                post(WEB_SHELL + "/operations/query").header(TENANT, tenant),
                """
                {"sessionId":"%s","operationId":"%s"}
                """.formatted(webSessionId, webCloseId)));
        assertThat(webClosed.get("status").asText()).isEqualTo("completed");
        assertThat(webClosed.get("replayed").asBoolean()).isFalse();
        exchange(drift, "closeWebShellSession", 409,
                post(WEB_SHELL + "/sessions/close").header(TENANT, tenant),
                """
                {"sessionId":"%s","idempotencyKey":"contract-web-again"}
                """.formatted(webSessionId));
        exchange(drift, "webShellQueryCwdOperation", 404,
                post(WEB_SHELL + "/operations/query")
                        .header(TENANT, otherTenant),
                """
                {"sessionId":"%s","operationId":"%s"}
                """.formatted(webSessionId, webCloseId));
        exchange(drift, "webShellQueryCwdOperation", 400,
                post(WEB_SHELL + "/operations/query").header(TENANT, tenant),
                "{\"sessionId\":\"%s\"}".formatted(webSessionId));
        exchange(drift, "webShellQueryCwdOperation", 400,
                post(WEB_SHELL + "/operations/query").header(TENANT, tenant),
                """
                {"sessionId":"%s","operationId":"op_%s"}
                """.formatted(webSessionId, "0".repeat(62)));
        exchange(drift, "webShellQueryCwdOperation", 403,
                post(WEB_SHELL + "/operations/query").header(TENANT, tenant)
                        .principal(actor(otherTenant)),
                """
                {"sessionId":"%s","operationId":"%s"}
                """.formatted(webSessionId, webCloseId));
        String webArchiveId = json(exchange(drift, "archiveWebShellSession", 202,
                post(WEB_SHELL + "/sessions/archive").header(TENANT, tenant),
                """
                {"sessionId":"%s","idempotencyKey":"contract-web-archive"}
                """.formatted(webSessionId))).get("operationId").asText();
        awaitOperation(tenant, webSessionId, webArchiveId);
        assertThat(json(exchange(drift, "webShellGetSession", 200,
                post(WEB_SHELL + "/sessions/get").header(TENANT, tenant),
                "{\"sessionId\":\"%s\"}".formatted(webSessionId)))
                        .get("status").asText()).isEqualTo("archived");
        JsonNode archivedExport = json(exchange(drift, "webShellExportSession", 200,
                post(WEB_SHELL + "/sessions/export/query").header(TENANT, tenant),
                "{\"sessionId\":\"%s\",\"limit\":1}".formatted(webSessionId)));
        assertThat(archivedExport.path("items").size()).isEqualTo(1);
        assertThat(archivedExport.at("/items/0/sessionId").asText()).isEqualTo(webSessionId);
        assertThat(archivedExport.at("/items/0/itemId").asText()).isNotEmpty();
        exchange(drift, "archiveWebShellSession", 404,
                post(WEB_SHELL + "/sessions/archive")
                        .header(TENANT, otherTenant),
                """
                {"sessionId":"%s","idempotencyKey":"contract-web-foreign"}
                """.formatted(webSessionId));
        exchange(drift, "archiveWebShellSession", 400,
                post(WEB_SHELL + "/sessions/archive").header(TENANT, tenant),
                "{}");
        exchange(drift, "archiveWebShellSession", 403,
                post(WEB_SHELL + "/sessions/archive").header(TENANT, tenant)
                        .principal(actor(otherTenant)),
                """
                {"sessionId":"%s","idempotencyKey":"contract-web-foreign"}
                """.formatted(webSessionId));
        for (int attempt = 0; attempt < 2; attempt++) {
            exchange(drift, "unarchiveWebShellSession", 200,
                    post(WEB_SHELL + "/sessions/unarchive").header(TENANT, tenant),
                    """
                    {"sessionId":"%s","idempotencyKey":"contract-web-unarchive"}
                    """.formatted(webSessionId));
        }
        exchange(drift, "unarchiveWebShellSession", 409,
                post(WEB_SHELL + "/sessions/unarchive").header(TENANT, tenant),
                """
                {"sessionId":"%s","idempotencyKey":"contract-web-unarchive-again"}
                """.formatted(webSessionId));
        exchange(drift, "unarchiveWebShellSession", 404,
                post(WEB_SHELL + "/sessions/unarchive").header(TENANT, otherTenant),
                """
                {"sessionId":"%s","idempotencyKey":"contract-web-unarchive"}
                """.formatted(webSessionId));
        exchange(drift, "unarchiveWebShellSession", 400,
                post(WEB_SHELL + "/sessions/unarchive").header(TENANT, tenant), "{}");
        exchange(drift, "unarchiveWebShellSession", 403,
                post(WEB_SHELL + "/sessions/unarchive").header(TENANT, tenant)
                        .principal(actor(otherTenant)),
                """
                {"sessionId":"%s","idempotencyKey":"contract-web-unarchive"}
                """.formatted(webSessionId));
        exchange(drift, "deleteWebShellSession", 404,
                post(WEB_SHELL + "/sessions/delete")
                        .header(TENANT, otherTenant),
                """
                {"sessionId":"%s","idempotencyKey":"contract-web-foreign"}
                """.formatted(webSessionId));
        exchange(drift, "deleteWebShellSession", 400,
                post(WEB_SHELL + "/sessions/delete").header(TENANT, tenant),
                "{}");
        exchange(drift, "deleteWebShellSession", 403,
                post(WEB_SHELL + "/sessions/delete").header(TENANT, tenant)
                        .principal(actor(otherTenant)),
                """
                {"sessionId":"%s","idempotencyKey":"contract-web-foreign"}
                """.formatted(webSessionId));
        String webDeleteId = json(exchange(drift, "deleteWebShellSession", 202,
                post(WEB_SHELL + "/sessions/delete").header(TENANT, tenant),
                """
                {"sessionId":"%s","idempotencyKey":"contract-web-delete"}
                """.formatted(webSessionId))).get("operationId").asText();
        awaitOperation(tenant, webSessionId, webDeleteId);
        exchange(drift, "deleteSession", 400,
                delete("/v1/agents/sessions/{id}", webInputId)
                        .header(TENANT, tenant)
                        .header(IDEMPOTENCY_KEY, "two words"), null);
        exchange(drift, "deleteSession", 403,
                delete("/v1/agents/sessions/{id}", webInputId)
                        .header(TENANT, tenant).principal(actor(otherTenant))
                        .header(IDEMPOTENCY_KEY, "contract-foreign-delete"),
                null);
        exchange(drift, "deleteSession", 404,
                delete("/v1/agents/sessions/{id}", webInputId)
                        .header(TENANT, otherTenant)
                        .header(IDEMPOTENCY_KEY, "contract-foreign-delete"),
                null);
        exchange(drift, "archiveSession", 400,
                post("/v1/agents/sessions/{id}/archive", webInputId)
                        .header(TENANT, tenant)
                        .header(IDEMPOTENCY_KEY, "two words"), null);
        exchange(drift, "archiveSession", 403,
                post("/v1/agents/sessions/{id}/archive", webInputId)
                        .header(TENANT, tenant).principal(actor(otherTenant))
                        .header(IDEMPOTENCY_KEY, "contract-foreign-archive"),
                null);
        exchange(drift, "archiveSession", 404,
                post("/v1/agents/sessions/{id}/archive", webInputId)
                        .header(TENANT, otherTenant)
                        .header(IDEMPOTENCY_KEY, "contract-foreign-archive"),
                null);
        awaitIdle(tenant, webInputId);
        for (String id : List.of(sessionId, cancelledId, webInputId)) {
            String deleteId = json(exchange(drift, "deleteSession", 202,
                    delete("/v1/agents/sessions/{id}", id)
                            .header(TENANT, tenant)
                            .header(IDEMPOTENCY_KEY, "contract-delete-" + id),
                    null)).get("id").asText();
            awaitOperation(tenant, id, deleteId);
            exchange(drift, "getSessionCwdOperation", 200,
                    get("/v1/agents/sessions/{id}/operations/{op}", id,
                            deleteId).header(TENANT, tenant), null);
        }
        exchange(drift, "deleteSession", 404,
                delete("/v1/agents/sessions/{id}", sessionId)
                        .header(TENANT, tenant)
                        .header(IDEMPOTENCY_KEY, "contract-delete-again"),
                null);
        checkStream(drift, "getSessionEvents", "PublicEvent", publicStream);
        checkStream(drift, "webShellStreamEvents", "WebShellEvent",
                webShellStream);
        String workspaceTenant = UUID.randomUUID().toString();
        AuthenticatedTenantActor actor = new AuthenticatedTenantActor() {
            @Override
            public String getName() {
                return actorId();
            }

            @Override
            public String tenantId() {
                return workspaceTenant;
            }

            @Override
            public String actorId() {
                return "contract-actor";
            }
        };
        for (String workspaceId : List.of("ws-a", "ws-default")) {
            jdbc.update("INSERT INTO ma_workspace (tenant_id,"
                            + " workspace_id, workspace_generation, storage_id,"
                            + " display_name, config_ref, policy_ref, state)"
                            + " VALUES (?, ?, 1, 'storage', ?, 'config', 'policy',"
                            + " 'ACTIVE')", workspaceTenant, workspaceId,
                    workspaceId);
            jdbc.update("INSERT INTO ma_workspace_access (tenant_id,"
                            + " workspace_id, actor_id, role)"
                            + " VALUES (?, ?, ?, 'OPERATOR')", workspaceTenant,
                    workspaceId, actor.actorId().getBytes(StandardCharsets.UTF_8));
        }
        jdbc.update("UPDATE ma_workspace SET is_default=TRUE WHERE tenant_id=? AND workspace_id=?", workspaceTenant, "ws-default");
        // Exists but is granted to another actor, so the order endpoints must
        // omit it as unreadable rather than as an unknown ID.
        jdbc.update("INSERT INTO ma_workspace (tenant_id,"
                        + " workspace_id, workspace_generation, storage_id,"
                        + " display_name, config_ref, policy_ref, state)"
                        + " VALUES (?, ?, 1, 'storage', ?, 'config', 'policy',"
                        + " 'ACTIVE')", workspaceTenant, "ws-unreadable",
                "ws-unreadable");
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id,"
                        + " workspace_id, actor_id, role)"
                        + " VALUES (?, ?, ?, 'OPERATOR')", workspaceTenant,
                "ws-unreadable", "other-actor".getBytes(StandardCharsets.UTF_8));
        exchange(drift, "listWorkspaces", 200,
                get("/v1/agents/workspaces").header(TENANT, workspaceTenant)
                        .principal(actor).param("limit", "1"), null);
        exchange(drift, "getWorkspace", 200,
                get("/v1/agents/workspaces/ws-default")
                        .header(TENANT, workspaceTenant).principal(actor), null);
        jdbc.update("UPDATE ma_workspace SET instructions_revision = 1, instructions_source = 'IMPORTED',"
                        + " instructions_text = '--- Context from: QWEN.md ---\nroot\n--- End of Context from: QWEN.md ---',"
                        + " instructions_files = ?"
                        + " WHERE tenant_id = ? AND workspace_id = ?",
                "{\"revision\":1,\"files\":[{\"name\":\"QWEN.md\",\"text\":\"root\"},"
                        + "{\"name\":\"packages/a/QWEN.md\",\"text\":\"mod\"}],\"truncated\":false}",
                workspaceTenant, "ws-a");
        exchange(drift, "getWorkspaceInstructions", 200,
                get("/v1/agents/workspaces/ws-a/instructions")
                        .header(TENANT, workspaceTenant).principal(actor), null);
        exchange(drift, "getWorkspaceInstructions", 200,
                get("/v1/agents/workspaces/ws-default/instructions")
                        .header(TENANT, workspaceTenant).principal(actor), null);
        exchange(drift, "setWorkspaceInstructions", 200,
                post("/v1/agents/workspaces/ws-default/instructions")
                        .header(TENANT, workspaceTenant).principal(actor),
                "{\"expectedRevision\":null,\"text\":\"Use the project conventions.\"}");
        exchange(drift, "getWorkspaceRules", 200,
                get("/v1/agents/workspaces/ws-a/rules").header(TENANT, workspaceTenant).principal(actor), null);
        jdbc.update("UPDATE ma_workspace SET rules_revision = 1, rules_files = ? WHERE tenant_id = ?"
                        + " AND workspace_id = ?",
                "{\"files\":[{\"name\":\".qwen/rules/a.md\",\"text\":\"a\"}],"
                        + "\"skipped\":[{\"name\":\".qwen/rules/b.md\",\"reason\":\"file_too_large\"}],"
                        + "\"truncated\":true}", workspaceTenant, "ws-a");
        exchange(drift, "getWorkspaceRules", 200,
                get("/v1/agents/workspaces/ws-a/rules").header(TENANT, workspaceTenant).principal(actor), null);
        exchange(drift, "importWorkspaceRules", 409,
                post("/v1/agents/workspaces/ws-a/rules").header(TENANT, workspaceTenant).principal(actor),
                "{\"expectedRevision\":1,\"importFromWorkspace\":true}");
        exchange(drift, "getUserInstructions", 200,
                get("/v1/agents/me/instructions").header(TENANT, workspaceTenant).principal(actor), null);
        exchange(drift, "setUserInstructions", 200,
                post("/v1/agents/me/instructions").header(TENANT, workspaceTenant).principal(actor),
                "{\"expectedRevision\":null,\"text\":\"Answer briefly.\"}");
        String webShellWorkspacesBody = exchange(drift, "webShellQueryWorkspaces", 200,
                post(WEB_SHELL + "/workspaces/query")
                        .header(TENANT, workspaceTenant).principal(actor),
                "{\"limit\":1}");
        assertThat(json(webShellWorkspacesBody).at("/capabilities/workspaceOrder").asBoolean()).isTrue();
        String emptyOrderBody = exchange(drift, "webShellQueryWorkspaceOrder", 200,
                post(WEB_SHELL + "/workspaces/order/query")
                        .header(TENANT, workspaceTenant).principal(actor),
                "{}");
        assertThat(json(emptyOrderBody).path("workspaceIds")).isEmpty();
        String savedOrderBody = exchange(drift, "webShellSetWorkspaceOrder", 200,
                post(WEB_SHELL + "/workspaces/order/set")
                        .header(TENANT, workspaceTenant).principal(actor),
                "{\"workspaceIds\":[\"ws-default\",\"ws-unreadable\",\"ws-default\"]}");
        assertThat(json(savedOrderBody).path("workspaceIds"))
                .isEqualTo(objectMapper.valueToTree(List.of("ws-default")));
        String reloadedOrderBody = exchange(drift, "webShellQueryWorkspaceOrder", 200,
                post(WEB_SHELL + "/workspaces/order/query")
                        .header(TENANT, workspaceTenant).principal(actor),
                "{}");
        assertThat(json(reloadedOrderBody).path("workspaceIds"))
                .isEqualTo(objectMapper.valueToTree(List.of("ws-default")));
        exchange(drift, "webShellSetWorkspaceOrder", 400,
                post(WEB_SHELL + "/workspaces/order/set")
                        .header(TENANT, workspaceTenant).principal(actor),
                "{\"workspaceIds\":[\"ws-default\"],\"unknown\":true}");
        exchange(drift, "webShellQueryWorkspaceOrder", 401,
                post(WEB_SHELL + "/workspaces/order/query")
                        .header(TENANT, workspaceTenant),
                "{}");
        exchange(drift, "webShellGetWorkspace", 200,
                post(WEB_SHELL + "/workspaces/get")
                        .header(TENANT, workspaceTenant).principal(actor),
                "{\"workspaceId\":\"ws-default\"}");
        exchangeApprovalOptions(drift, tenant);
        exchange(drift, "webShellCreateWorkspace", 409,
                post(WEB_SHELL + "/workspaces/create")
                        .header(TENANT, workspaceTenant).principal(actor),
                "{\"displayName\":\"New workspace\",\"idempotencyKey\":\"workspace-create\"}");
        exchange(drift, "webShellRenameWorkspace", 404,
                post(WEB_SHELL + "/workspaces/rename")
                        .header(TENANT, workspaceTenant).principal(actor),
                "{\"workspaceId\":\"workspace-missing\",\"displayName\":\"Renamed\"}");
        exchange(drift, "webShellRemoveWorkspace", 404,
                post(WEB_SHELL + "/workspaces/remove")
                        .header(TENANT, workspaceTenant).principal(actor),
                "{\"workspaceId\":\"workspace-missing\"}");
        exchange(drift, "webShellQueryRemovedWorkspaces", 200,
                post(WEB_SHELL + "/workspaces/removed/query")
                        .header(TENANT, workspaceTenant).principal(actor), "{}");
        exchange(drift, "webShellRestoreWorkspace", 404,
                post(WEB_SHELL + "/workspaces/restore")
                        .header(TENANT, workspaceTenant).principal(actor),
                "{\"workspaceId\":\"workspace-missing\"}");
        exchange(drift, "queryWebShellWorkspaceDirectories", 409,
                post(WEB_SHELL + "/workspaces/directories/query")
                        .header(TENANT, workspaceTenant).principal(actor),
                "{\"workspaceId\":\"ws-default\",\"cwdRelative\":\".\"}");
        exchange(drift, "webShellWorkspaceFilesQuery", 409,
                post(WEB_SHELL + "/workspaces/files/query")
                        .header(TENANT, workspaceTenant).principal(actor),
                "{\"workspaceId\":\"ws-default\",\"cwdRelative\":\".\",\"directory\":\".\"}");
        exchange(drift, "webShellWorkspaceFilesRead", 409,
                post(WEB_SHELL + "/workspaces/files/read")
                        .header(TENANT, workspaceTenant).principal(actor),
                "{\"workspaceId\":\"ws-default\",\"cwdRelative\":\".\",\"path\":\"a.txt\",\"expectedScopeRevision\":\"old\"}");
        exchange(drift, "webShellWorkspaceFilesSave", 409,
                post(WEB_SHELL + "/workspaces/files/save").header(TENANT, workspaceTenant).principal(actor),
                """
                {"workspaceId":"ws-default","cwdRelative":".","path":"a.txt","expectedScopeRevision":"%s",
                 "expectedSha256":"%s","text":"updated","uploadId":"%s"}
                """.formatted("a".repeat(64), "b".repeat(64), UUID.randomUUID()));
        exchange(drift, "webShellWorkspaceFilesUpload", 409,
                post(WEB_SHELL + "/workspaces/files/upload")
                        .header(TENANT, workspaceTenant).principal(actor)
                        .param("workspaceId", "ws-default").param("cwdRelative", ".").param("path", "file.bin")
                        .param("expectedScopeRevision", "a".repeat(64)).param("uploadId", UUID.randomUUID().toString())
                        .contentType(MediaType.APPLICATION_OCTET_STREAM).content(new byte[] {0}), null);
        exchange(drift, "webShellWorkspaceFilesUploadQuery", 404,
                post(WEB_SHELL + "/workspaces/files/uploads/query")
                        .header(TENANT, workspaceTenant).principal(actor),
                "{\"uploadId\":\"" + UUID.randomUUID() + "\"}");
        String publicBoundId = json(exchange(drift, "createSession", 202,
                post("/v1/agents/sessions").header(TENANT, workspaceTenant)
                        .principal(actor).header(IDEMPOTENCY_KEY, "bound-public"),
                """
                {"agent_id":"qwen-code","input":[],
                 "workspace":{"workspace_id":"ws-default",
                              "cwd_relative":"services/./api"}}
                """)).get("id").asText();
        JsonNode publicBound = json(exchange(drift, "getSession", 200,
                get("/v1/agents/sessions/{id}", publicBoundId)
                        .header(TENANT, workspaceTenant).principal(actor), null));
        assertThat(publicBound.at("/workspace/workspace_id").asText())
                .isEqualTo("ws-default");
        assertThat(publicBound.at("/workspace/cwd_relative").asText())
                .isEqualTo("services/api");
        assertThat(publicBound.at("/workspace/context_revision").asLong())
                .isEqualTo(1);
        assertThat(publicBound.at("/workspace/state").asText())
                .isEqualTo("ready");
        String webBoundId = json(exchange(drift, "webShellCreateSession", 202,
                post(WEB_SHELL + "/sessions/create")
                        .header(TENANT, workspaceTenant).principal(actor),
                """
                {"agentId":"qwen-code","idempotencyKey":"bound-web","input":[],
                 "workspace":{"workspaceId":"ws-default",
                              "cwdRelative":"services/./api"}}
                """)).get("sessionId").asText();
        JsonNode webBound = json(exchange(drift, "webShellGetSession", 200,
                post(WEB_SHELL + "/sessions/get")
                        .header(TENANT, workspaceTenant).principal(actor),
                "{\"sessionId\":\"%s\"}".formatted(webBoundId)));
        assertThat(webBound.at("/workspace/workspaceId").asText())
                .isEqualTo("ws-default");
        assertThat(webBound.at("/workspace/cwdRelative").asText())
                .isEqualTo("services/api");
        assertThat(webBound.at("/workspace/contextRevision").asLong())
                .isEqualTo(1);
        assertThat(webBound.at("/workspace/state").asText())
                .isEqualTo("ready");
        exchange(drift, "queryWebShellSessionApproval", 200,
                post(WEB_SHELL + "/session-approval/query").header(TENANT, workspaceTenant).principal(actor),
                "{\"sessionId\":\"" + webBoundId + "\"}");
        exchange(drift, "queryWebShellSessionApproval", 401,
                post(WEB_SHELL + "/session-approval/query").header(TENANT, workspaceTenant),
                "{\"sessionId\":\"" + webBoundId + "\"}");
        exchange(drift, "changeWebShellSessionApproval", 409,
                post(WEB_SHELL + "/session-approval/change").header(TENANT, workspaceTenant).principal(actor),
                "{\"sessionId\":\"" + webBoundId + "\",\"approvalMode\":\"yolo\",\"expectedRevision\":0,\"idempotencyKey\":\"approval-key\"}");
        exchange(drift, "changeWebShellSessionApproval", 400,
                post(WEB_SHELL + "/session-approval/change").header(TENANT, workspaceTenant).principal(actor),
                "{\"sessionId\":\"" + webBoundId + "\",\"approvalMode\":\"default\",\"expectedRevision\":0,\"idempotencyKey\":\"invalid-rules\","
                        + "\"permissionRules\":{\"allow\":[\"Read(/tmp/**)\"],\"ask\":[],\"deny\":[]}}");
        exchange(drift, "changeWebShellSessionApproval", 401,
                post(WEB_SHELL + "/session-approval/change").header(TENANT, workspaceTenant),
                "{\"sessionId\":\"" + webBoundId + "\",\"approvalMode\":\"yolo\",\"expectedRevision\":0,\"idempotencyKey\":\"approval-key\"}");
        exchange(drift, "queryWebShellSessionModels", 200,
                post(WEB_SHELL + "/session-models/query").header(TENANT, workspaceTenant).principal(actor),
                "{\"sessionId\":\"" + webBoundId + "\"}");
        exchange(drift, "queryWebShellSessionSkills", 200,
                post(WEB_SHELL + "/session-skills/query").header(TENANT, workspaceTenant).principal(actor),
                "{\"sessionId\":\"" + webBoundId + "\"}");
        exchange(drift, "queryWebShellSessionSkills", 401,
                post(WEB_SHELL + "/session-skills/query").header(TENANT, workspaceTenant),
                "{\"sessionId\":\"" + webBoundId + "\"}");
        String sessionSkillsPath = "/v1/agents/sessions/{id}/skills";
        exchange(drift, "getSessionSkills", 200,
                get(sessionSkillsPath, publicBoundId).header(TENANT, workspaceTenant).principal(actor), null);
        exchange(drift, "getSessionSkills", 401,
                get(sessionSkillsPath, publicBoundId).header(TENANT, workspaceTenant), null);
        exchange(drift, "getSessionSkills", 404,
                get(sessionSkillsPath, publicBoundId).header(TENANT, tenant).principal(actor(tenant)), null);
        exchange(drift, "queryWebShellSessionModels", 401,
                post(WEB_SHELL + "/session-models/query").header(TENANT, workspaceTenant),
                "{\"sessionId\":\"" + webBoundId + "\"}");
        exchange(drift, "changeWebShellSessionModel", 409,
                post(WEB_SHELL + "/session-models/change").header(TENANT, workspaceTenant).principal(actor),
                "{\"sessionId\":\"" + webBoundId + "\",\"modelId\":\"model-a\",\"expectedRevision\":0,\"idempotencyKey\":\"model-key\"}");
        exchange(drift, "changeWebShellSessionModel", 401,
                post(WEB_SHELL + "/session-models/change").header(TENANT, workspaceTenant),
                "{\"sessionId\":\"" + webBoundId + "\",\"modelId\":\"model-a\",\"expectedRevision\":0,\"idempotencyKey\":\"model-key\"}");
        exchangeAutomations(drift, workspaceTenant, otherTenant, actor,
                publicBoundId);
        exchangeDiagnostics(drift, workspaceTenant, otherTenant, actor, publicBoundId);
        // This fixture keeps Workspace files disabled, so compression
        // admission reports workspace_unavailable for a bound Session.
        exchange(drift, "compressSessionContext", 400,
                post("/v1/agents/sessions/{id}/compress", publicBoundId)
                        .header(TENANT, workspaceTenant).principal(actor)
                        .header(IDEMPOTENCY_KEY, "compress-shape"), "{}");
        exchange(drift, "compressSessionContext", 409,
                post("/v1/agents/sessions/{id}/compress", publicBoundId)
                        .header(TENANT, workspaceTenant).principal(actor)
                        .header(IDEMPOTENCY_KEY, "compress-disabled"), "{\"expected_compaction_revision\":0}");
        exchange(drift, "webShellCompressContext", 400,
                post(WEB_SHELL + "/sessions/compress").header(TENANT, workspaceTenant).principal(actor), "{}");
        exchange(drift, "webShellCompressContext", 409,
                post(WEB_SHELL + "/sessions/compress").header(TENANT, workspaceTenant).principal(actor),
                "{\"sessionId\":\"" + webBoundId + "\",\"idempotencyKey\":\"compress-web-disabled\","
                        + "\"expectedCompactionRevision\":0}");
        mvc.perform(post("/v1/agents/sessions/{id}/cwd", publicBoundId)
                        .header(TENANT, workspaceTenant).principal(actor)
                        .header(IDEMPOTENCY_KEY, "retired-cwd")
                        .contentType(MediaType.APPLICATION_JSON).content("{}"))
                .andExpect(status().isNotFound());
        mvc.perform(post(WEB_SHELL + "/sessions/cwd/change")
                        .header(TENANT, workspaceTenant).principal(actor)
                        .contentType(MediaType.APPLICATION_JSON).content("{}"))
                .andExpect(status().isNotFound());
        exchangeActions(drift, tenant);
        exchangeTasks(drift, tenant, otherTenant);
        String mcpCatalog = exchange(drift, "getSessionMcpCatalog", 200,
                get("/v1/agents/sessions/{id}/mcp-catalog", publicBoundId)
                        .header(TENANT, workspaceTenant).principal(actor), null);
        assertThat(json(mcpCatalog).path("servers")).isEmpty();
        String webMcp = exchange(drift, "queryWebShellSessionMcp", 200,
                post(WEB_SHELL + "/session-mcp/query").header(TENANT, workspaceTenant).principal(actor),
                "{\"sessionId\":\"" + publicBoundId + "\"}");
        assertThat(json(webMcp)).isEqualTo(json(mcpCatalog));
        String mcpManagement = exchange(drift, "getSessionMcpManagement", 200,
                get("/v1/agents/sessions/{id}/mcp-management", publicBoundId)
                        .header(TENANT, workspaceTenant).principal(actor), null);
        assertThat(json(mcpManagement).path("supported").asBoolean()).isFalse();
        exchange(drift, "queryWebShellSessionMcpManagement", 200,
                post(WEB_SHELL + "/session-mcp/management/query").header(TENANT, workspaceTenant).principal(actor),
                "{\"sessionId\":\"" + publicBoundId + "\"}");
        String mcpCommand = "{\"action\":\"restart\",\"serverId\":\"docs\",\"expectedRevision\":0}";
        exchange(drift, "submitSessionMcpManagement", 409,
                post("/v1/agents/sessions/{id}/mcp-management/commands", publicBoundId)
                        .header(TENANT, workspaceTenant).header("Idempotency-Key", "mcp-restart").principal(actor), mcpCommand);
        exchange(drift, "submitWebShellSessionMcpManagement", 409,
                post(WEB_SHELL + "/session-mcp/management/submit").header(TENANT, workspaceTenant).principal(actor),
                "{\"sessionId\":\"" + publicBoundId + "\",\"idempotencyKey\":\"mcp-restart\","
                        + mcpCommand.substring(1));
        String mcpOperation = "11111111-1111-4111-8111-111111111111";
        exchange(drift, "getSessionMcpManagementOperation", 409,
                get("/v1/agents/sessions/{id}/mcp-management/commands/{operation}", publicBoundId, mcpOperation)
                        .header(TENANT, workspaceTenant).principal(actor), null);
        exchange(drift, "queryWebShellSessionMcpManagementOperation", 409,
                post(WEB_SHELL + "/session-mcp/management/operations/query").header(TENANT, workspaceTenant).principal(actor),
                "{\"sessionId\":\"" + publicBoundId + "\",\"operationId\":\"" + mcpOperation + "\"}");
        exchange(drift, "queryWebShellSessionMcp", 401,
                post(WEB_SHELL + "/session-mcp/query").header(TENANT, workspaceTenant),
                "{\"sessionId\":\"" + publicBoundId + "\"}");
        exchange(drift, "queryWebShellSessionMcp", 404,
                post(WEB_SHELL + "/session-mcp/query").header(TENANT, otherTenant).principal(actor(otherTenant)),
                "{\"sessionId\":\"" + publicBoundId + "\"}");
        exchange(drift, "queryWebShellSessionMcp", 403,
                post(WEB_SHELL + "/session-mcp/query").header(TENANT, workspaceTenant).principal(actor(otherTenant)),
                "{\"sessionId\":\"" + publicBoundId + "\"}");
        exchange(drift, "queryWebShellSessionMcp", 400,
                post(WEB_SHELL + "/session-mcp/query").header(TENANT, workspaceTenant).principal(actor),
                "{}");
        exchange(drift, "getSessionMcpCatalog", 404,
                get("/v1/agents/sessions/{id}/mcp-catalog", publicBoundId)
                        .header(TENANT, otherTenant), null);
        exchange(drift, "getSessionMcpCatalog", 404,
                get("/v1/agents/sessions/{id}/mcp-catalog", publicBoundId)
                        .header(TENANT, workspaceTenant), null);
        exchange(drift, "getSessionMcpCatalog", 403,
                get("/v1/agents/sessions/{id}/mcp-catalog", publicBoundId)
                        .header(TENANT, workspaceTenant).principal(actor(otherTenant)), null);
        exchange(drift, "getSessionMcpCatalog", 400,
                get("/v1/agents/sessions/{id}/mcp-catalog", publicBoundId), null);
        String hookCatalog = exchange(drift, "getSessionHookCatalog", 200,
                get("/v1/agents/sessions/{id}/hook-catalog", publicBoundId)
                        .header(TENANT, workspaceTenant).principal(actor), null);
        assertThat(json(hookCatalog).path("catalogs")).isEmpty();
        exchange(drift, "getSessionHookCatalog", 404,
                get("/v1/agents/sessions/{id}/hook-catalog", publicBoundId)
                        .header(TENANT, otherTenant), null);
        exchange(drift, "getSessionHookCatalog", 404,
                get("/v1/agents/sessions/{id}/hook-catalog", publicBoundId)
                        .header(TENANT, workspaceTenant), null);
        exchange(drift, "getSessionHookCatalog", 403,
                get("/v1/agents/sessions/{id}/hook-catalog", publicBoundId)
                        .header(TENANT, workspaceTenant).principal(actor(otherTenant)), null);
        exchange(drift, "getSessionHookCatalog", 400,
                get("/v1/agents/sessions/{id}/hook-catalog", publicBoundId), null);
        exchangeTurns(drift, tenant, otherTenant);
        exchangeAgents(drift, tenant, otherTenant);
        exchangeChannels(drift, tenant, otherTenant);
        exchangeWorkspaceRegistration(drift, tenant);
        exchange(drift, "queryUserMessages", 404,
                get("/v1/agents/sessions/missing/user-messages").header(TENANT, tenant).principal(actor(tenant)), null);
        jdbc.update("INSERT INTO ma_user_message (tenant_id, session_id, message_id, sequence_number, revision,"
                        + " actor_id, input_json, state, turn_id, prompt_id, consumed_sequence)"
                        + " VALUES (?, ?, 'umsg_contract_consumed', 1, 2, ?, '[]', 'consumed', 'turn_contract', 'prompt_contract', 9)",
                workspaceTenant, publicBoundId, actor.actorId());
        jdbc.update("INSERT INTO ma_user_message (tenant_id, session_id, message_id, sequence_number, revision,"
                        + " actor_id, input_json, state)"
                        + " VALUES (?, ?, 'umsg_contract_withdrawn', 2, 2, ?, '[]', 'withdrawn')",
                workspaceTenant, publicBoundId, actor.actorId());
        JsonNode consumedReceipt = json(exchange(drift, "getUserMessage", 200,
                get("/v1/agents/sessions/{id}/user-messages/{msg}", publicBoundId, "umsg_contract_consumed")
                        .header(TENANT, workspaceTenant).principal(actor), null));
        assertThat(consumedReceipt.path("state").asText()).isEqualTo("consumed");
        assertThat(consumedReceipt.path("revision").asLong()).isEqualTo(2L);
        assertThat(consumedReceipt.path("turnId").asText()).isEqualTo("turn_contract");
        assertThat(consumedReceipt.path("consumedSequence").asLong()).isEqualTo(9L);
        assertThat(consumedReceipt.has("input")).isFalse();
        JsonNode withdrawnReceipt = json(exchange(drift, "getUserMessage", 200,
                get("/v1/agents/sessions/{id}/user-messages/{msg}", publicBoundId, "umsg_contract_withdrawn")
                        .header(TENANT, workspaceTenant).principal(actor), null));
        assertThat(withdrawnReceipt.path("state").asText()).isEqualTo("withdrawn");
        assertThat(withdrawnReceipt.path("revision").asLong()).isEqualTo(2L);
        assertThat(withdrawnReceipt.path("turnId").isNull()).isTrue();
        assertThat(withdrawnReceipt.path("consumedSequence").isNull()).isTrue();
        assertThat(withdrawnReceipt.has("input")).isFalse();
        exchange(drift, "getUserMessage", 404,
                get("/v1/agents/sessions/{id}/user-messages/{msg}", publicBoundId, "umsg_missing")
                        .header(TENANT, workspaceTenant).principal(actor), null);
        exchange(drift, "getUserMessage", 404,
                get("/v1/agents/sessions/missing/user-messages/umsg_missing")
                        .header(TENANT, tenant).principal(actor(tenant)), null);
        exchange(drift, "getUserMessage", 401,
                get("/v1/agents/sessions/{id}/user-messages/{msg}", publicBoundId, "umsg_contract_consumed")
                        .header(TENANT, workspaceTenant), null);
        exchange(drift, "getUserMessage", 403,
                get("/v1/agents/sessions/{id}/user-messages/{msg}", publicBoundId, "umsg_contract_consumed")
                        .header(TENANT, workspaceTenant).principal(actor(otherTenant)), null);
        exchange(drift, "getUserMessage", 400,
                get("/v1/agents/sessions/{id}/user-messages/{msg}", publicBoundId, "m".repeat(65))
                        .header(TENANT, workspaceTenant).principal(actor), null);
        exchange(drift, "commandUserMessages", 404,
                post("/v1/agents/sessions/missing/user-messages").header(TENANT, tenant).principal(actor(tenant)).header(IDEMPOTENCY_KEY, "queue-missing"),
                "{\"action\":\"resume\"}");
        exchange(drift, "webShellQueryUserMessages", 404,
                post(WEB_SHELL + "/user-messages/query").header(TENANT, tenant).principal(actor(tenant)), "{\"sessionId\":\"missing\"}");
        exchange(drift, "webShellCommandUserMessages", 404,
                post(WEB_SHELL + "/user-messages/command").header(TENANT, tenant).principal(actor(tenant)),
                "{\"sessionId\":\"missing\",\"idempotencyKey\":\"queue-missing\",\"command\":{\"action\":\"resume\"}}");
        seedDegradedExtensionConfiguration(workspaceTenant, publicBoundId);
        exchangeExtensions(drift, workspaceTenant, actor, publicBoundId);
        exchange(drift, "webShellSessionWorktreeOptions", 200,
                post(WEB_SHELL + "/workspaces/worktrees/options").header(TENANT, workspaceTenant).principal(actor),
                "{\"workspaceId\":\"ws-default\",\"cwdRelative\":\".\"}");
        exchange(drift, "webShellSessionWorktreeQuery", 200,
                post(WEB_SHELL + "/workspaces/worktrees/query").header(TENANT, workspaceTenant).principal(actor),
                "{\"workspaceId\":\"ws-default\"}");
        exchange(drift, "webShellSessionWorktreeInspect", 404,
                post(WEB_SHELL + "/workspaces/worktrees/inspect").header(TENANT, workspaceTenant).principal(actor),
                "{\"workspaceId\":\"ws-default\",\"worktreeId\":\"missing\"}");
        exchange(drift, "webShellSessionWorktreeCleanup", 404,
                post(WEB_SHELL + "/workspaces/worktrees/cleanup").header(TENANT, workspaceTenant).principal(actor),
                "{\"workspaceId\":\"ws-default\",\"worktreeId\":\"missing\",\"idempotencyKey\":\"cleanup\"}");
        String missingPrSession = "88888888-8888-4888-8888-888888888888";
        exchange(drift, "bindWebShellSessionPr", 404,
                post(WEB_SHELL + "/sessions/prs/bind").header(TENANT, tenant).principal(actor(tenant)),
                "{\"sessionId\":\"" + missingPrSession + "\",\"ref\":\"https://github.com/o/r/pull/1\"}");
        exchange(drift, "bindWebShellSessionPr", 400,
                post(WEB_SHELL + "/sessions/prs/bind").header(TENANT, tenant).principal(actor(tenant)),
                "{\"sessionId\":\"" + missingPrSession
                        + "\",\"ref\":null,\"url\":\"https://github.com/o/r/pull/1\",\"number\":1}");
        String emptyRefBody = exchange(drift, "bindWebShellSessionPr", 400,
                post(WEB_SHELL + "/sessions/prs/bind").header(TENANT, workspaceTenant).principal(actor),
                "{\"sessionId\":\"" + publicBoundId + "\",\"ref\":\"\","
                        + "\"url\":\"https://github.com/o/r/pull/1\",\"number\":1}");
        assertThat(json(emptyRefBody).at("/error/message").asText()).contains("ref");
        String fractionalNumberBind = exchange(drift, "bindWebShellSessionPr", 200,
                post(WEB_SHELL + "/sessions/prs/bind").header(TENANT, workspaceTenant).principal(actor),
                "{\"sessionId\":\"" + publicBoundId + "\","
                        + "\"url\":\"https://github.com/o/r/pull/46\",\"number\":46.0}");
        assertThat(json(fractionalNumberBind).path("prs").size()).isEqualTo(1);
        exchange(drift, "unbindWebShellSessionPr", 404,
                post(WEB_SHELL + "/sessions/prs/unbind").header(TENANT, tenant).principal(actor(tenant)),
                "{\"sessionId\":\"" + missingPrSession + "\",\"number\":1}");
        exchange(drift, "refreshWebShellSessionPrs", 404,
                post(WEB_SHELL + "/sessions/prs/refresh").header(TENANT, tenant).principal(actor(tenant)),
                "{\"sessionId\":\"" + missingPrSession + "\"}");
        exchange(drift, "webShellWorkspaceGitInspect", 404,
                post(WEB_SHELL + "/workspaces/git/inspect").header(TENANT, tenant).principal(actor(tenant)),
                "{\"sessionId\":\"" + missingPrSession + "\",\"operation\":\"changes\"}");
        assertThat(objectMapper.readTree(exchange(drift, "webShellWorkspaceGitMutate", 409,
                post(WEB_SHELL + "/workspaces/git/mutate").header(TENANT, tenant).principal(actor(tenant)),
                """
                {"operation":"createBranch","sessionId":"%s","requestId":"create","name":"topic",
                 "target":"%s","expectedHead":"%s","refsVersion":"%s"}
                """.formatted(missingPrSession, "a".repeat(64), "b".repeat(40), "c".repeat(64))))
                .path("error").path("code").asText()).isEqualTo("workspace_git_unsupported");
        assertThat(objectMapper.readTree(exchange(drift, "webShellWorkspaceGitClone", 409,
                post(WEB_SHELL + "/workspaces/git/clone").header(TENANT, tenant).principal(actor(tenant)),
                "{\"operation\":\"cloneStatus\",\"jobId\":\"0123456789abcdef0123456789abcdef\"}"))
                .path("error").path("code").asText()).isEqualTo("workspace_git_unsupported");
        exchange(drift, "webShellWorkspaceGitRead", 404,
                post(WEB_SHELL + "/workspaces/git/read").header(TENANT, tenant).principal(actor(tenant)),
                "{\"sessionId\":\"" + missingPrSession + "\",\"operation\":\"status\"}");
        exchange(drift, "webShellWorkspaceGitHubPrsList", 404,
                post(WEB_SHELL + "/workspaces/github/prs/list").header(TENANT, tenant).principal(actor(tenant)),
                "{\"workspaceId\":\"ws-missing\"}");
        String preview = "{\"workspaceId\":\"ws-missing\",\"version\":1,\"clientId\":\"client\",\"cwdRelative\":\".\"";
        exchange(drift, "webShellWorkspaceGitHubPrPreview", 404,
                post(WEB_SHELL + "/workspaces/github/prs/preview").header(TENANT, tenant).principal(actor(tenant)),
                preview + "}");
        exchange(drift, "webShellWorkspaceGitHubPrPreviewChecks", 404,
                post(WEB_SHELL + "/workspaces/github/prs/preview-checks").header(TENANT, tenant).principal(actor(tenant)),
                preview + ",\"previewId\":\"missing\",\"number\":1,\"headSha\":\"" + "a".repeat(40) + "\"}");
        exchange(drift, "webShellWorkspaceGitHubPrResolve", 404,
                post(WEB_SHELL + "/workspaces/github/prs/resolve").header(TENANT, tenant).principal(actor(tenant)),
                "{\"workspaceId\":\"ws-missing\",\"ref\":\"#1\"}");
        exchange(drift, "webShellWorkspaceGitHubPrFiles", 404,
                post(WEB_SHELL + "/workspaces/github/prs/files").header(TENANT, tenant).principal(actor(tenant)),
                "{\"workspaceId\":\"ws-missing\",\"number\":1}");
        exchange(drift, "webShellWorkspaceGitHubCredentialsStatus", 404,
                post(WEB_SHELL + "/workspaces/github/credentials/status").header(TENANT, tenant).principal(actor(tenant)),
                "{\"workspaceId\":\"ws-missing\"}");
        exchange(drift, "webShellWorkspaceGitHubCredentialsSet", 404,
                post(WEB_SHELL + "/workspaces/github/credentials/set").header(TENANT, tenant).principal(actor(tenant)),
                "{\"workspaceId\":\"ws-missing\",\"token\":\"ghp_contract_probe\"}");
        exchange(drift, "sessionWorktreeOptions", 200,
                get("/v1/agents/workspaces/ws-default/worktrees/options").header(TENANT, workspaceTenant).principal(actor), null);
        exchange(drift, "sessionWorktreeQuery", 200,
                get("/v1/agents/workspaces/ws-default/worktrees").header(TENANT, workspaceTenant).principal(actor), null);
        exchange(drift, "sessionWorktreeInspect", 404,
                get("/v1/agents/workspaces/ws-default/worktrees/missing").header(TENANT, workspaceTenant).principal(actor), null);
        exchange(drift, "sessionWorktreeCleanup", 404,
                post("/v1/agents/workspaces/ws-default/worktrees/missing/cleanup").header(TENANT, workspaceTenant).principal(actor)
                        .header(IDEMPOTENCY_KEY, "cleanup"), null);
        exchange(drift, "createPersonalMemoryStore", 503,
                post("/v1/agents/memory-stores").header(TENANT, tenant).principal(actor(tenant)), "{}");
        exchange(drift, "listPersonalMemoryStores", 503,
                get("/v1/agents/memory-stores").header(TENANT, tenant).principal(actor(tenant)), null);
        String sideSession = "11111111-1111-4111-8111-111111111111";
        String sideQuery = "22222222-2222-4222-8222-222222222222";
        String sideBase = "/v1/agents/sessions/" + sideSession + "/side-queries";
        exchange(drift, "createSessionSideQuery", 404,
                post(sideBase).header(TENANT, tenant).principal(actor(tenant)).header(IDEMPOTENCY_KEY, "side-probe"),
                "{\"kind\":\"btw\",\"question\":\"probe\"}");
        exchange(drift, "listSessionSideQueries", 404, get(sideBase).header(TENANT, tenant).principal(actor(tenant)), null);
        exchange(drift, "getSessionSideQueryContext", 404, get(sideBase + "/context").header(TENANT, tenant).principal(actor(tenant)), null);
        exchange(drift, "getSessionSideQuery", 404, get(sideBase + "/" + sideQuery).header(TENANT, tenant).principal(actor(tenant)), null);
        exchange(drift, "cancelSessionSideQuery", 404, post(sideBase + "/" + sideQuery + "/cancel").header(TENANT, tenant).principal(actor(tenant)), null);
        exchange(drift, "streamSessionSideQuery", 404, get(sideBase + "/" + sideQuery + "/events").header(TENANT, tenant).principal(actor(tenant)), null);
        for (String sideAction : List.of("create", "list", "context", "get", "cancel", "stream")) {
            String sideBody = sideAction.equals("create")
                    ? "{\"sessionId\":\"" + sideSession + "\",\"kind\":\"btw\",\"question\":\"probe\",\"idempotencyKey\":\"side-probe\"}"
                    : sideAction.equals("list") || sideAction.equals("context")
                            ? "{\"sessionId\":\"" + sideSession + "\"}"
                            : "{\"sessionId\":\"" + sideSession + "\",\"queryId\":\"" + sideQuery + "\"}";
            exchange(drift, sideAction + "WebShellSessionSideQuery", 404,
                    post(WEB_SHELL + "/session-side-queries/" + sideAction).header(TENANT, tenant).principal(actor(tenant)), sideBody);
        }
        String importId = "imp_0000000000000000";
        String importBase = "/v1/agents/session-imports";
        exchange(drift, "createSessionImport", 409,
                post(importBase).header(TENANT, tenant).principal(actor(tenant)).header(IDEMPOTENCY_KEY, "import-probe"),
                "{\"agent_id\":\"qwen-code\",\"source_format\":\"qwen-chat-record-jsonl/1\",\"expected_bytes\":16}");
        exchange(drift, "refreshSessionImportUploadUrls", 409,
                post(importBase + "/" + importId + "/upload-urls").header(TENANT, tenant).principal(actor(tenant)),
                "{\"part_numbers\":[1]}");
        exchange(drift, "startSessionImport", 409,
                post(importBase + "/" + importId + "/start").header(TENANT, tenant).principal(actor(tenant)),
                "{}");
        exchange(drift, "getSessionImport", 409,
                get(importBase + "/" + importId).header(TENANT, tenant).principal(actor(tenant)), null);
        exchange(drift, "cancelSessionImport", 409,
                post(importBase + "/" + importId + "/cancel").header(TENANT, tenant).principal(actor(tenant)), null);
        exchange(drift, "createWebShellSessionImport", 409,
                post(WEB_SHELL + "/session-imports/create").header(TENANT, tenant).principal(actor(tenant)),
                "{\"idempotencyKey\":\"import-probe\",\"agentId\":\"qwen-code\","
                        + "\"sourceFormat\":\"qwen-chat-record-jsonl/1\",\"expectedBytes\":16}");
        exchange(drift, "refreshWebShellSessionImportUploadUrls", 409,
                post(WEB_SHELL + "/session-imports/upload-urls").header(TENANT, tenant).principal(actor(tenant)),
                "{\"importId\":\"" + importId + "\",\"partNumbers\":[1]}");
        exchange(drift, "startWebShellSessionImport", 409,
                post(WEB_SHELL + "/session-imports/start").header(TENANT, tenant).principal(actor(tenant)),
                "{\"importId\":\"" + importId + "\"}");
        exchange(drift, "getWebShellSessionImport", 409,
                post(WEB_SHELL + "/session-imports/get").header(TENANT, tenant).principal(actor(tenant)),
                "{\"importId\":\"" + importId + "\"}");
        exchange(drift, "cancelWebShellSessionImport", 409,
                post(WEB_SHELL + "/session-imports/cancel").header(TENANT, tenant).principal(actor(tenant)),
                "{\"importId\":\"" + importId + "\"}");
        // The ticket route is mounted with the Broker; the web-terminal opt-in
        // is off here, so admission refuses with workspace_unavailable.
        exchange(drift, "webShellTerminalTicket", 409,
                post(WEB_SHELL + "/sessions/terminal-ticket").header(TENANT, tenant)
                        .principal(actor(tenant)),
                "{\"sessionId\":\"" + sessionId + "\",\"terminalId\":\"term-contract\"}");
        exchange(drift, "webShellExecute", 409,
                post(WEB_SHELL + "/sessions/shell").header(TENANT, tenant).principal(actor(tenant)),
                "{\"sessionId\":\"" + sessionId + "\",\"command\":\"printf probe\"}");
        exchange(drift, "registerWebShellClientFiles", 404,
                post(WEB_SHELL + "/client-files/register").header(TENANT, tenant).principal(actor(tenant)),
                "{\"sessionId\":\"" + sideSession + "\",\"connectionId\":\"conn-contract\"}");
        exchange(drift, "unregisterWebShellClientFiles", 404,
                post(WEB_SHELL + "/client-files/unregister").header(TENANT, tenant).principal(actor(tenant)),
                "{\"sessionId\":\"" + sideSession + "\"}");
        exchange(drift, "queryWebShellClientFilesStatus", 404,
                post(WEB_SHELL + "/client-files/status").header(TENANT, tenant).principal(actor(tenant)),
                "{\"sessionId\":\"" + sideSession + "\"}");
        exchange(drift, "streamWebShellClientFilesRequests", 404,
                post(WEB_SHELL + "/client-files/requests/stream").header(TENANT, tenant).principal(actor(tenant)),
                "{\"sessionId\":\"" + sideSession + "\",\"generation\":1}");
        exchange(drift, "respondWebShellClientFiles", 404,
                post(WEB_SHELL + "/client-files/responses").header(TENANT, tenant).principal(actor(tenant)),
                "{\"sessionId\":\"" + sideSession + "\",\"generation\":1,\"rpcRequestId\":\"probe\",\"responseJson\":\"{}\"}");
        exchange(drift, "webShellAcpTicket", 200,
                post(WEB_SHELL + "/acp/ticket").header(TENANT, tenant).principal(actor(tenant)), null);
        exchange(drift, "postAcpMessage", 200,
                post("/acp").header(TENANT, tenant).principal(actor(tenant)),
                "{\"jsonrpc\":\"2.0\",\"method\":\"initialize\",\"id\":1,\"params\":{\"protocolVersion\":1}}");
        exchange(drift, "streamAcpMessages", 404, get("/acp").header(TENANT, tenant)
                .header("Acp-Connection-Id", "missing-connection").principal(actor(tenant)), null);
        exchange(drift, "deleteAcpConnection", 404, delete("/acp").header(TENANT, tenant)
                .header("Acp-Connection-Id", "missing-connection").principal(actor(tenant)), null);
        exchange(drift, "queryManagedStatusSummary", 200,
                post(WEB_SHELL + "/status/summary").header(TENANT, tenant).principal(actor(tenant)),
                "{}");
        exchange(drift, "queryManagedStatusSessions", 200,
                post(WEB_SHELL + "/status/sessions/query").header(TENANT, tenant).principal(actor(tenant)),
                "{}");
        exchange(drift, "queryManagedStatusIncidents", 200,
                post(WEB_SHELL + "/status/incidents/query").header(TENANT, tenant).principal(actor(tenant)),
                "{}");
        exchange(drift, "retryManagedStatusChannelDeliveries", 404,
                post(WEB_SHELL + "/status/channel-deliveries/retry").header(TENANT, tenant).principal(actor(tenant)),
                "{\"channelId\":\"missing-channel\",\"deliveryId\":\"missing-delivery\",\"idempotencyKey\":\"contract-retry\"}");
        exchange(drift, "queryManagedStatusUsage", 200,
                post(WEB_SHELL + "/status/usage/query").header(TENANT, tenant).principal(actor(tenant)),
                "{\"range\":\"today\",\"heatmapDays\":365}");
        exchange(drift, "queryManagedStatusPerformance", 200,
                post(WEB_SHELL + "/status/performance/query").header(TENANT, tenant).principal(actor(tenant)),
                "{\"window\":\"1h\"}");
        assertThat(exercised).containsExactlyInAnyOrderElementsOf(
                CONTRACT.operations().stream()
                        .filter(operation -> !"planned".equals(
                                operation.status()))
                        .map(Operation::operationId).toList());
        assertKnownGaps(drift, "request", "response");
    }

    @Test
    void activityMeasurementsExtendEveryClosedDetailSchemaWithoutExposingPrivateEvidence() throws Exception {
        JsonNode fixture = json(Files.readString(Path.of("..", "..", "core", "src", "managed-runtime", "contracts", "managed-tool-measurements-v1.fixtures.json")));
        ObjectNode call = objectMapper.createObjectNode().put("id", "call").put("name", "edit");
        ObjectNode fact = com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedActivityDiagnostics.request("tenant", "session", "message", 0, call, 1, 1000);
        fact.set("measurements", com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedToolMeasurements.publicMeasurements(fixture.path("evidence"), 2));
        assertThat(CONTRACT.validate("/components/schemas/ManagedActivityInvocation", fact)).isEmpty();
        fact.put("_measurementEvidenceDigest", "a".repeat(64));
        assertThat(CONTRACT.validate("/components/schemas/ManagedActivityInvocation", fact)).isNotEmpty();
        for (String schema : List.of("ManagedActivityFilesPage", "ManagedActivitySkillsPage")) {
            assertThat(CONTRACT.node("/components/schemas/" + schema + "/properties/items/items/properties/measurements/$ref").asText())
                    .isEqualTo("#/components/schemas/ManagedActivityMeasurement");
        }
    }

    private void exchangeDiagnostics(Map<String, String> drift, String tenant, String otherTenant,
            java.security.Principal principal, String session) throws Exception {
        String[][] routes = {
                {"context-usage", "session-context-usage", "ContextUsage"},
                {"stats", "session-stats", "ModelStatistics"},
                {"resources", "session-resources", "Resources"},
                {"agent-trace", "session-agent-trace", "AgentTrace"},
                {"turn-timings", "session-turn-timings", "TurnTimings"}
        };
        for (String[] route : routes) {
            String path = "/v1/agents/sessions/{id}/" + route[0];
            String operation = "getSessionDiagnostic" + route[2];
            JsonNode self = json(exchange(drift, operation, 200,
                    get(path, session).header(TENANT, tenant).principal(principal), null));
            assertThat(self.has("rollup")).isFalse();
            exchange(drift, operation, 401, get(path, session).header(TENANT, tenant), null);
            exchange(drift, operation, 404,
                    get(path, session).header(TENANT, otherTenant).principal(actor(otherTenant)), null);
            String webPath = WEB_SHELL + "/" + route[1] + "/query";
            String webOperation = "querySessionDiagnostic" + route[2];
            String body = "{\"sessionId\":\"" + session + "\"}";
            JsonNode webSelf = json(exchange(drift, webOperation, 200,
                    post(webPath).header(TENANT, tenant).principal(principal), body));
            assertThat(webSelf.has("rollup")).isFalse();
            exchange(drift, webOperation, 401, post(webPath).header(TENANT, tenant), body);
            exchange(drift, webOperation, 400,
                    post(webPath).header(TENANT, tenant).principal(principal), "{}");
            if ("AgentTrace".equals(route[2]) || "TurnTimings".equals(route[2])) {
                for (String extra : List.of("\"unexpected\":true", "\"limit\":0", "\"limit\":101",
                        "\"cursor\":\"" + "a".repeat(257) + "\"")) {
                    exchange(drift, webOperation, 400,
                            post(webPath).header(TENANT, tenant).principal(principal),
                            body.substring(0, body.length() - 1) + "," + extra + "}");
                }
            }
            if ("TurnTimings".equals(route[2])) {
                exchange(drift, operation, 200,
                        get(path, session).header(TENANT, tenant).principal(principal)
                                .param("turn_id", "turn-missing"), null);
                exchange(drift, webOperation, 200,
                        post(webPath).header(TENANT, tenant).principal(principal),
                        "{\"sessionId\":\"" + session + "\",\"turnIds\":[\"turn-missing\"]}");
                exchange(drift, webOperation, 400,
                        post(webPath).header(TENANT, tenant).principal(principal),
                        "{\"sessionId\":\"" + session + "\",\"turnIds\":[\"\"]}");
            }
        }
        JsonNode timingsPublic = json(exchange(drift, "getSessionComponentTimings", 200,
                get("/v1/agents/sessions/{id}/component-timings", session)
                        .header(TENANT, tenant).principal(principal), null));
        assertThat(timingsPublic.path("schemaVersion").asInt()).isEqualTo(1);
        assertThat(timingsPublic.path("scope").asText()).isEqualTo("process_memory");
        exchange(drift, "getSessionComponentTimings", 401,
                get("/v1/agents/sessions/{id}/component-timings", session).header(TENANT, tenant), null);
        exchange(drift, "getSessionComponentTimings", 404,
                get("/v1/agents/sessions/{id}/component-timings", session)
                        .header(TENANT, otherTenant).principal(actor(otherTenant)), null);
        String timingsBody = "{\"sessionId\":\"" + session + "\"}";
        JsonNode timingsWeb = json(exchange(drift, "queryWebShellSessionComponentTimings", 200,
                post(WEB_SHELL + "/session-component-timings/query")
                        .header(TENANT, tenant).principal(principal), timingsBody));
        assertThat(timingsWeb.path("schemaVersion").asInt()).isEqualTo(1);
        assertThat(timingsWeb.path("scope").asText()).isEqualTo("process_memory");
        exchange(drift, "queryWebShellSessionComponentTimings", 401,
                post(WEB_SHELL + "/session-component-timings/query").header(TENANT, tenant), timingsBody);
        exchange(drift, "queryWebShellSessionComponentTimings", 400,
                post(WEB_SHELL + "/session-component-timings/query")
                        .header(TENANT, tenant).principal(principal), "{}");
        exchange(drift, "queryWebShellSessionComponentTimings", 400,
                post(WEB_SHELL + "/session-component-timings/query")
                        .header(TENANT, tenant).principal(principal),
                "{\"sessionId\":\"" + session + "\",\"unexpected\":true}");
        JsonNode timelinePublic = json(exchange(drift, "getSessionTurnTimeline", 200,
                get("/v1/agents/sessions/{id}/turn-timeline", session)
                        .header(TENANT, tenant).principal(principal), null));
        assertThat(timelinePublic.path("schemaVersion").asInt()).isEqualTo(1);
        assertThat(timelinePublic.path("sessionId").asText()).isEqualTo(session);
        exchange(drift, "getSessionTurnTimeline", 401,
                get("/v1/agents/sessions/{id}/turn-timeline", session).header(TENANT, tenant), null);
        exchange(drift, "getSessionTurnTimeline", 404,
                get("/v1/agents/sessions/{id}/turn-timeline", session)
                        .header(TENANT, otherTenant).principal(actor(otherTenant)), null);
        JsonNode timelineWeb = json(exchange(drift, "queryWebShellSessionTurnTimeline", 200,
                post(WEB_SHELL + "/session-turn-timeline/query")
                        .header(TENANT, tenant).principal(principal), timingsBody));
        assertThat(timelineWeb.path("schemaVersion").asInt()).isEqualTo(1);
        assertThat(timelineWeb.path("sessionId").asText()).isEqualTo(session);
        exchange(drift, "queryWebShellSessionTurnTimeline", 401,
                post(WEB_SHELL + "/session-turn-timeline/query").header(TENANT, tenant), timingsBody);
        exchange(drift, "queryWebShellSessionTurnTimeline", 400,
                post(WEB_SHELL + "/session-turn-timeline/query")
                        .header(TENANT, tenant).principal(principal), "{}");
        exchange(drift, "queryWebShellSessionTurnTimeline", 400,
                post(WEB_SHELL + "/session-turn-timeline/query")
                        .header(TENANT, tenant).principal(principal),
                "{\"sessionId\":\"" + session + "\",\"unexpected\":true}");
        for (String suffix : List.of("activity-stats", "activity")) {
            boolean statistics = "activity-stats".equals(suffix);
            String operation = statistics ? "SessionActivityStatistics" : "SessionActivity";
            String path = "/v1/agents/sessions/{id}/" + suffix;
            var read = get(path, session).header(TENANT, tenant).principal(principal);
            if (!statistics) {
                read.param("kind", "tools");
            }
            assertThat(json(exchange(drift, "get" + operation, 200, read, null)).has("rollup")).isFalse();
            var unauthorized = get(path, session).header(TENANT, tenant);
            if (!statistics) {
                unauthorized.param("kind", "tools");
            }
            exchange(drift, "get" + operation, 401, unauthorized, null);
            String body = "{\"sessionId\":\"" + session + "\"" + (statistics ? "}" : ",\"kind\":\"tools\"}");
            String web = WEB_SHELL + "/session-" + suffix + "/query";
            JsonNode webSelf = json(exchange(drift, "query" + operation, 200,
                    post(web).header(TENANT, tenant).principal(principal), body));
            assertThat(webSelf.has("rollup")).isFalse();
            exchange(drift, "query" + operation, 401, post(web).header(TENANT, tenant), body);
            exchange(drift, "query" + operation, 400, post(web).header(TENANT, tenant).principal(principal), "{}");
        }
        for (String suffix : List.of("stats", "activity-stats")) {
            String operation = "stats".equals(suffix) ? "SessionDiagnosticModelStatistics" : "SessionActivityStatistics";
            String path = "/v1/agents/sessions/{id}/" + suffix;
            String web = WEB_SHELL + "/session-" + suffix + "/query";
            JsonNode nullScope = json(exchange(drift, "query" + operation, 200,
                    post(web).header(TENANT, tenant).principal(principal),
                    "{\"sessionId\":\"" + session + "\",\"includeChildren\":null}"));
            assertThat(nullScope.has("rollup")).isFalse();
            for (boolean includeChildren : List.of(false, true)) {
                JsonNode read = json(exchange(drift, "get" + operation, 200,
                        get(path, session).header(TENANT, tenant).principal(principal)
                                .param("include_children", Boolean.toString(includeChildren)), null));
                JsonNode query = json(exchange(drift, "query" + operation, 200,
                        post(web).header(TENANT, tenant).principal(principal),
                        "{\"sessionId\":\"" + session + "\",\"includeChildren\":" + includeChildren + "}"));
                assertThat(read.has("rollup")).isEqualTo(includeChildren);
                assertThat(query.path("rollup")).isEqualTo(read.path("rollup"));
                if (includeChildren) {
                    assertThat(read.at("/rollup/scope").asText()).isEqualTo("subtree");
                }
            }
            // The GET binding is snake_case only. A camelCase query param must be
            // ignored (self only), so a later @RequestParam alias cannot silently
            // enable 64-session traversal while drifting from the published contract.
            // The third GET that binds include_children (actions) is pinned the same
            // way in exchangeActions, where child aggregation is observable.
            JsonNode camel = json(exchange(drift, "get" + operation, 200,
                    get(path, session).header(TENANT, tenant).principal(principal)
                            .param("includeChildren", "true"), null));
            assertThat(camel.has("rollup")).isFalse();
            // The published additionalProperties:false contract is enforced by
            // WebShellDiagnosticStatsRequest.rejectUnknown on both POST routes.
            exchange(drift, "query" + operation, 400,
                    post(web).header(TENANT, tenant).principal(principal),
                    "{\"sessionId\":\"" + session + "\",\"unexpected\":1}");
        }
        JsonNode publicHealth = json(exchange(drift, "getManagedModelHealth", 200,
                get("/v1/agents/model-health").header(TENANT, tenant).principal(principal), null));
        assertThat(publicHealth.path("v").asInt()).isEqualTo(1);
        assertThat(publicHealth.path("routes").isArray()).isTrue();
        exchange(drift, "getManagedModelHealth", 401,
                get("/v1/agents/model-health").header(TENANT, tenant), null);
        exchange(drift, "getManagedModelHealth", 400,
                get("/v1/agents/model-health").header(TENANT, tenant).principal(principal)
                        .param("workspace_id", "   "), null);
        exchange(drift, "getManagedModelHealth", 404,
                get("/v1/agents/model-health").header(TENANT, tenant).principal(principal)
                        .param("workspace_id", "missing-workspace"), null);
        JsonNode webHealth = json(exchange(drift, "queryManagedModelHealth", 200,
                post(WEB_SHELL + "/model-health/query").header(TENANT, tenant).principal(principal), "{}"));
        assertThat(webHealth.path("v").asInt()).isEqualTo(1);
        assertThat(webHealth.path("routes").isArray()).isTrue();
        exchange(drift, "queryManagedModelHealth", 200,
                post(WEB_SHELL + "/model-health/query").header(TENANT, tenant).principal(principal), null);
        exchange(drift, "queryManagedModelHealth", 401,
                post(WEB_SHELL + "/model-health/query").header(TENANT, tenant), "{}");
        exchange(drift, "queryManagedModelHealth", 400,
                post(WEB_SHELL + "/model-health/query").header(TENANT, tenant).principal(principal),
                "{\"workspaceId\":\"   \"}");
        exchange(drift, "queryManagedModelHealth", 400,
                post(WEB_SHELL + "/model-health/query").header(TENANT, tenant).principal(principal),
                "{\"unexpected\":true}");
        exchange(drift, "queryManagedModelHealth", 404,
                post(WEB_SHELL + "/model-health/query").header(TENANT, tenant).principal(principal),
                "{\"workspaceId\":\"missing-workspace\"}");
    }

    private void exchangeWorkspaceRegistration(Map<String, String> drift, String tenant) throws Exception {
        var owner = actor(tenant);
        JsonNode nodes = json(exchange(drift, "webShellQueryRuntimeNodes", 200,
                post(WEB_SHELL + "/runtime-nodes/query").header(TENANT, tenant).principal(owner), null));
        assertThat(nodes.path("supported").asBoolean()).isFalse();
        assertThat(nodes.path("data")).isEmpty();
        String directory = "{\"nodeId\":\"mac\",\"path\":\"/work/project\"}";
        String create = """
                {"nodeId":"mac","path":"/work/project","displayName":"Project",
                 "idempotencyKey":"contract-registration","requestId":"registration-trace"}
                """;
        for (String code : List.of(
                exchange(drift, "webShellCheckWorkspaceDirectory", 404,
                        post(WEB_SHELL + "/workspaces/check-directory").header(TENANT, tenant).principal(owner), directory),
                exchange(drift, "webShellRegisterWorkspace", 404,
                        post(WEB_SHELL + "/workspaces/register").header(TENANT, tenant).principal(owner), create))) {
            assertThat(json(code).at("/error/code").asText()).isEqualTo("ssh_runtime_disabled");
        }
        exchange(drift, "webShellGetWorkspaceOperation", 404,
                post(WEB_SHELL + "/workspaces/operations/get").header(TENANT, tenant).principal(owner),
                "{\"operationId\":\"missing\"}");
        exchange(drift, "webShellQueryRuntimeNodes", 401,
                post(WEB_SHELL + "/runtime-nodes/query").header(TENANT, tenant), null);
        exchange(drift, "webShellCheckWorkspaceDirectory", 401,
                post(WEB_SHELL + "/workspaces/check-directory").header(TENANT, tenant), directory);
        exchange(drift, "webShellRegisterWorkspace", 401,
                post(WEB_SHELL + "/workspaces/register").header(TENANT, tenant), create);
        exchange(drift, "webShellGetWorkspaceOperation", 401,
                post(WEB_SHELL + "/workspaces/operations/get").header(TENANT, tenant), "{\"operationId\":\"missing\"}");
    }

    @Test
    void localPathContractRequiresExplicitImportCapability() throws Exception {
        String tenant = UUID.randomUUID().toString();
        Map<String, String> drift = new TreeMap<>();
        assertThat(json(exchange(drift, "webShellCreateWorkspace", 409,
                post(WEB_SHELL + "/workspaces/create").header(TENANT, tenant).principal(actor(tenant)),
                "{\"displayName\":\"Project\",\"idempotencyKey\":\"local\",\"localPath\":\"/not-admitted\"}"))
                .at("/error/code").asText()).isEqualTo("workspace_creation_unavailable");
        assertThat(json(exchange(drift, "queryWebShellWorkspaceDirectories", 409,
                post(WEB_SHELL + "/workspaces/directories/query").header(TENANT, tenant).principal(actor(tenant)),
                "{\"localPath\":\"\"}"))
                .at("/error/code").asText()).isEqualTo("workspace_creation_unavailable");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt WHERE tenant_id = ?",
                Integer.class, tenant)).isZero();
        assertThat(drift).isEmpty();
    }

    @Test
    void localWorkspaceCreationRejectsRemotePayloadsBeforeAdmission() throws Exception {
        String tenant = UUID.randomUUID().toString();
        Map<String, String> drift = new TreeMap<>();
        for (String extra : List.of(
                ",\"nodeId\":\"mac\",\"path\":\"/work/project\"",
                ",\"nodeId\":null,\"path\":\"/work/project\"",
                ",\"nodeId\":null", ",\"path\":null")) {
            String body = "{\"displayName\":\"Remote\",\"idempotencyKey\":\"original\"" + extra + "}";
            assertThat(json(exchange(drift, "webShellCreateWorkspace", 400,
                    post(WEB_SHELL + "/workspaces/create").header(TENANT, tenant).principal(actor(tenant)), body))
                    .at("/error/code").asText()).isEqualTo("invalid_request");
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt WHERE tenant_id = ?"
                + " AND namespace = 'WORKSPACE_CREATE'", Integer.class, tenant)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace WHERE tenant_id = ?",
                Integer.class, tenant)).isZero();
        assertThat(drift).isEmpty();
    }

    @Test
    void sshRegistrationOperationsStayActorOwnedWhenNewAdmissionIsDisabled() throws Exception {
        String tenant = UUID.randomUUID().toString();
        var operation = sshWorkspaces.begin(tenant, "actor-a", "original", "mac", "/work/project", "Project");
        var intent = sshWorkspaces.claim(tenant, "actor-a", operation.operationId(), "fixture");
        // D7-2: only a reserved registration parks recovery_blocked.
        sshWorkspaces.reserve(intent, "fixture", SurfaceAdmissionAcceptanceTest.reservedRegistration(intent, tenant));
        sshWorkspaces.fail(intent, "fixture", "ssh_runtime_identity_conflict", false);
        String body = objectMapper.writeValueAsString(Map.of("operationId", operation.operationId()));
        Map<String, String> drift = new TreeMap<>();
        JsonNode saved = json(exchange(drift, "webShellGetWorkspaceOperation", 200,
                post(WEB_SHELL + "/workspaces/operations/get").header(TENANT, tenant).principal(actor(tenant)), body));
        assertThat(saved.path("operationId").asText()).isEqualTo(operation.operationId());
        assertThat(saved.path("status").asText()).isEqualTo("recovery_blocked");
        assertThat(saved.path("replayed").asBoolean()).isTrue();
        for (var request : List.of(
                post(WEB_SHELL + "/workspaces/operations/get").header(TENANT, tenant).principal(actor(tenant, "actor-b")),
                post(WEB_SHELL + "/workspaces/operations/get").header(TENANT, tenant.substring(0, 30) + "-other").principal(actor(tenant.substring(0, 30) + "-other")))) {
            assertThat(json(exchange(drift, "webShellGetWorkspaceOperation", 404, request, body))
                    .at("/error/code").asText()).isEqualTo("operation_not_found");
        }
        assertThat(drift).isEmpty();
    }

    @Test
    void sshRegistrationSuccessResponsesMatchTheContractWithoutConnectingToSsh() throws Exception {
        String tenant = "contract-ssh-proxy";
        SshWorkspaceService ssh = mock(SshWorkspaceService.class);
        when(ssh.list(tenant, "actor-a")).thenReturn(new SshWorkspaceService.NodePage(true,
                List.of(new SshWorkspaceService.NodeSummary("mac", "Build Mac"))));
        when(ssh.check(tenant, "actor-a", "mac", "/work/project"))
                .thenReturn(new SshWorkspaceService.Directory("mac", "/work/project", "darwin"));
        when(ssh.create(tenant, "actor-a", "mac", "/work/project", "Project", "original"))
                .thenReturn(new JdbcSshWorkspaceStore.Operation("registration", "workspace_create", "pending", null, null, false));
        MockMvc proxy = MockMvcBuilders.standaloneSetup(new SshWorkspaceController(ssh))
                .setCustomArgumentResolvers(new TenantContextArgumentResolver())
                .setControllerAdvice(new ApiExceptionHandler())
                .setMessageConverters(new MappingJackson2HttpMessageConverter(objectMapper))
                .addFilters(new RequestIdFilter(), new TenantContextFilter(objectMapper)).build();
        Map<String, String> drift = new TreeMap<>();
        exchange(proxy, drift, "webShellQueryRuntimeNodes", 200,
                post(WEB_SHELL + "/runtime-nodes/query").header(TENANT, tenant).principal(actor(tenant)), null);
        exchange(proxy, drift, "webShellCheckWorkspaceDirectory", 200,
                post(WEB_SHELL + "/workspaces/check-directory").header(TENANT, tenant).principal(actor(tenant)),
                "{\"nodeId\":\"mac\",\"path\":\"/work/project\"}");
        exchange(proxy, drift, "webShellRegisterWorkspace", 202,
                post(WEB_SHELL + "/workspaces/register").header(TENANT, tenant).principal(actor(tenant)),
                """
                {"nodeId":"mac","path":"/work/project","displayName":"Project",
                 "idempotencyKey":"original","requestId":"create-registration-trace"}
                """);
        for (String status : List.of("pending", "running", "completed", "failed", "cancelled", "recovery_blocked")) {
            when(ssh.get(tenant, "actor-a", "registration")).thenReturn(new JdbcSshWorkspaceStore.Operation(
                    "registration", "workspace_create", status, "completed".equals(status) ? "workspace" : null,
                    "recovery_blocked".equals(status) ? "ssh_runtime_identity_conflict" : null, true));
            exchange(proxy, drift, "webShellGetWorkspaceOperation", 200,
                    post(WEB_SHELL + "/workspaces/operations/get").header(TENANT, tenant).principal(actor(tenant)),
                    "{\"operationId\":\"registration\"}");
        }
        verify(ssh).check(tenant, "actor-a", "mac", "/work/project");
        verify(ssh).create(tenant, "actor-a", "mac", "/work/project", "Project", "original");
        assertThat(drift).isEmpty();
    }

    private void exchangeActions(Map<String, String> drift, String tenant) throws Exception {
        String session = json(exchange(drift, "createSession", 202,
                post("/v1/agents/sessions").principal(actor(tenant)).header(TENANT, tenant)
                        .header(IDEMPOTENCY_KEY, "actions-contract"),
                "{\"agent_id\":\"qwen-code\",\"input\":[]}")).path("id").asText();
        legacyState(tenant, session);
        jdbc.update("UPDATE ma_session SET creator_actor_key=? WHERE tenant_id=? AND session_id=?",
                "actor-a", tenant, session);
        ActionJournal journal = new ActionJournal(sessionStore, tenant, session,
                System.currentTimeMillis(), System.currentTimeMillis() + 600000);
        journal.change("requested", null);
        var actor = actor(tenant);
        String path = "/v1/agents/sessions/" + session + "/actions";
        exchange(drift, "listSessionActions", 200, get(path).header(TENANT, tenant), null);
        // The actions GET binds include_children too, so the camelCase-ignore guard
        // must cover it: a child with a pending action makes snake_case aggregation
        // observable, and a camelCase param must leave the list self-only.
        jdbc.update("UPDATE ma_session SET public_child_agents_version=1"
                + " WHERE tenant_id=? AND session_id=?", tenant, session);
        String child = UUID.randomUUID().toString();
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status,"
                + " gmt_create, gmt_modified, workspace_id, workspace_generation, workspace_storage_id,"
                + " cwd_relative, context_config_ref, context_revision, workspace_config_ref,"
                + " workspace_policy_ref, creator_actor_key, owner_actor_key, owner_only, session_kind,"
                + " parent_session_id, root_session_id, parent_child_run_id, child_depth,"
                + " public_child_agents_version, is_publication_retention_registered)"
                + " SELECT tenant_id, ?, agent_id, status, gmt_create, gmt_modified, workspace_id,"
                + " workspace_generation, workspace_storage_id, cwd_relative, context_config_ref,"
                + " context_revision, workspace_config_ref, workspace_policy_ref, creator_actor_key,"
                + " owner_actor_key, owner_only, session_kind, ?, ?, ?, 1, 1, 1"
                + " FROM ma_session WHERE tenant_id=? AND session_id=?",
                child, session, session, "run-actions-camel", tenant, session);
        legacyState(tenant, child);
        ActionJournal childJournal = new ActionJournal(sessionStore, tenant, child,
                System.currentTimeMillis(), System.currentTimeMillis() + 600000);
        childJournal.change("requested", null);
        JsonNode snake = json(exchange(drift, "listSessionActions", 200,
                get(path).header(TENANT, tenant).principal(actor)
                        .param("include_children", "true"), null));
        assertThat(snake.toString()).contains(child);
        JsonNode camel = json(exchange(drift, "listSessionActions", 200,
                get(path).header(TENANT, tenant).principal(actor)
                        .param("includeChildren", "true"), null));
        assertThat(camel.toString()).doesNotContain(child);
        JsonNode plain = json(exchange(drift, "listSessionActions", 200,
                get(path).header(TENANT, tenant).principal(actor), null));
        assertThat(camel).isEqualTo(plain);
        exchange(drift, "getSessionAction", 200, get(path + "/" + journal.id).header(TENANT, tenant), null);
        String lookup = "{\"sessionId\":\"%s\",\"actionId\":\"%s\"}".formatted(session, journal.id);
        exchange(drift, "queryWebShellActions", 200, post(WEB_SHELL + "/actions/query").header(TENANT, tenant),
                "{\"sessionId\":\"%s\"}".formatted(session));
        exchange(drift, "queryWebShellActionsBatch", 200, post(WEB_SHELL + "/actions/query-batch").header(TENANT, tenant),
                "{\"targets\":[{\"sessionId\":\"%s\"},{\"sessionId\":\"%s\"}]}".formatted(session, UUID.randomUUID()));
        exchange(drift, "getWebShellAction", 200, post(WEB_SHELL + "/actions/get").header(TENANT, tenant), lookup);
        String body = "{\"kind\":\"permission\",\"input_revision\":1,\"policy_revision\":\"hosted-tool-approval/1\",\"option_id\":\"allow\"}";
        exchange(drift, "respondToSessionAction", 202, post(path + "/" + journal.id + "/responses")
                .header(TENANT, tenant).principal(actor).header(IDEMPOTENCY_KEY, "contract-answer"), body);
        exchange(drift, "respondWebShellAction", 202, post(WEB_SHELL + "/actions/respond").header(TENANT, tenant).principal(actor),
                "{\"sessionId\":\"%s\",\"actionId\":\"%s\",\"requestId\":\"action-trace\",\"idempotencyKey\":\"contract-answer\",\"response\":{\"kind\":\"permission\",\"inputRevision\":1,\"policyRevision\":\"hosted-tool-approval/1\",\"optionId\":\"allow\"}}".formatted(session, journal.id));
        jdbc.update("UPDATE ma_operation SET state='FAILED', phase='SETTLED', delivery_state='CONFIRMED',"
                        + " admission_stage='JAVA_DURABLE', receipt_id='rcpt-contract-fail',"
                        + " failure_code='action_response_delivery_failed', completed_at=?"
                        + " WHERE tenant_id=? AND session_id=? AND action_id=? AND operation_kind='ACTION_RESPONSE'",
                System.currentTimeMillis(), tenant, session, journal.id);
        JsonNode failedPublicList = json(exchange(drift, "listSessionActions", 200,
                get(path).header(TENANT, tenant), null));
        assertThat(failedPublicList.at("/data/0/response_failure_code").asText())
                .isEqualTo("action_response_delivery_failed");
        JsonNode failedPublicGet = json(exchange(drift, "getSessionAction", 200,
                get(path + "/" + journal.id).header(TENANT, tenant), null));
        assertThat(failedPublicGet.path("response_failure_code").asText())
                .isEqualTo("action_response_delivery_failed");
        JsonNode failedWebList = json(exchange(drift, "queryWebShellActions", 200,
                post(WEB_SHELL + "/actions/query").header(TENANT, tenant),
                "{\"sessionId\":\"%s\"}".formatted(session)));
        assertThat(failedWebList.at("/data/0/responseFailureCode").asText())
                .isEqualTo("action_response_delivery_failed");
        JsonNode failedWebGet = json(exchange(drift, "getWebShellAction", 200,
                post(WEB_SHELL + "/actions/get").header(TENANT, tenant), lookup));
        assertThat(failedWebGet.path("responseFailureCode").asText())
                .isEqualTo("action_response_delivery_failed");
        journal.change("cancelled", null);
    }

    /**
     * Commits a settled and a pending monitor for a new Session through its
     * Session store, then reads them back on both surfaces.
     */
    private void exchangeTasks(Map<String, String> drift, String tenant,
            String otherTenant) throws Exception {
        String sessionId = json(mvc.perform(post("/v1/agents/sessions").principal(actor(tenant))
                        .header(TENANT, tenant)
                        .header(IDEMPOTENCY_KEY, "contract-tasks")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"agent_id\":\"qwen-code\"}"))
                .andReturn().getResponse()
                .getContentAsString(StandardCharsets.UTF_8)).get("id")
                .asText();
        legacyState(tenant, sessionId);
        ExtensionRecordJournal journal = new ExtensionRecordJournal(
                sessionStore, tenant, "workspace-contract", sessionId).open();
        JsonNode chain = ManagedExtensionProjectionContractTest.fixtures()
                .required("monitorChainCases").get(0).required("revisions");
        for (int index = 0; index < chain.size(); index++) {
            journal.commitMonitor("monitor-1:" + index,
                    chain.get(index).required("monitorRun"),
                    chain.get(index).required("occurredAt").longValue());
        }
        journal.commitMonitor("monitor-2:0", ((ObjectNode) chain.get(0)
                .required("monitorRun").deepCopy())
                .put("monitorId", "monitor-2"), 99_000);

        JsonNode page = json(exchange(drift, "listSessionTasks", 200,
                get("/v1/agents/sessions/{id}/tasks", sessionId)
                        .param("limit", "1").header(TENANT, tenant), null));
        assertThat(page.at("/data/0/state").asText()).isEqualTo("pending");
        String taskId = page.at("/data/0/id").asText();
        JsonNode rest = json(exchange(drift, "listSessionTasks", 200,
                get("/v1/agents/sessions/{id}/tasks", sessionId)
                        .param("cursor", page.get("next_cursor").asText())
                        .header(TENANT, tenant), null));
        assertThat(rest.at("/data/0/state").asText()).isEqualTo("cancelled");
        assertThat(rest.get("has_more").asBoolean()).isFalse();
        exchange(drift, "listSessionTasks", 400,
                get("/v1/agents/sessions/{id}/tasks", sessionId)
                        .param("cursor", "bad").header(TENANT, tenant), null);
        exchange(drift, "listSessionTasks", 400,
                get("/v1/agents/sessions/{id}/tasks", sessionId)
                        .param("limit", "0").header(TENANT, tenant), null);
        exchange(drift, "listSessionTasks", 404,
                get("/v1/agents/sessions/{id}/tasks", sessionId)
                        .header(TENANT, otherTenant), null);
        exchange(drift, "listSessionTasks", 403,
                get("/v1/agents/sessions/{id}/tasks", sessionId)
                        .header(TENANT, tenant)
                        .principal(actor(otherTenant)), null);
        exchange(drift, "getSessionTask", 200,
                get("/v1/agents/sessions/{id}/tasks/{task}", sessionId,
                        rest.at("/data/0/id").asText()).header(TENANT, tenant),
                null);
        exchange(drift, "getSessionTask", 404,
                get("/v1/agents/sessions/{id}/tasks/{task}", sessionId,
                        "task_missing").header(TENANT, tenant), null);
        exchange(drift, "getSessionTask", 400,
                get("/v1/agents/sessions/{id}/tasks/{task}", sessionId,
                        taskId), null);
        exchange(drift, "getSessionTask", 403,
                get("/v1/agents/sessions/{id}/tasks/{task}", sessionId,
                        taskId).header(TENANT, tenant)
                        .principal(actor(otherTenant)), null);
        exchange(drift, "queryWebShellTasks", 200,
                post(WEB_SHELL + "/tasks/query").header(TENANT, tenant),
                "{\"sessionId\":\"%s\",\"limit\":1}".formatted(sessionId));
        exchange(drift, "queryWebShellTasks", 400,
                post(WEB_SHELL + "/tasks/query").header(TENANT, tenant),
                "{\"sessionId\":\"%s\",\"limit\":0}".formatted(sessionId));
        exchange(drift, "queryWebShellTasks", 404,
                post(WEB_SHELL + "/tasks/query").header(TENANT, otherTenant),
                "{\"sessionId\":\"%s\"}".formatted(sessionId));
        exchange(drift, "queryWebShellTasks", 403,
                post(WEB_SHELL + "/tasks/query").header(TENANT, tenant)
                        .principal(actor(otherTenant)),
                "{\"sessionId\":\"%s\"}".formatted(sessionId));
        exchange(drift, "getWebShellTask", 200,
                post(WEB_SHELL + "/tasks/get").header(TENANT, tenant),
                "{\"sessionId\":\"%s\",\"taskId\":\"%s\"}"
                        .formatted(sessionId, taskId));
        exchange(drift, "getWebShellTask", 404,
                post(WEB_SHELL + "/tasks/get").header(TENANT, tenant),
                "{\"sessionId\":\"%s\",\"taskId\":\"task_missing\"}"
                        .formatted(sessionId));
        exchange(drift, "getWebShellTask", 400,
                post(WEB_SHELL + "/tasks/get").header(TENANT, tenant),
                "{\"sessionId\":\"%s\"}".formatted(sessionId));
        exchange(drift, "getWebShellTask", 403,
                post(WEB_SHELL + "/tasks/get").header(TENANT, tenant)
                        .principal(actor(otherTenant)),
                "{\"sessionId\":\"%s\",\"taskId\":\"%s\"}"
                        .formatted(sessionId, taskId));

        String eventsPath = "/v1/agents/sessions/" + sessionId + "/tasks/"
                + taskId + "/events";
        JsonNode events = json(exchange(drift, "listSessionTaskEvents", 200,
                get(eventsPath).header(TENANT, tenant), null));
        assertThat(events.get("data")).hasSize(1);
        assertThat(events.at("/data/0/type").asText())
                .isEqualTo("state_changed");
        assertThat(events.at("/data/0/state").asText()).isEqualTo("pending");
        assertThat(events.get("has_more").asBoolean()).isFalse();
        assertThat(events.get("next_cursor").isTextual()).isTrue();
        JsonNode taskView = json(exchange(drift, "getSessionTask", 200,
                get("/v1/agents/sessions/{id}/tasks/{task}", sessionId,
                        taskId).header(TENANT, tenant), null));
        assertThat(taskView.get("output_cursor").isTextual()).isTrue();
        exchange(drift, "listSessionTaskEvents", 400,
                get(eventsPath).param("after", "bad").header(TENANT, tenant),
                null);
        String otherTask = rest.at("/data/0/id").asText();
        exchange(drift, "listSessionTaskEvents", 400,
                get("/v1/agents/sessions/{id}/tasks/{task}/events", sessionId,
                        otherTask)
                        .param("after", events.at("/data/0/cursor").asText())
                        .header(TENANT, tenant),
                null);
        exchange(drift, "listSessionTaskEvents", 400,
                get(eventsPath).param("limit", "0").header(TENANT, tenant),
                null);
        exchange(drift, "listSessionTaskEvents", 404,
                get(eventsPath).header(TENANT, otherTenant), null);
        exchange(drift, "listSessionTaskEvents", 403,
                get(eventsPath).header(TENANT, tenant)
                        .principal(actor(otherTenant)),
                null);
        exchange(drift, "listSessionTaskEvents", 404,
                get("/v1/agents/sessions/{id}/tasks/{task}/events", sessionId,
                        "task_missing").header(TENANT, tenant),
                null);
        taskEvents.expireThrough(tenant, sessionId, taskId, 1);
        exchange(drift, "listSessionTaskEvents", 409,
                get(eventsPath)
                        .param("after", ManagedTaskEventStore.encodeCursor(tenant, sessionId, taskId, 0))
                        .header(TENANT, tenant),
                null);
        exchange(drift, "listSessionTaskEvents", 200,
                get(eventsPath)
                        .param("after", ManagedTaskEventStore.encodeCursor(tenant, sessionId, taskId, 1))
                        .header(TENANT, tenant),
                null);

        JsonNode webShellEvents = json(exchange(drift,
                "queryWebShellTaskEvents", 200,
                post(WEB_SHELL + "/tasks/events/query").header(TENANT,
                        tenant),
                "{\"sessionId\":\"%s\",\"taskId\":\"%s\"}"
                        .formatted(sessionId, taskId)));
        assertThat(webShellEvents.get("data")).isEmpty();
        assertThat(webShellEvents.get("nextCursor").isTextual()).isTrue();
        exchange(drift, "queryWebShellTaskEvents", 400,
                post(WEB_SHELL + "/tasks/events/query").header(TENANT,
                        tenant),
                "{\"sessionId\":\"%s\",\"taskId\":\"%s\",\"after\":\"bad\"}"
                        .formatted(sessionId, taskId));
        exchange(drift, "queryWebShellTaskEvents", 400,
                post(WEB_SHELL + "/tasks/events/query").header(TENANT,
                        tenant),
                "{\"sessionId\":\"%s\",\"taskId\":\"%s\",\"limit\":0}"
                        .formatted(sessionId, taskId));
        exchange(drift, "queryWebShellTaskEvents", 404,
                post(WEB_SHELL + "/tasks/events/query").header(TENANT,
                        otherTenant),
                "{\"sessionId\":\"%s\",\"taskId\":\"%s\"}"
                        .formatted(sessionId, taskId));
        exchange(drift, "queryWebShellTaskEvents", 403,
                post(WEB_SHELL + "/tasks/events/query").header(TENANT, tenant)
                        .principal(actor(otherTenant)),
                "{\"sessionId\":\"%s\",\"taskId\":\"%s\"}"
                        .formatted(sessionId, taskId));
        exchange(drift, "queryWebShellTaskEvents", 400,
                post(WEB_SHELL + "/tasks/events/query").header(TENANT,
                        tenant),
                "{\"sessionId\":\"%s\"}".formatted(sessionId));
        exchangeTaskCancels(drift, tenant, otherTenant, sessionId, taskId);

        // The served task bodies say exactly what the shared fixture views
        // say, down to the settled task's start and settle times.
        JsonNode finalView = chain.get(chain.size() - 1).required("view");
        assertThat(rest.at("/data/0/state").asText()).isEqualTo(
                finalView.required("state").textValue());
        assertThat(rest.at("/data/0/created_at").asLong()).isEqualTo(
                finalView.required("createdAt").longValue());
        assertThat(rest.at("/data/0/started_at").asLong()).isEqualTo(
                finalView.required("startedAt").longValue());
        assertThat(rest.at("/data/0/settled_at").asLong()).isEqualTo(
                finalView.required("settledAt").longValue());
        assertThat(rest.at("/data/0").hasNonNull("runtime_state")).isFalse();
        assertThat(rest.at("/data/0").hasNonNull("definition_revision"))
                .isFalse();
        JsonNode detail = json(exchange(drift, "getSessionTask", 200,
                get("/v1/agents/sessions/{id}/tasks/{task}", sessionId,
                        rest.at("/data/0/id").asText())
                                .header(TENANT, tenant), null));
        assertThat(detail.at("/state").asText()).isEqualTo(
                finalView.required("state").textValue());
        assertThat(detail.at("/settled_at").asLong()).isEqualTo(
                finalView.required("settledAt").longValue());

        // A Session with no Stage H record lists no task at all, the only
        // response today's production offers, and the detail of another
        // Session's task is the documented 404, not an error.
        String emptySession = json(mvc.perform(post("/v1/agents/sessions").principal(actor(tenant))
                        .header(TENANT, tenant)
                        .header(IDEMPOTENCY_KEY, "contract-empty-tasks")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"agent_id\":\"qwen-code\"}"))
                .andReturn().getResponse()
                .getContentAsString(StandardCharsets.UTF_8)).get("id")
                .asText();
        legacyState(tenant, emptySession);
        JsonNode emptyPage = json(exchange(drift, "listSessionTasks", 200,
                get("/v1/agents/sessions/{id}/tasks", emptySession)
                        .header(TENANT, tenant), null));
        assertThat(emptyPage.get("data").size()).isZero();
        assertThat(emptyPage.get("has_more").asBoolean()).isFalse();
        exchange(drift, "getSessionTask", 404,
                get("/v1/agents/sessions/{id}/tasks/{task}", emptySession,
                        rest.at("/data/0/id").asText())
                                .header(TENANT, tenant), null);
        exchange(drift, "getWebShellTask", 404,
                post(WEB_SHELL + "/tasks/get").header(TENANT, tenant),
                "{\"sessionId\":\"%s\",\"taskId\":\"%s\"}"
                        .formatted(emptySession,
                                rest.at("/data/0/id").asText()));
    }

    /** A committed record body for a synthetic child_run row. */
    private void childRunResource(String tenant, String sessionId,
            String resourceId, String json) {
        byte[] body = json.getBytes(StandardCharsets.UTF_8);
        jdbc.update("INSERT INTO ma_resource (tenant_id, workspace_id, session_id,"
                + " resource_id, kind, schema_version, byte_length, sha256,"
                + " storage_kind, inline_bytes, publish_command_id, state,"
                + " gmt_create) VALUES (?, 'workspace-contract', ?, ?,"
                + " 'managed-child-run', 1, ?, ?, 'MYSQL_INLINE', ?,"
                + " 'command', 'REFERENCED', "
                + com.alibaba.qwen.code.runtimebroker.managedschema
                        .ManagedSchemaTime.SQL_NOW + ")",
                tenant, sessionId, resourceId, body.length,
                org.apache.commons.codec.digest.DigestUtils.sha256Hex(body),
                body);
    }

    /**
     * H4f: the cancel routes over a monitor task (no cancel action) and a
     * running child-agent task row. Delivery is the coordinator's and is
     * asserted elsewhere; here the admission answers and the read-back of
     * the admitted task_cancel operation meet the contract.
     */
    private void exchangeTaskCancels(Map<String, String> drift, String tenant,
            String otherTenant, String sessionId, String monitorTask)
            throws Exception {
        String recordKey = com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionProjection
                .recordKey(sessionId, "child_run", "run-contract");
        jdbc.update("INSERT INTO ma_session_record"
                        + " (tenant_id,"
                        + " workspace_id, session_id, domain, record_id,"
                        + " operation_id, revision, record_resource_id,"
                        + " task_kind, task_state, runtime_state,"
                        + " delivery_target, delivery_state, gmt_create,"
                        + " started_at) VALUES (?, 'workspace-contract',"
                        + " ?, 'child_run', 'run-contract', ?, 1,"
                        + " 'resource-run-contract', 'child_agent', 'running',"
                        + " 'ready', 'session', 'planned', 1, 2)",
                tenant, sessionId, "d".repeat(64));
        // #13746 F2: the run's committed record names its child Session,
        // and both task views carry that link inside their schemas.
        String childSession = UUID.randomUUID().toString();
        childRunResource(tenant, sessionId, "resource-run-contract",
                "{\"kind\":\"child_agent\",\"childSessionId\":\""
                        + childSession + "\"}");
        String childTask = "task_" + recordKey;
        JsonNode view = json(exchange(drift, "getSessionTask", 200,
                get("/v1/agents/sessions/{id}/tasks/{task}", sessionId,
                        childTask).header(TENANT, tenant), null));
        assertThat(view.get("action_capabilities").toString())
                .isEqualTo("[\"cancel\"]");
        assertThat(view.get("child_session_id").asText())
                .isEqualTo(childSession);
        JsonNode webShellView = json(exchange(drift, "getWebShellTask", 200,
                post(WEB_SHELL + "/tasks/get").header(TENANT, tenant),
                "{\"sessionId\":\"%s\",\"taskId\":\"%s\"}"
                        .formatted(sessionId, childTask)));
        assertThat(webShellView.get("childSessionId").asText())
                .isEqualTo(childSession);
        String cancelPath = "/v1/agents/sessions/{id}/tasks/{task}/cancel";
        JsonNode admitted = json(exchange(drift, "cancelSessionTask", 202,
                post(cancelPath, sessionId, childTask).header(TENANT, tenant)
                        .header(IDEMPOTENCY_KEY, "contract-task-cancel"),
                null));
        assertThat(admitted.get("type").asText()).isEqualTo("task_cancel");
        assertThat(admitted.get("task_id").asText()).isEqualTo(childTask);
        assertThat(admitted.get("replayed").asBoolean()).isFalse();
        JsonNode replayed = json(exchange(drift, "cancelSessionTask", 202,
                post(cancelPath, sessionId, childTask).header(TENANT, tenant)
                        .header(IDEMPOTENCY_KEY, "contract-task-cancel"),
                null));
        assertThat(replayed.get("id").asText())
                .isEqualTo(admitted.get("id").asText());
        assertThat(replayed.get("replayed").asBoolean()).isTrue();
        JsonNode readBack = json(exchange(drift, "getSessionCwdOperation", 200,
                get("/v1/agents/sessions/{id}/operations/{operation}",
                        sessionId, admitted.get("id").asText())
                        .header(TENANT, tenant), null));
        assertThat(readBack.get("task_id").asText()).isEqualTo(childTask);
        exchange(drift, "webShellQueryCwdOperation", 200,
                post(WEB_SHELL + "/operations/query").header(TENANT, tenant),
                "{\"sessionId\":\"%s\",\"operationId\":\"%s\"}"
                        .formatted(sessionId, admitted.get("id").asText()));
        // The same key for another task is another request.
        exchange(drift, "cancelSessionTask", 409,
                post(cancelPath, sessionId, monitorTask).header(TENANT, tenant)
                        .header(IDEMPOTENCY_KEY, "contract-task-cancel"),
                null);
        // A monitor task has no cancel path: a new key is refused.
        exchange(drift, "cancelSessionTask", 409,
                post(cancelPath, sessionId, monitorTask).header(TENANT, tenant)
                        .header(IDEMPOTENCY_KEY, "contract-monitor-cancel"),
                null);
        exchange(drift, "cancelSessionTask", 400,
                post(cancelPath, sessionId, childTask).header(TENANT, tenant),
                null);
        exchange(drift, "cancelSessionTask", 404,
                post(cancelPath, sessionId, "task_missing")
                        .header(TENANT, tenant)
                        .header(IDEMPOTENCY_KEY, "contract-missing-cancel"),
                null);
        exchange(drift, "cancelSessionTask", 404,
                post(cancelPath, sessionId, childTask)
                        .header(TENANT, otherTenant)
                        .header(IDEMPOTENCY_KEY, "contract-foreign-cancel"),
                null);
        exchange(drift, "cancelSessionTask", 403,
                post(cancelPath, sessionId, childTask).header(TENANT, tenant)
                        .header(IDEMPOTENCY_KEY, "contract-scope-cancel")
                        .principal(actor(otherTenant)), null);

        JsonNode webShell = json(exchange(drift, "cancelWebShellTask", 202,
                post(WEB_SHELL + "/tasks/cancel").header(TENANT, tenant),
                ("{\"requestId\":\"contract-request\",\"sessionId\":\"%s\","
                        + "\"taskId\":\"%s\",\"idempotencyKey\":"
                        + "\"contract-task-cancel\"}")
                        .formatted(sessionId, childTask)));
        assertThat(webShell.get("operationId").asText())
                .isEqualTo(admitted.get("id").asText());
        assertThat(webShell.get("taskId").asText()).isEqualTo(childTask);
        assertThat(webShell.get("replayed").asBoolean()).isTrue();
        exchange(drift, "cancelWebShellTask", 409,
                post(WEB_SHELL + "/tasks/cancel").header(TENANT, tenant),
                ("{\"sessionId\":\"%s\",\"taskId\":\"%s\","
                        + "\"idempotencyKey\":\"contract-web-monitor\"}")
                        .formatted(sessionId, monitorTask));
        exchange(drift, "cancelWebShellTask", 400,
                post(WEB_SHELL + "/tasks/cancel").header(TENANT, tenant),
                "{\"sessionId\":\"%s\",\"taskId\":\"%s\"}"
                        .formatted(sessionId, childTask));
        // The closed request object refuses an unknown field, and an
        // overlong key is the contract's malformed-key refusal.
        exchange(drift, "cancelWebShellTask", 400,
                post(WEB_SHELL + "/tasks/cancel").header(TENANT, tenant),
                ("{\"sessionId\":\"%s\",\"taskId\":\"%s\","
                        + "\"idempotencyKey\":\"contract-web-unknown\","
                        + "\"extra\":true}").formatted(sessionId, childTask));
        assertThat(json(exchange(drift, "cancelWebShellTask", 400,
                post(WEB_SHELL + "/tasks/cancel").header(TENANT, tenant),
                ("{\"sessionId\":\"%s\",\"taskId\":\"%s\","
                        + "\"idempotencyKey\":\"%s\"}").formatted(sessionId,
                        childTask, "k".repeat(129))))
                .at("/error/code").asText())
                .isEqualTo("invalid_idempotency_key");
        exchange(drift, "cancelWebShellTask", 404,
                post(WEB_SHELL + "/tasks/cancel").header(TENANT, tenant),
                ("{\"sessionId\":\"%s\",\"taskId\":\"task_missing\","
                        + "\"idempotencyKey\":\"contract-web-missing\"}")
                        .formatted(sessionId));
        exchange(drift, "cancelWebShellTask", 403,
                post(WEB_SHELL + "/tasks/cancel").header(TENANT, tenant)
                        .principal(actor(otherTenant)),
                ("{\"sessionId\":\"%s\",\"taskId\":\"%s\","
                        + "\"idempotencyKey\":\"contract-web-scope\"}")
                        .formatted(sessionId, childTask));

        // H4f-b: a workflow task serves the same cancel on both surfaces,
        // and its view advertises the action.
        String workflowKey = com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionProjection
                .recordKey(sessionId, "child_run", "run-contract-wf");
        jdbc.update("INSERT INTO ma_session_record (tenant_id, workspace_id, session_id, domain, record_id, operation_id, revision, record_resource_id, task_kind, task_state, runtime_state, delivery_target, delivery_state, gmt_create, started_at) VALUES (?, 'workspace-contract', ?, 'child_run', 'run-contract-wf', ?, 1, 'resource-run-contract-wf', 'workflow', 'running', 'ready', 'session', 'planned', 1, 2)",
                tenant, sessionId, "f".repeat(64));
        childRunResource(tenant, sessionId, "resource-run-contract-wf",
                "{\"kind\":\"workflow\",\"childSessionId\":null}");
        String workflowTask = "task_" + workflowKey;
        JsonNode workflowView = json(exchange(drift, "getSessionTask", 200,
                get("/v1/agents/sessions/{id}/tasks/{task}", sessionId,
                        workflowTask).header(TENANT, tenant), null));
        assertThat(workflowView.get("action_capabilities").toString())
                .isEqualTo("[\"cancel\"]");
        // Before its child is known, a child task names none.
        assertThat(workflowView.has("child_session_id")).isFalse();
        // The child_agent cancel above stays open in this fixture, and the
        // one open operation per Session rule spans task kinds.
        assertThat(json(exchange(drift, "cancelSessionTask", 409,
                post(cancelPath, sessionId, workflowTask).header(TENANT,
                        tenant).header(IDEMPOTENCY_KEY,
                        "contract-workflow-blocked"), null))
                .at("/error/code").asText())
                .isEqualTo("session_operation_active");
        jdbc.update("UPDATE ma_operation SET state = 'COMPLETED'"
                + " WHERE tenant_id = ? AND session_id = ?"
                + " AND operation_kind = 'TASK_CANCEL'"
                + " AND state IN ('PENDING', 'RUNNING')", tenant, sessionId);
        JsonNode workflowAdmitted = json(exchange(drift, "cancelSessionTask",
                202, post(cancelPath, sessionId, workflowTask)
                        .header(TENANT, tenant)
                        .header(IDEMPOTENCY_KEY, "contract-workflow-cancel"),
                null));
        assertThat(workflowAdmitted.get("type").asText())
                .isEqualTo("task_cancel");
        assertThat(workflowAdmitted.get("task_id").asText())
                .isEqualTo(workflowTask);
        assertThat(workflowAdmitted.get("replayed").asBoolean()).isFalse();
        JsonNode workflowReplayed = json(exchange(drift, "cancelSessionTask",
                202, post(cancelPath, sessionId, workflowTask)
                        .header(TENANT, tenant)
                        .header(IDEMPOTENCY_KEY, "contract-workflow-cancel"),
                null));
        assertThat(workflowReplayed.get("id").asText())
                .isEqualTo(workflowAdmitted.get("id").asText());
        assertThat(workflowReplayed.get("replayed").asBoolean()).isTrue();
        JsonNode workflowWebShell = json(exchange(drift, "cancelWebShellTask",
                202, post(WEB_SHELL + "/tasks/cancel").header(TENANT, tenant),
                ("{\"sessionId\":\"%s\",\"taskId\":\"%s\","
                        + "\"idempotencyKey\":\"contract-workflow-cancel\"}")
                        .formatted(sessionId, workflowTask)));
        assertThat(workflowWebShell.get("operationId").asText())
                .isEqualTo(workflowAdmitted.get("id").asText());
        assertThat(workflowWebShell.get("replayed").asBoolean()).isTrue();

        String automationKey = com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionProjection
                .recordKey(sessionId, "automation_run", "arun-contract");
        jdbc.update("UPDATE ma_operation SET state = 'COMPLETED'"
                + " WHERE tenant_id = ? AND session_id = ?"
                + " AND operation_kind = 'TASK_CANCEL'"
                + " AND state IN ('PENDING', 'RUNNING')", tenant, sessionId);
        jdbc.update("INSERT INTO ma_session_record (tenant_id, workspace_id, session_id, domain, record_id, operation_id, revision, record_resource_id, task_kind, task_state, runtime_state, delivery_target, delivery_state, gmt_create, started_at) VALUES (?, 'workspace-contract', ?, 'automation_run', 'arun-contract', ?, 2, 'resource-automation-contract', 'automation_run', 'running', 'ready', 'session', 'planned', 1, 2)",
                tenant, sessionId, "2".repeat(64));
        childRunResource(tenant, sessionId, "resource-automation-contract",
                "{\"scheduleId\":\"asch_" + "1".repeat(32)
                        + "\",\"occurrenceKey\":\"manual:contract\"}");
        String automationTask = "task_" + automationKey;
        assertThat(json(exchange(drift, "getSessionTask", 200,
                get("/v1/agents/sessions/{id}/tasks/{task}", sessionId,
                        automationTask).header(TENANT, tenant), null))
                .get("action_capabilities").toString()).isEqualTo("[\"cancel\"]");
        JsonNode automationAdmitted = json(exchange(drift, "cancelSessionTask", 202,
                post(cancelPath, sessionId, automationTask).header(TENANT, tenant)
                        .header(IDEMPOTENCY_KEY, "contract-automation-cancel"), null));
        assertThat(automationAdmitted.get("type").asText()).isEqualTo("task_cancel");
        assertThat(automationAdmitted.get("task_id").asText()).isEqualTo(automationTask);
        JsonNode automationWebShell = json(exchange(drift, "cancelWebShellTask", 202,
                post(WEB_SHELL + "/tasks/cancel").header(TENANT, tenant),
                ("{\"sessionId\":\"%s\",\"taskId\":\"%s\","
                        + "\"idempotencyKey\":\"contract-automation-cancel\"}")
                        .formatted(sessionId, automationTask)));
        assertThat(automationWebShell.get("operationId").asText())
                .isEqualTo(automationAdmitted.get("id").asText());
        assertThat(automationWebShell.get("replayed").asBoolean()).isTrue();
    }

    /**
     * Pages through the Turns of a new Session: the Turn its creation ran and
     * a failed Turn written after it.
     */
    /**
     * Creates a definition, adds a second revision and reads both, with the
     * idempotency, validation and cross-tenant refusals.
     */
    private void exchangeAgents(Map<String, String> drift, String tenant,
            String otherTenant) throws Exception {
        String body = """
                {"model":{"id":"qwen3-coder-plus"},"instructions":"Review code.",
                 "tools":[{"name":"read_file"}],
                 "permission_policy":{"mode":"default"},
                 "metadata":{"team":"contract"}}
                """;
        ObjectNode configured = (ObjectNode) objectMapper.readTree(body);
        configured.putArray("skills").addObject().put("name", "评审:review").put("description", "Review changes")
                .put("body", "Read the diff.").put("base_directory", ".qwen/skills/review");
        configured.putArray("mcp_servers").addObject().put("server_id", "docs").put("server_revision", 1)
                .put("definition_digest", "a".repeat(64));
        configured.putObject("hook_catalog").put("catalog_id", "review").put("catalog_revision", 2)
                .put("definition_digest", "b".repeat(64));
        body = configured.toString();
        JsonNode created = json(exchange(drift, "createAgent", 202,
                post("/v1/agents").header(TENANT, tenant)
                        .header(IDEMPOTENCY_KEY, "agent-create"), body));
        String agentId = created.path("id").asText();
        assertThat(created.path("revision").asText()).isEqualTo("1");
        assertThat(created.path("metadata").path("team").asText())
                .isEqualTo("contract");
        exchange(drift, "createAgent", 409, post("/v1/agents")
                .header(TENANT, tenant).header(IDEMPOTENCY_KEY, "agent-create"),
                body.replace("Review code.", "Other."));
        exchange(drift, "createAgent", 400, post("/v1/agents")
                .header(TENANT, tenant).header(IDEMPOTENCY_KEY, "agent create"),
                body);
        String changed = body.replace("Review code.", "Review code carefully.");
        exchange(drift, "updateAgent", 400, post("/v1/agents/{id}", agentId)
                .header(TENANT, tenant).header(IDEMPOTENCY_KEY, "agent update"),
                changed);
        JsonNode updated = json(exchange(drift, "updateAgent", 202,
                post("/v1/agents/{id}", agentId).header(TENANT, tenant)
                        .header(IDEMPOTENCY_KEY, "agent-update"), changed));
        assertThat(updated.path("id").asText()).isEqualTo(agentId);
        assertThat(updated.path("revision").asText()).isEqualTo("2");
        exchange(drift, "updateAgent", 404, post("/v1/agents/{id}", agentId)
                .header(TENANT, otherTenant)
                .header(IDEMPOTENCY_KEY, "agent-update"), changed);
        JsonNode first = json(exchange(drift, "getAgent", 200,
                get("/v1/agents/{id}", agentId).param("revision", "1")
                        .header(TENANT, tenant), null));
        assertThat(first.path("digest").asText())
                .isEqualTo(created.path("digest").asText());
        exchange(drift, "getAgent", 404, get("/v1/agents/{id}", agentId)
                .header(TENANT, otherTenant), null);
    }

    /**
     * H6b: the automation resources over the fixture Harness's automation
     * funnel — a definition created, read, revised and retired under the
     * bound Session its creator owns, a manual run with its replay and the
     * overlap refusal, and the occurrence list.
     */
    private void exchangeAutomations(Map<String, String> drift, String tenant,
            String otherTenant, AuthenticatedTenantActor actor,
            String sessionId) throws Exception {
        String body = """
                {"session_id":"%s","goal":"Nightly build","cron":"0 2 * * *",
                 "timezone":"Asia/Shanghai","prompt":"Run the build."}
                """.formatted(sessionId);
        // The bound Session becomes ACTIVE when its creation operation has
        // attached the fixture Harness; automation admission requires it.
        await().atMost(Duration.ofSeconds(10)).until(() -> store
                .findSession(tenant, sessionId)
                .map(session -> "ACTIVE".equals(session.status()))
                .orElse(false));
        JsonNode created = json(exchange(drift, "createAgentAutomation", 202,
                post("/v1/agent-automations").header(TENANT, tenant)
                        .principal(actor)
                        .header(IDEMPOTENCY_KEY, "automation-create"), body));
        String automationId = created.path("id").asText();
        assertThat(automationId).startsWith("asch_");
        assertThat(created.path("definition_revision").asLong()).isEqualTo(1);
        assertThat(created.path("state").asText()).isEqualTo("live");
        assertThat(created.path("session_id").asText()).isEqualTo(sessionId);
        assertThat(created.has("gate")).isFalse();
        assertThat(created.has("gate_status")).isFalse();
        // A gated definition: the command is carried and mirrored, an
        // explicit null clears it, and the request's own bounds refuse.
        JsonNode gatedCreate = json(exchange(drift, "createAgentAutomation", 202,
                post("/v1/agent-automations").header(TENANT, tenant)
                        .principal(actor)
                        .header(IDEMPOTENCY_KEY, "automation-create-gated"),
                body.replace("\"prompt\"",
                        "\"gate\":\"./probe.sh --gate\",\"prompt\"")));
        String gatedId = gatedCreate.path("id").asText();
        assertThat(gatedCreate.path("gate").asText()).isEqualTo("./probe.sh --gate");
        assertThat(gatedCreate.has("gate_status")).isFalse();
        JsonNode gatedRead = json(exchange(drift, "getAgentAutomation", 200,
                get("/v1/agent-automations/{id}", gatedId)
                        .header(TENANT, tenant).principal(actor), null));
        assertThat(gatedRead.path("gate").asText()).isEqualTo("./probe.sh --gate");
        JsonNode ungated = json(exchange(drift, "updateAgentAutomation", 202,
                post("/v1/agent-automations/{id}", gatedId)
                        .header(TENANT, tenant).principal(actor)
                        .header(IDEMPOTENCY_KEY, "automation-gate-clear"),
                "{\"gate\":null}"));
        assertThat(ungated.has("gate")).isFalse();
        assertThat(ungated.path("definition_revision").asLong()).isEqualTo(2);
        exchange(drift, "updateAgentAutomation", 400,
                post("/v1/agent-automations/{id}", gatedId)
                        .header(TENANT, tenant).principal(actor)
                        .header(IDEMPOTENCY_KEY, "automation-gate-long"),
                "{\"gate\":\"" + "x".repeat(2049) + "\"}");
        exchange(drift, "updateAgentAutomation", 400,
                post("/v1/agent-automations/{id}", gatedId)
                        .header(TENANT, tenant).principal(actor)
                        .header(IDEMPOTENCY_KEY, "automation-gate-blank"),
                "{\"gate\":\"   \"}");
        exchange(drift, "createAgentAutomation", 202,
                post("/v1/agent-automations").header(TENANT, tenant)
                        .principal(actor)
                        .header(IDEMPOTENCY_KEY, "automation-create"), body);
        MockHttpServletResponse replay = mvc.perform(
                post("/v1/agent-automations").header(TENANT, tenant)
                        .principal(actor)
                        .header(IDEMPOTENCY_KEY, "automation-create")
                        .contentType(MediaType.APPLICATION_JSON).content(body))
                .andReturn().getResponse();
        assertThat(replay.getStatus()).isEqualTo(202);
        assertThat(replay.getHeader("X-Qwen-Idempotent-Replay"))
                .isEqualTo("true");
        assertThat(objectMapper.readTree(replay.getContentAsString())
                .path("id").asText()).isEqualTo(automationId);
        exchange(drift, "createAgentAutomation", 409,
                post("/v1/agent-automations").header(TENANT, tenant)
                        .principal(actor)
                        .header(IDEMPOTENCY_KEY, "automation-create"),
                body.replace("Nightly build", "Weekly build"));
        exchange(drift, "createAgentAutomation", 400,
                post("/v1/agent-automations").header(TENANT, tenant)
                        .principal(actor)
                        .header(IDEMPOTENCY_KEY, "automation-create-tz"),
                body.replace("Asia/Shanghai", "Mars/Olympus_Mons"));
        // Grammar-valid but over the declared mirror bound
        // (cron VARCHAR(400), OpenAPI maxLength 400): the service refuses
        // before the funnel commits, instead of answering 500 from the
        // mirror INSERT with the Idempotency-Key already burned.
        String longCron = String.join(",", java.util.Collections.nCopies(300, "0"))
                + " 0 1 1 0";
        JsonNode longCronRefusal = json(exchange(drift, "createAgentAutomation",
                400, post("/v1/agent-automations").header(TENANT, tenant)
                        .principal(actor)
                        .header(IDEMPOTENCY_KEY, "automation-create-long-cron"),
                body.replace("\"cron\":\"0 2 * * *\"",
                        "\"cron\":\"" + longCron + "\"")));
        assertThat(longCronRefusal.path("error").path("code").asText())
                .isEqualTo("invalid_automation");
        exchange(drift, "createAgentAutomation", 409,
                post("/v1/agent-automations").header(TENANT, tenant)
                        .principal(actor)
                        .header(IDEMPOTENCY_KEY, "automation-create-mode"),
                body.replace("\"prompt\"", "\"session_mode\":\"per_run\",\"prompt\""));
        exchange(drift, "createAgentAutomation", 404,
                post("/v1/agent-automations").header(TENANT, tenant)
                        .principal(actor)
                        .header(IDEMPOTENCY_KEY, "automation-create-missing"),
                body.replace(sessionId, UUID.randomUUID().toString()));
        exchange(drift, "createAgentAutomation", 403,
                post("/v1/agent-automations").header(TENANT, tenant)
                        .principal(actor(otherTenant))
                        .header(IDEMPOTENCY_KEY, "automation-create-foreign"),
                body);
        JsonNode list = json(exchange(drift, "listAgentAutomations", 200,
                get("/v1/agent-automations").header(TENANT, tenant)
                        .principal(actor).param("limit", "10"), null));
        assertThat(list.path("data")).hasSize(2);
        assertThat(list.path("data").findValuesAsText("id"))
                .containsExactlyInAnyOrder(automationId, gatedId);
        exchange(drift, "listAgentAutomations", 400,
                get("/v1/agent-automations").header(TENANT, tenant)
                        .principal(actor).param("cursor", "!!"), null);
        exchange(drift, "listAgentAutomations", 400,
                get("/v1/agent-automations").header(TENANT, tenant)
                        .principal(actor).param("limit", "0"), null);
        exchange(drift, "listAgentAutomations", 403,
                get("/v1/agent-automations").header(TENANT, tenant)
                        .principal(actor(otherTenant)), null);
        String missing = "asch_" + "0".repeat(32);
        exchange(drift, "getAgentAutomation", 200,
                get("/v1/agent-automations/{id}", automationId)
                        .header(TENANT, tenant).principal(actor), null);
        exchange(drift, "getAgentAutomation", 404,
                get("/v1/agent-automations/{id}", missing)
                        .header(TENANT, tenant).principal(actor), null);
        exchange(drift, "getAgentAutomation", 403,
                get("/v1/agent-automations/{id}", automationId)
                        .header(TENANT, tenant).principal(actor(otherTenant)),
                null);
        JsonNode revised = json(exchange(drift, "updateAgentAutomation", 202,
                post("/v1/agent-automations/{id}", automationId)
                        .header(TENANT, tenant).principal(actor)
                        .header(IDEMPOTENCY_KEY, "automation-update"),
                "{\"cron\":\"30 2 * * *\"}"));
        assertThat(revised.path("definition_revision").asLong()).isEqualTo(2);
        assertThat(revised.path("cron").asText()).isEqualTo("30 2 * * *");
        assertThat(revised.path("goal").asText()).isEqualTo("Nightly build");
        exchange(drift, "updateAgentAutomation", 400,
                post("/v1/agent-automations/{id}", automationId)
                        .header(TENANT, tenant).principal(actor)
                        .header(IDEMPOTENCY_KEY, "automation-update-bad"),
                "{\"cron\":\"0 25 * * *\"}");
        exchange(drift, "updateAgentAutomation", 404,
                post("/v1/agent-automations/{id}", missing)
                        .header(TENANT, tenant).principal(actor)
                        .header(IDEMPOTENCY_KEY, "automation-update-missing"),
                "{\"cron\":\"30 2 * * *\"}");
        exchange(drift, "updateAgentAutomation", 403,
                post("/v1/agent-automations/{id}", automationId)
                        .header(TENANT, tenant).principal(actor(otherTenant))
                        .header(IDEMPOTENCY_KEY, "automation-update-foreign"),
                "{\"cron\":\"30 2 * * *\"}");
        JsonNode run = json(exchange(drift, "runAgentAutomation", 202,
                post("/v1/agent-automations/{id}/runs", automationId)
                        .header(TENANT, tenant).principal(actor)
                        .header(IDEMPOTENCY_KEY, "automation-run-1"), null));
        assertThat(run.path("outcome").asText()).isEqualTo("fired");
        assertThat(run.path("trigger").asText()).isEqualTo("manual");
        assertThat(run.path("occurrence_key").asText())
                .isEqualTo("manual:automation-run-1");
        assertThat(run.path("id").asText()).startsWith("arun_");
        MockHttpServletResponse runReplay = mvc.perform(
                post("/v1/agent-automations/{id}/runs", automationId)
                        .header(TENANT, tenant).principal(actor)
                        .header(IDEMPOTENCY_KEY, "automation-run-1"))
                .andReturn().getResponse();
        assertThat(runReplay.getStatus()).isEqualTo(202);
        assertThat(runReplay.getHeader("X-Qwen-Idempotent-Replay"))
                .isEqualTo("true");
        assertThat(objectMapper.readTree(runReplay.getContentAsString())
                .path("id").asText()).isEqualTo(run.path("id").asText());
        // The first run has not settled, and the definition's overlap policy
        // is skip: a second manual run is dropped and recorded.
        exchange(drift, "runAgentAutomation", 409,
                post("/v1/agent-automations/{id}/runs", automationId)
                        .header(TENANT, tenant).principal(actor)
                        .header(IDEMPOTENCY_KEY, "automation-run-2"), null);
        exchange(drift, "runAgentAutomation", 404,
                post("/v1/agent-automations/{id}/runs", missing)
                        .header(TENANT, tenant).principal(actor)
                        .header(IDEMPOTENCY_KEY, "automation-run-missing"),
                null);
        exchange(drift, "runAgentAutomation", 403,
                post("/v1/agent-automations/{id}/runs", automationId)
                        .header(TENANT, tenant).principal(actor(otherTenant))
                        .header(IDEMPOTENCY_KEY, "automation-run-foreign"),
                null);
        JsonNode runs = json(exchange(drift, "listAgentAutomationRuns", 200,
                get("/v1/agent-automations/{id}/runs", automationId)
                        .header(TENANT, tenant).principal(actor), null));
        assertThat(runs.path("data")).hasSize(2);
        assertThat(runs.path("data").findValuesAsText("outcome"))
                .containsExactlyInAnyOrder("fired", "skipped");
        exchange(drift, "listAgentAutomationRuns", 400,
                get("/v1/agent-automations/{id}/runs", automationId)
                        .header(TENANT, tenant).principal(actor)
                        .param("cursor", "!!"), null);
        exchange(drift, "listAgentAutomationRuns", 404,
                get("/v1/agent-automations/{id}/runs", missing)
                        .header(TENANT, tenant).principal(actor), null);
        exchange(drift, "listAgentAutomationRuns", 403,
                get("/v1/agent-automations/{id}/runs", automationId)
                        .header(TENANT, tenant).principal(actor(otherTenant)),
                null);
        JsonNode retired = json(exchange(drift, "retireAgentAutomation", 202,
                delete("/v1/agent-automations/{id}", automationId)
                        .header(TENANT, tenant).principal(actor)
                        .header(IDEMPOTENCY_KEY, "automation-retire"), null));
        assertThat(retired.path("state").asText()).isEqualTo("retired");
        assertThat(retired.path("enabled").asBoolean()).isFalse();
        exchange(drift, "retireAgentAutomation", 400,
                delete("/v1/agent-automations/{id}", automationId)
                        .header(TENANT, tenant).principal(actor)
                        .header(IDEMPOTENCY_KEY, "k".repeat(129)), null);
        exchange(drift, "retireAgentAutomation", 404,
                delete("/v1/agent-automations/{id}", missing)
                        .header(TENANT, tenant).principal(actor)
                        .header(IDEMPOTENCY_KEY, "automation-retire-missing"),
                null);
        exchange(drift, "retireAgentAutomation", 403,
                delete("/v1/agent-automations/{id}", automationId)
                        .header(TENANT, tenant).principal(actor(otherTenant))
                        .header(IDEMPOTENCY_KEY, "automation-retire-foreign"),
                null);
        exchange(drift, "runAgentAutomation", 409,
                post("/v1/agent-automations/{id}/runs", automationId)
                        .header(TENANT, tenant).principal(actor)
                        .header(IDEMPOTENCY_KEY, "automation-run-3"), null);
        exchange(drift, "updateAgentAutomation", 409,
                post("/v1/agent-automations/{id}", automationId)
                        .header(TENANT, tenant).principal(actor)
                        .header(IDEMPOTENCY_KEY, "automation-update-retired"),
                "{\"cron\":\"0 3 * * *\"}");
    }

    /**
     * H5c: the three channel resources, served over seeded rows exactly as
     * the channel service writes them — a registered connection, an
     * admitted ingress row and a delivered ledger row.
     */
    private void exchangeChannels(Map<String, String> drift, String tenant,
            String otherTenant) throws Exception {
        String channelTenant = UUID.randomUUID().toString();
        AuthenticatedTenantActor reader = new AuthenticatedTenantActor() {
            @Override
            public String getName() {
                return actorId();
            }

            @Override
            public String tenantId() {
                return channelTenant;
            }

            @Override
            public String actorId() {
                return "channel-reader";
            }
        };
        jdbc.update("INSERT INTO ma_workspace (tenant_id,"
                        + " workspace_id, workspace_generation, storage_id,"
                        + " display_name, config_ref, policy_ref, state)"
                        + " VALUES (?, 'ws-channel', 1, 'storage', 'Channel',"
                        + " 'config', 'policy', 'ACTIVE')", channelTenant);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id,"
                        + " workspace_id, actor_id, role)"
                        + " VALUES (?, 'ws-channel', ?, 'OPERATOR')",
                channelTenant,
                reader.actorId().getBytes(StandardCharsets.UTF_8));
        jdbc.update("INSERT INTO ma_channel_instance (tenant_id,"
                        + " channel_id, platform, account_id,"
                        + " account_generation, state, actor_id, workspace_id,"
                        + " cwd_relative, policy_json, gmt_create, gmt_modified)"
                        + " VALUES (?, 'mail-1', 'email', 'agent@example.com',"
                        + " 1, 'connected', 'channel-reader', 'ws-channel',"
                        + " '.', '{}', 1000, 1000)", channelTenant);
        String sessionId = UUID.randomUUID().toString();
        var routeRepository = new com.alibaba.qwen.code.managedagent.persistence.JdbcChannelRouteRepository(jdbc);
        routeRepository.findOrCreate(new com.alibaba.qwen.code.managedagent.contracts.persistence.ChannelRouteRepository.ChannelRoute(
                channelTenant, "a".repeat(64), "mail-1", 1, "1700:42", 1, sessionId,
                "alice@example.com", "alice@example.com", "thread-1", "admitted", "chin-" + "a".repeat(64),
                List.of("sha256:" + "b".repeat(64)), 1000, 1000));
        var deliveryRepository = new com.alibaba.qwen.code.managedagent.persistence.JdbcChannelDeliveryRepository(jdbc);
        deliveryRepository.findOrCreate(new com.alibaba.qwen.code.managedagent.contracts.persistence.ChannelDeliveryRepository.ChannelDelivery(
                channelTenant, "mail-1", "delivery-1", "delivery-1:0", 0, "planned", null, 1000, 1000, 1));
        deliveryRepository.transition(channelTenant, "mail-1", "delivery-1", "planned", "sending", null);
        deliveryRepository.transition(channelTenant, "mail-1", "delivery-1", "sending", "delivered", "<m1@example.com>");
        var segmentRepository = new com.alibaba.qwen.code.managedagent.persistence.JdbcChannelSegmentRepository(jdbc);
        segmentRepository.plan(channelTenant, "mail-1", "delivery-1",
                List.of(new com.alibaba.qwen.code.managedagent.contracts.persistence.ChannelSegmentRepository.SegmentLedger("delivery-1:0", 0, null)));
        segmentRepository.receipt(channelTenant, "mail-1", "delivery-1", 0, "<m1@example.com>");
        // A second delivery still in flight: segment 0 receipted, segment 1
        // not — its wire shape must omit provider_receipt for the latter.
        deliveryRepository.findOrCreate(new com.alibaba.qwen.code.managedagent.contracts.persistence.ChannelDeliveryRepository.ChannelDelivery(
                channelTenant, "mail-1", "delivery-2", "delivery-2:0", 0, "planned", null, 1000, 1000, 2));
        deliveryRepository.transition(channelTenant, "mail-1", "delivery-2", "planned", "sending", null);
        segmentRepository.plan(channelTenant, "mail-1", "delivery-2",
                List.of(new com.alibaba.qwen.code.managedagent.contracts.persistence.ChannelSegmentRepository.SegmentLedger("delivery-2:0", 0, null),
                        new com.alibaba.qwen.code.managedagent.contracts.persistence.ChannelSegmentRepository.SegmentLedger("delivery-2:1", 1, null)));
        segmentRepository.receipt(channelTenant, "mail-1", "delivery-2", 0, "<m0@example.com>");
        JsonNode channels = json(exchange(drift, "listAgentChannels", 200,
                get("/v1/agent-channels").header(TENANT, channelTenant)
                        .principal(reader).param("limit", "10"), null));
        assertThat(channels.path("data")).hasSize(1);
        assertThat(channels.path("data").get(0).path("routes")).hasSize(1);
        assertThat(channels.path("data").get(0).path("routes").get(0)
                .path("session_id").asText()).isEqualTo(sessionId);
        exchange(drift, "listAgentChannels", 400,
                get("/v1/agent-channels").header(TENANT, channelTenant)
                        .principal(reader).param("cursor", "!!"), null);
        exchange(drift, "listAgentChannels", 400,
                get("/v1/agent-channels").header(TENANT, channelTenant)
                        .principal(reader).param("limit", "0"), null);
        exchange(drift, "listAgentChannels", 403,
                get("/v1/agent-channels").header(TENANT, channelTenant)
                        .principal(actor(otherTenant)), null);
        JsonNode deliveries = json(exchange(drift,
                "listAgentChannelDeliveries", 200,
                get("/v1/agent-channels/{id}/deliveries", "mail-1")
                        .header(TENANT, channelTenant).principal(reader),
                null));
        assertThat(deliveries.path("data")).hasSize(2);
        // Anchor the wire state by id, not position: both fixture rows share
        // gmt_create and the route orders by delivery_id DESC, so data[0] is
        // delivery-2. A list projection serving a wrong-but-valid state must
        // red here, not pass on row count alone.
        JsonNode listed = StreamSupport.stream(
                deliveries.path("data").spliterator(), false)
                .filter(row -> "delivery-1".equals(row.path("id").asText()))
                .findFirst().orElseThrow();
        assertThat(listed.path("state").asText()).isEqualTo("delivered");
        // The in-flight row's state must be pinned too: a projection serving a
        // constant "delivered" would otherwise survive on the terminal row alone.
        JsonNode inflightRow = StreamSupport.stream(
                deliveries.path("data").spliterator(), false)
                .filter(row -> "delivery-2".equals(row.path("id").asText()))
                .findFirst().orElseThrow();
        assertThat(inflightRow.path("state").asText()).isEqualTo("sending");
        exchange(drift, "listAgentChannelDeliveries", 404,
                get("/v1/agent-channels/{id}/deliveries", "missing")
                        .header(TENANT, channelTenant).principal(reader),
                null);
        exchange(drift, "listAgentChannelDeliveries", 400,
                get("/v1/agent-channels/{id}/deliveries", "mail-1")
                        .header(TENANT, channelTenant).principal(reader)
                        .param("cursor", "!!"), null);
        exchange(drift, "listAgentChannelDeliveries", 403,
                get("/v1/agent-channels/{id}/deliveries", "mail-1")
                        .header(TENANT, channelTenant)
                        .principal(actor(otherTenant)), null);
        JsonNode delivery = json(exchange(drift, "getAgentChannelDelivery",
                200, get("/v1/agent-channels/{id}/deliveries/{d}", "mail-1",
                        "delivery-1").header(TENANT, channelTenant)
                        .principal(reader), null));
        assertThat(delivery.path("provider_receipt").asText())
                .isEqualTo("<m1@example.com>");
        assertThat(delivery.path("segments")).hasSize(1);
        assertThat(delivery.path("segments").get(0).path("segment_id").asText())
                .isEqualTo("delivery-1:0");
        assertThat(delivery.path("segments").get(0).path("provider_receipt").asText())
                .isEqualTo("<m1@example.com>");
        // The in-flight delivery serves a non-empty segments array, and the
        // unreceipted segment omits provider_receipt entirely (NON_NULL).
        JsonNode inflight = json(exchange(drift, "getAgentChannelDelivery",
                200, get("/v1/agent-channels/{id}/deliveries/{d}", "mail-1",
                        "delivery-2").header(TENANT, channelTenant)
                        .principal(reader), null));
        assertThat(inflight.path("state").asText()).isEqualTo("sending");
        assertThat(inflight.path("segments").isArray()).isTrue();
        assertThat(inflight.path("segments")).hasSize(2);
        assertThat(inflight.path("segments").get(0).path("provider_receipt").asText())
                .isEqualTo("<m0@example.com>");
        assertThat(inflight.path("segments").get(1).path("segment_id").asText())
                .isEqualTo("delivery-2:1");
        assertThat(inflight.path("segments").get(1).has("provider_receipt")).isFalse();
        exchange(drift, "getAgentChannelDelivery", 404,
                get("/v1/agent-channels/{id}/deliveries/{d}", "mail-1",
                        "missing").header(TENANT, channelTenant)
                        .principal(reader), null);
        exchange(drift, "getAgentChannelDelivery", 403,
                get("/v1/agent-channels/{id}/deliveries/{d}", "mail-1",
                        "delivery-1").header(TENANT, channelTenant)
                        .principal(actor(otherTenant)), null);
    }

    private void exchangeTurns(Map<String, String> drift, String tenant,
            String otherTenant) throws Exception {
        String sessionId = json(mvc.perform(post("/v1/agents/sessions").principal(actor(tenant))
                        .header(TENANT, tenant)
                        .header(IDEMPOTENCY_KEY, "contract-turns")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {"agent_id":"qwen-code",
                                 "input":[{"type":"input_text","text":"turns"}]}
                                """))
                .andReturn().getResponse()
                .getContentAsString(StandardCharsets.UTF_8)).get("id")
                .asText();
        legacyState(tenant, sessionId);
        awaitIdle(tenant, sessionId);
        TurnSummary first = java.util.Objects.requireNonNull(
                store.findLatestTurns(tenant, java.util.List.of(sessionId))
                        .get(sessionId));
        // The fixture Harness runs one Turn per Session, so the second Turn
        // is written as a failed dispatch would leave it.
        String second = "turn_" + UUID.randomUUID().toString()
                .replace("-", "");
        jdbc.update("INSERT INTO ma_turn (tenant_id, session_id,"
                        + " turn_id, prompt_id, input_json, payload_digest,"
                        + " status, error_code, gmt_create, gmt_modified,"
                        + " completed_at) VALUES (?, ?, ?, ?, '[]', 'digest',"
                        + " 'FAILED', 'hosted_harness_unavailable', ?, ?,"
                        + " ?)",
                tenant, sessionId, second, UUID.randomUUID().toString(),
                first.createdAt() + 1_000, first.createdAt() + 2_000,
                first.createdAt() + 2_000);

        JsonNode page = json(exchange(drift, "listTurns", 200,
                get("/v1/agents/sessions/{id}/turns", sessionId)
                        .param("limit", "1").header(TENANT, tenant), null));
        assertThat(page.at("/data/0/id").asText()).isEqualTo(second);
        assertThat(page.at("/data/0/status").asText()).isEqualTo("failed");
        assertThat(page.at("/data/0/error_code").asText())
                .isEqualTo("hosted_harness_unavailable");
        assertThat(page.get("has_more").asBoolean()).isTrue();
        JsonNode rest = json(exchange(drift, "listTurns", 200,
                get("/v1/agents/sessions/{id}/turns", sessionId)
                        .param("cursor", page.get("next_cursor").asText())
                        .header(TENANT, tenant), null));
        assertThat(rest.get("data")).hasSize(1);
        assertThat(rest.at("/data/0/id").asText()).isEqualTo(first.turnId());
        assertThat(rest.at("/data/0/status").asText()).isEqualTo("completed");
        assertThat(rest.at("/data/0/input_item_id").asText())
                .isEqualTo("item_" + first.turnId() + "_input");
        assertThat(rest.get("has_more").asBoolean()).isFalse();
        assertThat(rest.get("next_cursor").isNull()).isTrue();
        assertThat(code(exchange(drift, "listTurns", 400,
                get("/v1/agents/sessions/{id}/turns", sessionId)
                        .param("cursor", "bad").header(TENANT, tenant),
                null))).isEqualTo("invalid_cursor");
        assertThat(code(exchange(drift, "listTurns", 400,
                get("/v1/agents/sessions/{id}/turns", sessionId)
                        .param("limit", "101").header(TENANT, tenant),
                null))).isEqualTo("invalid_limit");
        exchange(drift, "listTurns", 400,
                get("/v1/agents/sessions/{id}/turns", sessionId), null);
        exchange(drift, "listTurns", 403,
                get("/v1/agents/sessions/{id}/turns", sessionId)
                        .header(TENANT, tenant)
                        .principal(actor(otherTenant)), null);
        assertThat(code(exchange(drift, "listTurns", 404,
                get("/v1/agents/sessions/{id}/turns", sessionId)
                        .header(TENANT, otherTenant), null)))
                .isEqualTo("session_not_found");

        assertThat(json(exchange(drift, "getTurn", 200,
                get("/v1/agents/sessions/{id}/turns/{turn}", sessionId,
                        first.turnId()).header(TENANT, tenant), null)))
                .isEqualTo(rest.at("/data/0"));
        assertThat(code(exchange(drift, "getTurn", 404,
                get("/v1/agents/sessions/{id}/turns/{turn}", sessionId,
                        "turn_missing").header(TENANT, tenant), null)))
                .isEqualTo("turn_not_found");
        assertThat(code(exchange(drift, "getTurn", 404,
                get("/v1/agents/sessions/{id}/turns/{turn}", sessionId,
                        second).header(TENANT, otherTenant), null)))
                .isEqualTo("session_not_found");
        assertThat(code(exchange(drift, "getTurn", 400,
                get("/v1/agents/sessions/{id}/turns/{turn}", sessionId,
                        "turn_" + "0".repeat(60)).header(TENANT, tenant),
                null))).isEqualTo("invalid_request");
        exchange(drift, "getTurn", 400,
                get("/v1/agents/sessions/{id}/turns/{turn}", sessionId,
                        second), null);
        exchange(drift, "getTurn", 403,
                get("/v1/agents/sessions/{id}/turns/{turn}", sessionId,
                        second).header(TENANT, tenant)
                        .principal(actor(otherTenant)), null);
    }

    private String code(String content) throws IOException {
        return json(content).at("/error/code").asText();
    }

    @Test
    void bothSurfacesReportTheSameSession() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String sessionId = json(mvc.perform(post(WEB_SHELL + "/sessions/create").principal(actor(tenant))
                        .header(TENANT, tenant)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {"idempotencyKey":"parity-create",
                                 "agentId":"qwen-code",
                                 "input":[{"type":"input_text","text":"hi"}]}
                                """))
                .andReturn().getResponse()
                .getContentAsString(StandardCharsets.UTF_8))
                .get("sessionId").asText();
        legacyState(tenant, sessionId);
        awaitMaterialized(tenant, sessionId);
        awaitIdle(tenant, sessionId);
        await().atMost(Duration.ofSeconds(5)).untilAsserted(() -> {
            JsonNode transcript = json(webShell(tenant, "/transcript/query",
                    "{\"sessionId\":\"%s\"}".formatted(sessionId)));
            assertThat(transcript.get("coveredSequence").asLong())
                    .isEqualTo(transcript.get("lastSequence").asLong());
        });

        JsonNode publicSession = json(mvc.perform(
                        get("/v1/agents/sessions/{id}", sessionId)
                                .header(TENANT, tenant))
                .andReturn().getResponse()
                .getContentAsString(StandardCharsets.UTF_8));
        JsonNode publicListed = json(mvc.perform(get("/v1/agents/sessions")
                        .header(TENANT, tenant))
                .andReturn().getResponse()
                .getContentAsString(StandardCharsets.UTF_8))
                .get("data").get(0);
        JsonNode webShellSession = json(webShell(tenant, "/sessions/get",
                "{\"sessionId\":\"%s\"}".formatted(sessionId)));
        JsonNode webShellListed = json(webShell(tenant, "/sessions/query",
                "{}")).get("data").get(0);
        JsonNode items = json(mvc.perform(
                        get("/v1/agents/sessions/{id}/items", sessionId)
                                .param("limit", "100").header(TENANT, tenant))
                .andReturn().getResponse()
                .getContentAsString(StandardCharsets.UTF_8));
        long snapshotThrough = items.get("snapshot_through_sequence").asLong();
        // Events name the Items and Parts that the Snapshot holds.
        Map<String, Set<String>> parts = new TreeMap<>();
        items.get("data").forEach(item -> {
            Set<String> ids = parts.computeIfAbsent(item.get("id").asText(),
                    ignored -> new TreeSet<>());
            item.get("content").forEach(part ->
                    ids.add(part.get("part_id").asText()));
        });
        JsonNode events = json(mvc.perform(
                        get("/v1/agents/sessions/{id}/events", sessionId)
                                .param("limit", "1000").header(TENANT, tenant)
                                .accept(MediaType.APPLICATION_JSON))
                .andReturn().getResponse()
                .getContentAsString(StandardCharsets.UTF_8)).get("data");
        List<String> named = new ArrayList<>();
        events.forEach(event -> {
            if (event.hasNonNull("content_part_id")) {
                named.add(event.get("content_part_id").asText());
                assertThat(parts.get(event.get("item_id").asText()))
                        .as("parts of %s", event.get("item_id"))
                        .contains(event.get("content_part_id").asText());
            } else if (event.hasNonNull("item_id")) {
                assertThat(parts).containsKey(event.get("item_id").asText());
            }
        });
        assertThat(named).isNotEmpty();
        for (JsonNode session : List.of(publicSession, publicListed)) {
            assertThat(session.get("id").asText()).isEqualTo(sessionId);
            assertThat(session.get("agent_revision").asText()).isEqualTo("1");
            JsonNode capabilities = json("""
                    {"items":true,"snapshots":true,"artifacts":false,
                     "resync":true,"session_lifecycle":true,"tasks":true,"actions":false,"session_close":true,
                     "session_archive":true,"session_unarchive":true,"session_delete":true,"context_compression":false,"btw":false,"recap":false}
                    """);
            assertThat(session.get("capabilities")).isEqualTo(capabilities);
            assertThat(session.get("replay_floor_sequence").asLong()).isZero();
            assertThat(session.get("snapshot_through_sequence").asLong())
                    .isPositive().isEqualTo(snapshotThrough);
            for (JsonNode other : List.of(webShellSession, webShellListed)) {
                assertThat(other.get("sessionId").asText())
                        .isEqualTo(sessionId);
                assertThat(other.get("agentId").asText())
                        .isEqualTo(session.get("agent_id").asText());
                assertThat(other.get("status").asText())
                        .isEqualTo(session.get("status").asText());
                assertThat(other.get("lastSequence").asLong())
                        .isPositive()
                        .isEqualTo(session.get("last_event_id").asLong());
                JsonNode webCapabilities = json("""
                                {"tasks":true,"artifacts":false,"actions":false,"workspaceTurns":false,"sessionClose":true,
                                 "sessionArchive":true,"sessionUnarchive":true,"sessionDelete":true,"cwdChange":false,"modelChange":false,"approvalModeChange":false,"inputAttachments":false,"rename":true,"contextCompression":false,"diagnostics":true,"actionQueryBatch":false,"btw":false,"recap":false,"clientFiles":false}
                                """);
                assertThat(other.get("capabilities")).isEqualTo(webCapabilities);
            }
        }

        String otherTenant = UUID.randomUUID().toString();
        for (MockHttpServletRequestBuilder foreign : List.of(
                get("/v1/agents/sessions/{id}", sessionId)
                        .header(TENANT, otherTenant),
                post(WEB_SHELL + "/sessions/get").header(TENANT, otherTenant)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"sessionId\":\"%s\"}"
                                .formatted(sessionId)))) {
            MockHttpServletResponse response = mvc.perform(foreign)
                    .andReturn().getResponse();
            assertThat(response.getStatus()).isEqualTo(404);
            assertThat(json(response.getContentAsString(
                            StandardCharsets.UTF_8))
                    .at("/error/code").asText())
                    .isEqualTo("session_not_found");
        }
    }

    @Test
    void gitSessionChangesAndPatchRequireOnlySessionAndOperationSpecificFields() {
        String pointer = CONTRACT.requestPointer(CONTRACT.operation("webShellWorkspaceGitInspect"));
        var request = objectMapper.createObjectNode().put("sessionId", "s").put("operation", "changes");
        assertThat(CONTRACT.validate(pointer, request)).isEmpty();
        for (String field : List.of("baseCommit", "scopeVersion", "workspaceId", "cwdRelative", "snapshot")) {
            assertThat(CONTRACT.validate(pointer, request.deepCopy().put(field, "a".repeat(64)))).as(field).isNotEmpty();
        }
        assertThat(CONTRACT.validate(pointer, request.put("operation", "patch"))).isNotEmpty();
        assertThat(CONTRACT.validate(pointer, request.put("snapshot", "A".repeat(64)))).isNotEmpty();
        assertThat(CONTRACT.validate(pointer, request.put("snapshot", "a".repeat(64)))).isEmpty();
        assertThat(CONTRACT.validate(pointer, request.put("sessionId", ""))).isNotEmpty();
    }

    @Test
    void gitCommandSchemasRequireUnambiguousLocatorsAndPreconditions() {
        String inspect = CONTRACT.requestPointer(CONTRACT.operation("webShellWorkspaceGitInspect"));
        var preview = objectMapper.createObjectNode().put("operation", "preview").put("sessionId", "s");
        assertThat(CONTRACT.validate(inspect, preview)).isEmpty();
        assertThat(CONTRACT.validate(inspect, preview.put("workspaceId", "w").put("cwdRelative", "."))).isNotEmpty();
        String mutate = CONTRACT.requestPointer(CONTRACT.operation("webShellWorkspaceGitMutate"));
        var branch = objectMapper.createObjectNode().put("operation", "createBranch").put("sessionId", "s")
                .put("requestId", "r").put("name", "topic").put("target", "a".repeat(64)).put("expectedHead", "b".repeat(40));
        assertThat(CONTRACT.validate(mutate, branch)).isNotEmpty();
        assertThat(CONTRACT.validate(mutate, branch.put("refsVersion", "c".repeat(64)))).isEmpty();
        String clone = CONTRACT.requestPointer(CONTRACT.operation("webShellWorkspaceGitClone"));
        var job = objectMapper.createObjectNode().put("operation", "cloneStatus").put("jobId", "a".repeat(32));
        assertThat(CONTRACT.validate(clone, job)).isEmpty();
        assertThat(CONTRACT.validate(clone, job.put("operation", "cloneRetry"))).isNotEmpty();
        assertThat(CONTRACT.validate(clone, job.put("requestId", "r"))).isEmpty();
        assertThat(CONTRACT.validate(clone, job.put("actor", "other"))).isNotEmpty();
        String prefix = "a".repeat(127);
        String cwd = (prefix + "/").repeat(7) + prefix + "😀";
        var pathRequest = objectMapper.createObjectNode().put("operation", "preview")
                .put("workspaceId", "ws").put("cwdRelative", cwd);
        assertThat(CONTRACT.validate(inspect, pathRequest)).isEmpty();
        pathRequest.put("cwdRelative", cwd + "b");
        assertThat(CONTRACT.validate(inspect, pathRequest)).isNotEmpty();

        for (String badBranch : List.of("a..b", "topic.", "a/.b", "a//b", "foo.lock", "v1.0+build", "HEAD")) {
            assertThat(CONTRACT.validate(mutate, branch.put("name", badBranch))).as(badBranch).isNotEmpty();
        }
        assertThat(CONTRACT.validate(mutate, branch.put("name", "topic/sub-1"))).isEmpty();
        var start = objectMapper.createObjectNode().put("operation", "cloneStart").put("requestId", "r")
                .put("name", "ok").put("url", "https://github.com/o/r");
        for (String badUrl : List.of("https://github.com/o/..", "https://github.com/o/.git", "https://github.com/a--b/r")) {
            assertThat(CONTRACT.validate(clone, start.put("url", badUrl))).as(badUrl).isNotEmpty();
        }
        for (String badName : List.of(".wip", "repo.", " foo", "a\u00a0")) {
            assertThat(CONTRACT.validate(clone, start.put("url", "https://github.com/o/r").put("name", badName))).as(badName).isNotEmpty();
        }
    }

    @Test
    void gitCommandImplementationStatusesMatchDeclaredReadiness() {
        for (var expected : Map.of("webShellWorkspaceGitInspect", "implemented",
                "webShellWorkspaceGitMutate", "partial", "webShellWorkspaceGitClone", "partial").entrySet()) {
            assertThat(CONTRACT.operation(expected.getKey()).node().path("x-qwen-implementation-status").asText())
                    .as(expected.getKey()).isEqualTo(expected.getValue());
        }
    }

    @Test
    void gitCommandResultSchemasMatchHttpEnvelopes() throws Exception {
        String suffix = "/content/application~1json/schema";
        String inspect = CONTRACT.responsePointer(CONTRACT.operation("webShellWorkspaceGitInspect"), 200) + suffix;
        String mutate = CONTRACT.responsePointer(CONTRACT.operation("webShellWorkspaceGitMutate"), 200) + suffix;
        String clone = CONTRACT.responsePointer(CONTRACT.operation("webShellWorkspaceGitClone"), 200) + suffix;
        String hash = "a".repeat(64), head = "b".repeat(40), job = "c".repeat(32);
        String refs = """
                {"operation":"refs","data":{"v":1,"target":"%s","head":"%s","refsVersion":"%s",
                 "branches":[{"name":"main","oid":"%s","current":true,"occupied":false},
                             {"name":"topic","oid":"%s","current":false,"occupied":true,"upstream":"origin/topic","ahead":0,"behind":3}],
                 "remotes":[{"name":"company.com"},{"name":"origin","url":"https://github.com/a/b"}]}}
                """.formatted(hash, head, hash, head, hash);
        String preview = """
                {"operation":"preview","data":{"v":1,"target":"%s","head":"%s","previewId":"%s",
                 "files":[{"path":"src/a.txt","version":"%s","staged":true,"unstaged":false}],
                 "stagedPatch":"diff --git a/x b/x\\n","identity":{"name":"Jane (Dev)","email":"Jane.Doe+dev@Example.COM"}}}
                """.formatted(hash, head, hash, hash);
        String succeeded = """
                {"operation":"cloneStatus","data":{"v":1,"jobId":"%s","state":"succeeded","percent":100,"workspaceId":"w-1"}}
                """.formatted(job);
        assertThat(CONTRACT.validate(inspect, objectMapper.readTree(refs))).isEmpty();
        assertThat(CONTRACT.validate(inspect, objectMapper.readTree(preview))).isEmpty();
        assertThat(CONTRACT.validate(mutate, objectMapper.readTree(
                "{\"operation\":\"stage\",\"data\":{\"v\":1,\"head\":\"" + head + "\"}}"))).isEmpty();
        assertThat(CONTRACT.validate(clone, objectMapper.readTree(succeeded))).isEmpty();
        assertThat(CONTRACT.validate(clone, objectMapper.readTree(succeeded.replace("succeeded", "failed")))).isNotEmpty();
        assertThat(CONTRACT.validate(inspect, objectMapper.readTree(refs.replace("\"ahead\":0", "\"ahead\":9007199254740992")))).isNotEmpty();
        assertThat(CONTRACT.validate(inspect, objectMapper.readTree(refs.replace("company.com", "a..b")))).isNotEmpty();
        assertThat(CONTRACT.validate(inspect, objectMapper.readTree(preview.replace("Jane.Doe+dev@Example.COM", "a b@c")))).isNotEmpty();
        assertThat(CONTRACT.validate(inspect, objectMapper.readTree(refs.replace("\"name\":\"main\"", "\"name\":\"‮main\"")))).isNotEmpty();
        assertThat(CONTRACT.validate(inspect, objectMapper.readTree(refs.replace("origin/topic", "origin/‮topic")))).isNotEmpty();
        var refsNode = objectMapper.readTree(refs);
        ((com.fasterxml.jackson.databind.node.ObjectNode) refsNode.at("/data/branches/0")).put("name", " ");
        assertThat(CONTRACT.validate(inspect, refsNode)).isNotEmpty();
        for (String ws : List.of("\u00a0", "\u3000", "\uFEFF")) {
            ((com.fasterxml.jackson.databind.node.ObjectNode) refsNode.at("/data/branches/0")).put("name", ws);
            assertThat(CONTRACT.validate(inspect, refsNode)).isNotEmpty();
        }
    }

    @Test
    void webShellGitOperationsEnumMatchesProviderAllowlist() {
        assertThat(WorkspaceGitCapabilities.ALLOWED_OPERATIONS).contains("switchBranch");
        assertThat(CONTRACT.node("/components/schemas/WebShellGitOperations/items/enum"))
                .extracting(JsonNode::asText)
                .containsExactly("preview", "stage", "unstage", "commit", "refs", "createBranch", "switchBranch",
                        "addRemote", "setRemote", "removeRemote")
                .containsExactlyInAnyOrderElementsOf(WorkspaceGitCapabilities.ALLOWED_OPERATIONS);
    }

    @Test
    void webShellMutateVariantsKeepSwitchBranchWorkspaceOnly() {
        JsonNode session = null;
        JsonNode workspace = null;
        int switched = 0;
        for (JsonNode branch : CONTRACT.node("/components/schemas/WebShellWorkspaceGitMutateRequest/oneOf")) {
            boolean createBranch = false;
            boolean switchBranch = false;
            for (JsonNode operation : branch.path("properties").path("operation").path("enum")) {
                createBranch |= "createBranch".equals(operation.asText());
                switchBranch |= "switchBranch".equals(operation.asText());
            }
            boolean sessionScope = false;
            boolean workspaceScope = false;
            boolean cwdScope = false;
            for (JsonNode field : branch.path("required")) {
                sessionScope |= "sessionId".equals(field.asText());
                workspaceScope |= "workspaceId".equals(field.asText());
                cwdScope |= "cwdRelative".equals(field.asText());
            }
            if (switchBranch) {
                switched++;
                assertThat(workspaceScope).isTrue();
                assertThat(cwdScope).isTrue();
                assertThat(sessionScope).isFalse();
            }
            if (!createBranch) {
                continue;
            }
            if (sessionScope) {
                session = branch;
            } else if (workspaceScope) {
                workspace = branch;
            }
        }
        assertThat(switched).isOne();
        assertThat(session).isNotNull();
        assertThat(workspace).isNotNull();
        assertThat(session.path("properties").path("operation").path("enum"))
                .extracting(JsonNode::asText).containsExactly("createBranch");
        assertThat(workspace.path("properties").path("operation").path("enum"))
                .extracting(JsonNode::asText).containsExactly("createBranch", "switchBranch");
    }

    @Test
    void openApiDocumentFitsGitHubInlineContentLimit() throws Exception {
        try (InputStream input = OpenApiContract.class.getResourceAsStream("/" + OpenApiContract.RESOURCE)) {
            assertThat(input).isNotNull();
            assertThat(input.readNBytes(1_048_577)).hasSizeLessThan(1_048_576);
        }
    }

    @Test
    void gitDiscoveryRequiresTheFullSessionWorktreeForInspection() throws Exception {
        String pointer = CONTRACT.responsePointer(CONTRACT.operation("webShellWorkspaceGitRead"), 200)
                + "/content/application~1json/schema";
        var response = objectMapper.createObjectNode().put("operation", "capabilities");
        var data = response.putObject("data").put("v", 1).put("workspaceId", "ws").put("cwdRelative", ".")
                .put("gitRead", true).put("gitInspect", false);
        assertThat(CONTRACT.validate(pointer, response)).isEmpty();
        data.put("gitInspect", true);
        assertThat(CONTRACT.validate(pointer, response)).isNotEmpty();
        data.put("sessionId", "s").put("worktreeId", "wt").put("worktreeRevision", 2);
        assertThat(CONTRACT.validate(pointer, response)).isEmpty();
        data.put("worktreeRevision", 0);
        assertThat(CONTRACT.validate(pointer, response)).isNotEmpty();
        data.put("worktreeRevision", 2);
        for (String key : List.of("sessionId", "worktreeId", "worktreeRevision", "gitRead", "gitInspect")) {
            var incomplete = response.deepCopy();
            ((ObjectNode) incomplete.get("data")).remove(key);
            assertThat(CONTRACT.validate(pointer, incomplete)).as(key).isNotEmpty();
        }
        data.put("gitInspect", false).remove("worktreeRevision");
        assertThat(CONTRACT.validate(pointer, response)).isNotEmpty();
        response.putObject("data").put("v", 1).put("workspaceId", "ws").put("cwdRelative", ".")
                .put("gitRead", true).put("gitInspect", false).put("worktreeId", "wt");
        assertThat(CONTRACT.validate(pointer, response)).isNotEmpty();
    }

    @Test
    void gitReadsRequireExactlyOneLocatorAndOnlyOperationFields() throws Exception {
        String pointer = CONTRACT.requestPointer(CONTRACT.operation("webShellWorkspaceGitRead"));
        for (var locator : List.of(Map.of("sessionId", "s"), Map.of("workspaceId", "ws", "cwdRelative", "."))) {
            for (String op : List.of("status", "diff", "diffFile", "log", "capabilities")) {
                ObjectNode request = objectMapper.valueToTree(locator);
                request.put("operation", op);
                if ("diffFile".equals(op)) {
                    assertThat(CONTRACT.validate(pointer, request)).isNotEmpty();
                    assertThat(CONTRACT.validate(pointer, request.put("path", "a\nb"))).isNotEmpty();
                    assertThat(CONTRACT.validate(pointer, request.put("path", "x".repeat(1025)))).isNotEmpty();
                    request.put("path", "src/a.ts");
                } else if ("log".equals(op)) {
                    request.put("skip", 0).put("limit", 50);
                }
                assertThat(CONTRACT.validate(pointer, request)).as(request.toString()).isEmpty();
                assertThat(CONTRACT.validate(pointer, request.put("auth", "extra"))).isNotEmpty();
            }
        }
        for (String invalid : List.of(
                "{\"sessionId\":\"s\",\"workspaceId\":\"ws\",\"cwdRelative\":\".\",\"operation\":\"status\"}",
                "{\"sessionId\":\"s\",\"cwdRelative\":\".\",\"operation\":\"diff\"}",
                "{\"workspaceId\":\"ws\",\"operation\":\"log\"}",
                "{\"sessionId\":\"s\",\"operation\":\"status\",\"skip\":0}")) {
            assertThat(CONTRACT.validate(pointer, json(invalid))).as(invalid).isNotEmpty();
        }
    }

    @Test
    void webShellSubmitAcceptsTheWidenedMetadataShape() throws Exception {
        // The exact body the integration suite posts to /turns/submit for
        // the metadata widening must conform to the published
        // WebShellSubmitRequest: re-tightening WebShellMetadata (or the
        // request's additionalProperties) turns this red.
        assertThat(CONTRACT.validate(
                "#/components/schemas/WebShellSubmitRequest",
                objectMapper.readTree("""
                        {"sessionId":"00000000-0000-4000-8000-000000000000",
                         "idempotencyKey":"metadata-submit",
                         "input":[{"type":"input_text","text":"hi"}],
                         "metadata":{"clientId":"client-1","other":"trace"}}
                        """))).isEmpty();
    }

    @Test
    void sessionPolicyContractsCarryClassifierRulesAndOmitAnEmptySelection() throws Exception {
        var rules = Map.of("allow", List.of("Read"), "ask", List.<String>of(), "deny", List.of("Bash(rm *)"));
        var options = new ApiModels.WebShellSessionApproval("auto", 1, List.of("default", "auto"), true,
                false, false, true, true, rules);
        JsonNode selected = objectMapper.valueToTree(options);
        assertThat(CONTRACT.validate("#/components/schemas/WebShellSessionApproval", selected)).isEmpty();
        assertThat(selected.path("permissionRulesSupported").asBoolean()).isTrue();
        var result = new ApiModels.WebShellApprovalChangeResult("session", "auto", 1, false, false, rules);
        assertThat(CONTRACT.validate("#/components/schemas/WebShellApprovalChangeResult", objectMapper.valueToTree(result))).isEmpty();
        JsonNode legacy = objectMapper.valueToTree(new ApiModels.WebShellApprovalChangeResult("session", "default", 1, false));
        assertThat(legacy.has("permissionRules")).isFalse();
        assertThat(CONTRACT.validate("#/components/schemas/WebShellApprovalChangeResult", legacy)).isEmpty();
        assertThat(CONTRACT.validate("#/components/schemas/WebShellChangeApprovalRequest", objectMapper.readTree("""
                {"sessionId":"session","approvalMode":"auto","expectedRevision":0,"idempotencyKey":"rules",
                 "permissionRules":{"allow":[],"ask":[],"deny":[]}}
                """))).isEmpty();
        assertThat(CONTRACT.validate("#/components/schemas/ManagedPermissionRules", objectMapper.readTree("""
                {"allow":["Read","Read"],"ask":[],"deny":[]}
                """))).isNotEmpty();
    }

    @Test
    void thePublishedAggregateBudgetIsTheEnforcedOne() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String sessionId = json(mvc.perform(
                        post(WEB_SHELL + "/sessions/create").principal(actor(tenant))
                                .header(TENANT, tenant)
                                .contentType(MediaType.APPLICATION_JSON)
                                .content("{\"idempotencyKey\":\"budget-create\","
                                        + "\"agentId\":\"qwen-code\",\"input\":[]}"))
                .andReturn().getResponse().getContentAsString(StandardCharsets.UTF_8))
                .get("sessionId").asText();
        legacyState(tenant, sessionId);
        // Every published copy of the budget states the same three
        // enforced numbers: the aggregate, the per-block cap and the
        // durable-record ceiling.
        long publishedAggregate = 0, publishedBlock = 0, publishedKib = 0;
        for (String schema : List.of("CreateSessionRequest",
                "InputMessageEventRequest", "WebShellCreateRequest",
                "WebShellSubmitRequest")) {
            String description = CONTRACT.node("/components/schemas/"
                    + schema + "/properties/input/description").asText();
            long aggregate = publishedNumber(description,
                    "([0-9,]+)-character aggregate", schema);
            long perBlock = publishedNumber(description,
                    "per-block ([0-9,]+)-character cap", schema);
            long kib = publishedNumber(description,
                    "(\\d+) KiB durable-record limit", schema);
            if (publishedAggregate == 0) {
                publishedAggregate = aggregate;
                publishedBlock = perBlock;
                publishedKib = kib;
            } else {
                assertThat(aggregate).as("%s aggregate", schema)
                        .isEqualTo(publishedAggregate);
                assertThat(perBlock).as("%s per-block cap", schema)
                        .isEqualTo(publishedBlock);
                assertThat(kib).as("%s durable-record KiB", schema)
                        .isEqualTo(publishedKib);
            }
        }
        assertThat(publishedKib * 1024)
                .as("published durable-record limit is the enforced one")
                .isEqualTo(ManagedSessionStoreModels.MAX_INLINE_RESOURCE_BYTES);
        assertThat(CONTRACT.node("/components/schemas/InputTextBlock"
                + "/properties/text/maxLength").asLong())
                .as("published per-block maxLength is the enforced"
                        + " per-block cap")
                .isEqualTo(publishedBlock);

        // The enforced numbers are read out of the 400s the server
        // returns, so no copy of either constant lives in this test.
        String block = "{\"type\":\"input_text\",\"text\":\""
                + "x".repeat((int) publishedBlock) + "\"}";
        String oversizedInput = (block + ",").repeat(4) + block;
        String oversized = "{\"idempotencyKey\":\"budget-submit\","
                + "\"sessionId\":\"" + sessionId + "\",\"input\":["
                + oversizedInput + "]}";
        String message = json(webShell(tenant, "/turns/submit", oversized))
                .path("error").path("message").asText();
        var enforcedMatcher = java.util.regex.Pattern
                .compile("exceeds the (\\d+) character aggregate limit")
                .matcher(message);
        assertThat(enforcedMatcher.find())
                .as("400 message names the budget: %s", message).isTrue();
        assertThat(Long.parseLong(enforcedMatcher.group(1)))
                .as("enforced aggregate matches the published one")
                .isEqualTo(publishedAggregate);

        // The public events route enforces the same budget, not just the
        // WebShell one; there the idempotency key travels in the
        // Idempotency-Key header instead of the body.
        MockHttpServletResponse publicRefusal = mvc.perform(
                        post("/v1/agents/sessions/{id}/events", sessionId)
                                .header(TENANT, tenant)
                                .header(IDEMPOTENCY_KEY,
                                        "budget-public-submit")
                                .contentType(MediaType.APPLICATION_JSON)
                                .content("{\"type\":\"agent.session.input."
                                        + "message\",\"input\":["
                                        + oversizedInput + "]}"))
                .andReturn().getResponse();
        assertThat(publicRefusal.getStatus())
                .as("public events route refuses the oversized body")
                .isEqualTo(400);
        JsonNode publicError = json(publicRefusal.getContentAsString(
                StandardCharsets.UTF_8)).path("error");
        assertThat(publicError.path("code").asText())
                .isEqualTo("invalid_input");
        assertThat(publicError.path("message").asText())
                .as("public route 400 names the same aggregate budget")
                .isEqualTo(message);

        // One block at published+1 characters stays under the aggregate,
        // so this 400 can only come from the per-block cap.
        String overCap = "{\"idempotencyKey\":\"budget-block\","
                + "\"sessionId\":\"" + sessionId + "\",\"input\":["
                + "{\"type\":\"input_text\",\"text\":\""
                + "x".repeat((int) publishedBlock + 1) + "\"}]}";
        String blockMessage = json(webShell(tenant, "/turns/submit", overCap))
                .path("error").path("message").asText();
        var enforcedBlockMatcher = java.util.regex.Pattern
                .compile("exceeds the (\\d+) character per-block limit")
                .matcher(blockMessage);
        assertThat(enforcedBlockMatcher.find())
                .as("400 message names the per-block cap: %s", blockMessage)
                .isTrue();
        assertThat(Long.parseLong(enforcedBlockMatcher.group(1)))
                .as("enforced per-block cap matches the published one")
                .isEqualTo(publishedBlock);

        // The counted unit is the code point, matching the published
        // maxLength: a 600,000-emoji block is 1,200,000 UTF-16 units, so a
        // String.length()-based cap would refuse what the schema admits.
        // Each arm submits to its own session: a second submit while a Turn
        // is active is a 409, not a budget decision.
        String emojiBlock = "{\"type\":\"input_text\",\"text\":\""
                + "\uD83D\uDE00".repeat(600_000) + "\"}";
        mvc.perform(post(WEB_SHELL + "/turns/submit").header(TENANT, tenant)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"idempotencyKey\":\"budget-emoji-block\","
                                + "\"sessionId\":\"" + budgetSession(tenant, 1)
                                + "\",\"input\":[" + emojiBlock + "]}"))
                .andExpect(status().isAccepted());
        // 2,000,001 code points stay inside the 4,000,000 aggregate but are
        // 4,000,002 UTF-16 units: admitted only when the aggregate counts
        // code points too.
        String emojiThird = "{\"type\":\"input_text\",\"text\":\""
                + "\uD83D\uDE00".repeat(666_667) + "\"}";
        mvc.perform(post(WEB_SHELL + "/turns/submit").header(TENANT, tenant)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"idempotencyKey\":\"budget-emoji-sum\","
                                + "\"sessionId\":\"" + budgetSession(tenant, 2)
                                + "\",\"input\":[" + emojiThird + ","
                                + emojiThird + "," + emojiThird + "]}"))
                .andExpect(status().isAccepted());
    }

    private String budgetSession(String tenant, int index) throws Exception {
        String sessionId = json(mvc.perform(
                        post(WEB_SHELL + "/sessions/create").principal(actor(tenant))
                                .header(TENANT, tenant)
                                .contentType(MediaType.APPLICATION_JSON)
                                .content("{\"idempotencyKey\":\"budget-create-" + index + "\","
                                        + "\"agentId\":\"qwen-code\",\"input\":[]}"))
                .andReturn().getResponse().getContentAsString(StandardCharsets.UTF_8))
                .get("sessionId").asText();
        legacyState(tenant, sessionId);
        return sessionId;
    }

    private static long publishedNumber(String description, String pattern,
            String schema) {
        var matcher = java.util.regex.Pattern.compile(pattern)
                .matcher(description);
        assertThat(matcher.find())
                .as("%s input description publishes %s", schema, pattern)
                .isTrue();
        return Long.parseLong(matcher.group(1).replace(",", ""));
    }

    @Test
    void requestIdsAreEchoedOnlyWhenSafe() throws Exception {
        String tenant = UUID.randomUUID().toString();
        MockHttpServletResponse traced = mvc.perform(get("/v1/agents/sessions")
                        .header(TENANT, tenant)
                        .header(RequestIdFilter.HEADER, "gateway-trace-1"))
                .andReturn().getResponse();
        assertThat(traced.getHeader(RequestIdFilter.HEADER))
                .isEqualTo("gateway-trace-1");

        for (String unsafe : List.of("two words", "x".repeat(129))) {
            MockHttpServletResponse replaced = mvc.perform(
                            get("/v1/agents/sessions")
                                    .header(TENANT, tenant)
                                    .header(RequestIdFilter.HEADER, unsafe))
                    .andReturn().getResponse();
            assertThat(UUID.fromString(
                    replaced.getHeader(RequestIdFilter.HEADER))).isNotNull();
        }

        MockHttpServletResponse ignored = mvc.perform(
                        post(WEB_SHELL + "/sessions/create").principal(actor(tenant))
                                .header(TENANT, tenant)
                                .header(RequestIdFilter.HEADER,
                                        "gateway-trace-2")
                                .contentType(MediaType.APPLICATION_JSON)
                                .content("""
                                        {"requestId":"line\\nbreak",
                                         "idempotencyKey":"request-id",
                                         "agentId":"qwen-code","input":[]}
                                        """))
                .andReturn().getResponse();
        assertThat(ignored.getStatus()).isEqualTo(202);
        assertThat(ignored.getHeader(RequestIdFilter.HEADER))
                .isEqualTo("gateway-trace-2");

        assertThat(mvc.perform(post(WEB_SHELL + "/sessions/create").principal(actor(tenant))
                        .header(TENANT, tenant)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {"requestId":"%s","idempotencyKey":"too-long",
                                 "agentId":"qwen-code","input":[]}
                                """.formatted("x".repeat(129))))
                .andReturn().getResponse().getStatus()).isEqualTo(400);
    }

    private static AuthenticatedTenantActor actor(String tenant) {
        return actor(tenant, "actor-a");
    }

    private static AuthenticatedTenantActor actor(String tenant, String actorId) {
        return new AuthenticatedTenantActor() {
            @Override
            public String tenantId() {
                return tenant;
            }

            @Override
            public String actorId() {
                return actorId;
            }

            @Override
            public String getName() {
                return actorId;
            }
        };
    }

    private String webShell(String tenant, String path, String body)
            throws Exception {
        return mvc.perform(post(WEB_SHELL + path).header(TENANT, tenant)
                        .contentType(MediaType.APPLICATION_JSON).content(body))
                .andReturn().getResponse()
                .getContentAsString(StandardCharsets.UTF_8);
    }

    @Test
    void javaDurableAdmissionNamesTheOperationItsAdmissionSaved()
            throws Exception {
        String tenant = UUID.randomUUID().toString();
        Map<String, String> drift = new TreeMap<>();
        String sessionId = json(exchange(drift, "createSession", 202,
                post("/v1/agents/sessions").principal(actor(tenant)).header(TENANT, tenant)
                        .header(IDEMPOTENCY_KEY, "durable-on-create"),
                """
                {"agent_id":"qwen-code","agent_revision":"1","input":[]}
                """)).get("id").asText();
        legacyState(tenant, sessionId);
        String hold = """
                {"type":"agent.session.input.message",
                 "input":[{"type":"input_text","text":"hold"}]}
                """;
        JsonNode input = json(exchange(drift, "postSessionEvent", 202,
                post("/v1/agents/sessions/{id}/events", sessionId)
                        .header(TENANT, tenant)
                        .header(IDEMPOTENCY_KEY, "durable-on-input"), hold));
        String operationId = input.get("operation_id").asText();
        assertThat(operationId).startsWith("op_");
        assertThat(input.get("admission_stage").asText())
                .isEqualTo("java_durable");
        assertThat(input.get("delivery_state").asText()).isEqualTo("pending");
        assertThat(input.get("replayed").asBoolean()).isFalse();
        String turnId = input.get("turn_id").asText();
        int cancels = awaitHeldTurn();
        // A lost response replays the same operation, whatever its latest stage.
        JsonNode retry = json(exchange(drift, "postSessionEvent", 202,
                post("/v1/agents/sessions/{id}/events", sessionId)
                        .header(TENANT, tenant)
                        .header(IDEMPOTENCY_KEY, "durable-on-input"), hold));
        assertThat(retry.get("replayed").asBoolean()).isTrue();
        assertThat(retry.get("operation_id").asText()).isEqualTo(operationId);
        assertThat(retry.get("turn_id").asText()).isEqualTo(turnId);
        JsonNode cancel = json(exchange(drift, "postSessionEvent", 202,
                post("/v1/agents/sessions/{id}/events", sessionId)
                        .header(TENANT, tenant)
                        .header(IDEMPOTENCY_KEY, "durable-on-cancel"),
                """
                {"type":"agent.session.cancel",
                 "turn_id":"%s"}
                """.formatted(turnId)));
        String cancelId = cancel.get("operation_id").asText();
        assertThat(cancelId).startsWith("op_").isNotEqualTo(operationId);
        assertThat(cancel.get("admission_stage").asText())
                .isEqualTo("java_durable");
        assertThat(cancel.get("delivery_state").asText()).isEqualTo("pending");
        settleCancelledTurn(tenant, sessionId, cancels);
        // Each id resolves through the operation query to its own command.
        for (var expected : Map.of(operationId, "submit_input", cancelId,
                "cancel").entrySet()) {
            JsonNode operation = json(exchange(drift, "getSessionCwdOperation",
                    200, get("/v1/agents/sessions/{id}/operations/{op}",
                            sessionId, expected.getKey())
                            .header(TENANT, tenant), null));
            assertThat(operation.get("type").asText())
                    .isEqualTo(expected.getValue());
            assertThat(operation.get("status").asText()).isEqualTo("completed");
        }
        // The fixture Harness serves one Turn per Session, so use a fresh Session.
        String plainId = json(exchange(drift, "createSession", 202,
                post("/v1/agents/sessions").principal(actor(tenant)).header(TENANT, tenant)
                        .header(IDEMPOTENCY_KEY, "durable-on-plain-create"),
                """
                {"agent_id":"qwen-code","agent_revision":"1","input":[]}
                """)).get("id").asText();
        legacyState(tenant, plainId);
        JsonNode plain = json(exchange(drift, "postSessionEvent", 202,
                post("/v1/agents/sessions/{id}/events", plainId)
                        .header(TENANT, tenant)
                        .header(IDEMPOTENCY_KEY, "durable-on-plain"),
                """
                {"type":"agent.session.input.message",
                 "input":[{"type":"input_text","text":"plain"}]}
                """));
        assertThat(plain.path("operation_id").asText()).startsWith("op_");
        assertThat(plain.path("admission_stage").asText()).isEqualTo("java_durable");
        awaitIdle(tenant, plainId);
        String webSessionId = json(exchange(drift, "webShellCreateSession",
                202, post(WEB_SHELL + "/sessions/create").principal(actor(tenant))
                        .header(TENANT, tenant),
                """
                {"requestId":"durable-on","idempotencyKey":"durable-on-web",
                 "agentId":"qwen-code","title":"web","input":[]}
                """)).get("sessionId").asText();
        legacyState(tenant, webSessionId);
        JsonNode web = json(exchange(drift, "webShellSubmitTurn", 202,
                post(WEB_SHELL + "/turns/submit").header(TENANT, tenant),
                """
                {"idempotencyKey":"durable-on-web-submit","sessionId":"%s",
                 "input":[{"type":"input_text","text":"web"}]}
                """.formatted(webSessionId)));
        assertThat(web.get("operationId").asText()).startsWith("op_");
        assertThat(web.get("admissionStage").asText()).isEqualTo("java_durable");
        assertThat(web.get("deliveryState").asText()).isEqualTo("pending");
        awaitIdle(tenant, webSessionId);
        assertThat(drift).isEmpty();
    }

    private void exchangeExtensions(Map<String, String> drift, String tenant,
            AuthenticatedTenantActor actor, String sessionId) throws Exception {
        String base = "/v1/agents/workspaces/ws-default/extensions";
        String id = "ext_11111111-1111-4111-8111-111111111111";
        // Must stay unknown to the seeded configuration, whose fixture command
        // carries the 11111111 operationId.
        String operation = "22222222-2222-4222-8222-222222222222";
        String digest = "a".repeat(64);
        String encodedManifest = java.util.Base64.getUrlEncoder().withoutPadding().encodeToString(("{\"schemaVersion\":1,\"compilerVersion\":1,"
                + "\"name\":\"fixture\",\"version\":\"1\",\"target\":{\"platform\":\"linux\",\"arch\":\"x64\"},\"components\":[\"skills\"]}")
                .getBytes(StandardCharsets.UTF_8));
        exchange(drift, "listWorkspaceExtensionPackages", 200, get(base).header(TENANT, tenant).principal(actor), null);
        exchange(drift, "importWorkspaceExtensionSource", 401, post(base + "/source-imports").header(TENANT, tenant)
                .header(IDEMPOTENCY_KEY, "source-import"),
                "{\"reference\":{\"providerId\":\"dataworks\",\"kind\":\"skill\",\"resourceId\":\"skill_1\",\"revision\":\"1\"},\"target\":{\"platform\":\"linux\",\"arch\":\"any\"}}");
        exchange(drift, "getWorkspaceExtensionSourceImport", 404,
                get(base + "/source-imports/missing").header(TENANT, tenant).principal(actor), null);
        exchange(drift, "lookupWorkspaceExtensionSourceImport", 404,
                get(base + "/source-imports").header(TENANT, tenant).principal(actor).header(IDEMPOTENCY_KEY, "missing"), null);
        exchange(drift, "createWorkspaceExtensionPackage", 401, post(base).header(TENANT, tenant)
                .header(IDEMPOTENCY_KEY, "extension-publish").param("manifest", encodedManifest).param("packageDigest", digest)
                .contentType(MediaType.APPLICATION_OCTET_STREAM).content("archive"), null);
        exchange(drift, "publishWorkspaceExtensionPackage", 401, put(base + "/" + id + "/packages/" + digest)
                .header(TENANT, tenant).header(IDEMPOTENCY_KEY, "extension-update").param("manifest", encodedManifest)
                .contentType(MediaType.APPLICATION_OCTET_STREAM).content("archive"), null);
        exchange(drift, "getWorkspaceExtensionPackage", 404, get(base + "/" + id + "/packages/1")
                .param("packageDigest", digest).header(TENANT, tenant).principal(actor), null);
        exchange(drift, "readWorkspaceExtensionArchive", 404, get(base + "/" + id + "/packages/1/archive")
                .param("packageDigest", digest).header(TENANT, tenant).principal(actor), null);
        exchange(drift, "getWorkspaceExtensionPackageSettings", 404, get(base + "/" + id + "/settings")
                .header(TENANT, tenant).principal(actor), null);
        exchange(drift, "setWorkspaceExtensionPackageSettings", 401, post(base + "/" + id + "/settings")
                .header(TENANT, tenant).header(IDEMPOTENCY_KEY, "extension-settings"), "{\"expectedRevision\":0,\"values\":{}}");
        exchange(drift, "getWorkspaceExtensionPackageOperation", 404, get(base + "/operations/" + operation)
                .header(TENANT, tenant).principal(actor), null);
        String web = WEB_SHELL + "/workspace-extensions";
        String workspace = "{\"workspaceId\":\"ws-default\"";
        String extension = workspace + ",\"extensionId\":\"" + id + "\"";
        exchange(drift, "queryWorkspaceExtensionPackages", 200, post(web + "/query").header(TENANT, tenant).principal(actor), workspace + "}");
        exchange(drift, "queryWorkspaceExtensionPackage", 404, post(web + "/packages/query").header(TENANT, tenant).principal(actor),
                workspace + ",\"pin\":{\"extensionId\":\"" + id + "\",\"packageRevision\":1,\"packageDigest\":\"" + digest + "\"}}");
        exchange(drift, "queryWorkspaceExtensionPackageSettings", 404, post(web + "/settings/query").header(TENANT, tenant).principal(actor), extension + "}");
        exchange(drift, "submitWorkspaceExtensionPackageSettings", 401, post(web + "/settings/submit").header(TENANT, tenant),
                extension + ",\"idempotencyKey\":\"extension-settings-web\",\"expectedRevision\":0,\"values\":{}}");
        exchange(drift, "queryWorkspaceExtensionPackageOperation", 404, post(web + "/operations/query").header(TENANT, tenant).principal(actor),
                workspace + ",\"operationId\":\"" + operation + "\"}");
        exchange(drift, "publishWebShellWorkspaceExtensionPackage", 401, post(web + "/publish").header(TENANT, tenant)
                .header(IDEMPOTENCY_KEY, "extension-publish-web").param("workspaceId", "ws-default").param("packageDigest", digest).param("manifest", encodedManifest)
                .contentType(MediaType.APPLICATION_OCTET_STREAM).content("archive"), null);
        String session = "/v1/agents/sessions/" + sessionId + "/extensions";
        String degradedSnapshot = exchange(drift, "getSessionExtensionConfiguration", 200, get(session).header(TENANT, tenant).principal(actor), null);
        assertThat(json(degradedSnapshot).path("degradedComponents").path(id).toString()).isEqualTo("[\"hooks\",\"workflows\"]");
        assertThat(json(degradedSnapshot).path("extensions").get(0).path("extensionId").asText()).isEqualTo(id);
        assertThat(CONTRACT.node("/components/schemas/ManagedExtensionPackageManifest/properties/components/items/enum"))
                .extracting(JsonNode::asText).containsExactlyElementsOf(ManagedExtensionPackages.COMPONENTS);
        exchange(drift, "applySessionExtensionConfiguration", 409, post(session).header(TENANT, tenant).principal(actor)
                .header(IDEMPOTENCY_KEY, "extension-apply"), "{\"expectedConfigRevision\":0,\"extensions\":[]}");
        exchange(drift, "getSessionExtensionOperation", 404, get(session + "/operations/" + operation).header(TENANT, tenant).principal(actor), null);
        exchange(drift, "continueSessionExtensionOperation", 409, post(session + "/operations/" + operation + "/continue").header(TENANT, tenant).principal(actor), null);
        exchange(drift, "recoverPreviousSessionExtensions", 409, post(session + "/operations/" + operation + "/recover-previous").header(TENANT, tenant).principal(actor), null);
        String query = "{\"sessionId\":\"" + sessionId + "\"";
        String control = query + ",\"operationId\":\"" + operation + "\"}";
        String webSnapshot = exchange(drift, "webShellSessionExtensionsQuery", 200, post(WEB_SHELL + "/session-extensions/query").header(TENANT, tenant).principal(actor), query + "}");
        assertThat(json(webSnapshot).path("degradedComponents").path(id).toString()).isEqualTo("[\"hooks\",\"workflows\"]");
        exchange(drift, "webShellSessionExtensionsSubmit", 409, post(WEB_SHELL + "/session-extensions/submit").header(TENANT, tenant).principal(actor),
                query + ",\"idempotencyKey\":\"extension-apply-web\",\"command\":{\"expectedConfigRevision\":0,\"extensions\":[]}}");
        exchange(drift, "webShellSessionExtensionsContinue", 409, post(WEB_SHELL + "/session-extensions/continue").header(TENANT, tenant).principal(actor), control);
        exchange(drift, "webShellSessionExtensionsRecoverPrevious", 409, post(WEB_SHELL + "/session-extensions/recover-previous").header(TENANT, tenant).principal(actor), control);
        String metadata = java.util.Base64.getUrlEncoder().withoutPadding().encodeToString(
                ("{\"sourceKind\":\"skill\",\"sourceDigest\":\"" + digest + "\",\"compilerVersion\":1,"
                        + "\"target\":{\"platform\":\"linux\",\"arch\":\"any\"}}")
                        .getBytes(StandardCharsets.UTF_8));
        exchange(drift, "importWorkspaceExtensionPackage", 401, post(base + "/imports")
                .header(TENANT, tenant).header(IDEMPOTENCY_KEY, "import").param("metadata", metadata)
                .contentType(MediaType.APPLICATION_OCTET_STREAM).content("archive"), null);
        exchange(drift, "previewWorkspaceExtensionImport", 401, post(base + "/imports/preview")
                .header(TENANT, tenant).param("metadata", metadata)
                .contentType(MediaType.APPLICATION_OCTET_STREAM).content("archive"), null);
        exchange(drift, "importWebShellExtensionPackage", 401, post(web + "/imports")
                .header(TENANT, tenant).header(IDEMPOTENCY_KEY, "web-import")
                .param("workspaceId", "ws-default").param("metadata", metadata)
                .contentType(MediaType.APPLICATION_OCTET_STREAM).content("archive"), null);
        exchange(drift, "previewWebShellExtensionImport", 401, post(web + "/imports/preview")
                .header(TENANT, tenant).param("workspaceId", "ws-default").param("metadata", metadata)
                .contentType(MediaType.APPLICATION_OCTET_STREAM).content("archive"), null);
        exchange(drift, "inspectWorkspaceExtensionPackage", 401, get(base + "/" + id + "/packages/1/inspection")
                .header(TENANT, tenant).param("packageDigest", digest), null);
        exchange(drift, "inspectWebShellExtensionPackage", 401, post(web + "/inspection/query").header(TENANT, tenant),
                workspace + ",\"pin\":{\"extensionId\":\"" + id + "\",\"packageRevision\":1,\"packageDigest\":\"" + digest + "\"}}");
        exchange(drift, "lookupWorkspaceExtensionOperation", 401, post(base + "/operations/lookup").header(TENANT, tenant),
                "{\"kind\":\"publish\",\"idempotencyKey\":\"lookup\"}");
        exchange(drift, "lookupWebShellExtensionOperation", 401, post(web + "/operations/lookup").header(TENANT, tenant),
                workspace + ",\"kind\":\"publish\",\"idempotencyKey\":\"lookup\"}");
        exchange(drift, "lookupSessionExtensionOperation", 401, post(session + "/operations/lookup").header(TENANT, tenant),
                "{\"idempotencyKey\":\"lookup\"}");
        exchange(drift, "lookupWebShellSessionExtensionOperation", 401, post(WEB_SHELL + "/session-extensions/operations/lookup").header(TENANT, tenant),
                query + ",\"idempotencyKey\":\"lookup\"}");
        exchange(drift, "publicRuntimeSkillCandidates", 401, get(session + "/skills/candidates").header(TENANT, tenant), null);
        exchange(drift, "publicRuntimeSkillSnapshot", 401, post(session + "/skills/snapshot").header(TENANT, tenant), "{}");
        exchange(drift, "publicRuntimeSkillImports", 401, post(session + "/skills/imports").header(TENANT, tenant)
                .header(IDEMPOTENCY_KEY, "skill-import"), "{}");
        exchange(drift, "webShellRuntimeSkillCandidates", 401, post(WEB_SHELL + "/session-extensions/skills/candidates/query").header(TENANT, tenant), query + "}");
        exchange(drift, "webShellRuntimeSkillSnapshot", 401, post(WEB_SHELL + "/session-extensions/skills/snapshot").header(TENANT, tenant), query + "}");
        exchange(drift, "webShellRuntimeSkillImports", 401, post(WEB_SHELL + "/session-extensions/skills/imports").header(TENANT, tenant),
                query + ",\"idempotencyKey\":\"skill-import\"}");
    }

    /**
     * Commits an active extension configuration whose single package reports
     * its hook component as degraded, so the management snapshot exchanges
     * schema-validate the additive degradedComponents map against the closed
     * published schema.
     */
    private void seedDegradedExtensionConfiguration(String tenant, String sessionId) throws Exception {
        ExtensionRecordJournal journal = new ExtensionRecordJournal(
                sessionStore, tenant, "ws-default", sessionId).open();
        byte[] partBytes = "{\"skills\":[]}".getBytes(StandardCharsets.UTF_8);
        var part = new ManagedSessionStoreModels.CommitResource("degraded-part", "managed-extension-contributions-part", 1,
                partBytes.length, DigestUtils.sha256Hex(partBytes), java.util.Base64.getEncoder().encodeToString(partBytes));
        ObjectNode manifest = objectMapper.createObjectNode().put("kind", "managed-extension-contributions")
                .put("formatVersion", 1).put("byteLength", partBytes.length).put("digest", part.digest());
        manifest.putArray("parts").addObject().put("resourceId", part.resourceId()).put("kind", part.kind())
                .put("schemaVersion", 1).put("byteLength", part.byteLength()).put("digest", part.digest());
        byte[] manifestBytes = ExtensionRecordJournal.bytes(manifest);
        var contributions = new ManagedSessionStoreModels.CommitResource("degraded-contributions", "managed-extension-contributions", 1,
                manifestBytes.length, DigestUtils.sha256Hex(manifestBytes), java.util.Base64.getEncoder().encodeToString(manifestBytes));
        String extensionId = "ext_11111111-1111-4111-8111-111111111111";
        ObjectNode bundle = objectMapper.createObjectNode().put("kind", "managed-extension-config-bundle")
                .put("formatVersion", 1).put("configRevision", 4);
        ObjectNode pkg = bundle.putArray("packages").addObject();
        pkg.putObject("pin").put("extensionId", extensionId).put("packageRevision", 1).put("packageDigest", "a".repeat(64));
        pkg.put("assetRoot", "extension://" + extensionId + "/");
        pkg.putObject("contributionsRef").put("resourceId", contributions.resourceId()).put("kind", contributions.kind())
                .put("schemaVersion", 1).put("byteLength", contributions.byteLength()).put("digest", contributions.digest());
        pkg.putArray("degradedComponents").add("hooks").add("workflows");
        byte[] bundleBytes = ExtensionRecordJournal.bytes(bundle);
        var bundleResource = new ManagedSessionStoreModels.CommitResource("degraded-bundle", "managed-extension-config-bundle", 1,
                bundleBytes.length, DigestUtils.sha256Hex(bundleBytes), java.util.Base64.getEncoder().encodeToString(bundleBytes));
        ObjectNode bundleRef = objectMapper.createObjectNode().put("resourceId", bundleResource.resourceId())
                .put("kind", bundleResource.kind()).put("schemaVersion", 1)
                .put("byteLength", bundleResource.byteLength()).put("digest", bundleResource.digest());
        List<ManagedSessionStoreModels.CommitResource> resources = new ArrayList<>();
        for (String id : List.of("root", "hstage", "rstage", "henable", "renable")) {
            resources.add(new ManagedSessionStoreModels.CommitResource(id, "managed-test", 1, 2, DigestUtils.sha256Hex("{}"),
                    java.util.Base64.getEncoder().encodeToString("{}".getBytes(StandardCharsets.UTF_8))));
        }
        resources.addAll(List.of(bundleResource, contributions, part));
        ObjectNode preparing = degradedConfigPhase("nullable_preparing", 1, null);
        commitDegradedConfigPhase(journal, tenant, sessionId, preparing, false, resources);
        ObjectNode prepared = (ObjectNode) degradedConfigPhase("prepared", 2, preparing).set("bundleRef", bundleRef);
        commitDegradedConfigPhase(journal, tenant, sessionId, prepared, false, resources);
        ObjectNode committed = (ObjectNode) degradedConfigPhase("prepared", 3, prepared).put("phase", "committed")
                .set("bundleRef", bundleRef);
        commitDegradedConfigPhase(journal, tenant, sessionId, committed, true, resources);
        ObjectNode active = (ObjectNode) degradedConfigPhase("active", 4, committed).set("bundleRef", bundleRef);
        commitDegradedConfigPhase(journal, tenant, sessionId, active, false, resources);
    }

    private ObjectNode degradedConfigPhase(String name, long revision, JsonNode previous) throws Exception {
        ObjectNode body = ManagedConfigInstallContractTest.record(ManagedConfigInstallContractTest.content(name), revision);
        if (previous != null) {
            byte[] bytes = ExtensionRecordJournal.bytes(previous);
            body.putObject("previousRecordRef").put("resourceId", ExtensionRecordJournal.resourceId(bytes))
                    .put("kind", "managed-config_install").put("schemaVersion", 1)
                    .put("byteLength", bytes.length).put("digest", DigestUtils.sha256Hex(bytes));
        }
        for (String field : List.of("rootSnapshotRef", "bundleRef")) {
            if (!body.path(field).isNull()) {
                ((ObjectNode) body.path(field)).put("digest", DigestUtils.sha256Hex("{}"));
            }
        }
        for (String field : List.of("stageAckRefs", "enableAckRefs")) {
            for (JsonNode ref : body.path(field)) {
                ((ObjectNode) ref).put("digest", DigestUtils.sha256Hex("{}"));
            }
        }
        return body;
    }

    private void commitDegradedConfigPhase(ExtensionRecordJournal journal, String tenant, String sessionId,
            ObjectNode body, boolean binding, List<ManagedSessionStoreModels.CommitResource> resources) {
        String operation = body.path("operationId").asText();
        var request = journal.request("commitDomainRecord", operation + ":phase:" + body.path("revision").asLong(),
                ExtensionRecordJournal.bytes(body), 1000,
                event -> ((ObjectNode) event.path("payload")).put("operationId", operation), records -> {
                    if (!binding) {
                        return records;
                    }
                    ObjectNode event = objectMapper.createObjectNode().put("v", 1)
                            .put("sequence", journal.committedSequence() + 2)
                            .put("eventId", "config-bound:" + body.path("revision").asLong())
                            .put("kind", "config.bound").put("occurredAt", 1000);
                    event.putObject("sessionKey").put("tenantId", tenant).put("workspaceId", "ws-default").put("sessionId", sessionId);
                    ObjectNode payload = event.putObject("payload").put("revision", body.path("configRevision").asLong());
                    payload.putNull("previousRevision").set("bundleRef", body.get("bundleRef"));
                    payload.set("rootSnapshotRef", body.get("rootSnapshotRef"));
                    int cut = records.indexOf('\n') + 1;
                    return records.substring(0, cut) + ExtensionRecordJournal.line(sessionId, "managed_session_event_v1", event) + records.substring(cut);
                }, binding ? 1 : 0, "config_install", resources);
        journal.commit(request);
        journal.committed(request);
    }

    private String exchange(Map<String, String> drift, String operationId,
            int expectedStatus, MockHttpServletRequestBuilder request,
            String body) throws Exception {
        return exchange(mvc, drift, operationId, expectedStatus, request, body);
    }

    private String exchange(MockMvc target, Map<String, String> drift, String operationId,
            int expectedStatus, MockHttpServletRequestBuilder request,
            String body) throws Exception {
        Operation operation = CONTRACT.operation(operationId);
        exercised.add(operationId);
        assertThat(CONTRACT.responsePointer(operation, expectedStatus))
                .as("%s declares %d", operationId, expectedStatus)
                .isNotNull();
        if (body != null) {
            request.contentType(MediaType.APPLICATION_JSON).content(body);
            // Error probes send invalid bodies on purpose.
            if (expectedStatus < 300) {
                collect(drift, "request " + operationId, CONTRACT.validate(
                        CONTRACT.requestPointer(operation),
                        objectMapper.readTree(body)));
            }
        }
        MockHttpServletResponse response = target.perform(request).andReturn()
                .getResponse();
        if (expectedStatus == 200 && (operationId.contains("SessionDiagnostic") || operationId.contains("SessionActivity"))) {
            assertThat(response.getHeader("Cache-Control")).contains("no-store", "private");
        }
        String content = response.getContentAsString(StandardCharsets.UTF_8);
        int status = response.getStatus();
        if (status != expectedStatus) {
            drift.put("response %s: expected %d, got %d%s".formatted(
                    operationId, expectedStatus, status, errorCode(content)),
                    content);
        }
        if (status == 403 && expectedStatus == 403) {
            String code = content.isEmpty() ? ""
                    : json(content).path("error").path("code").asText();
            if (!"actor_scope_mismatch".equals(code)) {
                drift.put("code %s: expected actor_scope_mismatch, got %s"
                        .formatted(operationId, code), content);
            }
        }
        String label = "response " + operationId + " " + status;
        checkRequestId(drift, label, body, content, response);
        String declared = CONTRACT.responsePointer(operation, status);
        if (declared == null) {
            return content;
        }
        String schema = declared + "/content/application~1json/schema";
        if (!CONTRACT.node(schema).isMissingNode()) {
            if (content.isEmpty()) {
                drift.put(label + ": empty response body", "");
            } else {
                collect(drift, label, CONTRACT.validate(schema,
                        objectMapper.readTree(content)));
            }
        }
        CONTRACT.node(declared).path("headers").fieldNames()
                .forEachRemaining(header -> {
                    if (response.getHeader(header) == null) {
                        drift.put(label + ": missing header " + header, "");
                    }
                });
        return content;
    }

    private void checkRequestId(Map<String, String> drift, String label,
            String body, String content, MockHttpServletResponse response)
            throws IOException {
        String requestId = response.getHeader(RequestIdFilter.HEADER);
        if (requestId == null) {
            drift.put(label + ": no " + RequestIdFilter.HEADER, "");
            return;
        }
        JsonNode sent = body == null ? null
                : objectMapper.readTree(body).get("requestId");
        if (sent != null && sent.isTextual()
                && !sent.asText().equals(requestId)) {
            drift.put(label + ": " + RequestIdFilter.HEADER
                    + " does not echo requestId", requestId);
        }
        JsonNode error = content.isEmpty() ? null
                : objectMapper.readTree(content).path("error");
        if (error != null && error.isObject()
                && !requestId.equals(error.path("request_id").asText())) {
            drift.put(label + ": request_id is not " + RequestIdFilter.HEADER,
                    content);
        }
    }

    private MockHttpServletResponse stream(Map<String, String> drift,
            String operationId, MockHttpServletRequestBuilder request,
            String body) throws Exception {
        if (body != null) {
            request.contentType(MediaType.APPLICATION_JSON).content(body);
            collect(drift, "request " + operationId, CONTRACT.validate(
                    CONTRACT.requestPointer(CONTRACT.operation(operationId)),
                    objectMapper.readTree(body)));
        }
        return mvc.perform(request.accept(MediaType.TEXT_EVENT_STREAM))
                .andReturn().getResponse();
    }

    private void checkStream(Map<String, String> drift, String operationId,
            String eventSchema, MockHttpServletResponse response)
            throws Exception {
        await().atMost(Duration.ofSeconds(5)).until(() -> response
                .getContentAsString(StandardCharsets.UTF_8)
                .contains("event:session.deleted"));
        assertThat(checkFrames(drift, operationId, eventSchema, response))
                .as("%s frames", operationId).isGreaterThan(3);
    }

    // An expired cursor gets one resync frame, after which the stream ends.
    private void checkResync(Map<String, String> drift, String operationId,
            String eventSchema, MockHttpServletResponse response)
            throws Exception {
        await().atMost(Duration.ofSeconds(5)).until(() -> response
                .getContentAsString(StandardCharsets.UTF_8)
                .contains("event:" + RESYNC));
        assertThat(checkFrames(drift, operationId, eventSchema, response))
                .as("%s frames", operationId).isEqualTo(1);
    }

    private int checkFrames(Map<String, String> drift, String operationId,
            String eventSchema, MockHttpServletResponse response)
            throws Exception {
        assertThat(response.getContentType())
                .startsWith(MediaType.TEXT_EVENT_STREAM_VALUE);
        exercised.add(operationId);
        String label = "response " + operationId + " 200 text/event-stream";
        if (response.getHeader(RequestIdFilter.HEADER) == null) {
            drift.put(label + ": no " + RequestIdFilter.HEADER, "");
        }
        String media = CONTRACT.responsePointer(CONTRACT.operation(
                operationId), 200) + "/content/text~1event-stream";
        String[] frames = response.getContentAsString(StandardCharsets.UTF_8)
                .split("\n\n");
        int events = 0;
        for (String frame : frames) {
            Map<String, String> fields = new TreeMap<>();
            for (String line : frame.split("\n")) {
                int colon = line.indexOf(':');
                if (colon > 0) {
                    fields.merge(line.substring(0, colon),
                            line.substring(colon + 1), (a, b) -> a + "\n" + b);
                }
            }
            if (!fields.containsKey("data")) {
                continue;
            }
            events++;
            JsonNode event = objectMapper.readTree(fields.get("data"));
            if (RESYNC.equals(fields.get("event"))) {
                if (fields.containsKey("id")) {
                    drift.put(label + ": resync frame has an id", frame);
                }
                collect(drift, label, CONTRACT.validate(
                        media + "/x-qwen-resync-frame", event));
                continue;
            }
            if (!event.path("sequence").asText().equals(fields.get("id"))) {
                drift.put(label + ": id is not the event sequence", frame);
            }
            if (!event.path("type").asText().equals(fields.get("event"))) {
                drift.put(label + ": event is not the event type", frame);
            }
            collect(drift, label, CONTRACT.validate(
                    "/components/schemas/" + eventSchema, event));
        }
        return events;
    }

    // Raises the floor of a fresh Session to its Snapshot and reads below it.
    private void checkReplayFloor(Map<String, String> drift, String tenant)
            throws Exception {
        String sessionId = json(exchange(drift, "createSession", 202,
                post("/v1/agents/sessions").principal(actor(tenant)).header(TENANT, tenant)
                        .header(IDEMPOTENCY_KEY, "contract-floor"),
                """
                {"agent_id":"qwen-code",
                 "input":[{"type":"input_text","text":"hello"}]}
                """)).get("id").asText();
        legacyState(tenant, sessionId);
        awaitMaterialized(tenant, sessionId);
        long floor = store.advanceReplayFloor(tenant, sessionId,
                Long.MAX_VALUE).floorSequence();
        assertThat(floor).isPositive();
        JsonNode expired = json(exchange(drift, "getSessionEvents", 409,
                get("/v1/agents/sessions/{id}/events", sessionId)
                        .param("after", Long.toString(floor - 1))
                        .header(TENANT, tenant)
                        .accept(MediaType.APPLICATION_JSON), null));
        assertThat(expired.at("/error/code").asText())
                .isEqualTo("cursor_expired");
        assertThat(expired.at("/error/replay_floor_sequence").asLong())
                .isEqualTo(floor);
        assertThat(expired.at("/error/snapshot_through_sequence").asLong())
                .isGreaterThanOrEqualTo(floor);
        exchange(drift, "getSessionEvents", 200,
                get("/v1/agents/sessions/{id}/events", sessionId)
                        .param("after", Long.toString(floor))
                        .header(TENANT, tenant)
                        .accept(MediaType.APPLICATION_JSON), null);
        checkResync(drift, "getSessionEvents", "PublicEvent", stream(drift,
                "getSessionEvents",
                get("/v1/agents/sessions/{id}/events", sessionId)
                        .param("stream", "true").header(TENANT, tenant),
                null));
        checkResync(drift, "webShellStreamEvents", "WebShellEvent",
                stream(drift, "webShellStreamEvents",
                        post(WEB_SHELL + "/events/stream")
                                .header(TENANT, tenant),
                        "{\"sessionId\":\"%s\",\"afterSequence\":0}"
                                .formatted(sessionId)));
    }

    private void awaitOperation(String tenant, String sessionId,
            String operationId) {
        await().atMost(Duration.ofSeconds(5)).untilAsserted(() ->
                assertThat(json(mvc.perform(get(
                                "/v1/agents/sessions/{id}/operations/{op}",
                                sessionId, operationId).header(TENANT, tenant))
                        .andReturn().getResponse()
                        .getContentAsString(StandardCharsets.UTF_8))
                        .get("status").asText()).isEqualTo("completed"));
    }

    private String turnCommandOperation(String sessionId, String kind) {
        return jdbc.queryForObject("SELECT operation_id FROM ma_operation"
                + " WHERE session_id = ? AND operation_kind = ?", String.class,
                sessionId, kind);
    }

    private int awaitHeldTurn() {
        await().atMost(Duration.ofSeconds(5)).until(harness::hasHeldTurn);
        return harness.cancelCount();
    }

    private void settleCancelledTurn(String tenant, String sessionId,
            int cancels) {
        await().atMost(Duration.ofSeconds(5))
                .until(() -> harness.cancelCount() > cancels);
        harness.releaseHeldTurns();
        awaitIdle(tenant, sessionId);
    }

    private void awaitMaterialized(String tenant, String sessionId) {
        await().atMost(Duration.ofSeconds(5)).untilAsserted(() -> {
            JsonNode items = json(mvc.perform(
                            get("/v1/agents/sessions/{id}/items", sessionId)
                                    .header(TENANT, tenant))
                    .andReturn().getResponse()
                    .getContentAsString(StandardCharsets.UTF_8));
            assertThat(items.get("data")).hasSizeGreaterThanOrEqualTo(2);
        });
    }

    private void awaitIdle(String tenant, String sessionId) {
        await().atMost(Duration.ofSeconds(5)).untilAsserted(() -> {
            JsonNode session = json(mvc.perform(
                            get("/v1/agents/sessions/{id}", sessionId)
                                    .header(TENANT, tenant))
                    .andReturn().getResponse()
                    .getContentAsString(StandardCharsets.UTF_8));
            assertThat(session.has("active_turn")).isFalse();
        });
    }

    private Set<String> jsonProperties(Class<?> type) {
        Set<String> names = new TreeSet<>();
        for (Object property : objectMapper.getSerializationConfig()
                .introspect(objectMapper.constructType(type))
                .findProperties()) {
            names.add(((BeanPropertyDefinition) property).getName());
        }
        return names;
    }

    private JsonNode json(String content) throws IOException {
        return objectMapper.readTree(content);
    }

    private ObjectNode mcpManagementSnapshot(int live, int removed) {
        ObjectNode snapshot = objectMapper.createObjectNode()
                .put("sessionId", "mcp-contract-session")
                .put("revision", 1)
                .put("supported", true);
        snapshot.putArray("availableServers");
        var servers = snapshot.putArray("servers");
        for (int index = 0; index < live + removed; index++) {
            servers.addObject()
                    .put("serverId", "server-" + index)
                    .put("serverRevision", 1)
                    .put("definitionDigest", "a".repeat(64))
                    .put("state", index < live
                            ? (index < 16 ? "enabled" : "disabled")
                            : "removed");
        }
        return snapshot;
    }

    private String errorCode(String content) {
        try {
            String code = objectMapper.readTree(content).path("error")
                    .path("code").asText();
            return code.isEmpty() ? "" : " " + code;
        } catch (IOException error) {
            return "";
        }
    }

    private static void collect(Map<String, String> drift, String label,
            List<Error> messages) {
        for (Error message : messages) {
            String location = message.getInstanceLocation().toString()
                    .replaceAll("/\\d+(?=/|$)", "/*");
            if (location.isEmpty()) {
                location = "/";
            }
            String property = message.getProperty() == null ? ""
                    : " " + message.getProperty();
            drift.put(label + ": " + location + " " + message.getKeyword()
                    + property, message.getMessage());
        }
    }

    private static void assertKnownGaps(Map<String, String> drift,
            String... categories) {
        Set<String> known = knownGaps().stream()
                .filter(gap -> Arrays.stream(categories)
                        .anyMatch(category -> gap.startsWith(category + " ")))
                .collect(Collectors.toCollection(TreeSet::new));
        List<String> added = drift.entrySet().stream()
                .filter(entry -> !known.contains(entry.getKey()))
                .map(entry -> "  + " + entry.getKey()
                        + (entry.getValue().isEmpty() ? ""
                                : "\n      " + entry.getValue()))
                .toList();
        List<String> resolved = known.stream()
                .filter(gap -> !drift.containsKey(gap))
                .map(gap -> "  - " + gap).toList();
        if (added.isEmpty() && resolved.isEmpty()) {
            return;
        }
        fail("""
                The Managed Agent API drifted from %s.
                Fix new drift. Actor-scope code drift is not deferrable.
                Record eligible gaps in %s only if a later slice closes them.
                %s
                Remove resolved gaps from %s:
                %s""".formatted(OpenApiContract.RESOURCE, KNOWN_GAPS,
                String.join("\n", added), KNOWN_GAPS,
                String.join("\n", resolved)));
    }

    private static List<String> knownGaps() {
        assertThat(GAP_CATEGORIES)
                .as("actor-scope code drift must stay unwaivable")
                .doesNotContain("code");
        try (InputStream input = ManagedAgentApiContractTest.class
                .getClassLoader().getResourceAsStream(KNOWN_GAPS)) {
            List<String> gaps = new String(input.readAllBytes(),
                    StandardCharsets.UTF_8).lines().map(String::strip)
                    .filter(line -> !line.isEmpty() && !line.startsWith("#"))
                    .toList();
            assertThat(gaps).as("lines of %s", KNOWN_GAPS).allMatch(
                    gap -> GAP_CATEGORIES.stream().anyMatch(
                            category -> gap.startsWith(category + " ")),
                    "start with one of " + GAP_CATEGORIES);
            Set<String> implemented = CONTRACT.operations().stream()
                    .filter(operation -> "implemented".equals(
                            operation.status()))
                    .map(Operation::operationId)
                    .collect(Collectors.toSet());
            assertThat(gaps).as("lines of %s", KNOWN_GAPS).noneMatch(
                    gap -> (gap.startsWith("request ")
                            || gap.startsWith("response "))
                            && implemented.contains(gap.split("[ :]")[1]));
            return gaps;
        } catch (IOException error) {
            throw new UncheckedIOException(error);
        }
    }

    // Creation requires a trusted actor, but these contract probes read and
    // mutate anonymously afterwards: restore the historical shared state right
    // after the create so the anonymous arms keep exercising the legacy
    // tenant-wide authority instead of the new owner-only one.
    private void legacyState(String tenant, String sessionId) {
        jdbc.update("UPDATE ma_session SET owner_only = 0 WHERE tenant_id = ? AND session_id = ?"
                + " AND memory_store_id IS NULL", tenant, sessionId);
    }

    @TestConfiguration
    static class TerminalTicketSurfaceConfiguration {
        // The terminal ticket route is broker-gated and this context pins the
        // Runtime Broker off, so mount the controller here to keep the route
        // mapped for the spec-drift assertions. The relay runs the real
        // Session admission; only the binding lookup is mocked. The actor-scope
        // 403 probe is answered by TenantContextFilter before routing.
        @Bean
        public TerminalTicketController contractTerminalTicket(
                com.alibaba.qwen.code.managedagent.session.ManagedAgentService sessions,
                com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings settings) {
            return new TerminalTicketController(
                    new WorkspaceTerminalRelayService(sessions,
                            mock(com.alibaba.qwen.code.runtimebroker.RuntimeBrokerOperations.class),
                            settings),
                    mock(TerminalTicketStore.class));
        }

        @Bean
        public UserShellController contractUserShell(
                com.alibaba.qwen.code.managedagent.session.ManagedAgentService sessions,
                com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings settings) {
            RuntimeBrokerOperations broker = mock(RuntimeBrokerOperations.class);
            return new UserShellController(new WorkspaceUserShellService(sessions, broker,
                    new WorkspaceTerminalRelayService(sessions, broker, settings), null));
        }
    }
}
