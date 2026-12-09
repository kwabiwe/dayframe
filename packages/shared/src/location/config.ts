export type LocationEngineConfig = {
  algorithmVersion: string;
  distanceIntervalMeters: number;
  deferredUpdatesDistanceMeters: number;
  deferredUpdatesIntervalMs: number;
  deferredTimeoutMs: number;
  pausesUpdatesAutomatically: boolean;
  maxAcceptedHorizontalAccuracyMeters: number;
  highQualityHorizontalAccuracyMeters: number;
  maxAccuracyAllowanceMeters: number;
  unknownStayBaseRadiusMeters: number;
  maxContinuityGapMs: number;
  segmentFinalisationLagMs: number;
  /** Trip legs (location v4 step 6): below this a credible reading is still. */
  tripStillSpeedMps: number;
  /** Trip legs: the fastest a reading on foot moves. */
  tripFootMaximumSpeedMps: number;
  /** Trip legs: from this a reading is in a vehicle whatever Core Motion says. */
  tripVehicleMinimumSpeedMps: number;
  /** Trip legs: stillness this long inside a trip is a stop (a change or a wait) between legs. */
  tripStopMinimumMs: number;
  /** Trip legs: shorter legs merge into a neighbour, unless they are walks between two vehicle legs. */
  tripLegMinimumMs: number;
  /** Trip legs: a walk between two vehicle legs stays its own leg (a change) from this long. */
  tripChangeWalkMinimumMs: number;
  /** Trip legs: a silence this long between distant accurate readings is a leg of its own (underground). */
  tripUnseenLegMinimumMs: number;
  /** Trip legs: an unseen leg spans at least this far... */
  tripUnseenLegMinimumMeters: number;
  /** ...at an average speed in this range. */
  tripUnseenLegMinimumSpeedMps: number;
  tripUnseenLegMaximumSpeedMps: number;
  /**
   * ...and genuine accepted readings better than this (design §8: cell-only fixes are worse) came in
   * between no more often than one per `tripUnseenSparseReadingIntervalMs` on average; a reading too
   * broad to accept but better than this came in between not at all.
   */
  tripUnseenObservedAccuracyMeters: number;
  tripUnseenSparseReadingIntervalMs: number;
  /**
   * Trip legs: whether leg ends are matched against the bundled stations. Off only for replays of
   * exported evidence whose positions are relative to a hidden origin (the scoring harness).
   */
  tripStationsEnabled: boolean;
  /** Trip legs: without stations, a vehicle leg sustaining this median speed (above UK motorway limits) is an unsure train, car the runner-up. */
  tripTrainSpeedOnlyMinimumMps: number;
  /** Trip legs: how many credible readings a speed-only train needs. */
  tripTrainSpeedOnlyMinimumReadings: number;
  /** Trip legs: a leg's end is at a station within this distance of it. */
  tripStationRadiusMeters: number;
  /** Trip legs: a train sustains at least this speed for half its credible readings, and never exceeds the maximum. */
  tripTrainMinimumSpeedMps: number;
  tripTrainMaximumSpeedMps: number;
  /** Trip legs: a train's speed is sustained over at least this many credible readings... */
  tripTrainSustainedMinimumReadings: number;
  /** ...with few stops: on average at least this far apart (a bus stops every 200–600 m, design §8). */
  tripTrainMinimumStopSpacingMeters: number;
  /** Trip legs: a tram's median speed stays under this. */
  tripTramMaximumSpeedMps: number;
  savedPlaceMinimumDwellMs: number;
  savedPlaceExitReentryGraceMs: number;
  savedPlaceQuietGapMaxMs: number;
  savedPlaceOpenVisitPresenceMaximumMs: number;
  savedPlaceVisitDepartureLagMaximumMs: number;
  savedPlaceArrivalCorroborationWindowMs: number;
  savedPlaceVisitEarlyArrivalMaximumMs: number;
  savedPlaceArrivalMinimumStrongPointCount: number;
  savedArrivalWitnessMinimumSpanMs: number;
  unknownStayCandidateDwellMs: number;
  unknownStayReviewDwellMs: number;
  minimumGpsSamplesForUnanchoredStay: number;
  outsideConfirmationCount: number;
  movementSpeedThresholdMps: number;
  movementDisplacementThresholdMeters: number;
  commuteMinimumDurationMs: number;
  commuteMaximumDurationMs: number;
  commuteMinimumEndpointDistanceMeters: number;
  commuteLocalMovementMaximumEndpointDistanceMeters: number;
  commuteMinimumRouteDistanceMeters: number;
  commuteMinimumRouteEfficiency: number;
  commuteFasterMovementThresholdMps: number;
  commuteMinimumReliableSpeedSamples: number;
  commuteKnownPlacesShortJourneySpeedSamples: number;
  commuteMaximumSpeedAccuracyMeters: number;
  commuteSamePlaceMinimumRouteDistanceMeters: number;
  commuteSamePlaceMinimumExcursionMeters: number;
  commuteSamePlaceMinimumRouteSamples: number;
  visitContinuityMaximumEndpointDistanceMeters: number;
  visitContinuityMaximumTransitionMs: number;
  visitContinuityMaximumRouteDistanceMeters: number;
  visitContinuityPedestrianSpeedThresholdMps: number;
  sparseUnknownContinuityMaximumGapMs: number;
  sparseUnknownContinuityMaximumDistanceMeters: number;
  physicalStopRadiusMeters: number;
  physicalStopMinimumDurationMs: number;
  physicalStopMinimumSlowSpreadMs: number;
  physicalStopUnanchoredMinimumSlowSamples: number;
  physicalStopUnanchoredMinimumSlowSpreadMs: number;
  physicalStopBoundaryWindowMs: number;
  physicalStopVisitCarriedMinimumMs: number;
  physicalStopVisitDepartureLagMaximumMs: number;
  physicalStopAbsorbExtensionMs: number;
  physicalStopStillSilenceMaximumMs: number;
  physicalStopStillSilenceMovingAllowanceMs: number;
  physicalStopStillSilenceStationaryMinimumShare: number;
  physicalStopStillSilenceWalkingMaximumShare: number;
  physicalStopStillSilenceRestlessMaximumMs: number;
  physicalStopStillSilenceEdgeMs: number;
  physicalStopAbsorbToleranceMs: number;
  motionStillBridgeMs: number;
  motionMinimumBlockMovingMs: number;
  motionBoundaryToleranceMs: number;
  motionMinimumModeMs: number;
  motionStillWindowMs: number;
  motionMinimumStillMs: number;
  motionTravelModeMinimumShare: number;
  motionTravelModeMinimumCoverage: number;
  speedTravelModeMinimumFixes: number;
  speedTravelModeDriveMps: number;
  speedTravelModeWalkMaximumMps: number;
  speedTravelModeWalkMinimumMps: number;
  speedTravelModeMinimumDistanceMeters: number;
  motionMaximumWalkingSpeedMps: number;
  motionMaximumRunningSpeedMps: number;
  motionMaximumCyclingSpeedMps: number;
  motionMaximumAutomotiveSpeedMps: number;
  placeOutingMinimumMs: number;
  placeOutingMinimumDistanceMeters: number;
  rawEvidenceRetentionDays: number;
  maxEvidenceItemsPerUpload: number;
};

/**
 * Initial iOS V2 profile. `distanceIntervalMeters` is Core Location's movement
 * filter, not a periodic dwell clock. Visits and geofences provide additional
 * arrival/departure anchors, while deferred updates reduce delivery frequency
 * without discarding the ordered samples in a delivered batch.
 */
export const LOCATION_ENGINE_V2_CONFIG: LocationEngineConfig = {
  algorithmVersion: "location-v2.0",
  distanceIntervalMeters: 75,
  deferredUpdatesDistanceMeters: 200,
  deferredUpdatesIntervalMs: 300_000,
  deferredTimeoutMs: 300_000,
  pausesUpdatesAutomatically: false,
  maxAcceptedHorizontalAccuracyMeters: 200,
  highQualityHorizontalAccuracyMeters: 65,
  maxAccuracyAllowanceMeters: 60,
  unknownStayBaseRadiusMeters: 120,
  maxContinuityGapMs: 720_000,
  segmentFinalisationLagMs: 600_000,
  tripStillSpeedMps: 0.5,
  tripFootMaximumSpeedMps: 2.5,
  tripVehicleMinimumSpeedMps: 8,
  tripStopMinimumMs: 60_000,
  tripLegMinimumMs: 120_000,
  tripChangeWalkMinimumMs: 90_000,
  tripUnseenLegMinimumMs: 300_000,
  tripUnseenLegMinimumMeters: 1_000,
  tripUnseenLegMinimumSpeedMps: 5,
  tripUnseenLegMaximumSpeedMps: 25,
  tripUnseenObservedAccuracyMeters: 500,
  tripUnseenSparseReadingIntervalMs: 180_000,
  tripStationsEnabled: true,
  tripTrainSpeedOnlyMinimumMps: 33,
  tripTrainSpeedOnlyMinimumReadings: 5,
  tripStationRadiusMeters: 500,
  tripTrainMinimumSpeedMps: 15,
  tripTrainMaximumSpeedMps: 55,
  tripTrainSustainedMinimumReadings: 3,
  tripTrainMinimumStopSpacingMeters: 1_000,
  tripTramMaximumSpeedMps: 20,
  savedPlaceMinimumDwellMs: 300_000,
  savedPlaceExitReentryGraceMs: 300_000,
  savedPlaceQuietGapMaxMs: 1_800_000,
  // A corroborated arrival-only Visit at a saved place means iOS saw the device
  // arrive. A still phone records nothing, so presence continues through silence
  // to the next same-place observation (or to processing time for an open stay),
  // but never past contradicting evidence, never past the departure iOS later
  // reports for that Visit, and never longer than this cap.
  savedPlaceOpenVisitPresenceMaximumMs: 64_800_000,
  // iOS reports a Visit's departure shortly after the device leaves (about a
  // minute after the geofence exit on 3 Oct). Without a corroborated arrival,
  // whose presence already reaches the departure evidence, a completed
  // saved-place Visit ending no later than this after the earliest departure
  // evidence keeps presence up to that evidence. A longer overrun means the
  // Visit is contradicted, and the ordinary midpoint estimate applies.
  savedPlaceVisitDepartureLagMaximumMs: 300_000,
  savedPlaceArrivalCorroborationWindowMs: 300_000,
  // iOS can date an arrival Visit before the car stops (by up to 157 s in a
  // staging week; 2 of 39 arrivals). Accurate approach fixes within this long
  // after its arrival time, followed by the place's entry or a strong inside
  // fix, mark it early-dated rather than contradicted: it is corroborated from
  // that observed arrival instead.
  savedPlaceVisitEarlyArrivalMaximumMs: 180_000,
  savedPlaceArrivalMinimumStrongPointCount: 2,
  savedArrivalWitnessMinimumSpanMs: 120_000,
  unknownStayCandidateDwellMs: 600_000,
  // Location v3 (PRD D19, A3): an unknown stay reaches Review from 10 minutes; shorter ones stay
  // inside their Move as a stop.
  unknownStayReviewDwellMs: 600_000,
  minimumGpsSamplesForUnanchoredStay: 3,
  outsideConfirmationCount: 2,
  movementSpeedThresholdMps: 1.5,
  movementDisplacementThresholdMeters: 150,
  commuteMinimumDurationMs: 180_000,
  commuteMaximumDurationMs: 21_600_000,
  commuteMinimumEndpointDistanceMeters: 800,
  commuteLocalMovementMaximumEndpointDistanceMeters: 450,
  commuteMinimumRouteDistanceMeters: 1_200,
  commuteMinimumRouteEfficiency: 0.25,
  commuteFasterMovementThresholdMps: 2.8,
  commuteMinimumReliableSpeedSamples: 3,
  // A journey under the minimum duration between two different saved or
  // learned places at least `commuteMinimumEndpointDistanceMeters` apart needs
  // this many independent fast observations instead: both stays already show
  // the device was at each place, so the route only has to show movement. On
  // 5 Oct iOS delivered just two readings on a 100-second drive between them.
  commuteKnownPlacesShortJourneySpeedSamples: 2,
  commuteMaximumSpeedAccuracyMeters: 65,
  commuteSamePlaceMinimumRouteDistanceMeters: 1_800,
  commuteSamePlaceMinimumExcursionMeters: 650,
  commuteSamePlaceMinimumRouteSamples: 3,
  visitContinuityMaximumEndpointDistanceMeters: 450,
  visitContinuityMaximumTransitionMs: 2_700_000,
  visitContinuityMaximumRouteDistanceMeters: 1_200,
  visitContinuityPedestrianSpeedThresholdMps: 2.5,
  // Core Location commonly goes quiet during a stationary visit. Two parts of
  // the same tight unknown cluster may bridge this bounded quiet period only
  // when there is no contradictory route/place evidence between them.
  sparseUnknownContinuityMaximumGapMs: 3_600_000,
  sparseUnknownContinuityMaximumDistanceMeters: 120,
  // Physical stops exist independently of place identity or Review eligibility.
  // A stop needs accurate slow fixes spread over time plus observed movement on
  // both sides. A native Visit can corroborate but never sets duration alone:
  // iOS reported 5–7 minute Visits for owner-confirmed 30–60 second drop-offs.
  physicalStopRadiusMeters: 100,
  physicalStopMinimumDurationMs: 180_000,
  physicalStopMinimumSlowSpreadMs: 60_000,
  physicalStopUnanchoredMinimumSlowSamples: 3,
  physicalStopUnanchoredMinimumSlowSpreadMs: 180_000,
  physicalStopBoundaryWindowMs: 900_000,
  // A parked phone records one fix and then nothing until it moves. A compatible
  // completed Visit spanning that fix can carry the stop through the silence
  // when the observed departure falls within this lag of the Visit's reported
  // departure, and the Visit lasted long enough that iOS's overstatement of
  // brief stops (5–7 minutes for owner-labelled drop-offs) cannot explain it.
  // A geofence crossing inside the silence means the device moved, so the
  // silence is not carried.
  physicalStopVisitCarriedMinimumMs: 600_000,
  physicalStopVisitDepartureLagMaximumMs: 300_000,
  // A physical stop that covers promoted stays (within the tolerance) and
  // extends them by at least this much replaces them: place logic split or
  // shortened one stop at a silence, an exit or edge matches. Across retained
  // traces, stops and promoted stays otherwise agree within about three minutes.
  physicalStopAbsorbExtensionMs: 300_000,
  // Card J (owner, 27 Oct 2026): a phone left still (a meal, a cinema) can go quiet for well over an hour.
  // A stop may bridge a silence longer than the usual bound when nothing was received in it, no geofence
  // was crossed, and Core Motion covered it with positive stillness: stationary for at least this share,
  // walking for at most this share, driving, cycling or running for at most a few minutes at any confidence
  // and only near its edges (parking, then pulling away), and never this long without a stationary reading (iOS reports "unknown"
  // between them while a phone lies still; the owner's evening was 42 % stationary, 47 % unknown, 9 %
  // walking, its longest spell without stationary 12 minutes). The readings either side, close together,
  // are one stop. Never longer than this.
  physicalStopStillSilenceMaximumMs: 21_600_000,
  physicalStopStillSilenceMovingAllowanceMs: 300_000,
  physicalStopStillSilenceStationaryMinimumShare: 0.3,
  physicalStopStillSilenceWalkingMaximumShare: 0.25,
  physicalStopStillSilenceRestlessMaximumMs: 1_200_000,
  // Vehicle movement in a still silence only this near its edges (parking, pulling away); one further in is
  // a journey, so the silence is no stop.
  physicalStopStillSilenceEdgeMs: 600_000,
  physicalStopAbsorbToleranceMs: 120_000,
  // Motion & Fitness activity (Core Motion) times journeys; it never places the
  // device. Movement separated by no more than this much stillness (a crossing,
  // a red light on foot) is one moving block; longer stillness separates blocks.
  motionStillBridgeMs: 120_000,
  // A block with less movement than this (crossing a room) is not a journey.
  motionMinimumBlockMovingMs: 60_000,
  // A journey's moving block may begin or end this long beyond the stays' own
  // boundaries: iOS dates Visits within a few minutes, and the walk to the car
  // can begin before the departure it reports.
  motionBoundaryToleranceMs: 180_000,
  // A block travelled at least this long in a mode could have covered that
  // mode's distance: on a short hop the walks to and from the car can outlast
  // the drive.
  motionMinimumModeMs: 30_000,
  // A journey's start or end is observed only when, in this window before or
  // after it, Core Motion reported no movement and at least this much
  // confident stillness: iOS breaks stillness with brief unknown spells, but a
  // moment of stillness followed by unknown is not a stop.
  motionStillWindowMs: 240_000,
  motionMinimumStillMs: 60_000,
  // A journey's travel mode is the fastest mode sustained for
  // `motionMinimumModeMs` and at least this share of its movement (a short
  // drive is mostly the walks to and from the car), when movement covers at
  // least `motionTravelModeMinimumCoverage` of the journey. An unknown (or
  // low-confidence moving) spell between two of the same mode, with no
  // stillness between, carries that mode: stop-and-go driving reads as long
  // unknown spells (location v3 bug 9).
  motionTravelModeMinimumShare: 0.25,
  motionTravelModeMinimumCoverage: 0.5,
  // Without a mode from Motion & Fitness, the journey's own accurate route
  // fixes decide it: at least this many independent ones faster than
  // `speedTravelModeDriveMps` is a drive (Core Motion often needs a minute or
  // two to call one, so 1–2 minute drives have only unknown records); at least
  // this many at walking pace and none faster is a walk. A journey whose stays
  // are at least `speedTravelModeMinimumDistanceMeters` apart in a straight
  // line, covered faster than `speedTravelModeDriveMps` over its whole time,
  // is a drive too (a 1.4-minute school run: 870 m in 83 s, fixes without
  // native speed).
  speedTravelModeMinimumFixes: 3,
  speedTravelModeDriveMps: 8,
  speedTravelModeWalkMaximumMps: 2.2,
  speedTravelModeWalkMinimumMps: 0.5,
  speedTravelModeMinimumDistanceMeters: 500,
  // A moving block can only explain endpoints this far apart per second of it.
  motionMaximumWalkingSpeedMps: 3,
  motionMaximumRunningSpeedMps: 7,
  motionMaximumCyclingSpeedMps: 15,
  motionMaximumAutomotiveSpeedMps: 70,
  // Time away from a saved or learned place: two stays there with no journey
  // that qualifies between them, an absence of at least this long (and at most
  // `commuteMaximumDurationMs`), and the phone clearly away (a stop elsewhere,
  // or `outsideConfirmationCount` accurate readings at least this far from
  // the place, beyond its radius, accuracy included) become one Review-only item.
  placeOutingMinimumMs: 300_000,
  placeOutingMinimumDistanceMeters: 150,
  rawEvidenceRetentionDays: 7,
  maxEvidenceItemsPerUpload: 100
};

/** A short saved-place visit needs a first-hand, accurate inside reading. */
export const CONFIRMED_SAVED_VISIT_MINIMUM_MS = 2 * 60_000;
