import UIKit

/// Covers the app with a plain view while it is inactive, so the app switcher shows a blank card.
/// Only active while JS has secure on (the recovery words screens).
final class CordSecureScreen {
  static let shared = CordSecureScreen()

  private var on = false
  private var cover: UIView?
  private var observers: [NSObjectProtocol] = []

  func setOn(_ value: Bool) {
    DispatchQueue.main.async {
      if value == self.on { return }
      self.on = value
      if value {
        let center = NotificationCenter.default
        if UIApplication.shared.applicationState != .active { self.showCover() }
        self.observers = [
          center.addObserver(
            forName: UIApplication.willResignActiveNotification, object: nil, queue: .main
          ) { _ in self.showCover() },
          center.addObserver(
            forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main
          ) { _ in self.hideCover() },
        ]
      } else {
        self.observers.forEach { NotificationCenter.default.removeObserver($0) }
        self.observers = []
        self.hideCover()
      }
    }
  }

  private func showCover() {
    guard cover == nil,
      let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene })
        .first(where: { $0.activationState == .foregroundActive })
        ?? UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).first,
      let window = scene.windows.first(where: { $0.isKeyWindow }) ?? scene.windows.first
    else { return }
    let view = UIView(frame: window.bounds)
    view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    view.backgroundColor = .black
    window.addSubview(view)
    cover = view
  }

  private func hideCover() {
    cover?.removeFromSuperview()
    cover = nil
  }
}
