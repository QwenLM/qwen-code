import { createGateway } from './gateway.js';
import { bailianDestination } from './protocol.js';

const port = Number(process.env['SKYDIVE_GATEWAY_PORT'] ?? '8799');
if (!Number.isInteger(port) || port < 1024 || port > 65535)
  throw new Error('Invalid gateway port');

const host = process.env['SKYDIVE_MODEL_API_HOST'];
const gateway = createGateway({
  liveKitUrl: process.env['SKYDIVE_LIVEKIT_URL'] ?? '',
  apiKey: process.env['SKYDIVE_LIVEKIT_API_KEY'] ?? '',
  apiSecret: process.env['SKYDIVE_LIVEKIT_API_SECRET'] ?? '',
  deviceToken: process.env['SKYDIVE_DEVICE_TOKEN'] ?? '',
  workerToken: process.env['SKYDIVE_WORKER_TOKEN'] ?? '',
  modelDestination: host ? bailianDestination(host) : undefined,
  allowMicrophone: process.env['SKYDIVE_ALLOW_MICROPHONE'] === '1',
  allowPlayback: process.env['SKYDIVE_ALLOW_PLAYBACK'] === '1',
  allowLineInk: process.env['SKYDIVE_ALLOW_LINE_INK'] === '1',
});
await gateway.recover();
gateway.server.listen(port, '127.0.0.1');
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void gateway.stop().catch(() => {
      process.stderr.write('Skydive gateway could not reclaim its room.\n');
      process.exitCode = 1;
    });
  });
}
