import UIKit

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {}

/// In der Info.plist als Szenen-Delegate eingetragen.
final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(
        _ scene: UIScene,
        willConnectTo session: UISceneSession,
        options connectionOptions: UIScene.ConnectionOptions
    ) {
        guard let scene = scene as? UIWindowScene else { return }
        let window = UIWindow(windowScene: scene)
        window.rootViewController = Webansicht()
        window.makeKeyAndVisible()
        self.window = window
    }
}
