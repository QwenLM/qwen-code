/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const licenses = path.join(root, 'scripts', 'lib', 'licenses');

const mit = (holder: string) => `MIT License

Copyright (c) ${holder}

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.`;

const isc = (holder: string) => `ISC License

Copyright (c) ${holder}

Permission to use, copy, modify, and/or distribute this software for any purpose with or without fee is hereby granted, provided that the above copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.`;

/**
 * Packages that are published without a license file, with the license their
 * package.json declares. One that is not listed, or that changes its license,
 * fails the build.
 */
const WITHOUT_LICENSE_FILE: Record<string, [declared: string, text: string]> = {
  '@crosscopy/clipboard': ['MIT', mit('CrossCopy')],
  '@tencent-connect/qqbot-connector': [
    'UNLICENSED',
    'The package declares no license.',
  ],
  '@wecom/aibot-node-sdk': ['MIT', mit('WecomTeam')],
  '@xterm/headless': ['MIT', mit('The xterm.js authors')],
  'agent-base': ['MIT', mit('2013 Nathan Rajlich <nathan@tootallnate.net>')],
  'https-proxy-agent': [
    'MIT',
    mit('2013 Nathan Rajlich <nathan@tootallnate.net>'),
  ],
  jsonify: ['Public Domain', 'Public domain. Written by Douglas Crockford.'],
  'remark-math': ['MIT', mit('Junyoung Choi <fluke8259@gmail.com>')],
  saxes: [
    'ISC',
    `${isc('Contributors')}

The license of sax, from which saxes was forked:

${isc('Isaac Z. Schlueter and Contributors')}`,
  ],
  'spdx-exceptions': [
    'CC-BY-3.0',
    'Copyright 2010-2015 Linux Foundation and its Contributors. Creative Commons Attribution 3.0, https://creativecommons.org/licenses/by/3.0/. Data taken from https://spdx.org/licenses/exceptions-index.html.',
  ],
  'spdx-license-ids': [
    'CC0-1.0',
    'Dedicated to the public domain under CC0 1.0, https://creativecommons.org/publicdomain/zero/1.0/.',
  ],
  'yoga-layout': ['MIT', mit('Meta Platforms, Inc. and affiliates.')],
};

/** The npm package a file belongs to, or undefined outside node_modules. */
export function packageOf(file: string): string | undefined {
  return /^.*[\\/]node_modules[\\/](?:@[^\\/]+[\\/])?[^\\/]+(?=[\\/])/.exec(
    file,
  )?.[0];
}

export function packageNotice(dir: string): { title: string; text: string } {
  const { name, version, license } = JSON.parse(
    readFileSync(path.join(dir, 'package.json'), 'utf8'),
  ) as {
    name: string;
    version: string;
    license?: string | { type: string } | null;
  };
  const declared = typeof license === 'object' ? license?.type : license;
  const title = `${name}@${version}\nLicense: ${declared ?? 'see below'}`;
  const read = (file: string) => readFileSync(path.join(dir, file), 'utf8');

  // The packages of libvips only have a table of what is linked into them.
  if (name.startsWith('@img/sharp-libvips-') && declared?.startsWith('LGPL')) {
    const lgpl = readFileSync(path.join(licenses, 'LGPL-3.0.txt'), 'utf8');
    return {
      title,
      text: `Source and build scripts: https://github.com/lovell/sharp-libvips\n\n${read('README.md')}\n\n${lgpl}`,
    };
  }
  const files = readdirSync(dir, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isFile() &&
        /^(licen[cs]e|copying|notice)([.-].*)?$/i.test(entry.name),
    )
    .map((entry) => entry.name)
    .sort();
  if (files.length > 0) return { title, text: files.map(read).join('\n\n') };

  // The clipboard has a package without a license file for every platform.
  const known =
    WITHOUT_LICENSE_FILE[name.replace(/^(@crosscopy\/clipboard)-.*/, '$1')];
  if (!known || known[0] !== declared) {
    throw new Error(
      `${name}@${version} (${declared ?? 'no license declared'}) has no license file; add it to scripts/lib/qwen-aot-notices.ts.`,
    );
  }
  return { title, text: known[1] };
}

/** Notices for everything in the executable that is not part of this project. */
export function thirdPartyNotices(
  files: Iterable<string>,
  bunVersion: string,
): string {
  const read = (...file: string[]) =>
    readFileSync(path.join(root, ...file), 'utf8');
  const dirs = new Set([...files].map(packageOf));
  dirs.delete(undefined);
  // By title, because one version can be installed in several places.
  const packages = new Map<string, string>();
  for (const dir of dirs) {
    const { title, text } = packageNotice(dir!);
    packages.set(title, text);
  }
  const pdfium = 'packages/harness/core/src/utils/pdfium';
  const sections: Array<[title: string, text: string]> = [
    [
      `Bun ${bunVersion}\nLicense: MIT`,
      read('scripts/lib/licenses', `bun-${bunVersion}.txt`),
    ],
    [
      'ripgrep\nLicense: MIT OR Unlicense',
      `${read('packages/core/vendor/ripgrep/COPYING')}\n${mit('2015 Andrew Gallant')}`,
    ],
    [
      'PDFium',
      ['LICENSE.pdfium', 'LICENSE.pdfium-lib.md', 'LICENSE.third-party']
        .map((file) => read(pdfium, file))
        .join('\n\n'),
    ],
    ['Ink\nLicense: MIT', read('packages/harness/cli/src/ink/LICENSE')],
    ...[...packages].sort(([a], [b]) => (a < b ? -1 : 1)),
    ['Web Shell', read('packages/web-shell/NOTICES.txt')],
  ];
  const line = '='.repeat(80);
  return `The qwen executable contains the following third-party software.\n\n${sections
    .map(([title, text]) => `${line}\n${title}\n${line}\n\n${text.trim()}\n`)
    .join('\n')}`;
}
