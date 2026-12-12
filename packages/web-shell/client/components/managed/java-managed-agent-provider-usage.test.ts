import { describe, expect, it, vi } from 'vitest';
import { createJavaManagedAgentProvider } from './java-managed-agent-provider';
import { diagnosticStats } from './managed-diagnostics.test-fixtures';
import { activityStatistics } from './managed-activity.test-fixtures';

function setup() {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const api = createJavaManagedAgentProvider({
    baseUrl: 'https://product.example',
    fetch,
  }).diagnostics!;
  return { api, fetch };
}

const options = { clientId: 'client', includeChildren: true };

describe('managed usage diagnostics', () => {
  it('requests subtree reads only when opted in and retries only the rejected field', async () => {
    const { api, fetch } = setup();
    fetch
      .mockResolvedValueOnce(Response.json(diagnosticStats))
      .mockResolvedValueOnce(Response.json(activityStatistics))
      .mockResolvedValueOnce(
        Response.json(
          { error: { message: 'Unrecognized field "includeChildren"' } },
          { status: 400 },
        ),
      )
      .mockResolvedValueOnce(Response.json(diagnosticStats))
      .mockResolvedValueOnce(Response.json(activityStatistics));
    const self = { clientId: 'client' };
    await api.getStatistics('s1', self);
    await api.getActivityStatistics!('s1', self);
    await api.getStatistics('s1', options);
    await api.getActivityStatistics!('s1', options);
    const root = { sessionId: 's1' };
    const subtree = { ...root, includeChildren: true };
    expect(
      fetch.mock.calls.map(([url, init]) => [
        new URL(String(url)).pathname.split('/').at(-2),
        JSON.parse(String(init?.body)),
      ]),
    ).toEqual([
      ['session-stats', root],
      ['session-activity-stats', root],
      ['session-stats', subtree],
      ['session-stats', root],
      ['session-activity-stats', subtree],
    ]);
  });

  it.each([
    [400, 'The request body is invalid.'],
    [400, 'Unknown field other'],
    [403, 'Unknown field includeChildren'],
  ] as const)('does not retry %i %s', async (status, message) => {
    const { api, fetch } = setup();
    fetch.mockResolvedValueOnce(
      Response.json({ error: { message } }, { status }),
    );
    await expect(api.getStatistics('s1', options)).rejects.toThrow(message);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('rejects foreign activity even for subtree requests', async () => {
    const { api, fetch } = setup();
    fetch.mockResolvedValueOnce(
      Response.json({ ...activityStatistics, sessionId: 'foreign' }),
    );
    await expect(api.getActivityStatistics!('s1', options)).rejects.toThrow(
      'identity mismatch',
    );
  });
});
