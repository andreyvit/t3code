import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { it } from "@effect/vitest";
import { DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS } from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Socket from "effect/socket/Socket";
import { expect } from "vite-plus/test";
import * as ServerSettings from "../serverSettings.ts";
import * as CloudSpeech from "./CloudSpeech.ts";

const pcm = new Uint8Array(new Float32Array([0, 0.5, 0, -0.25]).buffer);

function rewriteConstructor(port: number) {
  return Layer.effect(
    Socket.WebSocketConstructor,
    Effect.gen(function* () {
      const make = yield* Socket.WebSocketConstructor;
      return (url, options) => {
        const parsed = new URL(url);
        if (
          parsed.hostname === "api.openai.com" ||
          parsed.hostname === "api.x.ai" ||
          parsed.hostname === "functionvoice.ai"
        ) {
          parsed.protocol = "ws:";
          parsed.host = `127.0.0.1:${port}`;
        }
        return make(parsed.toString(), options);
      };
    }),
  ).pipe(Layer.provide(NodeSocket.layerWebSocketConstructor));
}

it.live.each(["openai", "xai", "function"] as const)(
  "streams PCM to %s and returns the finalized transcript",
  (provider) =>
    Effect.gen(function* () {
      const hub = yield* Effect.acquireRelease(
        Effect.sync(() => new NodeWS.WebSocketServer({ port: 0 })),
        (server) =>
          Effect.promise(
            () =>
              new Promise<void>((resolve) => {
                for (const client of server.clients) client.terminate();
                server.close(() => resolve());
              }),
          ),
      );
      if (!hub.address())
        yield* Effect.promise(() => new Promise<void>((resolve) => hub.once("listening", resolve)));
      const address = hub.address();
      if (typeof address !== "object" || !address) throw new Error("Missing hub port");
      let audioFrames = 0;
      hub.on("connection", (socket) => {
        setImmediate(() => {
          if (provider === "openai" || provider === "function")
            socket.send(JSON.stringify({ type: "session.created" }));
          if (provider === "xai") socket.send(JSON.stringify({ type: "transcript.created" }));
        });
        socket.on("message", (data, binary) => {
          if (binary) {
            audioFrames += 1;
            return;
          }
          const event = JSON.parse(String(data));
          if (provider === "xai") {
            if (event.type === "audio.done")
              socket.send(JSON.stringify({ type: "transcript.done", text: "hello world" }));
            return;
          }
          if (provider === "function") {
            if (event.type === "session.update") {
              expect(event.session.sample_rate).toBe(16_000);
              expect(event.session.language).toBe("en");
              socket.send(JSON.stringify({ type: "session.updated" }));
            }
            if (event.type === "input_audio_buffer.commit")
              socket.send(JSON.stringify({ type: "transcript.text.done", text: "hello world" }));
            return;
          }
          if (event.type === "session.update") {
            expect(event.session.audio.input.turn_detection).toBeNull();
            expect(event.session.audio.input.format).toEqual({ type: "audio/pcm", rate: 24_000 });
            expect(event.session.audio.input.transcription).toMatchObject({
              model: "gpt-live-transcribe",
              languages: ["en"],
            });
            socket.send(JSON.stringify({ type: "session.updated" }));
          }
          if (event.type === "input_audio_buffer.append") {
            audioFrames += 1;
            expect(Buffer.from(event.audio, "base64").byteLength % 2).toBe(0);
          }
          if (event.type === "input_audio_buffer.commit") {
            socket.send(
              JSON.stringify({
                type: "conversation.item.input_audio_transcription.completed",
                item_id: "item_1",
                transcript: "hello world",
              }),
            );
          }
        });
      });
      const service = yield* CloudSpeech.CloudSpeech.pipe(
        Effect.provide(
          CloudSpeech.layer.pipe(
            Layer.provide(FetchHttpClient.layer),
            Layer.provide(rewriteConstructor(address.port)),
            Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
            Layer.provide(Layer.mock(SecretResolver.SecretResolver)({})),
          ),
        ),
      );
      yield* service.setKey(provider, Redacted.make("live-key"));
      const stream = yield* service.startStream(provider, {
        ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        speechLanguage: "en",
      });
      const update = yield* stream.feed(pcm);
      expect(update.revision).toBe(1);
      expect(yield* stream.finish).toBe("hello world");
      expect(audioFrames).toBeGreaterThan(0);
    }).pipe(Effect.scoped),
);
