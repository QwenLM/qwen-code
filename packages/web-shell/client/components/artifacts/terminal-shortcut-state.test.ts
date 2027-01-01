/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import type { ArtifactPanelTab } from './ArtifactPanel';
import { DeferredTerminalExitStore } from './terminal-shortcut-state';

const terminal = (
  id: string,
  extra: Partial<Extract<ArtifactPanelTab, { kind: 'terminal' }>> = {},
): ArtifactPanelTab => ({
  id,
  kind: 'terminal',
  title: id,
  workspaceCwd: '/workspace',
  ...extra,
});

const files: ArtifactPanelTab = {
  id: 'files-1',
  kind: 'files',
  title: 'Files',
  workspaceCwd: '/workspace',
};

it('keeps ended terminal state when only another tab kind stays deferred', () => {
  const store = new DeferredTerminalExitStore();
  const persisted = [terminal('t1'), files];
  store.sync(
    'session-1',
    persisted,
    [terminal('t1', { unavailable: true }), files],
    persisted,
  );
  store.sync('session-1', [files], undefined, persisted);

  expect(store.restore('session-1', terminal('t1'))).toMatchObject({
    unavailable: true,
  });
});

it('drops remembered exits when the terminal tab leaves persisted state', () => {
  const store = new DeferredTerminalExitStore();
  store.sync(
    'session-1',
    [terminal('t1')],
    [terminal('t1', { unavailable: true })],
    [terminal('t1')],
  );
  store.sync('session-1', [], undefined, []);

  expect(store.restore('session-1', terminal('t1'))).toMatchObject({
    unavailable: undefined,
  });
});

it('assigns the current session to restored legacy terminal tabs', () => {
  const store = new DeferredTerminalExitStore();

  expect(
    store.restore('session-1', terminal('legacy'), undefined, 'session-1'),
  ).toMatchObject({ sessionId: 'session-1' });
  expect(
    store.restore(
      'session-1',
      terminal('owned', { sessionId: 'session-2' }),
      undefined,
      'session-1',
    ),
  ).toMatchObject({ sessionId: 'session-2' });
});

it('evicts the oldest session beyond capacity and clears deleted entries', () => {
  const store = new DeferredTerminalExitStore(2);
  const sync = (sessionKey: string) =>
    store.sync(
      sessionKey,
      [terminal('t1')],
      [terminal('t1', { unavailable: true })],
      [terminal('t1')],
    );

  sync('s1');
  sync('s2');
  expect(store.restore('s1', terminal('t1'))).toMatchObject({
    unavailable: true,
  });
  sync('s3');
  expect(store.restore('s1', terminal('t1'))).toMatchObject({
    unavailable: undefined,
  });
  expect(store.restore('s2', terminal('t1'))).toMatchObject({
    unavailable: true,
  });

  store.delete('s2');
  expect(store.restore('s2', terminal('t1'))).toMatchObject({
    unavailable: undefined,
  });
  expect(store.restore('s3', terminal('t1'))).toMatchObject({
    unavailable: true,
  });
});
