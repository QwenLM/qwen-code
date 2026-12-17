/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  request,
  createServeApp,
  stopCreatedApps,
  fakeBridge,
  baseOpts,
} from './__tests__/server-test-fixture.js';
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { it, expect, vi } from 'vitest';

it('auto-records prompt, mid-turn-message, and shell inputs into workspace input history', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'qwen-input-hist-'));
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'workspace');
  await fsp.mkdir(home, { recursive: true });
  await fsp.mkdir(workspace, { recursive: true });
  vi.stubEnv('QWEN_HOME', home);
  const bridge = fakeBridge({
    enqueueMidTurnImpl: (_sessionId, message, _context, messageId) =>
      message === 'rejected mid turn'
        ? { accepted: false }
        : { accepted: true, messageId: messageId ?? 'mid-default' },
    getMidTurnMessagesImpl: () => ({
      messages: [],
      settledMessageIds: ['replayed-id'],
      promotedMessageIds: [],
    }),
  });
  const app = createServeApp(
    { ...baseOpts, token: 'tkn', workspace, enableSessionShell: true },
    undefined,
    { bridge },
  );
  try {
    const created = await request(app)
      .post('/session')
      .set('Authorization', 'Bearer tkn')
      .set('Host', '127.0.0.1:4170')
      .set('X-Qwen-Client-Id', 'desktop-client')
      .send({ cwd: workspace });
    expect(created.status).toBe(200);
    const sessionId = created.body.sessionId as string;

    // 1. Prompt with submittedPrompt metadata records the user-typed original.
    await request(app)
      .post(`/session/${sessionId}/prompt`)
      .set('Authorization', 'Bearer tkn')
      .set('Host', '127.0.0.1:4170')
      .set('X-Qwen-Client-Id', 'desktop-client')
      .send({
        prompt: [{ type: 'text', text: 'expanded file contents' }],
        _meta: { 'qwen.submittedPrompt': 'check @src/a.ts' },
      })
      .expect(202);

    // 2. Host-generated prompts explicitly opt out of composer history.
    await request(app)
      .post(`/session/${sessionId}/prompt`)
      .set('Authorization', 'Bearer tkn')
      .set('Host', '127.0.0.1:4170')
      .set('X-Qwen-Client-Id', 'desktop-client')
      .send({
        prompt: [{ type: 'text', text: 'scheduled command' }],
        suppressInputHistory: true,
      })
      .expect(202);

    // 3. A normal prompt without optional metadata is still recorded.
    await request(app)
      .post(`/session/${sessionId}/prompt`)
      .set('Authorization', 'Bearer tkn')
      .set('Host', '127.0.0.1:4170')
      .set('X-Qwen-Client-Id', 'desktop-client')
      .send({ prompt: [{ type: 'text', text: 'normal user prompt' }] })
      .expect(202);

    // 4. Channel-marked prompt must NOT enter composer input history.
    await request(app)
      .post(`/session/${sessionId}/prompt`)
      .set('Authorization', 'Bearer tkn')
      .set('Host', '127.0.0.1:4170')
      .set('X-Qwen-Client-Id', 'desktop-client')
      .send({
        prompt: [{ type: 'text', text: 'external channel message' }],
        _meta: { 'qwen.channel.prompt': true },
      })
      .expect(202);

    const answer =
      '<ask_user_reply>{"toolUseId":"ask","answers":[{"questionIndex":0,"answer":"Customers"}]}</ask_user_reply>';
    for (const route of ['mid-turn-message', 'prompt']) {
      await request(app)
        .post(`/session/${sessionId}/${route}`)
        .set('Authorization', 'Bearer tkn')
        .set('Host', '127.0.0.1:4170')
        .set('X-Qwen-Client-Id', 'desktop-client')
        .send(
          route === 'prompt'
            ? { prompt: [{ type: 'text', text: answer }] }
            : { message: answer, messageId: 'async-reply' },
        )
        .expect(route === 'prompt' ? 202 : 200);
    }

    // 5. Mid-turn message records into prompt history.
    await request(app)
      .post(`/session/${sessionId}/mid-turn-message`)
      .set('Authorization', 'Bearer tkn')
      .set('Host', '127.0.0.1:4170')
      .set('X-Qwen-Client-Id', 'desktop-client')
      .send({ message: '  follow up mid turn  ', messageId: 'fresh-id' })
      .expect(200);
    await request(app)
      .post(`/session/${sessionId}/mid-turn-message`)
      .set('Authorization', 'Bearer tkn')
      .set('Host', '127.0.0.1:4170')
      .set('X-Qwen-Client-Id', 'desktop-client')
      .send({ message: 'rejected mid turn' })
      .expect(200)
      .expect((response) => {
        expect(response.body.accepted).toBe(false);
      });
    await request(app)
      .post(`/session/${sessionId}/mid-turn-message`)
      .set('Authorization', 'Bearer tkn')
      .set('Host', '127.0.0.1:4170')
      .set('X-Qwen-Client-Id', 'desktop-client')
      .send({
        message: 'different text from the replayed id',
        messageId: 'replayed-id',
      })
      .expect(200)
      .expect((response) => {
        expect(response.body).toEqual({
          accepted: true,
          messageId: 'replayed-id',
        });
      });

    // 6. Shell command records into shell history.
    await request(app)
      .post(`/session/${sessionId}/shell`)
      .set('Authorization', 'Bearer tkn')
      .set('Host', '127.0.0.1:4170')
      .set('X-Qwen-Client-Id', 'desktop-client')
      .send({ command: 'git status' })
      .expect(200);

    await vi.waitFor(async () => {
      const promptHist = await request(app)
        .get('/workspace/input-history?kind=prompt')
        .set('Authorization', 'Bearer tkn')
        .set('Host', '127.0.0.1:4170');
      expect(promptHist.status).toBe(200);
      expect(promptHist.body.entries).toEqual([
        'check @src/a.ts',
        'normal user prompt',
        'follow up mid turn',
      ]);

      const shellHist = await request(app)
        .get('/workspace/input-history?kind=shell')
        .set('Authorization', 'Bearer tkn')
        .set('Host', '127.0.0.1:4170');
      expect(shellHist.status).toBe(200);
      expect(shellHist.body.entries).toEqual(['git status']);
    });
  } finally {
    await stopCreatedApps();
    vi.unstubAllEnvs();
    await fsp.rm(root, { recursive: true, force: true });
  }
});
