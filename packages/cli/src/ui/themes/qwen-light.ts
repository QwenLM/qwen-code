/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { type ColorsTheme, Theme } from './theme.js';
import { lightSemanticColors } from './semantic-tokens.js';

// Quiet-luxury light palette: 95% pure neutral grays + <=2% cool editorial
// Qwen indigo-violet accent for tiny focus cues, plus semantic status/diff.
const qwenLightColors: ColorsTheme = {
  type: 'light',
  Background: '#FAFAFA',
  Foreground: '#18181B',
  LightBlue: '#18181B',
  AccentBlue: '#6351D4',
  AccentPurple: '#6351D4',
  AccentCyan: '#71717A',
  AccentGreen: '#2F7D4A',
  AccentYellow: '#9A6B16',
  AccentRed: '#B83B46',
  AccentYellowDim: '#7A5612',
  AccentRedDim: '#8C323B',
  DiffAdded: '#E6F4EA',
  DiffRemoved: '#FBE9EB',
  Comment: '#71717A',
  Gray: '#52525B',
  GradientColors: undefined,
};

export const QwenLight: Theme = new Theme(
  'Qwen Light',
  'light',
  {
    hljs: {
      display: 'block',
      overflowX: 'auto',
      padding: '0.5em',
      background: qwenLightColors.Background,
      color: qwenLightColors.Foreground,
    },
    'hljs-comment': {
      color: qwenLightColors.Comment,
      fontStyle: 'italic',
    },
    'hljs-quote': {
      color: qwenLightColors.AccentCyan,
      fontStyle: 'italic',
    },
    'hljs-string': {
      color: qwenLightColors.AccentGreen,
    },
    'hljs-constant': {
      color: qwenLightColors.AccentCyan,
    },
    'hljs-number': {
      color: qwenLightColors.AccentPurple,
    },
    'hljs-keyword': {
      color: qwenLightColors.AccentYellow,
    },
    'hljs-selector-tag': {
      color: qwenLightColors.AccentYellow,
    },
    'hljs-attribute': {
      color: qwenLightColors.AccentYellow,
    },
    'hljs-variable': {
      color: qwenLightColors.Foreground,
    },
    'hljs-variable.language': {
      color: qwenLightColors.LightBlue,
      fontStyle: 'italic',
    },
    'hljs-title': {
      color: qwenLightColors.AccentBlue,
    },
    'hljs-section': {
      color: qwenLightColors.AccentGreen,
      fontWeight: 'bold',
    },
    'hljs-type': {
      color: qwenLightColors.LightBlue,
    },
    'hljs-class .hljs-title': {
      color: qwenLightColors.AccentBlue,
    },
    'hljs-tag': {
      color: qwenLightColors.LightBlue,
    },
    'hljs-name': {
      color: qwenLightColors.AccentBlue,
    },
    'hljs-builtin-name': {
      color: qwenLightColors.AccentYellow,
    },
    'hljs-meta': {
      color: qwenLightColors.AccentYellow,
    },
    'hljs-symbol': {
      color: qwenLightColors.AccentRed,
    },
    'hljs-bullet': {
      color: qwenLightColors.AccentYellow,
    },
    'hljs-regexp': {
      color: qwenLightColors.AccentCyan,
    },
    'hljs-link': {
      color: qwenLightColors.LightBlue,
    },
    'hljs-deletion': {
      color: qwenLightColors.AccentRed,
    },
    'hljs-addition': {
      color: qwenLightColors.AccentGreen,
    },
    'hljs-emphasis': {
      fontStyle: 'italic',
    },
    'hljs-strong': {
      fontWeight: 'bold',
    },
    'hljs-literal': {
      color: qwenLightColors.AccentCyan,
    },
    'hljs-built_in': {
      color: qwenLightColors.AccentRed,
    },
    'hljs-doctag': {
      color: qwenLightColors.AccentRed,
    },
    'hljs-template-variable': {
      color: qwenLightColors.AccentCyan,
    },
    'hljs-selector-id': {
      color: qwenLightColors.AccentRed,
    },
  },
  qwenLightColors,
  {
    ...lightSemanticColors,
    text: {
      ...lightSemanticColors.text,
      primary: qwenLightColors.Foreground,
      secondary: qwenLightColors.Gray,
      link: qwenLightColors.AccentBlue,
      accent: qwenLightColors.AccentPurple,
      code: qwenLightColors.Foreground,
    },
    background: {
      ...lightSemanticColors.background,
      primary: qwenLightColors.Background,
      surface: '#EFEFF2',
      code: undefined,
      diff: {
        added: qwenLightColors.DiffAdded,
        removed: qwenLightColors.DiffRemoved,
      },
    },
    border: { default: '#D4D4D8', focused: '#6351D4' },
    ui: {
      ...lightSemanticColors.ui,
      comment: qwenLightColors.Comment,
      symbol: qwenLightColors.Comment,
      gradient: ['#7657aa', '#9771cf'],
    },
    status: {
      error: qwenLightColors.AccentRed,
      success: qwenLightColors.AccentGreen,
      warning: qwenLightColors.AccentYellow,
      errorDim: qwenLightColors.AccentRedDim,
      warningDim: qwenLightColors.AccentYellowDim,
    },
  },
);
