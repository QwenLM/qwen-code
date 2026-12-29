/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { type ColorsTheme, Theme } from './theme.js';
import { darkSemanticColors } from './semantic-tokens.js';

const qwenDarkColors: ColorsTheme = {
  type: 'dark',
  Background: '#0F1117',
  Foreground: '#EDF2F7',
  LightBlue: '#7DD3FC',
  AccentBlue: '#58C4F6',
  AccentPurple: '#C099FF',
  AccentCyan: '#5EEAD4',
  AccentGreen: '#4ADE80',
  AccentYellow: '#FBBF24',
  AccentRed: '#FB7185',
  AccentYellowDim: '#8B6D29',
  AccentRedDim: '#8F394C',
  DiffAdded: '#163529',
  DiffRemoved: '#3B1B26',
  Comment: '#64708F',
  Gray: '#8E99B5',
  GradientColors: ['#6366F1', '#A78BFA', '#38BDF8'],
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
      secondary: qwenDarkColors.Gray,
    },
    background: {
      ...darkSemanticColors.background,
      primary: qwenDarkColors.Background,
      surface: '#1A1F2E',
      code: '#151926',
      diff: {
        added: qwenDarkColors.DiffAdded,
        removed: qwenDarkColors.DiffRemoved,
      },
    },
    border: { default: '#303850', focused: '#8B7CF6' },
    ui: {
      ...darkSemanticColors.ui,
      comment: qwenDarkColors.Comment,
      symbol: qwenDarkColors.Gray,
      gradient: qwenDarkColors.GradientColors,
    },
  },
);
