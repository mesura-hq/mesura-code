type ScratchpadAvailability =
  | { readonly status: "loading" }
  | { readonly status: "unsupported"; readonly label: string }
  | { readonly status: "available"; readonly root: string };

export function scratchpadAvailability(
  config:
    | { readonly scratchpadRoot?: string; readonly environment: { readonly label: string } }
    | undefined,
): ScratchpadAvailability {
  if (config === undefined) return { status: "loading" };
  if (config.scratchpadRoot === undefined)
    return { status: "unsupported", label: config.environment.label };
  return { status: "available", root: config.scratchpadRoot };
}
