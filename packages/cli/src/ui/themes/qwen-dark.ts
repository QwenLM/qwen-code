/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { type ColorsTheme, Theme } from './theme.js';
import { darkSemanticColors } from './semantic-tokens.js';

// Quiet-luxury dark palette: 4-tier neutral text hierarchy, single warm accent,
// subtle neutral hover surface, and semantic status/diff colors.
const qwenDarkColors: ColorsTheme = {
  type: 'dark',
  Background: '#111317',
  Foreground: '#E6E9EF',
  LightBlue: '#E6E9EF',
  AccentBlue: '#C9956C',
  AccentPurple: '#C9956C',
  AccentCyan: '#6E7785',
  AccentGreen: '#5FA870',
  AccentYellow: '#C9A24B',
  AccentRed: '#CF6670',
  AccentYellowDim: '#8A7238',
  AccentRedDim: '#8A454C',
  DiffAdded: '#182B1E',
  DiffRemoved: '#2F191C',
  Comment: '#6E7785',
  Gray: '#9CA3AF',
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
      surface: '#1D2129',
      code: undefined,
      diff: {
        added: qwenDarkColors.DiffAdded,
        removed: qwenDarkColors.DiffRemoved,
      },
    },
    border: { default: '#2F3542', focused: '#C9956C' },
    ui: {
      ...darkSemanticColors.ui,
      comment: qwenDarkColors.Comment,
      symbol: qwenDarkColors.Comment,
      gradient: undefined,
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
