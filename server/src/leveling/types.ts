// Shared types for the Smart AC Leveling v2 controller (server/src/leveling/).
// Pure data shapes only — no I/O, no classes. The v1 files (ac-leveler.ts /
// ac-leveling.ts) stay untouched until cutover; v2 deliberately re-declares its
// own types so deleting v1 later is a pure file removal.

export type PowerSource = "grid" | "gen" | "none";

/**
 * Effective controller mode, derived each evaluation from ModeState.
 * Priority when several conditions overlap: COLLAPSED > FLOORS > GRID_FULL > SETTLING > NORMAL.
 * - NORMAL:    free to reduce and raise (subject to pacing).
 * - SETTLING:  a recent command batch hasn't settled — reductions allowed, raises paced.
 * - FLOORS:    entering gen (changeover OR cold start): hold every ON managed AC at its
 *              floor, re-asserting until the shadow confirms and the compressor ramp passes.
 * - GRID_FULL: entering grid: drive every ON managed AC to its ceiling in one batch and
 *              restore sheds ("start all to full, then drop when needed" — user 2026-07-23);
 *              the graduated reducer trims if the meter objects. Ends on confirmation,
 *              over-limit action, manual change, or its backstop.
 * - COLLAPSED: probable breaker trip / blackout — raises and restores frozen, manual-intent
 *              minting suppressed; reductions still allowed.
 */
export type Mode = "NORMAL" | "SETTLING" | "FLOORS" | "GRID_FULL" | "COLLAPSED";

export type Severity = "mild" | "severe" | "extreme";

/**
 * What the meter says about a reducing batch we have already commanded — the
 * single trend judgment every ladder rung consults (`cutTrendOf` in sensing.ts).
 *
 * - `none`     nothing in flight.
 * - `settling` in flight, inside its landing grace: trusted, but unproven.
 * - `arriving` the fall from the cut's own anchor has reached the promised
 *              fraction of what was commanded — the amps are demonstrably
 *              leaving, so the sustained clock rebases and the rungs hold.
 * - `stalled`  past the grace with the fall still short: lateness that never
 *              shrinks is not a claim, it is a bet. The last rung runs.
 */
export type CutTrend = "none" | "settling" | "arriving" | "stalled";

/** One whole-house meter reading (the only feedback signal in the system). */
export interface MeterReading {
  /** Grid line amps (current_1 on the ESP payload). */
  gridAmps: number;
  /** Generator line amps (current_2). */
  genAmps: number;
  /** Ingest timestamp (ms). */
  at: number;
}

/** Events emitted by the sensing reducer; the controller shell fans them out. */
export type MeterEvent =
  | { kind: "source_changed"; from: PowerSource; to: PowerSource }
  | { kind: "esp_gap"; gapMs: number }
  /**
   * The generator browned out while we were riding near its limit — an ESP
   * power gap is the only evidence of it this house has. Not a trip and not a
   * freeze: the ceiling comes down and the ordinary ladder respects it.
   */
  | { kind: "strain_derate"; amps: number; source: PowerSource; gapMs: number; preGapAmps: number }
  | { kind: "collapse"; fromAmps: number; toAmps: number; source: PowerSource }
  | { kind: "collapse_recovered"; source: PowerSource }
  /** A collapse-shaped drop the controller's own cut explains — latch withheld. */
  | { kind: "collapse_suppressed"; fromAmps: number; toAmps: number; creditAmps: number; source: PowerSource }
  /**
   * A collapse-shaped fall nobody commanded, but the line is still carrying
   * enough load that it is not provably a trip. Not a latch — a stand-down: the
   * controller must not spend into a trough it cannot explain.
   */
  | { kind: "unexplained_fall"; fromAmps: number; toAmps: number; unexplainedAmps: number; source: PowerSource }
  | { kind: "bucket_empty"; severity: "mild" | "severe" }
  | { kind: "meter_frozen"; frozenForMs: number; amps: number }
  | { kind: "meter_unfrozen"; frozenForMs: number };

/** Latched probable-trip/blackout state. */
export interface CollapseLatch {
  /** Smoothed measured just before the collapse — recovery target reference. */
  preMedianAmps: number;
  /** Safety expiry (ms timestamp): the freeze can never strand the controller. */
  until: number;
}

/** Rolling meter state owned by the sensing reducer. Immutable — every ingest returns a new one. */
export interface MeterState {
  source: PowerSource;
  lastReadingAt: number;
  /** Recent measured amps on the active source, newest last (bounded ring). */
  recent: readonly number[];
  /** Leaky-bucket points remaining before an over-limit action triggers. */
  overLimitBudget: number;
  /** Over-limit readings of the current episode (sizes the meter-based cut). */
  overLimitReadings: readonly number[];
  /** Timestamp when the current uninterrupted genuine-headroom stretch began, or null. */
  calmSince: number | null;
  /**
   * The fan path's OWN calm anchor, maintained EXACTLY in parallel with
   * `calmSince` by every meter-side break/stamp — but spared by a fan-only SPEND
   * (see `resetCalm({ fanSpend: true })`). A fan restore rewinds the main clock
   * so a level raise cannot land on the amps the fan just took (invariant 18: two
   * fatal raises 12s/17s after a fan restore), yet a fan hold's own 60s first
   * gear must NOT then wait behind every OTHER hold's fan step — "fans do not
   * queue behind fans" (2026-08-09, the 16:22Z gen cycle #11098-#11126, where
   * Abdullah's restore + raise repeatedly reset the shared clock Abdu's first
   * gear was counting down). In-memory only, like `calmSince`.
   */
  fanCalmSince: number | null;
  /**
   * Calm stand-down after an unexplained collapse-shaped fall (see the
   * `unexplained_fall` event). A trough we cannot explain is not headroom: live
   * 2026-08-02 17:40 a real break left a 5.9A residual that read as PERFECT
   * calm, and the controller raised three levels into a line that had just cut
   * out — the second break followed four minutes later.
   */
  calmHoldUntil: number;
  /**
   * The mean just before a still-developing fall, held briefly so the latch
   * survives the smoothing window. The 4-wide median this was written against
   * flipped on the THIRD post-cliff reading, which collapsed the measured drop
   * from 9.8A to 5.2A and closed the latch window before the fall had finished
   * arriving. At the 8-wide window (2026-08-05) it flips on the FIFTH instead,
   * so the anchor is needed later and less often — never sooner.
   */
  cliffAnchor: { medianAmps: number; at: number } | null;
  /**
   * Readings ingested since the last discontinuity (source change, ESP gap,
   * collapse latch or recovery). The flicker estimator sees only these: a trip's
   * own cliff is a huge jump, and letting it into the ring pinned the estimate
   * at its cap for the ~8 readings AFTER a breaker proved it could not hold —
   * exactly when tolerance must be at its lowest.
   */
  flickerSamples: number;
  /**
   * When the SMOOTHED mean first went over the effective limit in the current
   * unbroken stretch, or null. Magnitude alone cannot classify a slow kill: a
   * mean 0.6–1.0A over is "mild" forever, and level cuts wind down over minutes
   * while the breaker's thermal budget is ~2–4. Time is the missing dimension.
   */
  smoothedOverSince: number | null;
  collapse: CollapseLatch | null;
  /**
   * Frozen-meter tracking (device-level, survives source changes): the last
   * RAW channel pair and when it last showed a micro-change. A live CT always
   * jitters; a stream of bit-identical payloads is a hung ESP, not a flat load.
   */
  lastRaw: { gridAmps: number; genAmps: number } | null;
  lastMicroChangeAt: number;
  frozen: boolean;
  /**
   * Post-collapse limit derate: a breaker that just tripped is HOT and holds
   * less than its rating until it cools. Rides through the per-source episodic
   * reset (it is safety knowledge about a line, not episode bookkeeping), so it
   * records which source it applies to.
   */
  derate: { source: PowerSource; amps: number; until: number } | null;
  /**
   * Generator STRAIN: brownouts we rode into, rather than a breaker that
   * opened. 46 °C ambient derates a genset, and the honest evidence that the
   * real safe ceiling is below the configured one is that the line browned out
   * (an ESP power gap) while we sat within an amp of the limit. Separate from
   * `derate` because the two answer different questions and carry different
   * caps — and because a strain derate must never read as a trip: it latches
   * nothing, freezes nothing, and only shrinks the ceiling the ladder already
   * respects. Per-source, exactly like `derate`.
   */
  strainDerate: { source: PowerSource; amps: number; until: number } | null;
  /**
   * When each recent strain event happened (bounded, pruned to its window).
   * ONE brownout is a generator having a moment; two inside ten minutes is the
   * line telling us what it can actually hold. Episodic — reset per source,
   * like the over-limit readings — while the derate it produces rides through.
   */
  strainEvents: readonly number[];
  /**
   * Load this controller has COMMANDED off/down but the meter has not shown yet
   * — the mirror of `rampAbsorbedAmps` for the falling direction. A shed's
   * compressor stops somewhere between 6 s and minutes after the send, so the
   * drop lands as one cliff long after the batch; without this credit the
   * collapse detector reads our own shed as a breaker trip (live 2026-07-28
   * 07:23: gen 11.5A → 4.5A one minute after shedding the last two ACs, which
   * latched COLLAPSED, froze every restore for 5 min and derated the gen limit).
   * `absorbedAmps` ratchets on the deepest fall below `anchorAmps`, so credit is
   * spent once the meter has actually shown the cut.
   */
  pendingCut: {
    anchorAmps: number;
    amps: number;
    absorbedAmps: number;
    until: number;
    /**
     * How much of `amps` a SPENDER may be admitted against (2026-08-31): the
     * part that freed budget the limit did not need back: a room switched off by
     * any hand, a manual level-down, an idle demote of dormant capacity.
     *
     * ZERO for an over-limit reduction, a FLOORS clamp, the peer floor-downs
     * bundled into a restore and a swap's donor off: those amps are already
     * spoken for by the breaker, by the entry policy, by the turn-on in their
     * own batch (invariant 69), and handing them to a spender turns the
     * reducer's own work into a cut → raise → cut cycle. Staged in the
     * acceptance harness, the 2026-07-30 turn-on replay answered its own
     * reduction with a peer raise 20 s later, went over again, cut a second room
     * and raised again: four batches, one limit cycle.
     *
     * Tracked as amps rather than a flag because the two kinds STACK: a user's
     * off thirty seconds after a reduction really did free its own draw, and the
     * credit is one pooled number, so that off contributes its own amps and
     * nothing more. The reverse order does NOT compose: a reduction arriving on
     * top of an off zeroes this, because it re-bases the pool's single anchor and
     * clock and because the ladder has just acted (see `noteCommandedCut`).
     * Never more than `amps`.
     *
     * The DEMAND side (`commandedCutCreditAmps`) ignores this and still counts
     * every cut: "do not demand these amps twice" is true whatever freed them.
     */
    spendableAmps: number;
  } | null;
}

/** What the decision pipeline needs to know about the meter, per evaluation. */
export interface MeterView {
  source: PowerSource;
  /** Median-smoothed measured amps (last 8 readings — `SMOOTH_WINDOW`). */
  smoothedAmps: number;
  /** Latest raw reading on the active source. */
  latestAmps: number;
  /** Number of readings in the smoothing window (trust gate). */
  sampleCount: number;
  /** Milliseconds of uninterrupted genuine headroom (SMOOTHED ≤ limit − margin). */
  calmMs: number;
  /**
   * The same clock as `calmMs`, computed from the fan path's own anchor
   * (`MeterState.fanCalmSince`). Identical to `calmMs` everywhere EXCEPT across a
   * fan-only spend, which rewinds `calmMs` (raises must still wait — invariant
   * 18) but leaves this one running so a fan hold's first gear is not queued
   * behind another hold's fan step (2026-08-09, #11098-#11126). `planFanRestore`
   * reads this; every other spender reads `calmMs`.
   */
  fanCalmMs: number;
  /**
   * Milliseconds the SMOOTHED mean has sat continuously over the effective
   * limit (0 when it is not). Severity escalates on this clock as well as on
   * magnitude — a sustained ride the reducer cannot fix with level cuts is an
   * emergency however small its overshoot.
   */
  smoothedOverMs: number;
  overLimitBudget: number;
  overLimitReadings: readonly number[];
  collapsed: boolean;
  /** Readings arrive but carry no micro-variation — hung sensor, value is a lie. */
  frozen: boolean;
  /**
   * Live supply-flicker estimate in amps (0 when unestimable or stale). A
   * generator wobbles reading-to-reading where the grid does not; a raw
   * reading within this much of the limit is supply noise, not load. Severity
   * classification discounts by it — the smoothed mean never is. This is the
   * ACCURATE figure (second-largest event); a SPENDER reads `flickerMarginAmps`.
   */
  flickerAmps: number;
  /**
   * The wobble a SPENDER must SURVIVE — the LARGEST reverting excursion, not the
   * second-largest `flickerAmps` above. A fan- or shed-restore admitted with only
   * the runner-up of margin re-crosses on the biggest spike and bounces
   * (2026-08-06); classification wants the honest figure, admission wants the
   * conservative one (hard rule 5c: a guard sized against the whole quantity it
   * guards; invariant 58). Same caps/min-samples/discontinuity rules as
   * `flickerAmps`, and equal to it on a QUIET or GRID line (both 0) — so grid and
   * every steady hour are unchanged. It DIVERGES on a lone spike: classification
   * reads 0 (the 2-event guard — one spike must not loosen the severe bar), but
   * this reads the spike's size, because a spender must survive even a single
   * observed spike (no 2-event guard here). 0 when unestimable or stale.
   */
  flickerMarginAmps: number;
  /**
   * Amps to subtract from the configured limit for the active source right now
   * (0 normally). Grows with each recent power collapse — see the derate note
   * on MeterState. EVERY limit consumer must apply it, or the reducer and the
   * sensing bucket would disagree about what "over" means.
   */
  derateAmps: number;
  /**
   * Load we have already COMMANDED off that the meter has not shown yet (the
   * unabsorbed remainder of `MeterState.pendingCut`). The demand-side half of
   * "a drop we commanded is not a breaker trip": while a cut is still landing,
   * these amps are not outstanding load and must not be demanded a second time
   * from another room.
   */
  commandedCutCreditAmps: number;
  /**
   * The smoothed meter when the in-flight reducing batch was commanded (0 when
   * none). Where the meter came FROM, so a consumer can work out where it is
   * heading rather than trusting a value the cut has not finished moving.
   */
  commandedCutAnchorAmps: number;
  /**
   * Everything the current cut episode has commanded off, absorption-INCLUDED
   * (the credit above is what the meter has not shown yet; this is the whole
   * of it). The settle hold needs the total: a cut lands over minutes, and
   * while it lands the credit shrinks to nothing even though the amps really
   * are on their way out. Live 2026-08-03 00:41Z the reducer shipped three
   * batches in 13 seconds — 12.9A commanded off for a 0.4A deficit.
   */
  commandedCutTotalAmps: number;
  /**
   * How long the in-flight cut episode has been travelling (0 when none). A
   * credit is a claim that amps are LATE, and lateness that never shrinks is
   * not a claim, it is a bet — this is the clock that tests it (see
   * CREDIT_LANDING_GRACE_MS).
   */
  commandedCutAgeMs: number;
  /**
   * The same credit as `commandedCutCreditAmps`, but for the SPEND side: budget
   * an off/demote/level-down has already freed that the meter has not shown yet
   * (2026-08-31, user: "when there is a budget because of another AC off or level
   * down, it should act instantly based on prediction"). Zero whenever spending
   * against it would be a bet rather than a prediction: a `stalled` cut (the
   * house is outrunning it), a frozen meter, a latched collapse, a stale feed.
   * The demand side reads `commandedCutCreditAmps`; only this one may fund a
   * raise, a shed restore or a fan restore (see `spendableCredit` in sensing.ts).
   */
  spendableCreditAmps: number;
}

/** A single device command the pipeline wants executed. */
export type Command =
  | { deviceId: string; kind: "set_level"; level: number }
  | { deviceId: string; kind: "power_off"; reason: "shed" }
  | { deviceId: string; kind: "power_on"; level: number; reason: "restore"; fan?: number }
  | { deviceId: string; kind: "set_fan"; fan: number; reason: "trim" | "trim_restore" };

/**
 * A decision-trace entry. Everything the pipeline wanted to do but didn't
 * (and why), plus everything it did — the observability primitive that replaces
 * docker-log archaeology for "why is AC X at level N".
 */
export interface Decision {
  at: number;
  deviceId?: string;
  action: string;
  /** Present when the action was NOT taken this evaluation. */
  blockedBy?: string;
  detail?: string;
}

/** Output of one pipeline evaluation. */
export interface Plan {
  commands: Command[];
  /** Expected meter delta of this batch (signed amps) at learned/model cost. */
  expectedDeltaAmps: number;
  /**
   * Amps this batch COMMANDS off the meter (sheds + level cuts), priced at the
   * MODEL steady delta — always ≥ 0. The single input to `noteCommandedCut()`,
   * so every batch shape that lowers load (reducer, demote, funding swap, and
   * the peer floor-downs bundled into a restore) credits the collapse detector
   * identically. Model-priced deliberately: the learned book stores the largest
   * observed jump, and crediting that for a satisfied room — which by
   * definition draws below its cap — would over-credit enough to mask a real
   * breaker trip inside the pendingCut window.
   */
  commandedCutAmps: number;
  /** Earliest time the batch outcome may be graded (settle + slowest ramp end). */
  compareAfter: number;
  decisions: Decision[];
  /** Reason tag for the journal ("over_mild", "over_severe", "floors", "raise", …). */
  reason: string;
  /**
   * Shed rooms refused this evaluation ONLY by the supply-flicker margin (they
   * fit the bare restore ceiling — see `FLICKER_PATIENCE_MS`). The shell anchors
   * these so a sustained flicker-only refusal eventually admits at the bare
   * ceiling; absent/undefined outside the raise phase.
   */
  flickerRefused?: string[];
}

/** Pressure assessment for one evaluation. */
export type Pressure =
  | {
      kind: "over";
      requiredAmps: number;
      severity: Severity;
      /**
       * The deficit BEFORE the in-flight commanded-cut credit is subtracted —
       * what the meter says is owed, ignoring what is already on its way. The
       * settle hold compares this against the episode's total commanded cut;
       * `requiredAmps` cannot answer that question, because the credit is spent
       * as the meter absorbs it and reads 0 exactly when the cut is landing.
       */
      rawRequiredAmps: number;
    }
  | { kind: "calm"; headroomAmps: number }
  | { kind: "hold" };

/** Cost-model transition keys, per device × source. */
export type BaseCostTransition =
  | `level:${number}>${number}`
  | `on@L${number}`
  | `off@L${number}`
  | "fan:step";
/**
 * A generator HEAT-mode figure lives under its own `heat:` key (2026-11-30):
 * a heat level step measured +5 to +8 A where the cool book said 1.5 A, so the
 * two modes may never share a learned number. Same text column, so a row
 * written before this change reads exactly as it did.
 */
export type CostTransition = BaseCostTransition | `heat:${BaseCostTransition}`;

export interface LearnedCost {
  ewmaAmps: number;
  samples: number;
  updatedAt: number;
}

/** Resolved cost estimate with provenance for the decision trace. */
export interface CostEstimate {
  amps: number;
  confidence: "learned" | "calibration" | "seed";
}

/**
 * Per-AC view the pipeline decides over — built each evaluation by the
 * controller shell from the TCL shadow + automation context + pacing state.
 */
export interface AcView {
  deviceId: string;
  name: string;
  /**
   * The TCL operating mode the shadow reports (4 = heat). Read ONLY to pick
   * the generator heat prices (`costs.ts`, `generatorHeat`); absent prices as
   * not heat, which is every view built before 2026-11-30.
   */
  acMode?: number;
  on: boolean;
  /** Master enabled AND not opted out via smart_leveling=false. */
  managed: boolean;
  shed: boolean;
  maxLevel: number;
  /** Observed shadow generator level; 0 = unrestricted (never left there). */
  currentLevel: number;
  /**
   * The highest level this AC might ACTUALLY be drawing at right now: its
   * confirmed shadow, or any level we sent and never saw confirm (whichever is
   * larger). For WORST-CASE PRICING only — the physics envelope's peer terms,
   * and the freshly-on turn-on projection (which must keep charging the level
   * the firmware came back at until our clamp-to-floor actually confirms).
   * Control decisions still key off `currentLevel`, because a command in flight
   * is not an observation (that distinction is what stops a lagging write
   * minting a false manual intent).
   *
   * Why it exists: 2026-07-28 15:55:36 admitted Abdu L2→L3 at a 13.6A envelope
   * because Najat's L3 (sent 15:39:49) had not confirmed yet; by 16:06 her
   * shadow flipped and the identical end-state was vetoed at 15.6A — after the
   * raise had already landed and produced an over_severe. The envelope is a
   * worst-case physics guard, so it must price the worst case the firmware
   * could be in, not the best case the shadow admits to.
   */
  envelopeLevel: number;
  /** Observed fan (0 = built-in auto); null when unknown. */
  fanSpeed: number | null;
  /**
   * User touched the fan this episode — never trim it again until the episode
   * ends. "The episode" since 2026-09-05: it lives until the room power-cycles
   * (any off, a real changeover in either direction, a collapse, the
   * AC-circuit-dead latch, the beep-reset blackout fingerprint) or its governing
   * range slot changes. An observed fan 0 is the firmware's own reset and mints
   * no exemption at all.
   */
  fanExempt: boolean;
  /**
   * °C above this room's OWN satisfied point (≤0 = satisfied), measured with
   * whatever metric that room's automation is configured for — real temperature
   * for most, FEELS-LIKE for a room whose range rule uses it.
   *
   * Per-room ABSOLUTE decisions only: need tiers, `ceilOf`'s near-target cap,
   * `isNonCooling`, the satisfied dwell. A room's own comfort is that room's own
   * business, and feels-like is a perfectly good answer to "is this room
   * comfortable?".
   *
   * ⚠ NEVER compare it between rooms — use `rankNeedDelta`.
   */
  needDelta: number;
  /**
   * The AC's own thermometer in °C, or null when it is dead/stale (the
   * dead-sensor rule from 86f8696: absent or ≤0 is not a reading). Reported in
   * the journal beside `rankNeedDelta` so a shed decision can be audited on the
   * input it actually ranked.
   */
  roomTempC: number | null;
  /**
   * The SAME question asked of every room in the same unit: how far this room's
   * own thermometer sits past the shared comfort target (inverted in heat mode,
   * exactly as `computeAcNeed` does it). Ordering by this is ordering by REAL
   * room temperature — the user's rule, 2026-08-04: "coolest in real temp, not
   * feels like".
   *
   * Every room-vs-room comparison ranks on this: shed selection and its
   * `SHED_NEED_GAP_C`, the reduction cost weights, the sub-floor protection
   * term, restore/yield precedence (invariant 36), the rebalance donor gap, and
   * the recovery admission order. `needDelta` mixed units across rooms — a
   * feels-like delta against real-temperature deltas — so humidity alone could
   * make a milder room outrank a hotter one and take its amps.
   *
   * Falls back to `needDelta` when the thermometer is dead: the ordering is then
   * exactly what it was before this existed, which is the best available answer
   * and never worse than the old behaviour.
   */
  rankNeedDelta: number;
  /**
   * How long this room has been CONTINUOUSLY satisfied (needDelta at or below
   * the demote threshold), in ms; 0 when it is not satisfied right now. The
   * dwell input to the loaded-spring demote — a room that merely dips into the
   * band for one reading has not proven anything. Frozen (not accrued) while
   * the temperature reading behind `needDelta` is stale, so a dead sensor
   * cannot demote a live room.
   */
  satisfiedForMs: number;
  /**
   * How long this room has sat BELOW its comfort floor without getting any
   * cooler (0 when at/above the floor, or whenever the room last made progress).
   *
   * ⚠ REPORT-ONLY since 2026-08-06 — it feeds `coolingState: "stalled"` on the
   * status card and nothing else. It used to be the watch behind `isNonCooling`
   * (user, 2026-08-03), and it was wrong twice over: a working compressor
   * routinely shows no progress for a long time in this heat, and a room parked
   * at a level BECAUSE it is satisfied cannot show progress at all — which is
   * how it armed a six-hour hold on a healthy room at 02:15:29. Amps are the
   * evidence now; see `compressorOffLikely`.
   */
  subFloorStalledMs: number;
  /**
   * This room's compressor is probably not running RIGHT NOW, on evidence from
   * the METER rather than from the thermometer (R6, user 2026-08-04 — his own
   * experiment: "an off with 1 amp or less of drop means the compressor was not
   * running"). Attributable sources only — one-off measurements over a graded
   * window, never standing residuals:
   *
   *  - a graded LONE off/shed whose measured drop was ≤ `COMPRESSOR_OFF_DROP_AMPS`
   *    while the model claimed ≥ `COMPRESSOR_OFF_MODEL_AMPS` at that level;
   *    retained per device+level until confirmed compressor evidence or a
   *    source change (dead-window.ts);
   *  - the changeover DEAD WINDOW — a power-event ramp held open past its timer
   *    because nothing has been absorbed and the whole house agrees.
   *
   * ⚠ A graded LONE RAISE off L1 was written as a third source (2026-08-06, the
   * same experiment from the other end) and does NOT set this: its rise is a
   * whole-house delta with no non-AC load subtracted, so a household step inside
   * the grading window reads as a compressor. It reports only — see
   * `noteLoneRaiseRise`.
   *
   * Since 2026-08-06 this is the ONLY automatic evidence `isNonCooling` reads
   * besides the room being >2°C from target. The old thermometer watch
   * (`subFloorStalledMs`) is report-only, and the status card still says
   * "compressor off" and "stalled" as different words.
   *
   * ⚠ Never from the standing residual (`smoothed − modelled`): a room drawing
   * under its model moves that number by construction, so reading it to decide
   * whether the room is under-drawing is circular (invariant 40).
   */
  compressorOffLikely: boolean;
  /** Boost floor (≥1; >1 when an outdoor-heat boost is active). */
  minLevel: number;
  /**
   * Levels below this room's floor are not legal AUTOMATIC targets at all — see
   * `hardFloorOf`. Below the floor the compressor does not engage up here, which
   * makes "cut a level" and "switch the room off" the same physical act with
   * only one of them visible (user, 2026-08-04 at 47°C: "that should never put
   * it at l1").
   *
   * Set by EITHER of the two things that can know it, and they are independent:
   *  - the CONFIGURED band, more than `BOOST_FLOOR_FLEX_C` past this room's
   *    boost threshold (`boostZoneOf` → `hard`); or
   *  - a live LEARNED hold (level-hold.ts): this house has observed the level
   *    failing, and recorded the outdoor temperature it observed it at. That
   *    one extends the same hardness BELOW the configured threshold, which is
   *    the whole point — the threshold is an estimate.
   *
   * Narrows invariant 25's sub-floor rung; never deletes it. A room whose boost
   * condition does not currently hold, and any non-boost floor, keeps the rung.
   */
  boostFloorHard: boolean;
  /**
   * The live manual level intents: a hand-set ceiling (`manualCap`) or a
   * hand-set floor (`manualTarget`), both of which win over every automatic
   * decision while they stand (invariant 42, "manual wins").
   *
   * LIFETIME (2026-09-05, user: "a manual set of the AC level should be reset on
   * the next power cycle or on the next automation range-slot boundary"): each
   * lives until the room power-cycles (any off, a real changeover in EITHER
   * direction, a collapse, the AC-circuit-dead latch, the beep-reset blackout
   * fingerprint) or its governing range slot changes. A grid interlude no longer
   * has special status: it used to be the only changeover that cleared them,
   * which left a pin made on grid governing the room through the whole
   * generator session that followed.
   */
  manualCap: number | null;
  manualTarget: number | null;
  slotCap: number | null;
  reachableCap: number | null;
  /**
   * Remembered stable level, consumed by the RAISE phase to jump an already-ON
   * AC back to its proven level. A shed restore deliberately ignores it: a shed
   * is an over-limit event, so the room comes back gently at its floor (fan
   * pinned) and re-climbs from there.
   */
  warmStartLevel: number | null;
  /** Compressor still inside its ~4-min post-start ramp window. */
  ramping: boolean;
  /**
   * House load measured just BEFORE this AC turned on, while its start window
   * is open (null otherwise). A TCL restores the generator level it was last
   * left at, so a turn-on always arrives at a level nobody chose — and the
   * right correction is opposite per line:
   *  - GRID: lift it to its ceiling ("on grid, start all to full" — user
   *    2026-07-23) instead of creeping up a step at a time behind the ramp
   *    gate. Sizing that lift off the live meter would over-credit headroom
   *    (mid-ramp the meter has not absorbed this AC's own draw), so the
   *    pre-start baseline is the anchor.
   *  - GEN: clamp it DOWN to its floor (`invariantCorrections`). Since
   *    GRID_FULL shipped, the retained level is L3 — 6.3A onto a 15A line with
   *    nothing admitting it (live 2026-07-30 05:51).
   */
  startBaselineAmps: number | null;
  /**
   * House load measured just BEFORE this AC's compressor started, for as long
   * as its ramp window is open (null otherwise). This is the PHYSICS anchor,
   * not a policy window: unlike `startBaselineAmps` it is armed on every source
   * and every ramp re-arm (turn-on, restore, changeover, collapse recovery) and
   * is never cleared by an over-limit batch or a manual change — it exists only
   * to answer "how much of this AC's committed draw has the meter absorbed so
   * far?" (see rampDebitAmps). Null means unknown → charge the whole draw.
   */
  rampBaselineAmps: number | null;
  /**
   * The LARGEST rise above `rampBaselineAmps` the meter has shown since this
   * ramp armed (null when unknown/not ramping). Absorption is a one-way fact —
   * once the meter has proven a compressor's amps arrived, a later drop cannot
   * un-prove it. Without this ratchet, a reduction elsewhere (or any peer
   * turning off) drops the house below the baseline, `smoothed − baseline`
   * clamps to 0, and the ramping AC is re-charged its whole draw for the rest
   * of its window — which stalled a fan restore for 2 extra minutes on
   * 2026-07-27 (see rampDebitAmps).
   */
  rampAbsorbedAmps: number | null;
  /**
   * Amps a recent LEVEL RAISE of this AC committed that the meter has not shown
   * yet (0 when none). The raise-side mirror of the turn-on ramp debit.
   *
   * A level raise never arms `ramping` — that flag is only for compressor
   * starts — so nothing charged a raise's committed-but-unmetered jump, and the
   * raise gate reopens ~35s later (30s settle + calm reset) while the meter has
   * absorbed only part of it. That is the 2026-07-26 trip shape: Najat L1→L2
   * then L2→L3 35s apart, both admitted against a meter still catching up. The
   * physics envelope cannot cover it either, because it deliberately excludes
   * non-AC load — on gen that load is the difference between fitting and not.
   */
  unmeteredJumpAmps: number;
  /** A recent restore of this AC failed (backoff live) — re-shedding it is penalized. */
  reshedPenalized: boolean;
  /**
   * A human turned this room ON within the last `EXTERNAL_ON_DONOR_SHIELD_MS`
   * (bare power button, dashboard, remote, or automation — anything the leveler
   * did not command). SHIELDS it from being picked as a proactive-shed DONOR:
   * "manual wins" (invariant 42) must cover the power button for the COMFORT
   * tool, which may never un-do a human's explicit ON (invariant 57 — the swap
   * is "a comfort optimisation, never an emergency tool"). Live 2026-08-06
   * 18:35–19:14Z: the leveler shed the priority-#1 room, a household member
   * turned it back on three times, and the swap re-selected it as donor and shed
   * it again TWICE (#9224/#9228). Only `swapDonorFor` reads it — an ordinary
   * overload shed of a manual-ON room stays allowed (invariant 43's causer
   * logic depends on it). Optional/defaults false: view producers that never
   * arm a swap need not set it.
   */
  recentlyExternalOn?: boolean;
}
