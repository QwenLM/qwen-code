/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { attachJsonlTranscriptWriter } from './agent-transcript.js';
import { AgentEventEmitter, AgentEventType } from './runtime/agent-events.js';

describe('what the transcript writer reports about a record it could not write', () => {
  let dir: string;
  let jsonlPath: string;

  beforeEach(() => {
    dir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'transcript-failure-')),
    );
    jsonlPath = path.join(dir, 'agent.jsonl');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const options = {
    agentId: 'agent-1',
    sessionId: 'session-1',
    cwd: '/repo',
    version: '1.0.0',
  };

  /** One answer of the agent, as the writer records it. */
  const answer = (emitter: AgentEventEmitter) =>
    emitter.emit(AgentEventType.ROUND_TEXT, {
      subagentId: 'agent-1',
      round: 1,
      text: 'Done.',
      thoughtText: '',
      timestamp: 1,
    });

  it('reports no failure while its records land', () => {
    const emitter = new AgentEventEmitter();
    const writer = attachJsonlTranscriptWriter(emitter, jsonlPath, options);
    answer(emitter);
    writer.cleanup();

    expect(writer.failed).toBe(false);
    expect(fs.readFileSync(jsonlPath, 'utf8')).toContain('Done.');
  });

  it('reports no failure before there is a record to write', () => {
    const emitter = new AgentEventEmitter();
    const writer = attachJsonlTranscriptWriter(emitter, jsonlPath, options);
    writer.cleanup();

    expect(writer.failed).toBe(false);
  });

  it('reports a failure when the transcript cannot be opened', () => {
    // The transcript's directory is a regular file, so no record can reach
    // the transcript however the suite's user is permitted.
    fs.writeFileSync(path.join(dir, 'blocked'), 'not a directory');
    jsonlPath = path.join(dir, 'blocked', 'agent.jsonl');
    const emitter = new AgentEventEmitter();
    const writer = attachJsonlTranscriptWriter(emitter, jsonlPath, options);
    try {
      answer(emitter);

      expect(writer.failed).toBe(true);
      expect(fs.existsSync(jsonlPath)).toBe(false);
    } finally {
      writer.cleanup();
    }
  });

  it('reports a failure when a record cannot be appended', () => {
    const emitter = new AgentEventEmitter();
    const writer = attachJsonlTranscriptWriter(emitter, jsonlPath, options);
    try {
      answer(emitter);
      // The transcript is open by now; every later write fails, as on a
      // full disk.
      vi.spyOn(fs, 'writeSync').mockImplementation(() => {
        throw Object.assign(new Error('ENOSPC: no space left on device'), {
          code: 'ENOSPC',
        });
      });
      answer(emitter);

      expect(writer.failed).toBe(true);
      expect(fs.readFileSync(jsonlPath, 'utf8').match(/Done\./g)).toHaveLength(
        1,
      );
    } finally {
      vi.restoreAllMocks();
      writer.cleanup();
    }
  });
});
