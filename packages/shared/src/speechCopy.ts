import {
  CLOUD_SPEECH_PROVIDER_NAMES,
  isCloudSpeechStreamingProvider,
  type CloudSpeechProvider,
} from "@t3tools/contracts";
import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";

/** @public */
export function cloudSpeechDisclosure(
  provider: CloudSpeechProvider,
  environment: string,
  resolve: M = mFallback,
) {
  if (provider === "openrouter")
    return resolve(
      msg`After you stop, ${{ environment }} sends the recording to OpenRouter. OpenRouter chooses who runs your model. T3 requests zero data retention; your OpenRouter account may allow safety retention.`,
    );
  if (isCloudSpeechStreamingProvider(provider))
    return resolve(
      msg`While you speak, ${{ environment }} sends your audio and vocabulary hints, including project names, to ${{ provider: CLOUD_SPEECH_PROVIDER_NAMES[provider] }}.`,
    );
  return resolve(
    msg`After you stop, ${{ environment }} sends your recording and vocabulary hints, including project names, to ${{ provider: CLOUD_SPEECH_PROVIDER_NAMES[provider] }}.`,
  );
}
