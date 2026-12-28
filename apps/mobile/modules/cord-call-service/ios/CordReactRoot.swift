import ExpoModulesCore
import UIKit

/// One React root for the life of the app, with or without a window.
///
/// With the UIKit scene life cycle Expo starts React Native only when a scene connects. A VoIP push
/// that wakes a closed app may connect none, so JS would never run and an answered ring would never
/// connect. `startWithoutScene` starts it into `controller` with no window (AppDelegate does the
/// start, plugins/withReactWithoutScene.ts), and CordReactRootHandler gives the same view to each
/// scene that connects later: stock Expo would make a second React root there.
enum CordReactRoot {
  static let controller = UIViewController()
  /// The same name as START_WITHOUT_SCENE in plugins/withReactWithoutScene.ts.
  static let request = Notification.Name("CordStartReactWithoutScene")

  /// Development builds only: the dev launcher owns the root view and starts React itself. The debug
  /// check is the launcher's own, so a release build that links it still starts for a ring.
  static var hasDevLauncher: Bool {
    NSClassFromString("EXDevLauncherController") != nil && EXAppDefines.APP_DEBUG
  }

  /// Main thread only. Does nothing once React has started, with or without a scene.
  static func startWithoutScene() {
    dispatchPrecondition(condition: .onQueue(.main))
    guard controller.viewIfLoaded == nil, !hasDevLauncher else { return }
    // Delivered before post() returns.
    NotificationCenter.default.post(name: request, object: nil)
    guard let view = controller.viewIfLoaded else {
      NSLog("CordReactRoot: React did not start without a scene")
      return
    }
    // No window sizes the view, and React lays out to its bounds.
    view.frame = UIScreen.main.bounds
    view.layoutIfNeeded()
  }
}

/// Expo asks this on every start of React Native. Expo calls every handler, so with the dev launcher
/// this one stays out of the way and keeps the stock behaviour.
public final class CordReactRootHandler: ExpoReactDelegateHandler {
  public override func createReactRootView(
    reactDelegate: ExpoReactDelegate,
    moduleName: String,
    initialProperties: [AnyHashable: Any]?,
    launchOptions: [UIApplication.LaunchOptionsKey: Any]?
  ) -> UIView? {
    // nil on the first start: Expo makes the view and sets it on `controller`.
    guard !CordReactRoot.hasDevLauncher, let view = CordReactRoot.controller.viewIfLoaded else {
      return nil
    }
    if let window = view.window, window.rootViewController === CordReactRoot.controller {
      window.rootViewController = nil
    }
    view.removeFromSuperview()
    return view
  }

  public override func createRootViewController() -> UIViewController? {
    CordReactRoot.hasDevLauncher ? nil : CordReactRoot.controller
  }
}
