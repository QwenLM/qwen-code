/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { BusinessProduct } from '../qoder/business-info.js';
import { getVersionSync } from '../utils/version.js';
import { BRAND_ENV_PREFIX } from './brand.js';

function E(suffix: string): string {
  return `${BRAND_ENV_PREFIX}${suffix}`;
}

export const ENV_CLIENT_TYPE = E('CLIENT_TYPE');
export const ENV_CLIENT_VERSION = E('CLIENT_VERSION');
export const ENV_BUSINESS_PRODUCT = E('BUSINESS_PRODUCT');
export const ENV_BUSINESS_TYPE = E('BUSINESS_TYPE');
export const ENV_SCENE = E('SCENE');

export enum ClientType {
  IDE = '0',
  JB_PLUGIN = '2',
  VSC = '3',
  CLI = '5',
  QODER_WORK = '6',
  QODER_WAKE = '8',
  QODER_CLOUD_AGENT = '9',
  QODER_APP = '10',
  QODER_MOBILE = '12',
  QCODE = '13',
  QBOT = '14',
  QODER_AGENT_SDK = '16',
}

export const DEFAULT_CLIENT_TYPE = ClientType.CLI;
export const DEFAULT_CLIENT_VERSION = getVersionSync() || 'dev';
export const DEFAULT_BUSINESS_PRODUCT = BusinessProduct.CLI;
export const DEFAULT_BUSINESS_VERSION = getVersionSync();
export const DEFAULT_BUSINESS_TYPE = 'agent';
export const DEFAULT_SCENE = 'assistant';

/** Backend client identity. Scene selects the matching model-list entry. */
export interface ClientIdentify {
  client_type: ClientType;
  client_version: string;
  business_product: BusinessProduct;
  business_version?: string;
  business_type: string;
  scene: string;
}

const clientIdentity: ClientIdentify = {
  client_type: Object.values(ClientType).find(
    (value) => value === process.env[ENV_CLIENT_TYPE],
  ) ?? DEFAULT_CLIENT_TYPE,
  client_version: process.env[ENV_CLIENT_VERSION] || DEFAULT_CLIENT_VERSION,
  business_product: DEFAULT_BUSINESS_PRODUCT,
  business_version: DEFAULT_BUSINESS_VERSION,
  business_type: process.env[ENV_BUSINESS_TYPE] ?? DEFAULT_BUSINESS_TYPE,
  scene: process.env[ENV_SCENE] ?? DEFAULT_SCENE,
};

export function configureBusinessProduct(product: string): void {
  clientIdentity.business_product = Object.values(BusinessProduct).find(
    (value) => value !== BusinessProduct.CLI && value === product,
  ) ?? BusinessProduct.QODER_AGENR_SDK;
}

export function configureBusinessVersion(version: string): void {
  clientIdentity.business_version = version;
}

export function getClientMetadata(): ClientIdentify {
  return clientIdentity;
}
