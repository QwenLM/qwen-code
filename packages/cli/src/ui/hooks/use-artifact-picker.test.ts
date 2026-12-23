/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { act, renderHook, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import {
  isLocalPathOpenAvailable,
  openPathLocally,
} from '@qwen-code/serve/local-path-open.js';
import { useArtifactPicker } from './use-artifact-picker.js';

vi.mock('@qwen-code/serve/local-path-open.js', () => ({
  isLocalPathOpenAvailable: vi.fn(() => true),
  openPathLocally: vi.fn(),
}));
vi.mock('../utils/workspace-artifacts.js', () => ({
  async *workspaceArtifacts() {
    yield {
      files: ['one.png', 'two.mp4'].map((workspacePath, i) => ({
        workspacePath,
        sessionId: String(i),
        id: 'id',
        title: workspacePath,
        kind: 'file',
        updatedAt: '2026-12-21',
      })),
    };
  },
  verifiedArtifactFile: async (_: Config, item: { workspacePath: string }) =>
    '/tmp/' + item.workspacePath,
}));

it('previews a PNG without launching anything, then opens only the filtered result on a desktop', async () => {
  const config = { getSessionId: () => '0' } as Config;
  const onClose = vi.fn();
  const { result } = renderHook(() =>
    useArtifactPicker({ config, height: 24, onClose }, 80),
  );
  const press = async (name: string, sequence = '') =>
    act(async () => {
      result.current.handleKey({
        name,
        sequence,
        ctrl: false,
        meta: false,
        shift: false,
        paste: false,
      });
    });
  await waitFor(() => expect(result.current.rows).toHaveLength(2));
  await press('space', ' ');
  expect(result.current.preview).toBe('/tmp/one.png');
  await press('escape');
  await press('down');
  expect(result.current.details).toBe('two.mp4');
  await press('up');
  await press('/', '/');
  await press('t', 't');
  expect(result.current.rows).toHaveLength(1);
  expect(result.current.details).toBe('two.mp4');
  vi.mocked(isLocalPathOpenAvailable).mockReturnValueOnce(false);
  await press('return');
  expect(result.current.error).toBeTruthy();
  expect(onClose).not.toHaveBeenCalled();
  expect(openPathLocally).not.toHaveBeenCalled();
  await press('return');
  expect(openPathLocally).toHaveBeenCalledExactlyOnceWith('/tmp/two.mp4');
  expect(onClose).toHaveBeenCalledOnce();
});
