import { createFileRoute } from "@tanstack/react-router";

import { KosmosLaunch } from "../components/KosmosLaunch";

/** The launch target of the installed app's Kosmos Agent shortcut. */
export const Route = createFileRoute("/_chat/kosmos")({
  validateSearch: (search: Record<string, unknown>): { readonly dictate?: true } =>
    search.dictate === 1 || search.dictate === "1" || search.dictate === true
      ? { dictate: true }
      : {},
  component: function KosmosLaunchRoute() {
    return <KosmosLaunch dictate={Route.useSearch().dictate === true} />;
  },
});
