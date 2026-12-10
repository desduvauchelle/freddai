import AVFoundation
import ImageIO
import PhotosUI
import UIKit
import UniformTypeIdentifiers

/// A file the composer copied into the app's tmp dir. Only this description (never the bytes) crosses to JS;
/// Rust reads `path` and runs the upload to the Mac.
struct AttachedFile: Codable, Equatable {
  let path: String
  let name: String
  let mime: String
  let bytes: Int64

  var isImage: Bool { mime.hasPrefix("image/") }
  var url: URL { URL(fileURLWithPath: path) }
}

enum AttachmentLimits {
  static let maxFiles = 20
  static let maxFileBytes: Int64 = 25 * 1024 * 1024
  static let maxTotalBytes: Int64 = 100 * 1024 * 1024
}

/// Owns `<tmp>/freddai-attachments/<uuid>/<name>`. Rust only uploads from this folder and `discard` only deletes from it.
enum AttachmentStore {
  static let root = URL(fileURLWithPath: NSTemporaryDirectory(), isDirectory: true).appendingPathComponent("freddai-attachments", isDirectory: true)

  private static func folder() throws -> URL {
    let dir = root.appendingPathComponent(UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    return dir
  }

  private static func safeName(_ name: String?, fallbackExtension: String) -> String {
    var base = (name ?? "").replacingOccurrences(of: "/", with: "_").trimmingCharacters(in: .whitespacesAndNewlines)
    if base.isEmpty { base = "Attachment" }
    if (base as NSString).pathExtension.isEmpty, !fallbackExtension.isEmpty { base += "." + fallbackExtension }
    return base
  }

  private static func mime(for name: String, hint: String?) -> String {
    if let hint = hint, !hint.isEmpty { return hint }
    return UTType(filenameExtension: (name as NSString).pathExtension)?.preferredMIMEType ?? "application/octet-stream"
  }

  private static func size(of url: URL) -> Int64 {
    Int64((try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0)
  }

  /// Copies a picked file into its own tmp folder. The source may be a temporary file that disappears after the callback.
  static func ingest(_ source: URL, suggestedName: String?, mimeHint: String?) throws -> AttachedFile {
    let name = safeName(suggestedName ?? source.lastPathComponent, fallbackExtension: source.pathExtension)
    let destination = try folder().appendingPathComponent(name)
    try FileManager.default.copyItem(at: source, to: destination)
    return AttachedFile(path: destination.path, name: name, mime: mime(for: name, hint: mimeHint), bytes: size(of: destination))
  }

  static func write(_ data: Data, name: String, mime: String) throws -> AttachedFile {
    let destination = try folder().appendingPathComponent(safeName(name, fallbackExtension: ""))
    try data.write(to: destination)
    return AttachedFile(path: destination.path, name: destination.lastPathComponent, mime: mime, bytes: Int64(data.count))
  }

  /// Renames a stored file inside its private folder.
  static func rename(_ file: AttachedFile, to name: String) throws -> AttachedFile {
    let destination = file.url.deletingLastPathComponent().appendingPathComponent(name)
    if destination.path != file.path { try FileManager.default.moveItem(at: file.url, to: destination) }
    return AttachedFile(path: destination.path, name: name, mime: file.mime, bytes: file.bytes)
  }

  static func isManaged(_ url: URL) -> Bool {
    url.resolvingSymlinksInPath().path.hasPrefix(root.resolvingSymlinksInPath().path + "/")
  }

  /// Deletes the tmp copies (and their private folders). Paths outside the attachment folder are ignored.
  static func discard(_ paths: [String]) {
    for path in paths {
      let url = URL(fileURLWithPath: path)
      guard isManaged(url) else { continue }
      let folder = url.deletingLastPathComponent()
      try? FileManager.default.removeItem(at: folder.resolvingSymlinksInPath() == root.resolvingSymlinksInPath() ? url : folder)
    }
  }

  static func exists(_ file: AttachedFile) -> Bool { isManaged(file.url) && FileManager.default.fileExists(atPath: file.path) }
}

/// Presents the photo library, camera and Files pickers and hands back tmp copies.
final class AttachmentPicker: NSObject, PHPickerViewControllerDelegate, UIImagePickerControllerDelegate, UINavigationControllerDelegate, UIDocumentPickerDelegate {
  var present: ((UIViewController) -> Void)?
  var onFiles: (([AttachedFile]) -> Void)?
  var onError: ((String) -> Void)?

  static var cameraAvailable: Bool { UIImagePickerController.isSourceTypeAvailable(.camera) }

  func showLibrary(limit: Int) {
    var config = PHPickerConfiguration(photoLibrary: .shared())
    config.selectionLimit = max(1, limit)
    config.filter = .any(of: [.images, .videos])
    // Ask for widely readable formats (JPEG rather than HEIC) so the agent on the Mac can open them.
    config.preferredAssetRepresentationMode = .compatible
    let picker = PHPickerViewController(configuration: config)
    picker.delegate = self
    present?(picker)
  }

  func showCamera() {
    guard Self.cameraAvailable else { return }
    let picker = UIImagePickerController()
    picker.sourceType = .camera
    picker.delegate = self
    present?(picker)
  }

  func showFiles() {
    let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.item], asCopy: true)
    picker.allowsMultipleSelection = true
    picker.delegate = self
    present?(picker)
  }

  func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
    picker.dismiss(animated: true)
    guard !results.isEmpty else { return }
    AttachmentProviderLoader.load(results.map(\.itemProvider), one: { provider, finish in
      let types = provider.registeredTypeIdentifiers
      guard let type = types.first(where: { UTType($0)?.conforms(to: .image) == true || UTType($0)?.conforms(to: .movie) == true }) ?? types.first else {
        finish(nil)
        return
      }
      AttachmentProviderLoader.loadFile(provider, type: type, name: provider.suggestedName, finish)
    }, completion: { [weak self] files, failures in
      if !files.isEmpty { self?.onFiles?(files) }
      if failures > 0 { self?.onError?("\(failures) of the selected items could not be read.") }
    })
  }

  func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
    picker.dismiss(animated: true)
    guard let image = info[.originalImage] as? UIImage, let data = image.jpegData(compressionQuality: 0.9) else {
      onError?("The photo could not be saved for attaching.")
      return
    }
    let stamp = DateFormatter()
    stamp.dateFormat = "yyyy-MM-dd HH.mm.ss"
    do { onFiles?([try AttachmentStore.write(data, name: "Photo \(stamp.string(from: Date())).jpg", mime: "image/jpeg")]) }
    catch { onError?("The photo could not be saved for attaching.") }
  }

  func imagePickerControllerDidCancel(_ picker: UIImagePickerController) { picker.dismiss(animated: true) }

  func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
    var files: [AttachedFile] = []
    var failures = 0
    for url in urls {
      if let file = try? AttachmentStore.ingest(url, suggestedName: nil, mimeHint: nil) { files.append(file) } else { failures += 1 }
    }
    if !files.isEmpty { onFiles?(files) }
    if failures > 0 { onError?("\(failures) of the selected files could not be read.") }
  }
}

/// Loads NSItemProviders (photo picker results, pasteboard items) into tmp copies off the main thread, keeping order and counting failures.
enum AttachmentProviderLoader {
  /// `one` loads a single provider and must call `finish` exactly once (nil = failure). `completion` runs on `queue` (main by default) with files in provider order.
  static func load(
    _ providers: [NSItemProvider], notifyOn queue: DispatchQueue = .main,
    one: (NSItemProvider, @escaping (AttachedFile?) -> Void) -> Void,
    completion: @escaping ([AttachedFile], Int) -> Void
  ) {
    let group = DispatchGroup()
    let lock = NSLock()
    var collected: [(Int, AttachedFile)] = []
    var failures = 0
    for (index, provider) in providers.enumerated() {
      group.enter()
      one(provider) { file in
        lock.lock(); defer { lock.unlock() }
        if let file = file { collected.append((index, file)) } else { failures += 1 }
        group.leave()
      }
    }
    group.notify(queue: queue) {
      completion(collected.sorted { $0.0 < $1.0 }.map { $0.1 }, failures)
    }
  }

  /// Copies the provider's file representation for `type` into the attachment store.
  static func loadFile(_ provider: NSItemProvider, type: String, name: String?, _ finish: @escaping (AttachedFile?) -> Void) {
    provider.loadFileRepresentation(forTypeIdentifier: type) { url, _ in
      // The system deletes `url` when this handler returns, so copy it now.
      finish(url.flatMap { try? AttachmentStore.ingest($0, suggestedName: name, mimeHint: UTType(type)?.preferredMIMEType) })
    }
  }
}

/// Decides what a Paste does when the pasteboard may hold both text and images. Pure so it can be unit tested.
enum PasteDecision {
  case attachImages
  case pasteText

  /// A lone http(s)/file URL (Safari "Copy Image" adds one next to the image) is not real text.
  static func isRealText(_ string: String?) -> Bool {
    let trimmed = (string ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { return false }
    if !trimmed.contains(where: \.isWhitespace), let url = URL(string: trimmed), let scheme = url.scheme?.lowercased(), ["http", "https", "file"].contains(scheme) { return false }
    return true
  }

  static func decide(imageCount: Int, text: String?) -> PasteDecision {
    imageCount > 0 && !isRealText(text) ? .attachImages : .pasteText
  }
}

/// Turns pasted pasteboard images into attachments the Mac agent can read (PNG/JPEG/GIF/WebP only).
enum PastedImages {
  static let baseName = "Pasted image"
  private static let passthrough: [(UTType, String)] = [(.png, "png"), (.jpeg, "jpg"), (.gif, "gif"), (.webP, "webp")]

  static func isImageProvider(_ provider: NSItemProvider) -> Bool {
    provider.registeredTypeIdentifiers.contains { UTType($0)?.conforms(to: .image) == true }
  }

  /// "Pasted image.png", then "Pasted image 2.png" ... skipping names already in `taken` (case-insensitive) or used earlier in the batch.
  static func uniqueNames(extensions: [String], taken: [String]) -> [String] {
    // Compare stems so a batch never has "Pasted image.png" next to "Pasted image.jpg".
    var used = Set(taken.map { (($0 as NSString).deletingPathExtension).lowercased() })
    return extensions.map { ext in
      var n = 1
      var stem: String
      repeat {
        stem = n == 1 ? baseName : "\(baseName) \(n)"
        n += 1
      } while used.contains(stem.lowercased())
      used.insert(stem.lowercased())
      return stem + "." + ext
    }
  }

  /// Loads one provider: registered PNG/JPEG/GIF/WebP as-is, anything else (HEIC, TIFF...) re-encoded as PNG (alpha) or JPEG.
  static func loadOne(_ provider: NSItemProvider, _ finish: @escaping (AttachedFile?) -> Void) {
    let types = provider.registeredTypeIdentifiers
    if let (type, ext) = passthrough.first(where: { types.contains($0.0.identifier) }) {
      AttachmentProviderLoader.loadFile(provider, type: type.identifier, name: baseName + "." + ext, finish)
      return
    }
    guard provider.canLoadObject(ofClass: UIImage.self) else { finish(nil); return }
    _ = provider.loadObject(ofClass: UIImage.self) { object, _ in
      guard let image = object as? UIImage else { finish(nil); return }
      let alpha: Bool
      switch image.cgImage?.alphaInfo {
      case .some(.none), .some(.noneSkipFirst), .some(.noneSkipLast), nil: alpha = false
      default: alpha = true
      }
      let encoded = alpha ? image.pngData().map { ($0, "png", "image/png") } : image.jpegData(compressionQuality: 0.9).map { ($0, "jpg", "image/jpeg") }
      guard let (data, ext, mime) = encoded else { finish(nil); return }
      finish(try? AttachmentStore.write(data, name: baseName + "." + ext, mime: mime))
    }
  }

  /// Loads and names pasted images off the main thread; `completion` runs on main.
  static func load(_ providers: [NSItemProvider], taken: [String], completion: @escaping ([AttachedFile], Int) -> Void) {
    AttachmentProviderLoader.load(providers, notifyOn: .global(qos: .userInitiated), one: loadOne) { files, failures in
      let names = uniqueNames(extensions: files.map { ($0.name as NSString).pathExtension }, taken: taken)
      var named: [AttachedFile] = []
      var failed = failures
      for (file, name) in zip(files, names) {
        if let renamed = try? AttachmentStore.rename(file, to: name) { named.append(renamed) } else { failed += 1; AttachmentStore.discard([file.path]) }
      }
      DispatchQueue.main.async { completion(named, failed) }
    }
  }
}

/// UITextView that offers and handles Paste for image-only pasteboards (UIKit hides Paste when there is no text).
final class PastingTextView: UITextView {
  /// Receives the image item providers when a paste should become attachments.
  var onPasteImages: (([NSItemProvider]) -> Void)?
  /// Return false while attaching makes no sense (recording, transcribing).
  var canAttachPastedImages: () -> Bool = { true }

  /// Metadata only: reading contents here would trigger the iOS paste prompt. `hasImages` alone is false for HEIC-only pasteboards.
  private static var pasteboardHasImage: Bool {
    let board = UIPasteboard.general
    if board.hasImages { return true }
    return (board.types(forItemSet: nil) ?? []).joined().contains { UTType($0)?.conforms(to: .image) == true }
  }

  private var attachReady: Bool { onPasteImages != nil && isEditable && canAttachPastedImages() }

  override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
    if action == #selector(paste(_:)), attachReady, Self.pasteboardHasImage { return true }
    return super.canPerformAction(action, withSender: sender)
  }

  override func paste(_ sender: Any?) {
    guard attachReady, Self.pasteboardHasImage else { super.paste(sender); return }
    let providers = UIPasteboard.general.itemProviders.filter(PastedImages.isImageProvider)
    let text = UIPasteboard.general.hasStrings ? UIPasteboard.general.string : nil
    switch PasteDecision.decide(imageCount: providers.count, text: text) {
    case .attachImages: onPasteImages?(providers)
    case .pasteText: super.paste(sender)
    }
  }
}

/// A removable attachment chip: square thumbnail for images, icon + name for other files.
final class AttachmentChip: UIView {
  private let height: CGFloat = 56
  let filePath: String

  init(file: AttachedFile, onRemove: @escaping () -> Void) {
    filePath = file.path
    super.init(frame: .zero)
    translatesAutoresizingMaskIntoConstraints = false
    layer.cornerRadius = 12
    layer.cornerCurve = .continuous
    clipsToBounds = true
    backgroundColor = .tertiarySystemFill
    heightAnchor.constraint(equalToConstant: height).isActive = true
    isAccessibilityElement = false

    if file.isImage {
      widthAnchor.constraint(equalToConstant: height).isActive = true
      let image = UIImageView()
      image.contentMode = .scaleAspectFill
      image.clipsToBounds = true
      image.translatesAutoresizingMaskIntoConstraints = false
      addSubview(image)
      NSLayoutConstraint.activate([
        image.leadingAnchor.constraint(equalTo: leadingAnchor), image.trailingAnchor.constraint(equalTo: trailingAnchor),
        image.topAnchor.constraint(equalTo: topAnchor), image.bottomAnchor.constraint(equalTo: bottomAnchor),
      ])
      AttachmentChip.thumbnail(for: file.url, maxPixel: 168) { image.image = $0 }
    } else {
      let icon = UIImageView(image: UIImage(systemName: file.mime.hasPrefix("video/") ? "film" : "doc"))
      icon.tintColor = .secondaryLabel
      icon.setContentHuggingPriority(.required, for: .horizontal)
      let label = UILabel()
      label.text = file.name
      label.font = .preferredFont(forTextStyle: .caption1)
      label.textColor = .label
      label.numberOfLines = 2
      label.lineBreakMode = .byTruncatingMiddle
      let row = UIStackView(arrangedSubviews: [icon, label])
      row.axis = .horizontal
      row.alignment = .center
      row.spacing = 6
      row.isUserInteractionEnabled = false
      row.translatesAutoresizingMaskIntoConstraints = false
      addSubview(row)
      NSLayoutConstraint.activate([
        row.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 10), row.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -26),
        row.centerYAnchor.constraint(equalTo: centerYAnchor),
        widthAnchor.constraint(lessThanOrEqualToConstant: 170),
      ])
    }

    var config = UIButton.Configuration.plain()
    config.image = UIImage(systemName: "xmark.circle.fill")
    config.preferredSymbolConfigurationForImage = UIImage.SymbolConfiguration(pointSize: 17).applying(UIImage.SymbolConfiguration(paletteColors: [.white, UIColor.black.withAlphaComponent(0.55)]))
    config.contentInsets = NSDirectionalEdgeInsets(top: 3, leading: 3, bottom: 3, trailing: 3)
    let remove = UIButton(configuration: config)
    remove.translatesAutoresizingMaskIntoConstraints = false
    remove.accessibilityLabel = "Remove \(file.name)"
    remove.addAction(UIAction { _ in onRemove() }, for: .touchUpInside)
    addSubview(remove)
    NSLayoutConstraint.activate([
      remove.topAnchor.constraint(equalTo: topAnchor), remove.trailingAnchor.constraint(equalTo: trailingAnchor),
      remove.widthAnchor.constraint(equalToConstant: 28), remove.heightAnchor.constraint(equalToConstant: 28),
    ])
  }

  required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

  /// Downsamples off the main thread so large photos never stall the composer.
  static func thumbnail(for url: URL, maxPixel: Int, completion: @escaping (UIImage?) -> Void) {
    DispatchQueue.global(qos: .userInitiated).async {
      var image: UIImage?
      if let source = CGImageSourceCreateWithURL(url as CFURL, nil) {
        let options: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true, kCGImageSourceThumbnailMaxPixelSize: maxPixel]
        image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary).map { UIImage(cgImage: $0) }
      }
      DispatchQueue.main.async { completion(image) }
    }
  }
}
