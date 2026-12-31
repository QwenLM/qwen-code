/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
  ManagedSessionModels,
} from './managed-agent-provider';
import { useManagedModelChange } from './use-managed-model-change';

const baseSummary: ManagedAgentSessionSummary = {
  sessionId: 's1',
  title: 'Task',
  createdAt: 1,
  updatedAt: 1,
  admittedAt: 1,
  phase: 'completed',
  runtimeReady: true,
  runtimeState: 'ready',
  workspace: { workspaceId: 'workspace', cwdRelative: '.' },
  capabilities: { canSend: true, canCancel: false, modelChange: true },
};

const catalogOptions: ManagedSessionModels = {
  supported: true,
  reasoningEffortSupported: true,
  modelSelection: { modelId: 'A', revision: 1, reasoningEffort: 'none' },
  models: [
    {
      modelId: 'A',
      label: 'Model A',
      reasoningEfforts: ['low', 'medium', 'high'],
      reasoning: {
        canDisable: true,
        toggleOnly: false,
        defaultEffort: 'medium',
      },
    },
    {
      modelId: 'B',
      label: 'Model B',
      reasoning: { canDisable: true, toggleOnly: true },
    },
    {
      modelId: 'C',
      label: 'Model C',
      reasoningEfforts: ['low', 'medium', 'high'],
      reasoning: {
        canDisable: false,
        toggleOnly: false,
        defaultEffort: 'high',
      },
    },
    {
      modelId: 'D',
      label: 'Model D',
    },
  ],
};

describe('useManagedModelChange reasoning effort', () => {
  let root: Root;
  let current: ReturnType<typeof useManagedModelChange>;
  let provider: ManagedAgentProvider;
  let refresh: ReturnType<typeof vi.fn>;

  function Probe({
    session = baseSummary,
  }: {
    session?: ManagedAgentSessionSummary;
  }) {
    current = useManagedModelChange(
      provider,
      'client',
      session.sessionId,
      session,
      refresh,
      true,
    );
    return null;
  }

  async function render(session = baseSummary) {
    await act(async () => {
      root.render(<Probe session={session} />);
    });
  }

  beforeEach(() => {
    sessionStorage.clear();
    root = createRoot(document.createElement('div'));
    provider = {
      storageKey: 'tenant:actor',
      modelChange: {
        queryOptions: vi.fn().mockResolvedValue(catalogOptions),
        submit: vi.fn(),
      },
    } as unknown as ManagedAgentProvider;
    refresh = vi.fn().mockResolvedValue(baseSummary);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.restoreAllMocks();
  });

  it('preserves reasoningEffort "none" when switching to another model that can disable thinking', async () => {
    vi.mocked(provider.modelChange!.submit).mockResolvedValue({
      sessionId: 's1',
      modelSelection: { modelId: 'B', revision: 2, reasoningEffort: 'none' },
      replayed: false,
    });
    await render();
    let ok = false;
    await act(async () => {
      ok = await current.submit('B');
    });
    expect(ok).toBe(true);
    expect(provider.modelChange!.submit).toHaveBeenCalledWith(
      's1',
      { modelId: 'B', expectedRevision: 1, reasoningEffort: 'none' },
      expect.anything(),
    );
    expect(current.selection).toEqual({
      modelId: 'B',
      revision: 2,
      reasoningEffort: 'none',
    });
  });

  it('preserves a compatible tier when switching between tiered models and drops it for toggle-only models', async () => {
    vi.mocked(provider.modelChange!.queryOptions).mockResolvedValue({
      ...catalogOptions,
      modelSelection: { modelId: 'A', revision: 1, reasoningEffort: 'high' },
    });
    vi.mocked(provider.modelChange!.submit)
      .mockResolvedValueOnce({
        sessionId: 's1',
        modelSelection: { modelId: 'C', revision: 2, reasoningEffort: 'high' },
        replayed: false,
      })
      .mockResolvedValueOnce({
        sessionId: 's1',
        modelSelection: { modelId: 'B', revision: 3 },
        replayed: false,
      });
    await render();
    await act(async () => {
      expect(await current.submit('C')).toBe(true);
    });
    expect(provider.modelChange!.submit).toHaveBeenNthCalledWith(
      1,
      's1',
      { modelId: 'C', expectedRevision: 1, reasoningEffort: 'high' },
      expect.anything(),
    );
    await act(async () => {
      expect(await current.submit('B')).toBe(true);
    });
    expect(provider.modelChange!.submit).toHaveBeenNthCalledWith(
      2,
      's1',
      { modelId: 'B', expectedRevision: 2 },
      expect.anything(),
    );
  });

  it('drops "none" when switching to a mandatory-thinking or plain model', async () => {
    vi.mocked(provider.modelChange!.submit)
      .mockResolvedValueOnce({
        sessionId: 's1',
        modelSelection: { modelId: 'C', revision: 2 },
        replayed: false,
      })
      .mockResolvedValueOnce({
        sessionId: 's1',
        modelSelection: { modelId: 'D', revision: 3 },
        replayed: false,
      });
    await render();
    await act(async () => {
      expect(await current.submit('C')).toBe(true);
    });
    expect(provider.modelChange!.submit).toHaveBeenNthCalledWith(
      1,
      's1',
      { modelId: 'C', expectedRevision: 1 },
      expect.anything(),
    );
    await act(async () => {
      expect(await current.submit('D')).toBe(true);
    });
    expect(provider.modelChange!.submit).toHaveBeenNthCalledWith(
      2,
      's1',
      { modelId: 'D', expectedRevision: 2 },
      expect.anything(),
    );
  });

  it('changes reasoning effort on the current model and clears "none" on "default"', async () => {
    vi.mocked(provider.modelChange!.submit)
      .mockResolvedValueOnce({
        sessionId: 's1',
        modelSelection: { modelId: 'A', revision: 2, reasoningEffort: 'high' },
        replayed: false,
      })
      .mockResolvedValueOnce({
        sessionId: 's1',
        modelSelection: { modelId: 'A', revision: 3 },
        replayed: false,
      });
    await render();
    // Same model + same effort is an idempotent no-op returning true.
    await act(async () => {
      expect(await current.submitReasoningEffort('none')).toBe(true);
    });
    expect(provider.modelChange!.submit).not.toHaveBeenCalled();

    await act(async () => {
      expect(await current.submitReasoningEffort('high')).toBe(true);
    });
    expect(provider.modelChange!.submit).toHaveBeenNthCalledWith(
      1,
      's1',
      { modelId: 'A', expectedRevision: 1, reasoningEffort: 'high' },
      expect.anything(),
    );

    await act(async () => {
      expect(await current.submitReasoningEffort('default')).toBe(true);
    });
    expect(provider.modelChange!.submit).toHaveBeenNthCalledWith(
      2,
      's1',
      { modelId: 'A', expectedRevision: 2 },
      expect.anything(),
    );
    expect(current.selection).toEqual({ modelId: 'A', revision: 3 });
  });

  it('pins the observed catalog model when changing effort before an explicit model selection', async () => {
    vi.mocked(provider.modelChange!.queryOptions).mockResolvedValue({
      ...catalogOptions,
      modelSelection: { revision: 0 },
    });
    vi.mocked(provider.modelChange!.submit).mockResolvedValue({
      sessionId: 's1',
      modelSelection: { modelId: 'B', revision: 1, reasoningEffort: 'none' },
      replayed: false,
    });
    await render();
    await act(async () => {
      expect(await current.submitReasoningEffort('none', 'B')).toBe(true);
    });
    expect(provider.modelChange!.submit).toHaveBeenCalledWith(
      's1',
      { modelId: 'B', expectedRevision: 0, reasoningEffort: 'none' },
      expect.anything(),
    );
  });

  it('rejects a receipt whose reasoningEffort does not match the requested value', async () => {
    vi.mocked(provider.modelChange!.submit).mockResolvedValue({
      sessionId: 's1',
      modelSelection: { modelId: 'B', revision: 2 },
      replayed: false,
    });
    await render();
    let ok = true;
    await act(async () => {
      ok = await current.submit('B');
    });
    expect(ok).toBe(false);
    expect(current.errorCode).toBe('failed');
    expect(current.selection).toEqual({
      modelId: 'A',
      revision: 1,
      reasoningEffort: 'none',
    });
  });
});
