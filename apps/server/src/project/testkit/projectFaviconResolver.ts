import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProjectFaviconResolver from "../ProjectFaviconResolver.ts";

/** Keeps path and effective-image lookups consistent in metadata service fixtures. */
export const projectFaviconResolverForPath = (
  resolvePath: ProjectFaviconResolver.ProjectFaviconResolver["Service"]["resolvePath"],
) =>
  ProjectFaviconResolver.ProjectFaviconResolver.of({
    invalidate: Effect.fn("ProjectFaviconResolver.invalidate")(function () {
      return Effect.void;
    }),
    resolvePath,
    resolveEffectiveImage: Effect.fn("ProjectFaviconResolver.resolveEffectiveImage")(function (
      ...args
    ) {
      return resolvePath(...args).pipe(
        Effect.map((resolved) =>
          resolved === null ? null : { path: resolved, source: "detected" as const },
        ),
      );
    }),
  });

/** No project has an icon. */
export const layerNoProjectFavicons = Layer.succeed(
  ProjectFaviconResolver.ProjectFaviconResolver,
  projectFaviconResolverForPath(() => Effect.succeed(null)),
);
