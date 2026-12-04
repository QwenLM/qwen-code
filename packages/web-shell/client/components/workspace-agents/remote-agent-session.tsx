/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState } from 'react';
import {
  createDaemonTranscriptState,
  normalizeDaemonEvent,
  reduceDaemonTranscriptEvents,
  type DaemonSessionTranscriptPage,
  type DaemonTextTranscriptBlock,
  type SessionAgentRunFrame,
} from '@qwen-code/sdk/daemon';
import { getDaemonToken } from '../../config/daemon';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import {
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
} from '../ui/drawer';

export type RemoteAgentRun = SessionAgentRunFrame & {
  remoteSession: NonNullable<SessionAgentRunFrame['remoteSession']>;
};

export function RemoteAgentSession({
  run,
  origins,
  onClose,
}: {
  run: RemoteAgentRun;
  origins: readonly string[];
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [choice, setChoice] = useState<string>();
  const origin = choice
    ? origins.find((candidate) => candidate === choice)
    : origins.length === 1
      ? origins[0]
      : undefined;
  const [refresh, setRefresh] = useState(0);
  const [result, setResult] = useState<{
    origin: string;
    refresh: number;
    messages?: DaemonTextTranscriptBlock[];
  }>();

  useEffect(() => {
    if (!origin) return;
    const controller = new AbortController();
    let timer: number | undefined;
    const { workspaceId, workspaceGeneration, nativeSessionId } =
      run.remoteSession;
    const url = new URL(
      `/workspaces/${encodeURIComponent(workspaceId)}/session/${encodeURIComponent(nativeSessionId)}/agent-transcript`,
      origin,
    );
    url.search = new URLSearchParams({
      workspaceGeneration,
      sourceSessionId: run.sessionId,
      agentId: run.author.agentId,
      runId: run.runId,
    }).toString();
    const read = async () => {
      try {
        const token = getDaemonToken(origin);
        const response = await fetch(url, {
          credentials: 'omit',
          redirect: 'error',
          headers: token ? { Authorization: `Bearer ${token}` } : {},
          signal: AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(10_000),
          ]),
        });
        if (!response.ok) throw new Error('Transcript unavailable');
        const page: DaemonSessionTranscriptPage = await response.json();
        if (page.sessionId !== nativeSessionId) {
          throw new Error('Unexpected session');
        }
        const { blocks } = reduceDaemonTranscriptEvents(
          createDaemonTranscriptState(),
          page.events.flatMap((event) => normalizeDaemonEvent(event)),
        );
        if (controller.signal.aborted) return;
        setResult({
          origin,
          refresh,
          messages: blocks.filter(
            (block): block is DaemonTextTranscriptBlock =>
              (block.kind === 'user' || block.kind === 'assistant') &&
              Boolean(block.text),
          ),
        });
        timer = window.setTimeout(() => void read(), 5_000);
      } catch {
        if (!controller.signal.aborted) setResult({ origin, refresh });
      }
    };
    void read();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [origin, run, refresh]);

  const current =
    result && result.origin === origin && result.refresh === refresh
      ? result
      : undefined;
  return (
    <Drawer
      open
      direction="right"
      modal={false}
      autoFocus={false}
      onOpenChange={(open) => !open && onClose()}
    >
      <DrawerContent className="sm:max-w-lg">
        <DrawerHeader>
          <DrawerTitle>{run.author.name}</DrawerTitle>
          <DrawerDescription>
            {t('collab.remote.recentMessages')}
          </DrawerDescription>
          <div className="flex gap-2">
            {origin && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => setRefresh((value) => value + 1)}
              >
                {t('common.refresh')}
              </Button>
            )}
            <DrawerClose asChild>
              <Button size="sm" variant="outline">
                {t('common.close')}
              </Button>
            </DrawerClose>
          </div>
        </DrawerHeader>
        <div className="min-h-0 overflow-auto px-4 pb-4" aria-live="polite">
          {!origin &&
            (origins.length === 0 || choice) &&
            t('collab.remote.unavailable')}
          {origins.length > 1 && (
            <div className="flex flex-wrap gap-2">
              {origins.map((candidate) => (
                <Button
                  key={candidate}
                  variant="outline"
                  aria-pressed={origin === candidate}
                  onClick={() => setChoice(candidate)}
                >
                  {new URL(candidate).host}
                </Button>
              ))}
            </div>
          )}
          {origin && !current && t('common.loading')}
          {current && !current.messages && t('collab.remote.unavailable')}
          {current?.messages?.length === 0 && t('collab.remote.empty')}
          {current?.messages?.map((message) => (
            <p
              key={message.id}
              className={`my-3 whitespace-pre-wrap break-words rounded-md p-2${message.kind === 'user' ? ' bg-muted' : ''}`}
            >
              {message.text}
            </p>
          ))}
        </div>
      </DrawerContent>
    </Drawer>
  );
}
