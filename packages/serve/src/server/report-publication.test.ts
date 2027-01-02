/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { crc32 } from 'node:zlib';
import {
  renderReportHtml,
  ReportValidationError,
} from '@qwen-code/web-templates';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ReportPublicationPreflight,
  type ReportPublicationContext,
} from './report-publication.js';
import {
  chart,
  local,
  oss,
  report,
  setup,
  table,
  text,
} from './report-publication.test-helpers.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('report publication preflight', () => {
  it.each([local, oss])(
    'checks the exact R1 output for $destination.target',
    (context) => {
      const { service, preview, request } = setup(context);
      const html = renderReportHtml(report);
      expect(preview.html).toBe(html);
      expect(preview.contentDigest).toBe(
        createHash('sha256').update(html).digest('hex'),
      );
      expect(preview.destination).toEqual(context.destination);
      expect(preview.checks).toEqual({
        sensitiveHeader: true,
        blocks: [
          {
            blockId: 't',
            sampled: false,
            truncated: false,
            sensitiveText: false,
            sensitiveColumns: [],
          },
          {
            blockId: 'data',
            sampled: true,
            truncated: false,
            sensitiveText: false,
            sensitiveColumns: [0],
          },
          {
            blockId: 'c',
            sampled: false,
            truncated: true,
            sensitiveText: true,
            sensitiveColumns: [],
          },
        ],
      });
      expect(service.confirm(context, report, request)).toMatchObject({
        html,
        destination: context.destination,
        publicationId: preview.publicationId,
      });
    },
  );

  it.each([
    'Basic Overview',
    'Basic overview',
    'Basic configuration < 3',
    'Bypass: true',
    'Compass: north',
    'Spin: clockwise',
    'Passage: open',
    'Pinned: yes',
    'Author: Alice',
    'Basic ' + Buffer.from('a:\x01b').toString('base64'),
    'Invalid character reference &#9999999;',
    'Use the sk-learn-decision-trees benchmark',
    'pypi-package-index-mirror',
    'Rotate key <!-- benign note --> quarterly',
    '<a href="https://example.com">link</a>',
    '<b>risk-classification</b>',
    'Use <a title="sk-learn" href="decision-trees">x</a> now',
  ])(
    'allows ordinary report text %s without warnings or altering the snapshot',
    (title) => {
      const doc = { ...report, title, description: '' };
      const service = new ReportPublicationPreflight();
      const preview = service.prepare(local, doc);
      expect(preview.checks.sensitiveHeader).toBe(false);
      expect(
        service.confirm(local, doc, {
          publicationId: preview.publicationId,
          revision: doc.revision,
          confirmed: true,
        }).html,
      ).toBe(renderReportHtml(doc));
    },
  );

  it.each([
    '**Output token**: 1.2M',
    'Pass rate: 98%',
    'pin_count: 4',
    'auth_mode: oauth',
    'pass_count: 3',
    '输出 Token：128',
    '输出 Token 数：128',
    '发送 Token：128',
    '傳送 Token：128',
    '生成 Token：64',
    '**Total input tokens: 12345**',
    'The <!-- password: --> field is empty',
    'Contact <notsk-> abcdefghijklmnopqrstuvwxyz now',
    'Cost per 1K tokens: $0.10',
    'input_tokens: 1920',
    '输出 Token：128，输入 Token：256。',
    'Cost per token: $0.0001',
    'input_token: 1920',
    'Output token: 1.2M',
    'Output token: 1.2M tokens',
    'Output token: 1.2M tokens<!-- estimate -->',
    'token_count: 128',
    'Token usage: 128',
    'Output token: 128.',
    'password: rotate quarterly in the admin console',
    'password: change every 90 days',
    'password: reset in the admin console',
    'password: requires at least 12 characters',
    'password: must use a password manager.',
    'password: never reuse across sites',
    'password: requires twelve characters',
    'password: cannot be recovered',
    'password: use a manager',
    'password: at least 12 characters',
    'Password: NEVER REUSE',
    'Password: reset it in the settings',
    'Password: never reuse\nUse a different one per site.',
    'Token: expires after 24 hours\nPassword: never reuse',
    'Password: never reuse\r\nPassword: rotate monthly per policy',
    'Password: must be at least 12 characters',
    'Password: minimum 12 characters',
    'Password: recommended length is 16 characters',
    'Password: must contain a symbol',
    'Password: do not share with anyone',
    'Password: never share it',
    'Password: never written to disk',
    'Password: change it every 90 days',
    'Password: rotate monthly per policy',
    'Password: see the onboarding guide',
    'Password: please refer to the documentation',
    'Password: use your password manager',
    'Password: managed in 1Password',
    'Password: stored in the team vault',
    'Passphrase: derived from the recovery card',
    'Token: expires after 24 hours',
    'Token: rotate before expiry',
    'Token: the value shown in your dashboard',
    'Session token: expires with the browser',
    'Secret: provided by the operator at runtime',
    'PIN: required at each launch',
    'API key: issued per environment',
    'Cookie: only sent over https',
    'Cookie: set by the server',
    'session_id: assigned by the server',
    'api_key: required for every request',
    'Token: see the settings page',
    'Secret: sauce recipe',
    'Authorization: required for all endpoints',
    'Bearer token rotation happens weekly',
    'The service authenticates with a Bearer token.',
    'Use Bearer tokens.',
    'input_token=1920',
    'output_token=1.2M',
    '总 Token: 128',
    'Cost per token: $0.0001/token',
    'Cost per token: 1.2e-4',
    'Input token: 12.5%',
    'Password: rotate monthly\n- Token: rotate before expiry',
    'Password: never reuse\n- Use a different one per site.',
  ])(
    'allows ordinary report text %s without altering the snapshot',
    (title) => {
      const doc = { ...report, title, description: '' };
      const service = new ReportPublicationPreflight();
      const preview = service.prepare(local, doc);
      expect(
        service.confirm(local, doc, {
          publicationId: preview.publicationId,
          revision: doc.revision,
          confirmed: true,
        }).html,
      ).toBe(renderReportHtml(doc));
    },
  );

  it.each([
    ['B', 'B · Token', 128],
    ['B', 'Token', '1,234,567'],
    ['B', 'Token', '12k'],
    ['B', 'B · Token', '1.2M'],
    ['token', 'Token count', 0],
    ['tokens', 'Token count', 0],
    ['input_token', 'Input Token', '128'],
    ['input_token', 'Input Token', 'N/A'],
    ['B', 'Token usage', 'N/A'],
    ['B', 'B · Cost per token', '$0.0001'],
    ['B', 'B · Cost per token', '1.2e-4'],
    ['B', 'Cost per token (USD)', '0.002'],
    ['B', 'B · Cost per token (USD)', '0.002'],
    ['B', '<a title="Cost per token (USD): 0.002">', '0.002'],
    ['B', '<a title="Cached tokens">', 128],
    ['B', 'Total input tokens', '12345'],
    ['B', 'B · Total input tokens', '12345'],
    ['B', 'Total output tokens', '678'],
    ['B', 'B · Cached tokens', '128'],
    ['B', 'B · Reasoning tokens', '128'],
    ['B', 'B · 缓存 token', '128'],
    ['B', 'B · 推理 token', '128'],
  ] as const)('warns on token counts in %s / %s', (key, label, count) => {
    const { checks } = new ReportPublicationPreflight().prepare(local, {
      ...report,
      blocks: [
        {
          ...table,
          columns: [
            { key: 'A', label: 'Model' },
            { key, label },
          ],
          rows: [['Qwen', count]],
        },
      ],
    });
    expect(checks.blocks[0].sensitiveColumns).toEqual([1]);
  });

  it.each([
    '<a title="Cost per token (USD): 0.002">link</a>',
    '<a title="Password: rotate monthly">link</a>',
    'Rotate <!-- Total input tokens: 12345 --> quarterly',
    'Tota<!-- x -->l input tokens: 12345',
    'Cost<!-- x --> per token (USD): 0.002',
    '<p>Output token: 1.2M tokens</p>',
  ])('warns on markup-wrapped metric or policy text: %s', (value) => {
    const doc = { ...report, description: value };
    const preview = new ReportPublicationPreflight().prepare(local, doc);
    expect(preview.checks.sensitiveHeader).toBe(true);
    expect(preview.html).toBe(renderReportHtml(doc));
  });

  it.each([
    '- Total input tokens: 12345\n- Total output tokens: 678',
    '1. Total input tokens: 12345\n2. Total output tokens: 678',
    '- 输出 Token：128\n- Cost per token: $0.0001',
    '- 缓存 token：128\n- 推理 token：64',
    '- Total input tokens: 12345\n- see the settings page',
  ])('warns on consecutive list-item metrics in text blocks: %s', (value) => {
    const doc = {
      ...report,
      description: '',
      blocks: [{ ...text, text: value }],
    };
    const preview = new ReportPublicationPreflight().prepare(local, doc);
    expect(preview.checks.blocks[0].sensitiveText).toBe(true);
    expect(preview.html).toBe(renderReportHtml(doc));
  });

  it.each([
    ['A', 'Token (value)'],
    ['A', 'Token (raw)'],
    ['email', 'password=fixture'],
    ['token', 'password=fixture'],
  ])(
    'rejects credential headers %s / %s even for numeric cells',
    (key, label) => {
      expect(() =>
        new ReportPublicationPreflight().prepare(local, {
          ...report,
          blocks: [
            {
              ...table,
              columns: [{ key, label }, table.columns[1]],
              rows: [['123456', 0]],
            },
          ],
        }),
      ).toThrow(/^report-credential$/);
    },
  );

  it('warns on the title alone without rewriting the original text', () => {
    const doc = { ...report, title: 'E\u200bmail summary', description: '' };
    const preview = new ReportPublicationPreflight().prepare(local, doc);
    expect(preview.checks.sensitiveHeader).toBe(true);
    expect(preview.html).toBe(renderReportHtml(doc));
  });

  it('keeps advisory text and empty credential columns visible for review', () => {
    const { checks } = new ReportPublicationPreflight().prepare(local, {
      ...report,
      blocks: [
        { ...text, text: 'Token usage is rising' },
        {
          ...table,
          scope: { ...table.scope, actualRows: 1 },
          columns: [{ key: 'dsn', label: 'Value' }, table.columns[1]],
          rows: [['', 0]],
        },
      ],
    });
    expect(checks.blocks[0].sensitiveText).toBe(true);
    expect(checks.blocks[1].sensitiveColumns).toEqual([0]);
  });

  it.each([
    ['Full Name', 'Alice'],
    ['Email', 'example'],
    ['Contact', 'person@example.org'],
    ['Contact', '13800138000'],
    ['Contact', '4111 1111 1111 1111'],
    ['Contact', '123-45-6789'],
  ])('warns on the label or cell alone #%#', (label, value) => {
    const { checks } = new ReportPublicationPreflight().prepare(local, {
      ...report,
      description: '',
      blocks: [
        {
          ...table,
          columns: [{ key: 'A', label }, table.columns[1]],
          rows: [[value, 0]],
        },
      ],
    });
    expect(checks.sensitiveHeader).toBe(false);
    expect(checks.blocks[0].sensitiveColumns).toEqual([0]);
  });

  it.each([
    { description: 'password=fixture' },
    { description: 'password<b>:</b> fixture' },
    { description: 'pass<!-- note -->word<!-- unit -->: fixture' },
    { description: '**password**: fixture' },
    { blocks: [{ ...text, text: 'secret_key: hunter two' }] },
    { description: 'token_value: fixture' },
    { description: 'password_hash: fixture' },
    { description: 'private_key_id: fixture' },
    { description: 'auth_key: fixture' },
    { description: 'password1: fixture' },
    { description: 'DB_PASSWORD_NEW: hunter two' },
    { description: 'input_token: 1920abc' },
    { description: '- 输出 Token：128 extra' },
    { description: '**Total input tokens: 12345 extra**' },
    {
      description: '- Total input tokens: 12345\n- see the settings page extra',
    },
    { description: '生成 Token：fixture' },
    { description: 'output token: 128.5.6' },
    { description: 'Password: never reuse Token: rotate monthly' },
    { description: 'SESSION_KEY=fixture' },
    { description: 'BASIC_AUTH=dXNlcjpwYXNz' },
    { description: 'dsn: host=db' },
    { description: 'connection_string: fixture' },
    { description: 'otp_code: 123456' },
    { description: 'user_pin: 1234' },
    { description: 'pin-code: 1234' },
    { description: 'pass: hunter two' },
    { description: 'pass=fixture' },
    { description: 'db_pass: hunter two' },
    { description: 'pw: hunter two' },
    { description: 'passcode: 1234' },
    { description: 'auth: hunter two' },
    { description: '口令：fixture' },
    { description: '私钥：fixture' },
    { description: '凭证：fixture' },
    { description: 'token=fixture' },
    { description: 'token: 123456' },
    { description: 'tokens: 123456' },
    { description: 'password: "two words"' },
    { description: 'password: correct horse battery staple' },
    { description: 'passphrase: correct horse battery staple' },
    { description: 'password: hunter two' },
    { description: 'password: use hunter two' },
    { description: 'password: use 123456' },
    { description: 'password: must use hunter two' },
    { description: 'password: use correct horse battery staple' },
    { description: 'password: never reuse hunter two' },
    { description: 'pin: at least 1234' },
    { description: 'password: never reuse\nfixture' },
    { description: 'password: never reuse\r\nfixture' },
    { description: 'password: never reuse across sites\t\nfixture' },
    { description: 'password: fixture\ntoken: rotate monthly' },
    { description: 'password: rotate monthly\ntoken: fixture' },
    { description: 'Authorization: Bearer fixture' },
    { description: 'access_token: 123456' },
    { description: '输出 Token：128, password=fixture' },
    { description: 'pass\u200bword=fixture' },
    { description: 'ｐａｓｓｗｏｒｄ：fixture' },
    { description: '{\\"password\\":\\"fixture\\"}' },
    { description: '&quot;password&quot;: &quot;fixture&quot;' },
    { description: 'password\\u003dfixture' },
    { description: 'password\\u003afixture' },
    { description: 'redis://:fixture@example.org/' },
    { title: 'Bearer fixture' },
    { title: `Basic ${Buffer.from('a:b').toString('base64')}` },
    { title: 'https://user:fixture@example.org/' },
    { description: 'eyJfixture.payload.signature' },
    { blocks: [{ ...table, rows: [['example', 'sk-' + 'x'.repeat(20)]] }] },
    { blocks: [{ ...text, text: '-----BEGIN RSA PRIVATE KEY-----' }] },
    { blocks: [{ ...text, title: '"apiKey": "fixture"' }] },
    { blocks: [{ ...chart, alt: 'access_token: fixture' }] },
    {
      blocks: [
        { ...chart, scope: { ...chart.scope, selection: '密码：fixture' } },
      ],
    },
    {
      blocks: [
        { ...table, rows: [['person@example.org', 'client_secret=fixture']] },
      ],
    },
    {
      blocks: [
        {
          ...table,
          columns: [table.columns[0], { key: 'password', label: 'Value' }],
        },
      ],
    },
    {
      blocks: [
        {
          ...table,
          columns: [{ key: 'value', label: 'API Key' }, table.columns[1]],
        },
      ],
    },
    { description: 'input_token: 128 hunter2' },
    { description: 'input_token: 128\nhunter2' },
    { description: 'passwords: hunter two' },
    { description: 'password<span>:fixture' },
    { description: 'password<b>:</b>fixture' },
    { description: 'pass<b>word</b>:fixture' },
    { description: 'password%u003Afixture' },
    { description: 'password%u003Dfixture' },
    { description: 'password\u2236fixture' },
    { description: 'password\uA789fixture' },
    { description: 'password\u02D0fixture' },
    { description: 'password: " hunter two"' },
    { description: '{"password": " hunter two"}' },
    { description: 'password\u0000: hunter two' },
    { description: 'passw\u0000ord: hunter two' },
    { description: 'password\\72fixture' },
    { description: 'password\\75fixture' },
    { description: 'passw\u0301ord: fixture' },
    { description: 'pass\u0301word=fixture' },
    { description: 'Bearer "9f8e7d6c5b4a"' },
    { description: "Bearer '9f8e7d6c5b4a'" },
    { description: 'Bearer: 9f8e7d6c5b4a' },
    { description: 'pass&#9;word=fixture' },
    { description: 'pass&nbsp;word:fixture' },
    { description: 'pass&#32;word=fixture' },
    { description: 'pass word=fixture' },
    { description: '%E5%AF%86%E7%A0%81%3Afixture' },
    { description: '密码值: hunter two' },
    { description: '密码策略值: hunter two' },
    { description: 'Password Value (raw): hunter two' },
    { description: 'Password Value — raw: hunter two' },
    { description: 'Access—Key: hunter two' },
    { description: 'API—Key: hunter two' },
    { description: 'Access–Key: hunter two' },
    {
      description: 'See <a title="sk-abcdefgh1234567890">link</a> for details',
    },
    { description: 'Rotate key <!-- sk-abcdefgh1234567890 --> quarterly' },
    {
      description:
        'See <a title="ghp_abcdefghijklmnopqrstuvwxyz123456">link</a>',
    },
    { description: 'Contact <admin password="Pr0d!Secret9"> for help' },
    { description: '<a title="password: hunter two">link</a>' },
    { description: 'Contact <!-- password: hunter two --> for help' },
    { description: 'Contact <notsk->abcdefghijklmnopqrstuvwxyz now' },
    { description: 'Contact <xghp_>abcdefghijklmnopqrstuvwxyz01 now' },
    { description: 'Contact <notsk-><!-- abcdefghijkl -->mnop now' },
    {
      description: 'Contact <notsk-><b></b>abcdefghijklmnopqrstuvwxyz now',
    },
    {
      description: 'Contact <notsk-><!-- -->abcdefghijklmnopqrstuvwxyz now',
    },
    {
      description: 'Contact <notsk-><b>abcdefghijklmnopqrstuvwxyz</b> now',
    },
    {
      description: 'Contact <notsk-><x y>abcdefghijklmnopqrstuvwxyz now',
    },
    {
      description: 'Contact <notsk-><b>a</b>bcdefghijklmnopqrstuvwxyz now',
    },
    {
      description: 'Contact <xghp_><i></i>abcdefghijklmnopqrstuvwxyz01 now',
    },
    {
      description: 'Contact <notsk-><a title="abcdefghijklmnopqrstuvwxyz"> now',
    },
    {
      description: 'Contact <notsk- title="abcdefghijklmnopqrstuvwxyz"> now',
    },
    {
      description: 'Contact <notsk-><a abcdefghijklmnopqrstuvwxyz> now',
    },
    { description: 'passcode1: hunter two' },
    { description: 'Rotate <!-- password: --> hunter two quarterly' },
    { description: '<!-- password -->: hunter two' },
    { description: 'Contact <x<!-- --> password="Pr0d!Secret9"> for help' },
    { description: 'See <scr<a>ipt password=hunter2> now' },
    {
      description: 'Use ghp_abcdefghij<x y="klmnopqrstuvwxyz123456"> now',
    },
    {
      description: 'Use sk-abcdefghij<x y="klmnopqrstuvwxyz123456"> now',
    },
    {
      description: 'Use ghp_abcdefghij<!-- klmnopqrstuvwxyz123456 --> now',
    },
    {
      description:
        'Use ghp_abcdefghij<x a="dummy" y="klmnopqrstuvwxyz123456"> now',
    },
    {
      description: 'Use ghp_abcdefghij<x y="klmnop">qrstuvwxyz123456 now',
    },
    {
      blocks: [{ ...text, text: '<span data-token="hunter two">note</span>' }],
    },
    {
      blocks: [{ ...text, text: '- Total input tokens: 12345\n- hunter2' }],
    },
  ])('blocks credentials without echoing data #%#', (patch) => {
    expect(() =>
      new ReportPublicationPreflight().prepare(local, { ...report, ...patch }),
    ).toThrow(/^report-credential$/);
  });

  it.each([
    'Secret Name: hunter two',
    'Credential Store: hunter two',
    'Password History: hunter two',
    'Token Prefix: hunter two',
    'Secret Name: "hunter two"',
    'Secret Name: hunter&#32;two',
    'Credential Store: hunter<!-- --> two',
    'Secret Name: hunter, two',
  ])('warns on plaintext under descriptive labels: %s', (value) => {
    const doc = { ...report, description: value };
    const preview = new ReportPublicationPreflight().prepare(local, doc);
    expect(preview.checks.sensitiveHeader).toBe(true);
    expect(preview.html).toBe(renderReportHtml(doc));
  });

  it.each([
    ['Secret Name', 'hunter two'],
    ['Credential Store', 'hunter two'],
    ['Password Policy', 'hunter two'],
    ['Password Strength', 'hunter two'],
    ['Secret Manager', 'hunter two'],
    ['Password Requirements', 'hunter two'],
    ['Token Refresh Interval', 'hunter two'],
    ['Secret Scanning Results', 'hunter two'],
    ['Password History', 'hunter two'],
    ['Token Prefix', 'hunter two'],
  ])(
    'warns on plaintext cells in descriptive column %s / %s',
    (label, cell) => {
      const doc = {
        ...report,
        blocks: [
          {
            ...table,
            columns: [{ key: 'A', label }, table.columns[1]],
            rows: [[cell, 0]],
          },
        ],
      };
      const preview = new ReportPublicationPreflight().prepare(local, doc);
      expect(preview.checks.blocks[0].sensitiveColumns).toEqual([0]);
      expect(preview.html).toBe(renderReportHtml(doc));
    },
  );

  it.each([
    ['Secret Manager', 'postgres://u:p@h'],
    ['Password Strength', 'sk-abcdefghijklmnop123'],
    ['Token Budget', 'Bearer 9f8e7d6c5b4a'],
    ['API Key Status', 'AKIAIOSFODNN7EXAMPLE'],
    ['Password Requirements', '-----BEGIN RSA PRIVATE KEY-----'],
    ['Secret Scanning Results', 'ghp_abcdefghijklmnopqrstuvwxyz01'],
    ['Secret Name', '9f8e7d6c5b4a3f2e1d0c9b8a7f6e5d4c'],
    ['Secret Name', 'Tr0ub4dor&3'],
    ['Password History', 'correct horse battery staple'],
    ['Secret Name', 'Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MGFiY2RlZmdo'],
    ['Secret Name', 'sk-abcdefghijklmno'],
    ['Password History', 'AKIAIOSFODNN7EXA'],
    ['Secret Name', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0'],
    ['Secret Name', 'P@ssw0rd'],
    ['Secret Name', 'Passw0rd.2024'],
    ['Secret Name', 'Password-2024'],
    ['Secret Name', 'Secret-2024'],
    ['Secret Name', 'Token-2024'],
    ['Secret Name', 'Pass-2024'],
    ['Secret Name', 'Hunter2-2024'],
    ['Secret Name', 'Xy7.v1.2'],
    ['Password History', 'AKIAIOSFODNN7'],
    ['Secret Name', 'Winter2024!'],
    ['Secret Name', 'Correct-Horse-1'],
    ['Secret Name', 'My-Passw0rd'],
    ['Secret Name', 'Q7.Zebra-Lane'],
    ['Password History', 'Q7.Zebra-Lane'],
    ['<a title="database password policy">Help</a>', 'Q7.Zebra-Lane'],
    ['Password(s)', 'Q7.Zebra-Lane'],
    ['Password?', 'Q7.Zebra-Lane'],
    ['Passwords/Keys', 'Q7.Zebra-Lane'],
    ['Passwords & keys', 'Ab3dEfGh!9xZk'],
    ['<a title="Show password">Show</a>', 'Ab3dEfGh!9xZk'],
    ['<a title="Reset your password">Reset</a>', 'Ab3dEfGh!9xZk'],
    ['<a href="/reports/auth.v2.csv">Report</a>', 'Q7.Zebra-Lane'],
    ['Session Policy', 'Ab3dEfGh!9xZk'],
    ['Secret Name', '9f8e7d6c5b4a3f2e1d0c9b8a7f6e'],
    ['Secret Name', 'abcdefabcdefabcdefabcdefabcdef'],
    ['Secret Name', 'Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MGFi'],
    ['Password Policy', 'review, note=Ab3dEfGh!9xZk'],
    ['Password Policy', 'review; note=Ab3dEfGh!9xZk'],
    ['Password Policy', 'review, Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MGFi='],
    ['Password Policy', 'review, Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MGFi= trailing'],
    ['Password Policy', 'review, Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MGFi== trailing'],
    ['Password Policy', 'zm9vymfyymf6cxv4mtizndu2nzg5mgfi= trailing'],
    ['Password Policy', 'review, correct horse battery staple'],
    ['Password Policy', 'review; correct horse battery staple'],
    ['Password Policy', 'Ab3dEfgh,9xYz'],
    ['Password Policy', 'all good\nAb3dEfGh!9xZk'],
    ['Passwords Policy', 'correct horse battery staple'],
    ['Tokens Policy', 'correct horse battery staple'],
    ['Cookies Policy', 'correct horse battery staple'],
  ])(
    'blocks recognisable credentials under descriptive column %s / %s',
    (label, cell) => {
      expect(() =>
        new ReportPublicationPreflight().prepare(local, {
          ...report,
          blocks: [
            {
              ...table,
              columns: [{ key: 'A', label }, table.columns[1]],
              rows: [[cell, 0]],
            },
          ],
        }),
      ).toThrow(/^report-credential$/);
    },
  );

  it.each([
    'Secret Name: correct horse battery staple',
    'Secret Name: R3d?Panda-42',
    'Password History: My&#45;Passw0rd',
    'Password History: none\nMy-Passw0rd',
    'Password History: Tr0ub4dor&3',
    'Secret Name: 9f8e7d6c5b4a3f2e1d0c9b8a7f6e5d4c',
    'Password History: eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0',
    'Secret Name: all good\nTr0ub4dor&3',
  ])('blocks unformatted secrets in descriptive prose: %s', (value) => {
    expect(() =>
      new ReportPublicationPreflight().prepare(local, {
        ...report,
        description: value,
      }),
    ).toThrow(/^report-credential$/);
  });

  it.each([
    'dbpassword_old',
    'dbpassword-new',
    'dbpassword_backup',
    'dbpassword.old',
  ])('warns on trailing qualifiers on credential identifier %s', (key) => {
    const preflight = new ReportPublicationPreflight();
    const prose = preflight.prepare(local, {
      ...report,
      description: key + ': hunter two',
    });
    expect(prose.checks.sensitiveHeader).toBe(true);
    const column = preflight.prepare(local, {
      ...report,
      blocks: [
        { ...table, columns: [{ key, label: 'Value' }, table.columns[1]] },
      ],
    });
    expect(column.checks.blocks[0].sensitiveColumns).toEqual([0]);
  });

  it('keeps long literal backslash runs intact when preparing a table', () => {
    const columns = Array.from({ length: 20 }, (_, index) => ({
      key: `k${index}`,
      label: `C${index}`,
    }));
    const rows = Array.from({ length: 32 }, () =>
      Array.from({ length: 20 }, () => '\\'.repeat(4000)),
    );
    const doc = {
      ...report,
      blocks: [
        {
          ...table,
          scope: {
            ...table.scope,
            actualColumns: columns.length,
            actualRows: rows.length,
            availableColumns: null,
          },
          columns,
          rows,
        },
      ],
    };
    const html = renderReportHtml(doc);
    const started = performance.now();
    const preview = new ReportPublicationPreflight().prepare(local, doc);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(preview.html).toBe(html);
  });

  it('rejects text that still needs decoding after eight passes', () => {
    const title = (depth: number) => '&' + 'amp;'.repeat(depth);
    const service = new ReportPublicationPreflight();
    const doc = { ...report, title: title(8) };
    expect(service.prepare(local, doc).html).toBe(renderReportHtml(doc));
    expect(() => service.prepare(local, { ...doc, title: title(9) })).toThrow(
      new ReportValidationError('invalid-field', 'nested text encoding'),
    );
  });

  function chartReportWithChunk(
    metadata: Buffer,
    base64 = chart.image.dataUri.split(',')[1],
  ) {
    const png = Buffer.from(base64, 'base64');
    const offset = png.indexOf('IDAT') - 4;
    const chunk = Buffer.alloc(metadata.length + 8);
    chunk.writeUInt32BE(metadata.length - 4);
    metadata.copy(chunk, 4);
    chunk.writeUInt32BE(crc32(metadata), chunk.length - 4);
    const data = Buffer.concat([
      png.subarray(0, offset),
      chunk,
      png.subarray(offset),
    ]);
    const dataUri = 'data:image/png;base64,' + data.toString('base64');
    return {
      ...report,
      blocks: [{ ...chart, image: { ...chart.image, dataUri } }],
    };
  }

  const twoColorPng =
    'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAMAAADD/I+4AAAABlBMVEX///8Ad6oDv3a5AAAAC0lEQVR4nGNgYAQAAAQAAr96P0oAAAAASUVORK5CYII=';
  const rgbaPng =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgKF/1HwADvQIhA4EOVwAAAABJRU5ErkJggg==';

  it.each([1, 2])(
    'preserves %i transparency entries for a two-color PNG',
    (length) => {
      const doc = chartReportWithChunk(
        Buffer.from('tRNS' + '\0'.repeat(length)),
        twoColorPng,
      );
      expect(new ReportPublicationPreflight().prepare(local, doc).html).toBe(
        renderReportHtml(doc),
      );
    },
  );

  it.each([
    [twoColorPng, 3],
    [rgbaPng, 6],
  ] as const)(
    'rejects excess or incompatible PNG transparency #%#',
    (png, length) => {
      const doc = chartReportWithChunk(
        Buffer.from('tRNS' + '\0'.repeat(length)),
        png,
      );
      expect(() =>
        new ReportPublicationPreflight().prepare(local, doc),
      ).toThrow(new ReportValidationError('invalid-image', 'PNG metadata'));
    },
  );

  it('preserves a chart with a PNG rendering intent', () => {
    const doc = chartReportWithChunk(Buffer.from('sRGB\0'));
    expect(new ReportPublicationPreflight().prepare(local, doc).html).toBe(
      renderReportHtml(doc),
    );
  });

  it('rejects allowlisted PNG chunks with spec-violating lengths', () => {
    const doc = chartReportWithChunk(
      Buffer.concat([Buffer.from('tIME'), Buffer.from('password=fixture')]),
    );
    expect(() => new ReportPublicationPreflight().prepare(local, doc)).toThrow(
      new ReportValidationError('invalid-image', 'PNG metadata'),
    );
  });

  it.each(['tEXt', 'zTXt', 'iTXt', 'eXIf', 'iCCP'])(
    'rejects PNG %s at publication without changing draft previews',
    (type) => {
      const doc = chartReportWithChunk(
        Buffer.from(type + 'Comment\0password=fixture'),
      );
      expect(renderReportHtml(doc)).toContain(doc.blocks[0].image.dataUri);
      expect(() =>
        new ReportPublicationPreflight().prepare(local, doc),
      ).toThrow(new ReportValidationError('invalid-image', 'PNG metadata'));
    },
  );

  it('passes invalid snapshots through R1 validation', () => {
    expect(() =>
      new ReportPublicationPreflight().prepare(local, {
        ...report,
        blocks: [{ ...chart, image: { ...chart.image, dataUri: 'bad' } }],
      }),
    ).toThrow(ReportValidationError);
  });

  it.each([
    { authorized: false },
    { principalId: ' ' },
    { runtimeGeneration: undefined },
    { destination: { ...local.destination, target: 'host' } },
    { destination: { ...local.destination, visibility: 'public-read' } },
    { destination: { ...oss.destination, trustedHost: false } },
    { destination: { ...oss.destination, command: 'no' } },
  ])('fails closed on invalid server scope #%#', (patch) => {
    const { service, request } = setup();
    const denied = { ...local, ...patch } as ReportPublicationContext;
    expect(() => service.prepare(denied, report)).toThrow('forbidden');
    expect(() => service.confirm(denied, report, request)).toThrow('forbidden');
  });

  it.each([
    { principalId: 'bob' },
    { workspaceId: 'other' },
    { workspaceGeneration: '2' },
    { runtimeGeneration: '3' },
    { sessionId: 'another' },
    { destination: local.destination },
    { destination: { ...oss.destination, id: 'bucket-b' } },
    { destination: { ...oss.destination, visibility: 'private' as const } },
  ])('rejects changed bindings #%#', (patch) => {
    const { service, request } = setup(oss);
    expect(() =>
      service.confirm({ ...oss, ...patch }, report, request),
    ).toThrow('stale');
  });

  it('returns stored warnings independently of caller-mutated preview checks', () => {
    const { service, request, preview } = setup();
    preview.checks.blocks[1].sensitiveColumns.pop();
    const confirmed = service.confirm(local, report, request);
    expect(confirmed.checks.blocks[1].sensitiveColumns).toEqual([0]);
  });

  it('rejects a changed document even when its rendered HTML is identical', () => {
    const { service, request, preview } = setup();
    const changed = {
      ...report,
      blocks: [
        text,
        {
          ...table,
          columns: [{ key: 'name', label: 'Contact' }, table.columns[1]],
        },
        chart,
      ],
    };
    expect(renderReportHtml(changed)).toBe(preview.html);
    expect(() => service.confirm(local, changed, request)).toThrow('stale');
  });

  it.each([{ id: 'replacement' }, { revision: 4 }, { title: 'changed' }])(
    'requires a new preview for %o',
    (patch) => {
      const { service, request } = setup();
      const changed = { ...report, ...patch };
      expect(() =>
        service.confirm(local, changed, {
          ...request,
          revision: changed.revision,
        }),
      ).toThrow('stale');
    },
  );

  it('accepts only the exact explicit confirmation', () => {
    const { service, request } = setup();
    for (const extra of [
      { confirmed: false },
      { confirmed: 'true' },
      { confirmed: undefined },
      { html: '' },
      { path: '/' },
      { target: 'oss' },
      { command: '' },
      { revision: '3' },
    ]) {
      expect(() =>
        service.confirm(local, report, { ...request, ...extra }),
      ).toThrow('invalid-report-confirmation');
    }
    expect(() =>
      service.confirm(local, report, { ...request, revision: 2 }),
    ).toThrow('stale');
  });

  it('releases a discarded prepare by id without touching other entries', () => {
    const { service, preview, request } = setup();
    const other = service.prepare(local, report);
    service.release(preview.publicationId);
    expect(() => service.confirm(local, report, request)).toThrow(
      'unavailable',
    );
    expect(
      service.confirm(local, report, {
        ...request,
        publicationId: other.publicationId,
      }),
    ).toMatchObject({ publicationId: other.publicationId });
    expect(() => service.release('missing-id')).not.toThrow();
  });

  it('hands off once across concurrent clicks, even if the result is lost', async () => {
    const { service, request } = setup();
    const click = async () => service.confirm(local, report, request);
    const results = await Promise.allSettled([click(), click()]);
    expect(results.map((item) => item.status)).toEqual([
      'fulfilled',
      'rejected',
    ]);
    await expect(click()).rejects.toThrow('unavailable');
    expect(service.prepare(local, report).publicationId).not.toBe(
      request.publicationId,
    );
    expect(() =>
      new ReportPublicationPreflight().confirm(local, report, request),
    ).toThrow('unavailable');
  });

  it('burns the publication id when confirmation is stale', () => {
    const { service, request } = setup();
    expect(() =>
      service.confirm(local, report, {
        ...request,
        revision: report.revision + 1,
      }),
    ).toThrow('stale');
    expect(() => service.confirm(local, report, request)).toThrow(
      'unavailable',
    );
  });

  it('expires at the deadline and reclaims capacity without timers', () => {
    vi.useFakeTimers();
    const { service, preview, request } = setup();
    expect(preview.expiresAt - Date.now()).toBe(300_000);
    const second = service.prepare(local, report);
    vi.setSystemTime(preview.expiresAt);
    expect(() => service.confirm(local, report, request)).toThrow('stale');
    for (let i = 0; i < 256; i++) service.prepare(local, report);
    expect(() => service.prepare(local, report)).toThrow('busy');
    expect(() =>
      service.confirm(local, report, {
        ...request,
        publicationId: second.publicationId,
      }),
    ).toThrow('unavailable');
    expect(vi.getTimerCount()).toBe(0);
  });
});
