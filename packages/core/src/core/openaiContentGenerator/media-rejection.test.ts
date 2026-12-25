/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content, Part } from '@google/genai';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import {
  formatMediaRejectionReason,
  parseImageDimensions,
  selectRejectedMediaParts,
} from './media-rejection.js';

async function makeImagePart(
  width: number,
  height: number,
  format: 'jpeg' | 'png' | 'webp' | 'gif',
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

describe('parseImageDimensions', () => {
  it.each(['gif', 'png', 'jpeg', 'webp'] as const)(
    'reads width and height from %s bytes',
    async (format) => {
      const bytes = await sharp({
        create: { width: 320, height: 180, channels: 3, background: '#112233' },
      })
        [format]()
        .toBuffer();
      expect(parseImageDimensions(bytes)).toEqual({ width: 320, height: 180 });
    },
  );

  it('reads dimensions from a 4618x3268 GIF header', async () => {
    const bytes = await sharp({
      create: { width: 4618, height: 3268, channels: 3, background: '#112233' },
    })
      .gif()
      .toBuffer();
    expect(parseImageDimensions(bytes)).toEqual({ width: 4618, height: 3268 });
  });

  it('returns null for truncated or non-image buffers', () => {
    expect(parseImageDimensions(Buffer.from('not an image'))).toBeNull();
    expect(parseImageDimensions(Buffer.alloc(0))).toBeNull();
    expect(parseImageDimensions(Buffer.from('GIF89a'))).toBeNull();
  });
});

describe('formatMediaRejectionReason', () => {
  it('strips a redundant leading 400 prefix and collapses whitespace', () => {
    const err = new Error(
      '400 image is 4618x3268;\n  the limit before resizing is 14745600 pixels',
    );
    expect(formatMediaRejectionReason(err)).toBe(
      'image is 4618x3268; the limit before resizing is 14745600 pixels',
    );
  });

  it('redacts proxy credentials embedded in the error message or nested provider error', () => {
    const err = new Error(
      '400 proxy http://alice:super-secret@proxy.local:8080 rejected image',
    );
    expect(formatMediaRejectionReason(err)).not.toContain('super-secret');

    const nestedErr = Object.assign(new Error('400 Bad Request'), {
      error: {
        message: 'upstream http://bob:nested-secret@proxy.local:8080 failed',
      },
    });
    const formattedNested = formatMediaRejectionReason(nestedErr);
    expect(formattedNested).not.toContain('nested-secret');
    expect(formattedNested).toContain('<redacted>@proxy.local:8080');
  });

  it('bounds overly long error messages', () => {
    const err = new Error(`400 ${'x'.repeat(1000)}`);
    const formatted = formatMediaRejectionReason(err);
    expect(formatted.length).toBeLessThanOrEqual(400);
    expect(formatted.endsWith('...')).toBe(true);
  });

  it('redacts a credential an upstream gateway echoes back in its 400 body', () => {
    const err = Object.assign(
      new Error(
        '400 image is 4618x3268 (Authorization: Bearer sk-live-SECRETVALUE123456)',
      ),
      { status: 400 },
    );
    const formatted = formatMediaRejectionReason(err);
    expect(formatted).not.toContain('SECRETVALUE123456');
    expect(formatted).toContain('Authorization: <redacted>');
    expect(formatted).toContain('image is 4618x3268');

    const bare = formatMediaRejectionReason(
      new Error('400 rejected key sk-live-SECRETVALUE123456'),
    );
    expect(bare).not.toContain('SECRETVALUE123456');
  });

  it('redacts a credential echoed as a JSON header dump or a bare bearer token', () => {
    const jsonAuth = formatMediaRejectionReason(
      new Error('400 bad image {"Authorization":"Bearer TEST_MARKER"}'),
    );
    expect(jsonAuth).not.toContain('TEST_MARKER');
    expect(jsonAuth).toContain('{"Authorization":"<redacted>"}');

    const jsonApiKey = formatMediaRejectionReason(
      new Error('400 bad image {"x-api-key":"TEST_MARKER"}'),
    );
    expect(jsonApiKey).not.toContain('TEST_MARKER');
    expect(jsonApiKey).toContain('{"x-api-key":"<redacted>"}');

    // A token with no `sk-` prefix to key on, and no header name in front of it.
    const bareBearer = formatMediaRejectionReason(
      new Error(
        '400 rejected Bearer eyJhbGciOiJIUzI1NiJ9.SECRETPAYLOAD.signature',
      ),
    );
    expect(bareBearer).not.toContain('SECRETPAYLOAD');
    expect(bareBearer).toContain('Bearer <redacted>');
    expect(
      formatMediaRejectionReason(new Error('400 Bearer abcdefghijklmnop')),
    ).toBe('Bearer <redacted>');

    // Surfacing the real reason is the point of this path, so prose that only
    // names the scheme must survive.
    expect(
      formatMediaRejectionReason(
        new Error('400 use Bearer authentication for this endpoint'),
      ),
    ).toBe('use Bearer authentication for this endpoint');
  });

  it('redacts user-configured custom header secrets and escaped JSON header dumps without duplicating the reason', () => {
    const customHeader = formatMediaRejectionReason(
      new Error('400 bad image; X-Proxy-Auth: tok_TESTMARKER123456'),
      ['tok_TESTMARKER123456'],
    );
    expect(customHeader).not.toContain('tok_TESTMARKER123456');
    expect(customHeader).toContain('X-Proxy-Auth: <redacted>');
    expect(
      formatMediaRejectionReason(
        new Error('400 X-Proxy-Auth: abc123; X-Token: long  secret'),
        ['abc123', 'long  secret'],
      ),
    ).toBe('X-Proxy-Auth: <redacted>; X-Token: <redacted>');

    const escapedBody = formatMediaRejectionReason(
      new Error('400 bad image {\\"x-api-key\\":\\"gw_TESTMARKER123456\\"}'),
    );
    expect(escapedBody).not.toContain('gw_TESTMARKER123456');
    expect(escapedBody).toContain('\\"x-api-key\\":\\"<redacted>\\"');

    const nestedEscaped = formatMediaRejectionReason(
      new Error(
        '400 {"message":"bad image","details":"{\\"x-api-key\\":\\"gw_TESTMARKER123456\\"}"}',
      ),
    );
    expect(nestedEscaped).not.toContain('gw_TESTMARKER123456');
    expect(nestedEscaped.match(/bad image/g)).toHaveLength(1);
    expect(nestedEscaped.length).toBeLessThanOrEqual(400);
  });
});

describe('selectRejectedMediaParts', () => {
  it('selects only the oversized GIF when a multi-image turn hits a pixel-limit 400', async () => {
    const jpeg1 = await makeImagePart(1512, 794, 'jpeg', 'IMG_1170.jpg');
    const jpeg2 = await makeImagePart(1307, 924, 'jpeg', 'g1kphss6k.jpg');
    const oversizedGif = await makeImagePart(
      4618,
      3268,
      'gif',
      'HY3020e-1.gif',
    );

    const contents: Content[] = [
      {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'call-1',
              name: 'read_file',
              response: { output: 'ok' },
              parts: [jpeg1],
            },
          },
          {
            functionResponse: {
              id: 'call-2',
              name: 'read_file',
              response: { output: 'ok' },
              parts: [jpeg2],
            },
          },
          {
            functionResponse: {
              id: 'call-3',
              name: 'read_file',
              response: { output: 'ok' },
              parts: [oversizedGif],
            },
          },
        ],
      },
    ];

    const error = Object.assign(
      new Error(
        '400 image is 4618x3268; the limit before resizing is 14745600 pixels',
      ),
      { status: 400 },
    );

    const selected = selectRejectedMediaParts(contents, { image: true }, error);
    expect(selected).toBeDefined();
    expect(selected!.size).toBe(1);
    expect(selected!.has(oversizedGif)).toBe(true);
    expect(selected!.has(jpeg1)).toBe(false);
    expect(selected!.has(jpeg2)).toBe(false);
  });

  it('selects oversized images by pixel limit even when WxH is absent', async () => {
    const small = await makeImagePart(800, 600, 'jpeg', 'small.jpg');
    const huge = await makeImagePart(4000, 4000, 'gif', 'huge.gif');
    const contents: Content[] = [{ role: 'user', parts: [small, huge] }];
    const error = new Error('400 image exceeds limit of 14,745,600 pixels');

    const selected = selectRejectedMediaParts(contents, { image: true }, error);
    expect(selected).toBeDefined();
    expect(selected!.size).toBe(1);
    expect(selected!.has(huge)).toBe(true);
  });

  it('selects parts matching an explicit MIME type or filename in the 400 message', async () => {
    const jpeg = await makeImagePart(100, 100, 'jpeg', 'ok.jpg');
    const gif = await makeImagePart(100, 100, 'gif', 'anim.gif');
    const contents: Content[] = [{ role: 'user', parts: [jpeg, gif] }];

    const byMime = selectRejectedMediaParts(
      contents,
      { image: true },
      new Error('400 unsupported media type: image/gif'),
    );
    expect(byMime?.has(gif)).toBe(true);
    expect(byMime?.has(jpeg)).toBe(false);

    const byName = selectRejectedMediaParts(
      contents,
      { image: true },
      new Error('400 failed to decode anim.gif'),
    );
    expect(byName?.has(gif)).toBe(true);
    expect(byName?.has(jpeg)).toBe(false);
  });

  it('treats max WxH dimension limits (including <=) as upper bounds instead of matching valid images at the limit', async () => {
    const atLimit = await makeImagePart(2048, 2048, 'jpeg', 'at-limit.jpg');
    const overLimit = await makeImagePart(3000, 2000, 'gif', 'over-limit.gif');
    const contents: Content[] = [{ role: 'user', parts: [atLimit, overLimit] }];

    for (const msg of [
      '400 image dimensions exceed maximum 2048x2048',
      '400 image must be <= 2048x2048',
      '400 image must be <=2048x2048',
    ]) {
      const selected = selectRejectedMediaParts(
        contents,
        { image: true },
        new Error(msg),
      );
      expect(selected?.size).toBe(1);
      expect(selected?.has(overLimit)).toBe(true);
      expect(selected?.has(atLimit)).toBe(false);
    }
  });

  it('keeps valid same-format images when the 400 names a MIME type only to describe the oversized one', async () => {
    const jpeg1 = await makeImagePart(1512, 794, 'jpeg', 'IMG_1170.jpg');
    const jpeg2 = await makeImagePart(1307, 924, 'jpeg', 'g1kphss6k.jpg');
    const oversizedJpeg = await makeImagePart(4618, 3268, 'jpeg', 'big.jpg');
    const contents: Content[] = [
      { role: 'user', parts: [jpeg1, jpeg2, oversizedJpeg] },
    ];

    const selected = selectRejectedMediaParts(
      contents,
      { image: true },
      new Error(
        '400 image/jpeg image is 4618x3268; the limit before resizing is 14745600 pixels',
      ),
    );
    expect(selected?.size).toBe(1);
    expect(selected?.has(oversizedJpeg)).toBe(true);
    expect(selected?.has(jpeg1)).toBe(false);
    expect(selected?.has(jpeg2)).toBe(false);
  });

  it('keeps valid same-format images when a per-file error is worded as a rejection of the format', async () => {
    const small = await makeImagePart(100, 100, 'png', 'small.png');
    const wide = await makeImagePart(3000, 100, 'png', 'wide.png');
    const contents: Content[] = [{ role: 'user', parts: [small, wide] }];

    // The size limit can be separated from the MIME in the provider message.
    for (const msg of [
      '400 invalid image/png; total pixels must not exceed 40000 pixels',
      '400 Invalid image/png (3000x100 exceeds 2048x2048)',
      '400 image/png dimensions 3000x100 exceed maximum width 2048 pixels',
      '400 Invalid image/png dimensions 3000x100 exceed maximum width 2048 pixels',
      '400 Invalid image/png, exceeds maximum width 2048 pixels',
      '400 Invalid image/png; dimensions 3000x100 exceed maximum width 2048 pixels',
      '400 Invalid image/png. Dimensions 3000x100 exceed maximum width 2048 pixels',
      '400 Invalid image/png (dimensions 3000x100 exceed maximum width 2048 pixels)',
      '400 Invalid image/png\nDimensions 3000x100 exceed maximum width 2048 pixels',
      '400 image/png invalid, exceeds maximum width 2048 pixels',
      '400 Maximum width 2048 pixels. Image/png is invalid',
      '400 {"error":{"message":"image/png invalid, exceeds maximum width 2048 pixels"}}',
      '400 image/png invalid dimensions 3000x100 exceed maximum width 2048 pixels',
      '400 invalid image/png 3000x100',
      '400 invalid image/png, failed to decode wide.png',
    ]) {
      const selected = selectRejectedMediaParts(
        contents,
        { image: true },
        new Error(msg),
      );
      expect(selected?.size).toBe(1);
      expect(selected?.has(wide)).toBe(true);
      expect(selected?.has(small)).toBe(false);
    }

    const longError = Object.assign(new Error('400 bad request'), {
      error: { message: `invalid wide.png; ${'1x1,'.repeat(1500)}` },
    });
    expect(
      selectRejectedMediaParts(contents, { image: true }, longError),
    ).toBeUndefined();

    for (const msg of [
      '400 Unsupported image/png, exceeds maximum width 2048 pixels',
      '400 image/png is not supported; maximum width 2048 pixels',
    ]) {
      expect(
        selectRejectedMediaParts(contents, { image: true }, new Error(msg)),
      ).toBeUndefined();
    }
  });

  it('still refuses a whole format when the same clause states a policy limit', async () => {
    const gif = await makeImagePart(100, 100, 'gif', 'anim.gif');
    const jpeg = await makeImagePart(100, 100, 'jpeg', 'photo.jpg');
    const png = await makeImagePart(100, 100, 'png', 'shot.png');
    const contents: Content[] = [{ role: 'user', parts: [gif, jpeg, png] }];

    // A stated limit is policy rather than a measurement of one file, so it
    // must not cancel the format refusal sitting beside it.
    for (const [msg, expected] of [
      ['400 unsupported image/gif, max 40000 pixels', gif],
      ['400 unsupported image/gif, max width 40000', gif],
      ['400 unsupported image/gif, maximum dimensions 2048x2048', gif],
      ['400 unsupported image/gif, max 2048x2048', gif],
      ['400 unsupported image/gif, minimum dimensions 64x64', gif],
      ['400 image/gif is not supported, use image/jpeg, max 40000 pixels', gif],
      ['400 invalid image/png, exceeds 40000 pixels', png],
      ['400 invalid image/png, exceeds maximum width 2048 pixels', png],
    ] as const) {
      const selected = selectRejectedMediaParts(
        contents,
        { image: true },
        new Error(msg),
      );
      expect(selected?.size).toBe(1);
      expect(selected?.has(expected)).toBe(true);
    }
  });

  it('keeps the axis of a single-axis pixel limit instead of comparing the longest edge', async () => {
    const portrait = await makeImagePart(1000, 3000, 'jpeg', 'portrait.jpg');
    const landscape = await makeImagePart(3000, 1000, 'jpeg', 'landscape.jpg');
    const contents: Content[] = [
      { role: 'user', parts: [portrait, landscape] },
    ];

    const byWidth = selectRejectedMediaParts(
      contents,
      { image: true },
      new Error('400 image exceeds maximum width 2048 pixels'),
    );
    expect(byWidth?.size).toBe(1);
    expect(byWidth?.has(landscape)).toBe(true);
    expect(byWidth?.has(portrait)).toBe(false);

    const byHeight = selectRejectedMediaParts(
      contents,
      { image: true },
      new Error('400 image exceeds maximum height 2048 pixels'),
    );
    expect(byHeight?.size).toBe(1);
    expect(byHeight?.has(portrait)).toBe(true);
    expect(byHeight?.has(landscape)).toBe(false);
  });

  it('tries a small bare pixel cap as area only when no edge exceeds it', async () => {
    const small = await makeImagePart(100, 100, 'png', 'small.png');
    const large = await makeImagePart(300, 300, 'png', 'large.png');
    const select = (limit: string) =>
      selectRejectedMediaParts(
        [{ role: 'user', parts: [small, large] }],
        { image: true },
        new Error(`400 image exceeds maximum ${limit} pixels`),
      );
    expect(select('40000')).toEqual(new Set([large]));
    expect(select('width 40000')).toBeUndefined();
    expect(select('total 40000')).toEqual(new Set([large]));
  });

  it('reads explicit area wording as an area cap even beside "dimensions"', async () => {
    const small = await makeImagePart(100, 100, 'png', 'small.png');
    const large = await makeImagePart(300, 300, 'png', 'large.png');
    const contents: Content[] = [{ role: 'user', parts: [small, large] }];
    const select = (message: string) =>
      selectRejectedMediaParts(contents, { image: true }, new Error(message));

    expect(
      select('400 image dimensions exceed maximum total 40000 pixels'),
    ).toEqual(new Set([large]));
    // An axis word still pins the cap to a side, so neither image is condemned.
    expect(
      select('400 image exceeds maximum total width 40000 pixels'),
    ).toBeUndefined();
  });

  it('compares single-edge pixel limits against width/height rather than total pixel area', async () => {
    const icon = await makeImagePart(64, 64, 'png', 'icon.png');
    const screenshot = await makeImagePart(1512, 794, 'jpeg', 'screen.jpg');
    const wide = await makeImagePart(9000, 500, 'gif', 'wide.gif');
    const contents: Content[] = [
      { role: 'user', parts: [icon, screenshot, wide] },
    ];

    const selected = selectRejectedMediaParts(
      contents,
      { image: true },
      new Error('400 image dimensions exceed max allowed size: 8000 pixels'),
    );
    expect(selected?.size).toBe(1);
    expect(selected?.has(wide)).toBe(true);
    expect(selected?.has(screenshot)).toBe(false);
    expect(selected?.has(icon)).toBe(false);
    expect(
      selectRejectedMediaParts(
        contents,
        { image: true },
        new Error('400 image exceeds maximum 8000 pixels'),
      ),
    ).toEqual(new Set([wide]));
    expect(
      selectRejectedMediaParts(
        contents,
        { image: true },
        new Error('400 wide.gif exceeds maximum 8000 pixels'),
      ),
    ).toEqual(new Set([wide]));
    expect(
      selectRejectedMediaParts(
        [{ role: 'user', parts: [screenshot, wide] }],
        { image: true },
        new Error('400 wide.gif exceeds maximum 8000 pixels'),
      ),
    ).toEqual(new Set([wide]));
  });

  it('distinguishes rejected MIME types from allow-listed MIME types in 400 errors', async () => {
    const jpeg = await makeImagePart(100, 100, 'jpeg', 'a.jpg');
    const png = await makeImagePart(100, 100, 'png', 'b.png');
    const gif = await makeImagePart(100, 100, 'gif', 'c.gif');
    const contents: Content[] = [{ role: 'user', parts: [jpeg, png, gif] }];

    for (const msg of [
      '400 Unsupported media type image/gif; convert to image/jpeg',
      '400 Unsupported image/gif. Supported: image/jpeg, image/png, image/webp',
      '400 Unsupported image/gif (supported: image/jpeg, image/png)',
      '400 Unsupported media type: image/gif (only image/jpeg is supported)',
      '400 image/gif is not supported: only image/jpeg is supported',
      '400 Unsupported image format; only image/jpeg and image/png are supported',
    ]) {
      const selected = selectRejectedMediaParts(
        contents,
        { image: true },
        new Error(msg),
      );
      expect(selected?.size).toBe(1);
      expect(selected?.has(gif)).toBe(true);
      expect(selected?.has(jpeg)).toBe(false);
      expect(selected?.has(png)).toBe(false);
    }
  });

  it('keeps the mirror-sized sibling when a width-only limit pins the reported orientation', async () => {
    const portrait = await makeImagePart(1000, 3000, 'jpeg', 'portrait.jpg');
    const landscape = await makeImagePart(3000, 1000, 'jpeg', 'landscape.jpg');
    const contents: Content[] = [
      { role: 'user', parts: [portrait, landscape] },
    ];

    const selected = selectRejectedMediaParts(
      contents,
      { image: true },
      new Error('400 image is 3000x1000; maximum width 2048 pixels'),
    );
    expect(selected?.size).toBe(1);
    expect(selected?.has(landscape)).toBe(true);
    expect(selected?.has(portrait)).toBe(false);
  });

  it('still matches a transposed WxH report when the provider pins no axis', async () => {
    const jpeg = await makeImagePart(1512, 794, 'jpeg', 'ok.jpg');
    const oversized = await makeImagePart(4618, 3268, 'gif', 'big.gif');
    const contents: Content[] = [{ role: 'user', parts: [jpeg, oversized] }];

    const selected = selectRejectedMediaParts(
      contents,
      { image: true },
      new Error('400 image is 3268x4618'),
    );
    expect(selected?.size).toBe(1);
    expect(selected?.has(oversized)).toBe(true);
    expect(selected?.has(jpeg)).toBe(false);
  });

  it('attributes dimensions stated beside a named file to that file, not a same-sized sibling', async () => {
    const bad = await makeImagePart(800, 600, 'jpeg', 'bad.jpg');
    const good = await makeImagePart(800, 600, 'jpeg', 'good.jpg');
    const contents: Content[] = [{ role: 'user', parts: [bad, good] }];

    const selected = selectRejectedMediaParts(
      contents,
      { image: true },
      new Error('400 failed to decode bad.jpg (800x600)'),
    );
    expect(selected?.size).toBe(1);
    expect(selected?.has(bad)).toBe(true);
    expect(selected?.has(good)).toBe(false);
  });

  it('matches a filename containing regex metacharacters', async () => {
    const target = await makeImagePart(100, 100, 'jpeg', 'IMG(1).jpg');
    const other = await makeImagePart(100, 100, 'jpeg', 'IMG_2.jpg');
    const contents: Content[] = [{ role: 'user', parts: [target, other] }];

    const selected = selectRejectedMediaParts(
      contents,
      { image: true },
      new Error('400 failed to decode IMG(1).jpg'),
    );
    expect(selected?.size).toBe(1);
    expect(selected?.has(target)).toBe(true);
    expect(selected?.has(other)).toBe(false);
  });

  it('matches a filename ending a sentence without matching a longer filename', async () => {
    const bad = await makeImagePart(100, 100, 'jpeg', 'bad.jpg');
    const good = await makeImagePart(100, 100, 'jpeg', 'good.jpg');
    const archive = await makeImagePart(100, 100, 'jpeg', 'bad.jpg.gz');
    const select = (message: string) =>
      selectRejectedMediaParts(
        [{ role: 'user', parts: [bad, good, archive] }],
        { image: true },
        new Error(message),
      );

    expect(select('400 failed to decode bad.jpg')).toEqual(new Set([bad]));
    expect(select('400 failed to decode bad.jpg.')).toEqual(new Set([bad]));
    expect(select('400 failed to decode bad.jpg.gz')).toEqual(
      new Set([archive]),
    );
  });

  it('returns undefined for whole-route errors, single-media requests, or all-matching requests', async () => {
    const jpeg1 = await makeImagePart(200, 200, 'jpeg', 'a.jpg');
    const jpeg2 = await makeImagePart(200, 200, 'jpeg', 'b.jpg');

    expect(
      selectRejectedMediaParts(
        [{ role: 'user', parts: [jpeg1, jpeg2] }],
        { image: true },
        new Error('400 用户没有正确设置模型参数'),
      ),
    ).toBeUndefined();

    expect(
      selectRejectedMediaParts(
        [{ role: 'user', parts: [jpeg1] }],
        { image: true },
        new Error('400 image is 200x200'),
      ),
    ).toBeUndefined();

    expect(
      selectRejectedMediaParts(
        [{ role: 'user', parts: [jpeg1, jpeg2] }],
        { image: true },
        new Error('400 image is 200x200'),
      ),
    ).toBeUndefined();
  });

  it('tracks per-axis caps separately when width and height limits share one clause', async () => {
    const ok = await makeImagePart(1600, 900, 'png', 'ok.png');
    const tall = await makeImagePart(1600, 1200, 'png', 'tall.png');
    const contents: Content[] = [{ role: 'user', parts: [ok, tall] }];

    const combined = selectRejectedMediaParts(
      contents,
      { image: true },
      new Error(
        '400 Invalid image: exceeds maximum width 2048 pixels and maximum height 1024 pixels',
      ),
    );
    expect(combined).toEqual(new Set([tall]));
    expect(
      selectRejectedMediaParts(
        contents,
        { image: true },
        new Error('400 maximum width 2048 pixels and height 1024 pixels'),
      ),
    ).toEqual(new Set([tall]));

    const semicolonSeparated = selectRejectedMediaParts(
      contents,
      { image: true },
      new Error(
        '400 Invalid image: maximum width 2048 pixels; maximum height 1024 pixels',
      ),
    );
    expect(semicolonSeparated).toEqual(new Set([tall]));
  });

  it('treats lower-bound WxH limits as minimum bounds rather than reported dimensions', async () => {
    const tiny = await makeImagePart(100, 100, 'png', 'tiny.png');
    const exact = await makeImagePart(512, 512, 'png', 'exact.png');
    const larger = await makeImagePart(800, 600, 'png', 'larger.png');
    const contents: Content[] = [
      { role: 'user', parts: [tiny, exact, larger] },
    ];

    const selected = selectRejectedMediaParts(
      contents,
      { image: true },
      new Error('400 image must be at least 512x512, got 100x100'),
    );
    expect(selected).toEqual(new Set([tiny]));
  });

  it('defers invalid MIME classification for unit-less axis caps and height-only caps', async () => {
    const wide = await makeImagePart(3000, 100, 'png', 'wide.png');
    const ok = await makeImagePart(800, 600, 'png', 'ok.png');
    expect(
      selectRejectedMediaParts(
        [{ role: 'user', parts: [wide, ok] }],
        { image: true },
        new Error(
          '400 Invalid image/png: width 3000 exceeds the maximum width 1024',
        ),
      ),
    ).toEqual(new Set([wide]));

    const smallPng = await makeImagePart(100, 100, 'png', 'small.png');
    const tallPng = await makeImagePart(100, 3000, 'png', 'tall.png');
    const photoJpg = await makeImagePart(500, 500, 'jpeg', 'photo.jpg');
    expect(
      selectRejectedMediaParts(
        [{ role: 'user', parts: [smallPng, tallPng, photoJpg] }],
        { image: true },
        new Error('400 invalid image/png, exceeds maximum height 2048 pixels'),
      ),
    ).toEqual(new Set([tallPng]));

    const tall800 = await makeImagePart(800, 2000, 'png', 'tall800.png');
    expect(
      selectRejectedMediaParts(
        [{ role: 'user', parts: [tall800, ok] }],
        { image: true },
        new Error('400 Invalid image/png; maximum height 1024 pixels'),
      ),
    ).toEqual(new Set([tall800]));
  });

  it('scopes reported dimensions to the MIME named in the same clause', async () => {
    const goodPng = await makeImagePart(2048, 2048, 'png', 'good.png');
    const badWebp = await makeImagePart(2048, 2048, 'webp', 'bad.webp');
    expect(
      selectRejectedMediaParts(
        [{ role: 'user', parts: [goodPng, badWebp] }],
        { image: true },
        new Error('400 Invalid image/webp 2048x2048: could not decode'),
      ),
    ).toEqual(new Set([badWebp]));
  });

  it('unions an unqualified area-cap offender with explicit matches when no edge violates the cap', async () => {
    const wide = await makeImagePart(3000, 100, 'png', 'wide.png');
    const areaOffender = await makeImagePart(250, 250, 'jpeg', 'area.jpg');
    const small = await makeImagePart(100, 100, 'jpeg', 'small.jpg');
    expect(
      selectRejectedMediaParts(
        [{ role: 'user', parts: [wide, areaOffender, small] }],
        { image: true },
        new Error('400 invalid image dimensions 3000x100; max 40000 pixels'),
      ),
    ).toEqual(new Set([wide, areaOffender]));
  });

  it('ignores dimensions and filenames embedded inside echoed HTTP URLs', async () => {
    const shot = await makeImagePart(1024, 768, 'png', 'shot.png');
    const other = await makeImagePart(800, 600, 'png', 'other.png');
    const huge = await makeImagePart(3000, 2000, 'png', 'huge.png');
    expect(
      selectRejectedMediaParts(
        [{ role: 'user', parts: [shot, other, huge] }],
        { image: true },
        new Error(
          '400 upstream fetch failed for https://cdn.example.com/thumbs/1024x768/shot.png (gateway timeout)',
        ),
      ),
    ).toBeUndefined();
  });

  it('attributes dimensions stated beside a named fileData part without condemning a same-sized inline image', async () => {
    const validInline = await makeImagePart(2048, 2048, 'png', 'a-valid.png');
    const ossGif: Part = {
      fileData: {
        mimeType: 'image/gif',
        fileUri: 'oss://bucket/uploads/BIG-OSS.gif',
        displayName: 'BIG-OSS.gif',
      },
    };
    const smallInline = await makeImagePart(512, 512, 'png', 'small.png');
    expect(
      selectRejectedMediaParts(
        [{ role: 'user', parts: [validInline, ossGif, smallInline] }],
        { image: true },
        new Error('400 file BIG-OSS.gif is 2048x2048 and cannot be processed'),
      ),
    ).toEqual(new Set([ossGif]));
  });

  it('classifies a policy WxH cap far from its limit word as a limit rather than a reported measurement', async () => {
    const huge = await makeImagePart(4096, 4096, 'png', 'huge.png');
    const ok = await makeImagePart(1024, 1024, 'png', 'ok.png');
    const small = await makeImagePart(300, 300, 'png', 'small.png');

    const selected = selectRejectedMediaParts(
      [{ role: 'user', parts: [huge, ok, small] }],
      { image: true },
      new Error(
        '400 Could not process huge.png. The maximum permitted resolution for this model is 1024x1024.',
      ),
    );
    expect(selected?.has(huge)).toBe(true);
    expect(selected?.has(ok) ?? false).toBe(false);
    expect(selected?.has(small) ?? false).toBe(false);
  });

  it('treats a large pixel cap beside bare "dimensions" as an area limit rather than a single-edge cap', async () => {
    const jpeg1 = await makeImagePart(1512, 794, 'jpeg', 'IMG_1170.jpg');
    const jpeg2 = await makeImagePart(1307, 924, 'jpeg', 'g1kphss6k.jpg');
    const gif = await makeImagePart(4618, 3268, 'gif', 'HY3020e-1.gif');

    expect(
      selectRejectedMediaParts(
        [{ role: 'user', parts: [jpeg1, jpeg2, gif] }],
        { image: true },
        new Error('400 image dimensions exceed limit of 14745600 pixels'),
      ),
    ).toEqual(new Set([gif]));
  });

  it('defers weak invalid diagnostics with intervening prose when a filename identifies the failing image', async () => {
    const goodPng = await makeImagePart(200, 200, 'png', 'good.png');
    const badPng = await makeImagePart(200, 200, 'png', 'bad.png');
    const photoJpg = await makeImagePart(200, 200, 'jpeg', 'photo.jpg');

    const msg =
      '400 Invalid image data for image/png; failed to decode bad.png';
    expect(
      selectRejectedMediaParts(
        [{ role: 'user', parts: [goodPng, badPng] }],
        { image: true },
        new Error(msg),
      ),
    ).toEqual(new Set([badPng]));
    expect(
      selectRejectedMediaParts(
        [{ role: 'user', parts: [goodPng, badPng, photoJpg] }],
        { image: true },
        new Error(msg),
      ),
    ).toEqual(new Set([badPng]));

    // Without per-file evidence, an invalid media type still condemns that MIME.
    expect(
      selectRejectedMediaParts(
        [{ role: 'user', parts: [goodPng, photoJpg] }],
        { image: true },
        new Error('400 Invalid media type: image/png'),
      ),
    ).toEqual(new Set([goodPng]));

    // Explicit format refusal still condemns all parts of that MIME.
    expect(
      selectRejectedMediaParts(
        [{ role: 'user', parts: [goodPng, badPng, photoJpg] }],
        { image: true },
        new Error('400 Unsupported image/png; failed to decode bad.png'),
      ),
    ).toEqual(new Set([goodPng, badPng]));
  });

  it('treats trailing upper- and lower-bound wording after WxH as limits rather than reported dimensions', async () => {
    const ok2048 = await makeImagePart(2048, 2048, 'png', 'ok2048.png');
    const huge = await makeImagePart(3000, 2000, 'png', 'huge.png');
    const contents: Content[] = [{ role: 'user', parts: [ok2048, huge] }];

    for (const msg of [
      '400 image must be 2048x2048 or smaller',
      '400 2048x2048 is the maximum allowed resolution',
      '400 image dimensions 2048x2048 at most',
    ]) {
      expect(
        selectRejectedMediaParts(contents, { image: true }, new Error(msg)),
      ).toEqual(new Set([huge]));
    }

    const tiny = await makeImagePart(100, 100, 'png', 'tiny.png');
    const exactMin = await makeImagePart(512, 512, 'png', 'exact.png');
    expect(
      selectRejectedMediaParts(
        [{ role: 'user', parts: [tiny, exactMin] }],
        { image: true },
        new Error('400 image must be 512x512 or larger'),
      ),
    ).toEqual(new Set([tiny]));
  });

  it('scopes pixel and dimension caps to the MIME type named in their own clause', async () => {
    const okGif = await makeImagePart(1000, 100, 'gif', 'a.gif');
    const okJpeg = await makeImagePart(3000, 100, 'jpeg', 'b.jpg');
    const wideGif = await makeImagePart(2500, 100, 'gif', 'wide.gif');

    for (const msg of [
      '400 image/gif maximum width 2048 pixels; image/jpeg maximum width 4096 pixels',
      '400 image/gif maximum width 2048 pixels, image/jpeg maximum width 4096 pixels',
      '400 image/gif maximum width 2048 pixels and image/jpeg maximum width 4096 pixels',
    ]) {
      expect(
        selectRejectedMediaParts(
          [{ role: 'user', parts: [okGif, okJpeg] }],
          { image: true },
          new Error(msg),
        ),
      ).toBeUndefined();
      expect(
        selectRejectedMediaParts(
          [{ role: 'user', parts: [wideGif, okJpeg] }],
          { image: true },
          new Error(msg),
        ),
      ).toEqual(new Set([wideGif]));
    }
  });
});
