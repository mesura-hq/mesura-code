import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { DictationJobId } from "@t3tools/contracts/dictation";
import { formatDictationSlot } from "@t3tools/shared/dictationSlots";
import { createRef } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import {
  ComposerPromptEditorTiptap,
  type ComposerPromptEditorHandle,
} from "~/components/ComposerPromptEditorTiptap";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { randomUUID } from "~/lib/utils";
import { act, render } from "../../test/render";
import { recordOwnDictationJob, useOwnDictationJobsStore } from "./dictationSessionStore";
import {
  deliverLiveDraft,
  forgetLiveDraft,
  placeLiveDraftMarker,
  prepareLiveDraft,
  settleLiveDraft,
  stopLiveDraft,
  withdrawLiveDraft,
} from "./liveDraft";
import type { DictationReviewer } from "./liveTranscription";
import { keepStoppedTranscript, useLiveTranscriptStore } from "./liveTranscriptStore";
import { armSendWhenReady, useSendWhenReadyStore } from "./sendWhenReady";

const HOME = EnvironmentId.make("home");
type Review = Awaited<ReturnType<DictationReviewer["review"]>>;

const words = (confirmed: string, provisional = "") =>
  ({ confirmed, provisional, phase: "listening", reason: null }) as const;

/** A composer over the draft store, as the chat's, which can leave the screen and come back. */
async function setup(prompt = "", caret = prompt.length) {
  const draftId = DraftId.make(`live-draft-${randomUUID()}`);
  const store = () => useComposerDraftStore.getState();
  store().setPrompt(draftId, prompt);
  useLiveTranscriptStore.setState({ transcript: null, stopped: {}, draftKey: null });
  const asked: { readonly text: string; readonly answer: (review: Review) => void }[] = [];
  prepareLiveDraft(HOME, () => ({
    review: (_before, text) =>
      new Promise<Review>((resolve) => void asked.push({ text, answer: resolve })),
    close: () => {},
  }));
  const editorRef = createRef<ComposerPromptEditorHandle>();
  let cursor = caret;
  function Composer({ isShown }: { readonly isShown: boolean }) {
    const value = useComposerDraftStore((state) => state.getComposerDraft(draftId)?.prompt ?? "");
    if (!isShown) return null;
    return (
      <ComposerPromptEditorTiptap
        editorRef={editorRef}
        draftKey={draftId}
        value={value}
        cursor={cursor}
        richTextEnabled
        contextRecords={new Map()}
        skills={[]}
        disabled={false}
        placeholder="Ask anything"
        onChange={(next, nextCursor) => {
          cursor = nextCursor;
          store().setPrompt(draftId, next);
        }}
        onPaste={() => {}}
        onCommandKeyDown={() => false}
      />
    );
  }
  const screen = await render(<Composer isShown />);
  const read = () => store().getComposerDraft(draftId)?.prompt ?? "";
  return {
    screen,
    draftId,
    asked,
    get prompt() {
      return read().replace(/ +/g, " ").trim();
    },
    focusAt: (offset: number) => act(async () => editorRef.current!.focusAt(offset)),
    hear: (confirmed: string, provisional = "") =>
      act(async () =>
        useLiveTranscriptStore.setState({
          transcript: words(confirmed, provisional),
          draftKey: draftId,
        }),
      ),
    cancel: () => act(async () => useLiveTranscriptStore.setState({ transcript: null })),
    /** What Stop does, with the transcript that arrives with it. */
    async stop(confirmed: string) {
      const jobId = DictationJobId.make(`job-${randomUUID()}`);
      await act(async () => {
        recordOwnDictationJob(jobId, {
          environmentId: HOME,
          target: { kind: "draft", draftId },
          mode: "inject",
          createdAt: 0,
        });
        stopLiveDraft(jobId, true);
        useLiveTranscriptStore.setState({ transcript: null });
        keepStoppedTranscript(jobId, words(confirmed));
        placeLiveDraftMarker(jobId, formatDictationSlot(jobId));
      });
      return jobId;
    },
    show: (isShown: boolean) => act(() => screen.rerender(<Composer isShown={isShown} />)),
    [Symbol.asyncDispose]: async () => {
      await act(async () => useLiveTranscriptStore.setState({ transcript: null }));
      await screen[Symbol.asyncDispose]();
    },
  };
}

const deliver = (jobId: string, text: string) =>
  act(async () => void deliverLiveDraft(jobId, text));

describe("a recording whose draft left the screen", () => {
  it("takes its words out when it is cancelled there", async () => {
    await using d = await setup("Notas:");
    await d.hear("", "uno dos");
    expect(d.prompt).toBe("Notas: uno dos");
    await d.show(false);
    await d.cancel();
    expect(d.prompt).toBe("Notas:");
  });

  it("ends in its place, between what the user wrote", async () => {
    await using d = await setup("antes después", 5);
    await d.focusAt(5);
    await d.hear("", "uno");
    expect(d.prompt).toBe("antes uno después");
    await d.show(false);
    const jobId = await d.stop("uno dos");
    expect(d.prompt).toBe(`antes uno dos ${formatDictationSlot(jobId)} después`);
    await deliver(jobId, "Uno, dos tres.");
    expect(d.prompt).toBe("antes Uno, dos tres. después");
    await d.show(true);
    await expect
      .element(d.screen.getByRole("textbox"))
      .toHaveTextContent("antes Uno, dos tres. después");
  });
});

describe("a stopped recording", () => {
  it("is brought to its final text by a page that did not record it", async () => {
    for (const isShown of [true, false]) {
      await using d = await setup("Notas:");
      await d.hear("", "uno tres la agen");
      const jobId = await d.stop("uno tres la agen");
      // What a reload keeps: the draft and the job's record.
      await act(async () => forgetLiveDraft(jobId));
      await d.show(isShown);
      await deliver(jobId, "Uno dos tres la agenda completa.");
      expect(d.prompt).toBe("Notas: Uno dos tres la agenda completa.");
    }
  });

  it("leaves alone, after a reload, the user's own word that it also said", async () => {
    await using d = await setup("Hola");
    await d.hear("", "Hola equipo");
    await act(async () =>
      useComposerDraftStore.getState().setPrompt(d.draftId, d.prompt.replace("Hola Hola", "Hola")),
    );
    const jobId = await d.stop("Hola equipo");
    await act(async () => forgetLiveDraft(jobId));
    await deliver(jobId, "equipo.");
    expect(d.prompt).toBe("Hola equipo.");
  });

  it("goes on from its final text when the page reloads before the marker is gone", async () => {
    await using d = await setup();
    const said = "uno tres. Perdón, quise decir el jueves.";
    await d.hear("", said);
    const jobId = await d.stop(said);
    const final = "uno dos tres. Perdón, quise decir el jueves. cuatro";
    await act(async () => void settleLiveDraft(jobId, final));
    await act(async () => forgetLiveDraft(jobId));
    await deliver(jobId, final);
    expect(d.prompt).toBe(final);
  });

  it("gets the last words in a tab whose draft is older than the job's record", async () => {
    await using d = await setup();
    await d.hear("", "uno dos");
    const jobId = await d.stop("uno dos");
    const older = useComposerDraftStore.getState().getComposerDraft(d.draftId)!.prompt;
    await act(async () => keepStoppedTranscript(jobId, words("uno dos tres")));
    await act(async () => {
      forgetLiveDraft(jobId);
      useComposerDraftStore.getState().setPrompt(d.draftId, older);
    });
    await deliver(jobId, "uno dos tres.");
    expect(d.prompt).toBe("uno dos tres.");
  });

  it("notes the words its marker brought with it", async () => {
    await using d = await setup();
    const box = d.screen.getByRole("textbox");
    await userEvent.click(box);
    await d.hear("", "uno dos");
    await userEvent.keyboard("{Control>}a{/Control}");
    await d.hear("", "uno dos tres");
    const jobId = await d.stop("uno dos tres");
    const noted = useOwnDictationJobsStore.getState().jobs[jobId]?.wordsInDraft;
    expect(noted?.region.words.map(({ heard }) => heard)).toEqual(["uno", "dos", "tres"]);
    await act(async () => forgetLiveDraft(jobId));
    await deliver(jobId, "uno dos tres");
    expect(d.prompt).toBe("uno dos tres");
  });

  it("leaves the draft when it only saves", async () => {
    await using d = await setup("Notas:");
    await d.hear("", "uno dos");
    const jobId = await d.stop("uno dos");
    await act(async () => withdrawLiveDraft(jobId));
    await act(async () => keepStoppedTranscript(jobId, words("uno dos tres")));
    // The marker leaves next, with the job's mode.
    expect(d.prompt).toBe(`Notas:${formatDictationSlot(jobId)}`);
  });

  it("writes no more once the user deletes its marker", async () => {
    await using d = await setup();
    await d.hear("", "uno dos");
    const jobId = await d.stop("uno dos");
    await act(async () => useComposerDraftStore.getState().setPrompt(d.draftId, "uno dos"));
    await act(async () => keepStoppedTranscript(jobId, words("uno dos tres")));
    expect(d.prompt).toBe("uno dos");
  });

  it("writes nothing when its marker is deleted while it waits", async () => {
    await using d = await setup();
    await userEvent.click(d.screen.getByRole("textbox"));
    await d.hear("", "uno dos");
    const jobId = await d.stop("uno dos");
    await userEvent.keyboard("{Control>}a{/Control}");
    const settling = settleLiveDraft(jobId, "uno dos tres");
    await userEvent.keyboard("uno");
    await act(async () => await settling);
    expect(d.prompt).toBe("uno");
  });

  it("waits for the user to finish selecting before its final text", async () => {
    await using d = await setup();
    await userEvent.click(d.screen.getByRole("textbox"));
    await d.hear("", "uno dos");
    const jobId = await d.stop("uno dos");
    await userEvent.keyboard("{Control>}a{/Control}");
    let isSettled = false;
    const settling = settleLiveDraft(jobId, "uno dos tres")!.then(() => (isSettled = true));
    await act(async () => keepStoppedTranscript(jobId, words("uno dos tres")));
    expect(isSettled).toBe(false);
    expect(d.prompt).not.toContain("tres");
    await userEvent.keyboard("{ArrowRight}");
    await settling;
    await deliver(jobId, "uno dos tres");
    expect(d.prompt).toBe("uno dos tres");
  });
});

describe("a spoken correction", () => {
  const correction = (spoken: string) => ({
    doubts: [],
    names: [],
    correction: { wrong: "martes", right: "jueves", spoken },
  });
  const said = "Nos vemos el martes. Perdón, quise decir el jueves";

  it("on its way when the user stops is applied before the final text lands", async () => {
    await using d = await setup();
    await d.hear(`${said}.`);
    await vi.waitFor(() => expect(d.asked).toHaveLength(1));
    const jobId = await d.stop(`${said}.`);
    const settling = settleLiveDraft(jobId, `${said}.`);
    expect(settling).not.toBeNull();
    d.asked[0]!.answer(correction("Perdón, quise decir el jueves"));
    await act(async () => await settling);
    await deliver(jobId, `${said}.`);
    expect(d.prompt).toBe("Nos vemos el jueves.");
  });

  it("is applied to a draft that left the screen after Stop", async () => {
    await using d = await setup();
    await d.hear(`${said}.`);
    await vi.waitFor(() => expect(d.asked).toHaveLength(1));
    const jobId = await d.stop(`${said}.`);
    await d.show(false);
    const settling = settleLiveDraft(jobId, `${said}.`);
    d.asked[0]!.answer(correction("Perdón, quise decir el jueves"));
    await act(async () => await settling);
    await deliver(jobId, `${said}.`);
    expect(d.prompt).toBe("Nos vemos el jueves.");
  });

  it("waits for the draft to be back when more was said off screen", async () => {
    await using d = await setup();
    await d.hear(`${said}.`);
    await vi.waitFor(() => expect(d.asked).toHaveLength(1));
    await d.show(false);
    await d.hear(`${said}. No el martes. Llevá los contratos.`);
    d.asked[0]!.answer(correction("Perdón, quise decir el jueves"));
    await d.show(true);
    await vi.waitFor(() => expect(d.asked).toHaveLength(2));
    expect(d.asked[1]!.text).toBe(`${said}. No el martes. Llevá los contratos.`);
    d.asked[1]!.answer(correction("Perdón, quise decir el jueves. No el martes"));
    await vi.waitFor(() => expect(d.prompt).toBe("Nos vemos el jueves. Llevá los contratos."));
  });

  it("is asked about again when the next sentence goes on with it", async () => {
    await using d = await setup();
    await d.hear(`${said}.`);
    await vi.waitFor(() => expect(d.asked).toHaveLength(1));
    await d.hear(`${said}. No el martes. Llevá los contratos.`);
    d.asked[0]!.answer(correction("Perdón, quise decir el jueves"));
    await vi.waitFor(() => expect(d.asked).toHaveLength(2));
    d.asked[1]!.answer(correction("Perdón, quise decir el jueves. No el martes"));
    await vi.waitFor(() => expect(d.prompt).toBe("Nos vemos el jueves. Llevá los contratos."));
  });

  it("is asked about until it was heard whole", async () => {
    await using d = await setup();
    await d.hear("", said);
    await vi.waitFor(() => expect(d.asked).toHaveLength(1));
    await d.hear(`${said}, no`);
    d.asked[0]!.answer(correction("Perdón, quise decir el jueves"));
    await vi.waitFor(() => expect(d.asked).toHaveLength(2));
    await d.hear(`${said}, no el martes. Llevá los contratos.`);
    d.asked[1]!.answer(correction("Perdón, quise decir el jueves, no"));
    await vi.waitFor(() => expect(d.asked).toHaveLength(3));
    expect(d.prompt).toBe(`${said}, no el martes. Llevá los contratos.`);
    d.asked[2]!.answer(correction("Perdón, quise decir el jueves, no el martes"));
    await vi.waitFor(() => expect(d.prompt).toBe("Nos vemos el jueves. Llevá los contratos."));
  });

  it("is asked about without what the user typed among the words", async () => {
    await using d = await setup();
    await d.hear("", "el deploy queda");
    await userEvent.click(d.screen.getByRole("textbox"));
    await d.focusAt(d.prompt.indexOf(" queda"));
    await userEvent.keyboard(" (secreto)");
    await vi.waitFor(() => expect(d.asked.length).toBeGreaterThan(0));
    expect(d.prompt).toContain("(secreto)");
    expect(d.asked.map(({ text }) => text)).toEqual(["el deploy queda"]);
  });
});

describe("a draft that sends itself", () => {
  it("waits for the recording that writes into it", async () => {
    await using d = await setup("listo para salir");
    await d.hear("", "uno");
    const isArmed = () => useSendWhenReadyStore.getState().drafts[d.draftId]?.armed;
    await act(async () => armSendWhenReady(d.draftId));
    await d.hear("", "uno dos");
    expect(isArmed()).toBe(true);
    expect(d.prompt).toBe("listo para salir uno dos");
    await d.cancel();
    // This draft has no server to go to: the attempt itself disarms it.
    await vi.waitFor(() => expect(isArmed()).not.toBe(true));
  });
});
