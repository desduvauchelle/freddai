import AVFoundation
import AVKit
import PhotosUI
import ReplayKit
import UIKit
import UniformTypeIdentifiers

/// A finished, compressed show-and-tell video in `<cache>/freddai-showandtell`.
struct ShowAndTellVideoResult: Encodable {
  let path: String
  let name: String
  let mime: String
  let bytes: Int
  let durationS: Double
  var warning: String?
}

struct ShowAndTellPickResult: Encodable {
  let picked: Bool
  var video: ShowAndTellVideoResult?
}

struct ShowAndTellAvailability: Encodable { let available: Bool }

struct ShowAndTellStatePayload: Encodable {
  let state: String
  let elapsedS: Int
}

struct StartShowAndTellArgs: Decodable { var microphone: Bool? }

struct ShowAndTellError: LocalizedError {
  let message: String
  init(_ message: String) { self.message = message; NSLog("showandtell.recorder_error %@", message) }
  var errorDescription: String? { message }
}

/// In-app ReplayKit recording (captures only Freddai itself, an iOS limitation) and Photos video picking.
/// Both paths end in `ShowAndTellExporter`, which compresses to 720p MP4 in the cache dir.
/// All public methods must be called on the main queue; completions are delivered on the main queue.
final class ShowAndTellRecorder: NSObject, PHPickerViewControllerDelegate {
  static let maxDurationS: Double = 600
  /// ReplayKit stops a hair after the 600 s timer; allow a little slack so the auto-stopped file is not rejected.
  static let recordingSlackS: Double = 15

  var emit: ((ShowAndTellStatePayload) -> Void)?
  var presenter: (() -> UIViewController?)?

  private enum Phase { case idle, starting, recording, finishing }
  private var phase = Phase.idle
  private var stopButton: UIButton?
  private var narrated = false

  private func installStopButton() {
    guard let window = Self.mainWindow(presenter: presenter?()) else { return }
    let button = UIButton(type: .system)
    var config = UIButton.Configuration.filled()
    config.baseBackgroundColor = .systemRed
    config.cornerStyle = .capsule
    config.title = "■ Stop"
    button.configuration = config
    button.accessibilityLabel = "Stop Show and tell"
    button.addAction(UIAction { [weak self] _ in self?.finish(discard: false) }, for: .touchUpInside)
    button.translatesAutoresizingMaskIntoConstraints = false
    window.addSubview(button)
    NSLayoutConstraint.activate([
      button.trailingAnchor.constraint(equalTo: window.safeAreaLayoutGuide.trailingAnchor, constant: -12),
      button.topAnchor.constraint(equalTo: window.safeAreaLayoutGuide.topAnchor, constant: 4),
      button.heightAnchor.constraint(greaterThanOrEqualToConstant: 44)
    ])
    stopButton = button
  }

  func preview(_ path: String) throws {
    guard case .success(let video) = finishResult, video.path == path,
          FileManager.default.fileExists(atPath: path),
          let controller = TopPresenter.topMost(from: presenter?()) else {
      throw ShowAndTellError("Cannot open the recording preview. Close any open sheet and try again.")
    }
    let player = AVPlayerViewController()
    player.player = AVPlayer(url: URL(fileURLWithPath: path))
    controller.present(player, animated: true) { player.player?.play() }
  }

  private var startedAt: Date?
  private var timer: Timer?
  private var rawURL: URL?
  private var finishResult: Result<ShowAndTellVideoResult, ShowAndTellError>?
  private var finishWaiters: [(Result<ShowAndTellVideoResult, ShowAndTellError>) -> Void] = []
  private var pickCompletion: ((Result<ShowAndTellVideoResult?, ShowAndTellError>) -> Void)?

  static var available: Bool { RPScreenRecorder.shared().isAvailable }

  private var elapsed: Int { Int(Date().timeIntervalSince(startedAt ?? Date())) }

  // MARK: Recording

  func start(microphone: Bool, completion: @escaping (ShowAndTellError?) -> Void) {
    guard phase == .idle else { completion(ShowAndTellError("A screen recording is already in progress")); return }
    let recorder = RPScreenRecorder.shared()
    guard recorder.isAvailable else { completion(ShowAndTellError("Screen recording isn't available on this device")); return }
    guard !recorder.isRecording else { completion(ShowAndTellError("A screen recording is already in progress")); return }
    if microphone && AVCaptureDevice.authorizationStatus(for: .audio) != .authorized {
      AVCaptureDevice.requestAccess(for: .audio) { granted in
        DispatchQueue.main.async {
          guard granted else {
            completion(ShowAndTellError("Microphone access denied. Allow it in Settings → Freddai or turn off Record my voice."))
            return
          }
          self.start(microphone: true, completion: completion)
        }
      }
      return
    }
    narrated = microphone
    phase = .starting
    finishResult = nil
    recorder.isMicrophoneEnabled = microphone
    recorder.startRecording { [weak self] error in
      DispatchQueue.main.async {
        guard let self else { return }
        if let error {
          self.phase = .idle
          completion(Self.mapStartError(error))
          return
        }
        self.phase = .recording
        self.startedAt = Date()
        self.installStopButton()
        TouchIndicatorOverlay.shared.start(in: Self.mainWindow(presenter: self.presenter?()))
        self.emit?(ShowAndTellStatePayload(state: "recording", elapsedS: 0))
        let timer = Timer(timeInterval: 1, repeats: true) { [weak self] _ in self?.tick() }
        RunLoop.main.add(timer, forMode: .common)
        self.timer = timer
        completion(nil)
      }
    }
  }

  /// The app's main UIWindow (the only one in-app ReplayKit captures).
  private static func mainWindow(presenter: UIViewController?) -> UIWindow? {
    if let window = presenter?.view.window { return window }
    let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
    let active = scenes.first { $0.activationState == .foregroundActive } ?? scenes.first
    return active?.windows.first { $0.isKeyWindow } ?? active?.windows.first
  }

  private static func mapStartError(_ error: Error) -> ShowAndTellError {
    let ns = error as NSError
    if ns.domain == RPRecordingErrorDomain {
      switch ns.code {
      case -5801: return ShowAndTellError("Screen recording permission was denied")  // RPRecordingErrorUserDeclined
      case -5802: return ShowAndTellError("Screen recording is disabled by parental controls")  // RPRecordingErrorDisabled
      case -5805: return ShowAndTellError("There isn't enough storage to record the screen")  // RPRecordingErrorInsufficientStorage
      default: break
      }
    }
    return ShowAndTellError("Couldn't start screen recording: \(error.localizedDescription)")
  }

  private func tick() {
    guard phase == .recording else { return }
    let seconds = elapsed
    if !RPScreenRecorder.shared().isRecording {
      complete(.failure(ShowAndTellError("iOS interrupted screen recording. Please record again.")), seconds: seconds)
      return
    }
    if Double(seconds) >= Self.maxDurationS {
      // Hard cap: stop and export; a later stop() call gets this same result.
      finish(discard: false)
      return
    }
    emit?(ShowAndTellStatePayload(state: "recording", elapsedS: seconds))
  }

  func stop(completion: @escaping (Result<ShowAndTellVideoResult, ShowAndTellError>) -> Void) {
    if let finishResult { completion(finishResult); return }
    switch phase {
    case .recording:
      finishWaiters.append(completion)
      finish(discard: false)
    case .finishing, .starting:
      finishWaiters.append(completion)
    case .idle:
      completion(.failure(ShowAndTellError("No screen recording is in progress")))
    }
  }

  func cancel(completion: @escaping () -> Void) {
    guard phase == .recording else {
      if phase == .idle { finishResult = nil }
      completion()
      return
    }
    finish(discard: true)
    finishWaiters.append { _ in completion() }
  }

  private func finish(discard: Bool) {
    guard phase == .recording else { return }
    phase = .finishing
    stopButton?.removeFromSuperview()
    stopButton = nil
    TouchIndicatorOverlay.shared.stop()
    timer?.invalidate()
    timer = nil
    let seconds = elapsed
    emit?(ShowAndTellStatePayload(state: "processing", elapsedS: seconds))
    let raw = ShowAndTellFiles.directory().appendingPathComponent("raw-\(UUID().uuidString).mp4")
    rawURL = raw
    RPScreenRecorder.shared().stopRecording(withOutput: raw) { [weak self] error in
      DispatchQueue.main.async {
        guard let self else { return }
        if let error {
          try? FileManager.default.removeItem(at: raw)
          self.complete(.failure(ShowAndTellError("Screen recording failed: \(error.localizedDescription)")), seconds: seconds)
          return
        }
        if discard {
          try? FileManager.default.removeItem(at: raw)
          self.complete(.failure(ShowAndTellError("Screen recording was cancelled")), seconds: seconds, cache: false)
          return
        }
        ShowAndTellExporter.export(source: raw, suggestedName: nil, maxDurationS: Self.maxDurationS + Self.recordingSlackS, deleteSource: true) { result in
          DispatchQueue.main.async { self.complete(result, seconds: seconds) }
        }
      }
    }
  }

  private func complete(_ result: Result<ShowAndTellVideoResult, ShowAndTellError>, seconds: Int, cache: Bool = true) {
    TouchIndicatorOverlay.shared.stop()  // safety net; normally stopped in finish()
    timer?.invalidate()
    stopButton?.removeFromSuperview()
    stopButton = nil
    phase = .idle
    startedAt = nil
    rawURL = nil
    let result = result.map { video -> ShowAndTellVideoResult in
      var checked = video
      if narrated && AVURLAsset(url: URL(fileURLWithPath: video.path)).tracks(withMediaType: .audio).isEmpty {
        checked.warning = "No audio track was recorded. Review before sending or discard and record again."
        NSLog("showandtell.audio_missing")
      }
      return checked
    }
    finishResult = cache ? result : nil
    if cache && finishWaiters.isEmpty {
      emit?(ShowAndTellStatePayload(state: "review", elapsedS: seconds))
    }
    emit?(ShowAndTellStatePayload(state: "idle", elapsedS: 0))
    let waiters = finishWaiters
    finishWaiters = []
    for waiter in waiters { waiter(result) }
  }

  // MARK: Photos picker

  func pick(completion: @escaping (Result<ShowAndTellVideoResult?, ShowAndTellError>) -> Void) {
    guard pickCompletion == nil else { completion(.failure(ShowAndTellError("A video picker is already open"))); return }
    guard phase == .idle else { completion(.failure(ShowAndTellError("A screen recording is in progress; stop it before choosing a video"))); return }
    guard let top = TopPresenter.topMost(from: presenter?()) else { completion(.failure(ShowAndTellError("The native shell is not ready"))); return }
    var config = PHPickerConfiguration(photoLibrary: .shared())
    config.filter = .videos
    config.selectionLimit = 1
    config.preferredAssetRepresentationMode = .current
    let picker = PHPickerViewController(configuration: config)
    picker.delegate = self
    pickCompletion = completion
    top.present(picker, animated: true)
  }

  private static func pickLog(_ started: Date, _ message: String) {
    NSLog("[showandtell-pick] +%dms %@", Int(Date().timeIntervalSince(started) * 1000), message)
  }

  func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
    picker.dismiss(animated: true)
    let completion = pickCompletion
    pickCompletion = nil
    guard let result = results.first else { completion?(.success(nil)); return }
    let started = Date()
    let provider = result.itemProvider
    let suggested = provider.suggestedName
    Self.pickLog(started, "selected; registeredTypes=\(provider.registeredTypeIdentifiers.joined(separator: ","))")
    emit?(ShowAndTellStatePayload(state: "processing", elapsedS: 0))
    let finish: (Result<ShowAndTellVideoResult?, ShowAndTellError>) -> Void = { [weak self] outcome in
      DispatchQueue.main.async {
        switch outcome {
        case .success(let video):
          if let video { self?.finishResult = .success(video) }
          Self.pickLog(started, "done; bytes=\(video?.bytes ?? 0) durationS=\(video?.durationS ?? 0)")
        case .failure(let error): Self.pickLog(started, "FAILED: \(error.message)")
        }
        self?.emit?(ShowAndTellStatePayload(state: "idle", elapsedS: 0))
        completion?(outcome)
      }
    }
    let typeIdentifier: String
    if provider.hasItemConformingToTypeIdentifier(UTType.movie.identifier) {
      typeIdentifier = UTType.movie.identifier
    } else if let found = provider.registeredTypeIdentifiers.first(where: { id in
      guard let type = UTType(id) else { return false }
      return type.conforms(to: .movie) || type.conforms(to: .video) || type.conforms(to: .audiovisualContent)
    }) {
      typeIdentifier = found
    } else {
      finish(.failure(ShowAndTellError("That item isn't a video the app can read (types: \(provider.registeredTypeIdentifiers.joined(separator: ", ")))")))
      return
    }
    Self.pickLog(started, "loading file representation as \(typeIdentifier)")
    provider.loadFileRepresentation(forTypeIdentifier: typeIdentifier) { url, error in
      guard let url else {
        Self.pickLog(started, "loadFileRepresentation ERROR: \(error?.localizedDescription ?? "no url, no error")")
        finish(.failure(ShowAndTellError("Couldn't read that video: \(error?.localizedDescription ?? "unknown error")")))
        return
      }
      let srcBytes = ((try? FileManager.default.attributesOfItem(atPath: url.path)[.size]) as? NSNumber)?.intValue ?? -1
      Self.pickLog(started, "loadFileRepresentation done; ext=\(url.pathExtension) bytes=\(srcBytes)")
      // The system deletes `url` when this handler returns, so copy it now.
      let copy = ShowAndTellFiles.directory().appendingPathComponent("pick-\(UUID().uuidString).\(url.pathExtension.isEmpty ? "mov" : url.pathExtension)")
      do { try FileManager.default.copyItem(at: url, to: copy) } catch {
        Self.pickLog(started, "copy ERROR: \(error.localizedDescription)")
        finish(.failure(ShowAndTellError("Couldn't copy that video: \(error.localizedDescription)")))
        return
      }
      Self.pickLog(started, "copy done; export start")
      ShowAndTellExporter.export(source: copy, suggestedName: suggested, maxDurationS: Self.maxDurationS, deleteSource: true) { result in
        switch result {
        case .success(let video): Self.pickLog(started, "export finished; bytes=\(video.bytes) durationS=\(video.durationS)")
        case .failure(let error): Self.pickLog(started, "export FAILED: \(error.message)")
        }
        finish(result.map { Optional($0) })
      }
    }
  }
}

enum ShowAndTellFiles {
  /// Application Support, not Caches or tmp: iOS purges those on its own, and a recording that has not reached the Mac yet must survive.
  /// Excluded from backups (videos can be large). Rust deletes files here: after the Mac acknowledged one, on discard, and the 24 h sweep
  /// (`companion_show_and_tell_cleanup`, which is given the videos still waiting to be delivered).
  static func directory() -> URL {
    var base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("freddai-showandtell", isDirectory: true)
    try? FileManager.default.createDirectory(at: base, withIntermediateDirectories: true)
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try? base.setResourceValues(values)
    return base
  }
}

enum ShowAndTellExporter {
  /// Compresses `source` to a 720p MP4. Falls back to the medium preset, then to copying the original.
  /// Rejects videos longer than `maxDurationS` before exporting. Completion may run on any queue.
  static func export(source: URL, suggestedName: String?, maxDurationS: Double, deleteSource: Bool, completion: @escaping (Result<ShowAndTellVideoResult, ShowAndTellError>) -> Void) {
    let asset = AVURLAsset(url: source)
    let duration = CMTimeGetSeconds(asset.duration)
    func cleanup() { if deleteSource { try? FileManager.default.removeItem(at: source) } }
    guard duration.isFinite, duration > 0 else {
      let bytes = (try? FileManager.default.attributesOfItem(atPath: source.path)[.size] as? Int) ?? -1
      let siblings = (try? FileManager.default.contentsOfDirectory(atPath: source.deletingLastPathComponent().path)) ?? []
      NSLog("[showandtell-export] ERROR unreadable video: duration=%f bytes=%d tracks=%d readable=%d file=%@ folder=%@", duration, bytes, asset.tracks.count, asset.isReadable ? 1 : 0, source.lastPathComponent, siblings.joined(separator: ","))
      cleanup()
      completion(.failure(ShowAndTellError("That video couldn't be read")))
      return
    }
    guard duration <= maxDurationS else {
      cleanup()
      completion(.failure(ShowAndTellError("That video is too long (max 10 minutes)")))
      return
    }
    let id = UUID().uuidString
    let output = ShowAndTellFiles.directory().appendingPathComponent("\(id).mp4")
    let name = displayName(suggestedName, fallback: "\(id).mp4")

    func finish(_ file: URL) {
      let bytes = ((try? FileManager.default.attributesOfItem(atPath: file.path)[.size]) as? NSNumber)?.intValue ?? 0
      cleanup()
      completion(.success(ShowAndTellVideoResult(path: file.path, name: name, mime: "video/mp4", bytes: bytes, durationS: duration)))
    }
    func copyOriginal() {
      do {
        try? FileManager.default.removeItem(at: output)
        try FileManager.default.copyItem(at: source, to: output)
        finish(output)
      } catch {
        cleanup()
        completion(.failure(ShowAndTellError("Couldn't prepare that video: \(error.localizedDescription)")))
      }
    }
    func run(_ presets: [String]) {
      guard let preset = presets.first else {
        NSLog("[showandtell-export] WARN all presets failed; falling back to copying the original")
        copyOriginal()
        return
      }
      guard AVAssetExportSession.exportPresets(compatibleWith: asset).contains(preset), let session = AVAssetExportSession(asset: asset, presetName: preset) else {
        NSLog("[showandtell-export] WARN preset %@ unavailable for this asset; trying next", preset)
        run(Array(presets.dropFirst()))
        return
      }
      try? FileManager.default.removeItem(at: output)
      session.outputURL = output
      session.outputFileType = .mp4
      session.shouldOptimizeForNetworkUse = true
      session.exportAsynchronously {
        if session.status == .completed {
          NSLog("[showandtell-export] preset %@ succeeded", preset)
          finish(output)
        } else {
          NSLog("[showandtell-export] ERROR preset %@ failed: status=%d error=%@", preset, session.status.rawValue, session.error?.localizedDescription ?? "none")
          run(Array(presets.dropFirst()))
        }
      }
    }
    run([AVAssetExportPreset1280x720, AVAssetExportPresetMediumQuality])
  }

  private static func displayName(_ suggested: String?, fallback: String) -> String {
    guard var base = suggested?.trimmingCharacters(in: .whitespacesAndNewlines), !base.isEmpty else { return fallback }
    base = base.replacingOccurrences(of: "/", with: "-")
    let ext = (base as NSString).pathExtension
    if !ext.isEmpty { base = (base as NSString).deletingPathExtension }
    return base.isEmpty ? fallback : "\(base).mp4"
  }
}
