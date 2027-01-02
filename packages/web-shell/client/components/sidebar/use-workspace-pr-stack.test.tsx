// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonSessionPrInfo,
  DaemonSessionPrRetargetInfo,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import type { SessionPrRetargetHandlers } from './session-pr-actions';
import { useWorkspacePrStack } from './use-workspace-pr-stack';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function makeInfo(
  defaultBranch: string | undefined,
): DaemonSessionPrRetargetInfo {
  return {
    state: 'open',
    isCrossRepository: false,
    title: 'feat: stacked child PR',
    headRefName: 'feat/child',
    baseRefName: 'feat/parent',
    ...(defaultBranch === undefined ? {} : { defaultBranch }),
    branches: ['main', 'feat/parent', 'release/2'],
    viewerLogin: 'wenshao',
    viewerCanUpdate: true,
  };
}

const parentPr: DaemonSessionPrInfo = {
  number: 101,
  url: 'https://github.com/org/repo/pull/101',
  state: 'merged',
  headRefName: 'feat/parent',
  baseRefName: 'release/2',
};
const childPr: DaemonSessionPrInfo = {
  number: 108,
  url: 'https://github.com/org/repo/pull/108',
  state: 'open',
  headRefName: 'feat/child',
  baseRefName: 'feat/parent',
};
const sessions = [
  {
    sessionId: 'session-101',
    workspaceCwd: '/repo',
    prs: [parentPr],
  },
  {
    sessionId: 'session-108',
    workspaceCwd: '/repo',
    prs: [childPr],
  },
] as DaemonSessionSummary[];

type HookProps = Parameters<typeof useWorkspacePrStack>[0];

let container: HTMLDivElement;
let root: Root;
let current: ReturnType<typeof useWorkspacePrStack> | undefined;

function Harness(props: HookProps) {
  current = useWorkspacePrStack(props);
  return null;
}

function renderHook(props: HookProps) {
  root.render(<Harness {...props} />);
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('useWorkspacePrStack', () => {
  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    current = undefined;
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.clearAllMocks();
  });

  it('keeps a resolved default branch when a later live read fails', async () => {
    const getRetargetInfo = vi
      .fn()
      .mockResolvedValueOnce(makeInfo('main'))
      .mockRejectedValueOnce(new Error('offline'));
    const actions = {
      getRetargetInfo,
      retarget: vi.fn(),
    } as unknown as SessionPrRetargetHandlers;
    const props: HookProps = {
      workspaceCwd: '/repo',
      sessions,
      pr: childPr,
      retargetSupported: true,
      mergeDialogOpen: false,
      retargetDialogOpen: false,
      actions,
    };
    await act(async () => renderHook(props));
    await flush();
    expect(getRetargetInfo).toHaveBeenCalledTimes(1);
    expect(current?.stackContext?.needsRetargetAfterUpstreamMerge).toBe(true);
    expect(current?.stackContext?.recommendedBaseBranch).toBe('release/2');

    await act(async () => {
      await expect(
        current!.retargetActions.getRetargetInfo(childPr),
      ).rejects.toThrow('offline');
    });
    expect(current?.stackContext?.needsRetargetAfterUpstreamMerge).toBe(true);
    expect(current?.stackContext?.recommendedBaseBranch).toBe('release/2');

    await act(async () => renderHook({ ...props, mergeDialogOpen: true }));
    await flush();
    expect(getRetargetInfo).toHaveBeenCalledTimes(2);
    expect(current?.stackContext?.needsRetargetAfterUpstreamMerge).toBe(true);
  });

  it('keeps a resolved default when a later successful read has none', async () => {
    const getRetargetInfo = vi
      .fn()
      .mockResolvedValueOnce(makeInfo('main'))
      .mockResolvedValueOnce(makeInfo(undefined));
    const actions = {
      getRetargetInfo,
      retarget: vi.fn(),
    } as unknown as SessionPrRetargetHandlers;
    const props: HookProps = {
      workspaceCwd: '/repo',
      sessions,
      pr: childPr,
      retargetSupported: true,
      mergeDialogOpen: false,
      retargetDialogOpen: false,
      actions,
    };
    await act(async () => renderHook(props));
    await flush();
    expect(current?.stackContext?.needsRetargetAfterUpstreamMerge).toBe(true);

    await act(async () => {
      await current!.retargetActions.getRetargetInfo(childPr);
    });
    await flush();
    expect(current?.stackContext?.needsRetargetAfterUpstreamMerge).toBe(true);
    expect(current?.stackContext?.recommendedBaseBranch).toBe('release/2');
  });

  it('refetches after leaving and returning to the same PR', async () => {
    const getRetargetInfo = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(makeInfo('main'));
    const actions = {
      getRetargetInfo,
      retarget: vi.fn(),
    } as unknown as SessionPrRetargetHandlers;
    const props: HookProps = {
      workspaceCwd: '/repo',
      sessions,
      pr: childPr,
      retargetSupported: true,
      mergeDialogOpen: false,
      retargetDialogOpen: false,
      actions,
    };
    await act(async () => renderHook(props));
    await flush();
    expect(getRetargetInfo).toHaveBeenCalledTimes(1);

    await act(async () => renderHook({ ...props, pr: null }));
    await flush();
    await act(async () => renderHook(props));
    await flush();
    expect(getRetargetInfo).toHaveBeenCalledTimes(2);
    expect(current?.stackContext?.needsRetargetAfterUpstreamMerge).toBe(true);
  });

  it('ignores a superseded same-key request that settles last', async () => {
    const first = Promise.withResolvers<DaemonSessionPrRetargetInfo>();
    const second = Promise.withResolvers<DaemonSessionPrRetargetInfo>();
    const getRetargetInfo = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const actions = {
      getRetargetInfo,
      retarget: vi.fn(),
    } as unknown as SessionPrRetargetHandlers;
    const props: HookProps = {
      workspaceCwd: '/repo',
      sessions,
      pr: childPr,
      retargetSupported: true,
      mergeDialogOpen: false,
      retargetDialogOpen: false,
      actions,
    };
    await act(async () => renderHook(props));
    await flush();
    expect(getRetargetInfo).toHaveBeenCalledTimes(1);

    let liveRead: Promise<DaemonSessionPrRetargetInfo> | undefined;
    await act(async () => {
      liveRead = current!.retargetActions.getRetargetInfo(childPr);
    });
    expect(getRetargetInfo).toHaveBeenCalledTimes(2);
    await act(async () => {
      first.resolve(makeInfo('main'));
      await Promise.resolve();
    });
    await flush();
    expect(current?.stackContext?.needsRetargetAfterUpstreamMerge).not.toBe(
      true,
    );
    await act(async () => {
      second.resolve(makeInfo(undefined));
      await liveRead;
    });
    await flush();
    expect(current?.stackContext?.needsRetargetAfterUpstreamMerge).toBe(false);
    expect(getRetargetInfo).toHaveBeenCalledTimes(2);
  });
});
