import { beforeEach, expect, it, vi } from "vite-plus/test";

const haptics = vi.hoisted(() => ({
  impactAsync: vi.fn(async () => {}),
  notificationAsync: vi.fn(async () => {}),
}));

vi.mock("expo-haptics", () => ({
  ImpactFeedbackStyle: { Soft: "soft", Light: "light" },
  NotificationFeedbackType: { Warning: "warning" },
  impactAsync: haptics.impactAsync,
  notificationAsync: haptics.notificationAsync,
}));

import { playDictationHaptic } from "./dictationHaptics";

beforeEach(() => vi.clearAllMocks());

it("taps softly when the mic goes live and again when recording stops for transcription", () => {
  playDictationHaptic("preparing", "recording");
  playDictationHaptic("recording", "transcribing");
  expect(haptics.impactAsync.mock.calls).toEqual([["soft"], ["soft"]]);
});

it("uses a light tap when text commits and a warning buzz on failure", () => {
  playDictationHaptic("transcribing", "idle");
  playDictationHaptic("recording", "error");
  playDictationHaptic("post-processing", "error");
  expect(haptics.impactAsync).toHaveBeenCalledWith("light");
  expect(haptics.notificationAsync.mock.calls).toEqual([["warning"], ["warning"]]);
});

it("stays silent when dictation is cancelled", () => {
  playDictationHaptic("recording", "idle");
  playDictationHaptic("preparing", "idle");
  expect(haptics.impactAsync).not.toHaveBeenCalled();
  expect(haptics.notificationAsync).not.toHaveBeenCalled();
});
