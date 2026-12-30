/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { buildSync } from 'esbuild';
import { resolve } from 'node:path';
import type { Plugin } from 'vite';
import {
  presetIds,
  presets,
  presetTokens,
  resolvePreset,
} from './client/themes/presets';

// Keep the two existing base classes, including the dark shadcn cascade.
// A preset adds only its differences. Care Mode retains its own palette.
export function presetCss(transcript = false) {
  const guard = transcript ? '' : ':not([data-web-shell-care-mode="true"])';
  return presetIds
    .map((id) => {
      const preset = presets[id];
      const name = preset.mode === 'light' ? 'themeLight' : 'themeDark';
      const tokens = {
        '--interactive-accent': preset.accent,
        ...(resolvePreset(preset.mode) === id
          ? {}
          : {
              '--background': preset.background,
              '--foreground': preset.foreground,
              '--ring': preset.accent,
              ...presetTokens[id],
            }),
      };
      return `.${name}[data-web-shell-preset="${id}"]${guard} {${Object.entries(
        tokens,
      )
        .map(([name, value]) => name + ':' + value + ';')
        .join('')}}`;
    })
    .join('\n');
}

export function withThemeBoot(html: string) {
  const marker = '<!-- web-shell-theme-boot -->';
  if (!html.includes(marker)) return html;
  const boot = buildSync({
    entryPoints: [resolve(import.meta.dirname, 'client/themes/boot.ts')],
    bundle: true,
    write: false,
    minify: true,
    target: 'es2019',
  }).outputFiles[0].text;
  return html.replace(marker, () => '<script>' + boot + '</script>');
}

export function webShellThemes(mode?: string): Plugin {
  const css = presetCss(mode === 'transcript');
  return {
    name: 'web-shell-themes',
    enforce: 'pre',
    transform(code, id) {
      if (id.endsWith('/client/App.module.css')) return code + '\n' + css;
      return undefined;
    },
    transformIndexHtml: withThemeBoot,
  };
}
