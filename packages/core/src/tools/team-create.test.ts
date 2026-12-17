/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { runWithCodeModeFields } from '../code-mode/tool-call-runtime.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { TeamCreateTool } from './team-create.js';

vi.mock('../config/storage.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config/storage.js')>();
  let mockDir = '/tmp/test';
  return {
    ...actual,
    Storage: {
      getGlobalQwenDir: () => mockDir,
    },
    __setMockGlobalDir: (d: string) => {
      mockDir = d;
    },
  };
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const { __setMockGlobalDir } = (await import('../config/storage.js')) as any;

let tmpDir: string;

function makeConfig(overrides?: {
  arenaManager?: unknown;
  teamManager?: unknown;
  agentExecutionBackend?: 'container';
}) {
  return {
    getAgentExecutionBackend: () => overrides?.agentExecutionBackend,
    getArenaManager: () => overrides?.arenaManager ?? null,
    getTeamManager: () => overrides?.teamManager ?? null,
    getSubagentManager: () => null,
    getAgentsSettings: () => ({}),
    getSessionId: () => 'test-session-id',
    setTeamManager: vi.fn(),
    setTeamContext: vi.fn(),
  } as unknown as import('../config/config.js').Config;
}

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'team-create-test-'));
  __setMockGlobalDir(tmpDir);
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe('TeamCreateTool', () => {
  it('has the correct name', () => {
    const tool = new TeamCreateTool(makeConfig());
    expect(tool.name).toBe('team_create');
  });

  it('does not promise peer-DM summaries the idle notification never carries (#9283)', () => {
    const description = new TeamCreateTool(makeConfig()).description;

    // TeammateIdleEvent carries only {agentId, name, timestamp}, and
    // nothing attaches a peer-message summary to it or to anything else
    // the leader receives on idle — the automatic idle report is the
    // teammate's OWN final answer. A description promising a peer-DM
    // summary makes coordination look more observable than it is.
    expect(description).not.toContain('Peer DM visibility');
    expect(description).not.toContain('brief summary is included');
    // And it states what the leader ACTUALLY receives on idle, so the
    // gap cannot silently grow back in the other direction.
    expect(description.replace(/\s+/g, ' ')).toContain(
      "the runtime forwards that teammate's final text output of the turn to you automatically",
    );
    expect(description.replace(/\s+/g, ' ')).toContain(
      'if they also called send_message earlier, that earlier report is delivered too',
    );
    expect(description).not.toContain('without an explicit report');
    expect(description.replace(/\s+/g, ' ')).toContain(
      'There is no summary of teammate-to-teammate messages',
    );
  });

  it('creates a team and sets manager on config', async () => {
    const config = makeConfig();
    const tool = new TeamCreateTool(config);
    const invocation = tool.build({ team_name: 'My Team' });
    const result = await runWithCodeModeFields(() =>
      invocation.execute(new AbortController().signal),
    );
    expect(result.codeModeData).toEqual({ fields: { team_name: 'my-team' } });

    expect(result.error).toBeUndefined();
    expect(result.llmContent).toContain('my-team');
    expect(result.llmContent).toContain('created');
    expect(config.setTeamManager).toHaveBeenCalled();
    expect(config.setTeamContext).toHaveBeenCalled();
  });

  it('includes description when provided', async () => {
    const tool = new TeamCreateTool(makeConfig());
    const invocation = tool.build({
      team_name: 'dev-team',
      description: 'A dev team',
    });
    const result = await invocation.execute(new AbortController().signal);
    expect(result.error).toBeUndefined();
    expect(result.llmContent).toContain('A dev team');
  });

  it.each(['empty', 'orphan', 'stale'])(
    'refuses required-container teams without changing %s state',
    async (state) => {
      const teamDir = path.join(tmpDir, 'teams', 'protected-team');
      const files = new Map<string, string>();
      if (state !== 'empty') {
        files.set(
          path.join(tmpDir, 'tasks', 'protected-team', '1.json'),
          JSON.stringify({ id: '1', subject: 'Existing task' }),
        );
        files.set(
          path.join(teamDir, 'inboxes', 'leader.json'),
          JSON.stringify([{ text: 'Existing message' }]),
        );
      }
      if (state === 'stale') {
        const child = spawnSync(process.execPath, ['-e', '']);
        files.set(
          path.join(teamDir, 'config.json'),
          JSON.stringify({
            name: 'protected-team',
            leadPid: child.pid,
            members: [],
          }),
        );
      }
      for (const [file, content] of files) {
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, content);
      }
      const before = (await fs.readdir(tmpDir, { recursive: true })).sort();
      const config = makeConfig({ agentExecutionBackend: 'container' });
      const result = await new TeamCreateTool(config)
        .build({ team_name: 'protected-team' })
        .execute(new AbortController().signal);

      expect(result.error?.message).toContain(
        'Container execution is required',
      );
      expect(result.llmContent).not.toContain('created');
      expect(config.setTeamManager).not.toHaveBeenCalled();
      expect(config.setTeamContext).not.toHaveBeenCalled();
      expect((await fs.readdir(tmpDir, { recursive: true })).sort()).toEqual(
        before,
      );
      for (const [file, content] of files) {
        expect(await fs.readFile(file, 'utf-8')).toBe(content);
      }
    },
  );

  it('returns error for empty team name', async () => {
    const tool = new TeamCreateTool(makeConfig());
    const invocation = tool.build({ team_name: '!!!' });
    const result = await invocation.execute(new AbortController().signal);
    expect(result.error).toBeDefined();
    expect(result.llmContent).toContain('required');
  });

  it('returns error when arena is active', async () => {
    const tool = new TeamCreateTool(makeConfig({ arenaManager: {} }));
    const invocation = tool.build({ team_name: 'test' });
    const result = await invocation.execute(new AbortController().signal);
    expect(result.error).toBeDefined();
    expect(result.llmContent).toContain('Arena');
  });

  it('returns error when a team already exists', async () => {
    const tool = new TeamCreateTool(makeConfig({ teamManager: {} }));
    const invocation = tool.build({ team_name: 'test' });
    const result = await invocation.execute(new AbortController().signal);
    expect(result.error).toBeDefined();
    expect(result.llmContent).toContain('already active');
  });

  it('writes team file to disk', async () => {
    const tool = new TeamCreateTool(makeConfig());
    await tool
      .build({ team_name: 'file-team' })
      .execute(new AbortController().signal);

    const teamDir = path.join(tmpDir, 'teams', 'file-team');
    const configFile = path.join(teamDir, 'config.json');
    const raw = await fs.readFile(configFile, 'utf-8');
    const teamFile = JSON.parse(raw);
    expect(teamFile.name).toBe('file-team');
    expect(teamFile.leadAgentId).toContain('leader');
    // Owner identity is what lets a later team_create distinguish a
    // live owner from a stranded leftover.
    expect(teamFile.leadPid).toBe(process.pid);
    expect(teamFile.leadSessionId).toBe('test-session-id');
  });

  it('reclaims a team stranded by a dead session', async () => {
    // Simulate a prior session that exited without team_delete: its
    // team file is on disk and its recorded lead process is gone.
    const child = spawnSync(process.execPath, ['-e', '']);
    const teamDir = path.join(tmpDir, 'teams', 'stranded');
    await fs.mkdir(teamDir, { recursive: true });
    await fs.writeFile(
      path.join(teamDir, 'config.json'),
      JSON.stringify({
        name: 'stranded',
        createdAt: 0,
        leadAgentId: 'leader@stranded',
        leadPid: child.pid,
        members: [],
      }),
      'utf-8',
    );

    const tool = new TeamCreateTool(makeConfig());
    const result = await tool
      .build({ team_name: 'stranded' })
      .execute(new AbortController().signal);

    expect(result.error).toBeUndefined();
    expect(result.llmContent).toContain('created');
  });

  it('refuses to reclaim a dead session team with unread reports and names the old session', async () => {
    const child = spawnSync(process.execPath, ['-e', '']);
    const teamDir = path.join(tmpDir, 'teams', 'unread');
    await fs.mkdir(path.join(teamDir, 'inboxes'), { recursive: true });
    await fs.writeFile(
      path.join(teamDir, 'config.json'),
      JSON.stringify({
        name: 'unread',
        createdAt: 0,
        leadAgentId: 'leader@unread',
        leadSessionId: 'old-session-id',
        leadPid: child.pid,
        members: [],
      }),
      'utf-8',
    );
    await fs.writeFile(
      path.join(teamDir, 'inboxes', 'leader.json'),
      JSON.stringify([
        { from: 'w', text: 'report', timestamp: 't', read: false },
      ]),
      'utf-8',
    );

    const result = await new TeamCreateTool(makeConfig())
      .build({ team_name: 'unread' })
      .execute(new AbortController().signal);

    expect(result.error).toBeDefined();
    expect(result.llmContent).toContain('unread teammate reports');
    expect(result.llmContent).toContain('old-session-id');
    expect(result.llmContent).toContain(
      path.join(teamDir, 'inboxes', 'leader.json'),
    );
    expect(result.llmContent).toContain('rm -rf');
    await expect(fs.access(teamDir)).resolves.toBeUndefined();
  });

  it('refuses a name owned by a live session', async () => {
    const teamDir = path.join(tmpDir, 'teams', 'occupied');
    await fs.mkdir(teamDir, { recursive: true });
    await fs.writeFile(
      path.join(teamDir, 'config.json'),
      JSON.stringify({
        name: 'occupied',
        createdAt: 0,
        leadAgentId: 'leader@occupied',
        // The test runner's parent is alive for the test's duration
        // and is not this process.
        leadPid: process.ppid,
        members: [],
      }),
      'utf-8',
    );

    const tool = new TeamCreateTool(makeConfig());
    const result = await tool
      .build({ team_name: 'occupied' })
      .execute(new AbortController().signal);

    expect(result.error).toBeDefined();
    expect(result.llmContent).toContain('live');
  });

  it('reports live-owner wording even when a live session also has unread mail', async () => {
    const teamDir = path.join(tmpDir, 'teams', 'live-unread');
    await fs.mkdir(path.join(teamDir, 'inboxes'), { recursive: true });
    await fs.writeFile(
      path.join(teamDir, 'config.json'),
      JSON.stringify({
        name: 'live-unread',
        createdAt: 0,
        leadAgentId: 'leader@live-unread',
        leadSessionId: 'other-session-id',
        leadPid: process.ppid,
        members: [],
      }),
      'utf-8',
    );
    await fs.writeFile(
      path.join(teamDir, 'inboxes', 'leader.json'),
      JSON.stringify([
        { from: 'w', text: 'report', timestamp: 't', read: false },
      ]),
      'utf-8',
    );

    const result = await new TeamCreateTool(makeConfig())
      .build({ team_name: 'live-unread' })
      .execute(new AbortController().signal);

    expect(result.error).toBeDefined();
    expect(result.llmContent).toContain('owned by a live qwen-code session');
    expect(result.llmContent).not.toContain('unread teammate reports');
  });

  it('refuses a dead session with a corrupt leader inbox while offering inbox inspection and rm -rf', async () => {
    const child = spawnSync(process.execPath, ['-e', '']);
    const teamDir = path.join(tmpDir, 'teams', 'badbox');
    await fs.mkdir(path.join(teamDir, 'inboxes'), { recursive: true });
    await fs.writeFile(
      path.join(teamDir, 'config.json'),
      JSON.stringify({
        name: 'badbox',
        createdAt: 0,
        leadAgentId: 'leader@badbox',
        leadSessionId: 'old-session-id',
        leadPid: child.pid,
        members: [],
      }),
      'utf-8',
    );
    await fs.writeFile(
      path.join(teamDir, 'inboxes', 'leader.json'),
      '{ torn',
      'utf-8',
    );

    const result = await new TeamCreateTool(makeConfig())
      .build({ team_name: 'badbox' })
      .execute(new AbortController().signal);

    expect(result.error).toBeDefined();
    expect(result.llmContent).toContain(
      path.join(teamDir, 'inboxes', 'leader.json'),
    );
    expect(result.llmContent).toContain('rm -rf');
    await expect(fs.access(teamDir)).resolves.toBeUndefined();
  });

  it('returns TeamResultDisplay', async () => {
    const tool = new TeamCreateTool(makeConfig());
    const result = await tool
      .build({ team_name: 'display-team' })
      .execute(new AbortController().signal);

    const display = result.returnDisplay as {
      type: string;
      action: string;
    };
    expect(display.type).toBe('team_result');
    expect(display.action).toBe('created');
  });

  it('validates required params', () => {
    const tool = new TeamCreateTool(makeConfig());
    expect(() => tool.build({} as never)).toThrow();
  });
});
