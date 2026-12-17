// Small device checks, only used to show the right help text.
const ua = navigator.userAgent;
export const isIOS = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1); // iPads say "Macintosh"
export const isAndroid = /Android/.test(ua);
export const isPhone = isIOS || isAndroid;
const otherBrowser = /CriOS|FxiOS|EdgiOS|Chrome|Chromium|Firefox|Edg/.test(ua);
export const isSafari = /Safari/.test(ua) && !otherBrowser;
export const iosBrowser = /CriOS/.test(ua) ? 'Chrome' : /FxiOS/.test(ua) ? 'Firefox' : /EdgiOS/.test(ua) ? 'Edge' : 'Safari';
