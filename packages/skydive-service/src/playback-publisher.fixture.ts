import { once } from 'node:events';
import { dispose } from '@livekit/rtc-node';
import { openRoomDevice } from './device.js';
import type { RoomDeviceConfig, RoomDeviceEvent } from './device.js';
import { pattern } from './second-hop.fixture.js';

export type PlaybackCommand =
  | { kind: 'frame'; swapped: boolean; sequence: number }
  | { kind: 'mute' }
  | { kind: 'cancel'; responseId: string };

export type PlaybackPublisherEvent = RoomDeviceEvent | { kind: 'consumed' };

const [config] = (await once(process, 'message')) as [RoomDeviceConfig];
const stop = new AbortController();
process.once('disconnect', () => stop.abort());

function emit(event: PlaybackPublisherEvent) {
  if (process.connected) process.send?.(event, () => {});
}

const device = openRoomDevice(config, stop.signal, emit);
process.on('message', (message: PlaybackCommand) => {
  const run = async () => {
    switch (message.kind) {
      case 'frame':
        await device.push(
          pattern(message.swapped),
          performance.now(),
          1,
          message.sequence * 125_000,
        );
        break;
      case 'mute':
        await device.mutePlayback();
        break;
      case 'cancel':
        await device.cancelResponse(message.responseId);
        break;
      default:
        break;
    }
    emit({ kind: 'consumed' });
  };
  void run().catch(() => {
    if (!stop.signal.aborted) process.exitCode = 1;
    stop.abort();
  });
});

try {
  await device.done;
} catch (error) {
  if (!stop.signal.aborted) throw error;
} finally {
  if (process.connected) process.disconnect?.();
  await dispose();
}
