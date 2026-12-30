/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it } from 'vitest';
import {
  APP_URI,
  BUNDLED_APP_URI,
  CARD_ID,
  MAX_RESULT_BYTES,
  MAX_RESULT_CHARS,
  META_KEY,
  parseToolResult,
  type ShowInput,
} from './contracts.js';

const packageRoot = fileURLToPath(new URL('../', import.meta.url));
const bundle = join(packageRoot, 'dist/main.js');
const directories: string[] = [];
const clients: Client[] = [];
const input: ShowInput = {
  title: 'Capacity estimate',
  summary: 'An illustrative local calculation; adjust inputs to compare.',
  html: '<label>Workers <input id="workers" type="number" value="4"></label><output id="capacity"></output>',
  css: 'label { display: block; }',
  javascript:
    'function update(){ui.text("capacity", String(Number(ui.input("workers").value)*25));} ui.on("workers","input",update); update();',
};

async function temporary(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'qwen-generated-ui-'));
  directories.push(directory);
  return directory;
}

async function connect(cwd: string, path = bundle): Promise<Client> {
  const client = new Client({ name: 'generated-ui-test', version: '1.0.0' });
  clients.push(client);
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [path],
      cwd,
      env: {},
      stderr: 'pipe',
    }),
  );
  return client;
}

async function show(client: Client, args: unknown): Promise<CallToolResult> {
  const result = (await client.callTool({
    name: 'generated_ui_show',
    arguments: args as Record<string, unknown>,
  })) as CallToolResult;
  expect(JSON.stringify(result).length).toBeLessThanOrEqual(MAX_RESULT_CHARS);
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(
    MAX_RESULT_BYTES,
  );
  return result;
}

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('built generated UI MCP artifact', () => {
  it.each([
    { entry: 'main.js', appUri: APP_URI },
    { entry: 'bundled-main.js', appUri: BUNDLED_APP_URI },
  ])(
    'advertises the fixed local App resource for $entry',
    async ({ entry, appUri }) => {
      const client = await connect(
        await temporary(),
        join(packageRoot, 'dist', entry),
      );
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(1);
      expect(tools[0]?.description).toContain(
        appUri === APP_URI
          ? 'only for the current activation'
          : 'With a state-capable host and daemon',
      );
      expect(tools[0]?.description).toContain(
        appUri === APP_URI
          ? 'Web Shell performs neither ui.copy nor ui.download'
          : 'ui.copy(text) and ui.download(filename, mimeType, text) ask the host',
      );
      expect(tools[0]?.description).toContain(
        appUri === APP_URI
          ? 'sends a message to this conversation after the user reviews it'
          : "sends the text to this conversation as the user's message",
      );
      expect(tools[0]?.description).toContain(
        appUri === APP_URI
          ? 'Web Shell ignores revises'
          : 'pass the cardId from its result as revises',
      );
      expect(tools[0]?.description).toContain(
        'You cannot remove a card once it is shown. If you showed one by mistake, say so in your reply',
      );
      expect(tools[0]).toMatchObject({
        name: 'generated_ui_show',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            title: { type: 'string', minLength: 1, maxLength: 120 },
            summary: { type: 'string', minLength: 1, maxLength: 2000 },
            html: { type: 'string', minLength: 1, maxLength: 12_000 },
            css: { type: 'string', maxLength: 6000 },
            javascript: { type: 'string', maxLength: 12_000 },
            revises: { type: 'string', pattern: CARD_ID.source },
          },
          required: ['title', 'summary', 'html', 'css', 'javascript'],
        },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          openWorldHint: false,
        },
        _meta: { ui: { resourceUri: appUri, visibility: ['model'] } },
      });
      const { resources } = await client.listResources();
      expect(resources).toHaveLength(1);
      expect(resources[0]).toMatchObject({
        uri: appUri,
        mimeType: 'text/html;profile=mcp-app',
      });
      const resource = (await client.readResource({ uri: appUri })).contents[0];
      expect(resource).toMatchObject({
        uri: appUri,
        mimeType: 'text/html;profile=mcp-app',
        _meta: {
          ui: {
            csp: {
              connectDomains: [],
              resourceDomains: [],
              frameDomains: [],
              baseUriDomains: [],
            },
          },
        },
      });
      if (!('text' in resource)) throw new Error('Expected an HTML resource.');
      expect(typeof resource.text).toBe('string');
      expect(Buffer.byteLength(resource.text)).toBeLessThanOrEqual(1024 * 1024);
      expect(parseToolResult(await show(client, input))).toMatchObject(input);
      await expect(
        client.readResource({
          uri: appUri === APP_URI ? BUNDLED_APP_URI : APP_URI,
        }),
      ).rejects.toThrow();
    },
  );

  it('runs the built-in assets from a relocated directory without node_modules', async () => {
    const output = join(
      await temporary(),
      '安装目录 with spaces',
      'generated-ui',
    );
    await mkdir(output, { recursive: true });
    for (const [source, destination] of [
      ['bundled-main.js', 'main.js'],
      ['app.html', 'app.html'],
      ['skills', 'skills'],
      ['THIRD_PARTY_NOTICES.txt', 'THIRD_PARTY_NOTICES.txt'],
    ]) {
      await cp(join(packageRoot, 'dist', source), join(output, destination), {
        recursive: true,
      });
    }
    const client = await connect(await temporary(), join(output, 'main.js'));
    expect(parseToolResult(await show(client, input))).toMatchObject(input);
    expect(
      (await client.readResource({ uri: BUNDLED_APP_URI })).contents[0],
    ).toHaveProperty('text');
    expect(
      await readFile(join(output, 'skills/generated-ui/SKILL.md'), 'utf8'),
    ).toBe(
      await readFile(join(packageRoot, 'skills/generated-ui/SKILL.md'), 'utf8'),
    );
    const notices = await readFile(
      join(output, 'THIRD_PARTY_NOTICES.txt'),
      'utf8',
    );
    expect(notices).toContain('@modelcontextprotocol/sdk@');
    expect(notices).toContain('quickjs-emscripten-core@');
    expect(notices).toContain('dompurify@3.4.17');
    expect(await readFile(join(output, 'app.html'), 'utf8')).toContain(
      'DOMPurify 3.4.17',
    );
    expect(await readdir(output)).not.toContain('node_modules');
  });

  it('rejects a view whose initial calculation fails and names the error', async () => {
    const client = await connect(await temporary());
    const result = await show(client, {
      ...input,
      javascript: 'ui.text("capacity", String(workers * 25));',
    });
    expect(result).toEqual({
      isError: true,
      content: [
        {
          type: 'text',
          text: "VIEW_ERROR: Script error: ReferenceError: 'workers' is not defined (line 1, column 28). Nothing was displayed. Correct the document and call generated_ui_show again with all five required fields. If the view is not needed, do not call generated_ui_show again; reply in text instead.",
        },
      ],
    });
  });

  it('names the original card when a revision needs to be retried', async () => {
    const client = await connect(
      await temporary(),
      join(packageRoot, 'dist', 'bundled-main.js'),
    );
    const { cardId } = parseToolResult(await show(client, input));
    expect(cardId).toMatch(CARD_ID);

    const rejected = await show(client, {
      ...input,
      javascript: 'throw new Error("Invalid revision");',
      revises: cardId,
    });
    expect(rejected).toMatchObject({
      isError: true,
      content: [
        {
          type: 'text',
          text: expect.stringContaining(
            `with all five required fields. Keep revises set to "${cardId}". If the view is not needed,`,
          ),
        },
      ],
    });

    const corrected = await show(client, { ...input, revises: cardId });
    expect(parseToolResult(corrected)).toMatchObject({ revises: cardId });
  });

  it('keeps concurrent cards independent without mutating the resource or workspace', async () => {
    const root = await temporary();
    const client = await connect(root);
    const before = await client.readResource({ uri: APP_URI });
    const secondInput = {
      ...input,
      title: 'Second independent card',
      html: '<p id="marker">SECOND_DOCUMENT_MARKER</p>',
      javascript: 'ui.text("marker", "second");',
    };
    const [first, second] = await Promise.all([
      show(client, input),
      show(client, secondInput),
    ]);
    expect(first.isError).not.toBe(true);
    expect(second.isError).not.toBe(true);
    expect(parseToolResult(first)).toMatchObject(input);
    expect(parseToolResult(second)).toMatchObject(secondInput);
    expect(parseToolResult(first).documentId).not.toBe(
      parseToolResult(second).documentId,
    );
    expect(await client.readResource({ uri: APP_URI })).toEqual(before);
    const again = parseToolResult(await show(client, input));
    expect(again.documentId).toBe(parseToolResult(first).documentId);
    expect(again.cardId).not.toBe(parseToolResult(first).cardId);
    expect(JSON.stringify(before)).not.toContain('SECOND_DOCUMENT_MARKER');
    expect(await readdir(root)).toEqual([]);
    const resource = before.contents[0];
    if (!('text' in resource)) throw new Error('Expected an HTML resource.');
    const display = {
      type: 'mcp_app',
      html: resource.text,
      toolResult: first,
      toolArguments: input,
      fallbackText: `${input.title}\n${input.summary}`,
    };
    expect(Buffer.byteLength(JSON.stringify(display))).toBeLessThan(
      2 * 1024 * 1024,
    );
    await client.close();
    const restarted = await connect(root);
    expect(parseToolResult(await show(restarted, input)).documentId).toBe(
      parseToolResult(first).documentId,
    );
  });

  it('keeps generated source out of the public summary and round-trips Unicode', async () => {
    const client = await connect(await temporary());
    const candidate = {
      ...input,
      title: '容量模拟 😀',
      summary: '修改输入参数，查看本地估计。',
      html: '<p>PRIVATE_HTML_MARKER 中文 😀</p>',
      javascript: 'const PRIVATE_JAVASCRIPT_MARKER = "中文 😀";',
    };
    const result = await show(client, candidate);
    expect(parseToolResult(result)).toMatchObject(candidate);
    const publicOutput = JSON.stringify({
      content: result.content,
      structuredContent: result.structuredContent,
    });
    expect(publicOutput).toContain(candidate.summary);
    expect(publicOutput).not.toContain('PRIVATE_HTML_MARKER');
    expect(publicOutput).not.toContain('PRIVATE_JAVASCRIPT_MARKER');
    expect(result._meta).toHaveProperty(META_KEY);
  });

  it('rejects invalid or oversized candidates with short errors and no partial snapshot', async () => {
    const client = await connect(await temporary());
    const candidates = [
      {},
      { ...input, title: '' },
      { ...input, html: 42 },
      { ...input, css: 'x'.repeat(6001) },
      { ...input, javascript: 'x'.repeat(12_001) },
      { ...input, html: '界'.repeat(8000) },
      { ...input, html: '\u0001'.repeat(8000) },
      { ...input, html: 'h'.repeat(12_000), javascript: 'j'.repeat(12_000) },
      { ...input, ['UNTRUSTED_' + 'x'.repeat(40_000)]: true },
      {
        title: [],
        summary: [],
        html: [],
        css: [],
        javascript: [],
        ['UNTRUSTED_' + 'x'.repeat(40_000)]: true,
      },
    ];
    for (const candidate of candidates) {
      const result = await show(client, candidate);
      expect(result.isError).toBe(true);
      expect(result._meta).toBeUndefined();
      expect(result.structuredContent).toBeUndefined();
      expect(JSON.stringify(result).length).toBeLessThan(512);
      expect(JSON.stringify(result)).toMatch(
        /INVALID_DOCUMENT|Input validation error/,
      );
      expect(JSON.stringify(result)).not.toContain('UNTRUSTED_');
    }
    expect(parseToolResult(await show(client, input))).toMatchObject(input);
  });

  it('runs the packed extension outside the source tree without node_modules', async () => {
    const output = await temporary();
    const packageManagerCli = process.env['npm_execpath'];
    const npmCli =
      packageManagerCli && basename(packageManagerCli) === 'npm-cli.js'
        ? packageManagerCli
        : process.platform === 'win32'
          ? join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js')
          : undefined;
    const packed = JSON.parse(
      execFileSync(
        npmCli ? process.execPath : 'npm',
        [
          ...(npmCli ? [npmCli] : []),
          'pack',
          '--ignore-scripts',
          '--pack-destination',
          output,
          '--json',
        ],
        { cwd: packageRoot, encoding: 'utf8', timeout: 30_000 },
      ),
    ) as Array<{ filename: string; files: Array<{ path: string }> }>;
    const files = packed[0].files.map((file) => file.path);
    expect(files).toEqual(
      expect.arrayContaining([
        'dist/main.js',
        'dist/app.html',
        'dist/THIRD_PARTY_NOTICES.txt',
        'qwen-extension.json',
        'skills/generated-ui/SKILL.md',
        'README.md',
      ]),
    );
    expect(
      files.some(
        (file) => file.startsWith('src/') || file.startsWith('node_modules/'),
      ),
    ).toBe(false);
    execFileSync(
      'tar',
      ['-xzf', join(output, packed[0].filename), '-C', output],
      { timeout: 10_000 },
    );
    const root = await temporary();
    const client = await connect(root, join(output, 'package/dist/main.js'));
    expect(parseToolResult(await show(client, input))).toMatchObject(input);
    expect(
      (await client.readResource({ uri: APP_URI })).contents[0],
    ).toHaveProperty('text');
    const manifest = JSON.parse(
      await readFile(join(output, 'package/qwen-extension.json'), 'utf8'),
    );
    expect(manifest.mcpServers['generated-ui'].includeTools).toEqual([
      'generated_ui_show',
    ]);
    expect(await readdir(root)).toEqual([]);
  }, 45_000);
});
