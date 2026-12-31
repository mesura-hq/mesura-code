import type * as NodeNet from "node:net";

import { WebSocketServer, type WebSocket } from "@effect/platform-node/NodeWS";

const BYTES_PER_SECOND = 48_000;

export interface LiveStandInOptions {
  readonly port?: number;
  /** The words heard in one appended frame. */
  readonly hear: (frame: Buffer) => ReadonlyArray<string>;
  /** Seconds of audio after which connection n (from 0) is cut; absent keeps it open. */
  readonly dropAfterSeconds?: (connection: number) => number | undefined;
  /** Connections that accept audio and never answer. */
  readonly isMute?: (connection: number) => boolean;
}

/** Speaks OpenAI's live transcription protocol on loopback, with faults, for free. */
export async function startLiveStandIn(options: LiveStandInOptions) {
  const server = new WebSocketServer({ port: options.port ?? 0, host: "127.0.0.1" });
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const stats = { connections: 0, billedSeconds: 0, sessionUpdates: [] as unknown[] };
  let items = 0;

  server.on("connection", (socket: WebSocket) => {
    const connection = stats.connections;
    stats.connections += 1;
    const dropAfter = options.dropAfterSeconds?.(connection);
    const mute = options.isMute?.(connection) ?? false;
    const send = (event: object) => {
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(event));
    };
    let itemId = `item_${(items += 1)}`;
    let words: string[] = [];
    let itemBytes = 0;
    let connectionBytes = 0;
    send({ type: "session.created" });
    socket.on("message", (raw: Buffer) => {
      const event = JSON.parse(raw.toString()) as { type: string; audio?: string };
      if (event.type === "session.update") {
        stats.sessionUpdates.push(event);
        // As OpenAI does: the audio of the segment under way is dropped.
        words = [];
        send({ type: "session.updated" });
      } else if (event.type === "input_audio_buffer.append") {
        const frame = Buffer.from(event.audio ?? "", "base64");
        itemBytes += frame.length;
        connectionBytes += frame.length;
        if (dropAfter !== undefined && connectionBytes >= dropAfter * BYTES_PER_SECOND) {
          socket.terminate();
          return;
        }
        for (const word of options.hear(frame)) {
          if (!mute) {
            send({
              type: "conversation.item.input_audio_transcription.delta",
              item_id: itemId,
              delta: words.length === 0 ? word : ` ${word}`,
            });
          }
          words.push(word);
        }
      } else if (event.type === "input_audio_buffer.commit" && !mute) {
        const seconds = Math.ceil(itemBytes / BYTES_PER_SECOND);
        stats.billedSeconds += seconds;
        send({ type: "input_audio_buffer.committed", item_id: itemId });
        send({
          type: "conversation.item.input_audio_transcription.completed",
          item_id: itemId,
          transcript: words.join(" "),
          usage: { type: "duration", seconds },
        });
        itemId = `item_${(items += 1)}`;
        words = [];
        itemBytes = 0;
      }
    });
  });

  return {
    url: `ws://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}`,
    stats,
    close: () =>
      new Promise<void>((resolve) => {
        for (const client of server.clients) client.terminate();
        server.close(() => resolve());
      }),
  };
}

/** A tenth of a second that "says" word `index`, or silence for `null`: the audio is its own script. */
export function spokenFrame(index: number | null): Uint8Array {
  const samples = new Int16Array(2_400);
  if (index !== null) {
    for (let at = 0; at < samples.length; at += 1) samples[at] = at % 2 === 0 ? 12_000 : -12_000;
    samples[0] = index + 1;
  }
  return new Uint8Array(samples.buffer);
}

export function hearSpokenFrame(frame: Buffer): ReadonlyArray<string> {
  const word = frame.length < 2 ? 0 : frame.readInt16LE(0);
  return word > 0 ? [`w${word - 1}`] : [];
}
