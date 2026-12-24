import type { UsageProviderKind } from "@t3tools/contracts/usage";
import { T } from "gt-react";
import { lazy, Suspense, useState } from "react";

import { Button } from "../ui/button";
import {
  Dialog,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "../ui/dialog";

const UsageLimitsSection = lazy(async () => ({
  default: (await import("../usage/UsageLimits")).UsageLimitsSection,
}));
const hiddenProviders = new Set<UsageProviderKind>(["antigravity"]);

export function AccountLimitDetails() {
  const [openedAt, setOpenedAt] = useState<number | null>(null);
  return (
    <Dialog open={openedAt !== null} onOpenChange={(open) => setOpenedAt(open ? Date.now() : null)}>
      <DialogTrigger render={<Button variant="ghost-muted" size="xs" />}>
        <T>Account details</T>
      </DialogTrigger>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            <T>Account limits</T>
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          {openedAt !== null && (
            <Suspense fallback={<T>Loading account limits…</T>}>
              <UsageLimitsSection
                selectedEnvironmentIds={null}
                hiddenProviders={hiddenProviders}
                now={openedAt}
              />
            </Suspense>
          )}
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
