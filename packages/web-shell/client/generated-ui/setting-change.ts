import { randomUUID } from '../utils/random-uuid.js';

const uncertainOptOut = 'uncertain-opt-out';

function changeEventName(baseUrl: string | undefined) {
  const origin = new URL(baseUrl || window.location.href, window.location.href)
    .origin;
  return 'qwen-generated-ui-setting-changed:' + origin;
}

export function notifyGeneratedUiSettingChange(
  baseUrl: string | undefined,
  broadcast?: 'changed' | 'uncertain-opt-out',
) {
  const eventName = changeEventName(baseUrl);
  window.dispatchEvent(new CustomEvent(eventName, { detail: broadcast }));
  if (broadcast) {
    try {
      // This hint prompts an owner read. It grants no capability.
      window.localStorage.setItem(eventName, broadcast + ':' + randomUUID());
    } catch {
      // Storage may be disabled in an embedded Web Shell.
    }
  }
}

export function subscribeGeneratedUiSettingChange(
  baseUrl: string | undefined,
  listener: (retryOptOut: boolean) => void,
) {
  const eventName = changeEventName(baseUrl);
  const onChange = (event: Event) =>
    listener(event instanceof CustomEvent && event.detail === uncertainOptOut);
  const onStorage = (event: StorageEvent) => {
    if (event.key === eventName)
      listener(event.newValue?.startsWith(uncertainOptOut + ':') === true);
  };
  window.addEventListener(eventName, onChange);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(eventName, onChange);
    window.removeEventListener('storage', onStorage);
  };
}
