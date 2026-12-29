/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { ToolMode } from '../tools/code-mode.js';
import { ToolNames } from '../tools/tool-names.js';
import { ImageGenerationReminder } from './image-generation-reminder.js';
import type { LlmChat } from './llm-chat.js';

const { IMAGE_GEN, TOOL_SEARCH, TOOL_CALL, EXEC } = ToolNames;

function fixture() {
  const registry = {
    getTool: vi.fn().mockReturnValue(undefined),
    getFunctionDeclarations: vi.fn().mockReturnValue([]),
    getDeferredToolSummary: vi.fn().mockReturnValue([]),
    getCodeModeBindingPlan: vi.fn().mockReturnValue({ bindings: [] }),
  };
  const getToolMode = vi
    .fn<Config['getToolMode']>()
    .mockReturnValue(ToolMode.Direct);
  const config = {
    getToolRegistry: () => registry,
    getToolMode,
  } as unknown as Config;
  const chat = { addHistory: vi.fn<LlmChat['addHistory']>() };
  const reminder = new ImageGenerationReminder();
  reminder.reset(config);
  const expose = (...names: string[]) => {
    registry.getTool.mockImplementation((name: string) =>
      name === IMAGE_GEN ? { name } : undefined,
    );
    registry.getFunctionDeclarations.mockReturnValue(
      names.map((name) => ({ name })),
    );
  };
  const drain = () => reminder.drain(config, chat);
  const notices = () =>
    chat.addHistory.mock.calls.map(([entry]) => entry.parts?.[0].text);
  return {
    registry,
    getToolMode,
    config,
    chat,
    reminder,
    expose,
    drain,
    notices,
  };
}

describe('ImageGenerationReminder', () => {
  it('announces video changes independently from image generation', () => {
    const { config, registry, chat, drain, notices } = fixture();
    const video = new ImageGenerationReminder(ToolNames.VIDEO_GEN);
    video.reset(config);
    registry.getTool.mockImplementation((name: string) =>
      name === ToolNames.VIDEO_GEN ? { name } : undefined,
    );
    registry.getFunctionDeclarations.mockReturnValue([
      { name: ToolNames.VIDEO_GEN },
    ]);
    drain();
    video.drain(config, chat);
    video.drain(config, chat);
    registry.getTool.mockReturnValue(undefined);
    video.drain(config, chat);
    expect(notices()).toEqual([
      expect.stringContaining('Call video_gen directly'),
      expect.stringContaining('video_gen is now unavailable'),
    ]);
  });

  it('corrects stale availability once and gives direct-call guidance', () => {
    const { expose, drain, notices } = fixture();
    expose(IMAGE_GEN);
    drain();
    drain();
    expect(notices()).toHaveLength(1);
    expect(notices()[0]).toContain('Earlier unavailable');
    expect(notices()[0]).toContain('Call image_gen directly');
    expect(notices()[0]).toContain('not through tool_call');
  });

  it('seeds a configured session and announces removal and re-enablement', () => {
    const { registry, config, reminder, expose, drain, notices } = fixture();
    expose(IMAGE_GEN);
    reminder.reset(config);
    drain();
    expect(notices()).toEqual([]);
    registry.getTool.mockReturnValue(undefined);
    drain();
    expose(IMAGE_GEN);
    drain();
    expect(notices()).toEqual([
      expect.stringContaining('image_gen is now unavailable'),
      expect.stringContaining('image_gen is now available'),
    ]);
  });

  it('ignores a change reverted before delivery', () => {
    const { registry, expose, drain, notices } = fixture();
    expose(IMAGE_GEN);
    registry.getTool.mockReturnValue(undefined);
    drain();
    expect(notices()).toEqual([]);
  });

  it('updates discovery guidance when a deferred image tool becomes direct', () => {
    const { registry, expose, drain, notices } = fixture();
    expose(TOOL_SEARCH, TOOL_CALL);
    registry.getDeferredToolSummary.mockReturnValue([{ name: IMAGE_GEN }]);
    drain();
    expect(notices()[0]).toContain('tool_search');
    expect(notices()[0]).toContain('select:image_gen');
    expect(notices()[0]).toContain('tool_call');
    expect(notices()[0]).not.toContain('Call image_gen directly');
    expose(IMAGE_GEN, TOOL_SEARCH, TOOL_CALL);
    drain();
    expect(notices()[1]).toContain('Call image_gen directly');
  });

  it.each([[], [TOOL_SEARCH], [TOOL_CALL]].map((names) => ({ names })))(
    'does not advertise a deferred tool with an incomplete bridge $names',
    ({ names }) => {
      const { registry, expose, drain, notices } = fixture();
      expose(...names);
      registry.getDeferredToolSummary.mockReturnValue([{ name: IMAGE_GEN }]);
      drain();
      expect(notices()).toEqual([]);
    },
  );

  it('requires a deferred entry even when the bridge is available', () => {
    const { expose, drain, notices } = fixture();
    expose(TOOL_SEARCH, TOOL_CALL);
    drain();
    expect(notices()).toEqual([]);
  });

  it('uses the actual exec binding in Code Mode', () => {
    const { registry, getToolMode, expose, drain, notices } = fixture();
    getToolMode.mockReturnValue(ToolMode.CodeModeOnly);
    expose(EXEC);
    registry.getCodeModeBindingPlan.mockReturnValue({
      bindings: [{ name: IMAGE_GEN, jsName: 'image_gen_2' }],
    });
    drain();
    expect(notices()[0]).toContain('exec');
    expect(notices()[0]).toContain('ALL_TOOLS');
    expect(notices()[0]).toContain('tools.image_gen_2');
    expect(notices()[0]).not.toContain('tool_call');
  });

  it('requires a reachable exec binding in Code Mode', () => {
    const { getToolMode, expose, drain, notices } = fixture();
    getToolMode.mockReturnValue(ToolMode.CodeModeOnly);
    expose(EXEC);
    drain();
    expect(notices()).toEqual([]);
  });

  it('retries an update if adding it to history failed', () => {
    const { chat, expose, drain, notices } = fixture();
    expose(IMAGE_GEN);
    chat.addHistory.mockImplementationOnce(() => {
      throw new Error('failed');
    });
    drain();
    drain();
    expect(notices()[1]).toContain('image_gen is now available');
  });
});
