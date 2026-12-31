import type { AccountLimitsNamespace } from "@t3tools/contracts/accountLimits";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { resolveModelShortName } from "@t3tools/client-runtime/provider-clients";
import { AntigravityIcon, ClaudeAI, Icon, OpenAI, OpenCodeIcon, ZaiIcon } from "../Icons";

/**
 * The mark for a subscription, keyed by the vendor that meters it.
 *
 * Keyed by vendor rather than by driver on purpose: a subscription this
 * environment polls itself has no agent behind it, so a driver-keyed map leaves
 * exactly the new rows without an icon.
 */
export const SUBSCRIPTION_ICON_BY_NAMESPACE: Readonly<Record<AccountLimitsNamespace, Icon>> = {
  anthropic: ClaudeAI,
  openai: OpenAI,
  antigravity: AntigravityIcon,
  "opencode-go": OpenCodeIcon,
  zai: ZaiIcon,
};

export type ModelEsque = {
  slug: string;
  name: string;
  shortName?: string | undefined;
  subProvider?: string | undefined;
  aliases?: ReadonlyArray<string> | undefined;
  isDefault?: boolean | undefined;
  badge?: "new" | undefined;
  isLegacy?: boolean | undefined;
  isUnavailable?: boolean | undefined;
};

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripLeadingQualifier(value: string, qualifier: string | null | undefined): string {
  const trimmedQualifier = qualifier?.trim();
  if (!trimmedQualifier) {
    return value;
  }

  const pattern = new RegExp(`^${escapeRegExp(trimmedQualifier)}(?:\\s*[.:/-]\\s*|\\s+)`, "iu");
  return value.replace(pattern, "").trim() || value;
}

export function getDisplayModelName(
  model: ModelEsque,
  options?: { preferShortName?: boolean },
): string {
  const name = options?.preferShortName && model.shortName ? model.shortName : model.name;
  return stripLeadingQualifier(name, model.subProvider);
}

export function getTriggerDisplayModelName(
  model: ModelEsque,
  driverKind?: ProviderDriverKind | null,
): string {
  const shortName = resolveModelShortName(model, driverKind);
  return getDisplayModelName({ ...model, shortName }, { preferShortName: true });
}

export function getTriggerDisplayModelNameBesideIcon(
  model: ModelEsque,
  driverKind: ProviderDriverKind,
): string {
  return stripLeadingQualifier(
    // Another provider's icon does not identify the Claude model family.
    driverKind !== "claudeAgent" && /^Claude\s/iu.test(model.name)
      ? getDisplayModelName(model)
      : getTriggerDisplayModelName(model, driverKind),
    driverKind === "claudeAgent" ? "Claude" : undefined,
  );
}

export function getTriggerDisplayModelLabel(
  model: ModelEsque,
  driverKind?: ProviderDriverKind,
): string {
  return getTriggerDisplayModelName(model, driverKind);
}
