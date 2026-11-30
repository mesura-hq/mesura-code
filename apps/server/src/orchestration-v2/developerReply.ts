import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts";

export function isDeveloperReply(
  message: OrchestrationV2ThreadProjection["messages"][number],
): boolean {
  return (
    message.role === "user" && message.createdBy === "user" && message.scheduledTaskId === undefined
  );
}
