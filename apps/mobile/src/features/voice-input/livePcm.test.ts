import { afterEach, expect, it } from "vite-plus/test";
import { concatPcm, feedLivePcm, float32ToBytes, int16ToFloat32, setLivePcmSink } from "./livePcm";

afterEach(() => setLivePcmSink(null));

it("holds microphone frames until the transcription socket is ready", () => {
  const received: number[][] = [];
  feedLivePcm(new Float32Array([0.25, 0.5]));
  setLivePcmSink((pcm) => received.push(Array.from(pcm)));
  feedLivePcm(new Float32Array([0.75]));
  expect(received).toEqual([[0.25, 0.5], [0.75]]);
});

it("converts packed int16 samples and concatenates captured frames", () => {
  const bytes = new Uint8Array([0, 128, 0, 64]);
  expect(Array.from(int16ToFloat32(bytes))).toEqual([-1, 0.5]);
  const joined = concatPcm([new Float32Array([-1]), new Float32Array([0.5])]);
  expect(Array.from(new Float32Array(float32ToBytes(joined).buffer))).toEqual([-1, 0.5]);
});
