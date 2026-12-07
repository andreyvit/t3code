const MAX_PENDING_BYTES = 16_000 * Float32Array.BYTES_PER_ELEMENT * 300;

let sink: ((pcm: Float32Array) => void) | null = null;
let pending: Float32Array[] = [];
let pendingBytes = 0;

/** Microphone frames that arrive before the transcription socket is ready. */
export function feedLivePcm(pcm: Float32Array): void {
  if (sink) {
    sink(pcm);
    return;
  }
  if (pendingBytes + pcm.byteLength > MAX_PENDING_BYTES) return;
  pending.push(pcm);
  pendingBytes += pcm.byteLength;
}

export function setLivePcmSink(next: ((pcm: Float32Array) => void) | null): void {
  sink = next;
  if (!next) {
    pending = [];
    pendingBytes = 0;
    return;
  }
  const buffered = pending;
  pending = [];
  pendingBytes = 0;
  for (const chunk of buffered) next(chunk);
}

export function concatPcm(chunks: ReadonlyArray<Float32Array>): Float32Array {
  const length = chunks.reduce((count, chunk) => count + chunk.length, 0);
  const pcm = new Float32Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    pcm.set(chunk, offset);
    offset += chunk.length;
  }
  return pcm;
}

export function int16ToFloat32(bytes: ArrayBuffer | Uint8Array): Float32Array {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (view.byteLength < 2) return new Float32Array(0);
  const samples =
    view.byteOffset % 2 === 0
      ? new Int16Array(view.buffer, view.byteOffset, Math.floor(view.byteLength / 2))
      : new Int16Array(Uint8Array.from(view).buffer);
  const pcm = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i++) pcm[i] = samples[i]! / 32768;
  return pcm;
}

export function float32ToBytes(pcm: Float32Array): Uint8Array {
  return new Uint8Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength));
}
