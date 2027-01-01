/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { lazy, useState } from 'react';
import { PageBoundary } from '../PageBoundary';
import type { Block, ReportTarget } from './session-report';

const Editor = lazy(() => import('./SessionReport'));

export function useSessionReport(
  target: (ReportTarget & { cwd: string }) | undefined,
  paused = false,
  hidden = false,
) {
  const [request, setRequest] = useState<{
    owner: ReportTarget & { cwd: string };
    blocks: Block[];
  }>();
  const owner = request?.owner;
  // Transcript reloads replace the session client without changing the report owner.
  const current =
    owner &&
    owner.api === target?.api &&
    owner.sessionId === target.sessionId &&
    owner.cwd === target.cwd &&
    owner.isCurrent();
  if (request && !current) setRequest(undefined);
  const open =
    target && !paused && !hidden
      ? (blocks: Block[] = []) => {
          if (target.isCurrent())
            setRequest((prev) => prev ?? { owner: target, blocks });
        }
      : undefined;
  return {
    open,
    openFromHeader: open ? () => open() : undefined,
    editor:
      current && request ? (
        <PageBoundary onBack={() => setRequest(undefined)}>
          <Editor
            target={owner}
            paused={paused || hidden}
            hidden={hidden}
            additions={request.blocks}
            close={() => setRequest(undefined)}
          />
        </PageBoundary>
      ) : null,
  };
}
