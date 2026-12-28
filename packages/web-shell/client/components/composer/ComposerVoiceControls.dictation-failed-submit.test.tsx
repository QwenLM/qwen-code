/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { VoiceButtonHandle } from '../../voice/VoiceButton';
import { useComposerVoiceBridge } from './ComposerVoiceControls';

afterEach(cleanup);

it.each(['missing ref', 'detached ref', 'workspace switch'])(
  'rejects voice preparation without inserting on %s',
  async (reason) => {
    const voiceButtonRef: { current: VoiceButtonHandle | null } = {
      current: {
        flush: async () => 'stale transcript',
        startHold: () => undefined,
      },
    };
    const prepareVoiceSubmitRef = { current: async () => {} };
    const insertComposerText = vi.fn();
    const { rerender } = renderHook(
      (atWorkspaceCwd: string) =>
        useComposerVoiceBridge({
          VoiceButtonComponent: () => null,
          LiveVoiceButtonComponent: undefined,
          voiceActive: true,
          setVoiceActive: vi.fn(),
          voiceButtonRef,
          prepareVoiceSubmitRef,
          getComposerText: () => 'keep draft',
          insertComposerText,
          focusComposer: vi.fn(),
          submitComposerText: vi.fn(),
          isSimple: false,
          sessionId: undefined,
          atWorkspaceCwd,
          showVoiceToolbarAction: true,
        }),
      { initialProps: '/workspace/a' },
    );

    if (reason === 'missing ref') voiceButtonRef.current = null;
    const pending = prepareVoiceSubmitRef.current();
    if (reason === 'detached ref') voiceButtonRef.current = null;
    if (reason === 'workspace switch') rerender('/workspace/b');
    await expect(pending).rejects.toThrow();
    expect(insertComposerText).not.toHaveBeenCalled();
  },
);
