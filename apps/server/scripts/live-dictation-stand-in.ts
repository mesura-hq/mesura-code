/**
 * A free stand-in for OpenAI's live transcription, to try dictation without a key and with faults.
 * It types a fixed script at speaking pace, whatever the microphone hears.
 *
 *   node apps/server/scripts/live-dictation-stand-in.ts --port 4011 [--drop-every 20]
 *   T3CODE_DICTATION_LIVE_OPENAI_URL=ws://127.0.0.1:4011 vp run dev
 */
import * as NodeUtil from "node:util";

import { startLiveStandIn } from "../src/dictation/liveDictation.testFixtures.ts";

const { values } = NodeUtil.parseArgs({
  options: { port: { type: "string" }, "drop-every": { type: "string" } },
});
const SCRIPT =
  "Quiero que el agente revise la agenda, porque el botón de guardar quedó escondido en el teléfono. " +
  "Después armá un pull request chico y contame qué cambió. El miércoles tenemos una reunión con la " +
  "cooperativa, así que el deploy queda para el jueves a la mañana.";
const words = SCRIPT.split(" ");
const FRAMES_PER_WORD = 3;

let frames = 0;
const dropEvery = Number(values["drop-every"] ?? 0);
const standIn = await startLiveStandIn({
  port: Number(values.port ?? 4011),
  hear: () => {
    frames += 1;
    return frames % FRAMES_PER_WORD === 0
      ? [words[(frames / FRAMES_PER_WORD - 1) % words.length]!]
      : [];
  },
  ...(dropEvery > 0 ? { dropAfterSeconds: () => dropEvery } : {}),
});
// oxlint-disable-next-line effecttsgo/global-console -- A plain development script.
console.log(`Live dictation stand-in on ${standIn.url}`);
