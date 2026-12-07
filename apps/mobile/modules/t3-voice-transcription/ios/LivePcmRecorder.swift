import AVFoundation
import ExpoModulesCore
import Foundation

private let pcmFrameEvent = "pcmFrame"
private let recordingStatusEvent = "recordingStatusUpdate"
private let sampleRate: Double = 16_000
private let channels: AVAudioChannelCount = 1
private let bytesPerSample = 2
private let maxDurationSeconds = 300.0

final class LivePcmRecorder: SharedObject {
  let id = UUID().uuidString
  private let fileURL: URL
  private var engine: AVAudioEngine?
  private var converter: AVAudioConverter?
  private var file: FileHandle?
  private var recording = false
  private var prepared = false
  private var bytes: Int64 = 0
  private var metering = -160.0
  private var inputCanceled = false
  private let fileQueue = DispatchQueue(label: "t3.voice.live-pcm")

  override init() {
    fileURL = FileManager.default.temporaryDirectory
      .appendingPathComponent("dictation-live-\(UUID().uuidString).pcm")
    super.init()
  }

  var uri: String { fileURL.absoluteString }

  func prepare() throws {
    guard !recording else { throw LivePcmException("Another voice recording is active.") }
    stopEngine()
    bytes = 0
    metering = -160.0
    inputCanceled = false
    FileManager.default.createFile(atPath: fileURL.path, contents: nil)
    file = try FileHandle(forWritingTo: fileURL)
    prepared = true
  }

  func record(forDuration seconds: Double) {
    guard prepared, !recording else { return }
    do {
      try AVAudioSession.sharedInstance().setAllowHapticsAndSystemSoundsDuringRecording(true)
      let engine = AVAudioEngine()
      let input = engine.inputNode
      let hardwareFormat = input.outputFormat(forBus: 0)
      guard
        let targetFormat = AVAudioFormat(
          commonFormat: .pcmFormatInt16,
          sampleRate: sampleRate,
          channels: channels,
          interleaved: true)
      else {
        throw LivePcmException("The microphone could not start.")
      }
      converter = hardwareFormat == targetFormat
        ? nil : AVAudioConverter(from: hardwareFormat, to: targetFormat)
      let limitBytes = Int64(min(seconds, maxDurationSeconds) * sampleRate) * Int64(bytesPerSample)
      let bufferSize = AVAudioFrameCount(sampleRate * 0.1)
      input.installTap(onBus: 0, bufferSize: bufferSize, format: hardwareFormat) {
        [weak self] buffer, _ in
        self?.handle(buffer: buffer, targetFormat: targetFormat, limitBytes: limitBytes)
      }
      try engine.start()
      self.engine = engine
      recording = true
    } catch {
      stopEngine()
      emitFinished(error: error.localizedDescription)
    }
  }

  func stop() {
    guard recording || prepared else { return }
    finish(error: nil)
  }

  func status() -> [String: Any] {
    [
      "canRecord": prepared,
      "isRecording": recording,
      "durationMillis": bytes / Int64(bytesPerSample) * 1_000 / Int64(sampleRate),
      "fileSize": bytes,
      "metering": metering,
      "mediaServicesDidReset": false,
      "url": uri,
    ]
  }

  func inputs() -> [[String: Any]] {
    AVAudioSession.sharedInstance().availableInputs?.map { port in
      ["name": port.portName, "type": port.portType.rawValue, "uid": port.uid]
    } ?? []
  }

  func setInput(_ uid: String) throws {
    guard !inputCanceled else { throw LivePcmException("Microphone selection was cancelled.") }
    let session = AVAudioSession.sharedInstance()
    if session.currentRoute.inputs.first?.uid == uid, session.preferredInput?.uid == uid { return }
    guard let match = session.availableInputs?.first(where: { $0.uid == uid }) else {
      throw LivePcmException("The preferred microphone is disconnected.")
    }
    try session.setPreferredInput(match)
  }

  func cancelInputSelection() {
    inputCanceled = true
  }

  private func handle(buffer: AVAudioPCMBuffer, targetFormat: AVAudioFormat, limitBytes: Int64) {
    guard recording else { return }
    let converted: AVAudioPCMBuffer
    if let converter {
      let frames = AVAudioFrameCount(
        Double(buffer.frameLength) * targetFormat.sampleRate / buffer.format.sampleRate
      ) + 1
      guard let output = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: frames) else {
        return
      }
      var error: NSError?
      var consumed = false
      converter.convert(to: output, error: &error) { _, status in
        if consumed {
          status.pointee = .noDataNow
          return nil
        }
        consumed = true
        status.pointee = .haveData
        return buffer
      }
      if error != nil || output.frameLength == 0 { return }
      converted = output
    } else {
      converted = buffer
    }
    guard let samples = converted.int16ChannelData else { return }
    let count = Int(converted.frameLength) * Int(converted.format.channelCount) * bytesPerSample
    let data = Data(bytes: samples[0], count: count)
    var energy = 0.0
    let sampleCount = count / bytesPerSample
    data.withUnsafeBytes { raw in
      let values = raw.bindMemory(to: Int16.self)
      for index in 0..<sampleCount {
        let sample = Double(values[index]) / 32768.0
        energy += sample * sample
      }
    }
    let rms = sampleCount == 0 ? 0 : sqrt(energy / Double(sampleCount))
    metering = rms == 0 ? -160.0 : 20 * log10(rms)
    bytes += Int64(count)
    fileQueue.async { [weak self] in
      try? self?.file?.write(contentsOf: data)
    }
    let payload: [String: Any] = [
      "data": data,
      "metering": metering,
      "durationMillis": Double(bytes / Int64(bytesPerSample)) / sampleRate * 1_000,
    ]
    DispatchQueue.main.async { [weak self] in
      self?.emit(event: pcmFrameEvent, payload: payload)
    }
    if bytes >= limitBytes {
      DispatchQueue.main.async { [weak self] in self?.finish(error: nil) }
    }
  }

  private func finish(error: String?) {
    guard recording || prepared else { return }
    recording = false
    prepared = false
    stopEngine()
    fileQueue.sync {
      try? file?.close()
      file = nil
    }
    emitFinished(error: error)
  }

  private func stopEngine() {
    engine?.inputNode.removeTap(onBus: 0)
    engine?.stop()
    engine = nil
    converter = nil
  }

  private func emitFinished(error: String?) {
    emit(
      event: recordingStatusEvent,
      payload: [
        "id": id,
        "isFinished": true,
        "hasError": error != nil,
        "error": error as Any,
        "url": uri,
      ])
  }

  override func sharedObjectDidRelease() {
    super.sharedObjectDidRelease()
    recording = false
    prepared = false
    stopEngine()
    fileQueue.sync {
      try? file?.close()
      file = nil
    }
  }
}

final class LivePcmException: GenericException<String> {
  override var reason: String { param }
}
