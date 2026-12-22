import { T, useMessages } from "gt-react";

import { Button } from "../ui/button";
import { boardFailureText } from "./boardClient";

export function BoardFailureNotice({
  error,
  onRetry,
}: {
  readonly error: unknown;
  readonly onRetry: () => void;
}) {
  const messages = useMessages();
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-muted-foreground text-sm">
      <p role="alert">{boardFailureText(error, messages)}</p>
      <Button size="sm" variant="outline" onClick={onRetry}>
        <T>Try again</T>
      </Button>
    </div>
  );
}
