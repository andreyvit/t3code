import { afterEach, expect, it, vi } from "vite-plus/test";
import { createEnvironmentTranscriber } from "./environmentTranscriber";
import { feedLivePcm, setLivePcmSink } from "./livePcm";

afterEach(() => setLivePcmSink(null));

it("never uploads a recording whose grant changed while the phone decoded it", async () => {
  let grant = 1;
  const decoding = Promise.withResolvers<void>();
  const decoded = Promise.withResolvers<Uint8Array>();
  const upload = vi.fn(async () => "hello");
  const transcriber = createEnvironmentTranscriber({
    canSend: () => grant === 1,
    prepare: async () => "en",
    decode: () => {
      decoding.resolve();
      return decoded.promise;
    },
    upload,
  });
  const options = { signal: new AbortController().signal };
  const recording = await transcriber.prepare(options);
  const transcription = recording.transcribe("file:///draft.m4a", options);
  await decoding.promise;
  grant++;
  decoded.resolve(new Uint8Array([0, 128, 0, 64]));
  await expect(transcription).rejects.toMatchObject({ code: "cancelled" });
  expect(upload).not.toHaveBeenCalled();
});

it("uploads normalized mono samples only after the recording is finished", async () => {
  const upload = vi.fn(async (bytes: Uint8Array) => {
    expect(Array.from(new Float32Array(Uint8Array.from(bytes).buffer))).toEqual([-1, 0.5]);
    return "hello";
  });
  const ready = Promise.withResolvers<string>();
  const transcriber = createEnvironmentTranscriber({
    canSend: () => true,
    prepare: () => ready.promise,
    decode: async () => new Uint8Array([255, 0, 128, 0, 64, 255]).subarray(1, 5),
    upload,
  });
  const options = { signal: new AbortController().signal };
  const recording = await transcriber.prepare(options);
  const starting = recording.start?.("file:///draft.m4a", options);
  expect(upload).not.toHaveBeenCalled();
  ready.resolve("en");
  await starting;
  expect(recording.locale).toBe("en");
  expect(upload).not.toHaveBeenCalled();
  await expect(recording.transcribe("file:///draft.m4a", options)).resolves.toBe("hello");
});

it("streams live PCM during capture and skips the batch upload when finish succeeds", async () => {
  const fed: number[][] = [];
  const upload = vi.fn(async () => "uploaded");
  const transcriber = createEnvironmentTranscriber({
    canSend: () => true,
    prepare: async () => "en",
    decode: async () => new Uint8Array([0, 0]),
    upload,
    connectStream: async () => ({
      feed: (pcm) => fed.push(Array.from(pcm)),
      finish: async () => "streamed",
    }),
  });
  const options = { signal: new AbortController().signal };
  const recording = await transcriber.prepare(options);
  const starting = recording.start!("file:///draft.pcm", options);
  feedLivePcm(new Float32Array([0.5, -0.25]));
  await starting;
  expect(fed).toEqual([[0.5, -0.25]]);
  await expect(recording.streaming!.finish(options)).resolves.toBe("streamed");
  expect(upload).not.toHaveBeenCalled();
});

it("uploads captured PCM when the live socket fails after audio was already sent", async () => {
  const upload = vi.fn(async (bytes: Uint8Array) => {
    expect(Array.from(new Float32Array(bytes.buffer))).toEqual([0.5]);
    return "recovered";
  });
  const transcriber = createEnvironmentTranscriber({
    canSend: () => true,
    prepare: async () => "en",
    decode: async () => {
      throw new Error("should not decode");
    },
    upload,
    connectStream: async () => ({
      feed: () => {},
      finish: async () => {
        throw new Error("socket closed");
      },
    }),
  });
  const options = { signal: new AbortController().signal };
  const recording = await transcriber.prepare(options);
  await recording.start!("file:///draft.pcm", options);
  feedLivePcm(new Float32Array([0.5]));
  await expect(recording.streaming!.finish(options)).resolves.toBe("recovered");
  expect(upload).toHaveBeenCalledOnce();
});

it("falls back to captured PCM when opening the live socket fails", async () => {
  const upload = vi.fn(async () => "batch");
  const transcriber = createEnvironmentTranscriber({
    canSend: () => true,
    prepare: async () => "en",
    decode: async () => {
      throw new Error("should not decode");
    },
    upload,
    connectStream: async () => {
      throw new Error("ticket failed");
    },
  });
  const options = { signal: new AbortController().signal };
  const recording = await transcriber.prepare(options);
  const starting = recording.start!("file:///draft.pcm", options);
  feedLivePcm(new Float32Array([0.25]));
  await starting;
  expect(recording.streaming).toBeUndefined();
  await expect(recording.transcribe("file:///draft.pcm", options)).resolves.toBe("batch");
});
