import XCTest
@testable import DayframeLocationVisits

@MainActor
final class DayframeLocationSignalTests: XCTestCase {
  private var temporaryDirectory: URL!
  private var signalFile: URL!

  override func setUpWithError() throws {
    temporaryDirectory = FileManager.default.temporaryDirectory
      .appendingPathComponent(UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: temporaryDirectory, withIntermediateDirectories: true)
    signalFile = temporaryDirectory.appendingPathComponent("signals.json")
  }

  override func tearDownWithError() throws {
    if let temporaryDirectory {
      try? FileManager.default.removeItem(at: temporaryDirectory)
    }
  }

  private func signal(id: String, kind: String = "visit", endedAt: String? = nil) -> DayframeLocationSignal {
    DayframeLocationSignal(
      id: id,
      kind: kind,
      // Relative to now: stores created without an injected clock prune records
      // older than seven days, so a fixed date eventually expires (it did in Oct 2026).
      occurredAt: DayframeSignalTime.seconds(Date().addingTimeInterval(-60)),
      endedAt: endedAt,
      latitude: 51.5,
      longitude: -0.12,
      horizontalAccuracyMeters: 45,
      metadata: endedAt == nil ? ["visitDepartureOpen": "true"] : [:]
    )
  }

  func testStableSignalIdsAreIdempotent() {
    let first = DayframeLocationVisitService.stableSignalId(
      kind: "visit",
      occurredAt: "2026-07-20T09:37:00Z",
      endedAt: nil,
      latitude: 51.5,
      longitude: -0.12
    )
    let second = DayframeLocationVisitService.stableSignalId(
      kind: "visit",
      occurredAt: "2026-07-20T09:37:00Z",
      endedAt: nil,
      latitude: 51.5,
      longitude: -0.12
    )
    XCTAssertEqual(first, second)
    XCTAssertTrue(first.hasPrefix("ios-"))
  }

  func testOpenVisitSerialisesWithoutAnInvalidDeparture() throws {
    let signal = signal(id: "ios-test")
    let encoded = try JSONEncoder().encode(signal)
    let decoded = try JSONDecoder().decode(DayframeLocationSignal.self, from: encoded)
    XCTAssertNil(decoded.endedAt)
    XCTAssertEqual(decoded.metadata["visitDepartureOpen"], "true")
  }

  func testDuplicateCallbacksAreStoredOnceAndAcknowledgedById() {
    let store = DayframeLocationSignalStore(fileURL: signalFile)
    store.append(signal(id: "duplicate"))
    store.append(signal(id: "duplicate"))
    XCTAssertEqual(store.read(limit: 100).map(\.id), ["duplicate"])
    XCTAssertEqual(store.remove(ids: ["duplicate"]), 1)
    XCTAssertTrue(store.read(limit: 100).isEmpty)
  }

  func testIdsListEveryRecordHeld() throws {
    let store = DayframeLocationSignalStore(fileURL: signalFile)
    XCTAssertEqual(try store.ids(), [])
    for index in 0..<120 { store.append(signal(id: "signal-\(index)")) }
    XCTAssertEqual(try store.ids().count, 120)
  }

  func testRemovalReportsWhatIsStillOnDisk() throws {
    let store = DayframeLocationSignalStore(fileURL: signalFile)
    store.append(signal(id: "kept"))
    let folder = signalFile.deletingLastPathComponent().path
    try FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: folder)
    XCTAssertEqual(store.remove(ids: ["kept"]), 0)
    XCTAssertThrowsError(try store.removeAll())
    XCTAssertEqual(store.read(limit: 100).map(\.id), ["kept"])
    try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: folder)
    XCTAssertEqual(try store.removeAll(), 1)
    XCTAssertTrue(store.read(limit: 100).isEmpty)
  }

  func testAtomicQueueWritesSurviveConcurrentCallbacks() {
    let store = DayframeLocationSignalStore(fileURL: signalFile)
    let group = DispatchGroup()
    for index in 0..<40 {
      let queuedSignal = signal(id: "signal-\(index)", kind: "significant_change")
      group.enter()
      DispatchQueue.global().async {
        store.append(queuedSignal)
        group.leave()
      }
    }
    XCTAssertEqual(group.wait(timeout: .now() + 5), .success)
    XCTAssertEqual(Set(store.read(limit: 100).map(\.id)).count, 40)
    XCTAssertNil(store.lastErrorCode())
  }

  func testInterruptedTrailingRecordDoesNotLoseCompletedRecords() throws {
    let valid = try JSONEncoder().encode(signal(id: "complete"))
    var contents = valid
    contents.append(Data("\n{\"id\":\"partial".utf8))
    try contents.write(to: signalFile, options: .atomic)

    let store = DayframeLocationSignalStore(fileURL: signalFile)
    XCTAssertEqual(store.read(limit: 100).map(\.id), ["complete"])
    store.append(signal(id: "after-recovery"))
    XCTAssertEqual(Set(store.read(limit: 100).map(\.id)), ["complete", "after-recovery"])
  }

  func testOpenVisitQueueSurvivesStoreRecreation() {
    let original = DayframeLocationSignalStore(fileURL: signalFile)
    original.append(signal(id: "open-visit"))
    // Appends are asynchronous on the store's own queue: flush it before a second store reads the file.
    XCTAssertEqual(original.count(), 1)
    let restored = DayframeLocationSignalStore(fileURL: signalFile).read(limit: 100)
    XCTAssertEqual(restored.first?.id, "open-visit")
    XCTAssertNil(restored.first?.endedAt)
  }

  func testSignificantChangeSerialisesWithTheSameEnvelope() throws {
    let original = signal(id: "significant", kind: "significant_change", endedAt: nil)
    let decoded = try JSONDecoder().decode(
      DayframeLocationSignal.self,
      from: JSONEncoder().encode(original)
    )
    XCTAssertEqual(decoded.kind, "significant_change")
    XCTAssertEqual(decoded.latitude, original.latitude)
    XCTAssertEqual(decoded.occurredAt, original.occurredAt)
  }

  func testRetentionPrunesExpiredNativeSignals() {
    let now = Date(timeIntervalSince1970: 1_800_000_000)
    let store = DayframeLocationSignalStore(
      fileURL: signalFile,
      retentionSeconds: 60,
      now: { now }
    )
    let expired = DayframeLocationSignal(
      id: "expired",
      kind: "visit",
      occurredAt: ISO8601DateFormatter().string(from: now.addingTimeInterval(-61)),
      endedAt: nil,
      latitude: nil,
      longitude: nil,
      horizontalAccuracyMeters: nil,
      metadata: [:]
    )
    store.append(expired)
    XCTAssertTrue(store.read(limit: 100).isEmpty)
  }

  func testRetentionRewritesAnExistingQueueWhenItIsReadAfterRelaunch() throws {
    let now = Date(timeIntervalSince1970: 1_800_000_000)
    let expired = DayframeLocationSignal(
      id: "expired-on-relaunch",
      kind: "visit",
      occurredAt: ISO8601DateFormatter().string(from: now.addingTimeInterval(-61)),
      endedAt: nil,
      latitude: nil,
      longitude: nil,
      horizontalAccuracyMeters: nil,
      metadata: [:]
    )
    try JSONEncoder().encode(expired).write(to: signalFile, options: .atomic)
    let store = DayframeLocationSignalStore(fileURL: signalFile, retentionSeconds: 60, now: { now })

    XCTAssertTrue(store.read(limit: 100).isEmpty)
    XCTAssertEqual(try Data(contentsOf: signalFile).count, 0)
  }

  func testRelaunchRestorationOnlyRunsWhenMonitoringWasEnabled() {
    XCTAssertTrue(DayframeLocationVisitService.shouldRestoreMonitoring(enabled: true))
    XCTAssertFalse(DayframeLocationVisitService.shouldRestoreMonitoring(enabled: false))
  }

  func testSignificantChangeKeepsMillisecondsSpeedAndCallbackClock() throws {
    let occurredAt = Date(timeIntervalSince1970: 1_800_000_000.123)
    let callbackAt = Date(timeIntervalSince1970: 1_800_000_030.456)
    let made = DayframeLocationVisitService.makeSignal(
      kind: "significant_change", occurredAt: occurredAt, endedAt: nil, latitude: 51.5, longitude: -0.12,
      horizontalAccuracy: 12, speed: 13.4, millisecondPrecision: true, metadata: [:], callbackAt: callbackAt
    )
    XCTAssertEqual(made.occurredAt, "2027-01-15T08:00:00.123Z")
    XCTAssertEqual(made.speedMetersPerSecond, 13.4)
    XCTAssertEqual(made.metadata["nativeCallbackAt"], "2027-01-15T08:00:30.456Z")
    let decoded = try JSONDecoder().decode(DayframeLocationSignal.self, from: JSONEncoder().encode(made))
    XCTAssertEqual(decoded.speedMetersPerSecond, 13.4)
    XCTAssertEqual(made.dictionary["speedMetersPerSecond"] as? Double, 13.4)
  }

  func testVisitKeepsWholeSecondsAndCallbackClockNeverChangesItsId() {
    let arrival = Date(timeIntervalSince1970: 1_800_000_000.789)
    let first = DayframeLocationVisitService.makeSignal(
      kind: "visit", occurredAt: arrival, endedAt: nil, latitude: 51.5, longitude: -0.12, horizontalAccuracy: 20,
      speed: nil, millisecondPrecision: false, metadata: ["visitDepartureOpen": "true"], callbackAt: Date(timeIntervalSince1970: 1_800_000_100)
    )
    let repeated = DayframeLocationVisitService.makeSignal(
      kind: "visit", occurredAt: arrival, endedAt: nil, latitude: 51.5, longitude: -0.12, horizontalAccuracy: 20,
      speed: nil, millisecondPrecision: false, metadata: ["visitDepartureOpen": "true"], callbackAt: Date(timeIntervalSince1970: 1_800_000_200)
    )
    XCTAssertEqual(first.occurredAt, "2027-01-15T08:00:00Z")
    XCTAssertEqual(first.id, repeated.id)
    XCTAssertNotEqual(first.metadata["nativeCallbackAt"], repeated.metadata["nativeCallbackAt"])
    XCTAssertNil(first.speedMetersPerSecond)
  }

  func testRecordsQueuedBeforeSpeedExistedStillDecode() throws {
    let legacy = #"{"id":"old","kind":"significant_change","occurredAt":"2026-07-20T09:37:00Z","latitude":51.5,"longitude":-0.12,"horizontalAccuracyMeters":45,"metadata":{}}"#
    let decoded = try JSONDecoder().decode(DayframeLocationSignal.self, from: Data(legacy.utf8))
    XCTAssertNil(decoded.speedMetersPerSecond)
    XCTAssertEqual(decoded.occurredAt, "2026-07-20T09:37:00Z")
  }

  func testRetentionKeepsMillisecondTimestamps() {
    let now = Date(timeIntervalSince1970: 1_800_000_000)
    let store = DayframeLocationSignalStore(fileURL: signalFile, retentionSeconds: 60, now: { now })
    let recent = DayframeLocationSignal(
      id: "recent-ms", kind: "significant_change",
      occurredAt: DayframeSignalTime.milliseconds(now.addingTimeInterval(-30.5)),
      endedAt: nil, latitude: nil, longitude: nil, horizontalAccuracyMeters: nil, metadata: [:]
    )
    store.append(recent)
    XCTAssertEqual(store.read(limit: 100).map(\.id), ["recent-ms"])
  }
}
