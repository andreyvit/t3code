/** 16-bit little-endian PCM helpers. Cloud live sockets want int16; capture is Float32 at 16 kHz. */

export function floatToInt16(samples: Float32Array): Uint8Array {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let index = 0; index < samples.length; index++) {
    const sample = samples[index]!;
    view.setInt16(index * 2, Math.round(sample * (sample < 0 ? 32768 : 32767)), true);
  }
  return bytes;
}

export function wave(samples: Float32Array) {
  const pcm = floatToInt16(samples);
  const buffer = new ArrayBuffer(44 + pcm.byteLength);
  const view = new DataView(buffer);
  const tag = (at: number, value: string) =>
    new Uint8Array(buffer, at, 4).set(new TextEncoder().encode(value));
  tag(0, "RIFF");
  view.setUint32(4, buffer.byteLength - 8, true);
  tag(8, "WAVE");
  tag(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16_000, true);
  view.setUint32(28, 32_000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  tag(36, "data");
  view.setUint32(40, pcm.byteLength, true);
  new Uint8Array(buffer, 44).set(pcm);
  return buffer;
}

/** Linear resample 16 kHz → 24 kHz across chunk boundaries (OpenAI Realtime PCM). */
export class Resample16kTo24k {
  private hold: Float32Array = new Float32Array(0);
  private phase = 0;

  push(chunk: Float32Array): Float32Array {
    const input =
      this.hold.length === 0
        ? chunk
        : (() => {
            const merged = new Float32Array(this.hold.length + chunk.length);
            merged.set(this.hold);
            merged.set(chunk, this.hold.length);
            return merged;
          })();
    const step = 16_000 / 24_000;
    const samples: number[] = [];
    while (this.phase <= input.length - 1) {
      const index = Math.floor(this.phase);
      const fraction = this.phase - index;
      if (fraction === 0) {
        samples.push(input[index]!);
      } else if (index + 1 >= input.length) {
        break;
      } else {
        const first = input[index]!;
        samples.push(first + (input[index + 1]! - first) * fraction);
      }
      this.phase += step;
    }
    const consumed = Math.min(Math.floor(this.phase), input.length);
    this.hold = consumed >= input.length ? new Float32Array(0) : input.subarray(consumed);
    this.phase -= consumed;
    return new Float32Array(samples);
  }

  flush(): Float32Array {
    if (this.hold.length === 0) return new Float32Array(0);
    const last = this.hold[this.hold.length - 1]!;
    this.hold = new Float32Array(0);
    this.phase = 0;
    return new Float32Array([last]);
  }
}
