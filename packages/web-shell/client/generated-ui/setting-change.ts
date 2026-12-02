import { randomUUID } from '../utils/random-uuid.js';

function changeEventName(baseUrl: string | undefined) {
  const origin = new URL(baseUrl || window.location.href, window.location.href)
    .origin;
  return 'qwen-generated-ui-setting-changed:' + origin;
}

export function notifyGeneratedUiSettingChange(
  baseUrl: string | undefined,
  broadcast = false,
) {
  const eventName = changeEventName(baseUrl);
  window.dispatchEvent(new Event(eventName));
  if (broadcast) {
    try {
      // A nonce wakes sibling tabs without publishing a setting or credentials.
      window.localStorage.setItem(eventName, randomUUID());
    } catch {
      // Storage may be disabled in an embedded Web Shell.
    }
  }
}

export function subscribeGeneratedUiSettingChange(
  baseUrl: string | undefined,
  listener: () => void,
) {
  const eventName = changeEventName(baseUrl);
  const onStorage = (event: StorageEvent) => {
    if (event.key === eventName) listener();
  };
  window.addEventListener(eventName, listener);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(eventName, listener);
    window.removeEventListener('storage', onStorage);
  };
}
