internal import Expo
import React
import ReactAppDependencyProvider

@main
class AppDelegate: ExpoAppDelegate {
  weak var window: UIWindow?

  var reactNativeDelegate: ExpoReactNativeFactoryDelegate?
  var reactNativeFactory: RCTReactNativeFactory?
  private var reactStarted = false
  /// Where React runs after a launch with no screen, until a scene takes the window over.
  private var backgroundWindow: UIWindow?

  public override func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    DayframeSharedFileLock.install(DayframeSharedFileLockBackgroundTask.begin)
    DayframeDiagnosticsService.shared.start()
    DayframeLocalDatabaseBackup.exclude()
    DayframeWatchPhoneLink.shared.activate()
    DayframeLiveActivityStartPush.observe()
    application.shortcutItems = DayframeHomeScreenTimerAction.allCases.map(\.shortcutItem)
    let delegate = ReactNativeDelegate()
    let factory = ExpoReactNativeFactory(delegate: delegate)
    delegate.dependencyProvider = RCTAppDependencyProvider()

    reactNativeDelegate = delegate
    reactNativeFactory = factory
    NotificationCenter.default.addObserver(
      self, selector: #selector(startReactForBackgroundWork), name: .dayframeNeedsJavaScript, object: nil
    )
    if launchOptions?[.location] != nil { startReactForBackgroundWork() }

    return super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }

  public override func application(
    _ application: UIApplication,
    supportedInterfaceOrientationsFor window: UIWindow?
  ) -> UIInterfaceOrientationMask {
    if (window?.traitCollection.userInterfaceIdiom ?? UIDevice.current.userInterfaceIdiom) == .pad { return .all }
    return DayframeDeviceDisplay.landscapeAllowed ? .allButUpsideDown : .portrait
  }

  /// iOS can launch the app for Apple Health, a place boundary or the Watch without connecting a scene, and only
  /// a scene starts React. JavaScript owns that work, so it is started once here. A launch that is getting a
  /// screen is left to its scene, which carries the link it was opened with.
  @objc private func startReactForBackgroundWork() {
    DispatchQueue.main.asyncAfter(deadline: .now() + 1) { [self] in
      guard !reactStarted else { return }
      let window = UIWindow(frame: UIScreen.main.bounds)
      backgroundWindow = window
      startReact(in: window)
    }
  }

  fileprivate func startReact(in window: UIWindow, launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) {
    reactStarted = true
    self.window = window
    reactNativeFactory?.startReactNative(withModuleName: "main", in: window, launchOptions: launchOptions)
  }

  /// The window React already runs in, handed over once.
  fileprivate func takeBackgroundWindow() -> UIWindow? {
    defer { backgroundWindow = nil }
    return backgroundWindow
  }

  // A silent timer push: the server's current timer for the signed-in account, relayed to the Watch
  // without waking React. Every other remote notification goes to Expo as before.
  public override func application(
    _ application: UIApplication,
    didReceiveRemoteNotification userInfo: [AnyHashable: Any],
    fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void
  ) {
    guard userInfo["kind"] as? String == "timer-sync" else {
      super.application(application, didReceiveRemoteNotification: userInfo, fetchCompletionHandler: completionHandler)
      return
    }
    // In front, Dayframe's own refresh owns the timer (and may hold a newer local change than this).
    DayframeWatchPhoneLink.shared.handleServerTimerPush(
      userInfo, inFront: application.applicationState == .active, done: completionHandler
    )
  }

  // Linking API
  public override func application(
    _ app: UIApplication,
    open url: URL,
    options: [UIApplication.OpenURLOptionsKey: Any] = [:]
  ) -> Bool {
    return super.application(app, open: url, options: options) || RCTLinkingManager.application(app, open: url, options: options)
  }

  // Universal Links
  public override func application(
    _ application: UIApplication,
    continue userActivity: NSUserActivity,
    restorationHandler: @escaping ([UIUserActivityRestoring]?) -> Void
  ) -> Bool {
    let result = RCTLinkingManager.application(application, continue: userActivity, restorationHandler: restorationHandler)
    return super.application(application, continue: userActivity, restorationHandler: restorationHandler) || result
  }
}

@objc(DayframeDeviceDisplay)
final class DayframeDeviceDisplay: NSObject {
  private static let landscapeKey = "dayframe.device-display.landscape"
  static var landscapeAllowed: Bool { UserDefaults.standard.bool(forKey: landscapeKey) }

  @objc(landscapeEnabled:rejecter:)
  func landscapeEnabled(_ resolve: RCTPromiseResolveBlock, rejecter: RCTPromiseRejectBlock) {
    resolve(Self.landscapeAllowed)
  }

  @objc(setLandscapeEnabled:resolver:rejecter:)
  func setLandscapeEnabled(_ enabled: Bool, resolver resolve: @escaping RCTPromiseResolveBlock,
                           rejecter reject: RCTPromiseRejectBlock) {
    DispatchQueue.main.async {
      UserDefaults.standard.set(enabled, forKey: Self.landscapeKey)
      for scene in UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene })
      where scene.traitCollection.userInterfaceIdiom == .phone {
        scene.windows.first(where: \.isKeyWindow)?.rootViewController?.setNeedsUpdateOfSupportedInterfaceOrientations()
        if !enabled { scene.requestGeometryUpdate(.iOS(interfaceOrientations: .portrait)) }
      }
      resolve(nil)
    }
  }
}

final class DayframeSceneDelegate: UIResponder, UIWindowSceneDelegate {
  var window: UIWindow?
  private var tookOverBackgroundWindow = false

  func scene(
    _ scene: UIScene,
    willConnectTo session: UISceneSession,
    options connectionOptions: UIScene.ConnectionOptions
  ) {
    let application = UIApplication.shared
    guard let windowScene = scene as? UIWindowScene,
          let appDelegate = application.delegate as? AppDelegate else { return }

    // Let Expo record the initial link before JS starts. Supply the same URL in
    // React Native's launch options for callers using its Linking module.
    var launchOptions: [UIApplication.LaunchOptionsKey: Any] = [:]
    if let shortcut = connectionOptions.shortcutItem {
      _ = handleHomeScreenShortcut(shortcut)
    }
    if let context = connectionOptions.urlContexts.first {
      forward(context, to: appDelegate)
      launchOptions[.url] = context.url
    } else if let activity = connectionOptions.userActivities.first(where: {
      $0.activityType == NSUserActivityTypeBrowsingWeb && $0.webpageURL != nil
    }) {
      _ = appDelegate.application(application, continue: activity, restorationHandler: { _ in })
      launchOptions[.url] = activity.webpageURL
    }

    if let running = appDelegate.takeBackgroundWindow() {
      window = running
      tookOverBackgroundWindow = true
      running.windowScene = windowScene
      running.frame = windowScene.coordinateSpace.bounds
      running.makeKeyAndVisible()
      return
    }
    let window = UIWindow(windowScene: windowScene)
    self.window = window
    appDelegate.startReact(in: window, launchOptions: launchOptions)
  }

  // React Native watches the size of the window it started in, which it can't find before a scene exists. After a
  // hand-over it is told through a notification it also re-reads its size for.
  func windowScene(
    _ windowScene: UIWindowScene,
    didUpdate previousCoordinateSpace: UICoordinateSpace,
    interfaceOrientation previousInterfaceOrientation: UIInterfaceOrientation,
    traitCollection previousTraitCollection: UITraitCollection
  ) {
    guard tookOverBackgroundWindow else { return }
    NotificationCenter.default.post(name: UIDevice.orientationDidChangeNotification, object: UIDevice.current)
  }

  func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
    guard let appDelegate = UIApplication.shared.delegate as? AppDelegate else { return }
    for context in URLContexts {
      forward(context, to: appDelegate)
    }
  }

  func windowScene(
    _ windowScene: UIWindowScene,
    performActionFor shortcutItem: UIApplicationShortcutItem,
    completionHandler: @escaping (Bool) -> Void
  ) {
    completionHandler(handleHomeScreenShortcut(shortcutItem))
  }

  private func handleHomeScreenShortcut(_ shortcut: UIApplicationShortcutItem) -> Bool {
    guard let action = DayframeHomeScreenTimerAction(rawValue: shortcut.type) else { return false }
    action.submit()
    return true
  }

  func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
    let application = UIApplication.shared
    guard let appDelegate = application.delegate as? AppDelegate else { return }
    _ = appDelegate.application(application, continue: userActivity, restorationHandler: { _ in })
  }

  // Expo SDK 56 forwards these delegate callbacks to its subscribers. UIKit
  // calls the scene delegate for them once the app adopts scenes.
  func sceneDidBecomeActive(_ scene: UIScene) {
    let application = UIApplication.shared
    (application.delegate as? AppDelegate)?.applicationDidBecomeActive(application)
  }

  func sceneWillResignActive(_ scene: UIScene) {
    let application = UIApplication.shared
    (application.delegate as? AppDelegate)?.applicationWillResignActive(application)
  }

  func sceneWillEnterForeground(_ scene: UIScene) {
    let application = UIApplication.shared
    (application.delegate as? AppDelegate)?.applicationWillEnterForeground(application)
  }

  func sceneDidEnterBackground(_ scene: UIScene) {
    let application = UIApplication.shared
    (application.delegate as? AppDelegate)?.applicationDidEnterBackground(application)
  }

  private func forward(_ context: UIOpenURLContext, to appDelegate: AppDelegate) {
    var options: [UIApplication.OpenURLOptionsKey: Any] = [.openInPlace: context.options.openInPlace]
    options[.sourceApplication] = context.options.sourceApplication
    options[.annotation] = context.options.annotation
    _ = appDelegate.application(UIApplication.shared, open: context.url, options: options)
  }
}

extension Notification.Name {
  /// Posted when background work is waiting for JavaScript (also by the Apple Health module, by this name).
  static let dayframeNeedsJavaScript = Notification.Name("DayframeNeedsJavaScript")
}

private extension DayframeHomeScreenTimerAction {
  var shortcutItem: UIApplicationShortcutItem {
    let title: String
    let symbol: String
    switch self {
    case .start:
      title = NSLocalizedString("Start a block", comment: "Home Screen timer action")
      symbol = "play.fill"
    case .stop:
      title = NSLocalizedString("Stop running block", comment: "Home Screen timer action")
      symbol = "stop.fill"
    }
    return UIApplicationShortcutItem(
      type: rawValue,
      localizedTitle: title,
      localizedSubtitle: nil,
      icon: UIApplicationShortcutIcon(systemImageName: symbol),
      userInfo: nil
    )
  }
}

/// expo-sqlite keeps every Dayframe database (the Location, Health and Review journals and outboxes)
/// in `Documents/SQLite`, which iCloud and computer backups include. They hold precise location and
/// Health data that logout and Delete recent evidence must be able to remove, so the folder is kept out
/// of backups (stability audit 22 Oct 2026, location-5), before JavaScript can open a database. iOS
/// applies a folder's exclusion to everything inside it; this runs at every launch, background ones too.
private enum DayframeLocalDatabaseBackup {
  static func exclude() {
    guard let documents = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first else { return }
    var directory = documents.appendingPathComponent("SQLite", isDirectory: true)
    do {
      try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
      var values = URLResourceValues()
      values.isExcludedFromBackup = true
      try directory.setResourceValues(values)
    } catch {
      // Best effort: the next launch tries again.
    }
  }
}

/// The app's assertion for `DayframeSharedFileLock`: a finite UIKit background task. Its expiry goes
/// through `DayframeSharedFileLockAssertion.expire()`, which releases a held lock before the task ends;
/// the identifier is ended exactly once, even when the expiry races the begin.
private enum DayframeSharedFileLockBackgroundTask {
  static func begin(name: String) -> DayframeSharedFileLockAssertion? {
    let identifier = Identifier()
    let assertion = DayframeSharedFileLockAssertion { identifier.end() }
    let granted = UIApplication.shared.beginBackgroundTask(withName: name) { assertion.expire() }
    guard granted != .invalid else {
      return nil
    }
    identifier.set(granted)
    return assertion
  }

  private final class Identifier: @unchecked Sendable {
    private let lock = NSLock()
    private var value: UIBackgroundTaskIdentifier = .invalid
    private var ended = false

    func set(_ granted: UIBackgroundTaskIdentifier) {
      let endNow = lock.withLock { () -> Bool in
        if ended { return true }
        value = granted
        return false
      }
      if endNow { UIApplication.shared.endBackgroundTask(granted) }
    }

    func end() {
      let current = lock.withLock { () -> UIBackgroundTaskIdentifier in
        ended = true
        defer { value = .invalid }
        return value
      }
      if current != .invalid { UIApplication.shared.endBackgroundTask(current) }
    }
  }
}

class ReactNativeDelegate: ExpoReactNativeFactoryDelegate {
  // Extension point for config-plugins

  override func sourceURL(for bridge: RCTBridge) -> URL? {
    // needed to return the correct URL for expo-dev-client.
    bridge.bundleURL ?? bundleURL()
  }

  override func bundleURL() -> URL? {
#if DEBUG
    return RCTBundleURLProvider.sharedSettings().jsBundleURL(forBundleRoot: ".expo/.virtual-metro-entry")
#else
    return Bundle.main.url(forResource: "main", withExtension: "jsbundle")
#endif
  }
}
