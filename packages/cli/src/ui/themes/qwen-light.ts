/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { type ColorsTheme, Theme } from './theme.js';
import { lightSemanticColors } from './semantic-tokens.js';

// Quiet-luxury light palette: 4-tier neutral text hierarchy, single warm accent,
// subtle neutral hover surface, and semantic status/diff colors.
const qwenLightColors: ColorsTheme = {
  type: 'light',
  Background: '#FAFAFA',
  Foreground: '#1F2328',
  LightBlue: '#1F2328',
  AccentBlue: '#9A5B2F',
  AccentPurple: '#9A5B2F',
  AccentCyan: '#6E7781',
  AccentGreen: '#2F7D4A',
  AccentYellow: '#9A6B16',
  AccentRed: '#B83B46',
  AccentYellowDim: '#7A5612',
  AccentRedDim: '#8C323B',
  DiffAdded: '#E6F4EA',
  DiffRemoved: '#FBE9EB',
  Comment: '#6E7781',
  Gray: '#57606A',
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
      surface: '#EEF1F5',
      code: undefined,
      diff: {
        added: qwenLightColors.DiffAdded,
        removed: qwenLightColors.DiffRemoved,
      },
    },
    border: { default: '#D0D7DE', focused: '#9A5B2F' },
    ui: {
      ...lightSemanticColors.ui,
      comment: qwenLightColors.Comment,
      symbol: qwenLightColors.Comment,
      gradient: undefined,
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
