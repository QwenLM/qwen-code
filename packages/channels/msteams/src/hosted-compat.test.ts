import { describe, expect, it, vi } from 'vitest';

vi.mock('@qwen-code/channel-base', () => ({
  ChannelBase: class {},
  getGlobalQwenDir: () => '/unused',
}));
vi.mock('./managed-msteams-adapter.js', () => {
  throw new Error('managed adapter must load lazily');
});
vi.mock('./managed-msteams-deps.js', () => {
  throw new Error('managed deps must load lazily');
});

describe('Microsoft Teams legacy peer import', () => {
  it('imports the package entry without newer channel-base managed exports', async () => {
    const mod = await import('./index.js');
    expect(mod.plugin.channelType).toBe('msteams');
    expect(typeof mod.plugin.createChannel).toBe('function');
    expect(typeof mod.plugin.createManagedAdapter).toBe('function');
  });
});
