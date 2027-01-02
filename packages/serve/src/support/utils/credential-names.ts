/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

const CREDENTIAL_WORDS =
  /(^|_)(TOKEN|SECRET|API_KEY|ACCESS_KEY|PRIVATE_KEY|CREDENTIAL|PASSWORD|PASSWD|PASSPHRASE|BASIC_AUTH|AUTH_TOKEN|AUTHORIZATION|SESSION_SECRET|SESSION_TOKEN|SESSION_KEY|SESSION_COOKIE|DSN|CONNECTION_STRING)($|_)/i;

/**
 * Whether a variable, settings key or header by this name holds a
 * credential, in any spelling: `OPENAI_API_KEY`, `apiKey`, `X-Api-Key`.
 */
export function isCredentialName(name: string): boolean {
  return (
    CREDENTIAL_WORDS.test(name) ||
    CREDENTIAL_WORDS.test(
      name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[-.\s]/g, '_'),
    )
  );
}

// Report-specific credential labels include short standalone words (pin, pass,
// auth, cookie) and plural/label forms that are too broad for env/path names.
export const REPORT_CREDENTIAL_NAME_SOURCE = [
  String.raw`password(?:s|\d+)?`,
  String.raw`passwds?`,
  String.raw`pwds?`,
  String.raw`passphrases?`,
  String.raw`passcode(?:s\d*|\d+s?)?(?:[ _-]?values?)?`,
  String.raw`secrets?`,
  String.raw`tokens?`,
  String.raw`(?:api|auth)[ _-]?keys?`,
  String.raw`(?:access|refresh|auth|session|id)[ _-]?tokens?`,
  String.raw`(?:client|app)[ _-]?secrets?`,
  String.raw`secret[ _-]?access[ _-]?keys?`,
  String.raw`access[ _-]?keys?(?:[ _-]?(?:secrets?|ids?))?`,
  String.raw`private[ _-]?keys?`,
  String.raw`authorizations?`,
  String.raw`session[ _-]?(?:id|key)s?`,
  String.raw`basic[ _-]?auth`,
  String.raw`connection[ _-]?strings?`,
  String.raw`cookies?`,
  String.raw`credentials?`,
  String.raw`recovery[ _-]?codes?`,
  String.raw`(?<![a-z0-9])(?:dsn|pass\d*s?|pw|auth|(?:otps?|pins?)(?:[ _-]?(?:codes?|numbers?))?)(?![a-z0-9])`,
  String.raw`密码|密钥|令牌|口令|私钥|凭证`,
].join('|');

const REPORT_CREDENTIAL_NAME = new RegExp(
  String.raw`^(?:[\p{L}\p{N}][\p{L}\p{N}_.-]*)?(?:${REPORT_CREDENTIAL_NAME_SOURCE})$`,
  'iu',
);

/** Report labels use a broader vocabulary than env/path credential names. */
export function isReportCredentialName(name: string): boolean {
  return REPORT_CREDENTIAL_NAME.test(name);
}
