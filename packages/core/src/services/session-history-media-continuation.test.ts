/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Part } from '@google/genai';
import { Storage } from '../config/storage.js';
import type { ChatRecord } from './chatRecordingService.js';
import { SessionHistoryService } from './session-history-service.js';
import { SessionTranscriptReader } from './session-transcript-reader.js';

describe('session history media continuations', () => {
  const redactionTruncation = '[Recorded text truncated during redaction]';
  let runtime: string;
  let workspace: string;
  let transcript: string;
  let sessionId: string;
  let service: SessionHistoryService;
  let tail: string | null;
  const signal = new AbortController().signal;

  beforeEach(async () => {
    runtime = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-media-continuation-'),
    );
    workspace = path.join(runtime, 'workspace');
    sessionId = randomUUID();
    tail = null;
    const storage = new Storage(workspace, runtime);
    transcript = path.join(
      storage.getProjectDir(),
      'chats',
      `${sessionId}.jsonl`,
    );
    await fs.mkdir(path.dirname(transcript), { recursive: true });
    const reader = new SessionTranscriptReader(workspace, undefined, runtime);
    service = new SessionHistoryService(
      () => reader,
      sessionId,
      () => 10000,
    );
  });

  afterEach(async () => {
    await fs.rm(runtime, { recursive: true, force: true });
  });

  async function append(type: ChatRecord['type'], part: Part) {
    const uuid = randomUUID();
    const record: ChatRecord = {
      uuid,
      parentUuid: tail,
      sessionId,
      type,
      timestamp: new Date().toISOString(),
      cwd: workspace,
      version: 'test',
      message: { role: type === 'assistant' ? 'model' : 'user', parts: [part] },
    };
    await fs.appendFile(transcript, JSON.stringify(record) + '\n');
    tail = uuid;
    return `${uuid}:0`;
  }

  function textProjection(
    kind: 'text' | 'call' | 'response' | 'nested-json',
    text: string,
  ): Part {
    const value = { output: text, evidence: 'OUTSIDE_JSON_EVIDENCE' };
    if (kind === 'text') return { text };
    if (kind === 'call')
      return { functionCall: { name: 'read_file', args: value } };
    if (kind === 'response')
      return { functionResponse: { name: 'read_file', response: value } };
    return { text: JSON.stringify(value) };
  }

  async function projectionViolations(
    part: Part,
    canary: string,
    evidence: string[],
    marker: string | false = '[Recorded media omitted]',
  ) {
    const ref = await append(
      part.functionResponse ? 'tool_result' : 'user',
      part,
    );
    const violations: string[] = [];
    for (const request of [
      { action: 'list' as const },
      { action: 'read' as const, ref },
      { action: 'search' as const, query: evidence[0] },
    ]) {
      const result = await service.query(request, signal);
      if (result.includes(canary)) violations.push(`${request.action}: leaked`);
      if (marker && request.action !== 'search' && !result.includes(marker))
        violations.push(`${request.action}: no omission marker`);
      if (
        marker === redactionTruncation &&
        !JSON.parse(result).notice.includes('Redaction was incomplete')
      )
        violations.push(`${request.action}: no incomplete-redaction notice`);
      for (const retained of request.action === 'search'
        ? evidence.slice(0, 1)
        : evidence) {
        if (!result.includes(retained))
          violations.push(`${request.action}: lost ${retained}`);
      }
    }
    const search = JSON.parse(
      await service.query({ action: 'search', query: canary }, signal),
    );
    if (search.entries.length) violations.push('search: payload matched');
    return violations;
  }

  it('keeps an ordinary recovery key searchable', async () => {
    await append('user', { text: 'RECOVERY_KEY_12345' });
    const result = await service.query(
      { action: 'search', query: 'RECOVERY_KEY_12345' },
      signal,
    );
    expect(JSON.parse(result).entries).toHaveLength(1);
    expect(result).toContain('RECOVERY_KEY_12345');
    expect(result).not.toContain('[Recorded media omitted]');
  });

  for (const priorMedia of [false, true]) {
    it.each(['text', 'call', 'response', 'nested-json'] as const)(
      `keeps malformed media-free text in %s with prior media ${priorMedia}`,
      async (kind) => {
        const prefix = priorMedia
          ? '{"inline_data":{"data":"R14_MEDIA_CANARY"}} '
          : '';
        const text =
          prefix +
          'CLEAN_PREFIX_EVIDENCE steps: ' +
          Array.from({ length: 5 }, (_, i) => `arr[${i}`).join(' then ') +
          ' ordinary tail'.repeat(40);
        const ref = await append(
          kind === 'response' ? 'tool_result' : 'user',
          textProjection(kind, text),
        );
        const violations: string[] = [];
        for (const request of [
          { action: 'list' as const },
          { action: 'read' as const, ref },
          { action: 'search' as const, query: 'CLEAN_PREFIX_EVIDENCE' },
        ]) {
          const result = await service.query(request, signal);
          if (!result.includes('CLEAN_PREFIX_EVIDENCE'))
            violations.push(`${request.action}: clean prefix lost`);
          if (result.includes('R14_MEDIA_CANARY'))
            violations.push(`${request.action}: earlier media leaked`);
          if (request.action === 'read') {
            expect(JSON.parse(result).entries[0].truncated).toBeUndefined();
            expect(result).toContain('ordinary tail');
            expect(result.includes('[Recorded media omitted]')).toBe(
              priorMedia,
            );
          }
        }
        expect(violations).toEqual([]);
      },
    );
  }

  it('finds trailing evidence in a long media-free malformed log', async () => {
    const text =
      Array.from(
        { length: 70 },
        (_, line) =>
          `ERROR record[${line} field[${line} ended without a closing delimiter`,
      ).join('\n') + '\nCONFIRMED_RECOVERY_EVIDENCE';
    const ref = await append('tool_result', { text });
    const chunks: string[] = [];
    let start: number | undefined = 0;
    for (let page = 0; page < 8 && start !== undefined; page++) {
      const result = JSON.parse(
        await service.query({ action: 'read', ref, start }, signal),
      );
      expect(result.notice).not.toContain('Redaction was incomplete');
      const entry = result.entries[0];
      chunks.push(entry.text);
      if (entry.nextStart !== undefined)
        expect(entry.nextStart).toBeGreaterThan(start);
      start = entry.nextStart;
    }
    expect(start).toBeUndefined();
    expect(chunks.join('')).toBe(text);
    const search = JSON.parse(
      await service.query(
        { action: 'search', query: 'CONFIRMED_RECOVERY_EVIDENCE' },
        signal,
      ),
    );
    expect(search.entries).toHaveLength(1);
  });

  it.each(['text', 'call', 'response', 'nested-json'] as const)(
    'R14 keeps balanced media-free prose intact in %s',
    async (kind) => {
      const text =
        'CLEAN_PREFIX_EVIDENCE steps: ' +
        Array.from({ length: 5 }, (_, i) => `arr[${i}]`).join(' then ') +
        ' ordinary tail'.repeat(40) +
        ' ORDINARY_TAIL_RECOVERY';
      const part = textProjection(kind, text);
      const ref = await append(
        kind === 'response' ? 'tool_result' : 'user',
        part,
      );
      const result = JSON.parse(
        await service.query({ action: 'read', ref }, signal),
      );
      const expected =
        kind === 'text' || kind === 'nested-json'
          ? part.text
          : `read_file\n${JSON.stringify({ output: text, evidence: 'OUTSIDE_JSON_EVIDENCE' })}`;
      expect(result.entries[0].text).toBe(expected);
      expect(
        JSON.parse(
          await service.query(
            { action: 'search', query: 'ORDINARY_TAIL_RECOVERY' },
            signal,
          ),
        ).entries,
      ).toHaveLength(1);
    },
  );

  const truncatedPayload = 'R13TRUNCATEDCANARY' + 'A'.repeat(12000);
  const encodedContainer = JSON.stringify(
    `{"inline_data":{"mime_type":"image/png","data":"${truncatedPayload}"},` +
      '"evidence":"CLOSED_SIBLING_EVIDENCE"}',
  );
  const truncatedDocuments: Array<{
    name: string;
    complete: string;
    cutAfterPayload?: number;
  }> = [
    {
      name: 'inlineData object',
      complete:
        `{"inlineData":{"mimeType":"image/png","data":"${truncatedPayload}"},` +
        '"evidence":"CLOSED_SIBLING_EVIDENCE"}',
    },
    {
      name: 'typed media array',
      complete:
        `[{"type":"image","data":"${truncatedPayload}"},` +
        '{"evidence":"CLOSED_SIBLING_EVIDENCE"}]',
    },
    {
      name: 'encoded container scalar',
      complete: encodedContainer,
    },
    {
      name: 'encoded container with dangling escaped delimiter',
      complete: encodedContainer,
      cutAfterPayload: 1,
    },
    {
      name: 'doubly encoded container with dangling escaped delimiter',
      complete: JSON.stringify(encodedContainer),
      cutAfterPayload: 1,
    },
    {
      name: 'encoded container with partial Unicode delimiter',
      complete: encodedContainer.replaceAll('\\"', '\\u0022'),
      cutAfterPayload: 3,
    },
  ];

  for (const document of truncatedDocuments) {
    it.each(['text', 'call', 'response', 'nested-json'] as const)(
      `R13 omits truncated ${document.name} in %s while its closed control stays usable`,
      async (kind) => {
        const evidence = ['BEFORE_TRUNCATED_EVIDENCE'];
        if (kind !== 'text') evidence.push('OUTSIDE_JSON_EVIDENCE');
        expect(
          await projectionViolations(
            textProjection(
              kind,
              `BEFORE_TRUNCATED_EVIDENCE ${document.complete}`,
            ),
            'R13TRUNCATEDCANARY',
            [...evidence, 'CLOSED_SIBLING_EVIDENCE'],
          ),
        ).toEqual([]);
        const cut =
          document.complete.indexOf('R13TRUNCATEDCANARY') +
          truncatedPayload.length +
          (document.cutAfterPayload ?? -100);
        expect(
          await projectionViolations(
            textProjection(
              kind,
              `BEFORE_TRUNCATED_EVIDENCE ${document.complete.slice(0, cut)}`,
            ),
            'R13TRUNCATEDCANARY',
            evidence,
            redactionTruncation,
          ),
        ).toEqual([]);
      },
    );
  }

  const mediaBody = 'synthetic-provider-media';
  const mediaBlocks = [
    { type: 'Image', data: mediaBody },
    { input_audio: { data: mediaBody, format: 'wav' } },
    { type: 'input_video', video_url: mediaBody },
  ];

  it.each(mediaBlocks)(
    'uses the same media policy for structured tool results and JSON text',
    async (mediaBlock) => {
      const response = { mediaBlock, evidence: 'SIBLING_EVIDENCE' };
      expect(
        await projectionViolations(
          { functionResponse: { name: 'inspect_artifact', response } },
          mediaBody,
          ['SIBLING_EVIDENCE'],
        ),
      ).toEqual([]);
      expect(
        await projectionViolations(
          { text: JSON.stringify(response) },
          mediaBody,
          ['SIBLING_EVIDENCE'],
        ),
      ).toEqual([]);
    },
  );

  for (const key of ['image', 'output', 'screenshot']) {
    it.each(['text', 'call', 'response', 'nested-json'] as const)(
      `R13 policy retains long untyped ${key} recovery text in %s`,
      async (kind) => {
        const payload = 'RECOVERYKEY0123456789'.repeat(64);
        const text = JSON.stringify({ [key]: payload });
        const ref = await append(
          kind === 'response' ? 'tool_result' : 'user',
          textProjection(kind, text),
        );
        const read = await service.query({ action: 'read', ref }, signal);
        expect(read).toContain(payload);
        expect(read).not.toContain('[Recorded media omitted]');
        const search = JSON.parse(
          await service.query(
            { action: 'search', query: payload.slice(0, 64) },
            signal,
          ),
        );
        expect(search.entries).toHaveLength(1);
      },
    );
  }

  it.each(['image/svg+xml', 'audio/wav', 'video/mp4', 'application/pdf'])(
    'R11-2 omits parameterized or folded %s data URLs in every text projection',
    async (mime) => {
      for (const whitespace of [' ', '\r\n']) {
        const text =
          `BEFORE_MEDIA <img src="data:${mime};${whitespace}charset=utf-8;` +
          'base64,PHN2Zz4="> AFTER_MEDIA';
        for (const kind of ['text', 'response', 'json-text'] as const) {
          const part: Part =
            kind === 'text'
              ? { text }
              : kind === 'json-text'
                ? { text: JSON.stringify({ output: text }) }
                : {
                    functionResponse: {
                      name: 'read_file',
                      response: { output: text },
                    },
                  };
          const ref = await append(
            kind === 'response' ? 'tool_result' : 'user',
            part,
          );
          const result = await service.query({ action: 'read', ref }, signal);
          expect.soft(result).not.toContain('PHN2Zz4=');
          expect.soft(result).toContain('[Recorded media omitted]');
          expect.soft(result).toContain('BEFORE_MEDIA');
          expect.soft(result).toContain('AFTER_MEDIA');
        }
      }
      const search = await service.query(
        { action: 'search', query: 'PHN2Zz4=' },
        signal,
      );
      expect(JSON.parse(search).entries).toEqual([]);
    },
  );

  for (const mime of [
    'image/png',
    'audio/wav',
    'video/mp4',
    'application/pdf',
  ]) {
    it.each(['text', 'call', 'response', 'nested-json'] as const)(
      `R12 omits quoted ${mime} data URL parameters in %s`,
      async (kind) => {
        const violations: string[][] = [];
        for (const parameters of [
          'charset="utf-8";name="asset.bin"',
          'name="asset;part,2:3.bin"',
        ]) {
          const text =
            `BEFORE_QUOTED_MEDIA data:${mime};${parameters};` +
            'base64,R12_QUOTED_MEDIA_CANARY"> AFTER_QUOTED_MEDIA';
          violations.push(
            await projectionViolations(
              textProjection(kind, text),
              'R12_QUOTED_MEDIA_CANARY',
              ['BEFORE_QUOTED_MEDIA', 'AFTER_QUOTED_MEDIA'],
            ),
          );
        }
        expect(violations).toEqual([[], []]);
      },
    );
  }

  it.each(['text', 'response', 'json-response'] as const)(
    'redacts media keys without changing numeric evidence in %s',
    async (kind) => {
      const json =
        '{"data:image/png;base64,KEY_MEDIA_CANARY":"CACHE_HIT",' +
        '"request_id":9007199254740993,"evidence":"SIBLING_EVIDENCE"}';
      const part: Part =
        kind === 'text'
          ? { text: json }
          : {
              functionResponse: {
                name: 'read_file',
                response:
                  kind === 'json-response'
                    ? { output: json }
                    : {
                        'data:image/png;base64,KEY_MEDIA_CANARY': 'CACHE_HIT',
                        request_id: '9007199254740993',
                        evidence: 'SIBLING_EVIDENCE',
                      },
              },
            };
      const ref = await append(kind === 'text' ? 'user' : 'tool_result', part);
      const result = await service.query({ action: 'read', ref }, signal);
      expect(result).not.toContain('KEY_MEDIA_CANARY');
      expect(result).toContain('9007199254740993');
      expect(result).toContain('SIBLING_EVIDENCE');
      expect(
        JSON.parse(
          await service.query(
            { action: 'search', query: '9007199254740993' },
            signal,
          ),
        ).entries,
      ).toHaveLength(1);
      expect(
        JSON.parse(
          await service.query(
            { action: 'search', query: 'KEY_MEDIA_CANARY' },
            signal,
          ),
        ).entries,
      ).toEqual([]);
    },
  );

  const mediaJsonFields = [
    {
      name: 'inline_data',
      field: '"inline_data":{"mime_type":"image/png","data":"R9_MEDIA_CANARY"}',
    },
    {
      name: 'escaped inline_data key',
      field: String.raw`"inline\u005fdata":{"mime_type":"image/png","data":"R9_MEDIA_CANARY"}`,
    },
    {
      name: 'fileData',
      field: '"fileData":{"mimeType":"image/png","fileUri":"R9_MEDIA_CANARY"}',
    },
    { name: 'b64_json', field: '"b64_json":"R9_MEDIA_CANARY"' },
    {
      name: 'bytesBase64Encoded',
      field: '"bytesBase64Encoded":"R9_MEDIA_CANARY"',
    },
    {
      name: 'typed image',
      field: '"payload":{"type":"image","data":"R9_MEDIA_CANARY"}',
    },
    {
      name: 'MIME source',
      field: '"payload":{"mime_type":"audio/wav","source":"R9_MEDIA_CANARY"}',
    },
    {
      name: 'typed base64',
      field: '"payload":{"type":"base64","data":"R9_MEDIA_CANARY"}',
    },
    {
      name: 'array media item',
      field: '"payload":[{"type":"image","data":"R9_MEDIA_CANARY"}]',
    },
  ];

  for (const media of mediaJsonFields) {
    it.each(['text', 'call', 'response', 'nested-json'] as const)(
      `R13 omits duplicate-key shadowed ${media.name} in %s`,
      async (kind) => {
        const body =
          `{"out":{${media.field.replaceAll('R9_MEDIA_CANARY', 'R13_DUPLICATE_CANARY')}},` +
          '"out":"benign","request_id":9007199254740993,"amount":1.2300e+4,' +
          '"evidence":"DUPLICATE_SIBLING_EVIDENCE"}';
        const variants = [
          body,
          `Result: ${body.replace('"out":"benign"', String.raw`"o\u0075t":"benign"`)}`,
          `[${body}]`,
          `Result: ${JSON.stringify(body)}`,
        ];
        const violations: string[][] = [];
        for (const text of variants) {
          violations.push(
            await projectionViolations(
              textProjection(kind, text),
              'R13_DUPLICATE_CANARY',
              [
                'DUPLICATE_SIBLING_EVIDENCE',
                'benign',
                '9007199254740993',
                '1.2300e+4',
              ],
              false,
            ),
          );
        }
        expect(violations).toEqual(variants.map(() => []));
      },
    );
  }

  const jsonWrappers = [
    (json: string) => `Result: ${json}`,
    (json: string) => `<result>${json}</result>`,
    (json: string) => 'Result: C:\\' + json,
    (json: string) => ['Status 200', '```json', json, '```'].join('\n'),
    (json: string) => `{"status":"ok"}\n${json}`,
  ];

  for (const media of mediaJsonFields) {
    it.each(['text', 'call', 'response', 'nested-json'] as const)(
      `R12 omits embedded ${media.name} JSON in %s`,
      async (kind) => {
        const json =
          '{"request_id":9007199254740993,"amount":1.2300e+4,' +
          String.raw`"syntax":"braces } ] and escaped quote \" {",` +
          '"evidence":"EMBEDDED_JSON_EVIDENCE",' +
          media.field.replaceAll('R9_MEDIA_CANARY', 'R12_EMBEDDED_CANARY') +
          '}';
        const violations: string[][] = [];
        for (const wrap of jsonWrappers) {
          violations.push(
            await projectionViolations(
              textProjection(kind, wrap(json)),
              'R12_EMBEDDED_CANARY',
              ['EMBEDDED_JSON_EVIDENCE', '9007199254740993', '1.2300e+4'],
            ),
          );
        }
        expect(violations).toEqual(jsonWrappers.map(() => []));
      },
    );
  }

  it.each(['text', 'call', 'response', 'nested-json'] as const)(
    'R12 omits prefixed encoded JSON scalars in %s',
    async (kind) => {
      const json =
        '{"inline_data":{"mime_type":"image/png","data":"R12_SCALAR_CANARY"},' +
        '"request_id":9007199254740993,"amount":1.2300e+4,' +
        '"evidence":"ENCODED_SCALAR_EVIDENCE"}';
      const violations: string[][] = [];
      const inputs = [
        'Result: ' + JSON.stringify(json),
        'Result: ' + JSON.stringify(`Status 200 ${JSON.stringify(json)}`),
        'Result: ' + JSON.stringify({ wrapped: JSON.stringify(json) }),
        'Result: "a\\"b ' + JSON.stringify(json) + '" END',
      ];
      for (const input of inputs) {
        violations.push(
          await projectionViolations(
            textProjection(kind, input),
            'R12_SCALAR_CANARY',
            ['ENCODED_SCALAR_EVIDENCE', '9007199254740993', '1.2300e+4'],
          ),
        );
      }
      expect(violations).toEqual(inputs.map(() => []));
    },
  );

  it.each(['text', 'call', 'response', 'nested-json'] as const)(
    'R12 omits malformed overlapping quoted fragments in %s',
    async (kind) => {
      const text =
        'Result: ' +
        '["'.repeat(256) +
        '\\'.repeat(8000) +
        'R12_MALFORMED_CANARY';
      const ref = await append(
        kind === 'response' ? 'tool_result' : 'user',
        textProjection(kind, text),
      );
      for (const request of [
        { action: 'list' as const },
        { action: 'read' as const, ref },
        {
          action: 'search' as const,
          query: '[Recorded text truncated during redaction]',
        },
      ]) {
        const result = await service.query(request, signal);
        expect(result).not.toContain('R12_MALFORMED_CANARY');
        expect(result).toContain('[Recorded text truncated during redaction]');
        const page = JSON.parse(result);
        expect(page.notice).toContain('Redaction was incomplete');
        expect(page.entries[0].truncated).toBe(true);
        if (request.action === 'read')
          expect(page.entries[0].nextStart).toBeUndefined();
        if (kind !== 'text') expect(result).toContain('OUTSIDE_JSON_EVIDENCE');
      }
      const search = JSON.parse(
        await service.query(
          { action: 'search', query: 'R12_MALFORMED_CANARY' },
          signal,
        ),
      );
      expect(search.entries).toEqual([]);
      expect(search.partial).toBe(true);
      expect(search.notice).toContain('Redaction was incomplete');
    },
  );

  it.each(['text', 'call', 'response', 'nested-json'] as const)(
    'R12 preserves ordinary embedded JSON and malformed logs in %s',
    async (kind) => {
      for (const text of [
        ...jsonWrappers.map((wrap) =>
          wrap(
            '{"request_id":9007199254740993,"amount":1.2300e+4,' +
              '"text":"braces } ] and escaped quote \\" are evidence"}',
          ),
        ),
        `Result: ${JSON.stringify('ordinary "quoted" recovery evidence')}`,
        `Result: ${JSON.stringify('Status 200 ' + JSON.stringify({ evidence: 'RECOVERY_KEY' }))}`,
        'Result: {request failed: MALFORMED_LOG_RECOVERY_KEY',
        'BEFORE_PROSE [note this is not a JSON document',
        'BEFORE_PROSE arr[0',
        'BEFORE_PROSE "unterminated ordinary quote',
        'Read file: {"message":' +
          JSON.stringify('ordinary "quoted" recovery evidence'),
        'Read file: {"description":"image","path":' +
          JSON.stringify('C:\\src\\notes.txt') +
          ',"lines":[',
        'Read file: {"path":' +
          JSON.stringify('C:\\src\\notes.txt') +
          ',"lines":[',
      ]) {
        const part = textProjection(kind, text);
        const ref = await append(
          kind === 'response' ? 'tool_result' : 'user',
          part,
        );
        const expected =
          kind === 'text'
            ? text
            : kind === 'nested-json'
              ? part.text
              : `read_file\n${JSON.stringify({ output: text, evidence: 'OUTSIDE_JSON_EVIDENCE' })}`;
        const result = JSON.parse(
          await service.query({ action: 'read', ref }, signal),
        );
        expect(result.entries[0].text).toBe(expected);
      }
    },
  );

  for (const media of mediaJsonFields) {
    it.each(['text', 'read-file-output', 'mcp-text', 'nested-json'] as const)(
      `omits ${media.name} inside JSON strings in %s without changing evidence`,
      async (kind) => {
        const json =
          '{"request_id":9007199254740993,"amount":1.2300e+4,' +
          '"evidence":"SIBLING_JSON_EVIDENCE",' +
          media.field +
          '}';
        const part: Part =
          kind === 'text'
            ? { text: json }
            : kind === 'nested-json'
              ? { text: JSON.stringify({ encoded: json }) }
              : {
                  functionResponse: {
                    name: kind === 'mcp-text' ? 'mcp_read_asset' : 'read_file',
                    response:
                      kind === 'mcp-text'
                        ? { content: [{ type: 'text', text: json }] }
                        : { output: json },
                  },
                };
        const ref = await append(
          kind === 'text' || kind === 'nested-json' ? 'user' : 'tool_result',
          part,
        );
        for (const request of [
          { action: 'list' as const },
          { action: 'read' as const, ref },
          { action: 'search' as const, query: 'SIBLING_JSON_EVIDENCE' },
        ]) {
          const result = await service.query(request, signal);
          expect.soft(result).not.toContain('R9_MEDIA_CANARY');
          expect.soft(result).toContain('[Recorded media omitted]');
          if (request.action !== 'search') {
            expect.soft(result).toContain('9007199254740993');
            expect.soft(result).toContain('1.2300e+4');
          }
          expect.soft(result).toContain('SIBLING_JSON_EVIDENCE');
        }
        expect(
          JSON.parse(
            await service.query(
              { action: 'search', query: 'R9_MEDIA_CANARY' },
              signal,
            ),
          ).entries,
        ).toEqual([]);
      },
    );
  }

  it.each([
    '90071992547409931234567890',
    '1.2300e+4',
    '-0',
    '0.0000',
    '1e-999',
    '1e999',
  ])(
    'preserves numeric spelling %s when an adjacent JSON media field changes',
    async (literal) => {
      const json =
        `{"retained":${literal},"inline_data":{"data":"R9_NUMERIC_MEDIA_CANARY"},` +
        '"evidence":"NUMERIC_SIBLING_EVIDENCE"}';
      const ref = await append('tool_result', {
        functionResponse: { name: 'read_file', response: { output: json } },
      });
      const result = await service.query({ action: 'read', ref }, signal);
      const text = JSON.parse(result).entries[0].text as string;
      const projected = JSON.parse(text.slice(text.indexOf('\n') + 1)) as {
        output: string;
      };
      expect.soft(projected.output).toContain(`"retained":${literal}`);
      expect.soft(text).toContain('[Recorded media omitted]');
      expect.soft(text).toContain('NUMERIC_SIBLING_EVIDENCE');
      expect.soft(text).not.toContain('R9_NUMERIC_MEDIA_CANARY');
    },
  );

  it.each(['text', 'read-file-output'] as const)(
    'does not expose media when valid JSON exceeds the redactor stack in %s',
    async (kind) => {
      const json =
        '['.repeat(4000) +
        '{"inline_data":{"data":"DEEP_MEDIA_CANARY"},"evidence":"safe"}' +
        ']'.repeat(4000);
      expect(() => JSON.parse(json)).not.toThrow();
      const part: Part =
        kind === 'text'
          ? { text: json }
          : {
              functionResponse: {
                name: 'read_file',
                response: { output: json, evidence: 'OUTSIDE_DEEP_EVIDENCE' },
              },
            };
      const ref = await append(kind === 'text' ? 'user' : 'tool_result', part);
      const result = await service.query({ action: 'read', ref }, signal);
      expect.soft(result).not.toContain('DEEP_MEDIA_CANARY');
      expect(JSON.parse(result).entries[0].truncated).toBe(true);
      expect(
        JSON.parse(
          await service.query(
            { action: 'search', query: redactionTruncation },
            signal,
          ),
        ).entries,
      ).toHaveLength(1);
      if (kind === 'read-file-output') {
        expect(
          JSON.parse(
            await service.query(
              { action: 'search', query: 'OUTSIDE_DEEP_EVIDENCE' },
              signal,
            ),
          ).entries,
        ).toHaveLength(1);
      }
      expect(
        JSON.parse(
          await service.query(
            { action: 'search', query: 'DEEP_MEDIA_CANARY' },
            signal,
          ),
        ).entries,
      ).toEqual([]);
    },
  );

  it('keeps ordinary brace-prefixed text after a JSON syntax failure', async () => {
    const text = '{request failed: MALFORMED_LOG_RECOVERY_KEY';
    const ref = await append('user', { text });
    const result = await service.query({ action: 'read', ref }, signal);
    expect(JSON.parse(result).entries[0].text).toBe(text);
    expect(result).not.toContain('[Recorded media omitted]');
  });

  it.each(['text', 'call', 'response', 'nested-json'] as const)(
    'keeps evidence after a leading data URL in %s',
    async (kind) => {
      const payload = 'LEADING_MEDIA_PAYLOAD';
      const evidence = 'TRAILING_EVIDENCE';
      const text = `data:image/png;base64,${payload}"invalid login" ${evidence}`;
      expect(
        await projectionViolations(textProjection(kind, text), payload, [
          evidence,
          'invalid login',
        ]),
      ).toEqual([]);
    },
  );

  it.each([
    'screenshot data:image/png;base64,iVBORw0KGgoAAAA\nexit code 1: tests failed',
    'BEFORE data:image/png;base64,iVBORw0KGgo AAAANSUhEUg AFTER_ERROR',
  ])(
    'keeps the documented ambiguous inline-URL tail omitted: %j',
    async (text) => {
      const ref = await append('tool_result', {
        functionResponse: {
          name: 'read_file',
          response: { text, evidence: 'SEPARATE_FIELD_EVIDENCE' },
        },
      });
      const result = await service.query({ action: 'read', ref }, signal);
      expect(result).toContain('[Recorded media omitted]');
      expect(result).toContain('SEPARATE_FIELD_EVIDENCE');
      expect(result).not.toContain('iVBORw0KGgo');
      expect(result).not.toContain('AAAANSUhEUg');
      expect(result).not.toContain('tests failed');
      expect(result).not.toContain('AFTER_ERROR');
      expect(JSON.parse(result).entries[0].truncated).toBeUndefined();
    },
  );

  const variants = [
    {
      name: 'space',
      text: 'BEFORE data:image/png;base64,iVBORw0KGgo AAAANSUhEUg AFTER_ERROR',
      payload: 'AAAANSUhEUg',
    },
    {
      name: 'JSON-escaped slash',
      text: String.raw`BEFORE data:image/png;base64,iVBORw0KGgo\/AAAASUVORK5CYII= AFTER_ERROR`,
      payload: 'AAAASUVORK5CYII',
    },
  ];

  for (const variant of variants) {
    it.each(['text', 'call', 'response', 'json-response'] as const)(
      `${variant.name} continuation in %s is omitted by list/read/search`,
      async (kind) => {
        const part: Part =
          kind === 'text'
            ? { text: variant.text }
            : kind === 'call'
              ? {
                  functionCall: {
                    name: 'read_file',
                    args: { text: variant.text, evidence: 'SIBLING_EVIDENCE' },
                  },
                }
              : {
                  functionResponse: {
                    name: 'read_file',
                    response:
                      kind === 'json-response'
                        ? {
                            output: JSON.stringify({
                              text: variant.text,
                              evidence: 'SIBLING_EVIDENCE',
                            }),
                          }
                        : { text: variant.text, evidence: 'SIBLING_EVIDENCE' },
                  },
                };
        const ref = await append(
          kind === 'response' || kind === 'json-response'
            ? 'tool_result'
            : 'user',
          part,
        );
        await append('user', { text: 'RECOVERY_KEY_12345' });
        for (const request of [
          { action: 'list' as const },
          { action: 'read' as const, ref },
          { action: 'search' as const, query: 'AFTER_ERROR' },
          { action: 'search' as const, query: variant.payload },
        ]) {
          const result = await service.query(request, signal);
          expect.soft(result).not.toContain(variant.payload);
          if (
            request.action === 'search' &&
            request.query === variant.payload
          ) {
            expect.soft(JSON.parse(result).entries).toEqual([]);
          } else if (request.action !== 'search') {
            expect.soft(result).toContain('[Recorded media omitted]');
            if (kind !== 'text')
              expect.soft(result).toContain('SIBLING_EVIDENCE');
          }
        }
        const recovery = await service.query(
          { action: 'search', query: 'RECOVERY_KEY_12345' },
          signal,
        );
        expect(recovery).toContain('RECOVERY_KEY_12345');
      },
    );
  }
});
