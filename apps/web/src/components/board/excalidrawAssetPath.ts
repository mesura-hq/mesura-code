/** Imported before the package, which reads this as it loads. The folder is `vite/excalidrawAssets.ts`. */
export const EXCALIDRAW_ASSET_URL = new URL(
  `${import.meta.env.BASE_URL}excalidraw/`,
  window.location.origin === "null" ? window.location.href : window.location.origin,
).href;

declare global {
  interface Window {
    EXCALIDRAW_ASSET_PATH?: string | string[];
  }
}

window.EXCALIDRAW_ASSET_PATH = EXCALIDRAW_ASSET_URL;
