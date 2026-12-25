/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useState } from 'react';
import {
  readChatNoiseMode,
  subscribeChatNoiseMode,
  writeChatNoiseMode,
  type ChatNoiseMode,
} from './chat-noise-mode';

export interface UseChatNoiseModeResult {
  mode: ChatNoiseMode;
  setMode: (next: ChatNoiseMode) => void;
}

export function useChatNoiseMode(): UseChatNoiseModeResult {
  const [mode, setModeState] = useState<ChatNoiseMode>(readChatNoiseMode);

  useEffect(() => {
    const sync = () => {
      setModeState(readChatNoiseMode());
    };
    sync();
    return subscribeChatNoiseMode(sync);
  }, []);

  const setMode = useCallback((next: ChatNoiseMode) => {
    setModeState(writeChatNoiseMode(next));
  }, []);

  return { mode, setMode };
}
