type Translate = (
  key: string,
  vars?: Record<string, string | number>,
) => string;

// Shares the status line's localized units (stream.duration) so a cancelled
// turn reads the same in the transcript as it did while streaming.
export function formatTurnDuration(ms: number, t: Translate): string {
  const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
  return t('stream.duration', {
    hours: Math.floor(totalSeconds / 3600),
    minutes: Math.floor((totalSeconds % 3600) / 60),
    seconds: totalSeconds % 60,
  });
}
