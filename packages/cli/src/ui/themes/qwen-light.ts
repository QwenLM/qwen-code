/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { type ColorsTheme, Theme } from './theme.js';
import { lightSemanticColors } from './semantic-tokens.js';

const qwenLightColors: ColorsTheme = {
  type: 'light',
  Background: '#FAFBFD',
  Foreground: '#1E2433',
  LightBlue: '#0284C7',
  AccentBlue: '#2563EB',
  AccentPurple: '#7C3AED',
  AccentCyan: '#0D9488',
  AccentGreen: '#16A34A',
  AccentYellow: '#B45309',
  AccentRed: '#E11D48',
  AccentYellowDim: '#92400E',
  AccentRedDim: '#9F1239',
  DiffAdded: '#DCFCE7',
  DiffRemoved: '#FFE4E6',
  Comment: '#64708A',
  Gray: '#64708A',
  GradientColors: ['#4F46E5', '#7C3AED', '#0284C7'],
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
      secondary: qwenLightColors.Gray,
      link: qwenLightColors.AccentBlue,
      accent: qwenLightColors.AccentPurple,
      code: qwenLightColors.LightBlue,
    },
    background: {
      ...lightSemanticColors.background,
      primary: qwenLightColors.Background,
      surface: '#EEF1FA',
      code: '#F2F4FB',
      diff: {
        added: qwenLightColors.DiffAdded,
        removed: qwenLightColors.DiffRemoved,
      },
    },
    border: { default: '#CED5E5', focused: '#6366F1' },
    ui: {
      ...lightSemanticColors.ui,
      comment: qwenLightColors.Comment,
      symbol: qwenLightColors.Gray,
      gradient: qwenLightColors.GradientColors,
    },
  },
);
