/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { type ColorsTheme, Theme } from './theme.js';
import { darkSemanticColors } from './semantic-tokens.js';

// Quiet-luxury dark palette: 95% pure neutral charcoal/white + <=2% cool
// editorial Qwen indigo-violet accent for tiny focus cues, plus semantic status/diff.
const qwenDarkColors: ColorsTheme = {
  type: 'dark',
  Background: '#121214',
  Foreground: '#ECECEF',
  LightBlue: '#ECECEF',
  AccentBlue: '#8B7CF6',
  AccentPurple: '#8B7CF6',
  AccentCyan: '#71717A',
  AccentGreen: '#5FA870',
  AccentYellow: '#C9A24B',
  AccentRed: '#CF6670',
  AccentYellowDim: '#8A7238',
  AccentRedDim: '#8A454C',
  DiffAdded: '#182B1E',
  DiffRemoved: '#2F191C',
  Comment: '#71717A',
  Gray: '#A0A0A6',
  GradientColors: undefined,
};

export const QwenDark: Theme = new Theme(
  'Qwen Dark',
  'dark',
  {
    hljs: {
      display: 'block',
      overflowX: 'auto',
      padding: '0.5em',
      background: qwenDarkColors.Background,
      color: qwenDarkColors.Foreground,
    },
    'hljs-keyword': {
      color: qwenDarkColors.AccentYellow,
    },
    'hljs-literal': {
      color: qwenDarkColors.AccentPurple,
    },
    'hljs-number': {
      color: qwenDarkColors.AccentPurple,
    },
    'hljs-symbol': {
      color: qwenDarkColors.AccentCyan,
    },
    'hljs-name': {
      color: qwenDarkColors.LightBlue,
    },
    'hljs-link': {
      color: qwenDarkColors.AccentBlue,
    },
    'hljs-function .hljs-keyword': {
      color: qwenDarkColors.AccentYellow,
    },
    'hljs-subst': {
      color: qwenDarkColors.Foreground,
    },
    'hljs-string': {
      color: qwenDarkColors.AccentGreen,
    },
    'hljs-title': {
      color: qwenDarkColors.AccentYellow,
    },
    'hljs-type': {
      color: qwenDarkColors.AccentBlue,
    },
    'hljs-attribute': {
      color: qwenDarkColors.AccentYellow,
    },
    'hljs-bullet': {
      color: qwenDarkColors.AccentYellow,
    },
    'hljs-addition': {
      color: qwenDarkColors.AccentGreen,
    },
    'hljs-variable': {
      color: qwenDarkColors.Foreground,
    },
    'hljs-template-tag': {
      color: qwenDarkColors.AccentYellow,
    },
    'hljs-template-variable': {
      color: qwenDarkColors.AccentYellow,
    },
    'hljs-comment': {
      color: qwenDarkColors.Comment,
      fontStyle: 'italic',
    },
    'hljs-quote': {
      color: qwenDarkColors.AccentCyan,
      fontStyle: 'italic',
    },
    'hljs-deletion': {
      color: qwenDarkColors.AccentRed,
    },
    'hljs-meta': {
      color: qwenDarkColors.AccentYellow,
    },
    'hljs-doctag': {
      fontWeight: 'bold',
    },
    'hljs-strong': {
      fontWeight: 'bold',
    },
    'hljs-emphasis': {
      fontStyle: 'italic',
    },
  },
  qwenDarkColors,
  {
    ...darkSemanticColors,
    text: {
      ...darkSemanticColors.text,
      primary: qwenDarkColors.Foreground,
      secondary: qwenDarkColors.Gray,
      link: qwenDarkColors.AccentBlue,
      accent: qwenDarkColors.AccentPurple,
      code: qwenDarkColors.Foreground,
    },
    background: {
      ...darkSemanticColors.background,
      primary: qwenDarkColors.Background,
      surface: '#242428',
      code: undefined,
      diff: {
        added: qwenDarkColors.DiffAdded,
        removed: qwenDarkColors.DiffRemoved,
      },
    },
    border: { default: '#3A3A3F', focused: '#8B7CF6' },
    ui: {
      ...darkSemanticColors.ui,
      comment: qwenDarkColors.Comment,
      symbol: qwenDarkColors.Comment,
      gradient: ['#a594e8', '#c4b5fd'],
    },
    status: {
      error: qwenDarkColors.AccentRed,
      success: qwenDarkColors.AccentGreen,
      warning: qwenDarkColors.AccentYellow,
      errorDim: qwenDarkColors.AccentRedDim,
      warningDim: qwenDarkColors.AccentYellowDim,
    },
  },
);
