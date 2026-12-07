import { msg } from "gt-react-native";

import { m } from "../../i18n/messages";
import {
  VoiceTranscriptionError,
  VOICE_RECORDING_LIMIT_SECONDS,
  throwIfVoiceTranscriptionAborted,
  type VoiceStreamingSession,
  type VoiceTranscriber,
} from "@t3tools/client-runtime/voice-input";

import { concatPcm, float32ToBytes, setLivePcmSink } from "./livePcm";

const pcmBytesPerSecond = 16_000 * 2;
const maxPcmBytes = pcmBytesPerSecond * VOICE_RECORDING_LIMIT_SECONDS;

export type LiveSpeechStream = {
  readonly feed: (pcm: Float32Array) => void;
  readonly finish: () => Promise<string>;
};

export function createEnvironmentTranscriber(input: {
  readonly canSend: () => boolean;
  readonly prepare: (signal: AbortSignal) => Promise<string>;
  readonly decode: (uri: string) => Promise<Uint8Array>;
  readonly upload: (pcm: Uint8Array, signal: AbortSignal) => Promise<string>;
  readonly connectStream?: (signal: AbortSignal) => Promise<LiveSpeechStream | null>;
}): VoiceTranscriber {
  function check(signal: AbortSignal) {
    throwIfVoiceTranscriptionAborted(signal);
    if (!input.canSend()) {
      throw new VoiceTranscriptionError({
        code: "cancelled",
        message: m(msg("Your transcription choice changed.")),
      });
    }
  }
  return {
    async prepare({ signal }) {
      check(signal);
      let locale = "auto";
      const ready = input.prepare(signal).then((resolved) => {
        check(signal);
        locale = resolved;
      });
      void ready.catch(() => {});
      const captured: Float32Array[] = [];
      let streaming: VoiceStreamingSession | undefined;
      return {
        get locale() {
          return locale;
        },
        get streaming() {
          return streaming;
        },
        async start(_uri, { signal: startSignal }) {
          await ready;
          check(startSignal);
          captured.length = 0;
          streaming = undefined;
          let live: LiveSpeechStream | null = null;
          try {
            live = (await input.connectStream?.(startSignal)) ?? null;
          } catch {
            if (startSignal.aborted) setLivePcmSink(null);
            check(startSignal);
          }
          check(startSignal);
          const session = live;
          const feed = (pcm: Float32Array) => {
            captured.push(pcm);
            session?.feed(pcm);
          };
          setLivePcmSink(feed);
          const detach = () => setLivePcmSink(null);
          startSignal.addEventListener("abort", detach, { once: true });
          if (session) {
            streaming = {
              finish: async ({ signal: finishSignal }) => {
                detach();
                check(finishSignal);
                try {
                  return await session.finish();
                } catch {
                  check(finishSignal);
                  return uploadCaptured(captured, input.upload, finishSignal);
                }
              },
            };
          }
          return null;
        },
        async transcribe(uri, { signal: transcribeSignal }) {
          await ready;
          check(transcribeSignal);
          setLivePcmSink(null);
          if (captured.length) {
            return uploadCaptured(captured, input.upload, transcribeSignal);
          }
          const decoded = await input.decode(uri);
          check(transcribeSignal);
          if (
            !decoded.length ||
            decoded.length % 2 ||
            decoded.length > maxPcmBytes + pcmBytesPerSecond
          ) {
            throw new VoiceTranscriptionError({
              code: "transcription-failed",
              message: m(msg("This recording couldn’t be read. Try recording again.")),
            });
          }
          // A timed native stop can include a final encoder packet beyond the recording limit.
          const bytes = decoded.subarray(0, maxPcmBytes);
          const samples =
            bytes.byteOffset % 2 === 0
              ? new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 2)
              : new Int16Array(Uint8Array.from(bytes).buffer);
          const pcm = new Float32Array(samples.length);
          for (let i = 0; i < samples.length; i++) pcm[i] = samples[i]! / 32768;
          const text = await input.upload(new Uint8Array(pcm.buffer), transcribeSignal);
          check(transcribeSignal);
          return text;
        },
      };
    },
  };
}

async function uploadCaptured(
  captured: ReadonlyArray<Float32Array>,
  upload: (pcm: Uint8Array, signal: AbortSignal) => Promise<string>,
  signal: AbortSignal,
): Promise<string> {
  const pcm = concatPcm(captured);
  if (!pcm.length) {
    throw new VoiceTranscriptionError({
      code: "transcription-failed",
      message: m(msg("This recording couldn’t be read. Try recording again.")),
    });
  }
  const text = await upload(float32ToBytes(pcm), signal);
  throwIfVoiceTranscriptionAborted(signal);
  return text;
}
