import XCTest
import UIKit

/// XCUIScreen screenshots are always the device's native portrait pixel buffer, so a landscape screenshot comes out sideways.
/// `Upright.png` rotates the raw pixels to landscape before writing them to disk.
enum Upright {
  /// `landscape`: the test put the device in `.landscapeLeft` (XCUIDevice.orientation does not read back reliably).
  static func png(_ shot: XCUIScreenshot, landscape: Bool) -> Data {
    guard landscape, let cg = UIImage(data: shot.pngRepresentation)?.cgImage, cg.height > cg.width else { return shot.pngRepresentation }
    let w = CGFloat(cg.width), h = CGFloat(cg.height)   // raw pixels
    let format = UIGraphicsImageRendererFormat(); format.scale = 1; format.opaque = true
    let out = UIGraphicsImageRenderer(size: CGSize(width: h, height: w), format: format).image { ctx in
      let c = ctx.cgContext
      // Counter-clockwise 90 degrees (sips -r 270), then flip because CGContext draws images upside down in UIKit space.
      c.translateBy(x: 0, y: w); c.rotate(by: -.pi / 2)
      UIImage(cgImage: cg).draw(in: CGRect(x: 0, y: 0, width: w, height: h))
    }
    return out.pngData() ?? shot.pngRepresentation
  }
}
