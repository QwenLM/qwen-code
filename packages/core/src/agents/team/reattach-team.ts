/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import type { Config } from '../../config/config.js';
import { InProcessBackend } from '../backends/InProcessBackend.js';
import { atomicWriteJSON } from '../../utils/atomicFileWrite.js';
import {
  isSameProcess,
  readProcStartToken,
} from '../../utils/process-liveness.js';
import {
  getTeamFilePath,
  listTeamNames,
  sanitizeName,
  tryAcquireTeamOwnershipLock,
} from './teamHelpers.js';
import { unassignTeammateTasks } from './tasks.js';
import { clearInbox } from './mailbox.js';
import { TeamManager } from './TeamManager.js';
import { LEADER_NAME, type TeamFile } from './types.js';

export type ReattachTeamResult =
  | { status: 'owned_elsewhere'; teamName: string }
  | {
      status: 'reattached';
      teamName: string;
      deadMembers: string[];
      unassignedTaskCount: number;
    };

/**
 * Re-bind the team a previous process led for this session. Teammates ran
 * inside that process, so they are gone: the member list is emptied and
 * their in-progress tasks go back to pending, while the leader inbox keeps
 * any unread reports for the new manager to deliver.
 *
 * Returns null when the session has nothing to reattach (or lost the
 * rewrite race to another process).
 */
export async function reattachTeamForSession(
  config: Config,
): Promise<ReattachTeamResult | null> {
  if (!config.isAgentTeamEnabled() || config.getTeamManager()) return null;

  const sessionId = config.getSessionId();
  let teamFile: (TeamFile & { leadPid: number }) | undefined;
  let inspectedRaw = '';
  let bestCreatedAt = -Infinity;
  for (const name of await listTeamNames()) {
    const raw = await fs
      .readFile(getTeamFilePath(name), 'utf-8')
      .catch(() => undefined);
    if (raw === undefined) continue;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (
        parsed === null ||
        typeof parsed !== 'object' ||
        Array.isArray(parsed)
      ) {
        continue;
      }
      const candidate = parsed as Partial<TeamFile>;
      if (
        candidate.leadSessionId !== sessionId ||
        candidate.name !== name ||
        typeof candidate.leadAgentId !== 'string' ||
        !Array.isArray(candidate.members) ||
        typeof candidate.leadPid !== 'number' ||
        candidate.leadPid <= 0
      ) {
        continue;
      }
      const createdAt =
        typeof candidate.createdAt === 'number' &&
        Number.isFinite(candidate.createdAt)
          ? candidate.createdAt
          : 0;
      if (createdAt >= bestCreatedAt) {
        teamFile = candidate as TeamFile & { leadPid: number };
        inspectedRaw = raw;
        bestCreatedAt = createdAt;
      }
    } catch {
      continue;
    }
  }
  if (!teamFile) return null;

  const teamName = teamFile.name;
  const ownership = await tryAcquireTeamOwnershipLock(teamName);
  if (!ownership) return null;
  try {
    const configPath = getTeamFilePath(teamName);
    const lockedRaw = await fs.readFile(configPath, 'utf-8').catch(() => null);
    if (lockedRaw !== inspectedRaw || config.getTeamManager()) return null;

    const leadProcStart =
      typeof teamFile.leadProcStart === 'string' &&
      teamFile.leadProcStart.length > 0
        ? teamFile.leadProcStart
        : null;
    if (
      teamFile.leadPid !== process.pid &&
      isSameProcess(teamFile.leadPid, leadProcStart)
    ) {
      return { status: 'owned_elsewhere', teamName };
    }

    // Keep the member list on disk until every cleanup succeeds so recovery
    // can retry. Await each member's work before releasing the name lock.
    let unassignedTaskCount = 0;
    for (const member of teamFile.members) {
      if (ownership.signal.aborted) return null;
      const agentId =
        typeof member.agentId === 'string' ? member.agentId : member.name;
      if (typeof agentId === 'string' && agentId.length > 0) {
        unassignedTaskCount += await unassignTeammateTasks(teamName, agentId);
      }
      if (
        typeof member.name === 'string' &&
        member.name.length > 0 &&
        member.name !== LEADER_NAME &&
        sanitizeName(member.name) === member.name
      ) {
        if (ownership.signal.aborted) return null;
        await clearInbox(teamName, member.name);
      }
    }
    const finalRaw = await fs.readFile(configPath, 'utf-8').catch(() => null);
    if (ownership.signal.aborted || finalRaw !== inspectedRaw) return null;
    const reattached: TeamFile = {
      ...teamFile,
      leadPid: process.pid,
      leadProcStart: readProcStartToken(process.pid),
      members: [],
    };
    await atomicWriteJSON(configPath, reattached);

    const backend = new InProcessBackend(config);
    await backend.init();
    if (ownership.signal.aborted) return null;
    const manager = new TeamManager(
      backend,
      reattached,
      config.getSubagentManager(),
      { maxTeammates: config.getAgentsSettings().team?.maxTeammates },
    );
    manager.startRecoveredLeaderInboxPolling();
    config.setTeamManager(manager);
    config.setTeamContext({
      teamName,
      leadAgentId: reattached.leadAgentId,
      teammates: {},
    });

    return {
      status: 'reattached',
      teamName,
      deadMembers: teamFile.members.map((m) => m.name),
      unassignedTaskCount,
    };
  } finally {
    await ownership.release();
  }
}
