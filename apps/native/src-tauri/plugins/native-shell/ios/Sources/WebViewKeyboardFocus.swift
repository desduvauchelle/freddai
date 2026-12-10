import ObjectiveC
import UIKit
import WebKit

/// Lets script-driven `element.focus()` raise the keyboard in WKWebView.
/// The native drawer tap reaches JS through a plugin event, outside a web user gesture, so WKWebView would
/// otherwise ignore the focus. Like Capacitor/Cordova, this swizzles a PRIVATE WKContentView selector so
/// `userIsInteracting` is forced to true. A missing selector is a no-op that logs loudly.
enum WebViewKeyboardFocus {
  private static var installed = false

  static func allowProgrammaticFocus(on webView: WKWebView) {
    guard !installed else { return }
    guard let contentView = webView.scrollView.subviews.first(where: { String(describing: type(of: $0)).hasPrefix("WKContent") }) else {
      NSLog("[WebViewKeyboardFocus] WARNING: WKContentView not found; programmatic focus will not show the keyboard")
      return
    }
    let cls: AnyClass = type(of: contentView)
    let modern = sel_registerName("_elementDidFocus:userIsInteracting:blurPreviousNode:activityStateChanges:userObject:")
    let legacy = sel_registerName("_startAssistingNode:userIsInteracting:blurPreviousNode:changingActivityState:userObject:")

    if let method = class_getInstanceMethod(cls, modern) {
      typealias Fn = @convention(c) (AnyObject, Selector, UnsafeRawPointer, Bool, Bool, Bool, AnyObject?) -> Void
      let original = unsafeBitCast(method_getImplementation(method), to: Fn.self)
      let block: @convention(block) (AnyObject, UnsafeRawPointer, Bool, Bool, Bool, AnyObject?) -> Void = { obj, node, _, blur, activity, userObject in
        original(obj, modern, node, true, blur, activity, userObject)
      }
      method_setImplementation(method, imp_implementationWithBlock(block))
      installed = true
    } else if let method = class_getInstanceMethod(cls, legacy) {
      typealias Fn = @convention(c) (AnyObject, Selector, UnsafeRawPointer, Bool, Bool, Bool, AnyObject?) -> Void
      let original = unsafeBitCast(method_getImplementation(method), to: Fn.self)
      let block: @convention(block) (AnyObject, UnsafeRawPointer, Bool, Bool, Bool, AnyObject?) -> Void = { obj, node, _, blur, activity, userObject in
        original(obj, legacy, node, true, blur, activity, userObject)
      }
      method_setImplementation(method, imp_implementationWithBlock(block))
      installed = true
    } else {
      NSLog("[WebViewKeyboardFocus] WARNING: no known WKContentView focus selector found; programmatic focus will not show the keyboard")
    }
  }
}
