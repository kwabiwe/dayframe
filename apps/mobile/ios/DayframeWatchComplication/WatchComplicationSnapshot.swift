import Foundation

enum WatchComplicationSnapshot: Codable, Equatable {
  case idle
  case running(startedAt: Date, title: String?)

  static let kind = "DayframeTimer"

  static var fileURL: URL? {
    guard let bundleID = Bundle.main.bundleIdentifier,
          let group = Bundle.main.object(forInfoDictionaryKey: "DayframeWatchComplicationGroup") as? String,
          let identity = ["com.layereight.dayframe", "com.layereight.dayframe.staging"].first(where: {
            bundleID == "\($0).watchkitapp" || bundleID == "\($0).watchkitapp.timercomplication"
          }),
          group == "group.\(identity).watch"
    else { return nil }
    return FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group)?
      .appendingPathComponent("timer-complication.json")
  }

  static func load(from url: URL?) -> Self? {
    guard let url, let data = try? Data(contentsOf: url) else { return nil }
    return try? JSONDecoder().decode(Self.self, from: data)
  }

  /// The Watch app is the sole writer. Atomic replacement lets WidgetKit read independently.
  @discardableResult
  static func store(_ snapshot: Self?, at url: URL?) -> Bool {
    guard let url else { return false }
    do {
      if let snapshot {
        guard load(from: url) != snapshot else { return false }
        try JSONEncoder().encode(snapshot).write(to: url, options: .atomic)
      } else {
        try FileManager.default.removeItem(at: url)
      }
      return true
    } catch {
      return false
    }
  }
}
