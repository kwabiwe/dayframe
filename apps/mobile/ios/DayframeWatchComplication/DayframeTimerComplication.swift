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

private struct TimerComplicationView: View {
  @Environment(\.widgetFamily) private var family
  let entry: TimerEntry

  var body: some View {
    Group {
      if family == .accessoryCircular {
        ZStack {
          AccessoryWidgetBackground()
          VStack(spacing: 2) {
            Image(systemName: "timer").widgetAccentable()
            if case .running(let startedAt, _) = entry.snapshot {
              elapsed(since: startedAt, font: .caption2)
            }
          }
          .padding(.horizontal, 3)
        }
        .accessibilityLabel("Dayframe timer")
      } else {
        VStack(alignment: .leading, spacing: 2) {
          Label("Dayframe", systemImage: "timer")
            .font(.caption2.weight(.semibold))
            .widgetAccentable()
          switch entry.snapshot {
          case .running(let startedAt, let title):
            elapsed(since: startedAt, font: .headline)
            if let title, !title.isEmpty {
              Text(title).font(.caption2).lineLimit(1).privacySensitive()
            } else {
              Text("Recording").font(.caption2)
            }
          case .idle:
            Text("Nothing recording").font(.caption)
          case nil:
            Text("Open Dayframe").font(.caption)
          }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
      }
    }
    .containerBackground(for: .widget) { Color.clear }
  }

  private func elapsed(since start: Date, font: Font) -> some View {
    Text(timerInterval: start ... Date.distantFuture, countsDown: false, showsHours: true)
      .font(font.weight(.semibold).monospacedDigit())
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
