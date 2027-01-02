/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '../../config/storage.js';
import { AgentStatus } from '../runtime/agent-types.js';
import { createTask, updateTask } from './tasks.js';
import { createTeamFile, deleteTeamDirs } from './teamHelpers.js';
import {
  extractTaskVerificationFields,
  readSessionTeamSnapshot,
} from './team-snapshot.js';
import type { TeamManager, TeamMemberLiveState } from './TeamManager.js';
import type { TeamFile } from './types.js';

describe('team-snapshot', () => {
  let tempRoot: string;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-team-snapshot-'));
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(
      path.join(tempRoot, '.qwen'),
    );
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  it('extracts separate submission and verification states without inferring a pass from submission', () => {
    expect(
      extractTaskVerificationFields({
        submissionState: 'submitted',
        submissionSummary: 'Worker reported implementation complete',
      }),
    ).toEqual({
      submissionState: 'submitted',
      submissionSummary: 'Worker reported implementation complete',
    });

    expect(
      extractTaskVerificationFields({
        submission: { state: 'submitted', summary: 'PR ready' },
        verification: { state: 'pending', summary: 'Waiting on reviewer' },
      }),
    ).toEqual({
      submissionState: 'submitted',
      verificationState: 'pending',
      submissionSummary: 'PR ready',
      verificationSummary: 'Waiting on reviewer',
    });

    expect(
      extractTaskVerificationFields({
        submitted: true,
        verified: false,
      }),
    ).toEqual({
      submissionState: 'submitted',
      verificationState: 'unverified',
    });

    expect(
      extractTaskVerificationFields({
        submissionState: 'submitted',
        verificationState: 'passed',
      }),
    ).toEqual({
      submissionState: 'submitted',
      verificationState: 'passed',
    });
  });

  it('returns live member states and tasks when TeamManager is active for the session', async () => {
    const teamFile: TeamFile = {
      name: 'alpha',
      description: 'Parallel audit',
      createdAt: 1_700_000_001_000,
      leadAgentId: 'leader@alpha',
      leadSessionId: 'sess-1',
      members: [
        {
          agentId: 'alice@alpha',
          name: 'alice',
          agentType: 'reviewer',
          color: '#45B7D1',
          joinedAt: 1_700_000_002_000,
          cwd: tempRoot,
          tmuxPaneId: '',
          isActive: true,
          subscriptions: [],
          readOnly: true,
          sessionId: 'child-sess-alice',
        },
        {
          agentId: 'bob@alpha',
          name: 'bob',
          agentType: 'general-purpose',
          joinedAt: 1_700_000_003_000,
          cwd: tempRoot,
          tmuxPaneId: '',
          isActive: false,
          subscriptions: [],
        },
      ],
    };
    await createTeamFile('alpha', teamFile);
    const t1 = await createTask('alpha', {
      subject: 'Inspect API boundary',
      description: 'Audit routes',
      owner: 'alice',
      metadata: {
        submissionState: 'submitted',
        verificationState: 'pending',
      },
    });
    await updateTask('alpha', t1.id, { status: 'in_progress' });

    const liveStates = new Map<string, TeamMemberLiveState>([
      [
        'alice@alpha',
        {
          agentId: 'alice@alpha',
          status: AgentStatus.RUNNING,
          currentActivity: 'Running vitest',
          lastActivityAt: 1_700_000_010_000,
        },
      ],
      [
        'bob@alpha',
        {
          agentId: 'bob@alpha',
          status: AgentStatus.IDLE,
          lastActivityAt: 1_700_000_009_000,
        },
      ],
    ]);
    const fakeManager = {
      getTeamFile: () => teamFile,
      getLiveMemberStates: () => liveStates,
    } as unknown as TeamManager;

    const result = await readSessionTeamSnapshot('sess-1', {
      teamName: 'alpha',
      createdAt: teamFile.createdAt,
      liveManager: fakeManager,
      leadActive: true,
    });

    expect(result.state).toBe('live');
    expect(result.team?.name).toBe('alpha');
    expect(result.team?.members).toMatchObject([
      {
        agentId: 'leader@alpha',
        name: 'leader',
        isLead: true,
        status: 'running',
      },
      {
        agentId: 'alice@alpha',
        name: 'alice',
        isLead: false,
        status: 'running',
        currentActivity: 'Running vitest',
        readOnly: true,
        sessionId: 'child-sess-alice',
      },
      {
        agentId: 'bob@alpha',
        name: 'bob',
        isLead: false,
        status: 'idle',
      },
    ]);
    expect(result.team?.tasks).toMatchObject([
      {
        id: t1.id,
        subject: 'Inspect API boundary',
        owner: 'alice',
        status: 'in_progress',
        submissionState: 'submitted',
        verificationState: 'pending',
      },
    ]);
  });

  it('returns replaced when a newer team with the same name exists in the same session', async () => {
    await createTeamFile('alpha', {
      name: 'alpha',
      createdAt: 2_000_000,
      leadAgentId: 'leader@alpha',
      leadSessionId: 'sess-1',
      members: [],
    });

    const staleResult = await readSessionTeamSnapshot('sess-1', {
      teamName: 'alpha',
      createdAt: 1_000_000,
    });
    expect(staleResult).toEqual({ state: 'replaced', team: null });

    const freshResult = await readSessionTeamSnapshot('sess-1', {
      teamName: 'alpha',
      createdAt: 2_000_000,
    });
    expect(freshResult.state).toBe('persisted');
    expect(freshResult.team?.createdAt).toBe(2_000_000);
  });

  it('does not leak another session team and marks deleted teams as ended', async () => {
    await createTeamFile('shared-name', {
      name: 'shared-name',
      createdAt: 5_000_000,
      leadAgentId: 'leader@shared-name',
      leadSessionId: 'sess-other',
      members: [],
    });

    const otherSessionResult = await readSessionTeamSnapshot('sess-1', {
      teamName: 'shared-name',
      createdAt: 5_000_000,
    });
    expect(otherSessionResult).toEqual({ state: 'ended', team: null });

    await deleteTeamDirs('shared-name');
    const deletedResult = await readSessionTeamSnapshot('sess-other', {
      teamName: 'shared-name',
      createdAt: 5_000_000,
    });
    expect(deletedResult).toEqual({ state: 'ended', team: null });
  });
});
