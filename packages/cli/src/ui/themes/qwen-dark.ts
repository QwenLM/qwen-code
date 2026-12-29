/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { type ColorsTheme, Theme } from './theme.js';
import { darkSemanticColors } from './semantic-tokens.js';

// Restrained 6-token dark palette: text, dim, single warm accent, success, warning, error.
const qwenDarkColors: ColorsTheme = {
  type: 'dark',
  Background: '#111317',
  Foreground: '#E5E7EB',
  LightBlue: '#E5E7EB',
  AccentBlue: '#C9956C',
  AccentPurple: '#C9956C',
  AccentCyan: '#7D8590',
  AccentGreen: '#5FA870',
  AccentYellow: '#C9A24B',
  AccentRed: '#CF6670',
  AccentYellowDim: '#8A7238',
  AccentRedDim: '#8A454C',
  DiffAdded: '#182B1E',
  DiffRemoved: '#2F191C',
  Comment: '#7D8590',
  Gray: '#7D8590',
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
      surface: undefined,
      code: undefined,
      diff: {
        added: qwenDarkColors.DiffAdded,
        removed: qwenDarkColors.DiffRemoved,
      },
    },
    border: { default: '#3A3F4B', focused: '#C9956C' },
    ui: {
      ...darkSemanticColors.ui,
      comment: qwenDarkColors.Comment,
      symbol: qwenDarkColors.Gray,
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
