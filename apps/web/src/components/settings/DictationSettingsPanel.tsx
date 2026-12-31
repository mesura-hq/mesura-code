import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { SECRET_SETTING_REDACTION_MARKER } from "@t3tools/contracts/settings";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { useState } from "react";

import {
  updateClientSettings,
  useClientSettings,
  useEnvironmentSettings,
  useUpdateEnvironmentSettings,
} from "../../hooks/useSettings";
import {
  setLiveDictationEnabled,
  useLiveDictationPreference,
} from "../../dictation/liveTranscriptStore";
import { openTranscriptionsList } from "../dictation/TranscriptionsList";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

/** One hint per line; blank lines and surrounding spaces are dropped. */
function parseVocabularyHints(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/**
 * Server-side dictation for one environment. The OpenAI key is write-only
 * here: the server keeps it in its secret store and only ever sends the
 * redaction marker back, so the field always starts empty.
 */
export function DictationSettingsPanel({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const dictation = useEnvironmentSettings(environmentId, (settings) => settings.dictation);
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const keyConfigured = dictation.openAiApiKey === SECRET_SETTING_REDACTION_MARKER;
  const [keyDraft, setKeyDraft] = useState("");
  // `null` until edited, so the field follows the stored hints until then.
  const [hintsDraft, setHintsDraft] = useState<string | null>(null);
  const hintsText = hintsDraft ?? dictation.vocabularyHints.join("\n");
  const trimmedKey = keyDraft.trim();
  const navigate = useNavigate();
  const silenceFiltering = useClientSettings((settings) => settings.speechSilenceFiltering);

  const liveText = useLiveDictationPreference((state) => state.enabled);

  const saveKey = () => {
    if (trimmedKey.length === 0) return;
    updateSettings({ dictation: { openAiApiKey: trimmedKey } });
    setKeyDraft("");
  };

  // An empty key tells the server to delete the stored one.
  const removeKey = () => {
    updateSettings({ dictation: { openAiApiKey: "" } });
    setKeyDraft("");
  };

  const saveHints = () => {
    updateSettings({ dictation: { vocabularyHints: parseVocabularyHints(hintsText) } });
    setHintsDraft(null);
  };

  return (
    <SettingsPageContainer>
      <SettingsSection title="Transcription">
        <form
          onSubmit={(event) => {
            event.preventDefault();
            saveKey();
          }}
        >
          <SettingsRow
            {...searchableSetting("dictation-openai-key")}
            description="Transcribes dictation on this server. The key stays on the server and is never shown again."
            status={keyConfigured ? "Configured" : "Not configured"}
            control={
              <div className="flex items-center gap-2">
                <Input
                  type="password"
                  autoComplete="off"
                  size="sm"
                  aria-label="OpenAI API key"
                  placeholder={keyConfigured ? "Enter a new key to replace it" : "sk-…"}
                  value={keyDraft}
                  onChange={(event) => setKeyDraft(event.target.value)}
                />
                <Button type="submit" size="sm" disabled={trimmedKey.length === 0}>
                  Save
                </Button>
                {keyConfigured ? (
                  <Button type="button" size="sm" variant="outline" onClick={removeKey}>
                    Remove key
                  </Button>
                ) : null}
              </div>
            }
          />
        </form>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            saveHints();
          }}
        >
          <SettingsRow
            {...searchableSetting("dictation-vocabulary-hints")}
            description={gt`Names and terms the transcription should spell correctly, one per line. Say what a word is after a colon, to tell it from words that sound the same.`}
          >
            <div className="grid gap-2 pt-2">
              <Textarea
                aria-label="Vocabulary hints"
                placeholder={gt`Hyprland
Kosmos: the agent that runs on the home server`}
                value={hintsText}
                onChange={(event) => setHintsDraft(event.target.value)}
              />
              <div className="flex justify-end">
                <Button type="submit" size="sm" disabled={hintsDraft === null}>
                  Save
                </Button>
              </div>
            </div>
          </SettingsRow>
        </form>
        <SettingsRow
          title={gt`Live text`}
          description={gt`Shows the words while you record. OpenAI bills live text by the minute of audio, about three times the price of transcribing after you stop.`}
          control={
            <Switch
              aria-label={gt`Live text`}
              checked={liveText}
              onCheckedChange={setLiveDictationEnabled}
            />
          }
        />
        <SettingsRow
          title="Microphone"
          description="Dictation records from the first connected microphone in your Voice settings."
          control={
            <Button
              size="sm"
              variant="outline"
              onClick={() => void navigate({ to: "/settings/voice" })}
            >
              Choose microphones
            </Button>
          }
        />
        <SettingsRow
          title="Silence filtering"
          description="Cuts silence out before transcribing, so long recordings cost less and quiet stretches add no invented words. Shared with Voice settings on this device."
          control={
            <Switch
              aria-label="Silence filtering"
              checked={silenceFiltering}
              onCheckedChange={(checked) =>
                void updateClientSettings({ speechSilenceFiltering: checked })
              }
            />
          }
        />
        <SettingsRow
          title="Transcriptions"
          description="Recent dictation on this server, to copy or retry."
          control={
            <Button
              size="sm"
              variant="outline"
              onClick={() => openTranscriptionsList(environmentId)}
            >
              Show transcriptions
            </Button>
          }
        />
      </SettingsSection>
    </SettingsPageContainer>
  );
}
