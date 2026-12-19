/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Messages } from '../../i18n.js';

export const MODEL_SELECTION_MESSAGES_EN: Messages = {
  'auth.modelSelection.searchPlaceholder': 'Search model name...',
  'auth.modelSelection.allTypes': 'All Types',
  'auth.modelSelection.textGeneration': 'Text Generation',
  'auth.modelSelection.allQuant': 'All Quants',
  'auth.modelSelection.anyContext': 'All Contexts',
  'auth.modelSelection.featured': 'Featured',
  'auth.modelSelection.discount': 'Discount',
  'auth.modelSelection.priority': 'Priority',
  'auth.modelSelection.flex': 'Flex',
  'auth.modelSelection.loading': 'Loading models...',
  'auth.modelSelection.failed': (v) =>
    `Failed to load models catalog: ${v?.error ?? ''}`,
  'auth.modelSelection.retry': 'Retry',
  'auth.modelSelection.noMatches': 'No models found matching criteria.',
  'auth.modelSelection.selectAll': 'Select all visible',
  'auth.modelSelection.deselectAll': 'Clear all',
  'auth.modelSelection.selectedCount': (v) =>
    `${v?.count ?? 0} ${v?.count === 1 ? 'model selected' : 'models selected'}`,
  'auth.modelSelection.customPrompt':
    'Enter custom or unlisted model IDs separated by commas:',
  'auth.modelSelection.thName': 'Model Name / ID',
  'auth.modelSelection.thContext': 'Context',
  'auth.modelSelection.thQuant': 'Quant',
  'auth.modelSelection.thInPrice': 'In $/Mt',
  'auth.modelSelection.thOutPrice': 'Out $/Mt',
  'auth.modelSelection.filterByType': 'Filter by type',
  'auth.modelSelection.filterByQuant': 'Filter by quantization',
  'auth.modelSelection.filterByContext': 'Filter by context window',
  'auth.modelSelection.minContextTokens': (v) => `≥ ${v?.tokens ?? ''} tokens`,
  'auth.modelSelection.filterFeaturedTitle': 'Filter featured models',
  'auth.modelSelection.filterDiscountTitle': 'Filter discounted models',
  'auth.modelSelection.filterPriorityTitle':
    'Filter models supporting priority service tier',
  'auth.modelSelection.filterFlexTitle':
    'Filter models supporting flex service tier',
  'auth.modelSelection.sortInPriceTitle':
    'Sort by input price per million tokens',
  'auth.modelSelection.sortOutPriceTitle':
    'Sort by output price per million tokens',
  'auth.modelSelection.selectModel': (v) => `Select ${v?.name ?? ''}`,
  'auth.modelSelection.removeModel': (v) => `Remove ${v?.id ?? ''}`,
  'auth.modelSelection.featuredBadge': 'Featured model',
  'auth.modelSelection.discountAvailable': 'Discount available',
  'auth.modelSelection.discountedPercentTitle': (v) =>
    `Discounted (${v?.percent ?? ''}% off)`,
  'auth.modelSelection.discountedPricingTitle': 'Discounted pricing available',
  'auth.modelSelection.priorityBadge': 'Priority tier',
  'auth.modelSelection.priorityTitle': 'Supports Priority Service Tier',
  'auth.modelSelection.flexBadge': 'Flex tier',
  'auth.modelSelection.flexTitle': 'Supports Flex Service Tier',
};

export const MODEL_SELECTION_MESSAGES_ZH: Messages = {
  'auth.modelSelection.searchPlaceholder': '搜索模型名称...',
  'auth.modelSelection.allTypes': '所有类型',
  'auth.modelSelection.textGeneration': '文本生成',
  'auth.modelSelection.allQuant': '全部量化',
  'auth.modelSelection.anyContext': '全部上下文',
  'auth.modelSelection.featured': '精选',
  'auth.modelSelection.discount': '优惠',
  'auth.modelSelection.priority': 'Priority',
  'auth.modelSelection.flex': 'Flex',
  'auth.modelSelection.loading': '正在加载模型目录...',
  'auth.modelSelection.failed': (v) => `加载模型目录失败：${v?.error ?? ''}`,
  'auth.modelSelection.retry': '重试',
  'auth.modelSelection.noMatches': '未找到匹配条件的模型。',
  'auth.modelSelection.selectAll': '全选可见',
  'auth.modelSelection.deselectAll': '全部清除',
  'auth.modelSelection.selectedCount': (v) => `已选 ${v?.count ?? 0} 个模型`,
  'auth.modelSelection.customPrompt':
    '输入自定义或未列出的模型 ID（英文逗号分隔）：',
  'auth.modelSelection.thName': '模型名称 / ID',
  'auth.modelSelection.thContext': '上下文',
  'auth.modelSelection.thQuant': '量化',
  'auth.modelSelection.thInPrice': '输入 $/Mt',
  'auth.modelSelection.thOutPrice': '输出 $/Mt',
  'auth.modelSelection.filterByType': '按类型筛选',
  'auth.modelSelection.filterByQuant': '按量化格式筛选',
  'auth.modelSelection.filterByContext': '按上下文窗口筛选',
  'auth.modelSelection.minContextTokens': (v) =>
    `≥ ${v?.tokens ?? ''} 个 Token`,
  'auth.modelSelection.filterFeaturedTitle': '筛选精选模型',
  'auth.modelSelection.filterDiscountTitle': '筛选优惠模型',
  'auth.modelSelection.filterPriorityTitle': '筛选支持 Priority 服务层级的模型',
  'auth.modelSelection.filterFlexTitle': '筛选支持 Flex 服务层级的模型',
  'auth.modelSelection.sortInPriceTitle': '按每百万输入 Token 价格排序',
  'auth.modelSelection.sortOutPriceTitle': '按每百万输出 Token 价格排序',
  'auth.modelSelection.selectModel': (v) => `选择 ${v?.name ?? ''}`,
  'auth.modelSelection.removeModel': (v) => `移除 ${v?.id ?? ''}`,
  'auth.modelSelection.featuredBadge': '精选模型',
  'auth.modelSelection.discountAvailable': '享折扣优惠',
  'auth.modelSelection.discountedPercentTitle': (v) =>
    `优惠（立减 ${v?.percent ?? ''}%）`,
  'auth.modelSelection.discountedPricingTitle': '享受优惠定价',
  'auth.modelSelection.priorityBadge': 'Priority 层级',
  'auth.modelSelection.priorityTitle': '支持 Priority 服务层级',
  'auth.modelSelection.flexBadge': 'Flex 层级',
  'auth.modelSelection.flexTitle': '支持 Flex 服务层级',
};
