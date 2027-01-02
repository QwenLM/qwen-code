/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createEmptyStream,
  getAvailableCommandsSpy,
  mockChat,
  mockClient,
  mockConfig,
  session,
  mockSettings,
  setTestSession,
  setupSessionTests,
} from './__tests__/session-test-fixture.js';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { SkillManager } from '@qwen-code/qwen-code-core/skills/skill-manager.js';
import { Session } from './Session.js';
import { SkillCommandLoader } from '../../services/SkillCommandLoader.js';

describe('Session skill refresh', () => {
  setupSessionTests();

  const latest = [{ name: 'check', description: 'Updated', input: null }];

  it('retries a command update held during snapshot construction', async () => {
    let unblock!: () => void;
    const blocked = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    const build = vi
      .spyOn(session, 'buildAvailableCommandsSnapshot')
      .mockImplementationOnce(async () => {
        await blocked;
        return { availableCommands: [] };
      })
      .mockResolvedValue({ availableCommands: latest });

    const pending = session.sendAvailableCommandsUpdate();
    await vi.waitFor(() => expect(build).toHaveBeenCalledOnce());
    session.deferAutomaticWorkUntilCwdRestore();
    unblock();
    await pending;
    expect(mockClient.sessionUpdate).not.toHaveBeenCalled();

    session.releaseAutomaticWorkAfterCwdRestore();
    await vi.waitFor(() =>
      expect(mockClient.sessionUpdate).toHaveBeenCalledExactlyOnceWith({
        sessionId: 'test-session-id',
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: latest,
        },
      }),
    );
  });

  it('releases commands on prompt admission after a restorable question', async () => {
    vi.mocked(mockConfig.getRestoreAskUserQuestion).mockReturnValue(true);
    const question = {
      header: 'Mode',
      question: 'Which mode?',
      options: [
        { label: 'Fast', description: 'Quick check' },
        { label: 'Full', description: 'All checks' },
      ],
    };
    vi.mocked(mockChat.getHistory).mockReturnValue([
      {
        role: 'model',
        parts: [
          {
            functionCall: {
              id: 'call-auq',
              name: 'ask_user_question',
              args: { questions: [question] },
            },
          },
        ],
      },
    ]);
    mockChat.sendMessageStream = vi.fn().mockResolvedValue(createEmptyStream());
    const build = vi.spyOn(session, 'buildAvailableCommandsSnapshot');
    await session.sendAvailableCommandsUpdate();
    expect(build).not.toHaveBeenCalled();
    expect(mockClient.sessionUpdate).not.toHaveBeenCalled();

    build.mockResolvedValue({ availableCommands: latest });
    const send = session.sendAvailableCommandsUpdate.bind(session);
    vi.spyOn(session, 'sendAvailableCommandsUpdate').mockImplementation(() => {
      // The queued snapshot runs later, so check the hold at enqueue time.
      expect(session.shouldHintAskUserQuestionRestore()).toBe(false);
      return send();
    });
    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'Fast' }],
    });

    const updates = vi
      .mocked(mockClient.sessionUpdate)
      .mock.calls.map(([notification]) => notification.update)
      .filter((update) => update.sessionUpdate === 'available_commands_update');
    expect(updates).toEqual([
      { sessionUpdate: 'available_commands_update', availableCommands: latest },
    ]);
  });

  it('publishes edited skill metadata to the live client without reopening the session', async ({
    onTestFinished,
  }) => {
    const root = mkdtempSync(join(tmpdir(), 'acp-skill-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const dir = join(root, '.qwen', 'skills', 'check');
    mkdirSync(dir, { recursive: true });
    const writeSkill = (description: string, hint: string) =>
      writeFileSync(
        join(dir, 'SKILL.md'),
        `---\nname: check\ndescription: ${description}\nargument-hint: ${hint}\n---\nCheck files\n`,
      );

    mockConfig.getProjectRoot = () => root;
    mockConfig.isSafeMode = () => false;
    mockConfig.getBareMode = () => false;
    mockConfig.getDisabledSkillLevels = () =>
      new Set(['user', 'extension', 'bundled']);
    const manager = new SkillManager(mockConfig);
    mockConfig.getSkillManager = () => manager;
    const loader = new SkillCommandLoader(mockConfig);
    getAvailableCommandsSpy.mockImplementation(async () => {
      const commands = await loader.loadCommands(new AbortController().signal);
      await manager.notifyConfigChanged();
      return commands;
    });
    writeSkill('Original', 'path');
    await manager.refreshCache();
    session.dispose();
    setTestSession(
      new Session('test-session-id', mockConfig, mockClient, mockSettings),
    );
    session.deferAutomaticWorkUntilCwdRestore();
    await session.sendAvailableCommandsUpdate();
    expect(getAvailableCommandsSpy).not.toHaveBeenCalled();
    const publish = vi.spyOn(session, 'sendAvailableCommandsUpdate');
    session.releaseAutomaticWorkAfterCwdRestore();
    expect(publish).toHaveBeenCalledTimes(1);
    await publish.mock.results[0].value;
    publish.mockClear();
    const updates = vi.mocked(mockClient.sessionUpdate);
    expect(updates.mock.calls[0][0].update).toMatchObject({
      availableCommands: [
        { name: 'check', description: 'Original', input: { hint: 'path' } },
      ],
    });

    writeSkill('Updated', 'target');
    await manager.refreshCache({ fromWatcher: true });
    expect(publish).toHaveBeenCalledTimes(1);
    await publish.mock.results[0].value;
    expect(updates).toHaveBeenCalledTimes(2);
    expect(getAvailableCommandsSpy).toHaveBeenCalledTimes(2);
    expect(updates.mock.calls[1][0].update).toMatchObject({
      sessionUpdate: 'available_commands_update',
      availableCommands: [
        { name: 'check', description: 'Updated', input: { hint: 'target' } },
      ],
    });

    await manager.refreshCache();
    await session.refreshSkillsFromSettings({
      reloadSettings: false,
      notifyConfigChanged: false,
    });
    expect(getAvailableCommandsSpy).toHaveBeenCalledTimes(3);
    expect(updates).toHaveBeenCalledTimes(2);

    session.dispose();
    writeSkill('After close', 'other');
    await manager.refreshCache({ fromWatcher: true });
    expect(publish).toHaveBeenCalledTimes(1);
  });
});
