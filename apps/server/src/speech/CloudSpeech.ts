import {
  CLOUD_SPEECH_STREAMING_PROVIDERS,
  CloudSpeechApiKey,
  CloudSpeechError,
  CloudSpeechModel,
  CloudSpeechModelId,
  SettingsSecretValue,
  isCloudSpeechStreamingProvider,
  isSecretReference,
  type SecretReference,
  type ServerSettingsError,
  type CloudSpeechKeys,
  type CloudSpeechProvider,
  type CloudSpeechStreamingProvider,
  EnvironmentSpeechTranscriptionResult,
  type SpeechTranscriptionOptions,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { cloudSpeechLanguages, effectiveSpeechLanguage } from "@t3tools/shared/speech";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as Socket from "effect/socket/Socket";
import * as ServerSettings from "../serverSettings.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import { openCloudLiveStream } from "./cloudSpeechLive.ts";
import { applySpeechAliases, speechRecognitionWords } from "./customWords.ts";
import { removeSpeechFillerWords } from "./fillerWords.ts";
import { wave } from "./pcm.ts";
import { decodeSpeechPcm, SpeechInvalidAudioError } from "./SpeechService.ts";

const endpoints = {
  openai: { url: "https://api.openai.com/v1/audio/transcriptions", model: "gpt-transcribe" },
  xai: { url: "https://api.x.ai/v1/stt", model: "grok-voice-transcribe-2.0" },
  function: {
    url: "https://functionvoice.ai/api/v1/audio/transcriptions",
    model: "function/dictate-1.2",
  },
  aqua: { url: "https://api.aquavoice.com/v1/dictations" },
  openrouter: { url: "https://openrouter.ai/api/v1/audio/transcriptions" },
};
const OPENROUTER_CATALOG_URL =
  "https://openrouter.ai/api/v1/models?output_modalities=transcription&zdr=true";
const isApiKey = Schema.is(CloudSpeechApiKey);
const isModelId = Schema.is(CloudSpeechModelId);
const sameCredential = Schema.toEquivalence(SettingsSecretValue);
const OpenRouterCatalog = Schema.Struct({
  data: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.optionalKey(Schema.String) })),
});

function finalizeTranscript(
  provider: CloudSpeechProvider,
  text: string,
  options: SpeechTranscriptionOptions,
  language: string,
) {
  const corrected = applySpeechAliases(text, options.speechCustomWords);
  const skipFiller = provider === "function" || provider === "aqua";
  return (
    !skipFiller && options.speechRemoveFillerWords
      ? removeSpeechFillerWords(corrected, language, options.speechCorrectionWord)
      : corrected
  ).trim();
}

function audioBody(
  provider: "openai" | "xai",
  audio: ArrayBuffer,
  language: string,
  options: SpeechTranscriptionOptions,
) {
  const form = new FormData();
  form.set("model", endpoints[provider].model);
  if (language !== "auto") form.set(provider === "openai" ? "languages[]" : "language", language);
  for (const term of speechRecognitionWords(
    options.speechHints,
    options.speechCustomWords.map(({ term }) => term),
  )) {
    if (provider === "openai" && /[<>\r\n]/.test(term)) continue;
    form.append(provider === "openai" ? "keywords[]" : "keyterm", term);
  }
  if (provider === "xai") {
    if (language !== "auto") form.set("format", "true");
    form.set(
      "filler_words",
      String(!options.speechRemoveFillerWords || Boolean(options.speechCorrectionWord)),
    );
    if (!options.speechSilenceFiltering) form.set("vad_threshold", "0");
  }
  // xAI ignores options that follow the file part.
  form.set("file", new Blob([audio], { type: "audio/wav" }), "dictation.wav");
  return HttpClientRequest.bodyFormData(form);
}

function functionBody(audio: ArrayBuffer, language: string, options: SpeechTranscriptionOptions) {
  const form = new FormData();
  form.set("model", endpoints.function.model);
  if (language !== "auto") form.set("language", language);
  for (const term of speechRecognitionWords(
    options.speechHints,
    options.speechCustomWords.map(({ term }) => term),
  )) {
    form.append("keyterms[]", term);
  }
  form.set("file", new Blob([audio], { type: "audio/wav" }), "dictation.wav");
  return HttpClientRequest.bodyFormData(form);
}

function aquaBody(audio: ArrayBuffer, language: string) {
  const form = new FormData();
  // Dictation is the default. Aqua app keys can reject an explicit operation.
  if (language !== "auto") form.set("language", language);
  form.set("audio", new Blob([audio], { type: "audio/wav" }), "dictation.wav");
  return HttpClientRequest.bodyFormData(form);
}

function transcriptionBody(
  provider: CloudSpeechProvider,
  audio: ArrayBuffer,
  language: string,
  options: SpeechTranscriptionOptions,
  model?: string,
) {
  if (provider === "openrouter") return openRouterBody(model!, audio, language);
  if (provider === "aqua") return aquaBody(audio, language);
  if (provider === "function") return functionBody(audio, language, options);
  return audioBody(provider, audio, language, options);
}

function openRouterBody(model: string, audio: ArrayBuffer, language: string) {
  return HttpClientRequest.bodyJsonUnsafe({
    model,
    input_audio: { data: Buffer.from(audio).toString("base64"), format: "wav" },
    ...(language !== "auto" ? { language } : {}),
    provider: { zdr: true },
  });
}

export class CloudSpeech extends Context.Service<
  CloudSpeech,
  {
    readonly configured: Effect.Effect<CloudSpeechKeys, ServerSettingsError>;
    /** OpenRouter's public transcription catalog, cached briefly on this server. */
    readonly models: Effect.Effect<ReadonlyArray<CloudSpeechModel>, CloudSpeechError>;
    readonly setKey: (
      provider: CloudSpeechProvider,
      key: Redacted.Redacted<string> | SecretReference | null,
    ) => Effect.Effect<void, ServerSettingsError>;
    readonly transcribe: (
      provider: CloudSpeechProvider,
      pcm: Uint8Array,
      options: SpeechTranscriptionOptions,
      model?: string | undefined,
    ) => Effect.Effect<string, CloudSpeechError | SpeechInvalidAudioError | ServerSettingsError>;
    readonly startStream: (
      provider: CloudSpeechStreamingProvider,
      options: SpeechTranscriptionOptions,
    ) => Effect.Effect<
      {
        readonly feed: (
          pcm: Uint8Array,
        ) => Effect.Effect<
          { revision: number; text: { committed: string; tentative: string } | null },
          CloudSpeechError | SpeechInvalidAudioError
        >;
        readonly finish: Effect.Effect<string, CloudSpeechError | SpeechInvalidAudioError>;
      },
      CloudSpeechError | SpeechInvalidAudioError | ServerSettingsError,
      Scope.Scope
    >;
  }
>()("t3/speech/CloudSpeech") {}

export const layer = Layer.effect(
  CloudSpeech,
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const resolver = yield* SecretResolver.SecretResolver;
    const http = yield* HttpClient.HttpClient;
    const webSocketConstructor = yield* Socket.WebSocketConstructor;
    const credentials = settings.getSettings.pipe(
      Effect.map((value) => value.cloudSpeechCredentials),
    );
    const configured = credentials.pipe(
      Effect.map(({ openai, xai, openrouter, function: functionKey, aqua }) => ({
        openai: Boolean(openai),
        xai: Boolean(xai),
        openrouter: Boolean(openrouter),
        function: Boolean(functionKey),
        aqua: Boolean(aqua),
        streaming: [...CLOUD_SPEECH_STREAMING_PROVIDERS],
      })),
    );
    const execute = (request: HttpClientRequest.HttpClientRequest) =>
      http
        .execute(request)
        .pipe(
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
          Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        );
    const fetchCatalog = Effect.fn("CloudSpeech.catalog")(function* () {
      const unavailable = () =>
        new CloudSpeechError({ provider: "openrouter", reason: "unavailable" });
      const response = yield* execute(HttpClientRequest.get(OPENROUTER_CATALOG_URL)).pipe(
        Effect.mapError(unavailable),
      );
      if (response.status < 200 || response.status >= 300) return yield* unavailable();
      const { data } = yield* HttpClientResponse.schemaBodyJson(OpenRouterCatalog)(response).pipe(
        Effect.mapError(unavailable),
      );
      return data.flatMap(({ id, name }) =>
        isModelId(id) ? [{ id, name: name?.trim() || id }] : [],
      );
    });
    // The catalog is public, so the cache holds no credential or consent state.
    const models = yield* Effect.cachedWithTTL(
      fetchCatalog().pipe(
        Effect.timeoutOrElse({
          duration: "10 seconds",
          orElse: () =>
            Effect.fail(new CloudSpeechError({ provider: "openrouter", reason: "unavailable" })),
        }),
      ),
      (exit) => (Exit.isSuccess(exit) ? "10 minutes" : 0),
    );
    const setKey = Effect.fn("CloudSpeech.setKey")(function* (
      provider: CloudSpeechProvider,
      key: Redacted.Redacted<string> | SecretReference | null,
    ) {
      yield* settings.updateSettings({
        cloudSpeechCredentials: {
          [provider]: Redacted.isRedacted(key) ? Redacted.value(key) : (key ?? ""),
        },
      });
    });
    const transcribe = Effect.fn("CloudSpeech.transcribe")(
      function* (
        provider: CloudSpeechProvider,
        pcm: Uint8Array,
        options: SpeechTranscriptionOptions,
        model?: string,
      ) {
        const source = (yield* credentials)[provider];
        if (!source) return yield* new CloudSpeechError({ provider, reason: "missing-key" });
        if (provider === "openrouter" && (!model || !isModelId(model)))
          return yield* new CloudSpeechError({ provider, reason: "model-unavailable" });
        const samples = yield* Effect.try({
          try: () => decodeSpeechPcm(pcm),
          catch: () =>
            new SpeechInvalidAudioError({
              byteLength: pcm.byteLength,
              message: "Invalid PCM audio.",
            }),
        });
        const language = effectiveSpeechLanguage(cloudSpeechLanguages, options.speechLanguage);
        if (provider === "openrouter" && !(yield* models).some((entry) => entry.id === model))
          return yield* new CloudSpeechError({ provider, reason: "model-unavailable" });
        // A vault that locked since the last recording must not authorize a new upload.
        if (isSecretReference(source)) yield* resolver.invalidate([source]);
        const unreadable = () => new CloudSpeechError({ provider, reason: "unreadable-key" });
        const key = yield* requireSettingsSecret(resolver, source).pipe(
          Effect.mapError(unreadable),
        );
        if (!isApiKey(key)) return yield* unreadable();
        const audio = wave(samples);
        const request = HttpClientRequest.post(endpoints[provider].url).pipe(
          HttpClientRequest.bearerToken(Redacted.make(key)),
          transcriptionBody(provider, audio, language, options, model),
        );
        const unavailable = () => new CloudSpeechError({ provider, reason: "unavailable" });
        // A catalog fetch or vault lookup may have outlived the credential it started with.
        const current = (yield* credentials)[provider];
        if (!current || !sameCredential(source, current))
          return yield* new CloudSpeechError({
            provider,
            reason: current ? "key-changed" : "missing-key",
          });
        const response = yield* execute(request).pipe(Effect.mapError(unavailable));
        if (response.status < 200 || response.status >= 300)
          return yield* new CloudSpeechError({
            provider,
            reason:
              response.status === 429
                ? "rate-limit"
                : [401, 402, 403].includes(response.status)
                  ? "rejected-key"
                  : response.status === 404 && provider === "openrouter"
                    ? "model-unavailable"
                    : "unavailable",
          });
        const { text } = yield* HttpClientResponse.schemaBodyJson(
          EnvironmentSpeechTranscriptionResult,
        )(response).pipe(Effect.mapError(unavailable));
        return finalizeTranscript(provider, text, options, language);
      },
      (effect, provider) =>
        effect.pipe(
          Effect.timeoutOrElse({
            duration: provider === "aqua" ? "4 minutes" : "2 minutes",
            orElse: () => Effect.fail(new CloudSpeechError({ provider, reason: "unavailable" })),
          }),
        ),
    );
    const resolveKey = Effect.fn("CloudSpeech.resolveKey")(function* (
      provider: CloudSpeechProvider,
    ) {
      const source = (yield* credentials)[provider];
      if (!source) return yield* new CloudSpeechError({ provider, reason: "missing-key" });
      if (isSecretReference(source)) yield* resolver.invalidate([source]);
      const unreadable = () => new CloudSpeechError({ provider, reason: "unreadable-key" });
      const key = yield* requireSettingsSecret(resolver, source).pipe(Effect.mapError(unreadable));
      if (!isApiKey(key)) return yield* unreadable();
      const current = (yield* credentials)[provider];
      if (!current || !sameCredential(source, current))
        return yield* new CloudSpeechError({
          provider,
          reason: current ? "key-changed" : "missing-key",
        });
      return key;
    });
    const openStream = Effect.fn("CloudSpeech.openStream")(function* (
      provider: CloudSpeechStreamingProvider,
      options: SpeechTranscriptionOptions,
    ) {
      const key = yield* resolveKey(provider);
      const language = effectiveSpeechLanguage(cloudSpeechLanguages, options.speechLanguage);
      const live = yield* openCloudLiveStream(provider, key, options).pipe(
        Effect.provideService(Socket.WebSocketConstructor, webSocketConstructor),
      );
      return {
        feed: live.feed,
        finish: live.finish.pipe(
          Effect.map((text) => finalizeTranscript(provider, text, options, language)),
        ),
      };
    });
    const startStream: CloudSpeech["Service"]["startStream"] = Effect.fn("CloudSpeech.startStream")(
      function* (provider, options) {
        if (!isCloudSpeechStreamingProvider(provider))
          return yield* new CloudSpeechError({ provider, reason: "unavailable" });
        const session = yield* Scope.fork(yield* Effect.scope);
        return yield* openStream(provider, options).pipe(
          Scope.provide(session),
          Effect.onError((cause) => Scope.close(session, Exit.failCause(cause))),
        );
      },
    );
    return CloudSpeech.of({ configured, models, setKey, transcribe, startStream });
  }),
);
