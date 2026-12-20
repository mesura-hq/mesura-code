import { useGT } from "gt-react";

import { useEnvironments } from "../state/environments";

export function useStableUpdateHostLabelResolver() {
  const { environments } = useEnvironments();
  const gt = useGT();
  const labelById = new Map(environments.map((env) => [env.environmentId as string, env.label]));
  return (environmentId: string, role?: "vigilia" | "desktop"): string => {
    const known = labelById.get(environmentId);
    if (known !== undefined && known.trim() !== "") return known;
    if (role === "vigilia") return gt`Vigilia`;
    if (role === "desktop") return gt`Laptop`;
    return environmentId;
  };
}
