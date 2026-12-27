/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { WorkspaceGenerationClosedError } from '../workspace-registry.js';
import { makeQualifiedApp } from './workspace-settings.test-helpers.js';

describe('POST /workspaces/:workspace/settings/vision-bridge live sync', () => {
  it('returns 200 with requiresRestart when vision-bridge vision model sync fails', async () => {
    const { app, reloadModelProviders, publishWorkspaceEvent } =
      makeQualifiedApp();
    reloadModelProviders.mockResolvedValueOnce({ status: 'failed' });
    const response = await request(app)
      .post('/workspaces/primary/settings/vision-bridge')
      .send({ model: 'openai:qwen-vl', timeoutMs: 45_000 });
    expect(response.status).toBe(200);
    expect(response.body.requiresRestart).toBe(true);
    expect(publishWorkspaceEvent).toHaveBeenCalledTimes(2);
  });

  it('returns 200 with requiresRestart when vision-bridge sync rejects with a generic error', async () => {
    const { app, reloadModelProviders, publishWorkspaceEvent } =
      makeQualifiedApp();
    reloadModelProviders.mockRejectedValueOnce(new Error('sync unavailable'));
    const response = await request(app)
      .post('/workspaces/primary/settings/vision-bridge')
      .send({ model: 'openai:qwen-vl', timeoutMs: 45_000 });
    expect(response.status).toBe(200);
    expect(response.body.requiresRestart).toBe(true);
    expect(publishWorkspaceEvent).toHaveBeenCalledTimes(2);
  });

  it('returns 503 without broadcasting when vision-bridge sync rejects with generation closed', async () => {
    const { app, reloadModelProviders, publishWorkspaceEvent } =
      makeQualifiedApp();
    reloadModelProviders.mockRejectedValueOnce(
      new WorkspaceGenerationClosedError(),
    );
    const response = await request(app)
      .post('/workspaces/primary/settings/vision-bridge')
      .send({ model: 'openai:qwen-vl', timeoutMs: 45_000 });
    expect(response.status).toBe(503);
    expect(response.body).toMatchObject({
      code: 'workspace_runtime_unavailable',
    });
    expect(publishWorkspaceEvent).not.toHaveBeenCalled();
  });

  it('returns 503 without broadcasting when the generation closes after vision-bridge sync', async () => {
    let assertCalls = 0;
    const { app, reloadModelProviders, publishWorkspaceEvent } =
      makeQualifiedApp({
        generationGuard: {
          assertOpen: () => {
            assertCalls += 1;
            if (assertCalls >= 2) throw new WorkspaceGenerationClosedError();
          },
        },
      });
    const response = await request(app)
      .post('/workspaces/primary/settings/vision-bridge')
      .send({ model: 'openai:qwen-vl', timeoutMs: 45_000 });
    expect(response.status).toBe(503);
    expect(response.body).toMatchObject({
      code: 'workspace_runtime_unavailable',
    });
    expect(reloadModelProviders).toHaveBeenCalledOnce();
    expect(publishWorkspaceEvent).not.toHaveBeenCalled();
  });
});
