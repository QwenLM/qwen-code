type Sample = {
  executionId: string;
  at: number;
  success: boolean;
  ttftMs?: number;
};
const samples = new Map<string, Sample[]>();
const windowMs = 30 * 60_000;
const listeners = new Set<() => void>();

export function subscribeChannels(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
export function notifyChannels() {
  for (const listener of listeners) listener();
}

export function validChannelKey(value: unknown) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
    ? value
    : undefined;
}

export function recordChannelSample(raw: Record<string, unknown> | undefined) {
  if (!raw) return;
  const { executionId, at, success, ttftMs } = raw;
  const key = validChannelKey(raw['channelKey']);
  const now = Date.now();
  if (
    !key ||
    typeof executionId !== 'string' ||
    !/^[a-f0-9-]{36}$/.test(executionId) ||
    typeof success !== 'boolean' ||
    typeof at !== 'number' ||
    !Number.isSafeInteger(at) ||
    at <= now - windowMs ||
    at > now + 60_000
  )
    return;
  const recent = samples.get(key) ?? [];
  if (recent.some((s) => s.executionId === executionId)) return;
  const timing =
    success &&
    typeof ttftMs === 'number' &&
    Number.isSafeInteger(ttftMs) &&
    ttftMs >= 0
      ? ttftMs
      : undefined;
  samples.delete(key);
  samples.set(
    key,
    [...recent, { executionId, at, success, ttftMs: timing }]
      .sort((a, b) => b.at - a.at)
      .slice(0, 20),
  );
  if (samples.size > 128) samples.delete(samples.keys().next().value!);
  notifyChannels();
}

export function channelHealth(key: string) {
  const cutoff = Date.now() - windowMs;
  const recent = (samples.get(key) ?? []).filter((s) => s.at > cutoff);
  const count = recent.length;
  if (count < 3) return { count };
  const successes = recent.filter((s) => s.success);
  const timings = successes.flatMap((s) => s.ttftMs ?? []);
  return {
    count,
    rate: Math.round((100 * successes.length) / count),
    ms: timings.length
      ? Math.round(timings.reduce((a, b) => a + b, 0) / timings.length)
      : undefined,
  };
}
