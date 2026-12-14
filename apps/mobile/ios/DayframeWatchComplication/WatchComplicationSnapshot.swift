import Foundation

/// Today's covered time as the iPhone last reported it. The complication counts on from `asOf` by
/// itself while a block runs, so the Watch app only rewrites this when something really changes.
struct WatchComplicationDay: Codable, Equatable {
  struct Segment: Codable, Equatable {
    let fill: String
    let seconds: Int
  }

  /// Covered seconds today at `asOf`, the running block included up to then.
  let seconds: Int
  let asOf: Date
  let goalSeconds: Int?
  let segments: [Segment]

  /// Today's total at `date`. A running block keeps adding to it; past midnight only the part of the
  /// running block since midnight counts.
  func seconds(at date: Date, runningSince start: Date?, calendar: Calendar = .current) -> Int {
    guard calendar.isDate(asOf, inSameDayAs: date) else {
      guard let start else { return 0 }
      return max(0, Int(date.timeIntervalSince(max(start, calendar.startOfDay(for: date)))))
    }
    return seconds + (start == nil ? 0 : max(0, Int(date.timeIntervalSince(asOf))))
  }

  /// Seconds the running block has added since `asOf` (drawn after the segments), or 0.
  func growth(at date: Date, runningSince start: Date?, calendar: Calendar = .current) -> Int {
    guard let start else { return 0 }
    guard calendar.isDate(asOf, inSameDayAs: date) else {
      return max(0, Int(date.timeIntervalSince(max(start, calendar.startOfDay(for: date)))))
    }
    return max(0, Int(date.timeIntervalSince(asOf)))
  }

  /// The segments drawn at `date`: none once the day they describe has passed.
  func segments(at date: Date, calendar: Calendar = .current) -> [Segment] {
    calendar.isDate(asOf, inSameDayAs: date) ? segments : []
  }
}

enum WatchComplicationSnapshot: Codable, Equatable {
  // Optional presentation fields let snapshots written by older builds still decode.
  case idle(today: WatchComplicationDay? = nil)
  case running(startedAt: Date, title: String?, today: WatchComplicationDay? = nil, activityFill: String? = nil)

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

  var today: WatchComplicationDay? {
    switch self {
    case .idle(let today), .running(_, _, let today, _): return today
    }
  }

  var runningSince: Date? {
    if case .running(let start, _, _, _) = self { return start }
    return nil
  }

  var activityFill: String? {
    if case .running(_, _, _, let fill) = self { return fill }
    return nil
  }

  /// Reuse an equivalent timer, activity colour, goal, strip and total within 90 seconds.
  func matches(_ other: Self, at date: Date) -> Bool {
    switch (self, other) {
    case (.idle(let a?), .idle(let b?)):
      // Neither idle family counts forward. Even one minute or a redistribution matters.
      return Calendar.current.isDate(a.asOf, inSameDayAs: b.asOf)
        && a.seconds == b.seconds && a.goalSeconds == b.goalSeconds && a.segments == b.segments
    case (.idle(nil), .idle(nil)): return true
    case (.running(let a, let titleA, _, let fillA), .running(let b, let titleB, _, let fillB))
      where a == b && titleA == titleB && fillA == fillB: break
    default: return false
    }
    switch (today, other.today) {
    case (nil, nil): return true
    case (let a?, let b?):
      return a.goalSeconds == b.goalSeconds
        && a.segments(at: date).map(\.fill) == b.segments(at: date).map(\.fill)
        && abs(a.seconds(at: date, runningSince: runningSince) - b.seconds(at: date, runningSince: other.runningSince)) <= 90
    default: return false
    }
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
