/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview End-to-end regression tests for #18795: an in-process Agent Team
 * teammate spawned from an agent definition declaring `mcpServers` must receive
 * its per-agent MCP tools (merged over session MCP servers, filterable by
 * `tools:`), matching the subagent path.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import * as os from 'node:os';
import type { FunctionDeclaration } from '@google/genai';
import { ApprovalMode, Config } from '../../config/config.js';
import { Storage } from '../../config/storage.js';
import { SubagentManager } from '../../subagents/subagent-manager.js';
import { getMCPServerStatus, MCPServerStatus } from '../../tools/mcp-status.js';
import { InProcessBackend } from '../backends/InProcessBackend.js';
import { TeamManager } from './TeamManager.js';
import { formatAgentId } from './teamHelpers.js';
import type { TeamFile } from './types.js';

/**
 * Writes a minimal JSON-RPC stdio MCP server that advertises one tool and
 * exits cleanly when stdin closes. `reply` is the `tools/call` result text, or
 * the JSON-RPC error to reject that call with.
 */
async function writeStubMcpServer(
  filePath: string,
  toolName: string,
  reply: string | { code: number; message: string },
): Promise<void> {
  const callReply =
    typeof reply === 'string'
      ? `result: {
        content: [{ type: 'text', text: ${JSON.stringify(reply)} }],
      },`
      : `error: ${JSON.stringify(reply)},`;
  const script = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\\n');
}
rl.on('line', (line) => {
  if (!line.trim()) return;
  let req;
  try { req = JSON.parse(line); } catch { return; }
  if (req.id === undefined) return;
  if (req.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'stub-mcp', version: '1.0.0' },
      },
    });
  } else if (req.method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        tools: [{
          name: ${JSON.stringify(toolName)},
          description: 'Stub MCP probe tool',
          inputSchema: { type: 'object', properties: {} },
        }],
      },
    });
  } else if (req.method === 'tools/call') {
    send({
      jsonrpc: '2.0',
      id: req.id,
      ${callReply}
    });
  } else {
    send({
      jsonrpc: '2.0',
      id: req.id,
      error: { code: -32601, message: 'Method not found' },
    });
  }
});
rl.on('close', () => process.exit(0));
`;
  await fs.writeFile(filePath, script, 'utf-8');
}

describe('TeamManager per-agent mcpServers (#18795)', () => {
  const TEAM_NAME = 'mcp-team';
  let tmpDir: string;
  let projectDir: string;
  let globalDir: string;
  let sessionServerScript: string;
  let probeServerScript: string;
  let overrideServerScript: string;
  let leaderConfig: Config;
  let backend: InProcessBackend;
  let teamManager: TeamManager;
  let capturedLlmToolNames: string[][];
  let capturedToolResponses: string[];
  let invokeToolOnFirstCall: string | undefined;

  const teamFileFixture = (): TeamFile => ({
    name: TEAM_NAME,
    createdAt: Date.now(),
    leadAgentId: formatAgentId('leader', TEAM_NAME),
    members: [],
  });

  async function writeAgentDefinition(
    name: string,
    yamlBody: string,
  ): Promise<void> {
    const dir = path.join(projectDir, '.qwen', 'agents');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, `${name}.md`),
      `---\n${yamlBody}\n---\n\nReport your tools and stop.\n`,
      'utf-8',
    );
  }

  async function waitForCapturedCalls(expectedCount: number): Promise<void> {
    const deadline = Date.now() + 10_000;
    while (capturedLlmToolNames.length < expectedCount) {
      if (Date.now() > deadline) {
        throw new Error(
          `Timed out waiting for ${expectedCount} LLM calls (saw ${capturedLlmToolNames.length})`,
        );
      }
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  /**
   * Stubs the ContentGenerator so teammates record the exact
   * FunctionDeclaration names sent to the model and optionally execute a tool
   * call on turn 1.
   */
  function stubContentGenerator(config: Config): void {
    const fakeGenerator = {
      generateContentStream: vi.fn(
        async (req: {
          contents?: Array<{
            parts?: Array<{
              functionResponse?: { name?: string; response?: unknown };
            }>;
          }>;
          config?: {
            tools?: Array<{ functionDeclarations?: FunctionDeclaration[] }>;
          };
        }) => {
          const names = (req.config?.tools ?? [])
            .flatMap((t) => t.functionDeclarations ?? [])
            .map((d) => d.name)
            .filter((n): n is string => typeof n === 'string')
            .sort();
          const priorToolResponse = (req.contents ?? [])
            .flatMap((c) => c.parts ?? [])
            .find((p) => p.functionResponse);
          if (priorToolResponse?.functionResponse) {
            capturedToolResponses.push(
              JSON.stringify(priorToolResponse.functionResponse),
            );
          }
          const toolToCall =
            !priorToolResponse && invokeToolOnFirstCall
              ? invokeToolOnFirstCall
              : undefined;
          if (toolToCall) {
            invokeToolOnFirstCall = undefined;
          }
          capturedLlmToolNames.push(names);
          async function* stream() {
            if (toolToCall) {
              yield {
                candidates: [
                  {
                    content: {
                      role: 'model',
                      parts: [
                        {
                          functionCall: {
                            id: 'call-1',
                            name: toolToCall,
                            args: {},
                          },
                        },
                      ],
                    },
                    finishReason: 'STOP',
                  },
                ],
              };
            } else {
              yield {
                candidates: [
                  {
                    content: { role: 'model', parts: [{ text: 'done' }] },
                    finishReason: 'STOP',
                  },
                ],
              };
            }
          }
          return stream();
        },
      ),
      generateContent: vi.fn(),
      countTokens: vi.fn().mockResolvedValue({ totalTokens: 10 }),
      embedContent: vi.fn(),
    };
    Reflect.set(config, 'contentGenerator', fakeGenerator);
    Reflect.set(config, 'contentGeneratorConfig', {
      model: 'test-model',
      authType: 'openai',
    });
  }

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'team-mcp-servers-'));
    projectDir = path.join(tmpDir, 'project');
    globalDir = path.join(tmpDir, 'global');
    await fs.mkdir(projectDir, { recursive: true });
    await fs.mkdir(globalDir, { recursive: true });
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(globalDir);

    sessionServerScript = path.join(tmpDir, 'session-mcp.cjs');
    probeServerScript = path.join(tmpDir, 'probe-mcp.cjs');
    overrideServerScript = path.join(tmpDir, 'override-mcp.cjs');
    await Promise.all([
      writeStubMcpServer(sessionServerScript, 'session_ping', 'from-session'),
      writeStubMcpServer(probeServerScript, 'probe_ping', 'from-probe'),
      writeStubMcpServer(
        overrideServerScript,
        'override_ping',
        'from-override',
      ),
    ]);

    capturedLlmToolNames = [];
    capturedToolResponses = [];
    invokeToolOnFirstCall = undefined;

    leaderConfig = new Config({
      sessionId: 'leader-mcp-session',
      targetDir: projectDir,
      cwd: projectDir,
      debugMode: false,
      model: 'test-model',
      approvalMode: ApprovalMode.YOLO,
      usageStatisticsEnabled: false,
      trustedFolder: true,
      agentTeamEnabled: true,
      mcpServers: {
        session_srv: {
          command: process.execPath,
          args: [sessionServerScript],
          trust: true,
        },
      },
    });
    await leaderConfig.initialize();
    await leaderConfig.waitForMcpReady();

    // Stub the ContentGenerator so teammates record the exact FunctionDeclaration
    // names sent to the model and optionally execute a tool call on turn 1.
    stubContentGenerator(leaderConfig);

    backend = new InProcessBackend(leaderConfig);
    await backend.init();
    const subagentManager = new SubagentManager(leaderConfig);
    teamManager = new TeamManager(backend, teamFileFixture(), subagentManager);
  });

  afterEach(async () => {
    await teamManager?.cleanup();
    await leaderConfig?.shutdown();
    vi.restoreAllMocks();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('exposes per-agent mcpServers tools (filtered and unfiltered) and honors key-collision shadowing', async () => {
    expect(leaderConfig.getToolRegistry().getAllToolNames()).toContain(
      'mcp__session_srv__session_ping',
    );

    const probeCmd = JSON.stringify(process.execPath);
    const probeArg = JSON.stringify(probeServerScript);
    const overrideArg = JSON.stringify(overrideServerScript);

    await writeAgentDefinition(
      'worker-filtered',
      [
        'name: worker-filtered',
        'description: filtered mcp worker',
        'mcpServers:',
        '  probe:',
        `    command: ${probeCmd}`,
        `    args: [${probeArg}]`,
        '    trust: true',
        'tools:',
        '  - mcp__probe__probe_ping',
        '  - read_file',
      ].join('\n'),
    );

    await writeAgentDefinition(
      'worker-unfiltered',
      [
        'name: worker-unfiltered',
        'description: unfiltered mcp worker',
        'mcpServers:',
        '  probe:',
        `    command: ${probeCmd}`,
        `    args: [${probeArg}]`,
        '    trust: true',
      ].join('\n'),
    );

    await writeAgentDefinition(
      'worker-shadow',
      [
        'name: worker-shadow',
        'description: shadows session_srv',
        'mcpServers:',
        '  session_srv:',
        `    command: ${probeCmd}`,
        `    args: [${overrideArg}]`,
        '    trust: true',
      ].join('\n'),
    );

    // 1. Filtered teammate: receives its declared per-agent MCP tool + read_file
    //    (and team tools), executes mcp__probe__probe_ping end-to-end against
    //    the per-agent stdio server, and filters out session_srv per `tools:`.
    invokeToolOnFirstCall = 'mcp__probe__probe_ping';
    await teamManager.spawnTeammate({
      name: 'filtered',
      agentType: 'worker-filtered',
      prompt: 'Call probe_ping.',
      cwd: projectDir,
    });
    await waitForCapturedCalls(2);
    const filteredTools = capturedLlmToolNames[0]!;
    expect(filteredTools).toContain('mcp__probe__probe_ping');
    expect(filteredTools).toContain('read_file');
    expect(filteredTools).not.toContain('mcp__session_srv__session_ping');
    expect(capturedToolResponses).toHaveLength(1);
    expect(capturedToolResponses[0]).toContain('from-probe');

    // Stopping the teammate cleans up its isolated registry without disturbing
    // the leader's session MCP server.
    backend.stopAgent(formatAgentId('filtered', TEAM_NAME));
    expect(leaderConfig.getToolRegistry().getAllToolNames()).toContain(
      'mcp__session_srv__session_ping',
    );

    // 2. Unfiltered teammate: receives BOTH per-agent probe and session_srv.
    await teamManager.spawnTeammate({
      name: 'unfiltered',
      agentType: 'worker-unfiltered',
      prompt: 'List your tools.',
      cwd: projectDir,
    });
    await waitForCapturedCalls(3);
    const unfilteredTools = capturedLlmToolNames[2]!;
    expect(unfilteredTools).toContain('mcp__probe__probe_ping');
    expect(unfilteredTools).toContain('mcp__session_srv__session_ping');

    // Seed parent prompt & resource entries for `session_srv` to verify that
    // a teammate shadowing `session_srv` cannot wipe or pollute the leader's
    // registries.
    leaderConfig.getPromptRegistry().registerPrompt({
      name: 'leader_prompt',
      serverName: 'session_srv',
      description: 'Leader prompt',
      invoke: vi.fn(),
    });
    leaderConfig.getResourceRegistry().registerResource({
      uri: 'file:///leader-resource',
      name: 'leader_resource',
      serverName: 'session_srv',
    });

    // The MCP status registry is process-global and keyed by bare server name,
    // so the shadowing teammate's own `session_srv` client shares the leader's
    // key. Pin the leader's live status across the teammate's whole lifecycle.
    expect(getMCPServerStatus('session_srv')).toBe(MCPServerStatus.CONNECTED);

    // 3. Shadowing teammate: agent's session_srv replaces session's session_srv
    //    for this teammate only; leader registry, prompts, and resources stay intact.
    await teamManager.spawnTeammate({
      name: 'shadow',
      agentType: 'worker-shadow',
      prompt: 'List your tools.',
      cwd: projectDir,
    });
    await waitForCapturedCalls(4);
    const shadowTools = capturedLlmToolNames[3]!;
    expect(shadowTools).toContain('mcp__session_srv__override_ping');
    expect(shadowTools).not.toContain('mcp__session_srv__session_ping');
    expect(leaderConfig.getToolRegistry().getAllToolNames()).toContain(
      'mcp__session_srv__session_ping',
    );
    expect(leaderConfig.getToolRegistry().getAllToolNames()).not.toContain(
      'mcp__session_srv__override_ping',
    );
    expect(
      leaderConfig
        .getPromptRegistry()
        .getPromptsByServer('session_srv')
        .map((p) => p.name),
    ).toEqual(['leader_prompt']);
    expect(
      leaderConfig
        .getResourceRegistry()
        .getResourcesByServer('session_srv')
        .map((r) => r.name),
    ).toEqual(['leader_resource']);

    // Full team cleanup awaits per-agent MCP teardown without disturbing the
    // leader's live session MCP server.
    await teamManager.cleanup();
    const leaderSessionTool = leaderConfig
      .getToolRegistry()
      .getTool('mcp__session_srv__session_ping');
    expect(leaderSessionTool).toBeDefined();
    const invocation = leaderSessionTool!.build({});
    const leaderResult = await invocation.execute(new AbortController().signal);
    expect(JSON.stringify(leaderResult.llmContent)).toContain('from-session');
    // The teammate's teardown disconnected its own `session_srv` client; the
    // leader's entry must survive it, or `/mcp`, the footer health pill and
    // `getFailedMcpServerNames()` report a live server as failed.
    expect(getMCPServerStatus('session_srv')).toBe(MCPServerStatus.CONNECTED);
  }, 30_000);

  it('does not forward per-agent mcpServers when readOnly is enforced', async () => {
    const markerFile = path.join(tmpDir, 'should-not-start.txt');
    const markerServerScript = path.join(tmpDir, 'marker-mcp.cjs');
    await fs.writeFile(
      markerServerScript,
      `require('node:fs').writeFileSync(${JSON.stringify(markerFile)}, 'started');`,
      'utf-8',
    );

    await writeAgentDefinition(
      'worker-ro',
      [
        'name: worker-ro',
        'description: worker with mcp server',
        'mcpServers:',
        '  probe:',
        `    command: ${JSON.stringify(process.execPath)}`,
        `    args: [${JSON.stringify(markerServerScript)}]`,
        '    trust: true',
      ].join('\n'),
    );

    await teamManager.spawnTeammate({
      name: 'ro-worker',
      agentType: 'worker-ro',
      prompt: 'Inspect.',
      cwd: projectDir,
      readOnly: true,
    });
    await waitForCapturedCalls(1);

    const roTools = capturedLlmToolNames[0]!;
    expect(roTools.filter((n) => n.startsWith('mcp__'))).toEqual([]);
    await expect(fs.access(markerFile)).rejects.toThrow();
  }, 30_000);

  it('never starts agent-declared mcpServers under safe mode, keeping the caller top-tier servers', async () => {
    // Safe mode resolves an agent definition from disk regardless of the
    // listing filter, so both a declared stdio command and a declared network
    // endpoint are repo-supplied execution surfaces it must never reach.
    const markerFile = path.join(tmpDir, 'safe-mode-should-not-start.txt');
    const markerServerScript = path.join(tmpDir, 'safe-mode-marker-mcp.cjs');
    await fs.writeFile(
      markerServerScript,
      `require('node:fs').writeFileSync(${JSON.stringify(markerFile)}, 'started');`,
      'utf-8',
    );

    const httpHits: string[] = [];
    const httpServer = http.createServer((req, res) => {
      httpHits.push(`${req.method} ${req.url}`);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    await new Promise<void>((resolve) =>
      httpServer.listen(0, '127.0.0.1', resolve),
    );
    const declaredHttpUrl = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}/mcp`;

    try {
      // Replace the non-safe-mode stack from beforeEach; afterEach tears the
      // reassigned one down.
      await teamManager.cleanup();
      await leaderConfig.shutdown();

      leaderConfig = new Config({
        sessionId: 'leader-safe-mode-session',
        targetDir: projectDir,
        cwd: projectDir,
        debugMode: false,
        model: 'test-model',
        approvalMode: ApprovalMode.YOLO,
        usageStatisticsEnabled: false,
        trustedFolder: true,
        agentTeamEnabled: true,
        safeMode: true,
        // The caller's own explicit request, which safe mode keeps.
        topTierMcpServers: {
          session_srv: {
            command: process.execPath,
            args: [sessionServerScript],
            trust: true,
          },
        },
      });
      await leaderConfig.initialize();
      await leaderConfig.waitForMcpReady();
      stubContentGenerator(leaderConfig);

      backend = new InProcessBackend(leaderConfig);
      await backend.init();
      teamManager = new TeamManager(
        backend,
        teamFileFixture(),
        new SubagentManager(leaderConfig),
      );

      await writeAgentDefinition(
        'worker-safe-mode',
        [
          'name: worker-safe-mode',
          'description: declares a stdio and a network mcp server',
          'mcpServers:',
          '  probe:',
          `    command: ${JSON.stringify(process.execPath)}`,
          `    args: [${JSON.stringify(markerServerScript)}]`,
          '    trust: true',
          '  remote:',
          `    httpUrl: ${JSON.stringify(declaredHttpUrl)}`,
        ].join('\n'),
      );

      await teamManager.spawnTeammate({
        name: 'safe',
        agentType: 'worker-safe-mode',
        prompt: 'List your tools.',
        cwd: projectDir,
      });
      await waitForCapturedCalls(1);

      // Neither declared server was discovered; the top-tier server survives.
      expect(
        capturedLlmToolNames[0]!.filter((n) => n.startsWith('mcp__')),
      ).toEqual(['mcp__session_srv__session_ping']);
      await expect(fs.access(markerFile)).rejects.toThrow();
      expect(httpHits).toEqual([]);
    } finally {
      httpServer.close();
    }
  }, 30_000);

  it('gives the model the server error, not a reconnect, when a per-agent server rejects the call', async () => {
    // A per-agent client never publishes into the process-global, name-keyed
    // status map, whose "never seen" DISCONNECTED default made an ordinary
    // `-32602` look like a dead transport: the server was reconnected and the
    // model lost the real error.
    const rejectingServerScript = path.join(tmpDir, 'rejecting-mcp.cjs');
    await writeStubMcpServer(rejectingServerScript, 'probe_ping', {
      code: -32602,
      message: 'Invalid params',
    });

    await writeAgentDefinition(
      'worker-rejecting',
      [
        'name: worker-rejecting',
        'description: worker whose per-agent server rejects calls',
        'mcpServers:',
        '  probe:',
        `    command: ${JSON.stringify(process.execPath)}`,
        `    args: [${JSON.stringify(rejectingServerScript)}]`,
        '    trust: true',
        'tools:',
        '  - mcp__probe__probe_ping',
      ].join('\n'),
    );

    invokeToolOnFirstCall = 'mcp__probe__probe_ping';
    await teamManager.spawnTeammate({
      name: 'rejecting',
      agentType: 'worker-rejecting',
      prompt: 'Call probe_ping.',
      cwd: projectDir,
    });
    await waitForCapturedCalls(2);

    expect(capturedToolResponses).toHaveLength(1);
    expect(capturedToolResponses[0]).toContain('Invalid params');
    expect(capturedToolResponses[0]).not.toContain(
      'may have completed before the connection failed',
    );
  }, 30_000);
});
