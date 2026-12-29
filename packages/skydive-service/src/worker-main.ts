import { setTimeout as delay } from 'node:timers/promises';
import { isAbsolute } from 'node:path';
import { dispose } from '@livekit/rtc-node';
import {
  bailianDestination,
  call,
  credentialPattern,
  endpoint,
  readTicket,
} from './protocol.js';
import { runRoomWorker } from './worker.js';

const gateway = endpoint(process.env['SKYDIVE_GATEWAY_URL'] ?? '', 'https:');
const liveKitUrl = endpoint(process.env['SKYDIVE_LIVEKIT_URL'] ?? '', 'wss:');
const credential = process.env['SKYDIVE_WORKER_TOKEN'] ?? '';
if (!credentialPattern.test(credential))
  throw new Error('Worker credential is required');
const host = process.env['SKYDIVE_MODEL_API_HOST'];
const key = process.env['SKYDIVE_MODEL_API_KEY'];
const python = process.env['SKYDIVE_MODEL_PYTHON'];
const model =
  host && key && python && isAbsolute(python)
    ? {
        destination: bailianDestination(host),
        key,
        python,
        microphone: process.env['SKYDIVE_ALLOW_MICROPHONE'] === '1',
        playback: process.env['SKYDIVE_ALLOW_PLAYBACK'] === '1',
        lineInk: process.env['SKYDIVE_ALLOW_LINE_INK'] === '1',
      }
    : undefined;
if ((host || key || python) && !model)
  throw new Error('Incomplete model transport configuration');
const controller = new AbortController();
const { signal } = controller;
for (const name of ['SIGINT', 'SIGTERM'] as const)
  process.once(name, () => controller.abort());

try {
  while (!signal.aborted) {
    const response = await call(
      gateway,
      credential,
      '/v1/worker/claim',
      'POST',
    ).catch(() => undefined);
    if (response?.status === 401 || response?.status === 403)
      throw new Error('Worker authentication rejected');
    if (response?.status === 200) {
      try {
        const ticket = await readTicket(
          response,
          liveKitUrl,
          model?.destination,
        );
        await runRoomWorker(gateway, credential, ticket, signal, { model });
      } catch {
        if (!signal.aborted)
          process.stderr.write('Skydive room lease ended.\n');
      }
    }
    await delay(500, undefined, { signal }).catch(() => {});
  }
} finally {
  await dispose();
}
