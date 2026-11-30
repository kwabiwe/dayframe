import SwiftUI
import WidgetKit

private struct TimerEntry: TimelineEntry {
  let date: Date
  let snapshot: WatchComplicationSnapshot?
}

private struct TimerProvider: TimelineProvider {
  func placeholder(in context: Context) -> TimerEntry {
    let now = Date()
    return TimerEntry(date: now, snapshot: .running(startedAt: now.addingTimeInterval(-18 * 60), title: nil))
  }

  func getSnapshot(in context: Context, completion: @escaping (TimerEntry) -> Void) {
    completion(context.isPreview ? placeholder(in: context) : currentEntry())
  }

  func getTimeline(in context: Context, completion: @escaping (Timeline<TimerEntry>) -> Void) {
    completion(Timeline(entries: [currentEntry()], policy: .never))
  }

  private func currentEntry() -> TimerEntry {
    TimerEntry(date: .now, snapshot: WatchComplicationSnapshot.load(from: WatchComplicationSnapshot.fileURL))
  }
}

/// Dayframe's coral (live recording). On tinted faces `widgetAccentable` turns it into the face's accent.
private let recordingCoral = Color(red: 1, green: 98 / 255, blue: 72 / 255)

private struct TimerComplicationView: View {
  @Environment(\.widgetFamily) private var family
  let entry: TimerEntry

  var body: some View {
    TimerComplicationFace(family: family, snapshot: entry.snapshot)
      .containerBackground(for: .widget) { Color.clear }
  }
}

/// The complication's drawing, given its family explicitly (WidgetKit's environment value is read-only).
struct TimerComplicationFace: View {
  let family: WidgetFamily
  let snapshot: WatchComplicationSnapshot?

  var body: some View {
    if family == .accessoryCircular {
      circular
    } else {
      rectangular
    }
  }

  /// Time-first: while recording, the elapsed time alone in the centre with a coral dot above it;
  /// otherwise the timer glyph. An equal spacer below the time keeps it on the circle's centre.
  private var circular: some View {
    ZStack {
      AccessoryWidgetBackground()
      if case .running(let startedAt, _) = snapshot {
        VStack(spacing: 2) {
          recordingDot(size: 5)
          elapsed(since: startedAt, font: .system(size: 16, weight: .bold))
            .frame(maxWidth: .infinity)
          Color.clear.frame(width: 5, height: 5)
        }
        .padding(.horizontal, 4)
        .accessibilityElement(children: .combine)
      } else {
        Image(systemName: "timer")
          .font(.system(size: 22, weight: .semibold))
          .widgetAccentable()
          .accessibilityLabel(snapshot == nil ? "Dayframe" : "Dayframe, not recording")
      }
    }
  }

  /// A small DAYFRAME eyebrow, then the one thing to read at a glance (the elapsed time, or the
  /// idle state), then the block's title or a hint.
  private var rectangular: some View {
    VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 4) {
        if case .running = snapshot {
          recordingDot(size: 6)
        } else {
          Image(systemName: "timer").font(.system(size: 10, weight: .semibold))
        }
        Text("DAYFRAME").font(.system(size: 12, weight: .semibold))
      }
      .foregroundStyle(.secondary)
      switch snapshot {
      case .running(let startedAt, let title):
        elapsed(since: startedAt, font: .system(size: 28, weight: .bold))
        if let title = title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
          Text(title).font(.system(size: 15, weight: .medium)).lineLimit(1).privacySensitive()
        } else {
          Text("Recording").font(.system(size: 15, weight: .medium)).foregroundStyle(.secondary)
        }
      case .idle:
        Text("Not recording").font(.system(size: 19, weight: .bold)).lineLimit(1).minimumScaleFactor(0.8)
        Text("Tap to start a block").font(.system(size: 14)).foregroundStyle(.secondary).lineLimit(1)
      case nil:
        Text("Open Dayframe").font(.system(size: 19, weight: .bold)).lineLimit(1).minimumScaleFactor(0.8)
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  private func recordingDot(size: CGFloat) -> some View {
    Circle()
      .fill(recordingCoral)
      .frame(width: size, height: size)
      .widgetAccentable()
      .accessibilityHidden(true)
  }

  private func elapsed(since start: Date, font: Font) -> some View {
    Text(timerInterval: start ... Date.distantFuture, countsDown: false, showsHours: true)
      .font(font.monospacedDigit())
      .multilineTextAlignment(family == .accessoryCircular ? .center : .leading)
      .lineLimit(1)
      .minimumScaleFactor(0.5)
      .privacySensitive()
  }
}

@main
struct DayframeTimerComplication: Widget {
  var body: some WidgetConfiguration {
    StaticConfiguration(kind: WatchComplicationSnapshot.kind, provider: TimerProvider()) { entry in
      TimerComplicationView(entry: entry)
    }
    .configurationDisplayName("Dayframe Timer")
    .description("See your running timer and open Dayframe.")
    .supportedFamilies([.accessoryCircular, .accessoryRectangular])
  }
}
