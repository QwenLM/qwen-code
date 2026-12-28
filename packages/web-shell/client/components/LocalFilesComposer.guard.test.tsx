/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonInputAnnotation } from '@qwen-code/sdk/daemon';
import { useLocalFileReferenceGuard } from './LocalFilesComposer';

function localAnnotation(grantId: string): DaemonInputAnnotation {
  return {
    type: 'reference',
    start: 0,
    end: 24,
    text: '@local-files/README.md',
    reference: {
      id: 'file:README.md',
      kind: 'file',
      value: 'README.md',
      metadata: { localFile: { source: 'local-device', grantId } },
    },
  } as unknown as DaemonInputAnnotation;
}

describe('useLocalFileReferenceGuard', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
    root = undefined;
    container = undefined;
  });

  it('blocks stale local references with the supplied translator', () => {
    const pushToast = vi.fn();
    const translate = vi.fn((key: string) => `translated:${key}`);
    let guard!: ReturnType<typeof useLocalFileReferenceGuard>;
    function Harness() {
      guard = useLocalFileReferenceGuard(pushToast, translate);
      return null;
    }
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => root!.render(<Harness />));

    act(() => {
      guard.grantRef.current = 'grant-a';
    });
    expect(guard.refuseStale([localAnnotation('grant-a')])).toBe(false);
    expect(guard.refuseStale(undefined)).toBe(false);
    expect(pushToast).not.toHaveBeenCalled();

    expect(guard.refuseStale([localAnnotation('grant-b')])).toBe(true);
    expect(translate).toHaveBeenCalledWith('localFiles.staleReference');
    expect(pushToast).toHaveBeenCalledWith(
      'warning',
      'translated:localFiles.staleReference',
    );

    pushToast.mockClear();
    act(() => {
      guard.grantRef.current = undefined;
    });
    expect(guard.refuseStale([localAnnotation('grant-a')])).toBe(true);
    expect(pushToast).toHaveBeenCalledOnce();
  });
});
