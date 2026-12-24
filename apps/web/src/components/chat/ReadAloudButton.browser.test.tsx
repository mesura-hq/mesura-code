import { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_READ_ALOUD_SETTINGS } from "@t3tools/contracts/readAloud";
import { Profiler } from "react";
import * as Atom from "effect/reactivity/Atom";
import { expect, it, onTestFinished, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { updateClientSettings } from "../../hooks/useSettings";
import { readAloudController } from "../../speech/readAloud";
import { spokenOverviewId, writeSpokenOverviewCommand } from "../../speech/spokenOverview";
import { ReadAloudButton } from "./ReadAloudButton";

const environmentId = EnvironmentId.make("environment");

/** Holds a reading at "loading": its text never arrives. */
const startReading = (id: string) =>
  void readAloudController.toggle(id, () => new Promise(() => {}), {
    ...DEFAULT_READ_ALOUD_SETTINGS,
    provider: "system",
  });

function setup(canOperate: boolean) {
  vi.spyOn(writeSpokenOverviewCommand, "permissionAtom").mockReturnValue(Atom.make(canOperate));
  onTestFinished(async () => {
    vi.restoreAllMocks();
    readAloudController.stop();
    await updateClientSettings({ readAloud: DEFAULT_READ_ALOUD_SETTINGS });
  });
}

function Reply({ id, onRender = () => {} }: { id: string; onRender?: () => void }) {
  return (
    <Profiler id={id} onRender={onRender}>
      <ReadAloudButton
        id={id}
        text="The tests pass."
        environmentId={environmentId}
        windowsDrivePaths={undefined}
        overviewReply={{
          environmentId,
          threadId: ThreadId.make("thread"),
          itemId: TurnItemId.make(id),
        }}
      />
    </Profiler>
  );
}

it("offers an overview, and stops both it and a reading of the reply itself", async () => {
  setup(true);
  await using screen = await render(<Reply id="a" />);
  const button = screen.getByRole("button");
  // "Read from here" reads the reply under its own id.
  for (const reading of [spokenOverviewId("a"), "a"]) {
    await expect.element(button).toHaveAccessibleName("Read an overview aloud");
    await act(() => startReading(reading));
    await expect.element(button).toHaveAccessibleName("Stop reading");
    await button.click();
    expect(readAloudController.getSnapshot().status).toBe("idle");
  }
});

it("renders only the button of the reply whose reading changes", async () => {
  setup(true);
  const rendered = new Set<string>();
  await using _screen = await render(
    <>
      <Reply id="a" onRender={() => rendered.add("a")} />
      <Reply id="b" onRender={() => rendered.add("b")} />
    </>,
  );
  rendered.clear();
  await act(() => startReading("a"));
  await act(() => readAloudController.pause());
  expect([...rendered]).toEqual(["a"]);
});

it("hides where this client may not make speech, and keeps a system voice for whole replies", async () => {
  setup(false);
  await using screen = await render(<Reply id="a" />);
  await expect.element(screen.getByRole("button")).not.toBeInTheDocument();
  await act(() =>
    updateClientSettings({
      readAloud: { ...DEFAULT_READ_ALOUD_SETTINGS, provider: "system", summarize: false },
    }),
  );
  await expect.element(screen.getByRole("button")).toHaveAccessibleName("Read aloud");
});
