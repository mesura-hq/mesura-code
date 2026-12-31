import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { parseDictationWord, parseDictationWords } from "@t3tools/shared/dictationVocabulary";
import { T, useGT } from "gt-react";
import { useId, useState } from "react";

import { currentDictationEnvironmentId } from "../../dictation/dictationController";
import {
  type AddWordRequest,
  closeAddDictationWord,
  saveDictationWord,
  useAddWordRequest,
} from "../../dictation/dictationWords";
import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { usePrimaryEnvironment } from "../../state/environments";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { toastManager } from "../ui/toast";

/** Teaches dictation one word, from the command palette or from a word in a draft. */
export function AddDictationWordDialogHost() {
  const request = useAddWordRequest((state) => state.request);
  return request === null ? null : <AddDictationWordDialog request={request} />;
}

function AddDictationWordDialog({ request }: { readonly request: AddWordRequest }) {
  const primary = usePrimaryEnvironment()?.environmentId ?? null;
  const [dictationEnvironment] = useState(currentDictationEnvironmentId);
  const environmentId = request.environmentId ?? dictationEnvironment ?? primary;
  if (environmentId === null) return null;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) closeAddDictationWord();
      }}
    >
      <DialogPopup className="sm:max-w-md">
        <AddWordForm environmentId={environmentId} request={request} />
      </DialogPopup>
    </Dialog>
  );
}

function AddWordForm(props: {
  readonly environmentId: EnvironmentId;
  readonly request: AddWordRequest;
}) {
  const gt = useGT();
  const id = useId();
  const lines = useEnvironmentSettings(
    props.environmentId,
    (settings) => settings.dictation.vocabularyHints,
  );
  const updateSettings = useUpdateEnvironmentSettings(props.environmentId);
  const [term, setTerm] = useState(props.request.term);
  const [meaning, setMeaning] = useState("");
  const [isSaving, setIsSaving] = useState(false);
  const trimmed = parseDictationWord(term).term;
  const known = parseDictationWords(lines).find(
    (word) => word.term.toLocaleLowerCase() === trimmed.toLocaleLowerCase(),
  );

  return (
    <form
      className="flex min-h-0 flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        if (trimmed === "" || isSaving) return;
        setIsSaving(true);
        const save = saveDictationWord(props.environmentId, lines, { term: trimmed, meaning });
        updateSettings(
          { dictation: { vocabularyHints: save.lines } },
          {
            // The dialog stays open with the word in it, to try again.
            onFailed: () => {
              save.onFailed();
              setIsSaving(false);
            },
            onSaved: () => {
              save.onSaved();
              toastManager.add({ type: "success", title: gt`Dictation knows “${trimmed}”` });
              props.request.onAdded?.(trimmed);
              if (useAddWordRequest.getState().request === props.request) closeAddDictationWord();
            },
          },
        );
      }}
    >
      <DialogHeader>
        <DialogTitle>
          <T>Add word to dictation</T>
        </DialogTitle>
        <DialogDescription>
          <T>Write it exactly as dictation should spell it.</T>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <div
          className="flex flex-col gap-4"
          onKeyDown={(event) => {
            // The app cancels a Tab nobody claims (`keys/nativeFocus.ts`): here it changes field.
            if (event.key !== "Tab" || !(event.target instanceof HTMLInputElement)) return;
            event.preventDefault();
            const fields = [...event.currentTarget.querySelectorAll("input")];
            fields.find((field) => field !== event.target)?.focus();
          }}
        >
          <div className="flex flex-col gap-2">
            <Label htmlFor={`${id}-term`}>
              <T>Word or name</T>
            </Label>
            <Input
              id={`${id}-term`}
              autoFocus
              autoComplete="off"
              placeholder={gt`Nimbus`}
              value={term}
              onChange={(event) => setTerm(event.target.value)}
            />
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor={`${id}-meaning`}>
              <T>What it is (optional)</T>
            </Label>
            <Input
              id={`${id}-meaning`}
              autoComplete="off"
              placeholder={known?.meaning || gt`The agent that runs on the home server`}
              value={meaning}
              onChange={(event) => setMeaning(event.target.value)}
            />
            <p className="text-xs text-muted-foreground">
              {known
                ? gt`Dictation already knows this word. Saving changes it.`
                : gt`Helps tell it from words that sound the same.`}
            </p>
          </div>
        </div>
      </DialogPanel>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={closeAddDictationWord}>
          <T>Cancel</T>
        </Button>
        <Button type="submit" disabled={trimmed === "" || isSaving}>
          <T>Add</T>
        </Button>
      </DialogFooter>
    </form>
  );
}
