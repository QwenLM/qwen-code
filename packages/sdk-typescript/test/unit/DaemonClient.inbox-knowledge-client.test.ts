/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterAll, afterEach, expect, expectTypeOf, it, vi } from 'vitest';
import {
  createInboxLearningClient,
  DaemonClient,
  type DaemonInboxKnowledgeDraft,
  type DaemonInboxKnowledgePreviewRequest,
  type DaemonInboxKnowledgePreviewResponse,
} from '../../src/daemon/index.js';

const scope = {
  workspaceId: 'ws:1',
  eventKind: 'pr_attention',
  prSignal: 'failingCi',
  source: 'user_correction',
} as const;
const request = { ...scope, text: '维护用 Flash' };
const draft: DaemonInboxKnowledgeDraft = {
  ...scope,
  status: 'draft',
  untrusted: true,
  grantsAuthority: false,
  supportCount: 0,
  evidenceFingerprints: [],
  fingerprint: 'a'.repeat(64),
  routine: 'maintenance',
  preference: 'flash',
  reviewReason: null,
  confidence: 'explicit',
};
const baseUrl = 'https://daemon.invalid/prefix';
const fetch = vi.fn<typeof globalThis.fetch>();
const client = new DaemonClient({ baseUrl, token: 'test', fetch });
const { previewInboxKnowledge: preview } = createInboxLearningClient(client);
afterAll(() => client.dispose());
afterEach(() => {
  fetch.mockReset();
});

it('posts only to preview and binds drafts to the original request', async () => {
  expectTypeOf(preview).toEqualTypeOf<
    (
      request: DaemonInboxKnowledgePreviewRequest,
      signal?: AbortSignal,
    ) => Promise<DaemonInboxKnowledgePreviewResponse>
  >();
  const input = { ...request, workspaceId: scope.workspaceId as string };
  fetch.mockResolvedValueOnce(Response.json({ drafts: [draft] }));
  const result = preview(input);
  input.workspaceId = 'other';
  await expect(result).resolves.toEqual({ drafts: [draft] });
  expect(fetch).toHaveBeenCalledTimes(1);
  const [url, init] = fetch.mock.calls[0]!;
  expect(String(url)).toBe(
    `${baseUrl}/daemon/inbox/agent/manage/knowledge/preview`,
  );
  expect(init?.method).toBe('POST');
  expect(JSON.parse(String(init?.body))).toEqual(request);
  expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer test');
});

it('allows empty, ambiguous, and distinct routine results at the limits', async () => {
  const input = {
    workspaceId: 'w'.repeat(128),
    source: 'user_preference',
    eventKind: 'turn_completed',
  } as const;
  const review = {
    ...draft,
    ...input,
    prSignal: undefined,
    preference: null,
    confidence: 'low',
  };
  const ambiguous = { ...review, routine: null, reviewReason: 'ambiguous' };
  const conflict = { ...review, reviewReason: 'conflict' };
  const explicit = {
    ...draft,
    ...input,
    prSignal: undefined,
    routine: 'development',
    preference: 'high_capability',
    fingerprint: 'b'.repeat(64),
  };
  for (const [text, drafts] of [
    [';', []],
    ['?'.repeat(4096), [ambiguous]],
    ['开发用高能力模型，维护用 Flash，维护用低成本模型', [explicit, conflict]],
  ] as const) {
    fetch.mockResolvedValueOnce(Response.json({ drafts }));
    await expect(preview({ ...input, text })).resolves.toEqual({ drafts });
  }
});

it('rejects invalid requests without sending or echoing text', async () => {
  for (const patch of [
    { workspaceId: '' },
    { workspaceId: '../ws' },
    { workspaceId: 'w'.repeat(129) },
    { text: ' \t' },
    { text: 'x'.repeat(4096) + ' ' },
    { text: 1 },
    { eventKind: 'turn_completed' },
    { eventKind: 'other', prSignal: undefined },
    { prSignal: 'other' },
    { source: 'episode' },
    { evidence: [] },
  ]) {
    await expect(
      preview({ ...request, ...patch } as DaemonInboxKnowledgePreviewRequest),
    ).rejects.toThrow(/^Invalid Inbox knowledge preview request$/);
  }
  expect(fetch).not.toHaveBeenCalled();
});

it('rejects a whole response on any invalid draft or extra field', async () => {
  for (const patch of [
    { workspaceId: 'other' },
    { eventKind: 'daemon_issue' },
    { prSignal: undefined },
    { prSignal: 'behind' },
    { source: 'user_preference' },
    { status: 'active' },
    { grantsAuthority: true },
    { untrusted: false },
    { untrusted: undefined },
    { supportCount: 1 },
    { evidenceFingerprints: ['b'.repeat(64)] },
    { fingerprint: 'xyz' },
    { routine: 'other' },
    { preference: null },
    { preference: 'other' },
    { reviewReason: 'conflict' },
    { confidence: 'low' },
    { text: request.text },
  ]) {
    fetch.mockResolvedValueOnce(
      Response.json({ drafts: [{ ...draft, ...patch }] }),
    );
    await expect(preview(request)).rejects.toThrow(
      /^Invalid Inbox knowledge preview response$/,
    );
  }
  for (const value of [
    { drafts: [draft, draft] },
    { drafts: [], text: request.text },
    { drafts: null },
    { kind: 'answer' },
  ]) {
    fetch.mockResolvedValueOnce(Response.json(value));
    await expect(preview(request)).rejects.toThrow(
      /Invalid Inbox knowledge preview response/,
    );
  }
});

it.each([404, 405, 403])('does not fall back on HTTP %i', async (status) => {
  fetch.mockResolvedValueOnce(Response.json({}, { status }));
  await expect(preview(request)).rejects.toMatchObject({ status });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('cancels an in-flight preview without retry', async () => {
  const controller = new AbortController();
  fetch.mockImplementationOnce(
    (_url, init) =>
      new Promise((_resolve, reject) => {
        init!.signal!.addEventListener('abort', () =>
          reject(init!.signal!.reason),
        );
        controller.abort();
      }),
  );
  await expect(preview(request, controller.signal)).rejects.toMatchObject({
    name: 'AbortError',
  });
  expect(fetch).toHaveBeenCalledTimes(1);
});
