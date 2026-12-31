import Foundation
import React
import UIKit
import WatchConnectivity

@objc(DayframeWatchBridge)
final class DayframeWatchBridge: RCTEventEmitter {
  override static func requiresMainQueueSetup() -> Bool { true }
  override func supportedEvents() -> [String] { ["dayframeWatchTimerCommand", "dayframeWatchServerTimer"] }

  override func startObserving() {
    Task { @MainActor [weak self] in DayframeWatchPhoneLink.shared.emitter = self }
  }

  // React going away (a reload, or the process ending) is not a sign-out: the Watch keeps the last
  // state it was sent. Sign-out is published explicitly with a nil owner.
  override func stopObserving() {
    Task { @MainActor [weak self] in
      let link = DayframeWatchPhoneLink.shared
      if let self, link.emitter === self { link.reactDetached() }
    }
  }

  /// React calls this only once it knows who is signed in: a nil owner means signed out.
  /// `identityKnown`: React has read which temporary IDs its synced blocks had, so no `aliasId` means none.
  @objc(updateTimerSnapshot:entryId:startedAt:aliasId:identityKnown:)
  func updateTimerSnapshot(_ ownerKey: String?, entryId: String?, startedAt: String?, aliasId: String?, identityKnown: Bool) {
    Task { @MainActor in
      DayframeWatchPhoneLink.shared.publishFromReact(ownerKey: ownerKey, entryId: entryId, startedAt: startedAt, aliasId: aliasId,
                                                     identityKnown: identityKnown)
    }
  }

  /// React has refreshed after a timer push (or gave up): the push's background time can end.
  @objc(completeServerTimerRefresh:)
  func completeServerTimerRefresh(_ requestId: String) {
    Task { @MainActor in DayframeWatchPhoneLink.shared.finishRefresh(requestId: requestId, outcome: "refreshed") }
  }

  /// Whether a paired Watch has Dayframe installed, so the iPhone registers for timer pushes only then.
  @objc(watchAppInstalled:rejecter:)
  func watchAppInstalled(_ resolve: @escaping RCTPromiseResolveBlock, rejecter reject: RCTPromiseRejectBlock) {
    Task { @MainActor in resolve(DayframeWatchPhoneLink.shared.watchAppInstalled) }
  }

  @objc(updateTimerDisplay:)
  func updateTimerDisplay(_ display: NSDictionary?) {
    let value = display as? [String: Any]
    Task { @MainActor in DayframeWatchPhoneLink.shared.setDisplay(value) }
  }

  @objc(completeTimerCommand:nextTimer:)
  func completeTimerCommand(_ requestId: String, nextTimer: NSDictionary?) {
    let value = nextTimer as? [String: Any]
    Task { @MainActor in
      DayframeWatchPhoneLink.shared.complete(requestId: requestId, nextTimer: value)
    }
  }
}

@MainActor
final class DayframeWatchPhoneLink: NSObject, WCSessionDelegate {
  static let shared = DayframeWatchPhoneLink()
  weak var emitter: DayframeWatchBridge?
  private var session: WCSession?
  private var ownerKey: String?
  private var snapshot: [String: Any] = ["dayframeWatchVersion": 1]
  private var contextOrder = Date().timeIntervalSince1970
  private var complicationRevision: UUID?
  private var sentComplicationRevision: UUID?
  private var summaryOnly = false
  // What the Watch draws around the timer (activity, colours, today's strip). Never part of the
  // revision: it changes on the minute, and a Start or Stop the Watch sent must stay valid.
  private var display: [String: Any]?
  private var consumedRevision: String?
  private var pending: (id: String, revision: String, reply: ([String: Any]) -> Void)?
  /// React has published who is signed in during this process. Until then the state is the one saved
  /// by the last process (or a server push), and Watch commands wait: there is no one to carry them out.
  private var reactConfirmed = false
  /// Server time of the newest timer push applied, so an older push arriving late never wins.
  private var serverAsOf: Double = 0
  private var restored = false

  var watchAppInstalled: Bool {
    guard let session, session.activationState == .activated else { return false }
    return session.isPaired && session.isWatchAppInstalled
  }

  func activate() {
    guard WCSession.isSupported(), session == nil else { return }
    restore()
    let session = WCSession.default
    self.session = session
    session.delegate = self
    session.activate()
  }

  func publishFromReact(ownerKey: String?, entryId: String?, startedAt: String?, aliasId: String?, identityKnown: Bool) {
    let becameReady = !reactConfirmed && ownerKey != nil
    reactConfirmed = ownerKey != nil
    // React's state is now at least this fresh: a push read before it can't override it later.
    // (Device time against server time: close enough for a push iOS delayed.)
    if ownerKey != nil { serverAsOf = max(serverAsOf, Date().timeIntervalSince1970 * 1000) }
    setSnapshot(ownerKey: ownerKey, entryId: entryId, startedAt: startedAt, aliasId: aliasId, identityKnown: identityKnown)
    // Even when the state is unchanged, tell the Watch: a Stop it is holding can be sent now.
    if becameReady {
      contextOrder = max(contextOrder.nextUp, Date().timeIntervalSince1970)
      sendSnapshot()
    }
  }

  func reactDetached() {
    emitter = nil
    reactConfirmed = false
  }

  /// A push that arrived while Dayframe was in front: React owns the timer then, but the push still
  /// counts as seen, so a delayed one can't later undo what React published after it.
  func noteServerTimer(_ payload: [AnyHashable: Any]) {
    guard let asOf = (payload["asOf"] as? NSNumber)?.doubleValue, asOf.isFinite else { return }
    serverAsOf = max(serverAsOf, asOf)
  }

  /// A silent timer push. In front, React owns the timer and the push only advances the mark. In the
  /// background it is applied for the Watch at once; then React, which still has the old timer, is
  /// asked to refresh within the push's background time so Watch commands work again without
  /// opening the iPhone. `done` runs when React has refreshed, or after 25 seconds.
  func handleServerTimerPush(_ payload: [AnyHashable: Any], inFront: Bool,
                             done: @escaping (UIBackgroundFetchResult) -> Void) {
    if inFront {
      noteServerTimer(payload)
      DayframeWatchPushLog.record(payload, outcome: "inFront")
      done(.noData)
      return
    }
    let changed = applyServerTimer(payload)
    let accountMatches = (payload["workspaceId"] as? String).flatMap { workspaceId in
      (payload["userId"] as? String).map { ownerKey?.hasPrefix("\(workspaceId):\($0):") == true }
    } ?? false
    DayframeWatchPushLog.record(payload, outcome: changed ? "applied" : (accountMatches ? "same" : "ignored"))
    let result: UIBackgroundFetchResult = changed ? .newData : .noData
    guard accountMatches, let emitter else {
      whenDelivered { done(result) }
      return
    }
    let requestId = UUID().uuidString
    refreshWaits[requestId] = { done(result) }
    emitter.sendEvent(withName: "dayframeWatchServerTimer", body: ["requestId": requestId])
    Task { @MainActor [weak self] in
      try? await Task.sleep(nanoseconds: 25_000_000_000)
      self?.finishRefresh(requestId: requestId, outcome: "refreshTimedOut")
    }
  }

  private var refreshWaits: [String: () -> Void] = [:]

  func finishRefresh(requestId: String, outcome: String) {
    guard let wait = refreshWaits.removeValue(forKey: requestId) else { return }
    DayframeWatchPushLog.record(nil, outcome: outcome)
    whenDelivered(wait)
  }

  /// A silent push from the server with the account's current timer: a Start, Stop or edit made on
  /// the web or another device while this app was suspended. Applied for the signed-in account only.
  func applyServerTimer(_ payload: [AnyHashable: Any]) -> Bool {
    guard payload["kind"] as? String == "timer-sync",
          let workspaceId = payload["workspaceId"] as? String, let userId = payload["userId"] as? String,
          let asOf = (payload["asOf"] as? NSNumber)?.doubleValue, asOf.isFinite,
          let ownerKey, ownerKey.hasPrefix("\(workspaceId):\(userId):"),
          pending == nil, asOf > serverAsOf
    else { return false }
    let entryId = payload["entryId"] as? String
    let startedAt = payload["startedAt"] as? String
    guard (entryId == nil) == (startedAt == nil) else { return false }
    serverAsOf = asOf
    let changed = entryId != snapshot["entryId"] as? String || startedAt != snapshot["startedAt"] as? String
    let pushedDisplay = serverDisplay(payload, entryId: entryId, at: Date(timeIntervalSince1970: asOf / 1000))
    if changed {
      // React (suspended in the background) still holds the old timer, so it can't carry out a
      // Watch command against this one. Commands wait until React has refreshed and published again.
      reactConfirmed = false
      // First, so the Watch gets the timer, its activity and today's total in one transfer.
      if var pushedDisplay {
        pushedDisplay["measuredAt"] = asOf / 1000
        display = pushedDisplay
      }
      setSnapshot(ownerKey: ownerKey, entryId: entryId, startedAt: startedAt)
    } else if let pushedDisplay, (payload["display"] as? [String: Any])?["todaySeconds"] is NSNumber {
      // Only a push with a total: a Live Activity's relay knows less than what React may have sent.
      setDisplay(pushedDisplay)
      save()
    } else {
      save()
    }
    return changed
  }

  /// The Watch's display after a server push: the pushed name, colours and total over the goal and strip
  /// last sent. Time gained since then goes to the activity that was running, until React sends the real
  /// strip. Nil for a push without a display (an older server).
  private func serverDisplay(_ payload: [AnyHashable: Any], entryId: String?, at: Date) -> [String: Any]? {
    guard let pushed = (payload["display"] as? [String: Any]).map(Self.propertyListSafe) else { return nil }
    let measuredAt = (display?["measuredAt"] as? NSNumber).map { Date(timeIntervalSince1970: $0.doubleValue) }
    let sameDay = measuredAt.map { Calendar.current.isDate($0, inSameDayAs: at) } ?? false
    let wasRunning = snapshot["entryId"] != nil
    var segments = sameDay ? display?["segments"] as? [[String: Any]] ?? [] : []
    let before = sameDay ? (display?["todaySeconds"] as? NSNumber)?.intValue ?? 0 : 0
    let since = sameDay ? measuredAt ?? at : Calendar.current.startOfDay(for: at)
    let counted = before + (wasRunning && display != nil ? max(0, Int(at.timeIntervalSince(since))) : 0)
    let total = ((pushed["todaySeconds"] as? NSNumber)?.intValue ?? counted) / 60 * 60

    let shown = segments.reduce(0) { $0 + (($1["seconds"] as? NSNumber)?.intValue ?? 0) }
    if wasRunning, total - shown >= 60 {
      let fill = display?["activityFill"] as? String ?? "#9AA2B4"
      let index = segments.firstIndex { $0["fill"] as? String == fill } ?? (segments.count >= 4 ? segments.count - 1 : nil)
      if let index {
        segments[index]["seconds"] = ((segments[index]["seconds"] as? NSNumber)?.intValue ?? 0) + total - shown
      } else {
        segments.append(["fill": fill, "seconds": total - shown])
      }
    }

    var next: [String: Any] = ["todaySeconds": total, "segments": segments]
    next["goalSeconds"] = display?["goalSeconds"]
    if let entryId {
      next["entryId"] = entryId
      for key in ["title", "activityName", "activityFill", "activityText"] { next[key] = pushed[key] }
    }
    return next
  }

  /// `aliasId`: the temporary ID this block had on the iPhone until it synced. A Stop the Watch holds may still
  /// name it, so it travels with the block's real ID. Until React has said whether the block shown now is the
  /// one shown before under a temporary ID, that ID travels as `unresolvedId`: the Watch keeps its Stop.
  func setSnapshot(ownerKey: String?, entryId: String?, startedAt: String?, aliasId: String? = nil, identityKnown: Bool = false) {
    let ownerChanged = ownerKey != self.ownerKey
    let alias = ownerChanged || entryId == nil ? aliasId : aliasId ?? knownAlias(entryId: entryId, startedAt: startedAt)
    let unresolved = alias != nil || identityKnown || Self.account(ownerKey) != Self.account(self.ownerKey)
      ? nil : unresolvedId(entryId: entryId)
    if !ownerChanged,
       entryId == snapshot["entryId"] as? String,
       startedAt == snapshot["startedAt"] as? String,
       alias == snapshot["aliasId"] as? String,
       unresolved == snapshot["unresolvedId"] as? String { return }
    if ownerChanged || startedAt != snapshot["startedAt"] as? String {
      summaryOnly = false
      complicationRevision = UUID()
    }
    self.ownerKey = ownerKey
    if ownerChanged || ownerKey == nil { display = nil }
    var state: [String: Any] = ["dayframeWatchVersion": 1]
    if ownerKey != nil {
      state["revision"] = UUID().uuidString
      if let entryId, let startedAt {
        state["entryId"] = entryId
        state["startedAt"] = startedAt
        if alias != entryId { state["aliasId"] = alias }
        state["unresolvedId"] = unresolved
      }
    }
    snapshot = state
    contextOrder = max(contextOrder.nextUp, Date().timeIntervalSince1970)
    save()
    sendSnapshot()
    if ownerChanged, let pending { complete(requestId: pending.id, nextTimer: nil) }
  }

  /// A push can name the block's real ID before React has matched it: the same start as the one shown under a
  /// temporary ID is that block.
  private func knownAlias(entryId: String?, startedAt: String?) -> String? {
    guard let entryId, let shown = snapshot["entryId"] as? String else { return nil }
    if shown == entryId { return snapshot["aliasId"] as? String }
    guard !DayframeShortcutDirectEventClient.isCanonicalEntryId(shown),
          DayframeShortcutDirectEventClient.isCanonicalEntryId(entryId),
          let before = Self.instant(snapshot["startedAt"] as? String), let now = Self.instant(startedAt),
          abs(before.timeIntervalSince(now)) < 0.001
    else { return nil }
    return shown
  }

  /// The temporary ID shown before a real one that nothing has matched to it. Its start may have been edited
  /// elsewhere, so a different start is not a different block.
  private func unresolvedId(entryId: String?) -> String? {
    guard let entryId, let shown = snapshot["entryId"] as? String,
          DayframeShortcutDirectEventClient.isCanonicalEntryId(entryId) else { return nil }
    return DayframeShortcutDirectEventClient.isCanonicalEntryId(shown) ? snapshot["unresolvedId"] as? String : shown
  }

  /// The workspace and person in an owner key, without its sign-in count.
  private static func account(_ ownerKey: String?) -> String? {
    ownerKey.map { $0.split(separator: ":").prefix(2).joined(separator: ":") }
  }

  private static func instant(_ value: String?) -> Date? {
    guard let value else { return nil }
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return formatter.date(from: value) ?? ISO8601DateFormatter().date(from: value)
  }

  func setDisplay(_ value: [String: Any]?) {
    let next = ownerKey == nil ? nil : value.map(Self.propertyListSafe)
    let now = Date()
    var previous = display
    let measuredAt = (previous?.removeValue(forKey: "measuredAt") as? NSNumber)?.doubleValue
    if next.map({ $0 as NSDictionary }) == previous.map({ $0 as NSDictionary }),
       measuredAt.map({ Calendar.current.isDate(Date(timeIntervalSince1970: $0), inSameDayAs: now) }) ?? (next == nil) { return }

    // A saved visit, Health import or correction can change Today without a timer transition.
    // Give these changes a face transfer without invalidating pending Start/Stop commands.
    if Self.needsFaceTransfer(previous, next, measuredAt: measuredAt, now: now,
                              running: snapshot["entryId"] != nil),
       complicationRevision == sentComplicationRevision || summaryOnly {
      complicationRevision = UUID()
      summaryOnly = true
    }
    display = next
    display?["measuredAt"] = now.timeIntervalSince1970
    contextOrder = max(contextOrder.nextUp, Date().timeIntervalSince1970)
    save()
    sendSnapshot()
  }

  // MARK: Saved state

  static func needsFaceTransfer(_ previous: [String: Any]?, _ next: [String: Any]?,
                                measuredAt: Double?, now: Date, running: Bool) -> Bool {
    guard running, let previous, let next, let measuredAt,
          let before = (previous["todaySeconds"] as? NSNumber)?.doubleValue,
          let after = (next["todaySeconds"] as? NSNumber)?.doubleValue else { return true }
    let date = Date(timeIntervalSince1970: measuredAt)
    guard Calendar.current.isDate(date, inSameDayAs: now),
          previous["entryId"] as? String == next["entryId"] as? String,
          previous["activityFill"] as? String == next["activityFill"] as? String,
          previous["activityName"] as? String == next["activityName"] as? String,
          previous["title"] as? String == next["title"] as? String,
          previous["goalSeconds"] as? Int == next["goalSeconds"] as? Int else { return true }
    // Both totals are rounded to whole minutes. Ordinary elapsed time travels by context only.
    return abs(after - before - now.timeIntervalSince(date)) > 90
  }

  /// The last state sent to the Watch, kept in the app's own container (never the App Group) so a
  /// cold start, including a background wake from the Watch, answers with it instead of "no account".
  private static let storeKey = "dayframe.watch-link.state"

  private struct Saved: Codable {
    let ownerKey: String
    let entryId: String?
    let startedAt: String?
    var aliasId: String?
    var unresolvedId: String?
    let display: Data?
    let serverAsOf: Double
  }

  private var lastSaved: Data?

  private func save() {
    guard let ownerKey else {
      if lastSaved != nil || restored {
        UserDefaults.standard.removeObject(forKey: Self.storeKey)
        lastSaved = nil
        restored = false
      }
      return
    }
    let displayData = display.flatMap {
      try? PropertyListSerialization.data(fromPropertyList: $0, format: .binary, options: 0)
    }
    let saved = Saved(ownerKey: ownerKey, entryId: snapshot["entryId"] as? String,
                      startedAt: snapshot["startedAt"] as? String,
                      aliasId: snapshot["aliasId"] as? String, unresolvedId: snapshot["unresolvedId"] as? String, display: displayData, serverAsOf: serverAsOf)
    guard let data = try? JSONEncoder().encode(saved), data != lastSaved else { return }
    UserDefaults.standard.set(data, forKey: Self.storeKey)
    lastSaved = data
  }

  private func restore() {
    guard let data = UserDefaults.standard.data(forKey: Self.storeKey),
          let saved = try? JSONDecoder().decode(Saved.self, from: data),
          (saved.entryId == nil) == (saved.startedAt == nil)
    else { return }
    restored = true
    lastSaved = data
    ownerKey = saved.ownerKey
    serverAsOf = saved.serverAsOf
    display = saved.display.flatMap {
      try? PropertyListSerialization.propertyList(from: $0, format: nil) as? [String: Any]
    }
    // A new revision: a command the Watch sent to the previous process can't be taken as current.
    var state: [String: Any] = ["dayframeWatchVersion": 1, "revision": UUID().uuidString]
    if let entryId = saved.entryId, let startedAt = saved.startedAt {
      state["entryId"] = entryId
      state["startedAt"] = startedAt
      state["aliasId"] = saved.aliasId
      state["unresolvedId"] = saved.unresolvedId
    }
    snapshot = state
  }

  /// A Stop pressed on the Watch while the iPhone was out of reach, sent once it is back. It carries no
  /// revision (a relaunched iPhone has a new one); the block id decides: it stops only the block it was
  /// pressed for, at the time it was pressed, and only while that block is still running.
  private func receiveQueuedStop(_ message: [String: Any], replyHandler: @escaping ([String: Any]) -> Void) {
    guard let entryId = message["entryId"] as? String, !entryId.isEmpty,
          let stoppedAt = message["stoppedAt"] as? String,
          let requestId = message["requestId"] as? String, UUID(uuidString: requestId) != nil
    else {
      replyHandler(["accepted": false, "snapshot": context])
      return
    }
    // Signed out, still loading, or busy with another Watch command: the Watch keeps it and asks again.
    guard pending == nil, reactConfirmed, let emitter, ownerKey != nil, let revision = snapshot["revision"] as? String else {
      if self.emitter == nil { NotificationCenter.default.post(name: .dayframeNeedsJavaScript, object: nil) }
      replyHandler(["notReady": true, "snapshot": context])
      return
    }
    // Not matched to a synced block yet: React says which one it is as soon as it has refreshed.
    if entryId == snapshot["unresolvedId"] as? String {
      replyHandler(["notReady": true, "snapshot": context])
      return
    }
    guard let running = snapshot["entryId"] as? String, entryId == running || entryId == snapshot["aliasId"] as? String else {
      replyHandler(["accepted": false, "snapshot": context])
      return
    }
    pending = (requestId, revision, replyHandler)
    emitter.sendEvent(withName: "dayframeWatchTimerCommand",
                      body: commandBody(["requestId": requestId, "action": "stop", "entryId": running, "stoppedAt": stoppedAt]))
  }

  /// Names the signed-in account this command was accepted for: another account may be current by the time
  /// JavaScript handles it, and must not get the block.
  private func commandBody(_ command: [String: Any]) -> [String: Any] {
    var body = command
    body["ownerKey"] = ownerKey
    return body
  }

  /// WatchConnectivity only carries property-list values. A JS `null` arrives as NSNull, and one
  /// NSNull fails the whole reply or application context, so absent fields are left out instead.
  private static func propertyListSafe(_ value: [String: Any]) -> [String: Any] {
    var safe: [String: Any] = [:]
    for (key, item) in value {
      if let cleaned = propertyListSafeValue(item) { safe[key] = cleaned }
    }
    return safe
  }

  private static func propertyListSafeValue(_ value: Any) -> Any? {
    switch value {
    case is NSNull: return nil
    case let dictionary as [String: Any]: return propertyListSafe(dictionary)
    case let array as [Any]: return array.compactMap(propertyListSafeValue)
    case is String, is NSNumber, is Date, is Data: return value
    default: return nil
    }
  }

  /// The snapshot plus the display, as the Watch receives it in every context and reply.
  private var context: [String: Any] {
    var value = timerContext
    if let display { value["display"] = display }
    return value
  }

  private var timerContext: [String: Any] {
    var value = snapshot
    value["contextOrder"] = contextOrder
    return value
  }

  func complete(requestId: String, nextTimer: [String: Any]?) {
    guard let pending, pending.id == requestId else { return }
    self.pending = nil
    let entryId = nextTimer?["entryId"] as? String
    let startedAt = nextTimer?["startedAt"] as? String
    let accepted = ownerKey != nil && nextTimer?["ownerKey"] as? String == ownerKey &&
      (entryId == nil) == (startedAt == nil)
    if accepted {
      consumedRevision = pending.revision
      // An ordinary update may already have published the new state. Otherwise send it as
      // part of this command, before returning the reply, even while React is backgrounded.
      if snapshot["revision"] as? String == pending.revision {
        setSnapshot(ownerKey: ownerKey, entryId: entryId, startedAt: startedAt, aliasId: nextTimer?["aliasId"] as? String,
                    identityKnown: nextTimer?["identityKnown"] as? Bool ?? false)
      }
    }
    pending.reply(["accepted": accepted, "snapshot": context])
  }

  private func sendSnapshot() {
    guard let session, session.activationState == .activated, session.isPaired else { return }
    guard session.isWatchAppInstalled else {
      sentComplicationRevision = nil
      return
    }
    // The application context remains the latest durable state, even when the Watch face is absent.
    let value = context
    do { try session.updateApplicationContext(value) } catch { try? session.updateApplicationContext(timerContext) }
    // Request timely delivery for a face that's in use. Ordinary minute totals must not use the
    // complication transfer budget. A newer timer state supersedes any outstanding face update.
    guard let complicationRevision, complicationRevision != sentComplicationRevision else { return }
    guard session.isComplicationEnabled, session.remainingComplicationUserInfoTransfers > 0 else { return }
    // Reserve the final transfers for timer changes. Leave a pending timer packet intact.
    if summaryOnly {
      guard session.remainingComplicationUserInfoTransfers > 5 else { return }
    }
    for transfer in session.outstandingUserInfoTransfers where transfer.isCurrentComplicationInfo && !summaryOnly {
      transfer.cancel()
    }
    session.transferCurrentComplicationUserInfo(value)
    sentComplicationRevision = complicationRevision
  }

  nonisolated func session(_ session: WCSession, activationDidCompleteWith activationState: WCSessionActivationState, error: Error?) {
    Task { @MainActor in
      self.sendSnapshot()
      self.finishActivationWaits()
    }
  }

  /// Runs `done` once the Watch session can carry the current state (or after a short wait), so a push
  /// that cold-launched the app keeps the process alive until the state has been handed to the system.
  func whenDelivered(_ done: @escaping () -> Void) {
    guard let session, session.activationState != .activated else {
      done()
      return
    }
    activationWaits.append(done)
    Task { @MainActor [weak self] in
      try? await Task.sleep(nanoseconds: 5_000_000_000)
      self?.finishActivationWaits()
    }
  }

  private var activationWaits: [() -> Void] = []

  private func finishActivationWaits() {
    let waits = activationWaits
    activationWaits = []
    waits.forEach { $0() }
  }

  // The iPhone can already have a timer snapshot when the Watch app finishes installing.
  nonisolated func sessionWatchStateDidChange(_ session: WCSession) {
    Task { @MainActor in self.sendSnapshot() }
  }

  nonisolated func sessionDidBecomeInactive(_ session: WCSession) {}

  nonisolated func sessionDidDeactivate(_ session: WCSession) {
    session.activate()
  }

  nonisolated func session(_ session: WCSession, didReceiveMessage message: [String: Any],
                           replyHandler: @escaping ([String: Any]) -> Void) {
    Task { @MainActor in
      if message["dayframeWatchVersion"] as? Int == 1, message["action"] as? String == "snapshot" {
        // "busy": a Watch command is still being carried out, so this snapshot may not show it yet.
        replyHandler(["snapshot": self.context, "busy": self.pending != nil])
        return
      }
      if message["dayframeWatchVersion"] as? Int == 1, message["action"] as? String == "queuedStop" {
        self.receiveQueuedStop(message, replyHandler: replyHandler)
        return
      }
      // A saved or pushed state with no signed-in app behind it yet: the Watch keeps a Stop and asks again.
      if self.pending == nil, !self.reactConfirmed || self.emitter == nil, self.ownerKey != nil {
        if self.emitter == nil { NotificationCenter.default.post(name: .dayframeNeedsJavaScript, object: nil) }
        replyHandler(["accepted": false, "notReady": true, "snapshot": self.context])
        return
      }
      let current = self.snapshot["entryId"] as? String
      guard self.pending == nil, let emitter = self.emitter,
            message["dayframeWatchVersion"] as? Int == 1,
            let revision = message["revision"] as? String, revision == self.snapshot["revision"] as? String,
            revision != self.consumedRevision,
            let requestId = message["requestId"] as? String, UUID(uuidString: requestId) != nil,
            let action = message["action"] as? String,
            (action == "start" && current == nil && message["entryId"] == nil ||
             action == "stop" && current != nil && message["entryId"] as? String == current)
      else {
        replyHandler(["accepted": false, "snapshot": self.context])
        return
      }
      self.pending = (requestId, revision, replyHandler)
      emitter.sendEvent(withName: "dayframeWatchTimerCommand", body: self.commandBody(message))
    }
  }
}

/// The last 20 timer pushes this iPhone received and what it did with each, for Sync help's
/// diagnostics export. Times only: no account or block identifiers.
enum DayframeWatchPushLog {
  private static let key = "dayframe.watch-link.push-log"
  private static let limit = 20

  static func record(_ payload: [AnyHashable: Any]?, outcome: String) {
    var entry: [String: Any] = ["receivedAt": ISO8601DateFormatter().string(from: Date()), "outcome": outcome]
    if let asOf = (payload?["asOf"] as? NSNumber)?.doubleValue {
      entry["sentAt"] = ISO8601DateFormatter().string(from: Date(timeIntervalSince1970: asOf / 1000))
    }
    if let payload { entry["running"] = payload["entryId"] is String }
    var entries = read()
    entries.append(entry)
    UserDefaults.standard.set(Array(entries.suffix(limit)), forKey: key)
  }

  static func read() -> [[String: Any]] {
    UserDefaults.standard.array(forKey: key) as? [[String: Any]] ?? []
  }

  static func clear() {
    UserDefaults.standard.removeObject(forKey: key)
  }
}
