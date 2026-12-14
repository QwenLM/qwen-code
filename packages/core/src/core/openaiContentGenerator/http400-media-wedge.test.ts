/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Content, GenerateContentResponse, Part } from '@google/genai';
import { OpenAIContentGenerator } from './openaiContentGenerator.js';
import { DefaultOpenAICompatibleProvider } from './provider/default.js';
import type {
  ContentGeneratorConfig,
  InputModalities,
} from '../contentGenerator.js';
import { AuthType } from '../../utils/auth-type.js';
import type { Config } from '../../config/config.js';
import { getErrorStatus } from '../../utils/errors.js';
import { collect, userText } from '../../test-utils/model-fixtures.js';
import { parseImageDimensions } from './media-rejection.js';

/**
 * End-to-end repro for #10693: an OpenAI-compatible route that serves
 * text fine but 400s any request carrying an inline media part (the
 * idealab preset family rejecting `image_url` data URLs with
 * "用户没有正确设置模型参数"). A real local HTTP server plays the gateway:
 * bodies containing an inline media part get a 400, everything else gets
 * a valid chat completion. Drives the real OpenAI SDK + pipeline path.
 *
 * Pre-fix behaviour (the bug): the image-bearing request throws the 400
 * straight to the user, exactly one wire request is made, and the only
 * affordance is a retry that resends the identical history — the turn is
 * wedged until the user finds generationConfig.modalities.image=false.
 */

const GATEWAY_REJECTION = JSON.stringify({
  error: {
    message: '用户没有正确设置模型参数',
    type: 'invalid_request_error',
    code: 'invalid_parameter',
  },
});

// 1x1 JPEG, base64 — a fully valid, decodable image, like the re-encoded
// JPEG that image-view.ts puts on the wire in the report.
const TINY_JPEG_BASE64 =
  '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==';

const MODEL = 'qwen3.8-max-dogfooding';
const WIRE_MEDIA_TYPES = ['image_url', 'input_audio', 'video_url', 'file'];
type WireMediaType = 'image_url' | 'input_audio' | 'video_url' | 'file';

type MediaCase = {
  name: string;
  mimeType: string;
  modalities: InputModalities;
  wireType: WireMediaType;
};

const mediaCase = (
  name: string,
  mimeType: string,
  modalities: InputModalities,
  wireType: WireMediaType,
): MediaCase => ({ name, mimeType, modalities, wireType });

const MEDIA_CASES: MediaCase[] = [
  mediaCase('image', 'image/jpeg', { image: true }, 'image_url'),
  mediaCase('audio', 'audio/wav', { audio: true }, 'input_audio'),
  mediaCase('video', 'video/mp4', { video: true }, 'video_url'),
  mediaCase('pdf', 'application/pdf', { pdf: true }, 'file'),
];

let server: Server;
let baseUrl: string;
const receivedBodies: Array<Record<string, unknown>> = [];

function requestHasInlineMedia(body: Record<string, unknown>): boolean {
  const messages = body['messages'];
  if (!Array.isArray(messages)) return false;
  return messages.some((message) => {
    const content = (message as { content?: unknown }).content;
    return (
      Array.isArray(content) &&
      content.some((part) =>
        WIRE_MEDIA_TYPES.includes((part as { type?: unknown }).type as string),
      )
    );
  });
}

/** A chat completion (or chunk) from the fake gateway answering `ok`. */
function completion(object: string, choice: Record<string, unknown>) {
  return {
    id: 'chatcmpl-test',
    object,
    created: 1,
    model: MODEL,
    choices: [{ index: 0, ...choice, finish_reason: 'stop' }],
  };
}

const PIXEL_LIMIT = 14_745_600;

function extractInlineImageUrls(body: Record<string, unknown>): string[] {
  const messages = body['messages'];
  if (!Array.isArray(messages)) return [];
  const urls: string[] = [];
  for (const message of messages) {
    const content = (message as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      const imageUrl = (
        part as { type?: unknown; image_url?: { url?: string } }
      ).image_url?.url;
      if (
        (part as { type?: unknown }).type === 'image_url' &&
        typeof imageUrl === 'string'
      ) {
        urls.push(imageUrl);
      }
    }
  }
  return urls;
}

function findOversizedImageError(body: Record<string, unknown>): string | null {
  for (const url of extractInlineImageUrls(body)) {
    const commaIdx = url.indexOf(',');
    if (!url.startsWith('data:') || commaIdx < 0) continue;
    const dims = parseImageDimensions(
      Buffer.from(url.slice(commaIdx + 1), 'base64'),
    );
    if (dims && dims.width * dims.height > PIXEL_LIMIT) {
      return `image is ${dims.width}x${dims.height}; the limit before resizing is ${PIXEL_LIMIT} pixels`;
    }
  }
  return null;
}

beforeAll(async () => {
  // Same bootstrap as the app entrypoint: buildClient installs an undici
  // dispatcher, which requires the runtime fetch module to be preloaded.
  const { preloadRuntimeFetchModule } = await import(
    '../../utils/runtimeFetchOptions.js'
  );
  await preloadRuntimeFetchModule();

  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      receivedBodies.push(body as Record<string, unknown>);
      const serializedBody = JSON.stringify(body);
      const respond = (status: number, contentType: string, text: string) => {
        res.writeHead(status, { 'Content-Type': contentType });
        res.end(text);
      };
      const hasInlineMedia = requestHasInlineMedia(
        body as Record<string, unknown>,
      );
      if (serializedBody.includes('TWO_OFFENDER_AREA_CAP_MARKER')) {
        const areaLimit = 40_000;
        const dimsList = extractInlineImageUrls(
          body as Record<string, unknown>,
        ).map((url) => {
          const commaIdx = url.indexOf(',');
          return commaIdx >= 0
            ? parseImageDimensions(
                Buffer.from(url.slice(commaIdx + 1), 'base64'),
              )
            : null;
        });
        const offending = dimsList.find(
          (dims) => dims && dims.width * dims.height > areaLimit,
        );
        if (offending) {
          return respond(
            400,
            'application/json',
            JSON.stringify({
              error: {
                message: `invalid image dimensions ${offending.width}x${offending.height}; max ${areaLimit} pixels`,
                type: 'invalid_request_error',
              },
            }),
          );
        }
      } else if (serializedBody.includes('PIXEL_LIMIT_ONLY_MARKER')) {
        const pixelError = findOversizedImageError(
          body as Record<string, unknown>,
        );
        if (pixelError) {
          return respond(
            400,
            'application/json',
            JSON.stringify({
              error: { message: pixelError, type: 'invalid_request_error' },
            }),
          );
        }
        if (
          hasInlineMedia &&
          serializedBody.includes('FALLBACK_REJECT_REMAINING_MARKER')
        ) {
          return respond(400, 'application/json', GATEWAY_REJECTION);
        }
      } else if (
        hasInlineMedia &&
        serializedBody.includes('ECHO_CUSTOM_HEADER_MARKER')
      ) {
        const proxyAuth = req.headers['x-proxy-auth'] ?? '';
        return respond(
          400,
          'application/json',
          JSON.stringify({
            error: {
              message: `invalid image; X-Proxy-Auth: ${String(proxyAuth)}`,
              type: 'invalid_request_error',
            },
          }),
        );
      } else if (
        hasInlineMedia ||
        serializedBody.includes('REJECT_ALWAYS_MARKER')
      ) {
        return respond(400, 'application/json', GATEWAY_REJECTION);
      }
      if (serializedBody.includes('RETRY_429_MARKER')) {
        return respond(429, 'application/json', GATEWAY_REJECTION);
      }
      if (body['stream'] === true) {
        const chunk = completion('chat.completion.chunk', {
          delta: { role: 'assistant', content: 'ok' },
        });
        return respond(
          200,
          'text/event-stream',
          `data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`,
        );
      }
      respond(
        200,
        'application/json',
        JSON.stringify({
          ...completion('chat.completion', {
            message: { role: 'assistant', content: 'ok' },
          }),
          usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}/v1`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
});

function createGenerator(
  modalities?: InputModalities,
  customHeaders?: Record<string, string>,
): OpenAIContentGenerator {
  const contentGeneratorConfig: ContentGeneratorConfig = {
    model: MODEL,
    apiKey: 'test-key',
    baseUrl,
    authType: AuthType.USE_OPENAI,
    maxRetries: 0,
    ...(modalities ? { modalities } : {}),
    ...(customHeaders ? { customHeaders } : {}),
  };
  const cliConfig = {
    getCliVersion: () => '0.0.0-test',
    getProxy: () => undefined,
    getSessionId: () => 'test-session',
    // The generator above is this Config's own model, so its sources apply —
    // unless the retry below degrades the media, in which case they must not.
    getContentGeneratorConfig: () => contentGeneratorConfig,
    getContentGeneratorConfigSources: () => ({
      modalities: { kind: 'modelProviders' },
    }),
  } as unknown as Config;
  const provider = new DefaultOpenAICompatibleProvider(
    contentGeneratorConfig,
    cliConfig,
  );
  return new OpenAIContentGenerator(
    contentGeneratorConfig,
    cliConfig,
    provider,
  );
}

/** Clears the wire log, then sends one non-streaming request. */
function generate(
  modalities: InputModalities | undefined,
  contents: Content[],
  promptId: string,
): Promise<GenerateContentResponse> {
  receivedBodies.length = 0;
  const generator = createGenerator(modalities);
  return generator.generateContent({ model: MODEL, contents }, promptId);
}

/** Like `generate`, but returns what the request rejected with. */
async function generateError(
  ...args: Parameters<typeof generate>
): Promise<unknown> {
  try {
    await generate(...args);
  } catch (error) {
    return error;
  }
  return undefined;
}

const hasOkText = (response: GenerateContentResponse) =>
  response.candidates?.[0]?.content?.parts?.some((part) => part.text === 'ok');

function mediaBearingContents(
  media: MediaCase = MEDIA_CASES[0]!,
  text = 'what is in this file?',
): Content[] {
  return [
    {
      role: 'user',
      parts: [
        { text },
        {
          inlineData: {
            mimeType: media.mimeType,
            data: media.name === 'image' ? TINY_JPEG_BASE64 : 'base64data',
            displayName: `${media.name}.bin`,
          },
        },
      ],
    },
  ];
}

function bodyHasPlaceholder(
  body: Record<string, unknown>,
  placeholder = 'Omitted image file',
): boolean {
  return JSON.stringify(body).includes(placeholder);
}

function bodyHasPartType(
  body: Record<string, unknown>,
  type: WireMediaType,
): boolean {
  return JSON.stringify(body).includes(`"type":"${type}"`);
}

describe('issue #10693: gateway 400 on media-bearing OpenAI-compatible requests', () => {
  it('drops the modalities source on the degraded retry', async () => {
    // The entry *does* declare image support — that is why the image went on
    // the wire — so a retry placeholder naming that declaration would send the
    // operator to a key that is already correct (QwenLM/qwen-code#16185).
    const response = await generate(
      { image: true },
      mediaBearingContents(),
      'prompt-16185-source',
    );

    expect(hasOkText(response)).toBe(true);
    expect(receivedBodies).toHaveLength(2);
    // The declaration is exactly why the first attempt carried the image.
    expect(requestHasInlineMedia(receivedBodies[0]!)).toBe(true);
    expect(bodyHasPlaceholder(receivedBodies[1]!)).toBe(true);
    expect(bodyHasPlaceholder(receivedBodies[1]!, 'this provider entry')).toBe(
      false,
    );
    // The degraded retry uses the provider-reason placeholder, so it must not
    // repeat the source attribution or the unsupported-modality claim.
    expect(JSON.stringify(receivedBodies[1]!)).not.toContain(
      "Model 'qwen3.8-max-dogfooding' does not support image input",
    );
  });

  it.each(MEDIA_CASES)(
    'recovers $name by retrying once with the media degraded to a placeholder carrying the 400 reason',
    async (media) => {
      const response = await generate(
        media.modalities,
        mediaBearingContents(media),
        `prompt-10693-${media.name}`,
      );

      expect(hasOkText(response)).toBe(true);
      expect(receivedBodies).toHaveLength(2);
      expect(bodyHasPartType(receivedBodies[0]!, media.wireType)).toBe(true);
      expect(requestHasInlineMedia(receivedBodies[1]!)).toBe(false);
      expect(
        bodyHasPlaceholder(receivedBodies[1]!, `Omitted ${media.name} file`),
      ).toBe(true);
      expect(JSON.stringify(receivedBodies[1]!)).toContain(
        '用户没有正确设置模型参数',
      );
      expect(JSON.stringify(receivedBodies[1]!)).not.toContain(
        'does not support',
      );
    },
  );

  it('recovers the streaming path after the media-bearing request is rejected', async () => {
    receivedBodies.length = 0;
    const generator = createGenerator({ image: true });

    const stream = await generator.generateContentStream(
      { model: MODEL, contents: mediaBearingContents() },
      'prompt-10693-stream',
    );
    const responses: GenerateContentResponse[] = await collect(stream);

    expect(responses.some(hasOkText)).toBe(true);
    expect(receivedBodies).toHaveLength(2);
    expect(requestHasInlineMedia(receivedBodies[0]!)).toBe(true);
    expect(requestHasInlineMedia(receivedBodies[1]!)).toBe(false);
    expect(bodyHasPlaceholder(receivedBodies[1]!)).toBe(true);
  });

  it.each([
    ['the same 400', 'REJECT_ALWAYS_MARKER', 400],
    ['a different 429', 'RETRY_429_MARKER', 429],
  ] as const)(
    'surfaces %s when the degraded retry fails',
    async (_, marker, status) => {
      const caught = await generateError(
        { image: true },
        mediaBearingContents(MEDIA_CASES[0]!, marker),
        'prompt-10693-retry-failure',
      );

      expect(getErrorStatus(caught)).toBe(status);
      expect(receivedBodies).toHaveLength(2);
      expect(requestHasInlineMedia(receivedBodies[1]!)).toBe(false);
      expect(bodyHasPlaceholder(receivedBodies[1]!)).toBe(true);
    },
  );

  it('keeps text-only requests on the single-attempt path', async () => {
    const response = await generate(
      { image: true },
      [{ role: 'user', parts: [{ text: 'plain text turn' }] }],
      'prompt-10693-text',
    );

    expect(hasOkText(response)).toBe(true);
    expect(receivedBodies).toHaveLength(1);
  });

  it('leaves the explicit modality-off placeholder path unchanged', async () => {
    // No modalities set → the converter's existing placeholder path fires
    // on the first attempt; the gateway never sees an image part.
    const response = await generate(
      undefined,
      mediaBearingContents(),
      'prompt-10693-off',
    );

    expect(hasOkText(response)).toBe(true);
    expect(receivedBodies).toHaveLength(1);
    expect(requestHasInlineMedia(receivedBodies[0]!)).toBe(false);
    expect(
      bodyHasPlaceholder(receivedBodies[0]!, 'Unsupported image file'),
    ).toBe(true);
    expect(JSON.stringify(receivedBodies[0]!)).toContain(
      'does not support image input',
    );
  });

  it('surfaces non-media 400s unchanged, without a degradation retry', async () => {
    // No media in this request, so the gateway's 400 cannot be the media
    // shape and must reach the user as before.
    const caught = await generateError(
      { image: true },
      [userText('some REJECT_ALWAYS_MARKER request')],
      'prompt-10693-non-media',
    );

    expect(caught).toBeDefined();
    expect(getErrorStatus(caught)).toBe(400);
    expect(receivedBodies).toHaveLength(1);
  });
});

describe('issue #20115: targeted 400-media retry preserves valid images and surfaces real error', () => {
  async function createImagePart(
    width: number,
    height: number,
    format: 'jpeg' | 'gif',
    displayName: string,
  ): Promise<Part> {
    const bytes = await sharp({
      create: { width, height, channels: 3, background: '#336699' },
    })
      [format]()
      .toBuffer();
    return {
      inlineData: {
        mimeType: `image/${format}`,
        data: bytes.toString('base64'),
        displayName,
      },
    };
  }

  async function multiImageTurnContents(marker: string): Promise<Content[]> {
    const jpeg1 = await createImagePart(1512, 794, 'jpeg', 'IMG_1170.jpg');
    const jpeg2 = await createImagePart(1307, 924, 'jpeg', 'g1kphss6k.jpg');
    const oversizedGif = await createImagePart(
      4618,
      3268,
      'gif',
      'HY3020e-1.gif',
    );
    return [
      {
        role: 'user',
        parts: [{ text: `Read these three images (${marker})` }],
      },
      {
        role: 'model',
        parts: [
          { functionCall: { id: 'c1', name: 'read_file', args: {} } },
          { functionCall: { id: 'c2', name: 'read_file', args: {} } },
          { functionCall: { id: 'c3', name: 'read_file', args: {} } },
        ],
      },
      {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'c1',
              name: 'read_file',
              response: { output: 'ok' },
              parts: [jpeg1],
            },
          },
          {
            functionResponse: {
              id: 'c2',
              name: 'read_file',
              response: { output: 'ok' },
              parts: [jpeg2],
            },
          },
          {
            functionResponse: {
              id: 'c3',
              name: 'read_file',
              response: { output: 'ok' },
              parts: [oversizedGif],
            },
          },
        ],
      },
    ];
  }

  it('degrades only the oversized GIF, keeps both valid JPEGs intact, and reports the pixel limit', async () => {
    const response = await generate(
      { image: true },
      await multiImageTurnContents('PIXEL_LIMIT_ONLY_MARKER'),
      'prompt-20115-targeted',
    );

    expect(hasOkText(response)).toBe(true);
    expect(receivedBodies).toHaveLength(2);
    expect(extractInlineImageUrls(receivedBodies[0]!)).toHaveLength(3);
    const survivingUrls = extractInlineImageUrls(receivedBodies[1]!);
    expect(survivingUrls).toHaveLength(2);
    expect(
      survivingUrls.every((url) => url.startsWith('data:image/jpeg;base64,')),
    ).toBe(true);
    const survivingDims = survivingUrls.map((url) =>
      parseImageDimensions(
        Buffer.from(url.slice(url.indexOf(',') + 1), 'base64'),
      ),
    );
    expect(survivingDims).toEqual([
      { width: 1512, height: 794 },
      { width: 1307, height: 924 },
    ]);

    const retryBody = JSON.stringify(receivedBodies[1]!);
    expect(retryBody).toContain('Omitted image file: \\"HY3020e-1.gif\\"');
    expect(retryBody).toContain(
      'image is 4618x3268; the limit before resizing is 14745600 pixels',
    );
    expect(retryBody).not.toContain('IMG_1170.jpg');
    expect(retryBody).not.toContain('g1kphss6k.jpg');
    expect(retryBody).not.toContain('does not support image input');
  });

  it('preserves valid JPEGs on the streaming path too', async () => {
    receivedBodies.length = 0;
    const generator = createGenerator({ image: true });

    const stream = await generator.generateContentStream(
      {
        model: MODEL,
        contents: await multiImageTurnContents('PIXEL_LIMIT_ONLY_MARKER'),
      },
      'prompt-20115-stream',
    );
    const responses: GenerateContentResponse[] = await collect(stream);

    expect(responses.some(hasOkText)).toBe(true);
    expect(receivedBodies).toHaveLength(2);
    expect(extractInlineImageUrls(receivedBodies[0]!)).toHaveLength(3);
    expect(extractInlineImageUrls(receivedBodies[1]!)).toHaveLength(2);
  });

  it('reports the real 400 reason even when the oversized GIF is the only image', async () => {
    const oversizedGif = await createImagePart(
      4618,
      3268,
      'gif',
      'HY3020e-1.gif',
    );
    const response = await generate(
      { image: true },
      [
        {
          role: 'user',
          parts: [
            { text: 'Describe this GIF (PIXEL_LIMIT_ONLY_MARKER)' },
            oversizedGif,
          ],
        },
      ],
      'prompt-20115-single',
    );

    expect(hasOkText(response)).toBe(true);
    expect(receivedBodies).toHaveLength(2);
    expect(extractInlineImageUrls(receivedBodies[1]!)).toHaveLength(0);
    const retryBody = JSON.stringify(receivedBodies[1]!);
    expect(retryBody).toContain('Omitted image file: \\"HY3020e-1.gif\\"');
    expect(retryBody).toContain(
      'image is 4618x3268; the limit before resizing is 14745600 pixels',
    );
    expect(retryBody).not.toContain('does not support image input');
  });

  it('falls back once to degrading all remaining media when the targeted retry still returns 400', async () => {
    const response = await generate(
      { image: true },
      await multiImageTurnContents(
        'PIXEL_LIMIT_ONLY_MARKER FALLBACK_REJECT_REMAINING_MARKER',
      ),
      'prompt-20115-fallback',
    );

    expect(hasOkText(response)).toBe(true);
    expect(receivedBodies).toHaveLength(3);
    expect(extractInlineImageUrls(receivedBodies[0]!)).toHaveLength(3);
    expect(extractInlineImageUrls(receivedBodies[1]!)).toHaveLength(2);
    expect(extractInlineImageUrls(receivedBodies[2]!)).toHaveLength(0);
    expect(JSON.stringify(receivedBodies[2]!)).toContain('14745600 pixels');
    expect(JSON.stringify(receivedBodies[2]!)).toContain(
      '用户没有正确设置模型参数',
    );
  });

  it('degrades both a reported-dims offender and an area-cap offender on the first targeted retry', async () => {
    const wide = await createImagePart(3000, 100, 'jpeg', 'wide.jpg');
    const areaOffender = await createImagePart(250, 250, 'jpeg', 'area.jpg');
    const small = await createImagePart(100, 100, 'jpeg', 'small.jpg');
    const response = await generate(
      { image: true },
      [
        {
          role: 'user',
          parts: [
            { text: 'Inspect these (TWO_OFFENDER_AREA_CAP_MARKER)' },
            wide,
            areaOffender,
            small,
          ],
        },
      ],
      'prompt-20115-two-offenders',
    );

    expect(hasOkText(response)).toBe(true);
    expect(receivedBodies).toHaveLength(2);
    expect(extractInlineImageUrls(receivedBodies[0]!)).toHaveLength(3);
    const survivingUrls = extractInlineImageUrls(receivedBodies[1]!);
    expect(survivingUrls).toHaveLength(1);
    expect(
      parseImageDimensions(
        Buffer.from(
          survivingUrls[0]!.slice(survivingUrls[0]!.indexOf(',') + 1),
          'base64',
        ),
      ),
    ).toEqual({ width: 100, height: 100 });
  });

  it('redacts echoed customHeaders values from generator config in degraded retry placeholders', async () => {
    const customSecret = 'tok_TESTMARKER123456';
    receivedBodies.length = 0;
    const generator = createGenerator(
      { image: true },
      { 'X-Proxy-Auth': customSecret },
    );

    const response = await generator.generateContent(
      {
        model: MODEL,
        contents: mediaBearingContents(
          MEDIA_CASES[0]!,
          'ECHO_CUSTOM_HEADER_MARKER',
        ),
      },
      'prompt-20115-custom-header-redaction',
    );

    expect(hasOkText(response)).toBe(true);
    expect(receivedBodies).toHaveLength(2);
    const retryBody = JSON.stringify(receivedBodies[1]!);
    expect(retryBody).toContain('X-Proxy-Auth: <redacted>');
    expect(retryBody).not.toContain(customSecret);
  });
});
