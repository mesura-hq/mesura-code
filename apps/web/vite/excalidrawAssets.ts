// oxlint-disable effecttsgo/node-builtin-import -- a Vite plugin reads files outside the Effect runtime.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

import type { Plugin } from "vite-plus";

/**
 * Mesura: serves Excalidraw's fonts from this app. The package loads them by URL at run time, from
 * a public CDN unless the page says otherwise, so the bundler never sees them. `BoardCanvas`
 * points the package at this folder.
 */
export const EXCALIDRAW_ASSET_FOLDER = "excalidraw";

const fontsRoot = NodePath.join(
  NodePath.dirname(NodeModule.createRequire(import.meta.url).resolve("@excalidraw/excalidraw")),
  "fonts",
);

const fontFiles = () =>
  NodeFS.readdirSync(fontsRoot, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".woff2"))
    .map((file) => file.split(NodePath.sep).join("/"));

const CDN_FALLBACK = "`https://esm.sh/";

/**
 * The package asks a public CDN for any font it cannot load, which would tell that CDN who opens
 * boards here. Its last resort becomes this app again; the rest of the CDN path ends in the query.
 */
const withoutCdnFallback = {
  filter: { id: /@excalidraw\/excalidraw\/dist\/.*\.js$/, code: "https://esm.sh/" },
  handler: (code: string) => ({
    code: code.replaceAll(
      CDN_FALLBACK,
      `\`\${window.location.origin}/${EXCALIDRAW_ASSET_FOLDER}/?`,
    ),
    map: null,
  }),
};

/** The same rewrite for the dev server, which bundles the package outside the plugin pipeline. */
export const excalidrawDependencyPlugin = {
  name: "mesura:excalidraw-no-cdn",
  transform: withoutCdnFallback,
};

export function excalidrawAssetsPlugin(): Plugin {
  return {
    name: "mesura:excalidraw-assets",
    transform: withoutCdnFallback,
    configureServer(server) {
      const files = new Set(fontFiles());
      server.middlewares.use(`/${EXCALIDRAW_ASSET_FOLDER}/fonts`, (request, response, next) => {
        const file = decodeURIComponent((request.url ?? "").split("?", 1)[0] ?? "").slice(1);
        if (!files.has(file)) return next();
        response.setHeader("content-type", "font/woff2");
        NodeFS.createReadStream(NodePath.join(fontsRoot, file)).pipe(response);
      });
    },
    generateBundle(_options, bundle) {
      for (const output of Object.values(bundle))
        if (output.type === "chunk" && output.code.includes("https://esm.sh/"))
          this.error(`${output.fileName} still loads Excalidraw fonts from a public CDN`);
      const files = fontFiles();
      if (files.length === 0) this.error(`No Excalidraw fonts in ${fontsRoot}`);
      for (const file of files) {
        this.emitFile({
          type: "asset",
          fileName: `${EXCALIDRAW_ASSET_FOLDER}/fonts/${file}`,
          source: NodeFS.readFileSync(NodePath.join(fontsRoot, file)),
        });
      }
    },
  };
}
