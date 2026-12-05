import ExpoModulesCore
import ObjectiveC
import UIKit

/// The owner's rule: no scroll bar on any screen. A multiline TextInput is a UITextView
/// (React Native's RCTUITextView) that scrolls once its text is taller than its box, and React
/// Native has no prop to hide that indicator. The React Native core ships prebuilt, so a patch to
/// RCTUITextView.mm would never be compiled; instead, at launch and before any view exists, every
/// RCTUITextView is made to turn its indicators off whenever it enters a window. JS keeps the
/// guard in src/components/scroll-indicators.test.ts.
public class CordNoScrollBarsAppDelegateSubscriber: ExpoAppDelegateSubscriber {
  public func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    CordNoScrollBars.install()
    return true
  }
}

enum CordNoScrollBars {
  private static var installed = false

  /// Idempotent and main-thread only. If React Native renames the class, this does nothing and
  /// the indicator simply shows again (no crash).
  static func install() {
    dispatchPrecondition(condition: .onQueue(.main))
    if installed { return }
    guard let textView = NSClassFromString("RCTUITextView") else { return }
    let selector = #selector(UIView.didMoveToWindow)
    guard let method = class_getInstanceMethod(textView, selector) else { return }
    installed = true

    // `method` may be UIView's (inherited): the new IMP is added to RCTUITextView only, and the
    // captured original is called first either way.
    typealias DidMoveToWindow = @convention(c) (AnyObject, Selector) -> Void
    let original = unsafeBitCast(method_getImplementation(method), to: DidMoveToWindow.self)
    let replacement: @convention(block) (AnyObject) -> Void = { view in
      original(view, selector)
      guard let scrollView = view as? UIScrollView else { return }
      scrollView.showsVerticalScrollIndicator = false
      scrollView.showsHorizontalScrollIndicator = false
    }
    let imp = imp_implementationWithBlock(replacement)
    if !class_addMethod(textView, selector, imp, method_getTypeEncoding(method)) {
      method_setImplementation(method, imp)
    }
  }
}
