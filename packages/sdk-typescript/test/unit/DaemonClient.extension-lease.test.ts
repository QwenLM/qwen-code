/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, it, expect, onTestFinished, vi } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';
import { DaemonCapabilityMissingError } from '../../src/daemon/types.js';

function recordingFetch(reply: (req: { url: string }) => Response) {
  const fetch = vi.fn<typeof globalThis.fetch>(async (input) =>
    reply({ url: input instanceof Request ? input.url : String(input) }),
  );
  return { fetch, calls: fetch.mock.calls };
}

describe('caller-supplied prompt IDs', () => {
  it('replays the original cursor on a low-level blocking retry', async () => {
    const promptId = 'b6d907a6-f0ab-44e0-8f45-86ddfa28ba68';
    const { fetch, calls } = recordingFetch(({ url }) => {
      if (url.endsWith('/capabilities'))
        return Response.json({ features: ['caller_prompt_id'] });
      if (url.endsWith('/prompt'))
        return Response.json(
          { promptId, lastEventId: 5, deduplicated: true },
          { status: 202 },
        );
      return new Response(
        `id: 6\nevent: turn_complete\ndata: {"id":6,"v":1,"type":"turn_complete","data":{"promptId":"${promptId}","stopReason":"end_turn"}}\n\n`,
        { headers: { 'Content-Type': 'text/event-stream' } },
      );
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    onTestFinished(() => client.dispose());
    await expect(client.prompt('s', { promptId, prompt: [] })).resolves.toEqual(
      { stopReason: 'end_turn' },
    );
    expect(JSON.parse(String(calls[1]?.[1]?.body)).promptId).toBe(promptId);
    expect(new Headers(calls[2]?.[1]?.headers).get('Last-Event-ID')).toBe('5');
  });

  it.each(['prompt', 'promptNonBlocking'] as const)(
    'checks support before %s and verifies the receipt',
    async (method) => {
      const promptId = 'b6d907a6-f0ab-44e0-8f45-86ddfa28ba68';
      for (const supported of [false, true]) {
        const { fetch, calls } = recordingFetch(({ url }) =>
          url.endsWith('/capabilities')
            ? Response.json({ features: supported ? ['caller_prompt_id'] : [] })
            : Response.json(
                { promptId: 'unexpected', lastEventId: 0 },
                { status: 202 },
              ),
        );
        const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
        onTestFinished(() => client.dispose());
        await expect(
          client[method]('s', { promptId, prompt: [] }),
        ).rejects.toThrow(
          supported ? 'requested promptId' : 'caller_prompt_id',
        );
        expect(calls).toHaveLength(supported ? 2 : 1);
      }
    },
  );
});

describe('extension generation admission', () => {
  it.each(['prompt', 'promptNonBlocking'] as const)(
    'rejects obsolete snapshot constraints before %s reaches an older server',
    async (method) => {
      const fetch = vi.fn<typeof globalThis.fetch>(async () =>
        Response.json({}),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      onTestFinished(() => client.dispose());
      for (const options of [
        { pinSkills: true },
        { expectedSkillDigest: 'a'.repeat(64) },
        { requireSessionSkillEffects: true },
      ]) {
        const request = { prompt: [], ...options };
        await expect(client[method]('s', request)).rejects.toThrow(
          'Skill snapshots',
        );
      }
      expect(fetch).not.toHaveBeenCalled();
    },
  );
  it('requires a usable event cursor and prompt identity in a pinned acceptance', async () => {
    for (const receipt of [
      { lastEventId: 0 },
      { promptId: 'p', lastEventId: -1 },
    ]) {
      const { fetch } = recordingFetch((req) =>
        req.url.endsWith('/capabilities')
          ? Response.json({
              features: [
                'turn_extension_store_lease',
                'turn_extension_lease_only',
              ],
            })
          : Response.json(
              { ...receipt, extensionGeneration: 7 },
              { status: 202 },
            ),
      );
      await expect(
        new DaemonClient({
          baseUrl: 'http://daemon',
          fetch,
        }).promptNonBlocking('s', {
          pinExtensions: true,
          expectedExtensionGeneration: 7,
          prompt: [{ type: 'text', text: 'test' }],
        }),
      ).rejects.toThrow('usable pinned prompt receipt');
    }
  });

  it('requires explicit lease-only support and checks generation without a Skill digest', async () => {
    const body = {
      prompt: [{ type: 'text' as const, text: 'hi' }],
      pinExtensions: true,
      expectedExtensionGeneration: 0,
    };
    const features = ['turn_extension_store_lease'];
    let generation = 0;
    let status = 202;
    const { fetch, calls } = recordingFetch((req) =>
      req.url.endsWith('/capabilities')
        ? Response.json({ features })
        : Response.json(
            {
              promptId: 'p',
              lastEventId: 0,
              extensionGeneration: generation,
            },
            { status },
          ),
    );
    const client = () => new DaemonClient({ baseUrl: 'http://daemon', fetch });
    await expect(client().promptNonBlocking('s', body)).rejects.toBeInstanceOf(
      DaemonCapabilityMissingError,
    );
    expect(calls).toHaveLength(1);
    features.push('turn_extension_lease_only');
    await expect(client().promptNonBlocking('s', body)).resolves.toMatchObject({
      extensionGeneration: 0,
    });
    generation++;
    await expect(client().promptNonBlocking('s', body)).rejects.toThrow(
      'extension generation',
    );
    status = 200;
    generation = 0;
    await expect(client().promptNonBlocking('s', body)).rejects.toThrow(
      'extension generation admission',
    );
    await expect(client().prompt('s', body)).rejects.toThrow(
      'extension generation admission',
    );
  });

  it('rejects inconsistent resource pinning before contacting a legacy daemon', async () => {
    const { fetch, calls } = recordingFetch(() => Response.json({}));
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const prompt = [{ type: 'text' as const, text: 'test' }];
    for (const options of [
      { pinExtensions: true, expectedExtensionGeneration: -1 },
      { pinExtensions: true },
      { expectedExtensionGeneration: 1 },
    ]) {
      await expect(
        client.promptNonBlocking('s-1', { prompt, ...options }),
      ).rejects.toThrow();
      await expect(
        client.prompt('s-1', { prompt, ...options }),
      ).rejects.toThrow();
    }
    expect(calls).toHaveLength(0);
  });
});
