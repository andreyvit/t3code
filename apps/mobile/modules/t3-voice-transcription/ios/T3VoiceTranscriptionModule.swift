import AudioToolbox
import AVFoundation
import ExpoModulesCore
import Foundation

public class T3VoiceTranscriptionModule: Module {
  public func definition() -> ModuleDefinition {
    Name("T3VoiceTranscription")

    Function("allowHapticsDuringRecording") {
      try AVAudioSession.sharedInstance().setAllowHapticsAndSystemSoundsDuringRecording(true)
    }

    Class(LivePcmRecorder.self) {
      Constructor { LivePcmRecorder() }
      Property("uri") { $0.uri }
      AsyncFunction("prepareToRecordAsync") { (recorder: LivePcmRecorder) in
        try recorder.prepare()
      }
      Function("record") { (recorder: LivePcmRecorder, options: [String: Double]) in
        recorder.record(forDuration: options["forDuration"] ?? 300)
      }
      AsyncFunction("stop") { (recorder: LivePcmRecorder) in
        recorder.stop()
      }
      Function("getStatus") { (recorder: LivePcmRecorder) in
        recorder.status()
      }
      Function("getAvailableInputs") { (recorder: LivePcmRecorder) in
        recorder.inputs()
      }
      AsyncFunction("setInput") { (recorder: LivePcmRecorder, uid: String) in
        try recorder.setInput(uid)
      }
      Function("cancelInputSelection") { (recorder: LivePcmRecorder) in
        recorder.cancelInputSelection()
      }
    }

    Function("isAppleSpeechAvailable") {
      if #available(iOS 26, *) { return AppleSpeechEngine.isAvailable }
      return false
    }

    AsyncFunction("prepareAppleSpeech") { (locale: String) async throws -> String? in
      guard #available(iOS 26, *) else { throw CocoaError(.featureUnsupported) }
      do {
        return try await AppleSpeechEngine.prepare(locale)
      } catch AppleSpeechEngine.Failure.unsupportedLocale {
        return nil
      }
    }

    AsyncFunction("transcribeWithAppleSpeech") { (uri: URL, locale: String) async throws -> String in
      guard #available(iOS 26, *) else { throw CocoaError(.featureUnsupported) }
      return try await AppleSpeechEngine.transcribe(locale, file: uri)
    }

    AsyncFunction("decodeRecording") { (uri: URL) throws -> Data in
      guard uri.isFileURL else { throw CocoaError(.fileReadUnsupportedScheme) }
      if uri.pathExtension.lowercased() == "pcm" {
        let pcm = try Data(contentsOf: uri)
        guard !pcm.isEmpty, pcm.count % 2 == 0, pcm.count <= 16_000 * 2 * 301 else {
          throw CocoaError(.fileReadCorruptFile)
        }
        return pcm
      }
      var opened: ExtAudioFileRef?
      try check(ExtAudioFileOpenURL(uri as CFURL, &opened))
      guard let file = opened else { throw CocoaError(.fileReadCorruptFile) }
      defer { ExtAudioFileDispose(file) }
      var format = AudioStreamBasicDescription(
        mSampleRate: 16_000, mFormatID: kAudioFormatLinearPCM,
        mFormatFlags: kAudioFormatFlagIsSignedInteger | kAudioFormatFlagIsPacked,
        mBytesPerPacket: 2, mFramesPerPacket: 1, mBytesPerFrame: 2,
        mChannelsPerFrame: 1, mBitsPerChannel: 16, mReserved: 0)
      let formatSize = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
      try check(ExtAudioFileSetProperty(file, kExtAudioFileProperty_ClientDataFormat, formatSize, &format))
      var pcm = Data()
      var chunk = [Int16](repeating: 0, count: 8192)
      try chunk.withUnsafeMutableBytes { bytes in
        while true {
          var frames = UInt32(bytes.count / 2)
          var buffers = AudioBufferList(mNumberBuffers: 1, mBuffers: AudioBuffer(
            mNumberChannels: 1, mDataByteSize: UInt32(bytes.count), mData: bytes.baseAddress))
          try check(ExtAudioFileRead(file, &frames, &buffers))
          if frames == 0 { break }
          let count = Int(frames) * 2
          guard pcm.count + count <= 16_000 * 2 * 301 else { throw CocoaError(.fileReadTooLarge) }
          pcm.append(contentsOf: bytes.prefix(count))
        }
      }
      guard !pcm.isEmpty else { throw CocoaError(.fileReadCorruptFile) }
      return pcm
    }
  }
}

private func check(_ status: OSStatus) throws {
  guard status == noErr else { throw NSError(domain: NSOSStatusErrorDomain, code: Int(status)) }
}
