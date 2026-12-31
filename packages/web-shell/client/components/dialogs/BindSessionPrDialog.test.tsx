// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const {
  workspaceGitHubPullRequests,
  workspaceGitHubResolvePullRequest,
  workspaceByCwd,
  workspaceClient,
  resolveMode,
} = vi.hoisted(() => {
  const workspaceGitHubPullRequests = vi.fn();
  const workspaceGitHubResolvePullRequest = vi.fn();
  const resolveMode = { enabled: false };
  const workspaceByCwd = vi.fn(() =>
    resolveMode.enabled
      ? { workspaceGitHubPullRequests, workspaceGitHubResolvePullRequest }
      : { workspaceGitHubPullRequests },
  );
  const workspaceClient = { workspaceByCwd };
  return {
    workspaceGitHubPullRequests,
    workspaceGitHubResolvePullRequest,
    workspaceByCwd,
    workspaceClient,
    resolveMode,
  };
});

vi.mock('@qwen-code/web-shell/daemon-react-sdk', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/web-shell/daemon-react-sdk')
    >();
  return {
    ...actual,
    useWorkspace: () => ({ client: workspaceClient }),
  };
});

const { BindSessionPrDialog } = await import('./BindSessionPrDialog');

const OPEN_PR = {
  number: 16865,
  url: 'https://github.com/QwenLM/qwen-code/pull/16865',
  title: 'feat: something',
  state: 'open',
};

const LIST_RESPONSE = {
  v: 1,
  workspaceCwd: '/repo',
  available: true,
  pullRequests: [OPEN_PR],
};

describe('BindSessionPrDialog', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.clearAllMocks();
    resolveMode.enabled = false;
    workspaceGitHubPullRequests.mockResolvedValue(LIST_RESPONSE);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  async function render(
    props: {
      busy?: boolean;
      error?: string;
      workspaceCwd?: string;
      boundPrs?: Array<{
        number: number;
        url: string;
        state?: 'open' | 'merged' | 'closed';
      }>;
      unbindingPrNumber?: number | null;
      withUnbind?: boolean;
    } = {},
  ) {
    const onSubmit = vi.fn();
    const onUnbind = props.withUnbind ? vi.fn() : undefined;
    const onClose = vi.fn();
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <BindSessionPrDialog
            workspaceCwd={props.workspaceCwd ?? '/repo'}
            busy={props.busy ?? false}
            error={props.error}
            boundPrs={props.boundPrs}
            unbindingPrNumber={props.unbindingPrNumber}
            onSubmit={onSubmit}
            onUnbind={onUnbind}
            onClose={onClose}
          />
        </I18nProvider>,
      );
    });
    return { onSubmit, onUnbind, onClose };
  }

  function input() {
    return document.querySelector<HTMLInputElement>(
      'input[aria-label="Bind PR"]',
    )!;
  }

  async function type(value: string) {
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!;
      setter.call(input(), value);
      input().dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  async function submit() {
    await act(async () => {
      input().form!.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
    });
  }

  it('binds a full URL without state and without fetching the list', async () => {
    const { onSubmit } = await render();
    const url = 'https://github.com/QwenLM/qwen-code/pull/16865';
    await type(url);
    await submit();
    expect(onSubmit).toHaveBeenCalledWith({ number: 16865, url });
    expect(workspaceGitHubPullRequests).not.toHaveBeenCalled();
  });

  it('normalizes a URL with a subpath and query to the canonical key', async () => {
    const { onSubmit } = await render();
    await type('https://github.com/QwenLM/qwen-code/pull/16865/files?x=1');
    await submit();
    expect(onSubmit).toHaveBeenCalledWith({
      number: 16865,
      url: 'https://github.com/QwenLM/qwen-code/pull/16865',
    });
  });

  it('resolves a bare number against the calling workspace', async () => {
    const { onSubmit } = await render();
    await type('16865');
    await submit();
    expect(workspaceByCwd).toHaveBeenCalledWith('/repo');
    expect(workspaceGitHubPullRequests).toHaveBeenCalledOnce();
    expect(onSubmit).toHaveBeenCalledWith({
      number: 16865,
      url: OPEN_PR.url,
      state: 'open',
    });
  });

  it('accepts the #N shorthand like the CLI does', async () => {
    const { onSubmit } = await render();
    await type('#16865');
    await submit();
    expect(onSubmit).toHaveBeenCalledWith({
      number: 16865,
      url: OPEN_PR.url,
      state: 'open',
    });
  });

  it('asks for the URL when the number is not in the open list', async () => {
    const { onSubmit } = await render();
    await type('42');
    await submit();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      '#42',
    );
  });

  it('binds a draft PR by number, recording it as open', async () => {
    workspaceGitHubPullRequests.mockResolvedValue({
      ...LIST_RESPONSE,
      pullRequests: [{ ...OPEN_PR, state: 'draft' }],
    });
    const { onSubmit } = await render();
    await type('16865');
    await submit();
    expect(onSubmit).toHaveBeenCalledWith({
      number: 16865,
      url: OPEN_PR.url,
      state: 'open',
    });
  });

  it('caches the PR list across submissions', async () => {
    const { onSubmit } = await render();
    await type('42');
    await submit();
    await type('43');
    await submit();
    expect(workspaceGitHubPullRequests).toHaveBeenCalledOnce();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('surfaces a list fetch failure and asks for the URL', async () => {
    workspaceGitHubPullRequests.mockRejectedValue(new Error('boom'));
    const { onSubmit } = await render();
    await type('16865');
    await submit();
    expect(onSubmit).not.toHaveBeenCalled();
    // The cwd-less arm shares this message but never fetches; asserting the
    // fetch happened pins that the failure arm (not the cwd-less short-circuit)
    // produced the alert.
    expect(workspaceGitHubPullRequests).toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      'full PR URL',
    );
  });

  it('resets the resolving state on the failure arm so the form is usable again', async () => {
    workspaceGitHubPullRequests.mockRejectedValue(new Error('boom'));
    await render();
    await type('16865');
    await submit();
    // The finally must clear resolving; otherwise the input stays disabled
    // and the user cannot retry.
    expect(input().disabled).toBe(false);
  });

  it('resets the resolving state on the success arm so the form is usable again', async () => {
    await render();
    await type('42'); // resolves, but not in the open list
    await submit();
    expect(input().disabled).toBe(false);
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      '#42',
    );
  });

  it('reports a non-git workspace as unavailable, not as a missing number', async () => {
    workspaceGitHubPullRequests.mockResolvedValue({
      ...LIST_RESPONSE,
      available: false,
      pullRequests: [],
    });
    const { onSubmit } = await render();
    await type('42');
    await submit();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      'not a git repository',
    );
  });

  it('skips list resolution entirely for a cwd-less legacy session', async () => {
    const { onSubmit } = await render({ workspaceCwd: '' });
    await type('16865');
    await submit();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(workspaceByCwd).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      'full PR URL',
    );
  });

  it('rejects invalid input without fetching', async () => {
    const { onSubmit } = await render();
    await type('not-a-pr');
    await submit();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(workspaceGitHubPullRequests).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
  });

  it('rejects leading-zero and over-cap bare numbers without fetching', async () => {
    const { onSubmit } = await render();
    for (const bad of ['0', '042', '1000000000']) {
      await type(bad);
      await submit();
      expect(onSubmit).not.toHaveBeenCalled();
      expect(workspaceGitHubPullRequests).not.toHaveBeenCalled();
      expect(document.querySelector('[role="alert"]')).not.toBeNull();
    }
  });

  it('rejects a URL whose number is not a safe integer', async () => {
    const { onSubmit } = await render();
    await type('https://github.com/o/r/pull/99999999999999999999');
    await submit();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
  });

  it('strips URL credentials from the submitted payload', async () => {
    const { onSubmit } = await render();
    await type(
      'https://x-access-token:ghs_abc123@github.com/QwenLM/qwen-code/pull/16865',
    );
    await submit();
    expect(onSubmit).toHaveBeenCalledWith({
      number: 16865,
      url: 'https://github.com/QwenLM/qwen-code/pull/16865',
    });
  });

  it('rejects an uppercase /PULL/ spelling like the core canonicalizer', async () => {
    const { onSubmit } = await render();
    await type('https://github.com/QwenLM/qwen-code/PULL/16865');
    await submit();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(workspaceGitHubPullRequests).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
  });

  it('surfaces install guidance when the daemon reports gh unavailable', async () => {
    workspaceGitHubPullRequests.mockRejectedValue({
      body: { code: 'github_cli_unavailable' },
    });
    const { onSubmit } = await render();
    await type('16865');
    await submit();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      'gh auth login',
    );
  });

  it('shows the daemon error and blocks a typed submission while busy', async () => {
    const { onSubmit } = await render({ busy: true, error: 'daemon says no' });
    await type('https://github.com/QwenLM/qwen-code/pull/16865');
    expect(input().disabled).toBe(true);
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(
      'daemon says no',
    );
    await submit();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('disables the submit button while the input is empty', async () => {
    // The !value.trim() arm of the disabled computation: an empty input must
    // not offer a submit. Removing that arm reds this test.
    await render();
    const submitButton = document.querySelector<HTMLButtonElement>(
      'button[type="submit"]',
    );
    expect(submitButton).not.toBeNull();
    expect(submitButton!.disabled).toBe(true);
    await type('16865');
    expect(submitButton!.disabled).toBe(false);
  });

  it('marks the form aria-busy while the list resolves', async () => {
    // The resolving half of aria-busy (the busy half is pinned above): a slow
    // list fetch must convey the in-flight state. Removing resolving from the
    // aria-busy expression reds this test.
    let resolveList!: (value: typeof LIST_RESPONSE) => void;
    workspaceGitHubPullRequests.mockReturnValue(
      new Promise<typeof LIST_RESPONSE>((resolve) => {
        resolveList = resolve;
      }),
    );
    await render();
    await type('16865');
    expect(input().form!.getAttribute('aria-busy')).toBe('false');
    await submit();
    expect(input().form!.getAttribute('aria-busy')).toBe('true');
    await act(async () => {
      resolveList(LIST_RESPONSE);
    });
    expect(input().form!.getAttribute('aria-busy')).toBe('false');
  });

  it('prefers a fresh local validation error over the stale host error', async () => {
    await render({ error: 'daemon says no' });
    await type('not-a-pr');
    await submit();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      'Enter a PR number or a full PR URL.',
    );
  });

  it('clears the local error when the input changes', async () => {
    await render();
    await type('42');
    await submit();
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
    await type('https://github.com/QwenLM/qwen-code/pull/16865');
    expect(document.querySelector('[role="alert"]')).toBeNull();
  });

  it('issues one fetch and one submit for a double submit while resolving', async () => {
    let resolveList!: (value: typeof LIST_RESPONSE) => void;
    workspaceGitHubPullRequests.mockReturnValue(
      new Promise<typeof LIST_RESPONSE>((resolve) => {
        resolveList = resolve;
      }),
    );
    const { onSubmit } = await render();
    await type('16865');
    await submit();
    // The form guard must absorb the second submit while the list is in
    // flight (the cache is still empty at this point).
    await submit();
    await act(async () => {
      resolveList(LIST_RESPONSE);
    });
    expect(workspaceGitHubPullRequests).toHaveBeenCalledOnce();
    expect(onSubmit).toHaveBeenCalledOnce();
  });

  it('does not submit an in-flight resolution after the parent unmounts the dialog', async () => {
    let resolveList!: (value: typeof LIST_RESPONSE) => void;
    workspaceGitHubPullRequests.mockReturnValue(
      new Promise<typeof LIST_RESPONSE>((resolve) => {
        resolveList = resolve;
      }),
    );
    const onSubmit = vi.fn();
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <BindSessionPrDialog
            workspaceCwd="/repo"
            busy={false}
            onSubmit={onSubmit}
            onClose={() => {}}
          />
        </I18nProvider>,
      );
    });
    await type('16865');
    await submit();
    // The parent unmounts the dialog while the list request is in flight.
    await act(async () => {
      root.render(<I18nProvider language="en">{null}</I18nProvider>);
    });
    await act(async () => {
      resolveList(LIST_RESPONSE);
    });
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('keeps the dialog dismissible while the list resolves', async () => {
    let resolveList!: (value: typeof LIST_RESPONSE) => void;
    workspaceGitHubPullRequests.mockReturnValue(
      new Promise<typeof LIST_RESPONSE>((resolve) => {
        resolveList = resolve;
      }),
    );
    const { onClose, onSubmit } = await render();
    await type('16865');
    await submit();
    // No modal trap: Cancel stays enabled during a slow list fetch.
    const cancel = Array.from(
      document.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.trim() === 'cancel');
    expect(cancel).not.toBeUndefined();
    expect(cancel!.disabled).toBe(false);
    act(() => cancel!.click());
    expect(onClose).toHaveBeenCalled();
    // The parent unmounts on close; the in-flight resolution must not submit
    // the cancelled dialog (the aliveRef guard), not merely stay dismissible.
    await act(async () => {
      root.render(<I18nProvider language="en">{null}</I18nProvider>);
    });
    await act(async () => {
      resolveList(LIST_RESPONSE);
    });
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('marks the form busy and keeps Cancel enabled during the bind write', async () => {
    const { onClose } = await render({ busy: true });
    await type('https://github.com/QwenLM/qwen-code/pull/16865');
    expect(input().form!.getAttribute('aria-busy')).toBe('true');
    const cancel = Array.from(
      document.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.trim() === 'cancel');
    expect(cancel!.disabled).toBe(false);
    act(() => cancel!.click());
    expect(onClose).toHaveBeenCalled();
  });

  it('does not submit an IME confirmation Enter', async () => {
    const { onSubmit } = await render();
    await type('16865');
    const event = new KeyboardEvent('keydown', {
      key: 'Enter',
      isComposing: true,
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      input().dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(true);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('lets a plain Enter through to submit (the other side of the IME guard)', async () => {
    const { onSubmit } = await render();
    await type('https://github.com/QwenLM/qwen-code/pull/16865');
    const event = new KeyboardEvent('keydown', {
      key: 'Enter',
      isComposing: false,
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      input().dispatchEvent(event);
    });
    // A non-IME Enter must not be prevented, so the form's native submit
    // proceeds; the IME test pins the prevented side, this pins the allowed side.
    expect(event.defaultPrevented).toBe(false);
    await submit();
    expect(onSubmit).toHaveBeenCalledWith({
      number: 16865,
      url: 'https://github.com/QwenLM/qwen-code/pull/16865',
    });
  });

  it('does not submit an Enter reported via the legacy keyCode 229 IME arm', async () => {
    // Some IMEs flag composition with keyCode 229 rather than isComposing;
    // the guard's second disjunct must catch it. Removing that disjunct reds
    // this test.
    const { onSubmit } = await render();
    await type('16865');
    const event = new KeyboardEvent('keydown', {
      key: 'Enter',
      isComposing: false,
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(event, 'keyCode', { value: 229 });
    await act(async () => {
      input().dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(true);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('lists bound PRs newest-first with remove controls when onUnbind is provided', async () => {
    const boundPrs = [
      {
        number: 100,
        url: 'https://github.com/QwenLM/qwen-code/pull/100',
        state: 'merged' as const,
      },
      {
        number: 200,
        url: 'https://github.com/QwenLM/qwen-code/pull/200',
        state: 'open' as const,
      },
    ];
    const { onSubmit, onUnbind } = await render({
      boundPrs,
      withUnbind: true,
    });

    const items = Array.from(document.querySelectorAll('li'));
    expect(items).toHaveLength(2);
    expect(items[0]!.textContent).toContain('#200');
    expect(items[0]!.textContent).toContain('QwenLM/qwen-code');
    expect(items[1]!.textContent).toContain('#100');
    // Input stays first in tab order so initial dialog focus never lands on a
    // destructive remove button.
    expect(document.activeElement).toBe(input());

    const remove200 = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Remove PR #200"]',
    );
    expect(remove200).not.toBeNull();
    await act(async () => {
      remove200!.click();
    });
    expect(onUnbind).toHaveBeenCalledWith({
      number: 200,
      url: 'https://github.com/QwenLM/qwen-code/pull/200',
    });
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('omits bound PR remove controls when onUnbind is not supplied (older daemon)', async () => {
    await render({
      boundPrs: [
        {
          number: 200,
          url: 'https://github.com/QwenLM/qwen-code/pull/200',
          state: 'open',
        },
      ],
      withUnbind: false,
    });
    expect(
      document.querySelector('button[aria-label="Remove PR #200"]'),
    ).toBeNull();
  });

  it('disables input and remove buttons while unbinding is in flight', async () => {
    await render({
      boundPrs: [
        {
          number: 200,
          url: 'https://github.com/QwenLM/qwen-code/pull/200',
          state: 'open',
        },
      ],
      unbindingPrNumber: 200,
      withUnbind: true,
    });
    expect(input().disabled).toBe(true);
    const removeBtn = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Remove PR #200"]',
    )!;
    expect(removeBtn.disabled).toBe(true);
    expect(removeBtn.getAttribute('aria-busy')).toBe('true');
  });

  it('prefers workspaceGitHubResolvePullRequest for bare numbers to resolve PRs beyond 30 and merged/closed PRs', async () => {
    resolveMode.enabled = true;
    workspaceGitHubResolvePullRequest.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      status: 'pr',
      number: 98765,
      url: 'https://github.com/QwenLM/qwen-code/pull/98765',
      state: 'merged',
    });
    const { onSubmit } = await render();
    await type('#98765');
    await submit();

    expect(workspaceGitHubResolvePullRequest).toHaveBeenCalledWith('98765');
    expect(workspaceGitHubPullRequests).not.toHaveBeenCalled();
    expect(onSubmit).toHaveBeenCalledWith({
      number: 98765,
      url: 'https://github.com/QwenLM/qwen-code/pull/98765',
      state: 'merged',
    });
  });

  it('falls back silently to workspaceGitHubPullRequests when an older daemon returns 404 for resolve', async () => {
    resolveMode.enabled = true;
    workspaceGitHubResolvePullRequest.mockRejectedValue({
      status: 404,
      body: { code: 'not_found' },
    });
    const { onSubmit } = await render();
    await type('16865');
    await submit();

    expect(workspaceGitHubResolvePullRequest).toHaveBeenCalledOnce();
    expect(workspaceGitHubPullRequests).toHaveBeenCalledOnce();
    expect(onSubmit).toHaveBeenCalledWith({
      number: 16865,
      url: OPEN_PR.url,
      state: 'open',
    });

    // Subsequent bare number lookups skip the unsupported resolve route.
    await type('42');
    await submit();
    expect(workspaceGitHubResolvePullRequest).toHaveBeenCalledOnce();
    expect(workspaceGitHubPullRequests).toHaveBeenCalledOnce();
  });

  it('surfaces gh unavailable and missing-PR errors from workspaceGitHubResolvePullRequest cleanly', async () => {
    resolveMode.enabled = true;
    workspaceGitHubResolvePullRequest.mockResolvedValueOnce({
      v: 1,
      workspaceCwd: '/repo',
      status: 'error',
      reason: 'unavailable',
    });
    const { onSubmit } = await render();
    await type('777');
    await submit();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      'gh auth login',
    );
    expect(input().disabled).toBe(false);

    workspaceGitHubResolvePullRequest.mockResolvedValueOnce({
      v: 1,
      workspaceCwd: '/repo',
      status: 'error',
      reason: 'failed',
    });
    await type('888');
    await submit();
    const failedAlert =
      document.querySelector('[role="alert"]')?.textContent ?? '';
    expect(failedAlert).toContain('Could not resolve PR #888');
    expect(failedAlert).toContain('gh');
    expect(failedAlert).not.toContain('PR list');
    expect(input().disabled).toBe(false);

    workspaceGitHubResolvePullRequest.mockResolvedValueOnce({
      v: 1,
      workspaceCwd: '/repo',
      status: 'error',
      reason: 'timeout',
    });
    await type('999');
    await submit();
    const timeoutAlert =
      document.querySelector('[role="alert"]')?.textContent ?? '';
    expect(timeoutAlert).toContain('Timed out resolving PR #999');
    expect(timeoutAlert).toContain('gh');
    expect(timeoutAlert).not.toContain('PR list');
    expect(input().disabled).toBe(false);
  });
});
