// Entry point: clientFailureReasonFromCause, the reason conversion used by capture points.
import * as Cause from "effect/Cause";
import { expect, it } from "vite-plus/test";

it("client failure reason conversion preserves tagged errors and classifies defects and interruptions", async () => {
  const { clientFailureReasonFromCause } = await import("./reasons.ts");
  const tagged = Object.assign(new Error("The host refused the request."), {
    _tag: "RequestRefused",
  });
  expect(clientFailureReasonFromCause(Cause.fail(tagged))).toEqual({
    code: "RequestRefused",
    message: tagged.message,
  });
  expect(clientFailureReasonFromCause(Cause.die(new Error("Invalid response")))).toEqual({
    code: "defect",
    message: "Invalid response",
  });
  expect(clientFailureReasonFromCause(Cause.interrupt())).toEqual({
    code: "interrupted",
    message: expect.stringMatching(/\S/),
  });
});
