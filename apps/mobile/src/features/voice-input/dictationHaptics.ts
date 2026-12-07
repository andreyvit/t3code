import * as Haptics from "expo-haptics";
import type { VoiceInputPhase } from "@t3tools/client-runtime/voice-input";

function run(task: () => Promise<unknown>): void {
  void task().catch(() => {});
}

/** Soft at mic-live and stop, light when text commits, warning on error. Cancel is silent. */
export function playDictationHaptic(previous: VoiceInputPhase, next: VoiceInputPhase): void {
  if (next === "recording" && previous !== "recording") {
    run(() => Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Soft));
    return;
  }
  if (previous === "recording" && next === "transcribing") {
    run(() => Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Soft));
    return;
  }
  if (previous === "recording" && next === "error") {
    run(() => Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning));
    return;
  }
  if ((previous === "transcribing" || previous === "post-processing") && next === "idle") {
    run(() => Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light));
    return;
  }
  if ((previous === "transcribing" || previous === "post-processing") && next === "error") {
    run(() => Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning));
  }
}
