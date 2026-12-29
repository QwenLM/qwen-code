/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, createRef, forwardRef, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import {
  ComposerVoiceControls,
  type ComposerVoiceControlsProps,
} from './ComposerVoiceControls';
import type { ComposerIntegrations } from './composer-integrations';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe('ComposerVoiceControls composer scope remount', () => {
  it('remounts the voice control when composerScopeKey changes', () => {
    let mounts = 0;
    let unmounts = 0;
    const VoiceButton = forwardRef(function VoiceButton() {
      useEffect(() => {
        mounts++;
        return () => {
          unmounts++;
        };
      }, []);
      return <span data-testid="voice-control" />;
    }) as unknown as NonNullable<ComposerIntegrations['VoiceButton']>;
    const createProps = (
      composerScopeKey: string,
    ): ComposerVoiceControlsProps => ({
      LiveVoiceButtonComponent: undefined,
      VoiceButtonComponent: VoiceButton,
      liveVoiceRef: createRef(),
      voiceButtonRef: createRef(),
      hideInactiveLiveTrigger: false,
      liveVoiceOpen: false,
      onLiveVoiceOpenChange: () => {},
      onLiveVoiceSupportedChange: () => {},
      onLiveVoiceActiveChange: () => {},
      onLiveRequestFocusFallback: () => {},
      isSimple: false,
      hideSimpleVoice: false,
      onVoiceActiveChange: () => {},
      onVoiceAvailableChange: () => {},
      voiceTarget: undefined,
      voicePortalContainer: null,
      composerScopeKey,
      submitBlocked: false,
      submitLoading: false,
      onInsertVoice: () => {},
    });
    function Current({ composerScopeKey }: { composerScopeKey: string }) {
      return <ComposerVoiceControls {...createProps(composerScopeKey)} />;
    }
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const render = (composerScopeKey: string) =>
      act(() => root.render(<Current composerScopeKey={composerScopeKey} />));

    render('scope-a');
    expect(mounts).toBe(1);
    expect(unmounts).toBe(0);

    render('scope-b');
    expect(mounts).toBe(2);
    expect(unmounts).toBe(1);

    render('scope-b');
    expect(mounts).toBe(2);
    expect(unmounts).toBe(1);

    act(() => root.unmount());
    expect(unmounts).toBe(2);
    container.remove();
  });
});
