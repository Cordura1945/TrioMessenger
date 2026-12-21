// App-Icon in mehreren Größen (Home-Bildschirm, Manifest, Favicon).
// Die PNG-Dateien liegen in src/assets/ und werden von build.mjs als Base64 nach
// src/assets.generated.js geschrieben, damit der Worker ein einziges Modul bleibt.
import { ASSETS } from './assets.generated.js';

const cache = new Map();

/** @returns {Uint8Array|null} */
export function iconPng(size = 180) {
  const name = `icon-${size}.png`;
  if (!ASSETS[name]) return null;
  if (!cache.has(name)) cache.set(name, Uint8Array.from(atob(ASSETS[name]), (c) => c.charCodeAt(0)));
  return cache.get(name);
}

export const ICON_SIZES = [180, 192, 512];

/** Schrift der Oberfläche (Bitter, auf Deutsch zugeschnitten, SIL Open Font License). */
export function fontWoff() {
  if (!cache.has('font')) cache.set('font', ASSETS['bitter.woff'] ? Uint8Array.from(atob(ASSETS['bitter.woff']), (c) => c.charCodeAt(0)) : null);
  return cache.get('font');
}
