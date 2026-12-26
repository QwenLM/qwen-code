/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as os from 'node:os';
import type { FunctionDeclaration } from '@google/genai';
import type { Config } from '@qwen-code/qwen-code-core';
import { convertLlmToolsToOpenAI } from '@qwen-code/qwen-code-core/core/openaiContentGenerator/converter.js';

export interface PrewarmToolLike {
  readonly schema: FunctionDeclaration;
  dispose?: () => void;
}

export type PrewarmToolFactory = (
  stub: Config,
  teamStub: Config,
) => PrewarmToolLike;

function createPrewarmConfigStub(agentTeamEnabled: boolean): Config {
  const noopUnsub = () => {};
  const tmpDir = os.tmpdir();
  const stubSubagentManager = {
    addChangeListener: () => noopUnsub,
    listSubagents: async () => [],
    getAvailableModelGrades: () => new Map<string, unknown>(),
  };
  const stubSkillManager = {
    addChangeListener: () => noopUnsub,
    listSkills: async () => [],
    getCachedSkills: () => [],
    hasDiscoveryErrors: () => false,
    isSkillActive: () => false,
  };
  return {
    getEffectiveInputModalities: () => ({}),
    getExecutionEnvironment: () => undefined,
    getShellExecutionSandbox: () => undefined,
    isTodoWriteEnabled: () => true,
    isAgentTeamEnabled: () => agentTeamEnabled,
    getSubagentManager: () => stubSubagentManager,
    getSkillManager: () => stubSkillManager,
    getDisabledSkillLevels: () => new Set<string>(),
    getDisabledSkillNames: () => new Set<string>(),
    isSkillEnabled: () => true,
    getModelInvocableCommandsProvider: () => undefined,
    getToolRegistry: () => undefined,
    getLlmClient: () => undefined,
    getCronRecurringMaxAgeDays: () => 7,
    isInteractive: () => false,
    getGoalProposalHostSupported: () => false,
    getTargetDir: () => tmpDir,
    getProjectRoot: () => tmpDir,
    getWorkspaceContext: () => ({ getDirectories: () => [tmpDir] }),
    getFileService: () => ({}),
    getFileSystemService: () => ({}),
    getFileExclusions: () => ({}),
    getApprovalMode: () => 'default',
    getToolMode: () => 'direct',
    getDebugMode: () => false,
    getBareMode: () => false,
    isSafeMode: () => false,
    getQuestion: () => '',
    getSessionId: () => 'standby-prewarm',
  } as unknown as Config;
}

/**
 * Instantiates each tool factory against a pure in-memory `Config` stub
 * (never `new Config(...)`) and warms `openAIToolSchemaCache` for both
 * default OpenAI (`openUndeclaredObjects = false`) and DashScope (`true`)
 * modes without touching env latches, `debugLogSession`, or disk state.
 */
export async function prewarmToolDeclarations(
  factories: readonly PrewarmToolFactory[],
): Promise<number> {
  const stub = createPrewarmConfigStub(false);
  const teamStub = createPrewarmConfigStub(true);
  const functionDeclarations: FunctionDeclaration[] = [];
  for (const make of factories) {
    try {
      const tool = make(stub, teamStub);
      if (tool.schema) {
        functionDeclarations.push(tool.schema);
      }
      tool.dispose?.();
    } catch {
      // Best-effort prewarm; never block standby park.
    }
  }

  if (functionDeclarations.length > 0) {
    const tools = [{ functionDeclarations }];
    await convertLlmToolsToOpenAI(tools, 'auto', false);
    await convertLlmToolsToOpenAI(tools, 'auto', true);
  }
  return functionDeclarations.length;
}

/**
 * Preloads lazy built-in tool chunks and warms their constructors +
 * `openAIToolSchemaCache` during idle standby park before `standby/bind`.
 */
export async function prewarmBuiltInToolSchemas(): Promise<number> {
  const [
    goalTools,
    webFetch,
    webSearch,
    todoWrite,
    toolCall,
    toolSearch,
    readMcpResource,
    pruneToolResult,
    agent,
    listAgents,
    taskStop,
    sendMessage,
    skill,
    ls,
    readFile,
    manageMemory,
    searchMemory,
    zoomImage,
    ripGrep,
    grep,
    glob,
    edit,
    notebookEdit,
    writeFile,
    shell,
    reportFindings,
    enterWorktree,
    exitWorktree,
    askUserQuestion,
    asyncUserQuestion,
    exitPlanMode,
    enterPlanMode,
    cronCreate,
    cronList,
    cronDelete,
    loopWakeup,
    artifactTool,
    recordArtifact,
    createSubSession,
    subSessionQuery,
  ] = await Promise.all([
    import('@qwen-code/qwen-code-core/goals/goal-tools.js'),
    import('@qwen-code/qwen-code-core/tools/web-fetch.js'),
    import('@qwen-code/qwen-code-core/tools/web-search.js'),
    import('@qwen-code/qwen-code-core/tools/todoWrite.js'),
    import('@qwen-code/qwen-code-core/tools/tool-call.js'),
    import('@qwen-code/qwen-code-core/tools/tool-search.js'),
    import('@qwen-code/qwen-code-core/tools/read-mcp-resource.js'),
    import('@qwen-code/qwen-code-core/tools/prune-tool-result.js'),
    import('@qwen-code/qwen-code-core/tools/agent/agent.js'),
    import('@qwen-code/qwen-code-core/tools/list-agents.js'),
    import('@qwen-code/qwen-code-core/tools/task-stop.js'),
    import('@qwen-code/qwen-code-core/tools/send-message.js'),
    import('@qwen-code/qwen-code-core/tools/skill.js'),
    import('@qwen-code/qwen-code-core/tools/ls.js'),
    import('@qwen-code/qwen-code-core/tools/read-file.js'),
    import('@qwen-code/qwen-code-core/tools/manage-memory.js'),
    import('@qwen-code/qwen-code-core/tools/search-memory.js'),
    import('@qwen-code/qwen-code-core/tools/zoom-image.js'),
    import('@qwen-code/qwen-code-core/tools/ripGrep.js'),
    import('@qwen-code/qwen-code-core/tools/grep.js'),
    import('@qwen-code/qwen-code-core/tools/glob.js'),
    import('@qwen-code/qwen-code-core/tools/edit.js'),
    import('@qwen-code/qwen-code-core/tools/notebook-edit.js'),
    import('@qwen-code/qwen-code-core/tools/write-file.js'),
    import('@qwen-code/qwen-code-core/tools/shell.js'),
    import('@qwen-code/qwen-code-core/tools/report-findings.js'),
    import('@qwen-code/qwen-code-core/tools/enter-worktree.js'),
    import('@qwen-code/qwen-code-core/tools/exit-worktree.js'),
    import('@qwen-code/qwen-code-core/tools/askUserQuestion.js'),
    import('@qwen-code/qwen-code-core/tools/async-user-question.js'),
    import('@qwen-code/qwen-code-core/tools/exitPlanMode.js'),
    import('@qwen-code/qwen-code-core/tools/enterPlanMode.js'),
    import('@qwen-code/qwen-code-core/tools/cron-create.js'),
    import('@qwen-code/qwen-code-core/tools/cron-list.js'),
    import('@qwen-code/qwen-code-core/tools/cron-delete.js'),
    import('@qwen-code/qwen-code-core/tools/loop-wakeup.js'),
    import('@qwen-code/qwen-code-core/tools/artifact/artifact-tool.js'),
    import('@qwen-code/qwen-code-core/tools/record-artifact.js'),
    import('@qwen-code/qwen-code-core/tools/create-sub-session.js'),
    import('@qwen-code/qwen-code-core/tools/sub-session-query.js'),
    import('@qwen-code/qwen-code-core/tools/image-gen.js'),
    import('@qwen-code/qwen-code-core/tools/video-gen.js'),
    import('@qwen-code/qwen-code-core/tools/remote-session-link.js'),
  ]);

  return prewarmToolDeclarations([
    (stub) => new goalTools.GetGoalTool(stub),
    (stub) => new goalTools.UpdateGoalTool(stub),
    (stub) => new goalTools.ProposeGoalTool(stub),
    (stub) => new webFetch.WebFetchTool(stub),
    (stub) => new webSearch.WebSearchTool(stub),
    (stub) => new todoWrite.TodoWriteTool(stub),
    () => new toolCall.ToolCallTool(undefined),
    (stub) => new toolSearch.ToolSearchTool(stub),
    (stub) => new readMcpResource.ReadMcpResourceTool(stub),
    (stub) => new pruneToolResult.PruneToolResultTool(stub),
    (stub) => new agent.AgentTool(stub),
    (_, teamStub) => new agent.AgentTool(teamStub),
    (stub) => new listAgents.ListAgentsTool(stub),
    (stub) => new taskStop.TaskStopTool(stub),
    (stub) => new sendMessage.SendMessageTool(stub),
    (stub) => new skill.SkillTool(stub),
    (stub) => new ls.LSTool(stub),
    (stub) => new readFile.ReadFileTool(stub),
    (stub) => new manageMemory.ManageMemoryTool(stub),
    (stub) => new searchMemory.SearchMemoryTool(stub),
    (stub) => new zoomImage.ZoomImageTool(stub),
    (stub) => new ripGrep.RipGrepTool(stub),
    (stub) => new grep.GrepTool(stub),
    (stub) => new glob.GlobTool(stub),
    (stub) => new edit.EditTool(stub),
    (stub) => new notebookEdit.NotebookEditTool(stub),
    (stub) => new writeFile.WriteFileTool(stub),
    (stub) => new shell.ShellTool(stub),
    () => new reportFindings.ReportFindingsTool(),
    (stub) => new enterWorktree.EnterWorktreeTool(stub),
    (stub) => new exitWorktree.ExitWorktreeTool(stub),
    (stub) => new askUserQuestion.AskUserQuestionTool(stub),
    (stub) => new asyncUserQuestion.AskUserQuestionAsyncTool(stub),
    (stub) => new asyncUserQuestion.WaitForUserInputTool(stub),
    (stub) => new exitPlanMode.ExitPlanModeTool(stub),
    (stub) => new enterPlanMode.EnterPlanModeTool(stub),
    (stub) => new cronCreate.CronCreateTool(stub),
    (stub) => new cronList.CronListTool(stub),
    (stub) => new cronDelete.CronDeleteTool(stub),
    (stub) => new loopWakeup.LoopWakeupTool(stub),
    (stub) => new artifactTool.ArtifactTool(stub, {} as never),
    (stub) => new recordArtifact.RecordArtifactTool(stub),
    (stub) => new createSubSession.CreateSubSessionTool(stub),
    (stub) => new subSessionQuery.ListSubSessionsTool(stub),
    (stub) => new subSessionQuery.WaitSubSessionsTool(stub),
  ]);
}
