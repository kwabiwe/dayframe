import ActivityKit
import Foundation
import UIKit

/// Live Activities the server starts by push, for a block begun where this app can't show it: the web, or
/// a Watch Start while the iPhone is in the background. iOS lets an app start one itself only in front.
/// React may not be running, so the token and the new Activity are looked after natively.
enum DayframeLiveActivityStartPush {
  /// Never in the App Group: only this app registers it.
  private static let tokenKey = "dayframe.live-activity.start-token"
  private static let idPrefix = "push:"

  static var token: String? { UserDefaults.standard.string(forKey: tokenKey) }

  @MainActor private static var observing = false
  @MainActor private static var adopting: Set<String> = []

  @MainActor
  static func observe() {
    guard #available(iOS 17.2, *), !observing else { return }
    observing = true
    Task {
      for await data in Activity<DayframeTimerAttributes>.pushToStartTokenUpdates {
        let value = data.map { String(format: "%02x", $0) }.joined()
        if value != token { UserDefaults.standard.set(value, forKey: tokenKey) }
      }
    }
    Task {
      for await activity in Activity<DayframeTimerAttributes>.activityUpdates {
        Task { await adopt(activity) }
      }
    }
    // One that arrived before this process was watching, or whose registration did not finish.
    for activity in Activity<DayframeTimerAttributes>.activities where activity.content.state.canStop != true {
      Task { await adopt(activity) }
    }
  }

  /// The server time in a pushed Activity's id, or nil for one this app started.
  static func pushedAt(_ id: String) -> Double? {
    guard id.hasPrefix(idPrefix) else { return nil }
    return id.dropFirst(idPrefix.count).split(separator: ":").first.flatMap { Double($0) }
  }

  @available(iOS 17.2, *)
  @MainActor
  private static func adopt(_ activity: Activity<DayframeTimerAttributes>) async {
    guard let pushedAt = pushedAt(activity.attributes.id), let entryId = activity.attributes.entryId,
          activity.activityState == .active, activity.content.state.isRunning,
          adopting.insert(activity.id).inserted
    else { return }
    defer { adopting.remove(activity.id) }

    // The app was in front and showed this block itself first: keep that one.
    let shown = Activity<DayframeTimerAttributes>.activities.contains {
      $0.id != activity.id && $0.attributes.entryId == entryId && $0.activityState == .active && $0.content.state.isRunning
    }
    if shown {
      _ = await DayframeLiveActivityController.stop(activityIds: [activity.id])
      return
    }
    // Sent before a sign-out (or an account change) and shown after it: nobody signed in here owns it.
    guard let context = DayframeShortcutRuntimeContextStore.current(), owns(context, activity) else {
      _ = await DayframeLiveActivityController.stop(activityIds: [activity.id])
      return
    }

    var background = UIBackgroundTaskIdentifier.invalid
    background = UIApplication.shared.beginBackgroundTask(withName: "Live Activity start") {
      UIApplication.shared.endBackgroundTask(background)
      background = .invalid
    }
    defer { if background != .invalid { UIApplication.shared.endBackgroundTask(background) } }

    relayToWatch(activity, entryId: entryId, pushedAt: pushedAt, context: context)

    for delay in [0, 2, 5] {
      if delay > 0 { try? await Task.sleep(for: .seconds(delay)) }
      guard activity.activityState == .active, activity.content.state.isRunning else { return }
      let outcome = await DayframeShortcutDirectEventClient.registerLiveActivity(
        activityId: activity.id, entryId: entryId, context: context
      )
      guard stillSignedIn(context) else {
        _ = await DayframeLiveActivityController.stop(activityIds: [activity.id])
        return
      }
      switch outcome {
      case .registered:
        return
      case .blockEnded:
        // Stopped before this iPhone could register: no push will ever end it.
        _ = await DayframeLiveActivityController.stop(activityIds: [activity.id])
        return
      case .failed:
        continue
      }
    }
  }

  @available(iOS 17.2, *)
  private static func owns(_ context: DayframeShortcutRuntimeContext, _ activity: Activity<DayframeTimerAttributes>) -> Bool {
    guard let ownerId = activity.attributes.ownerId else { return true }
    guard let userId = context.userId, let workspaceId = context.workspaceId else { return false }
    return ownerId == "\(userId):\(workspaceId)"
  }

  /// The same account is still signed in as when `context` was read.
  private static func stillSignedIn(_ context: DayframeShortcutRuntimeContext) -> Bool {
    guard let current = DayframeShortcutRuntimeContextStore.current() else { return false }
    return current.userId == context.userId && current.workspaceId == context.workspaceId && current.apiBase == context.apiBase
  }

  /// iOS wakes the app for a pushed Activity even when it holds back silent pushes, so the Watch hears
  /// about the block this way too. Dated a little earlier than it was sent: the silent push for the same
  /// change, which also has today's total, still applies after it. Applied without
  /// waking React, so it costs no request.
  @available(iOS 17.2, *)
  @MainActor
  private static func relayToWatch(_ activity: Activity<DayframeTimerAttributes>, entryId: String,
                                   pushedAt: Double, context: DayframeShortcutRuntimeContext) {
    let state = activity.content.state
    guard let workspaceId = context.workspaceId, let userId = context.userId, let startedAt = state.startedAt else { return }
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    var display: [String: Any] = [:]
    display["activityName"] = state.categoryName
    display["activityFill"] = state.categoryColor
    if state.title != state.categoryName, state.title != "No activity" { display["title"] = state.title }
    _ = DayframeWatchPhoneLink.shared.applyServerTimer([
      "kind": "timer-sync", "workspaceId": workspaceId, "userId": userId,
      "entryId": entryId, "startedAt": formatter.string(from: startedAt),
      "asOf": pushedAt - 5_000, "display": display
    ])
  }
}
