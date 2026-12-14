#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
# Exercise the production policy without linking UIKit or starting a WCSession.
{
  echo 'import Foundation'
  echo 'enum Link {'
  sed -n '/^  static func needsFaceTransfer(/,/^  }$/p' apps/mobile/ios/Dayframe/DayframeWatchBridge.swift
  echo '}'
  cat apps/mobile/ios/DayframeWatchComplication/WatchComplicationSnapshot.swift
  cat <<'SWIFT'

let now = Calendar.current.startOfDay(for: Date()).addingTimeInterval(12 * 3600)
let before = now.addingTimeInterval(-60).timeIntervalSince1970
func transfer(_ seconds: Int, running: Bool) -> Bool {
  Link.needsFaceTransfer(["todaySeconds": 11280], ["todaySeconds": seconds],
    measuredAt: before, now: now, running: running)
}
precondition(transfer(33780, running: false))
precondition(transfer(11340, running: false))
precondition(transfer(33780, running: true))
precondition(!transfer(11340, running: true))
func idle(_ seconds: Int, _ date: Date, _ fill: String = "blue") -> WatchComplicationSnapshot {
  .idle(today: .init(seconds: seconds, asOf: date, goalSeconds: 43200,
                     segments: [.init(fill: fill, seconds: seconds)]))
}
let last = idle(11280, now)
precondition(!last.matches(idle(33780, now), at: now))
precondition(!last.matches(idle(11340, now), at: now))
precondition(!last.matches(idle(11280, now, "green"), at: now))
precondition(last.matches(idle(11280, now.addingTimeInterval(30)), at: now))
precondition(!last.matches(idle(11280, now.addingTimeInterval(-86400)), at: now))
let file = URL(fileURLWithPath: CommandLine.arguments[1])
precondition(WatchComplicationSnapshot.store(last, at: file))
let fresh = idle(33780, now)
precondition(WatchComplicationSnapshot.store(fresh, at: file))
precondition(WatchComplicationSnapshot.load(from: file) == fresh)
print("Watch delivery and shared snapshot checks passed")
SWIFT
} > "$tmp/main.swift"
xcrun swift "$tmp/main.swift" "$tmp/face.json"
