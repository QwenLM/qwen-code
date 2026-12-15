/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { runWithChatRecordingSuppressed } from '../utils/chat-recording-suppression-context.js';
import { subagentIdentityContext } from '../utils/subagentNameContext.js';
import {
  SessionRequestInspector,
  requestInspector,
  runWithRequestInspectorSuppressed,
} from './request-inspector.js';

function setup() {
  const config = { getSessionId: () => 'owner' };
  const inspector = new SessionRequestInspector(config, 'owner');
  const capture = (text = 'opaque') =>
    inspector.beginRequest({
      promptId: text,
      request: { model: text, contents: [{ role: 'user', parts: [{ text }] }] },
    });
  return { inspector, config, capture };
}

const compression = { originalTokenCount: 100, newTokenCount: 30 };

describe('request inspection', () => {
  it('binds to both owner object and current session, default off', () => {
    const { inspector, config, capture } = setup();
    expect(capture()).toBeUndefined();
    inspector.recordCompression(compression);
    expect(inspector.snapshot()).toMatchObject({
      enabled: false,
      requests: [],
      compressions: [],
    });
    expect(requestInspector(config)).toBe(inspector);
    expect(requestInspector({ ...config })).toBeUndefined();
    expect(requestInspector(config, 'other')).toBeUndefined();
    config.getSessionId = () => 'next';
    expect(requestInspector(config, 'owner')).toBeUndefined();
  });

  it('never returns arbitrary text even as a key, name, model, ID, MIME or message', () => {
    const { inspector } = setup();
    inspector.setEnabled(true);
    const text = 'UnlabelledPrivateCanary';
    const handle = inspector.beginRequest({
      promptId: text,
      request: {
        model: text,
        config: {
          systemInstruction: text,
          tools: [
            { functionDeclarations: [{ name: text, description: text }] },
          ],
        },
        contents: [
          { role: 'developer', parts: [{ text }] },
          {
            role: 'user',
            parts: [
              { text },
              { text, partMetadata: { future: true } },
              { inlineData: { mimeType: `image/${text}`, data: text } },
            ],
          },
          {
            role: 'model',
            parts: [
              { text, thought: true },
              { text, thoughtSignature: text },
              { text },
              { functionCall: { name: text, args: { [text]: text } } },
            ],
          },
          {
            role: 'user',
            parts: [
              { functionResponse: { name: text, response: { output: text } } },
            ],
          },
        ],
      },
    });
    handle!.finish('success', {
      promptTokenCount: 100,
      cachedContentTokenCount: 15,
    });
    const view = inspector.snapshot();
    expect(JSON.stringify(view)).not.toContain(text);
    const [r] = view.requests;
    expect(r.reportedUsage).toMatchObject({
      promptTokens: 100,
      cachedTokens: 15,
    });
    expect(r.entries.map((e) => e.kind)).toEqual([
      'system_instruction',
      'tool_declarations',
      'other_omitted',
      'user_message',
      'system_context',
      'media_attachment',
      'hidden_reasoning',
      'hidden_reasoning',
      'assistant_message',
      'tool_call',
      'tool_result',
    ]);
    for (const entry of r.entries) {
      expect(entry.visibility).toBe('metadata_only');
      expect(entry.fingerprint).toMatch(/^[a-f0-9]{24}$/);
    }
  });

  it('excludes suppressed, internal and child traffic', () => {
    const { inspector, capture } = setup();
    inspector.setEnabled(true);
    runWithChatRecordingSuppressed(capture);
    runWithRequestInspectorSuppressed(capture);
    subagentIdentityContext.run({ id: 'child', type: 'explore' }, () =>
      capture(),
    );
    capture('side-query:chat-compression');
    expect(inspector.snapshot().requests).toEqual([]);
  });

  it('rotates identities, cancels late completion and wipes on close', () => {
    const { inspector, capture } = setup();
    inspector.setEnabled(true);
    const first = capture()!;
    const fingerprint = () =>
      inspector.snapshot().requests[0].entries[0].fingerprint;
    const old = fingerprint();
    inspector.clear();
    capture();
    first.finish('success');
    expect(fingerprint()).not.toBe(old);
    expect(inspector.snapshot().requests[0].outcome).toBe('in_flight');
    expect(inspector.setEnabled(false)).toMatchObject({
      enabled: false,
      requests: [],
      estimatedMemoryBytes: 0,
    });
    inspector.dispose();
    expect(inspector.setEnabled(true).enabled).toBe(false);
  });

  it('requires retained samples on both sides of a real event', () => {
    const { inspector, capture } = setup();
    inspector.setEnabled(true);
    inspector.recordCompression(compression);
    capture('before');
    inspector.recordCompression(compression);
    const events = () => inspector.snapshot().compressions;
    expect(events().map((e) => e.evidenceStatus)).toEqual([
      'missing_before_request',
      'awaiting_after_request',
    ]);
    capture('after');
    expect(events()[1]).toMatchObject({
      beforeRequestSeq: 1,
      afterRequestSeq: 2,
      evidenceStatus: 'ready',
    });
    for (let i = 0; i < 12; i++) capture();
    expect(events()[1].evidenceStatus).toBe('before_evicted');
    expect(inspector.snapshot().requests).toHaveLength(12);
  });

  it('bounds retained entries and bytes', () => {
    const { inspector } = setup();
    inspector.setEnabled(true);
    for (let i = 0; i < 15; i++)
      inspector.beginRequest({
        promptId: 'p',
        request: {
          model: 'm',
          contents: [
            {
              role: 'user',
              parts: Array.from({ length: 100 }, () => ({ text: 'x' })),
            },
          ],
        },
      });
    const view = inspector.snapshot();
    expect(view.requests[0].entries).toHaveLength(80);
    expect(view.requests[0].entriesTruncated).toBe(true);
    expect(view.estimatedMemoryBytes).toBeLessThanOrEqual(262144);
    expect(view.truncated).toBe(true);
  });
});
