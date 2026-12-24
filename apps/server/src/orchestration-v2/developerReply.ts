import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";

export function isDeveloperReply(
  message: OrchestrationV2ThreadProjection["messages"][number],
): boolean {
  return (
    message.role === "user" && message.createdBy === "user" && message.scheduledTaskId === undefined
  );
}
