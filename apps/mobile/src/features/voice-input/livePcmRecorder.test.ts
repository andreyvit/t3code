import { afterEach, expect, it, vi } from "vite-plus/test";

vi.mock("expo", () => ({
  requireOptionalNativeModule: () => null,
}));

import { setLivePcmSink } from "./livePcm";
import { wrapLivePcmRecorder } from "./livePcmRecorder";

afterEach(() => setLivePcmSink(null));

it("forwards native PCM frames and removes the listener on release", () => {
  const listeners = new Set<(frame: { data: Uint8Array }) => void>();
  const release = vi.fn();
  const recorder = wrapLivePcmRecorder({
    uri: "file:///live.pcm",
    prepareToRecordAsync: async () => {},
    record: () => {},
    stop: async () => {},
    getStatus: () => ({
      canRecord: true,
      isRecording: true,
      durationMillis: 0,
      mediaServicesDidReset: false,
      url: "file:///live.pcm",
      fileSize: 0,
    }),
    addListener: (event, listener) => {
      if (event === "pcmFrame") listeners.add(listener as (frame: { data: Uint8Array }) => void);
      return { remove: () => listeners.delete(listener as (frame: { data: Uint8Array }) => void) };
    },
    getAvailableInputs: () => [],
    setInput: () => {},
    release,
  });
  const received: number[][] = [];
  setLivePcmSink((pcm) => received.push(Array.from(pcm)));
  listeners.forEach((listener) => listener({ data: new Uint8Array([0, 64]) }));
  expect(received).toEqual([[0.5]]);
  recorder!.release();
  expect(release).toHaveBeenCalledOnce();
  expect(listeners.size).toBe(0);
});
