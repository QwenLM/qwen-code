/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { prCommand } from './pr-command.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';

const mocks = vi.hoisted(() => ({
  readSessionPrsDetailed: vi.fn(),
  removeSessionPr: vi.fn(),
  setSessionPrDependency: vi.fn(),
  upsertSessionPrs: vi.fn(),
  isValidSessionPrUrl: vi.fn(),
  fetchPullRequestByReference: vi.fn(),
}));

vi.mock('@qwen-code/qwen-code-core/services/session-pr-service.js', () => ({
  readSessionPrsDetailed: mocks.readSessionPrsDetailed,
  removeSessionPr: mocks.removeSessionPr,
  setSessionPrDependency: mocks.setSessionPrDependency,
  upsertSessionPrs: mocks.upsertSessionPrs,
  isValidSessionPrUrl: mocks.isValidSessionPrUrl,
}));

// Keep the producer's own pullRequestViewUrl rather than a hand-copy that
// could drift from it; only the gh round trip is mocked.
vi.mock(
  '@qwen-code/qwen-code-core/utils/github-prs.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/utils/github-prs.js')
      >();
    return {
      ...actual,
      fetchPullRequestByReference: mocks.fetchPullRequestByReference,
    };
  },
);

const SESSION_ID = 'sess-pr-1';
const PR_PATH = `/tmp/chats/${SESSION_ID}.active.pr.json`;
const ARCHIVED_PR_PATH = `/tmp/chats/${SESSION_ID}.archived.pr.json`;

function createContext() {
  const sessionService = {
    // Echo the id so a regression deriving the path from another session
    // is visible to the toHaveBeenCalledWith assertions.
    getPrSessionPathForArchiveState: vi
      .fn()
      .mockImplementation(
        (id: string, state: string) => `/tmp/chats/${id}.${state}.pr.json`,
      ),
    getSessionLocation: vi.fn().mockResolvedValue('active'),
    emitSessionPrBound: vi.fn(),
  };
  const context = createMockCommandContext({
    services: {
      config: {
        getSessionService: vi.fn().mockReturnValue(sessionService),
        getSessionId: vi.fn().mockReturnValue(SESSION_ID),
        getTargetDir: vi.fn().mockReturnValue('/repo'),
      },
    },
  });
  return { context, sessionService };
}

const RESOLVED = {
  number: 16865,
  url: 'https://github.com/QwenLM/qwen-code/pull/16865',
  state: 'open' as const,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.readSessionPrsDetailed.mockResolvedValue({ status: 'absent' });
  mocks.removeSessionPr.mockResolvedValue({
    status: 'ok',
    prs: [],
    removed: true,
    removedPr: { ...RESOLVED, createdAt: '2026-11-11T00:00:00.000Z' },
  });
  mocks.upsertSessionPrs.mockImplementation(
    async (
      _path: string,
      candidates: Array<{ number: number; url: string }>,
    ) => ({
      prs: candidates.map((candidate) => ({
        ...candidate,
        createdAt: '2026-11-11T00:00:00.000Z',
      })),
      added: candidates.map((candidate) => candidate.number),
      alreadyBound: [],
      unresolved: [],
    }),
  );
  mocks.isValidSessionPrUrl.mockImplementation((url: string) =>
    /^https?:\/\//i.test(url),
  );
  mocks.fetchPullRequestByReference.mockResolvedValue({
    status: 'pr',
    ...RESOLVED,
  });
});

describe('prCommand', () => {
  it('declares all execution modes', () => {
    expect(prCommand.supportedModes).toEqual([
      'interactive',
      'non_interactive',
      'acp',
    ]);
  });

  it('advertises an optional argument since bare /pr lists bindings', () => {
    // The hint feeds ACP available_commands, the OpenTUI suggestion line and
    // terminal command metadata; square brackets mark the argument optional
    // (bare /pr lists). Reverting to the required <number | url> reds this.
    expect(prCommand.argumentHint).toBe(
      '[number | url | ~number | unbind <number | url> | depends <delivery-url> (<upstream-url> [--if-empty] | clear)]',
    );
  });

  it('returns error when config is not loaded', async () => {
    const context = createMockCommandContext({ services: { config: null } });
    const result = await prCommand.action?.(context, '16865');
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: expect.stringContaining('Config'),
    });
  });

  it('lists nothing and shows usage when no argument and no bindings', async () => {
    const { context } = createContext();
    const result = await prCommand.action?.(context, '');
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: expect.stringContaining('No PRs bound to this session.'),
    });
    expect((result as { content: string }).content).toContain('/pr');
    expect(mocks.upsertSessionPrs).not.toHaveBeenCalled();
    // Pin the read path: an active session must read the active sidecar, not
    // the archived one (the mock otherwise answers any path identically).
    expect(mocks.readSessionPrsDetailed).toHaveBeenCalledWith(PR_PATH);
  });

  it('lists bound PRs when no argument', async () => {
    const upstreamUrl = 'https://github.com/o/r/pull/3';
    mocks.readSessionPrsDetailed.mockResolvedValue({
      status: 'ok',
      prs: [
        {
          ...RESOLVED,
          createdAt: 'x',
          dependsOnPrs: [{ number: 3, url: upstreamUrl }],
        },
        {
          number: 42,
          url: 'https://github.com/o/r/pull/42',
          state: 'merged',
          createdAt: 'y',
        },
      ],
    });
    const { context } = createContext();
    const result = await prCommand.action?.(context, '  ');
    const content = (result as { content: string }).content;
    expect(content).toContain(`#16865 (open) ${RESOLVED.url} → ${upstreamUrl}`);
    expect(content).toContain('#42 (merged)');
    expect(mocks.readSessionPrsDetailed).toHaveBeenCalledWith(PR_PATH);
  });

  it('edits an archived dependency without resolving or rebinding a PR', async () => {
    const { context, sessionService } = createContext();
    sessionService.getSessionLocation.mockResolvedValue('archived');
    mocks.setSessionPrDependency.mockResolvedValue({
      status: 'ok',
      pr: { ...RESOLVED, createdAt: 'z' },
    });
    const result = await prCommand.action?.(
      context,
      `depends ${RESOLVED.url} clear`,
    );
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: `PR dependency cleared: ${RESOLVED.url}`,
    });
    expect(mocks.setSessionPrDependency).toHaveBeenCalledWith(
      ARCHIVED_PR_PATH,
      RESOLVED.url,
      null,
    );
    expect(sessionService.emitSessionPrBound).toHaveBeenCalledWith(SESSION_ID, {
      number: RESOLVED.number,
      url: RESOLVED.url,
    });
    expect(mocks.fetchPullRequestByReference).not.toHaveBeenCalled();
    expect(mocks.upsertSessionPrs).not.toHaveBeenCalled();
  });

  it('canonicalizes depends tokens and renders the set confirmation', async () => {
    const upstreamUrl = 'https://github.com/o/r/pull/3';
    mocks.setSessionPrDependency.mockResolvedValue({
      status: 'ok',
      pr: {
        ...RESOLVED,
        createdAt: 'z',
        dependsOnPrs: [{ number: 3, url: upstreamUrl }],
      },
    });
    const { context } = createContext();
    const result = await prCommand.action?.(
      context,
      `depends ${RESOLVED.url}/files ${upstreamUrl}/files`,
    );
    expect(mocks.setSessionPrDependency).toHaveBeenCalledWith(
      PR_PATH,
      RESOLVED.url,
      upstreamUrl,
    );
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: `PR dependency set: ${RESOLVED.url} → ${upstreamUrl}`,
    });

    mocks.setSessionPrDependency.mockClear();
    const suffixed = await prCommand.action?.(
      context,
      `depends ${RESOLVED.url}.diff ${upstreamUrl}.patch`,
    );
    expect(mocks.setSessionPrDependency).toHaveBeenCalledWith(
      PR_PATH,
      RESOLVED.url,
      upstreamUrl,
    );
    expect(suffixed).toEqual(result);
  });

  it('guards archived edits and skips notification for unchanged dependencies', async () => {
    const { context, sessionService } = createContext();
    sessionService.getSessionLocation.mockResolvedValue('archived');
    const upstream = { number: 3, url: 'https://github.com/o/r/pull/3' };
    mocks.setSessionPrDependency.mockResolvedValueOnce({
      status: 'ok',
      unchanged: true,
      pr: { ...RESOLVED, dependsOnPrs: [upstream] },
    });
    const result = await prCommand.action?.(
      context,
      `depends ${RESOLVED.url}/files ${upstream.url}.patch --if-empty`,
    );
    expect(result).toMatchObject({ messageType: 'info' });
    expect(mocks.setSessionPrDependency).toHaveBeenCalledWith(
      ARCHIVED_PR_PATH,
      RESOLVED.url,
      upstream.url,
      { ifEmpty: true },
    );
    expect(sessionService.emitSessionPrBound).not.toHaveBeenCalled();
  });

  it('emits a bound event for a successful guarded dependency write', async () => {
    const { context, sessionService } = createContext();
    const upstream = { number: 3, url: 'https://github.com/o/r/pull/3' };
    mocks.setSessionPrDependency.mockResolvedValueOnce({
      status: 'ok',
      pr: { ...RESOLVED, dependsOnPrs: [upstream] },
    });
    const result = await prCommand.action?.(
      context,
      `depends ${RESOLVED.url} ${upstream.url} --if-empty`,
    );
    expect(result).toMatchObject({ messageType: 'info' });
    expect(mocks.setSessionPrDependency).toHaveBeenCalledWith(
      PR_PATH,
      RESOLVED.url,
      upstream.url,
      { ifEmpty: true },
    );
    expect(sessionService.emitSessionPrBound).toHaveBeenCalledWith(SESSION_ID, {
      number: RESOLVED.number,
      url: RESOLVED.url,
    });
  });

  it('asks for a refresh on conflict without retrying unguarded', async () => {
    const { context, sessionService } = createContext();
    mocks.setSessionPrDependency.mockResolvedValueOnce({ status: 'conflict' });
    const result = await prCommand.action?.(
      context,
      `depends ${RESOLVED.url} https://github.com/o/r/pull/3 --if-empty`,
    );
    expect(result).toMatchObject({
      messageType: 'error',
      content: expect.stringContaining('Refresh with /pr'),
    });
    expect(mocks.setSessionPrDependency).toHaveBeenCalledTimes(1);
    expect(sessionService.emitSessionPrBound).not.toHaveBeenCalled();
  });

  it.each([
    'clear --if-empty',
    '--if-empty https://github.com/o/r/pull/3',
    'https://github.com/o/r/pull/3 --unknown',
    'https://github.com/o/r/pull/3 --if-empty --if-empty',
    'https://github.com/o/r/pull/3 --if-empty extra',
  ])('rejects invalid depends arguments: %s', async (args) => {
    const { context } = createContext();
    const result = await prCommand.action?.(
      context,
      `depends ${RESOLVED.url} ${args}`,
    );
    expect(result).toMatchObject({ messageType: 'error' });
    expect(mocks.setSessionPrDependency).not.toHaveBeenCalled();
    expect(mocks.upsertSessionPrs).not.toHaveBeenCalled();
    expect(mocks.fetchPullRequestByReference).not.toHaveBeenCalled();
  });

  it('maps semantic refusals and storage failures to distinct messages', async () => {
    const { context } = createContext();
    const malformed = await prCommand.action?.(context, 'depends only-one');
    expect(malformed).toEqual({
      type: 'message',
      messageType: 'error',
      content: expect.stringContaining('Invalid PR reference'),
    });
    expect(mocks.setSessionPrDependency).not.toHaveBeenCalled();

    const unsupported = await prCommand.action?.(
      context,
      `depends https://gitlab.com/o/r/-/merge_requests/2 https://github.com/a/b/pull/3`,
    );
    expect(unsupported).toEqual({
      type: 'message',
      messageType: 'error',
      content:
        'PR dependencies are supported only for GitHub HTTPS pull request URLs.',
    });
    const http = await prCommand.action?.(
      context,
      `depends http://github.com/o/r/pull/2 https://github.com/a/b/pull/3`,
    );
    expect(http).toEqual(unsupported);
    const aone = await prCommand.action?.(
      context,
      `depends ${RESOLVED.url} https://aone.example.com/o/r/codereview/3`,
    );
    expect(aone).toEqual(unsupported);
    expect(mocks.setSessionPrDependency).not.toHaveBeenCalled();

    for (const [status, expected] of [
      ['malformed', 'Invalid PR reference'],
      ['not-bound', 'PR #16865 is not bound to this session.'],
      ['not-delivery', 'Cannot set a dependency on a review or verify PR.'],
      [
        'ambiguous',
        'Multiple bindings match PR #16865; cannot choose a dependency target.',
      ],
      ['self', 'A PR cannot depend on itself.'],
      ['invalid', 'Failed to update PR dependency.'],
      ['unreadable', 'Could not read the PR bindings for this session.'],
    ] as const) {
      mocks.setSessionPrDependency.mockResolvedValueOnce({ status });
      const result = await prCommand.action?.(
        context,
        `depends ${RESOLVED.url} https://github.com/a/b/pull/3`,
      );
      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining(expected),
      });
    }

    mocks.setSessionPrDependency.mockRejectedValueOnce(new Error('disk full'));
    const writeFailure = await prCommand.action?.(
      context,
      `depends ${RESOLVED.url} clear`,
    );
    expect(writeFailure).toEqual({
      type: 'message',
      messageType: 'error',
      content: 'Failed to update PR dependency: disk full',
    });
  });

  it('rejects an invalid reference', async () => {
    const { context } = createContext();
    const result = await prCommand.action?.(context, 'not-a-pr');
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: expect.stringContaining('Invalid PR reference'),
    });
    expect(mocks.fetchPullRequestByReference).not.toHaveBeenCalled();
    expect(mocks.upsertSessionPrs).not.toHaveBeenCalled();
  });

  it('rejects PR 0 and leading zeros', async () => {
    const { context } = createContext();
    for (const input of ['0', '0123']) {
      const result = await prCommand.action?.(context, input);
      expect(result?.type).toBe('message');
      expect((result as { messageType: string }).messageType).toBe('error');
    }
  });

  it('binds a bare number with gh-resolved url and state', async () => {
    const { context, sessionService } = createContext();
    const result = await prCommand.action?.(context, '16865');
    expect(mocks.fetchPullRequestByReference).toHaveBeenCalledWith(
      '/repo',
      '16865',
    );
    expect(sessionService.getPrSessionPathForArchiveState).toHaveBeenCalledWith(
      SESSION_ID,
      'active',
    );
    expect(mocks.upsertSessionPrs).toHaveBeenCalledWith(PR_PATH, [
      { ...RESOLVED, source: 'create' },
    ]);
    expect(sessionService.emitSessionPrBound).toHaveBeenCalledWith(SESSION_ID, {
      number: RESOLVED.number,
      url: RESOLVED.url,
    });
    expect(result?.type).toBe('message');
    expect((result as { messageType: string }).messageType).toBe('info');
    // The resolved URL must be visible: a bare number resolves in the
    // target-directory repository, and a wrong-repo bind has no unbind path.
    const content = (result as { content: string }).content;
    expect(content).toContain('#16865');
    expect(content).toContain(RESOLVED.url);
  });

  it('binds the #N shorthand', async () => {
    const { context } = createContext();
    await prCommand.action?.(context, '#16865');
    expect(mocks.fetchPullRequestByReference).toHaveBeenCalledWith(
      '/repo',
      '16865',
    );
    expect(mocks.upsertSessionPrs).toHaveBeenCalledWith(PR_PATH, [
      { ...RESOLVED, source: 'create' },
    ]);
  });

  it('hands gh the canonical URL, not the raw /files spelling', async () => {
    const { context } = createContext();
    const input = 'https://github.com/QwenLM/qwen-code/pull/16865/files';
    await prCommand.action?.(context, input);
    expect(mocks.fetchPullRequestByReference).toHaveBeenCalledWith(
      '/repo',
      'https://github.com/QwenLM/qwen-code/pull/16865',
    );
    expect(mocks.upsertSessionPrs).toHaveBeenCalledWith(PR_PATH, [
      { ...RESOLVED, source: 'create' },
    ]);
  });

  it('strips URL credentials before handing the reference to gh', async () => {
    const { context } = createContext();
    await prCommand.action?.(
      context,
      'https://x-access-token:ghs_abc123@github.com/QwenLM/qwen-code/pull/16865',
    );
    expect(mocks.fetchPullRequestByReference).toHaveBeenCalledWith(
      '/repo',
      'https://github.com/QwenLM/qwen-code/pull/16865',
    );
  });

  it('degrades to the user URL without state when gh fails on a URL', async () => {
    mocks.fetchPullRequestByReference.mockResolvedValue({
      status: 'error',
      reason: 'failed',
    });
    const { context, sessionService } = createContext();
    const input = 'https://github.example.com/o/r/pull/5';
    const result = await prCommand.action?.(context, input);
    expect(mocks.upsertSessionPrs).toHaveBeenCalledWith(PR_PATH, [
      { number: 5, url: input, source: 'create' },
    ]);
    expect(sessionService.emitSessionPrBound).toHaveBeenCalledWith(SESSION_ID, {
      number: 5,
      url: input,
    });
    expect((result as { messageType: string }).messageType).toBe('info');
  });

  it('normalizes a degraded /files URL to the canonical sidecar key', async () => {
    mocks.fetchPullRequestByReference.mockResolvedValue({
      status: 'error',
      reason: 'failed',
    });
    const { context } = createContext();
    await prCommand.action?.(
      context,
      'https://github.com/o/r/pull/5/files?x=1',
    );
    expect(mocks.upsertSessionPrs).toHaveBeenCalledWith(PR_PATH, [
      { number: 5, url: 'https://github.com/o/r/pull/5', source: 'create' },
    ]);
  });

  it('derives the degraded number from the canonical URL, not the raw dot-segment parse', async () => {
    // /pull/5/../6 dot-normalizes to /pull/6: the raw matcher captures 5
    // while the canonical url names 6. Both fields must come from one parse
    // or the sidecar stores {number:5, url:.../pull/6} — a badge naming one
    // PR and linking another. Deleting the rederivation reds this test.
    mocks.fetchPullRequestByReference.mockResolvedValue({
      status: 'error',
      reason: 'failed',
    });
    const { context, sessionService } = createContext();
    const result = await prCommand.action?.(
      context,
      'https://github.com/o/r/pull/5/../6',
    );
    expect(mocks.upsertSessionPrs).toHaveBeenCalledWith(PR_PATH, [
      { number: 6, url: 'https://github.com/o/r/pull/6', source: 'create' },
    ]);
    expect(sessionService.emitSessionPrBound).toHaveBeenCalledWith(SESSION_ID, {
      number: 6,
      url: 'https://github.com/o/r/pull/6',
    });
    expect((result as { messageType: string }).messageType).toBe('info');
    const content = (result as { content: string }).content;
    expect(content).toContain('#6');
    expect(content).toContain('https://github.com/o/r/pull/6');
  });

  it('fails closed when the URL spelling cannot be canonicalized', async () => {
    // /PULL/5 is accepted by parsePRReference's looser /i match but rejected
    // by the canonical helper; forwarding the raw input would leak it (and
    // any credentials it carries) to gh and the sidecar, so refuse it.
    const { context } = createContext();
    const result = await prCommand.action?.(
      context,
      'https://github.com/o/r/PULL/5',
    );
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: expect.stringContaining('Invalid PR reference'),
    });
    expect(mocks.fetchPullRequestByReference).not.toHaveBeenCalled();
    expect(mocks.upsertSessionPrs).not.toHaveBeenCalled();
  });

  it('never forwards a credential-bearing non-canonical URL to gh or the sidecar', async () => {
    const { context } = createContext();
    const result = await prCommand.action?.(
      context,
      'https://x-access-token:ghs_abc123@github.com/o/r/PULL/5',
    );
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: expect.stringContaining('Invalid PR reference'),
    });
    expect(mocks.fetchPullRequestByReference).not.toHaveBeenCalled();
    expect(mocks.upsertSessionPrs).not.toHaveBeenCalled();
  });

  it('errors when gh fails on a bare number', async () => {
    mocks.fetchPullRequestByReference.mockResolvedValue({
      status: 'error',
      reason: 'failed',
    });
    const { context } = createContext();
    const result = await prCommand.action?.(context, '999999999');
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: expect.stringContaining('full PR URL'),
    });
    expect(mocks.upsertSessionPrs).not.toHaveBeenCalled();
  });

  it('names the cause when gh is unavailable or timed out', async () => {
    for (const reason of ['unavailable', 'timeout'] as const) {
      mocks.fetchPullRequestByReference.mockResolvedValue({
        status: 'error',
        reason,
      });
      const { context } = createContext();
      const result = await prCommand.action?.(context, '16865');
      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('unavailable or timed out'),
      });
      expect(mocks.upsertSessionPrs).not.toHaveBeenCalled();
    }
  });

  it('reports already-bound and notifies so a repaired state reaches live clients', async () => {
    // An already-bound re-bind can repair a stale state in place; the catalog
    // must be marked or a live client keeps rendering the stale badge.
    mocks.upsertSessionPrs.mockResolvedValue({
      prs: [{ ...RESOLVED, createdAt: 'old', state: 'merged' }],
      added: [],
      alreadyBound: [RESOLVED.number],
      unresolved: [],
    });
    const { context, sessionService } = createContext();
    const result = await prCommand.action?.(context, '16865');
    expect(result?.type).toBe('message');
    expect((result as { messageType: string }).messageType).toBe('info');
    const content = (result as { content: string }).content;
    expect(content).toContain('already bound');
    expect(content).toContain(RESOLVED.url);
    expect(sessionService.emitSessionPrBound).toHaveBeenCalledWith(SESSION_ID, {
      number: RESOLVED.number,
      url: RESOLVED.url,
    });
  });

  it('writes to the archived sidecar when the session is archived', async () => {
    const { context, sessionService } = createContext();
    sessionService.getSessionLocation.mockResolvedValue('archived');
    await prCommand.action?.(context, '16865');
    expect(sessionService.getPrSessionPathForArchiveState).toHaveBeenCalledWith(
      SESSION_ID,
      'archived',
    );
    expect(mocks.upsertSessionPrs).toHaveBeenCalledWith(ARCHIVED_PR_PATH, [
      { ...RESOLVED, source: 'create' },
    ]);
  });

  it('re-resolves the archive location after the gh round trip', async () => {
    // The ordering the source comment insists on: a session archived while
    // gh is in flight must land on the archived sidecar, not the active one
    // read before the round trip.
    const { context, sessionService } = createContext();
    mocks.fetchPullRequestByReference.mockImplementation(async () => {
      sessionService.getSessionLocation.mockResolvedValue('archived');
      return { status: 'pr', ...RESOLVED };
    });
    await prCommand.action?.(context, '16865');
    expect(mocks.upsertSessionPrs).toHaveBeenCalledWith(ARCHIVED_PR_PATH, [
      { ...RESOLVED, source: 'create' },
    ]);
  });

  it('reports success even when the catalog notification throws', async () => {
    const { context, sessionService } = createContext();
    sessionService.emitSessionPrBound.mockImplementation(() => {
      throw new Error('catalog disposed');
    });
    const result = await prCommand.action?.(context, '16865');
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: expect.stringContaining('Bound PR #16865'),
    });
  });

  it('surfaces a persistence failure as an error message', async () => {
    mocks.upsertSessionPrs.mockRejectedValue(new Error('EACCES'));
    const { context } = createContext();
    const result = await prCommand.action?.(context, '16865');
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: expect.stringContaining('EACCES'),
    });
  });

  it('errors when the upsert declines the entry', async () => {
    mocks.upsertSessionPrs.mockResolvedValue({
      prs: [],
      added: [],
      alreadyBound: [],
      unresolved: [RESOLVED.number],
    });
    const { context, sessionService } = createContext();
    const result = await prCommand.action?.(context, '16865');
    expect((result as { messageType: string }).messageType).toBe('error');
    // The other half of the announce guard: a declined entry (neither added
    // nor already-bound) must not notify the catalog.
    expect(sessionService.emitSessionPrBound).not.toHaveBeenCalled();
  });

  it('falls back to the active sidecar when the location query fails', async () => {
    const { context, sessionService } = createContext();
    sessionService.getSessionLocation.mockRejectedValue(new Error('busy'));
    const result = await prCommand.action?.(context, '16865');
    expect(mocks.upsertSessionPrs).toHaveBeenCalledWith(PR_PATH, [
      { ...RESOLVED, source: 'create' },
    ]);
    expect((result as { messageType: string }).messageType).toBe('info');
  });

  it('binds to the active sidecar when the location is an active/archived conflict', async () => {
    const { context, sessionService } = createContext();
    sessionService.getSessionLocation.mockResolvedValue('conflict');
    const result = await prCommand.action?.(context, '16865');
    expect(mocks.upsertSessionPrs).toHaveBeenCalledWith(PR_PATH, [
      { ...RESOLVED, source: 'create' },
    ]);
    expect((result as { messageType: string }).messageType).toBe('info');
  });

  it('treats a transcript-less session (undefined location) as active in both modes', async () => {
    // A brand-new session has neither an active nor an archived transcript
    // head, so getSessionLocation returns undefined. That must default to
    // active: list mode answers an authoritative "No PRs bound" (not "could
    // not read"), and bind mode writes the active sidecar. Mapping undefined
    // to 'unresolved' instead reds the list arm.
    const { context, sessionService } = createContext();
    sessionService.getSessionLocation.mockResolvedValue(undefined);
    const listed = await prCommand.action?.(context, '');
    expect(listed).toEqual({
      type: 'message',
      messageType: 'info',
      content: expect.stringContaining('No PRs bound to this session.'),
    });
    const bound = await prCommand.action?.(context, '16865');
    expect(mocks.upsertSessionPrs).toHaveBeenCalledWith(PR_PATH, [
      { ...RESOLVED, source: 'create' },
    ]);
    expect((bound as { messageType: string }).messageType).toBe('info');
  });

  it('reports a read failure in list mode instead of an empty list', async () => {
    mocks.readSessionPrsDetailed.mockRejectedValue(new Error('EACCES'));
    const { context } = createContext();
    const result = await prCommand.action?.(context, '');
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: expect.stringContaining('Could not read the PR bindings'),
    });
  });

  it('reports a corrupt sidecar in list mode instead of an empty list', async () => {
    mocks.readSessionPrsDetailed.mockResolvedValue({ status: 'invalid' });
    const { context } = createContext();
    const result = await prCommand.action?.(context, '');
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: expect.stringContaining('Could not read the PR bindings'),
    });
  });

  it('reports an unresolved archive location in list mode instead of an empty list', async () => {
    // A rejected head read or an active/archived conflict must not be turned
    // into an authoritative "No PRs bound" — the sidecar may have moved.
    const { context, sessionService } = createContext();
    sessionService.getSessionLocation.mockRejectedValue(
      new Error('head read failed'),
    );
    const rejected = await prCommand.action?.(context, '');
    expect(rejected).toEqual({
      type: 'message',
      messageType: 'error',
      content: expect.stringContaining('Could not read the PR bindings'),
    });
    sessionService.getSessionLocation.mockResolvedValue('conflict');
    const conflicted = await prCommand.action?.(context, '');
    expect(conflicted).toEqual({
      type: 'message',
      messageType: 'error',
      content: expect.stringContaining('Could not read the PR bindings'),
    });
  });

  it('errors when a degraded URL fails the url shape guard', async () => {
    mocks.fetchPullRequestByReference.mockResolvedValue({
      status: 'error',
      reason: 'failed',
    });
    mocks.isValidSessionPrUrl.mockReturnValue(false);
    const { context } = createContext();
    const result = await prCommand.action?.(
      context,
      'https://github.com/o/r/pull/5',
    );
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: expect.stringContaining('Could not resolve PR'),
    });
    expect(mocks.upsertSessionPrs).not.toHaveBeenCalled();
  });

  it('lists archived bindings when the session is archived', async () => {
    const { context, sessionService } = createContext();
    sessionService.getSessionLocation.mockResolvedValue('archived');
    mocks.readSessionPrsDetailed.mockImplementation(async (path: string) =>
      path.includes('.archived.')
        ? { status: 'ok', prs: [{ ...RESOLVED, createdAt: 'x' }] }
        : { status: 'absent' },
    );
    const result = await prCommand.action?.(context, '');
    expect((result as { content: string }).content).toContain('#16865 (open)');
  });

  it.each(['~16865', '~#16865', '~ 16865', 'unbind 16865', 'remove #16865'])(
    'unbinds by number using %s without calling gh and emits unbind notification',
    async (args) => {
      const { context, sessionService } = createContext();
      const result = await prCommand.action?.(context, args);
      expect(mocks.fetchPullRequestByReference).not.toHaveBeenCalled();
      expect(mocks.removeSessionPr).toHaveBeenCalledWith(PR_PATH, {
        number: 16865,
      });
      expect(sessionService.emitSessionPrBound).toHaveBeenCalledWith(
        SESSION_ID,
        {
          number: 16865,
          url: RESOLVED.url,
          action: 'unbind',
        },
      );
      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: `Unbound PR #16865 from this session: ${RESOLVED.url}`,
      });
    },
  );

  it.each([
    '~https://github.com/QwenLM/qwen-code/pull/16865/files?w=1',
    'unbind https://user:secret@github.com/QwenLM/qwen-code/pull/16865/',
  ])(
    'canonicalizes URL unbind input %s before calling removeSessionPr',
    async (args) => {
      const { context } = createContext();
      const result = await prCommand.action?.(context, args);
      expect(mocks.fetchPullRequestByReference).not.toHaveBeenCalled();
      expect(mocks.removeSessionPr).toHaveBeenCalledWith(PR_PATH, {
        number: 16865,
        url: 'https://github.com/QwenLM/qwen-code/pull/16865',
      });
      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('Unbound PR #16865'),
      });
    },
  );

  it('unbinds archived sessions on the archived sidecar', async () => {
    const { context, sessionService } = createContext();
    sessionService.getSessionLocation.mockResolvedValue('archived');
    const result = await prCommand.action?.(context, '~16865');
    expect(mocks.removeSessionPr).toHaveBeenCalledWith(ARCHIVED_PR_PATH, {
      number: 16865,
    });
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: expect.stringContaining('Unbound PR #16865'),
    });
  });

  it('reports not bound when target PR is absent from the session', async () => {
    mocks.removeSessionPr.mockResolvedValue({
      status: 'ok',
      prs: [],
      removed: false,
    });
    const { context, sessionService } = createContext();
    const result = await prCommand.action?.(context, '~999');
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: 'PR #999 is not bound to this session.',
    });
    expect(sessionService.emitSessionPrBound).not.toHaveBeenCalled();
  });

  it('names the bound URL when URL-qualified unbind fails due to a repository mismatch (R1-17)', async () => {
    mocks.removeSessionPr.mockResolvedValueOnce({
      status: 'ok',
      prs: [
        {
          number: 16865,
          url: 'https://github.com/acme/api/pull/16865',
          createdAt: '2026-11-11T00:00:00.000Z',
        },
      ],
      removed: false,
    });
    const { context, sessionService } = createContext();
    const result = await prCommand.action?.(
      context,
      '~https://github.com/acme/web/pull/16865',
    );
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content:
        'PR #16865 is bound to a different URL on this session: https://github.com/acme/api/pull/16865',
    });
    expect(sessionService.emitSessionPrBound).not.toHaveBeenCalled();
  });

  it('reports unbind success when catalog notification throws and surfaces persistence errors (R1-18)', async () => {
    const { context, sessionService } = createContext();
    sessionService.emitSessionPrBound.mockImplementationOnce(() => {
      throw new Error('catalog disposed');
    });
    const notifiedErr = await prCommand.action?.(context, '~16865');
    expect(notifiedErr).toEqual({
      type: 'message',
      messageType: 'info',
      content: `Unbound PR #16865 from this session: ${RESOLVED.url}`,
    });

    mocks.removeSessionPr.mockRejectedValueOnce(new Error('EACCES'));
    const persistErr = await prCommand.action?.(context, '~16865');
    expect(persistErr).toEqual({
      type: 'message',
      messageType: 'error',
      content: 'Failed to unbind PR #16865: EACCES',
    });
  });

  it('reports unreadable instead of not bound when sidecar is corrupt or archive state is unresolved', async () => {
    const { context, sessionService } = createContext();
    mocks.removeSessionPr.mockResolvedValueOnce({
      status: 'invalid',
      prs: [],
      removed: false,
    });
    const corrupt = await prCommand.action?.(context, '~16865');
    expect(corrupt).toEqual({
      type: 'message',
      messageType: 'error',
      content: 'Could not read the PR bindings for this session.',
    });

    sessionService.getSessionLocation.mockResolvedValueOnce('conflict');
    const conflict = await prCommand.action?.(context, '~16865');
    expect(conflict).toEqual({
      type: 'message',
      messageType: 'error',
      content: 'Could not read the PR bindings for this session.',
    });
    expect(mocks.removeSessionPr).toHaveBeenCalledTimes(1);
  });

  it.each([
    '~',
    '~~42',
    'unbind',
    'remove',
    'unbind ~42',
    '~0',
    '~abc',
    '~https://github.com/o/r/pull/42/ https://github.com/o/r/pull/43',
  ])(
    'rejects malformed unbind syntax %j without touching storage',
    async (args) => {
      const { context } = createContext();
      const result = await prCommand.action?.(context, args);
      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('Invalid PR reference.'),
      });
      expect(mocks.removeSessionPr).not.toHaveBeenCalled();
    },
  );
});
