/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { lazy, Suspense, useState } from 'react';
import type { Block, PublishedReport, ReportTarget } from './session-report';

const Editor = lazy(() => import('./SessionReport'));

export function useSessionReport(
  target: (ReportTarget & { cwd: string }) | undefined,
  paused = false,
  dismissAnalysis?: () => void,
) {
  const [request, setRequest] = useState<{
    owner: ReportTarget & { cwd: string };
    blocks: Block[];
  }>();
  const [publications, setPublications] = useState<
    Record<string, PublishedReport[]>
  >({});
  const owner = request?.owner;
  const ownerKey = owner ? `${owner.sessionId}\0${owner.cwd}` : undefined;
  const current =
    owner &&
    owner.api === target?.api &&
    owner.sessionId === target.sessionId &&
    owner.cwd === target.cwd &&
    owner.isCurrent();
  if (request && !current) setRequest(undefined);
  const open =
    target && !paused
      ? (blocks: Block[] = []) => {
          if (target.isCurrent()) setRequest({ owner: target, blocks });
        }
      : undefined;
  return {
    open,
    openFromHeader: open
      ? () => {
          dismissAnalysis?.();
          open();
        }
      : undefined,
    editor:
      current && request ? (
        <Suspense fallback={null}>
          <Editor
            target={{ ...owner, publishEnabled: target.publishEnabled }}
            paused={paused}
            additions={request.blocks}
            publications={ownerKey ? publications[ownerKey] : undefined}
            onPublished={(publication) => {
              if (!ownerKey) return;
              setPublications((previous) => ({
                ...previous,
                [ownerKey]: [...(previous[ownerKey] ?? []), publication],
              }));
            }}
            close={() => setRequest(undefined)}
          />
        </Suspense>
      ) : null,
  };
}
