import SwiftUI
import WidgetKit

private struct TimerEntry: TimelineEntry {
  let date: Date
  let snapshot: WatchComplicationSnapshot?
}

private struct TimerProvider: TimelineProvider {
  func placeholder(in context: Context) -> TimerEntry {
    let now = Date()
    let today = WatchComplicationDay(seconds: 12_300, asOf: now, goalSeconds: 28_800, segments: [
      .init(fill: "#16D2A6", seconds: 4_500), .init(fill: "#FFBD1F", seconds: 1_500), .init(fill: "#3B8BF6", seconds: 5_400)
    ])
    return TimerEntry(date: now, snapshot: .idle(today: today))
  }

  func getSnapshot(in context: Context, completion: @escaping (TimerEntry) -> Void) {
    completion(context.isPreview ? placeholder(in: context) : TimerEntry(date: .now, snapshot: stored))
  }

  /// A running circle only needs the current entry because its clock runs in WidgetKit. The
  /// rectangle adds minute entries for today's total and strip. Other timelines add an entry at midnight.
  func getTimeline(in context: Context, completion: @escaping (Timeline<TimerEntry>) -> Void) {
    let snapshot = stored
    let now = Date()
    let calendar = Calendar.current
    let today = calendar.startOfDay(for: now)
    let tomorrow = calendar.date(byAdding: .day, value: 1, to: today) ?? today.addingTimeInterval(86_400)
    let retry = now.addingTimeInterval(15 * 60)
    // The rectangle shows today's date: every timeline carries an entry at midnight.
    let first = [TimerEntry(date: now, snapshot: snapshot), TimerEntry(date: tomorrow, snapshot: snapshot)]
    guard let snapshot else {
      // A reinstall can request the face before the Watch app receives its first phone snapshot.
      // Recheck shared storage even if WidgetKit coalesces the app's first timeline reload.
      completion(Timeline(entries: first, policy: .after(retry)))
      return
    }
    if let start = snapshot.runningSince {
      guard context.family == .accessoryRectangular, snapshot.today != nil else {
        completion(Timeline(entries: first, policy: .after(retry)))
        return
      }
      let elapsedMinutes = max(0, floor(now.timeIntervalSince(start) / 60))
      let minute = start.addingTimeInterval(elapsedMinutes * 60)
      let entries = [first[0]]
        + (1...15).map { TimerEntry(date: minute.addingTimeInterval(Double($0) * 60), snapshot: snapshot) }
      // Minute entries already carry the right date across midnight, and refresh after a quarter hour.
      completion(Timeline(entries: entries, policy: .atEnd))
    } else if snapshot.today == nil {
      completion(Timeline(entries: first, policy: .after(retry)))
    } else {
      completion(Timeline(entries: first,
                          policy: .after(now.addingTimeInterval(30 * 60))))
    }
  }

  private var stored: WatchComplicationSnapshot? {
    WatchComplicationSnapshot.load(from: WatchComplicationSnapshot.fileURL)
  }
}

/// Dayframe's coral (live recording). On tinted faces `widgetAccentable` turns it into the face's accent.
private let recordingCoral = Color(red: 1, green: 98 / 255, blue: 72 / 255)
private let stripTrack = Color.white.opacity(0.16)

private struct TimerComplicationView: View {
  @Environment(\.widgetFamily) private var family
  let entry: TimerEntry

  var body: some View {
    TimerComplicationFace(family: family, snapshot: entry.snapshot, date: entry.date)
      .containerBackground(for: .widget) { Color.clear }
  }
}

/// The complication's drawing, given its family explicitly (WidgetKit's environment value is read-only).
struct TimerComplicationFace: View {
  let family: WidgetFamily
  let snapshot: WatchComplicationSnapshot?
  let date: Date

  var body: some View {
    if family == .accessoryCircular {
      circular
    } else {
      rectangular
    }
  }

  private var runningSince: Date? { snapshot?.runningSince }
  private var activityColor: Color? { snapshot?.activityFill.flatMap { Color(hex: $0) } }
  private var today: WatchComplicationDay? { snapshot?.today }
  private var todaySeconds: Int? { today?.seconds(at: date, runningSince: runningSince) }

  /// Recording: centred elapsed time with the assigned activity's dot above it. Otherwise today's total
  /// under the Dayframe mark, or the mark alone when there is no total yet.
  private var circular: some View {
    ZStack {
      AccessoryWidgetBackground()
      if let start = runningSince {
        VStack(spacing: 2) {
          activityDot(color: activityColor ?? .clear, size: 5)
          elapsed(since: start, font: .system(size: 16, weight: .bold))
            // WidgetKit stretches the live text to the slot width. Centre the glyphs inside it.
            .multilineTextAlignment(.center)
            .frame(maxWidth: .infinity)
          Color.clear.frame(width: 5, height: 5)
        }
        .padding(.horizontal, 4)
      } else if let seconds = todaySeconds {
        VStack(spacing: 1) {
          DayframeMark().frame(height: 9).foregroundStyle(.secondary)
          Text(Self.compactDuration(seconds))
            .font(.system(size: 15, weight: .bold).monospacedDigit())
            .lineLimit(1)
            .minimumScaleFactor(0.6)
          Text("TODAY").font(.system(size: 8, weight: .semibold)).foregroundStyle(.secondary)
        }
        .padding(.horizontal, 4)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Dayframe, \(Self.duration(seconds)) today")
      } else {
        DayframeMark().frame(height: 22)
          .widgetAccentable()
          .accessibilityLabel(snapshot == nil ? "Dayframe" : "Dayframe, not recording")
      }
    }
  }

  /// Today strip: what is running (or TODAY), then the one number to read, then today's activities
  /// as a strip measured against the daily goal, with the running block's growth in coral.
  private var rectangular: some View {
    VStack(alignment: .leading, spacing: 0) {
      eyebrow
      switch snapshot {
      case .running(let start, _, _, _):
        HStack(alignment: .center, spacing: 5) {
          elapsed(since: start, font: .system(size: 28, weight: .bold)).layoutPriority(1)
          if let seconds = todaySeconds {
            Text("\(Self.duration(seconds)) today")
              .font(.system(size: 13).monospacedDigit())
              .foregroundStyle(.secondary)
              .lineLimit(1)
              .minimumScaleFactor(0.75)
          }
        }
      case .idle:
        if let seconds = todaySeconds {
          HStack(alignment: .firstTextBaseline, spacing: 5) {
            Text(Self.duration(seconds)).font(.system(size: 28, weight: .bold).monospacedDigit()).lineLimit(1)
            if let goal = today?.goalSeconds, goal > 0 {
              Text("of \(Self.duration(goal))").font(.system(size: 13)).foregroundStyle(.secondary).lineLimit(1)
            }
          }
        } else {
          Text("Not recording").font(.system(size: 19, weight: .bold)).lineLimit(1).minimumScaleFactor(0.8)
          Text("Tap to start a block").font(.system(size: 14)).foregroundStyle(.secondary).lineLimit(1)
        }
      case nil:
        Text("Open Dayframe").font(.system(size: 19, weight: .bold)).lineLimit(1).minimumScaleFactor(0.8)
      }
      if let today {
        TodayStrip(today: today, date: date, runningSince: runningSince)
          .frame(height: 6)
          .padding(.top, 5)
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  @ViewBuilder private var eyebrow: some View {
    HStack(spacing: 4) {
      eyebrowLabel
      Spacer(minLength: 4)
      todayDate.layoutPriority(1)
    }
  }

  /// Today's date, as the face's own date reads: the weekday in red (the face's tint when tinted).
  private var todayDate: some View {
    HStack(spacing: 3) {
      Text(date.formatted(.dateTime.weekday(.abbreviated)).uppercased())
        .foregroundStyle(Color.red)
        .widgetAccentable()
      Text(date.formatted(.dateTime.day()))
    }
    .font(.system(size: 13, weight: .bold))
    .lineLimit(1)
    .fixedSize()
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(date.formatted(.dateTime.weekday(.wide).day().month(.wide)))
  }

  @ViewBuilder private var eyebrowLabel: some View {
    HStack(spacing: 4) {
      if case .running(_, let title, _, _) = snapshot {
        if let activityColor { activityDot(color: activityColor, size: 6) }
        if let title = title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
          Text(title).font(.system(size: 13, weight: .semibold)).lineLimit(1).privacySensitive()
        } else {
          Text("No activity").font(.system(size: 13, weight: .semibold)).foregroundStyle(.secondary)
        }
      } else {
        DayframeMark().frame(height: 10).foregroundStyle(.secondary)
        Text(todaySeconds == nil ? "DAYFRAME" : "TODAY")
          .font(.system(size: 12, weight: .semibold))
          .foregroundStyle(.secondary)
      }
    }
  }

  private func activityDot(color: Color, size: CGFloat) -> some View {
    Circle()
      .fill(color)
      .frame(width: size, height: size)
      .widgetAccentable()
      .accessibilityHidden(true)
  }

  private func elapsed(since start: Date, font: Font) -> some View {
    // Use the system stopwatch on modern watchOS. It counts from a date without an artificial
    // end date, and the face does not need to run its own timer.
    let clock: Text
    if #available(watchOS 11.0, *), family == .accessoryCircular {
      // A compact minute display fits even when the system reduces the face's refresh rate.
      let format = Duration.UnitsFormatStyle(allowedUnits: [.hours, .minutes], width: .narrow,
                                             fractionalPart: .hide(rounded: .down))
      clock = Text(.durationOffset(to: start), format: format)
    } else if #available(watchOS 11.0, *) {
      clock = Text(.currentDate, format: .stopwatch(startingAt: start, maxPrecision: .seconds(1)))
    } else {
      clock = Text(timerInterval: start ... Date.distantFuture, countsDown: false, showsHours: true)
    }
    return clock
      .font(font.monospacedDigit())
      .lineLimit(1)
      .minimumScaleFactor(0.5)
  }

  /// "3h 25m", "8h" on the hour, or "25m" under an hour.
  static func duration(_ seconds: Int) -> String {
    let minutes = max(seconds, 0) / 60
    guard minutes >= 60 else { return "\(minutes)m" }
    return minutes % 60 == 0 ? "\(minutes / 60)h" : "\(minutes / 60)h \(minutes % 60)m"
  }

  /// "3h25", or "25m" under an hour: fits the small circle.
  static func compactDuration(_ seconds: Int) -> String {
    let minutes = max(seconds, 0) / 60
    return minutes >= 60 ? "\(minutes / 60)h" + String(format: "%02d", minutes % 60) : "\(minutes)m"
  }
}

/// Today's activities as one strip, as on the iPhone's Today, measured against the daily goal (or the
/// day so far once it passes the goal). A running block's time since the iPhone last reported is coral.
private struct TodayStrip: View {
  let today: WatchComplicationDay
  let date: Date
  let runningSince: Date?

  var body: some View {
    GeometryReader { proxy in
      let segments = today.segments(at: date)
      let growth = today.growth(at: date, runningSince: runningSince)
      let total = segments.reduce(0) { $0 + $1.seconds } + growth
      let scale = Double(max(today.goalSeconds ?? 0, total, 1))
      let pieces = segments.count + (growth > 0 ? 1 : 0)
      let usable = max(proxy.size.width - CGFloat(pieces) * 2, 0)
      let width = { (seconds: Int) in max(usable * CGFloat(Double(seconds) / scale), 3) }
      HStack(spacing: 2) {
        ForEach(segments.indices, id: \.self) { index in
          Capsule().fill(Color(hex: segments[index].fill) ?? .gray).frame(width: width(segments[index].seconds))
        }
        if growth > 0 {
          Capsule().fill(recordingCoral).frame(width: width(growth)).widgetAccentable()
        }
        Capsule().fill(stripTrack)
      }
    }
    .accessibilityHidden(true)
  }
}

/// The Dayframe mark: the logo's six rounded blocks, drawn in the current foreground style.
private struct DayframeMark: View {
  private static let blocks: [CGRect] = [
    CGRect(x: 0, y: 0, width: 195, height: 285), CGRect(x: 0, y: 320, width: 195, height: 365),
    CGRect(x: 230, y: 0, width: 195, height: 685), CGRect(x: 460, y: 0, width: 195, height: 285),
    CGRect(x: 460, y: 310, width: 195, height: 130), CGRect(x: 460, y: 470, width: 195, height: 215)
  ]

  var body: some View {
    Canvas { context, size in
      let scale = min(size.width / 655, size.height / 685)
      for block in Self.blocks {
        let rect = CGRect(x: block.minX * scale, y: block.minY * scale, width: block.width * scale, height: block.height * scale)
        context.fill(Path(roundedRect: rect, cornerRadius: 30 * scale), with: .foreground)
      }
    }
    .aspectRatio(655 / 685, contentMode: .fit)
    .accessibilityHidden(true)
  }
}

private extension Color {
  /// "#RRGGBB" from the iPhone's display model.
  init?(hex: String) {
    let digits = hex.hasPrefix("#") ? String(hex.dropFirst()) : hex
    guard digits.count == 6, let value = UInt32(digits, radix: 16) else { return nil }
    self.init(red: Double((value >> 16) & 0xFF) / 255, green: Double((value >> 8) & 0xFF) / 255, blue: Double(value & 0xFF) / 255)
  }
}

@main
struct DayframeTimerComplication: Widget {
  var body: some WidgetConfiguration {
    StaticConfiguration(kind: WatchComplicationSnapshot.kind, provider: TimerProvider()) { entry in
      TimerComplicationView(entry: entry)
    }
    .configurationDisplayName(
      Bundle.main.bundleIdentifier == "com.layereight.dayframe.staging.watchkitapp.timercomplication"
        ? "Dayframe Staging Timer" : "Dayframe Timer"
    )
    .description("See your running timer and open Dayframe.")
    .supportedFamilies([.accessoryCircular, .accessoryRectangular])
  }
}
