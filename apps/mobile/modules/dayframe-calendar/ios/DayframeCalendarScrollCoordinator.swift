import SwiftUI
import UIKit
import UIKit.UIGestureRecognizerSubclass

/// A SwiftUI button starts tracking at touch-down. Scrolling, pinching and a
/// competing long press may still claim the gesture before Calendar's hold.
private final class DayframeCalendarLongPressRecognizer: UILongPressGestureRecognizer {
  override func canBePrevented(by recognizer: UIGestureRecognizer) -> Bool {
    recognizer is UIPanGestureRecognizer
      || recognizer is UIPinchGestureRecognizer
      || recognizer is UILongPressGestureRecognizer
  }
}

/// Observe the full touch sequence without taking part in gesture recognition.
final class DayframeCalendarTouchObserver: UIGestureRecognizer {
  private var sequence = DayframeCalendarTapSequence<ObjectIdentifier>()

  var allowsActivation: Bool { sequence.allowsActivation }

  func suppressActivation() {
    sequence.suppressActivation()
  }

  override func canPrevent(_ preventedGestureRecognizer: UIGestureRecognizer) -> Bool { false }
  override func canBePrevented(by preventingGestureRecognizer: UIGestureRecognizer) -> Bool { false }

  override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
    sequence.begin(Set(touches.map(ObjectIdentifier.init)))
  }

  override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) {
    if sequence.end(Set(touches.map(ObjectIdentifier.init))) { state = .failed }
  }

  override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) {
    if sequence.end(Set(touches.map(ObjectIdentifier.init)), cancelled: true) { state = .failed }
  }

  override func reset() {
    super.reset()
    sequence.interrupt()
  }
}

struct DayframeCalendarScrollResolver: UIViewRepresentable {
  @ObservedObject var model: DayframeCalendarViewModel
  let actions: DayframeCalendarActions
  let layout: DayframeCalendarTimelineLayout

  func makeCoordinator() -> Coordinator {
    Coordinator(model: model, actions: actions, layout: layout)
  }

  func makeUIView(context: Context) -> DayframeCalendarResolverView {
    let view = DayframeCalendarResolverView()
    view.isHidden = true
    view.onResolve = { scrollView in
      context.coordinator.attach(to: scrollView)
    }
    view.onDetach = {
      context.coordinator.detach()
    }
    return view
  }

  func updateUIView(_ view: DayframeCalendarResolverView, context: Context) {
    context.coordinator.update(layout: layout)
    view.onResolve = { scrollView in
      context.coordinator.attach(to: scrollView)
    }
    view.onDetach = {
      context.coordinator.detach()
    }
    view.resolveScrollView()
    context.coordinator.synchronize()
  }

  static func dismantleUIView(
    _ view: DayframeCalendarResolverView,
    coordinator: Coordinator
  ) {
    view.onResolve = nil
    view.onDetach = nil
    coordinator.detach()
  }

  final class Coordinator: NSObject, UIGestureRecognizerDelegate {
    private enum LongPressTarget {
      case creation(DayframeCalendarCreateRequest)
      case block(BlockEditTarget)
    }

    private struct BlockEditTarget {
      let dayKey: String
      let dayStartMs: Double
      let entryId: String
      let startMs: Double
      let endMs: Double
      let original: DayframeCalendarBlockEditRange
      let frame: DayframeCalendarHitFrame
      let title: String
      let mode: DayframeCalendarBlockEditMode

      func stillMatches(_ presentation: DayframeCalendarPresentation) -> Bool {
        guard dayKey == presentation.selectedDayKey,
              dayStartMs == presentation.dayStartMs,
              !presentation.isList,
              !presentation.refreshing else { return false }
        return presentation.entries.contains {
          $0.entryId == entryId && $0.canDragEdit && !$0.asking
            && $0.startedAtMs == startMs && $0.stoppedAtMs == endMs
        }
      }
    }

    private struct BlockEditDrag {
      let target: BlockEditTarget
      let startY: Double
      let startViewportY: Double
      var hasMoved = false
    }

    private final class DisplayLinkProxy: NSObject {
      weak var owner: Coordinator?

      @objc func tick(_ displayLink: CADisplayLink) {
        owner?.handleEdgeAutoscrollFrame(displayLink)
      }
    }

    private final class ZoomDisplayLinkProxy: NSObject {
      weak var owner: Coordinator?

      @objc func tick(_ displayLink: CADisplayLink) {
        owner?.handleButtonZoomFrame(displayLink)
      }
    }

    private struct ButtonZoomAnimation {
      let start: DayframeCalendarPinchStart
      let targetHourHeight: Double
      var startTimestamp: CFTimeInterval?
    }

    private struct PinchSession {
      let start: DayframeCalendarPinchStart
      let scrollPanWasEnabled: Bool
      let horizontalPanWasEnabled: Bool
      var hasOriginalPair = true
    }

    private weak var model: DayframeCalendarViewModel?
    private let actions: DayframeCalendarActions
    private weak var scrollView: UIScrollView?
    private let touchObserver: DayframeCalendarTouchObserver
    private let pinchGesture = UIPinchGestureRecognizer()
    private let horizontalPanGesture = UIPanGestureRecognizer()
    private let longPressGesture = DayframeCalendarLongPressRecognizer()
    private let refreshControl = UIRefreshControl()
    private let pullBars = DayframeCalendarPullBars()
    private var refreshOffsetObservation: NSKeyValueObservation?
    private let selectionHaptic = UISelectionFeedbackGenerator()
    private var daySwipeTick = DayframeCalendarDaySwipeTickGate()
    private let displayLinkProxy = DisplayLinkProxy()
    private let zoomDisplayLinkProxy = ZoomDisplayLinkProxy()
    private var zoomDisplayLink: CADisplayLink?
    private var buttonZoom: ButtonZoomAnimation?
    private var handledZoomToken: UInt64 = 0
    private var scrollToNowGate: DayframeCalendarScrollToNowGate
    private var scrollToNowLayoutObservation: NSKeyValueObservation?
    private var layout: DayframeCalendarTimelineLayout
    private var longPressTarget: LongPressTarget?
    private var blockEditDrag: BlockEditDrag?
    private var submittedBlockEdit: BlockEditTarget?
    private var submittedPreviewExpiry: DispatchWorkItem?
    private var hasLongPressDrag: Bool { blockEditDrag != nil || creationDragState.session != nil }
    private var creationDragState = DayframeCalendarCreationDragState()
    private var creationPreviewSessionToken: UInt64?
    private var creationGestureLockActive = false
    private var scrollPanWasEnabled = true
    private var pinchWasEnabled = true
    private var horizontalPanWasEnabled = true
    private var edgeAutoscrollDisplayLink: CADisplayLink?
    private var edgeAutoscrollVelocity = 0.0
    private var edgeAutoscrollLastTimestamp: CFTimeInterval?
    private var selectedDayKey = ""
    private var pinchSession: PinchSession?
    private var pendingContentOffsetY: Double?

    init(
      model: DayframeCalendarViewModel,
      actions: DayframeCalendarActions,
      layout: DayframeCalendarTimelineLayout
    ) {
      self.model = model
      self.actions = actions
      touchObserver = model.timelineTouches
      self.layout = layout
      handledZoomToken = model.zoomRequest?.token ?? 0
      // A request made before this timeline existed is not replayed when it appears.
      scrollToNowGate = DayframeCalendarScrollToNowGate(baseline: model.presentation.scrollToNowRequest)
      super.init()
      displayLinkProxy.owner = self
      zoomDisplayLinkProxy.owner = self

      pinchGesture.addTarget(self, action: #selector(handlePinch(_:)))
      pinchGesture.delegate = self
      pinchGesture.cancelsTouchesInView = false

      touchObserver.cancelsTouchesInView = false
      touchObserver.delaysTouchesBegan = false
      touchObserver.delaysTouchesEnded = false

      horizontalPanGesture.addTarget(self, action: #selector(handleHorizontalPan(_:)))
      horizontalPanGesture.delegate = self
      horizontalPanGesture.minimumNumberOfTouches = 1
      horizontalPanGesture.maximumNumberOfTouches = 1
      horizontalPanGesture.cancelsTouchesInView = false

      longPressGesture.addTarget(self, action: #selector(handleLongPress(_:)))
      longPressGesture.delegate = self
      longPressGesture.minimumPressDuration = DayframeCalendarConstants.longPressMinimumDuration
      longPressGesture.allowableMovement = DayframeCalendarConstants.longPressAllowableMovement
      longPressGesture.numberOfTouchesRequired = 1
      longPressGesture.cancelsTouchesInView = true

      refreshControl.addTarget(self, action: #selector(handleRefresh), for: .valueChanged)
      pullBars.translatesAutoresizingMaskIntoConstraints = false
      refreshControl.addSubview(pullBars)
      NSLayoutConstraint.activate([
        pullBars.centerXAnchor.constraint(equalTo: refreshControl.centerXAnchor),
        pullBars.centerYAnchor.constraint(equalTo: refreshControl.centerYAnchor),
        pullBars.widthAnchor.constraint(equalToConstant: 72),
        pullBars.heightAnchor.constraint(equalToConstant: 40),
      ])
      NotificationCenter.default.addObserver(
        self,
        selector: #selector(handleApplicationWillResignActive),
        name: UIApplication.willResignActiveNotification,
        object: nil
      )
    }

    deinit {
      NotificationCenter.default.removeObserver(self)
      edgeAutoscrollDisplayLink?.invalidate()
      zoomDisplayLink?.invalidate()
    }

    func update(layout nextLayout: DayframeCalendarTimelineLayout) {
      guard layout != nextLayout else { return }
      layout = nextLayout
      cancelLongPressRecognition()
    }

    func attach(to nextScrollView: UIScrollView) {
      guard scrollView !== nextScrollView else {
        synchronize()
        return
      }

      finishPinch(preservePendingOffset: false)
      if let previous = scrollView {
        cancelLongPressRecognition()
        previous.removeGestureRecognizer(touchObserver)
        previous.removeGestureRecognizer(pinchGesture)
        previous.removeGestureRecognizer(horizontalPanGesture)
        previous.removeGestureRecognizer(longPressGesture)
        if previous.refreshControl === refreshControl {
          previous.refreshControl = nil
        }
      }

      scrollView = nextScrollView
      nextScrollView.alwaysBounceVertical = true
      nextScrollView.canCancelContentTouches = true
      nextScrollView.contentInsetAdjustmentBehavior = .never
      nextScrollView.decelerationRate = .normal
      nextScrollView.delaysContentTouches = false
      nextScrollView.isDirectionalLockEnabled = true
      nextScrollView.panGestureRecognizer.maximumNumberOfTouches = 1
      nextScrollView.refreshControl = refreshControl
      refreshOffsetObservation = nextScrollView.observe(\.contentOffset) { [weak self] scroll, _ in
        self?.updatePullBars(in: scroll)
      }
      nextScrollView.addGestureRecognizer(touchObserver)
      nextScrollView.addGestureRecognizer(pinchGesture)
      nextScrollView.addGestureRecognizer(horizontalPanGesture)
      nextScrollView.addGestureRecognizer(longPressGesture)
      synchronize()
    }

    func detach() {
      refreshOffsetObservation = nil
      pullBars.reset()
      stopButtonZoom()
      scrollToNowGate.cancel()
      scrollToNowLayoutObservation = nil
      finishPinch(preservePendingOffset: false)
      guard let scrollView else {
        cancelCreationInteraction()
        return
      }
      cancelLongPressRecognition()
      scrollView.removeGestureRecognizer(touchObserver)
      scrollView.removeGestureRecognizer(pinchGesture)
      scrollView.removeGestureRecognizer(horizontalPanGesture)
      scrollView.removeGestureRecognizer(longPressGesture)
      if scrollView.refreshControl === refreshControl {
        scrollView.refreshControl = nil
      }
      self.scrollView = nil
    }

    func synchronize() {
      guard let model else { return }
      scrollToNowGate.receive(model.presentation.scrollToNowRequest)
      guard let scrollView else { return }
      let nextSelectedDayKey = model.presentation.selectedDayKey
      if selectedDayKey.isEmpty {
        selectedDayKey = nextSelectedDayKey
      } else if selectedDayKey != nextSelectedDayKey {
        selectedDayKey = nextSelectedDayKey
        cancelLongPressRecognition()
      }
      if
        !creationContextIsValid(model: model),
        hasLongPressDrag || longPressTarget != nil
      {
        cancelLongPressRecognition()
      }
      if let drag = blockEditDrag, !drag.target.stillMatches(model.presentation) {
        cancelLongPressRecognition()
      }
      if let submitted = submittedBlockEdit, !submitted.stillMatches(model.presentation) {
        clearSubmittedBlockEdit()
      }
      if let token = creationPreviewSessionToken,
         model.creationPreview?.sessionToken != token {
        cancelLongPressRecognition()
      }
      if model.presentation.refreshing,
         hasLongPressDrag || longPressTarget != nil {
        cancelLongPressRecognition()
      }
      if let request = model.zoomRequest, request.token != handledZoomToken {
        handledZoomToken = request.token
        beginButtonZoom(direction: request.direction, model: model, scrollView: scrollView)
      }
      let showsBlocks = model.presentation.refreshBlockColors.count == 6
      refreshControl.tintColor = showsBlocks ? .clear : UIColor(dayframeCSS: model.presentation.theme.accent)
      pullBars.setColors(model.presentation.refreshBlockColors)
      if model.presentation.refreshing {
        if !refreshControl.isRefreshing {
          refreshControl.beginRefreshing()
        }
      } else if refreshControl.isRefreshing {
        refreshControl.endRefreshing()
      }
      updatePullBars(in: scrollView)

      if let pendingContentOffsetY {
        let clamped = DayframeCalendarZoomMath.clampContentOffset(
          pendingContentOffsetY,
          hourHeight: Double(model.hourHeight),
          viewportHeight: Double(scrollView.bounds.height)
        )
        scrollView.setContentOffset(
          CGPoint(x: scrollView.contentOffset.x, y: CGFloat(clamped)),
          animated: false
        )
        self.pendingContentOffsetY = nil
      } else if pinchSession == nil {
        let clamped = DayframeCalendarZoomMath.clampContentOffset(
          Double(scrollView.contentOffset.y),
          hourHeight: Double(model.hourHeight),
          viewportHeight: Double(scrollView.bounds.height)
        )
        if abs(Double(scrollView.contentOffset.y) - clamped) > 0.5 {
          scrollView.setContentOffset(CGPoint(x: scrollView.contentOffset.x, y: CGFloat(clamped)), animated: false)
        }
      }
      resolveScrollToNow(model: model, scrollView: scrollView)
    }

    /// The Today pill on today. A request waits for this timeline's first real viewport, watching the scroll view's
    /// bounds only while it waits. UIScrollView owns the animation, so a finger stops it where it is, a second
    /// request retargets it, and Reduce Motion jumps.
    private func resolveScrollToNow(model: DayframeCalendarViewModel, scrollView: UIScrollView) {
      let presentation = model.presentation
      let viewportHeight = Double(scrollView.bounds.height)
      let run = scrollToNowGate.resolve(DayframeCalendarScrollToNowMath.decision(
        selectedDayKey: presentation.selectedDayKey,
        todayKey: presentation.todayKey,
        viewportHeight: viewportHeight,
        fingerOnTimeline: scrollView.isTracking || pinchSession != nil || hasLongPressDrag
      ))
      if scrollToNowGate.isWaiting {
        guard scrollToNowLayoutObservation == nil else { return }
        scrollToNowLayoutObservation = scrollView.observe(\.bounds) { [weak self] _, _ in
          DispatchQueue.main.async { self?.synchronize() }
        }
        return
      }
      scrollToNowLayoutObservation = nil
      guard run else { return }
      stopButtonZoom()
      let offset = DayframeCalendarScrollToNowMath.contentOffset(
        minuteOfDay: DayframeCalendarScrollToNowMath.minuteOfDay(milliseconds: presentation.nowMs),
        hourHeight: Double(model.hourHeight),
        viewportHeight: viewportHeight
      )
      scrollView.setContentOffset(
        CGPoint(x: scrollView.contentOffset.x, y: CGFloat(offset)),
        animated: !presentation.reduceMotion
      )
    }

    @objc private func handleRefresh() {
      cancelLongPressRecognition()
      if let scrollView { updatePullBars(in: scrollView) }
      actions.requestRefresh()
    }

    private func updatePullBars(in scrollView: UIScrollView) {
      guard let model, model.presentation.refreshBlockColors.count == 6 else { return }
      pullBars.update(
        distance: max(0, -(scrollView.contentOffset.y + scrollView.adjustedContentInset.top)),
        refreshing: refreshControl.isRefreshing,
        reduceMotion: model.presentation.reduceMotion
      )
    }

    @objc private func handleApplicationWillResignActive() {
      pullBars.reset()
      cancelLongPressRecognition()
      finishPinch()
    }

    @objc private func handlePinch(_ gesture: UIPinchGestureRecognizer) {
      switch gesture.state {
      case .began:
        guard !hasLongPressDrag, pinchSession == nil, let model, let scrollView,
              let midpointY = pairedViewportMidpointY(for: gesture, in: scrollView) else { return }
        // A pinch takes over from a button zoom at the geometry already shown.
        stopButtonZoom()
        pinchSession = PinchSession(
          start: DayframeCalendarPinchStart(
            contentOffsetY: Double(scrollView.contentOffset.y),
            hourHeight: Double(model.hourHeight),
            midpointY: midpointY
          ),
          scrollPanWasEnabled: scrollView.panGestureRecognizer.isEnabled,
          horizontalPanWasEnabled: horizontalPanGesture.isEnabled
        )
        // Cancel any recognised pan so it cannot replace the pinch offset or navigate to a different day.
        scrollView.panGestureRecognizer.isEnabled = false
        horizontalPanGesture.isEnabled = false
      case .changed:
        guard let pinchSession, pinchSession.hasOriginalPair, let model, let scrollView else { return }
        guard let midpointY = pairedViewportMidpointY(for: gesture, in: scrollView) else {
          // UIKit can keep reporting changed after one finger lifts. Its remaining point is not the pair's anchor.
          self.pinchSession?.hasOriginalPair = false
          return
        }
        let next = DayframeCalendarZoomMath.update(
          start: pinchSession.start,
          absoluteScale: Double(gesture.scale),
          currentMidpointY: midpointY,
          viewportHeight: Double(scrollView.bounds.height)
        )
        model.updateHourHeight(next.hourHeight)
        pendingContentOffsetY = next.contentOffsetY
        scrollView.setContentOffset(
          CGPoint(x: scrollView.contentOffset.x, y: CGFloat(next.contentOffsetY)),
          animated: false
        )
      case .ended, .cancelled, .failed:
        // The last paired geometry is final. There is intentionally no release normalization.
        finishPinch()
        synchronize()
      default:
        break
      }
    }

    private func finishPinch(preservePendingOffset: Bool = true) {
      if !preservePendingOffset || scrollView == nil { pendingContentOffsetY = nil }
      guard let pinchSession else { return }
      self.pinchSession = nil
      scrollView?.panGestureRecognizer.isEnabled = pinchSession.scrollPanWasEnabled
      horizontalPanGesture.isEnabled = pinchSession.horizontalPanWasEnabled
    }

    @objc private func handleHorizontalPan(_ gesture: UIPanGestureRecognizer) {
      guard !hasLongPressDrag else { return }
      guard gesture.state == .ended, let view = gesture.view else { return }
      let translation = gesture.translation(in: view)
      let velocity = gesture.velocity(in: view)
      let committed = abs(translation.x) >= 22 || abs(velocity.x) >= 260
      guard committed else { return }
      // The gesture's owner ticks, once per day it changes: Today, the strip and links never come through here.
      if model?.presentation.hapticsEnabled == true,
         daySwipeTick.shouldTick(at: ProcessInfo.processInfo.systemUptime) {
        selectionHaptic.selectionChanged()
        selectionHaptic.prepare()
      }
      actions.changeDay(translation.x < 0 ? 1 : -1)
    }

    @objc private func handleLongPress(_ gesture: UILongPressGestureRecognizer) {
      switch gesture.state {
      case .began:
        guard
          let model,
          let scrollView,
          let target = longPressTarget,
          gesture.numberOfTouches == 1,
          !scrollView.isDragging,
          !scrollView.isDecelerating,
          !refreshControl.isRefreshing,
          !model.presentation.refreshing,
          scrollView.contentOffset.y >= 0,
          pinchGesture.state != .began,
          pinchGesture.state != .changed,
          horizontalPanGesture.state != .began,
          horizontalPanGesture.state != .changed
        else {
          longPressTarget = nil
          cancelCreationInteraction()
          return
        }

        longPressTarget = nil
        let contentY = Double(gesture.location(in: scrollView).y)
        if case let .block(target) = target {
          guard submittedBlockEdit == nil, target.stillMatches(model.presentation) else { return }
          touchObserver.suppressActivation()
          blockEditDrag = BlockEditDrag(
            target: target, startY: contentY, startViewportY: contentY - Double(scrollView.bounds.minY)
          )
          stopButtonZoom()
          setCreationGestureLock(true)
          updateBlockEditDrag(contentY: contentY, model: model)
          if model.presentation.hapticsEnabled { selectionHaptic.selectionChanged() }
          return
        }
        guard case let .creation(request) = target,
              request.dayKey == model.presentation.selectedDayKey else { return }
        let transition = DayframeCalendarCreationDragReducer.reduce(
          state: creationDragState,
          event: .began(
            dayKey: request.dayKey,
            contentY: contentY,
            hourHeight: Double(model.hourHeight)
          )
        )
        guard
          transition.request == nil,
          let previewStartMinute = transition.previewStartMinute,
          transition.state.session != nil
        else {
          cancelCreationInteraction()
          return
        }
        touchObserver.suppressActivation()
        creationDragState = transition.state
        creationPreviewSessionToken = model.beginCreationPreview(
          dayKey: request.dayKey,
          startMinute: previewStartMinute
        )
        stopButtonZoom()
        setCreationGestureLock(true)
        if transition.shouldTriggerHaptic, model.presentation.hapticsEnabled {
          selectionHaptic.selectionChanged()
          selectionHaptic.prepare()
        }
        updateEdgeAutoscrollIntent(for: gesture, in: scrollView)

      case .changed:
        guard
          let model,
          let scrollView,
          gesture.numberOfTouches == 1,
          hasLongPressDrag,
          creationContextIsValid(model: model)
        else {
          cancelLongPressRecognition()
          return
        }
        let contentY = Double(gesture.location(in: scrollView).y)
        if var drag = blockEditDrag, !drag.hasMoved,
           DayframeCalendarBlockEditMath.exceedsDragSlop(
             currentY: contentY - Double(scrollView.bounds.minY), startY: drag.startViewportY
           ) {
          drag.hasMoved = true
          blockEditDrag = drag
        }
        updateLongPressDrag(contentY: contentY, model: model)
        updateEdgeAutoscrollIntent(for: gesture, in: scrollView)

      case .ended:
        guard
          let model,
          let scrollView,
          hasLongPressDrag,
          creationContextIsValid(model: model)
        else {
          cancelCreationInteraction()
          return
        }
        updateLongPressDrag(
          contentY: Double(gesture.location(in: scrollView).y),
          model: model
        )
        if let drag = blockEditDrag {
          completeBlockEdit(drag, model: model)
        } else {
          completeCreationInteraction()
        }

      case .cancelled, .failed:
        cancelCreationInteraction()
      default:
        break
      }
    }

    func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
      if gestureRecognizer === horizontalPanGesture {
        guard !hasLongPressDrag else { return false }
        guard let view = gestureRecognizer.view else { return false }
        let velocity = horizontalPanGesture.velocity(in: view)
        return abs(velocity.x) > abs(velocity.y) * 0.72
      }

      if gestureRecognizer === pinchGesture {
        return !hasLongPressDrag
      }

      if gestureRecognizer === longPressGesture {
        guard
          let model,
          let scrollView,
          !hasLongPressDrag,
          longPressGesture.numberOfTouches == 1,
          !scrollView.isDragging,
          !scrollView.isDecelerating,
          !refreshControl.isRefreshing,
          !model.presentation.refreshing,
          scrollView.contentOffset.y >= 0,
          pinchGesture.state != .began,
          pinchGesture.state != .changed,
          horizontalPanGesture.state != .began,
          horizontalPanGesture.state != .changed,
          let target = resolveLongPressTarget(for: longPressGesture, model: model, scrollView: scrollView)
        else {
          longPressTarget = nil
          return false
        }
        longPressTarget = target
        selectionHaptic.prepare()
      }

      return true
    }

    func gestureRecognizer(
      _ gestureRecognizer: UIGestureRecognizer,
      shouldReceive touch: UITouch
    ) -> Bool {
      guard gestureRecognizer === longPressGesture else { return true }
      if longPressGesture.numberOfTouches >= 1 {
        cancelLongPressRecognition()
        return false
      }
      return true
    }

    func gestureRecognizer(
      _ gestureRecognizer: UIGestureRecognizer,
      shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer
    ) -> Bool {
      if gestureRecognizer === longPressGesture || otherGestureRecognizer === longPressGesture {
        return false
      }
      return gestureRecognizer === pinchGesture || otherGestureRecognizer === pinchGesture
    }

    private func resolveLongPressTarget(
      for gesture: UIGestureRecognizer,
      model: DayframeCalendarViewModel,
      scrollView: UIScrollView
    ) -> LongPressTarget? {
      let presentation = model.presentation
      let dayKey = presentation.selectedDayKey.trimmingCharacters(in: .whitespacesAndNewlines)
      let hourHeight = Double(model.hourHeight)
      guard
        !dayKey.isEmpty,
        !presentation.isList,
        presentation.dayEndMs > presentation.dayStartMs,
        layout.availableWidth.isFinite,
        layout.hourLabelWidth.isFinite
      else {
        return nil
      }

      let location = gesture.location(in: scrollView)
      let point = DayframeCalendarPoint(x: Double(location.x), y: Double(location.y))
      guard DayframeCalendarLongPressMath.pointIsInTimeline(
        point: point,
        availableWidth: layout.availableWidth,
        hourLabelWidth: layout.hourLabelWidth,
        hourHeight: hourHeight
      ), let slot = DayframeCalendarLongPressMath.slot(
        contentY: point.y,
        hourHeight: hourHeight
      ) else {
        return nil
      }

      // The same day layout the blocks are drawn from (location v4 C6), so a press lands where they are.
      let dayLayout = DayframeCalendarDayLayout.layout(
        entries: presentation.entries.map(\.layoutInput),
        nowMs: presentation.nowMs,
        dayStartMs: presentation.dayStartMs,
        dayEndMs: presentation.dayEndMs,
        hourHeight: hourHeight,
        textScale: model.labelTextScale,
        laneWidth: DayframeCalendarEntryGeometryMath.laneWidth(
          availableWidth: layout.availableWidth,
          hourLabelWidth: layout.hourLabelWidth,
          leadingInset: presentation.entryLeadingInset
        )
      )
      let entriesAtPoint = presentation.entries.compactMap { entry
        -> (entry: DayframeCalendarEntry, frame: DayframeCalendarHitFrame, drawn: DayframeCalendarHitFrame, z: Int)? in
        guard let laidOut = dayLayout[entry.entryId] else {
          return nil
        }
        let block = laidOut.block
        guard let metrics = DayframeCalendarEntryGeometryMath.metrics(
          availableWidth: layout.availableWidth,
          hourLabelWidth: layout.hourLabelWidth,
          semanticTop: block.top,
          semanticHeight: block.height,
          offsetFraction: laidOut.offsetFraction,
          widthFraction: laidOut.widthFraction,
          overlapCount: entry.overlapCount + (laidOut.sharesTarget ? 1 : 0),
          textDensity: entry.textDensity,
          timelineHeight: 24 * hourHeight,
          leadingInset: presentation.entryLeadingInset
        ), metrics.hitFrame.contains(point) else { return nil }
        let visibleHeight = DayframeCalendarBlockVisualMath.metrics(
          semanticHeight: block.height, continuesIntoNextDay: block.continuesIntoNextDay
        ).visualHeight
        let drawn = DayframeCalendarHitFrame(
          minX: metrics.hitFrame.minX, maxX: metrics.hitFrame.maxX,
          minY: block.top, maxY: block.top + visibleHeight
        )
        return (entry, metrics.hitFrame, drawn, laidOut.zIndex)
      }
      // Moments' targets too (dense-day rules), resolved together as the entries layer places them.
      let momentFrames = DayframeCalendarMomentLayout.layout(
        presentation: presentation,
        hourHeight: hourHeight,
        hourLabelWidth: layout.hourLabelWidth
      ).map(\.frame)
      // And the Places lane's items' targets, as the entries layer places them (Codex r1 on #610).
      let laneFrames = DayframeCalendarLaneLayout.layout(
        presentation: presentation,
        hourHeight: hourHeight,
        hourLabelWidth: layout.hourLabelWidth
      ).map(\.frame)
      guard !DayframeCalendarLongPressMath.pointHitsEntry(point: point, frames: momentFrames + laneFrames) else {
        return nil
      }
      if let topZ = entriesAtPoint.map(\.z).max(),
         let hit = entriesAtPoint.last(where: { $0.z == topZ }) {
        let entry = hit.entry
        guard submittedBlockEdit == nil,
              hit.drawn.contains(point),
              entry.canDragEdit, !entry.asking,
              let endMs = entry.stoppedAtMs,
              presentation.dayEndMs - presentation.dayStartMs == 86_400_000,
              entry.startedAtMs >= presentation.dayStartMs,
              endMs <= min(presentation.dayEndMs, presentation.nowMs),
              endMs > entry.startedAtMs else { return nil }
        return .block(BlockEditTarget(
          dayKey: dayKey, dayStartMs: presentation.dayStartMs, entryId: entry.entryId,
          startMs: entry.startedAtMs, endMs: endMs,
          original: DayframeCalendarBlockEditRange(
            startMinute: (entry.startedAtMs - presentation.dayStartMs) / 60_000,
            endMinute: (endMs - presentation.dayStartMs) / 60_000
          ),
          frame: hit.frame, title: entry.title,
          mode: DayframeCalendarBlockEditMath.mode(
            at: point.y, top: hit.drawn.minY, bottom: hit.drawn.maxY
          )
        ))
      }

      return .creation(DayframeCalendarCreateRequest(dayKey: dayKey, startMinute: slot.startMinute))
    }

    private func cancelLongPressRecognition() {
      longPressTarget = nil
      cancelCreationInteraction()
      longPressGesture.isEnabled = false
      longPressGesture.isEnabled = true
    }

    private func updateLongPressDrag(contentY: Double, model: DayframeCalendarViewModel) {
      if blockEditDrag != nil {
        updateBlockEditDrag(contentY: contentY, model: model)
      } else {
        updateCreationDrag(contentY: contentY, model: model)
      }
    }

    private func updateBlockEditDrag(contentY: Double, model: DayframeCalendarViewModel) {
      guard let drag = blockEditDrag else { return }
      let target = drag.target
      guard target.stillMatches(model.presentation),
            let range = DayframeCalendarBlockEditMath.range(
              original: target.original, mode: target.mode, startY: drag.startY,
              currentY: drag.hasMoved ? contentY : drag.startY,
              hourHeight: Double(model.hourHeight),
              latestMinute: (model.presentation.nowMs - target.dayStartMs) / 60_000
            ) else {
        cancelLongPressRecognition()
        return
      }
      model.setBlockEditPreview(DayframeCalendarBlockEditPreview(
        entryId: target.entryId, dayKey: target.dayKey, range: range,
        frame: target.frame, title: target.title
      ))
    }

    private func completeBlockEdit(_ drag: BlockEditDrag, model: DayframeCalendarViewModel) {
      stopEdgeAutoscroll()
      blockEditDrag = nil
      setCreationGestureLock(false)
      let target = drag.target
      guard target.stillMatches(model.presentation), let preview = model.blockEditPreview,
            preview.range != target.original else {
        model.setBlockEditPreview(nil)
        return
      }
      // Hold this placement across the native-to-React handoff. The published edit replaces it.
      // A rejected or stale request has no model update, so its preview expires.
      submittedBlockEdit = target
      let expiry = DispatchWorkItem { [weak self] in
        MainActor.assumeIsolated { self?.clearSubmittedBlockEdit() }
      }
      submittedPreviewExpiry = expiry
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.85, execute: expiry)
      actions.requestBlockEdit(DayframeCalendarBlockEditRequest(
        dayKey: target.dayKey, entryId: target.entryId,
        originalStartMs: target.startMs, originalEndMs: target.endMs,
        startMinute: preview.range.startMinute, endMinute: preview.range.endMinute
      ))
    }

    private func clearSubmittedBlockEdit() {
      submittedPreviewExpiry?.cancel()
      submittedPreviewExpiry = nil
      submittedBlockEdit = nil
      model?.setBlockEditPreview(nil)
    }

    private func updateCreationDrag(
      contentY: Double,
      model: DayframeCalendarViewModel
    ) {
      let transition = DayframeCalendarCreationDragReducer.reduce(
        state: creationDragState,
        event: .changed(contentY: contentY, hourHeight: Double(model.hourHeight))
      )
      creationDragState = transition.state
      if
        let previewStartMinute = transition.previewStartMinute,
        let token = creationPreviewSessionToken
      {
        model.updateCreationPreview(
          sessionToken: token,
          startMinute: previewStartMinute
        )
      }
      if transition.shouldTriggerHaptic, model.presentation.hapticsEnabled {
        selectionHaptic.selectionChanged()
        selectionHaptic.prepare()
      }
    }

    private func completeCreationInteraction() {
      stopEdgeAutoscroll()
      let transition = DayframeCalendarCreationDragReducer.reduce(
        state: creationDragState,
        event: .ended
      )
      creationDragState = transition.state
      if let token = creationPreviewSessionToken {
        model?.clearCreationPreview(sessionToken: token)
      }
      creationPreviewSessionToken = nil
      longPressTarget = nil
      setCreationGestureLock(false)
      if let request = transition.request {
        actions.requestCreateEntry(request)
      }
    }

    private func cancelCreationInteraction() {
      stopEdgeAutoscroll()
      blockEditDrag = nil
      clearSubmittedBlockEdit()
      let transition = DayframeCalendarCreationDragReducer.reduce(
        state: creationDragState,
        event: .cancelled
      )
      creationDragState = transition.state
      if let token = creationPreviewSessionToken {
        model?.clearCreationPreview(sessionToken: token)
      }
      creationPreviewSessionToken = nil
      longPressTarget = nil
      setCreationGestureLock(false)
    }

    private func setCreationGestureLock(_ locked: Bool) {
      guard creationGestureLockActive != locked else { return }
      creationGestureLockActive = locked
      guard let scrollView else { return }
      if locked {
        scrollPanWasEnabled = scrollView.panGestureRecognizer.isEnabled
        pinchWasEnabled = pinchGesture.isEnabled
        horizontalPanWasEnabled = horizontalPanGesture.isEnabled
        scrollView.panGestureRecognizer.isEnabled = false
        pinchGesture.isEnabled = false
        horizontalPanGesture.isEnabled = false
      } else {
        scrollView.panGestureRecognizer.isEnabled = scrollPanWasEnabled
        pinchGesture.isEnabled = pinchWasEnabled
        horizontalPanGesture.isEnabled = horizontalPanWasEnabled
      }
    }

    private func creationContextIsValid(model: DayframeCalendarViewModel) -> Bool {
      let presentation = model.presentation
      return !presentation.selectedDayKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        && presentation.dayEndMs.isFinite
        && presentation.dayStartMs.isFinite
        && presentation.dayEndMs > presentation.dayStartMs
        && layout.availableWidth.isFinite
        && layout.hourLabelWidth.isFinite
        && layout.availableWidth > layout.hourLabelWidth
        && layout.hourLabelWidth >= 0
        && model.hourHeight.isFinite
        && model.hourHeight > 0
    }

    private func updateEdgeAutoscrollIntent(
      for gesture: UILongPressGestureRecognizer,
      in scrollView: UIScrollView
    ) {
      let viewportY = Double(gesture.location(in: scrollView).y - scrollView.bounds.minY)
      guard
        let velocity = DayframeCalendarEdgeAutoscrollMath.velocity(
          viewportY: viewportY,
          viewportHeight: Double(scrollView.bounds.height)
        ),
        velocity != 0,
        (blockEditDrag?.hasMoved ?? (creationDragState.session != nil))
      else {
        stopEdgeAutoscroll()
        return
      }
      edgeAutoscrollVelocity = velocity
      guard edgeAutoscrollDisplayLink == nil else { return }
      edgeAutoscrollLastTimestamp = nil
      let displayLink = CADisplayLink(target: displayLinkProxy, selector: #selector(DisplayLinkProxy.tick(_:)))
      displayLink.preferredFramesPerSecond = 60
      displayLink.add(to: .main, forMode: .common)
      edgeAutoscrollDisplayLink = displayLink
    }

    private func stopEdgeAutoscroll() {
      edgeAutoscrollDisplayLink?.invalidate()
      edgeAutoscrollDisplayLink = nil
      edgeAutoscrollVelocity = 0
      edgeAutoscrollLastTimestamp = nil
    }

    fileprivate func handleEdgeAutoscrollFrame(_ displayLink: CADisplayLink) {
      guard
        let model,
        let scrollView,
        hasLongPressDrag,
        creationContextIsValid(model: model),
        longPressGesture.state == .began || longPressGesture.state == .changed
      else {
        cancelLongPressRecognition()
        return
      }
      let viewportY = Double(longPressGesture.location(in: scrollView).y - scrollView.bounds.minY)
      guard
        let velocity = DayframeCalendarEdgeAutoscrollMath.velocity(
          viewportY: viewportY,
          viewportHeight: Double(scrollView.bounds.height)
        ),
        velocity != 0
      else {
        stopEdgeAutoscroll()
        return
      }
      edgeAutoscrollVelocity = velocity
      guard let previousTimestamp = edgeAutoscrollLastTimestamp else {
        edgeAutoscrollLastTimestamp = displayLink.timestamp
        return
      }
      edgeAutoscrollLastTimestamp = displayLink.timestamp
      let deltaTime = min(1.0 / 15.0, max(0, displayLink.timestamp - previousTimestamp))
      guard let nextOffset = DayframeCalendarEdgeAutoscrollMath.nextContentOffset(
        currentOffset: Double(scrollView.contentOffset.y),
        velocity: edgeAutoscrollVelocity,
        deltaTime: deltaTime,
        hourHeight: Double(model.hourHeight),
        viewportHeight: Double(scrollView.bounds.height)
      ) else {
        cancelLongPressRecognition()
        return
      }
      guard abs(nextOffset - Double(scrollView.contentOffset.y)) > 0.001 else {
        stopEdgeAutoscroll()
        return
      }
      scrollView.setContentOffset(
        CGPoint(x: scrollView.contentOffset.x, y: CGFloat(nextOffset)),
        animated: false
      )
      updateLongPressDrag(
        contentY: Double(longPressGesture.location(in: scrollView).y),
        model: model
      )
    }

    /// Header zoom − / +: one step around the viewport centre. A press during a running step chains
    /// from that step's target, so rapid presses each count; Reduce Motion applies the step at once.
    private func beginButtonZoom(
      direction: Int,
      model: DayframeCalendarViewModel,
      scrollView: UIScrollView
    ) {
      guard !hasLongPressDrag, pinchSession == nil else { return }
      let fromHeight = buttonZoom?.targetHourHeight ?? Double(model.hourHeight)
      let target = DayframeCalendarZoomMath.buttonTarget(hourHeight: fromHeight, direction: direction)
      guard abs(target - Double(model.hourHeight)) > 0.01 else {
        stopButtonZoom()
        return
      }
      let start = DayframeCalendarPinchStart(
        contentOffsetY: Double(scrollView.contentOffset.y),
        hourHeight: Double(model.hourHeight),
        midpointY: Double(scrollView.bounds.height) / 2
      )
      if model.presentation.reduceMotion {
        stopButtonZoom()
        applyButtonZoom(start: start, target: target, progress: 1, model: model, scrollView: scrollView)
        return
      }
      buttonZoom = ButtonZoomAnimation(start: start, targetHourHeight: target, startTimestamp: nil)
      if zoomDisplayLink == nil {
        let displayLink = CADisplayLink(
          target: zoomDisplayLinkProxy,
          selector: #selector(ZoomDisplayLinkProxy.tick(_:))
        )
        displayLink.add(to: .main, forMode: .common)
        zoomDisplayLink = displayLink
      }
    }

    fileprivate func handleButtonZoomFrame(_ displayLink: CADisplayLink) {
      // A finger on the timeline owns the geometry: stop at the step already shown.
      guard
        var animation = buttonZoom,
        let model,
        let scrollView,
        !scrollView.isDragging,
        pinchSession == nil,
        !hasLongPressDrag
      else {
        stopButtonZoom()
        return
      }
      let startTimestamp = animation.startTimestamp ?? displayLink.timestamp
      if animation.startTimestamp == nil {
        animation.startTimestamp = startTimestamp
        buttonZoom = animation
      }
      let progress = (displayLink.targetTimestamp - startTimestamp)
        / DayframeCalendarZoomMath.buttonAnimationDuration
      applyButtonZoom(
        start: animation.start,
        target: animation.targetHourHeight,
        progress: progress,
        model: model,
        scrollView: scrollView
      )
      if progress >= 1 {
        stopButtonZoom()
      }
    }

    private func applyButtonZoom(
      start: DayframeCalendarPinchStart,
      target: Double,
      progress: Double,
      model: DayframeCalendarViewModel,
      scrollView: UIScrollView
    ) {
      let next = DayframeCalendarZoomMath.buttonFrame(
        start: start,
        targetHourHeight: target,
        progress: progress,
        viewportHeight: Double(scrollView.bounds.height)
      )
      model.updateHourHeight(next.hourHeight)
      pendingContentOffsetY = next.contentOffsetY
      scrollView.setContentOffset(
        CGPoint(x: scrollView.contentOffset.x, y: CGFloat(next.contentOffsetY)),
        animated: false
      )
    }

    private func stopButtonZoom() {
      buttonZoom = nil
      zoomDisplayLink?.invalidate()
      zoomDisplayLink = nil
    }

    private func pairedViewportMidpointY(
      for gesture: UIPinchGestureRecognizer,
      in scrollView: UIScrollView
    ) -> Double? {
      guard gesture.numberOfTouches == 2 else { return nil }
      let first = gesture.location(ofTouch: 0, in: scrollView)
      let second = gesture.location(ofTouch: 1, in: scrollView)
      // At release UIKit can report the same position for both contacts before the count drops.
      guard abs(first.x - second.x) + abs(first.y - second.y) > 1 else { return nil }
      return Double((first.y + second.y) * 0.5 - scrollView.bounds.minY)
    }
  }
}

final class DayframeCalendarResolverView: UIView {
  var onResolve: ((UIScrollView) -> Void)?
  var onDetach: (() -> Void)?

  override func didMoveToSuperview() {
    super.didMoveToSuperview()
    resolveScrollView()
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window == nil {
      onDetach?()
    } else {
      resolveScrollView()
    }
  }

  func resolveScrollView() {
    DispatchQueue.main.async { [weak self] in
      guard let self else { return }
      var candidate = self.superview
      while let current = candidate {
        if let scrollView = current as? UIScrollView {
          self.onResolve?(scrollView)
          return
        }
        candidate = current.superview
      }
    }
  }
}

// UIRefreshControl owns the gesture and its inset. This view only replaces the spinner.
private final class DayframeCalendarPullBars: UIView {
  private static let heights: [CGFloat] = [18, 30, 40, 24, 14, 34]
  private let bars = heights.map { _ in CALayer() }
  private var colors: [String] = []
  private var pulsing = false

  override init(frame: CGRect = .zero) {
    super.init(frame: frame)
    isUserInteractionEnabled = false
    accessibilityElementsHidden = true
    alpha = 0
    for (index, bar) in bars.enumerated() {
      let height = Self.heights[index]
      bar.bounds = CGRect(x: 0, y: 0, width: 9, height: height)
      bar.anchorPoint = CGPoint(x: 0.5, y: 1)
      bar.position = CGPoint(x: 6 + CGFloat(index) * 12, y: 40)
      bar.cornerRadius = 4
      layer.addSublayer(bar)
    }
  }

  required init?(coder: NSCoder) { nil }

  func setColors(_ next: [String]) {
    guard next != colors else { return }
    colors = next
    for (bar, color) in zip(bars, next) {
      bar.backgroundColor = UIColor(dayframeCSS: color).cgColor
    }
    if colors.count != bars.count { reset() }
  }

  func reset() {
    update(distance: 0, refreshing: false, reduceMotion: true)
  }

  func update(distance: CGFloat, refreshing: Bool, reduceMotion: Bool) {
    let progress = min(1, max(0, distance / 90))
    let visible = refreshing ? 1 : progress
    let nextPulse = refreshing && !reduceMotion
    if pulsing == nextPulse && visible == 0 && alpha == 0 { return }
    if pulsing != nextPulse {
      pulsing = nextPulse
      for (index, bar) in bars.enumerated() {
        bar.removeAnimation(forKey: "refresh")
        if nextPulse {
          let animation = CABasicAnimation(keyPath: "transform.scale.y")
          animation.fromValue = 1
          animation.toValue = 0.4
          animation.duration = 0.25
          animation.autoreverses = true
          animation.repeatCount = .infinity
          animation.beginTime = CACurrentMediaTime() + Double(index) * 0.05
          animation.fillMode = .backwards
          bar.add(animation, forKey: "refresh")
        }
      }
    }
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    alpha = visible
    for (index, bar) in bars.enumerated() {
      let scale = refreshing ? 1 : max(0.001, min(1, progress * 1.6 - CGFloat(index) * 0.12))
      bar.transform = CATransform3DMakeScale(1, scale, 1)
    }
    CATransaction.commit()
  }
}
