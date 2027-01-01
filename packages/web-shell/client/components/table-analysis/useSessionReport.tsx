/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { lazy, useRef, useState } from 'react';
import { PageBoundary } from '../PageBoundary';
import type { Block, PublishedReport, ReportTarget } from './session-report';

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
  const [publications, setPublications] = useState<
    Record<string, PublishedReport[]>
  >({});
  const apiIds = useRef(new WeakMap<object, number>());
  const nextApiId = useRef(1);
  const apiKey = (api: object) => {
    let id = apiIds.current.get(api);
    if (id === undefined) {
      id = nextApiId.current++;
      apiIds.current.set(api, id);
    }
    return id;
  };
  const owner = request?.owner;
  const ownerKey = owner
    ? `${apiKey(owner.api)}\0${owner.sessionId}\0${owner.cwd}`
    : undefined;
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
            target={{ ...owner, publishEnabled: target.publishEnabled }}
            paused={paused || hidden}
            hidden={hidden}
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
        </PageBoundary>
      ) : null,
  };
}
