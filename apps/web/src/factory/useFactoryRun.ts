import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  readFactoryRunStreamState,
  type FactoryRunStreamState,
} from "@t3tools/client-runtime/state/factory";

import { factoryEnvironment } from "../state/factory";

/**
 * A run's live state from the `subscribeFactoryRun` stream. The subscription
 * lives exactly as long as a component calls this, so only a visible Run tab
 * may. After a failure the last item received still renders.
 */
export function useFactoryRun(threadRef: ScopedThreadRef, runId: string): FactoryRunStreamState {
  return readFactoryRunStreamState(
    useAtomValue(
      factoryEnvironment.factoryRun({
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId, runId },
      }),
    ),
  );
}
