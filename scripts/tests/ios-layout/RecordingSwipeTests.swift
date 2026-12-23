import XCTest
import UIKit

/// What lifting the finger after a press on the composer mic means. Only a release on the armed up-arrow cue may ask for a send.
final class RecordingSwipeTests: XCTestCase {
  private let origin = CGPoint(x: 300, y: 700)

  func testPlainHoldReleaseGoesToComposerNotSend() {
    XCTAssertEqual(RecordingSwipe.release(origin: origin, end: origin, duration: 2.0), .transcribeToComposer)
    XCTAssertEqual(RecordingSwipe.release(origin: origin, end: CGPoint(x: 300, y: 660), duration: 2.0), .transcribeToComposer, "40 pt up is below the arm threshold")
  }
  func testDraggedOntoCueArmsSend() {
    XCTAssertFalse(RecordingSwipe.shouldSend(origin: origin, end: CGPoint(x: 300, y: 640)))
    XCTAssertTrue(RecordingSwipe.shouldSend(origin: origin, end: CGPoint(x: 300, y: 636)))
    XCTAssertEqual(RecordingSwipe.release(origin: origin, end: CGPoint(x: 300, y: 600), duration: 1.0), .send)
    XCTAssertEqual(RecordingSwipe.release(origin: origin, end: CGPoint(x: 300, y: 600), duration: 0.1), .send, "a fast flick onto the cue still sends")
  }
  func testMovingBackOffTheCueDisarms() {
    var end = CGPoint(x: 300, y: 600)
    XCTAssertEqual(RecordingSwipe.release(origin: origin, end: end, duration: 1.5), .send)
    end = CGPoint(x: 300, y: 690)  // dragged back down next to the mic
    XCTAssertFalse(RecordingSwipe.shouldSend(origin: origin, end: end))
    XCTAssertEqual(RecordingSwipe.release(origin: origin, end: end, duration: 1.5), .transcribeToComposer)
  }
  func testSlideLeftCancelsEvenWhenAlsoHigh() {
    XCTAssertEqual(RecordingSwipe.release(origin: origin, end: CGPoint(x: 190, y: 700), duration: 1.0), .cancel)
    XCTAssertEqual(RecordingSwipe.release(origin: origin, end: CGPoint(x: 190, y: 620), duration: 1.0), .cancel, "left dominates 80 pt up")
    XCTAssertEqual(RecordingSwipe.release(origin: origin, end: CGPoint(x: 250, y: 560), duration: 1.0), .send, "mostly up, not far enough left to cancel")
  }
  func testQuickTapKeepsRecordingInTapMode() {
    XCTAssertEqual(RecordingSwipe.release(origin: origin, end: origin, duration: 0.1), .keepRecording)
  }
}
