// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../../i18n';
import { createDeferred } from '../../../test/deferred';
import { WorkerPairingDialog } from './WorkerPairingDialog';
import { jsonResponse } from './personal-worker-test-fixtures';
import {
  createWorkerGatewayClient,
  type WorkerGatewayRequester,
} from './worker-gateway-client';

const ops = '/managed/local/ops/status';
const tokens = '/v1/personal-workers/enrollment-tokens';
const loopback = 'http://127.0.0.1:8780';
const manual = 'https://work.example.invalid';
const command = 'enrollment-command-value';

function issued() {
  return jsonResponse({
    pairingId: 'test',
    enrollmentToken: 'demo-token',
    expiresAt: Date.now() + 60_000,
  });
}

function unavailable(status = 503) {
  return jsonResponse({ error: { message: `HTTP ${status}` } }, status);
}

async function setup(request: WorkerGatewayRequester) {
  const client = createWorkerGatewayClient({ request });
  const dialog = (gatewayOrigin = loopback, open = true) => (
    <I18nProvider language="en">
      <WorkerPairingDialog
        open={open}
        onOpenChange={() => {}}
        client={client}
        gatewayOrigin={gatewayOrigin}
      />
    </I18nProvider>
  );
  const view = render(dialog());
  await act(async () => {});
  fireEvent.change(screen.getByLabelText('Remote directory path'), {
    target: { value: '/tmp/project' },
  });
  return { ...view, dialog };
}

async function generate(server?: string) {
  if (server !== undefined) {
    fireEvent.change(screen.getByLabelText('Worker gateway URL'), {
      target: { value: server },
    });
  }
  await act(async () => {
    fireEvent.click(
      screen.getByRole('button', { name: 'Generate enrollment token' }),
    );
  });
}

afterEach(cleanup);

it.each([200, 503])(
  'uses the manual URL only in the command with discovery HTTP %i',
  async (status) => {
    const request = vi.fn<WorkerGatewayRequester>(async (path) => {
      if (path === tokens) return issued();
      return status === 200
        ? jsonResponse({
            workerGateway: { enabled: true, publicUrl: loopback },
          })
        : unavailable();
    });
    await setup(request);
    await generate(manual);
    expect(request.mock.calls.map(([path]) => path)).toEqual([
      ops,
      ops,
      tokens,
    ]);
    expect(request).toHaveBeenLastCalledWith(
      tokens,
      expect.objectContaining({ method: 'POST', body: '{}' }),
    );
    expect(screen.getByTestId(command).textContent).toContain(
      `--server ${manual} --root /tmp/project --token-stdin`,
    );
  },
);

it.each([
  [503, undefined],
  [401, manual],
  [403, manual],
  [500, manual],
] as const)(
  'blocks issuance after discovery HTTP %i with input %s',
  async (status, server) => {
    const request = vi.fn<WorkerGatewayRequester>(async (path) =>
      path === ops ? unavailable(status) : issued(),
    );
    await setup(request);
    await generate(server);
    expect(request.mock.calls.map(([path]) => path)).toEqual([ops, ops]);
    expect(screen.getByRole('alert').textContent).toBe(`HTTP ${status}`);
    expect(screen.queryByTestId(command)).toBeNull();
  },
);

it.each([401, 403, 503])('never retries issuance HTTP %i', async (status) => {
  const request = vi.fn<WorkerGatewayRequester>(async (path) =>
    path === ops ? unavailable() : unavailable(status),
  );
  await setup(request);
  await generate(manual);
  expect(request.mock.calls.map(([path]) => path)).toEqual([ops, ops, tokens]);
  expect(screen.getByRole('alert').textContent).toBe(`HTTP ${status}`);
  expect(screen.queryByTestId(command)).toBeNull();
});

it('rejects an empty or unsafe edit before attempting issuance', async () => {
  const request = vi.fn<WorkerGatewayRequester>(async (path) =>
    path === ops ? unavailable() : issued(),
  );
  await setup(request);
  for (const input of [
    '',
    'https://',
    'http://work.example.invalid',
    'ftp://work.example.invalid',
    'https://name:pass@work.example.invalid',
    `${manual}?a=1`,
    `${manual}#fragment`,
    `${manual}/bad\tpath`,
  ]) {
    await generate(input);
  }
  expect(request.mock.calls.map(([path]) => path)).toEqual([ops]);
});

it('does not post after unmount even when discovery ignores abort and returns 503', async () => {
  const pending = createDeferred<Response>();
  const request = vi
    .fn<WorkerGatewayRequester>()
    .mockResolvedValueOnce(unavailable())
    .mockReturnValueOnce(pending.promise);
  const { unmount } = await setup(request);
  await generate(manual);
  unmount();
  expect(request.mock.calls[1][1]?.signal?.aborted).toBe(true);
  await act(async () => pending.resolve(unavailable()));
  expect(request.mock.calls.map(([path]) => path)).toEqual([ops, ops]);
});

it('discards late issuance after a gateway change and clears credentials on close', async () => {
  const pending = createDeferred<Response>();
  const request = vi.fn<WorkerGatewayRequester>(async (path) =>
    path === ops ? unavailable() : pending.promise,
  );
  const { rerender, dialog } = await setup(request);
  await generate(manual);
  const next = 'https://next.example.invalid';
  rerender(dialog(next));
  expect(request.mock.calls[2][1]?.signal?.aborted).toBe(true);
  await act(async () => pending.resolve(issued()));
  expect(screen.queryByTestId(command)).toBeNull();
  expect(
    screen.getByLabelText<HTMLInputElement>('Worker gateway URL').value,
  ).toBe(next);
  await generate();
  expect(screen.getByRole('alert').textContent).toBe('HTTP 503');
  request.mockImplementation(async (path) =>
    path === ops ? unavailable() : issued(),
  );
  await generate(manual);
  expect(screen.getByTestId(command)).toBeTruthy();
  rerender(dialog(next, false));
  rerender(dialog(next));
  expect(screen.queryByTestId(command)).toBeNull();
});

it('cancels a pending request on manual address edit and blocks direct 503 default calls', async () => {
  const pending = createDeferred<Response>();
  const request = vi.fn<WorkerGatewayRequester>(async (path) =>
    path === ops ? unavailable() : pending.promise,
  );
  await setup(request);
  await generate(manual);
  const serverInput =
    screen.getByLabelText<HTMLInputElement>('Worker gateway URL');
  expect(serverInput.disabled).toBe(false);
  expect(
    screen
      .getByLabelText<HTMLInputElement>('Remote directory path')
      .closest('fieldset')?.disabled,
  ).toBe(true);
  fireEvent.change(serverInput, {
    target: { value: 'https://other.example.invalid' },
  });
  expect(request.mock.calls[2][1]?.signal?.aborted).toBe(true);
  await act(async () => pending.resolve(issued()));
  expect(screen.queryByTestId(command)).toBeNull();
  request.mockImplementation(async (path) =>
    path === ops ? unavailable() : issued(),
  );
  await generate('https://other.example.invalid');
  expect(screen.getByTestId(command).textContent).toContain(
    '--server https://other.example.invalid',
  );
  const direct = vi.fn<WorkerGatewayRequester>(async () => unavailable());
  await expect(
    createWorkerGatewayClient({ request: direct }).createEnrollmentToken(),
  ).rejects.toThrow('HTTP 503');
  expect(direct.mock.calls.map(([path]) => path)).toEqual([ops]);
});

it('surfaces the localized timeout message if issuance hangs', async () => {
  vi.useFakeTimers();
  try {
    const request = vi.fn<WorkerGatewayRequester>((path) =>
      path === ops ? Promise.resolve(unavailable()) : new Promise(() => {}),
    );
    await setup(request);
    await generate(manual);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(screen.getByRole('alert').textContent).toBe(
      'The worker gateway request timed out. Please try again.',
    );
    expect(screen.queryByTestId(command)).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});
