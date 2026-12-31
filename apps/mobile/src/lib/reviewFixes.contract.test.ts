import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const dashboard = read("src/components/DayframeDashboard.tsx");

// Full review, 30 Dec 2026: component wiring with no unit seam of its own.
describe("account and block ownership in the iPhone screens", () => {
  it("keeps the running editor on the block it was opened for", () => {
    expect(dashboard).toContain("timerEntryIdentity(activeEntryForDisplay.id) !== timerEntryIdentity(presentedActiveEntry.id));");
    expect(dashboard).toContain("const retainedActiveEntryForSheet = editedBlockReplaced ? presentedActiveEntry");
    expect(dashboard).not.toContain("onStop={stopActiveTimer}");
  });

  it("shows a queued Start only while its own session is signed in", () => {
    const start = dashboard.slice(dashboard.indexOf("async function startTaskWith("), dashboard.indexOf("function rejectOptimisticTimerStart("));
    const queued = start.indexOf("await enqueueEvent(");
    const check = start.lastIndexOf("if (generation !== noticeSessionGeneration.current)");
    expect(check).toBeGreaterThan(queued);
    expect(check).toBeLessThan(start.indexOf("optimisticStartTimer(current, pendingEntry)"));
  });

  it("names one save per Add time draft", () => {
    expect(dashboard).toContain("manualEntryCommandId.current ??=");
    expect(dashboard.slice(dashboard.indexOf("function presentManualEntry("), dashboard.indexOf("function presentCompletedEntry("))).toContain("manualEntryCommandId.current = null;");
  });

  it("saves the Apple Health choices before connecting starts automatic sync", () => {
    const connect = read("app/onboarding.tsx").split("function connectHealth()")[1].split("function turnOnReminders()")[0];
    expect(connect.indexOf("await applyHealthPick(pick)")).toBeGreaterThan(-1);
    expect(connect.indexOf("await applyHealthPick(pick)")).toBeLessThan(connect.indexOf("requestHealthKitPermissions()"));
  });

  it("tells a state found on opening the app from a crossing iOS saw", () => {
    const patch = read("../../patches/expo-location+56.0.23.patch");
    expect(patch).toContain('+                           @"initialState": @(initialState),');
    // An answer the app asked for waits, and a crossing iOS reports replaces it, in the background as well.
    // However many states were asked for, none of them is a crossing.
    expect(patch).not.toContain("_requestedStates");
    expect(patch).toContain("eventType:eventType initialState:YES];");
    expect(patch).not.toContain("UIApplicationStateBackground");
    for (const crossing of ["didEnterRegion", "didExitRegion"]) {
      expect(patch).toMatch(new RegExp(`${crossing}:\\(CLRegion \\*\\)region\\n.*\\n\\+\\s+if \\(!\\[self isRegistered:region\\]\\) return;\\n\\+\\s+\\[_pendingAnswers removeObjectForKey`));
    }
  });

  it("ends a pushed Live Activity whose person is no longer signed in", () => {
    const push = read("ios/Dayframe/DayframeLiveActivityStartPush.swift");
    expect(push).toContain("DayframeShortcutRuntimeContextStore.current(), owns(context, activity) else {\n      _ = await DayframeLiveActivityController.stop(");
    expect(push.indexOf("guard stillSignedIn(context) else {")).toBeGreaterThan(push.indexOf("await DayframeShortcutDirectEventClient.registerLiveActivity("));
  });

  it("stops a synced block for a Watch Stop that still names its temporary ID, and no other", () => {
    expect(read("ios/Dayframe/DayframeWatchBridge.swift")).toContain('entryId == running || entryId == snapshot["aliasId"] as? String else {');
    expect(read("ios/DayframeWatch/DayframeWatchApp.swift")).toContain('if let entry, context["aliasId"] as? String == queuedStop.entryId {');
  });

  it("keeps a Watch Stop whose block the iPhone has not matched yet, until React knows", () => {
    const bridge = read("ios/Dayframe/DayframeWatchBridge.swift");
    expect(bridge).toMatch(/if entryId == snapshot\["unresolvedId"\] as\? String \{\s+replyHandler\(\["notReady": true/);
    expect(bridge).toContain("let unresolved = alias != nil || identityKnown ||");
    // Two blocks can start at the same moment: only React says which one a temporary ID became.
    expect(bridge).toContain('guard let entryId, entryId == snapshot["entryId"] as? String else { return nil }');
    expect(read("ios/DayframeWatch/DayframeWatchApp.swift")).toContain("if let queuedStop, !current.mayBe(queuedStop) {");
    expect(dashboard).toContain("identityKnown: timerIdCorrelationsLoaded.current,");
  });

  it("dates a start when it is pressed and keeps a new activity or tag with the account that made it", () => {
    const start = dashboard.split("async function startTaskWith(")[1];
    expect(start.indexOf("const startedAt = input.startedAt ?? new Date().toISOString();")).toBeLessThan(start.indexOf("await undoInFlight"));
    for (const name of ["createSheetActivity", "createTimerSheetTag"]) {
      const body = dashboard.split(`async function ${name}(`)[1];
      expect(body.indexOf("const isCurrent = sameSignIn();")).toBeLessThan(body.indexOf("await "));
      expect(body.indexOf("if (!isCurrent()) return")).toBeLessThan(body.indexOf("updateDashboardData("));
    }
  });

  it("dates a Stop when it is pressed, before anything it waits for", () => {
    expect(dashboard).toContain("requestedStoppedAt?: string, pressedAt = Date.now()) {");
    expect(dashboard).toContain("watchStopTime(activeEntry.startedAt, requestedStoppedAt, pressedAt)");
    const measured = dashboard.indexOf("runStopFromToday(entryId, from ? token : null, Boolean(to), pressedAt);");
    expect(dashboard.lastIndexOf("const pressedAt = Date.now();", measured)).toBeLessThan(dashboard.lastIndexOf("measureFlightNode(LIVE_FLIGHT_NODE)", measured));
  });

  it("never lets an earlier Location On undo a later Off", () => {
    const toggle = read("app/settings.tsx").split("async function toggleLocationLearning(")[1].split("refreshLocationOnReturn.current")[0];
    expect(toggle.indexOf("if (overtaken()) return;")).toBeGreaterThan(toggle.indexOf('await ensureAutomaticLoggingCategories(["commute"])'));
    expect(toggle.indexOf("if (overtaken()) return;")).toBeLessThan(toggle.indexOf("await setLocationLearningEnabled("));
  });

  it("leaves the Shortcut screen even when its Start could not be saved", () => {
    const action = read("app/action/[verb].tsx");
    expect(action.indexOf("} catch {")).toBeLessThan(action.indexOf('router.replace("/");'));
  });

  it("rejects a Visit iOS delivers after monitoring stopped", () => {
    const service = read("modules/dayframe-location-visits/ios/DayframeLocationVisitService.swift");
    for (const callback of ["didVisit visit: CLVisit) {", "didUpdateLocations locations: [CLLocation]) {"]) {
      expect(service.split(callback)[1].trimStart()).toMatch(/^guard admitsLocations else \{ return \}/);
    }
  });

  it("sends the moment Start or Stop was pressed on the Watch", () => {
    const watch = read("ios/DayframeWatch/DayframeWatchApp.swift");
    expect(watch).toContain('case .start(let at): message["startedAt"] = formatter.string(from: at)');
    expect(watch).toContain('case .stop(_, let at): message["stoppedAt"] = formatter.string(from: at)');
  });

  it("carries out a Watch press only for the account the iPhone accepted it for", () => {
    const bridge = read("ios/Dayframe/DayframeWatchBridge.swift");
    expect(bridge).toContain('body["ownerKey"] = ownerKey');
    // Both ways a command reaches JavaScript name the account.
    expect(bridge.match(/withName: "dayframeWatchTimerCommand",\s+body: (self\.)?commandBody\(/g)).toHaveLength(2);
    expect(bridge.match(/withName: "dayframeWatchTimerCommand"/g)).toHaveLength(2);
    expect(dashboard).toContain("if (!command.ownerKey || !stillFor()) return null;");
    expect(dashboard).toContain("canStart: () => stillFor() && !runningForStartNow()");
  });

  it("starts JavaScript once for a launch without a screen, and gives a later screen that window", () => {
    const delegate = read("ios/Dayframe/AppDelegate.swift");
    expect(delegate).toContain("guard !reactStarted else { return }");
    expect(delegate.match(/startReactNative\(/g)).toHaveLength(1);
    expect(delegate).toContain("if let running = appDelegate.takeBackgroundWindow() {");
    const name = 'Notification.Name("DayframeNeedsJavaScript")';
    expect(delegate).toContain(name);
    expect(read("modules/dayframe-health-background/ios/DayframeHealthBackgroundService.swift")).toContain(name);
  });

  it("lets only the newest press of an Apple Health switch change what is shown or saved", () => {
    const update = read("app/settings.tsx").split("async function updateHealthImportPreference(")[1].split("/** Saves a Health type's mapping")[0];
    expect(update.indexOf("showOnly(enabled)")).toBeLessThan(update.indexOf("await "));
    expect(update).toMatch(/if \(!stillWanted\(\)\) return;\s+const saved = await setHealthImportPreference/);
  });
});
