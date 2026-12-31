/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makeFakeConfig } from '@qwen-code/qwen-code-core/test-utils/config.js';
import type { Config } from '@qwen-code/qwen-code-core';
import { CommandKind, type SlashCommand } from '../commands/types.js';
import type { HistoryItem } from '../types.js';
import type { LoadedSettings } from '../../config/settings.js';
import type { OpenTuiCommandHost } from './commands-context.js';
import { OpenTuiSlashDispatcher } from './commands-dispatch.js';
import { nextLivePromptId } from './live-session.js';

vi.mock('./live-session.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./live-session.js')>()),
  nextLivePromptId: vi.fn(),
}));

const skillActivation = { trigger: 'manual', source: 'project' };
const command: SlashCommand = {
  name: 'probe',
  description: 'probe',
  kind: CommandKind.SKILL,
  skillDetail: { name: 'probe', level: 'project' },
  action: () => ({
    type: 'submit_prompt',
    content: [{ text: 'expanded' }],
  }),
};

function createHost() {
  const items: HistoryItem[] = [];
  const updates: Array<{ id: number; updates: Record<string, unknown> }> = [];
  const host = {
    getHistory: () => items,
    addItem: (item: Omit<HistoryItem, 'id'>, timestamp?: number) => {
      const id = items.length;
      items.push({ ...item, id, timestamp } as HistoryItem);
      return id;
    },
    updateItem: (id: number, update: Record<string, unknown>) => {
      updates.push({ id, updates: update });
    },
    isIdle: () => true,
    isStreaming: () => false,
    setIsProcessing: () => {},
    sessionShellAllowlist: new Set<string>(),
  } as unknown as OpenTuiCommandHost;
  return { host, updates };
}

function createDispatcher(
  host: OpenTuiCommandHost,
  recordSlashCommand: ReturnType<typeof vi.fn>,
) {
  const config = makeFakeConfig({});
  config.getChatRecordingService = () =>
    ({ recordSlashCommand }) as unknown as ReturnType<
      Config['getChatRecordingService']
    >;
  return new OpenTuiSlashDispatcher(
    host,
    { config, settings: {} as LoadedSettings, logger: null },
    [command],
  );
}

describe('OpenTUI skill invocation attribution', () => {
  beforeEach(() => {
    vi.mocked(nextLivePromptId).mockReset();
  });

  it('attributes a single skill and buffers its invocation for replay', async () => {
    vi.mocked(nextLivePromptId).mockReturnValueOnce('prompt-1');
    const recordSlashCommand = vi.fn();
    const { host, updates } = createHost();
    const dispatcher = createDispatcher(host, recordSlashCommand);

    const outcome = await dispatcher
      .handle('/probe sample')
      .finally(() => dispatcher.dispose());
    const promptId = updates[0]?.updates['promptId'];

    expect(promptId).toBe('prompt-1');
    expect(outcome).toMatchObject({
      kind: 'submit_prompt',
      promptId,
      skillInvocation: {
        displayText: '/probe sample',
        skillActivation,
      },
    });
    expect(updates).toContainEqual({
      id: 0,
      updates: { sentToModel: true, skillActivation, promptId },
    });
    expect(recordSlashCommand).toHaveBeenCalledWith(
      {
        phase: 'invocation',
        rawCommand: '/probe sample',
        hiddenInvocation: false,
        sentToModel: false,
      },
      promptId,
    );
  });

  it('keeps a skill marked sent when no prompt id can pair it', async () => {
    vi.mocked(nextLivePromptId).mockReturnValueOnce(
      undefined as unknown as string,
    );
    const recordSlashCommand = vi.fn();
    const { host, updates } = createHost();
    const dispatcher = createDispatcher(host, recordSlashCommand);

    const outcome = await dispatcher
      .handle('/probe sample')
      .finally(() => dispatcher.dispose());

    expect(outcome).toMatchObject({
      kind: 'submit_prompt',
      skillInvocation: {
        displayText: '/probe sample',
        skillActivation,
      },
    });
    expect(updates[0]?.updates).toMatchObject({
      sentToModel: true,
      skillActivation,
    });
    expect(updates[0]?.updates['promptId']).toBeUndefined();
    expect(recordSlashCommand).toHaveBeenCalledWith({
      phase: 'invocation',
      rawCommand: '/probe sample',
      hiddenInvocation: false,
      sentToModel: true,
    });
    expect(recordSlashCommand.mock.calls[0]).toHaveLength(1);
  });
});
