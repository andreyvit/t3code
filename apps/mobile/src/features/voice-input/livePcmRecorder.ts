import type { RecorderState, RecordingStatus } from "expo-audio";
import { requireOptionalNativeModule } from "expo";

import type { NativeVoiceRecorder } from "./lazyVoiceRecorder";
import { feedLivePcm, int16ToFloat32 } from "./livePcm";

type PcmFrame = {
  readonly data?: ArrayBuffer | Uint8Array;
  readonly metering?: number;
  readonly durationMillis?: number;
};

type NativeLivePcmRecorder = NativeVoiceRecorder<RecordingStatus, RecorderState> & {
  addListener(eventName: "pcmFrame", listener: (frame: PcmFrame) => void): { remove(): void };
};

export function wrapLivePcmRecorder(
  recorder: NativeLivePcmRecorder | undefined,
): NativeVoiceRecorder<RecordingStatus, RecorderState> | null {
  if (!recorder) return null;
  const pcm = recorder.addListener("pcmFrame", (frame) => {
    if (!frame.data) return;
    feedLivePcm(int16ToFloat32(frame.data));
  });
  const release = recorder.release.bind(recorder);
  recorder.release = () => {
    pcm.remove();
    release();
  };
  return recorder;
}

type LivePcmNativeModule = {
  readonly LivePcmRecorder?: new () => NativeLivePcmRecorder;
  readonly allowHapticsDuringRecording?: () => void;
};

export function createLivePcmRecorder(): NativeVoiceRecorder<
  RecordingStatus,
  RecorderState
> | null {
  const native = requireOptionalNativeModule<LivePcmNativeModule>("T3VoiceTranscription");
  return native?.LivePcmRecorder ? wrapLivePcmRecorder(new native.LivePcmRecorder()) : null;
}

/** iOS otherwise swallows haptics for the whole time the mic is recording. */
export function allowHapticsDuringRecording(): void {
  try {
    requireOptionalNativeModule<LivePcmNativeModule>(
      "T3VoiceTranscription",
    )?.allowHapticsDuringRecording?.();
  } catch {
    // The session is not recording yet, or this OS refuses the flag.
  }
}
