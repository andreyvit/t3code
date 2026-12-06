import {
  CloudSpeechError,
  type CloudSpeechStreamingProvider,
  type SpeechStreamText,
  type SpeechTranscriptionOptions,
} from "@t3tools/contracts";
import { cloudSpeechLanguages, effectiveSpeechLanguage } from "@t3tools/shared/speech";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Socket from "effect/socket/Socket";

import { speechRecognitionWords } from "./customWords.ts";
import { floatToInt16, Resample16kTo24k } from "./pcm.ts";
import { decodeSpeechPcm, SpeechInvalidAudioError } from "./SpeechService.ts";

const FRAME_BYTES_16K = (16_000 * 2) / 10;
const FRAME_BYTES_24K = (24_000 * 2) / 10;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const jsonFrame = (data: string | Uint8Array): unknown =>
  JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data));

const eventType = (event: unknown) => (isRecord(event) ? event.type : undefined);

const eventText = (event: unknown, key: string) => {
  if (!isRecord(event)) return;
  const value = event[key];
  return typeof value === "string" ? value : undefined;
};

const eventErrorMessage = (event: unknown) => {
  if (!isRecord(event) || event.type !== "error") return;
  const nested = isRecord(event.error) ? event.error.message : undefined;
  const message = nested ?? event.message;
  return typeof message === "string" && message.trim() ? message : undefined;
};

function keyTerms(options: SpeechTranscriptionOptions) {
  return speechRecognitionWords(
    options.speechHints,
    options.speechCustomWords.map(({ term }) => term),
  );
}

function openaiSessionUpdate(options: SpeechTranscriptionOptions) {
  const language = effectiveSpeechLanguage(cloudSpeechLanguages, options.speechLanguage);
  const keywords = keyTerms(options).filter((term) => !/[<>\r\n]/.test(term));
  return {
    type: "session.update",
    session: {
      type: "transcription",
      audio: {
        input: {
          format: { type: "audio/pcm", rate: 24_000 },
          transcription: {
            model: "gpt-live-transcribe",
            ...(language !== "auto" ? { languages: [language] } : {}),
            ...(keywords.length > 0 ? { keywords } : {}),
          },
          turn_detection: null,
        },
      },
    },
  };
}

function functionSessionUpdate(options: SpeechTranscriptionOptions) {
  const language = effectiveSpeechLanguage(cloudSpeechLanguages, options.speechLanguage);
  const terms = keyTerms(options);
  return {
    type: "session.update",
    session: {
      sample_rate: 16_000,
      ...(language !== "auto" ? { language } : {}),
      ...(terms.length > 0 ? { keyterms: terms } : {}),
    },
  };
}

function xaiStreamUrl(options: SpeechTranscriptionOptions) {
  const language = effectiveSpeechLanguage(cloudSpeechLanguages, options.speechLanguage);
  const url = new URL("wss://api.x.ai/v1/stt");
  url.searchParams.set("model", "grok-voice-transcribe-2.0");
  url.searchParams.set("sample_rate", "16000");
  url.searchParams.set("encoding", "pcm");
  url.searchParams.set("interim_results", "true");
  if (language !== "auto") {
    url.searchParams.set("language", language);
    url.searchParams.set("format", "true");
  }
  for (const term of keyTerms(options)) url.searchParams.append("keyterm", term);
  url.searchParams.set(
    "filler_words",
    String(!options.speechRemoveFillerWords || Boolean(options.speechCorrectionWord)),
  );
  if (!options.speechSilenceFiltering) url.searchParams.set("vad_threshold", "0");
  return url.toString();
}

function liveUrl(provider: CloudSpeechStreamingProvider, options: SpeechTranscriptionOptions) {
  if (provider === "openai") return "wss://api.openai.com/v1/realtime?intent=transcription";
  if (provider === "function")
    return "wss://functionvoice.ai/api/v1/audio/transcriptions?model=function/dictate-1.2";
  return xaiStreamUrl(options);
}

function splitFrames(bytes: Uint8Array, size: number, carry: Uint8Array) {
  const source =
    carry.byteLength === 0
      ? bytes
      : (() => {
          const merged = new Uint8Array(carry.byteLength + bytes.byteLength);
          merged.set(carry);
          merged.set(bytes, carry.byteLength);
          return merged;
        })();
  const frames: Uint8Array[] = [];
  let offset = 0;
  while (offset + size <= source.byteLength) {
    frames.push(source.subarray(offset, offset + size));
    offset += size;
  }
  return { frames, carry: offset === 0 ? source : source.subarray(offset) };
}

export const openCloudLiveStream = Effect.fn("CloudSpeech.openLive")(function* (
  provider: CloudSpeechStreamingProvider,
  apiKey: string,
  options: SpeechTranscriptionOptions,
) {
  const unavailable = () => new CloudSpeechError({ provider, reason: "unavailable" });
  const socket = yield* Socket.makeWebSocket(liveUrl(provider, options), {
    openTimeout: "10 seconds",
    headers: { Authorization: `Bearer ${apiKey}` },
  }).pipe(Effect.mapError(unavailable));
  const writer = yield* socket.writer;
  const ready = yield* Deferred.make<void, CloudSpeechError>();
  const finished = yield* Deferred.make<string, CloudSpeechError>();
  let latest: SpeechStreamText | null = null;
  let openaiDelta = "";
  let openaiItem: string | undefined;
  const complete = (exit: Exit.Exit<string, CloudSpeechError>) =>
    Deferred.done(finished, exit).pipe(Effect.asVoid);
  const failReady = (error: CloudSpeechError) =>
    Deferred.fail(ready, error).pipe(Effect.andThen(complete(Exit.fail(error))));
  const applyEvent = (event: unknown) => {
    const message = eventErrorMessage(event);
    if (message)
      return failReady(
        new CloudSpeechError({
          provider,
          reason: /invalid.?api.?key|unauthorized|401|rejected/i.test(message)
            ? "rejected-key"
            : "unavailable",
        }),
      );
    const type = eventType(event);
    if (type === "session.created") {
      if (provider === "openai")
        return writer
          .write(JSON.stringify(openaiSessionUpdate(options)))
          .pipe(Effect.mapError(unavailable));
      if (provider === "function")
        return writer
          .write(JSON.stringify(functionSessionUpdate(options)))
          .pipe(Effect.mapError(unavailable));
    }
    if (
      (provider === "openai" || provider === "function") &&
      (type === "session.updated" || type === "transcription_session.updated")
    )
      return Deferred.succeed(ready, undefined).pipe(Effect.asVoid);
    if (provider === "openai") {
      if (type === "conversation.item.input_audio_transcription.delta") {
        openaiDelta += eventText(event, "delta") ?? "";
        latest = { committed: "", tentative: openaiDelta };
        return Effect.void;
      }
      if (type === "input_audio_buffer.committed") {
        const item = eventText(event, "item_id");
        if (item) openaiItem = item;
        return Effect.void;
      }
      if (type === "conversation.item.input_audio_transcription.completed") {
        const item = eventText(event, "item_id");
        if (openaiItem && item && item !== openaiItem) return Effect.void;
        const transcript = eventText(event, "transcript") ?? openaiDelta;
        latest = { committed: transcript, tentative: "" };
        return complete(Exit.succeed(transcript));
      }
      if (type === "conversation.item.input_audio_transcription.failed")
        return complete(Exit.fail(unavailable()));
    }
    if (provider === "xai") {
      if (type === "transcript.created")
        return Deferred.succeed(ready, undefined).pipe(Effect.asVoid);
      if (type === "transcript.partial") {
        const text = eventText(event, "text") ?? "";
        const record = isRecord(event) ? event : {};
        latest =
          record.is_final === true
            ? { committed: text, tentative: "" }
            : { committed: latest?.committed ?? "", tentative: text };
        return Effect.void;
      }
      if (type === "transcript.done")
        return complete(Exit.succeed(eventText(event, "text") ?? latest?.committed ?? ""));
    }
    if (provider === "function" && type === "transcript.text.done")
      return complete(Exit.succeed(eventText(event, "text") ?? latest?.committed ?? ""));
    return Effect.void;
  };
  yield* Effect.forkScoped(
    Effect.gen(function* () {
      const { pull } = yield* socket.reader;
      while (true) {
        const frames = yield* pull;
        for (const frame of frames) {
          if (typeof frame !== "string" && !(frame instanceof Uint8Array)) continue;
          let event: unknown;
          try {
            event = jsonFrame(frame);
          } catch {
            continue;
          }
          yield* applyEvent(event);
        }
      }
    }).pipe(
      Effect.catch(() => failReady(unavailable())),
      Effect.ignore,
    ),
  );
  yield* Deferred.await(ready).pipe(
    Effect.timeoutOrElse({
      duration: "15 seconds",
      orElse: () => Effect.fail(unavailable()),
    }),
  );
  const resampler = provider === "openai" ? new Resample16kTo24k() : undefined;
  let carry = new Uint8Array(0);
  let revision = 0;
  let fed = false;
  const sendPcm = Effect.fn("CloudSpeech.sendPcm")(function* (samples: Float32Array) {
    if (samples.length === 0) return;
    fed = true;
    if (provider === "openai") {
      const encoded = floatToInt16(samples);
      const { frames, carry: rest } = splitFrames(encoded, FRAME_BYTES_24K, carry);
      carry = rest;
      for (const frame of frames) {
        yield* writer
          .write(
            JSON.stringify({
              type: "input_audio_buffer.append",
              audio: Buffer.from(frame).toString("base64"),
            }),
          )
          .pipe(Effect.mapError(unavailable));
      }
      return;
    }
    const encoded = floatToInt16(samples);
    const { frames, carry: rest } = splitFrames(encoded, FRAME_BYTES_16K, carry);
    carry = rest;
    for (const frame of frames) yield* writer.write(frame).pipe(Effect.mapError(unavailable));
  });
  const stream = {
    feed: Effect.fn("CloudSpeech.feedLive")(function* (bytes: Uint8Array) {
      const pcm = yield* Effect.try({
        try: () => decodeSpeechPcm(bytes),
        catch: (cause) =>
          cause instanceof SpeechInvalidAudioError
            ? cause
            : new SpeechInvalidAudioError({
                byteLength: bytes.byteLength,
                message: "Invalid PCM audio.",
              }),
      });
      yield* sendPcm(resampler ? resampler.push(pcm) : pcm);
      revision += 1;
      return { revision, text: latest };
    }),
    finish: Effect.gen(function* () {
      if (resampler) yield* sendPcm(resampler.flush());
      if (carry.byteLength > 0) {
        if (provider === "openai") {
          yield* writer
            .write(
              JSON.stringify({
                type: "input_audio_buffer.append",
                audio: Buffer.from(carry).toString("base64"),
              }),
            )
            .pipe(Effect.mapError(unavailable));
        } else {
          yield* writer.write(carry).pipe(Effect.mapError(unavailable));
        }
        carry = new Uint8Array(0);
      }
      if (!fed) return "";
      yield* writer
        .write(
          JSON.stringify(
            provider === "xai" ? { type: "audio.done" } : { type: "input_audio_buffer.commit" },
          ),
        )
        .pipe(Effect.mapError(unavailable));
      return yield* Deferred.await(finished).pipe(
        Effect.timeoutOrElse({
          duration: "2 minutes",
          orElse: () => Effect.fail(unavailable()),
        }),
      );
    }),
  };
  return stream;
});
