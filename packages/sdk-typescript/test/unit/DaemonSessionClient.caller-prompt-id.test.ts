/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { it, expect, vi } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';
import { DaemonSessionClient } from '../../src/daemon/DaemonSessionClient.js';

it('keeps caller IDs on the admission-only path even with a live subscription', async () => {
  const promptId = 'b6d907a6-f0ab-44e0-8f45-86ddfa28ba68';
  const req = { promptId, prompt: [] };
  let posts = 0;
  let close: (() => void) | undefined;
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.endsWith('/events')) {
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            close = () => controller.close();
            controller.enqueue(new TextEncoder().encode(': keepalive\n\n'));
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      );
    }
    if (url.pathname.endsWith('/capabilities'))
      return Response.json({ features: ['caller_prompt_id'] });
    expect(url.pathname).toBe('/session/s-1/prompt');
    expect(JSON.parse(String(init?.body))).toMatchObject(req);
    return Response.json(
      {
        promptId,
        lastEventId: 3,
        eventEpoch: 'epoch',
        deduplicated: posts++ > 0,
      },
      { status: 202 },
    );
  });
  const calls = fetch.mock.calls;
  const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
  const session = new DaemonSessionClient({
    client,
    session: {
      sessionId: 's-1',
      workspaceCwd: '/work/a',
      attached: true,
      clientId: 'client-1',
    },
  });
  const abort = new AbortController();
  const pump = session.events({ signal: abort.signal });
  const ready = pump.next();
  try {
    await vi.waitFor(() => expect(close).toBeDefined());
    const before = calls.length;
    await Promise.all(
      [1, 2].map(() =>
        expect(session.prompt(req)).rejects.toThrow('submitPrompt'),
      ),
    );
    expect(calls).toHaveLength(before);
    const receipts = await Promise.all([
      session.submitPrompt(req),
      session.submitPrompt(req),
    ]);
    expect(receipts.map((r) => r.promptId)).toEqual([promptId, promptId]);
    expect(receipts.filter((r) => r.deduplicated)).toHaveLength(1);
    expect(posts).toBe(2);
  } finally {
    close?.();
    abort.abort();
    await ready.catch(() => {});
    await pump.return?.(undefined);
    client.dispose();
  }
});
