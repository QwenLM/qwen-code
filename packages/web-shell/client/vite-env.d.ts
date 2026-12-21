/// <reference types="vite/client" />

declare const __WEB_SHELL_VERSION__: string;

declare module '*.module.css' {
  const classes: Record<string, string>;
  export default classes;
}

declare module '*.svg?url&no-inline' {
  const src: string;
  export default src;
}
