import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";
import { STABLE_UPDATES_WS_METHODS } from "@t3tools/contracts/stableUpdates";

import { connectionAtomRuntime } from "../connection/runtime";

export const stableUpdatesStatusCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "stableUpdates:status",
  tag: STABLE_UPDATES_WS_METHODS.status,
});

export const stableUpdatesHistoryCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "stableUpdates:history",
  tag: STABLE_UPDATES_WS_METHODS.history,
});

export const stableUpdatesAuthorizeCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "stableUpdates:authorize",
  tag: STABLE_UPDATES_WS_METHODS.authorize,
});

export const stableUpdatesCancelCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "stableUpdates:cancel",
  tag: STABLE_UPDATES_WS_METHODS.cancel,
});

export const stableUpdatesRetryCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "stableUpdates:retry",
  tag: STABLE_UPDATES_WS_METHODS.retry,
});

export const stableUpdatesRetryLocalTurnCommand = createEnvironmentRpcCommand(
  connectionAtomRuntime,
  {
    label: "stableUpdates:retryLocalTurn",
    tag: STABLE_UPDATES_WS_METHODS.retryLocalTurn,
  },
);

export const stableUpdatesStopSupervisorCommand = createEnvironmentRpcCommand(
  connectionAtomRuntime,
  {
    label: "stableUpdates:stopSupervisor",
    tag: STABLE_UPDATES_WS_METHODS.stopSupervisor,
  },
);

export const stableUpdatesReportClientWorkCommand = createEnvironmentRpcCommand(
  connectionAtomRuntime,
  {
    label: "stableUpdates:reportClientWork",
    tag: STABLE_UPDATES_WS_METHODS.reportClientWork,
  },
);
