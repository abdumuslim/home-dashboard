// Persistent learned cost model for leveling v2.
//
// The week-long investigation established that no static number is right in
// both demand regimes: a cap step is worth ~1–1.7A on a cool room and 3.6A+ on
// a hot one, and the raise JUMP the meter sees (compressor duty change + cap
// release) exceeds the steady per-level increment. So the model keeps TWO
// kinds of numbers, per device × source:
//   - steady per-level draw (config ampModels/genAmpModels — capacity-corrected
//     seeds) used for budget fitting and reduction savings, and
//   - learned per-TRANSITION costs (EWMA from graded single-actuator batches)
//     used for raise admission / restore sizing, always taken as
//     max(model, learned) in the trip-safe direction.
//
// Pure module: the CostBook is a plain immutable record; store.ts persists it
// (table ac_leveling_costs) so learning survives deploys and config saves.

import type {
  AcView, BaseCostTransition, Command, CostEstimate, CostTransition, LearnedCost, PowerSource,
} from "./types.js";
import type { AcAmpModel, LevelingConfigV2 } from "./config.js";

/** EWMA weight of a new observation. */
export const EWMA_ALPHA = 0.35;
/** A learned cost older than this is ignored (seasonal drift, hardware changes). */
export const LEARNED_STALE_MS = 30 * 24 * 3_600_000;
/** Default fan step cost when nothing was learned (~0.1A/gear, mined 2026-07). */
export const FAN_STEP_DEFAULT_AMPS = 0.1;
/** Conservative full-fan-drop savings fallback (v1 FAN_REDUCE_SAVINGS_AMPS). */
export const FAN_FULL_DROP_DEFAULT_AMPS = 0.5;

export type CostBook = Readonly<Record<string, LearnedCost>>;

export function costKey(deviceId: string, source: PowerSource, transition: CostTransition): string {
  return `${deviceId}|${source}|${transition}`;
}

// ---- Generator HEAT prices (2026-11-30, owner: heat prices only) ----
//
// Winter: every AC on the generator runs in HEAT (TCL mode 4), and the leveler
// priced heat steps with the cool book. 27 Nov 07:12 to 07:15 UTC Najat went
// L1 to L2 to L3: the L1 to L2 rise was about +2.8 A, and L3, priced at the
// 1.5 A model step, rose about +6.6 A on the whole-house meter. 28 Nov 12:40
// Abdullah's L2 to L3 was again priced at 1.5 A. Raises admitted that way
// tripped the 16 A breaker. So a generator heat room is priced from its own
// `heat:` keys and, until those are learned, from these conservative seeds.
// Cool and grid pricing are untouched.

/** TCL operating mode 4: heat. */
export const HEAT_MODE = 4;
/** Unlearned heat price of the lowest step (L1 to L2), 27 Nov. */
export const HEAT_FIRST_STEP_AMPS = 2.8;
/** Unlearned heat price of every upper step (L2 to L3 and above), 27 Nov. */
export const HEAT_UPPER_STEP_AMPS = 6.6;
/** An unlearned heat step costs at least this times the room's modeled step; a turn-on this times its modeled cap. */
export const HEAT_MODEL_FACTOR = 2;
/** Fresh heat samples it takes before a learned figure may price BELOW the seed. */
export const HEAT_MIN_SAMPLES = 2;

/** Is this a generator room in heat mode? The only case the heat prices apply to. */
export function generatorHeat(source: PowerSource, mode: number | undefined): boolean {
  return source === "gen" && mode === HEAT_MODE;
}

/** The book key a transition is learned under: `heat:` for a generator heat room, else the plain key. */
export function modeTransition(
  source: PowerSource,
  mode: number | undefined,
  transition: BaseCostTransition,
): CostTransition {
  return generatorHeat(source, mode) ? `heat:${transition}` : transition;
}

/**
 * A heat price: the learned `heat:` figure once it is trusted, else the seed,
 * never below the model `floor`. A learned figure is trusted when it is at or
 * above the seed (it can only raise the price), or once `HEAT_MIN_SAMPLES`
 * fresh samples agree on less: one cheap grade never retires the seed, two may
 * lower the price as far as the model.
 */
function heatPrice(
  book: CostBook,
  deviceId: string,
  transition: BaseCostTransition,
  now: number,
  floor: number,
  seed: number,
): CostEstimate {
  const key = modeTransition("gen", HEAT_MODE, transition);
  const learned = learnedFor(book, deviceId, "gen", key, now);
  const samples = book[costKey(deviceId, "gen", key)]?.samples ?? 0;
  if (learned != null && (learned >= seed || samples >= HEAT_MIN_SAMPLES)) {
    return { amps: Math.max(floor, learned), confidence: "learned" };
  }
  return { amps: Math.max(floor, seed), confidence: "seed" };
}

/** Fold one graded observation into the book (immutable). */
export function updateCost(
  book: CostBook,
  deviceId: string,
  source: PowerSource,
  transition: CostTransition,
  observedAmps: number,
  now: number,
): CostBook {
  const key = costKey(deviceId, source, transition);
  const prev = book[key];
  const fresh = prev != null && now - prev.updatedAt < LEARNED_STALE_MS;
  // A heat figure corrects UPWARD at once: a heat sample above the running
  // figure replaces it, so a sample at or above the price can never average the
  // price down (4 A then 8 A would blend to 5.4 A and retire a 6.6 A seed).
  // Lower samples blend down as usual, and a blend never falls below the
  // sample itself. Cool keys keep the plain EWMA.
  const fastUp = fresh && transition.startsWith("heat:") && observedAmps > prev.ewmaAmps;
  const ewmaAmps = fresh && !fastUp ? prev.ewmaAmps + EWMA_ALPHA * (observedAmps - prev.ewmaAmps) : observedAmps;
  const samples = fresh ? prev.samples + 1 : 1;
  return { ...book, [key]: { ewmaAmps, samples, updatedAt: now } };
}

/** Fresh learned value or null. */
export function learnedFor(
  book: CostBook,
  deviceId: string,
  source: PowerSource,
  transition: CostTransition,
  now: number,
): number | null {
  const entry = book[costKey(deviceId, source, transition)];
  if (entry == null || now - entry.updatedAt >= LEARNED_STALE_MS) return null;
  return entry.ewmaAmps;
}

/** Steady draw at a level (port of v1 estimateAcDraw — level 0 budgets one step above max). */
export function steadyDraw(level: number, maxLevel: number, model: AcAmpModel): number {
  if (level <= 0) return model.baseAmps + model.stepAmps * maxLevel;
  return model.baseAmps + model.stepAmps * (Math.min(level, maxLevel) - 1);
}

/** The per-AC steady model for the active source (gen overrides, grid fallback). */
export function modelFor(config: LevelingConfigV2, deviceId: string, source: PowerSource): AcAmpModel {
  const gen = source === "gen" ? config.genAmpModels[deviceId] : undefined;
  return gen ?? config.ampModels[deviceId] ?? { baseAmps: 2, stepAmps: 1 };
}

/**
 * Amps to charge for raising `from → to` (raise admission). Trip-safe blend:
 * max of the model's steady delta and the learned jump — a wrong static model
 * cannot admit an over-budget raise, and a learned low cost cannot fully erase
 * the model's floor.
 */
export function raiseJumpAmps(
  book: CostBook,
  config: LevelingConfigV2,
  deviceId: string,
  source: PowerSource,
  from: number,
  to: number,
  maxLevel: number,
  now: number,
  /** The room's TCL mode; generator heat (4) is priced by `heatJumpAmps`. */
  mode?: number,
): CostEstimate {
  const model = modelFor(config, deviceId, source);
  const modelDelta = Math.max(0, steadyDraw(to, maxLevel, model) - steadyDraw(Math.max(1, from), maxLevel, model));
  if (generatorHeat(source, mode) && to > from) return heatJumpAmps(book, model, deviceId, from, to, now, modelDelta);
  const learned = learnedFor(book, deviceId, source, `level:${from}>${to}`, now);
  // A learned single-step jump also gates multi-step targets: charge per step.
  const perStep = learnedFor(book, deviceId, source, `level:${from}>${from + 1}`, now);
  const steps = Math.max(1, to - from);
  const learnedTotal = learned ?? (perStep != null ? perStep * steps : null);
  if (learnedTotal != null && learnedTotal > modelDelta) {
    return { amps: learnedTotal, confidence: "learned" };
  }
  return { amps: modelDelta, confidence: learnedTotal != null ? "learned" : "seed" };
}

/** Unlearned heat price of the one step `level → level + 1`. */
function heatStepSeed(model: AcAmpModel, level: number): number {
  return Math.max(HEAT_MODEL_FACTOR * model.stepAmps, level <= 1 ? HEAT_FIRST_STEP_AMPS : HEAT_UPPER_STEP_AMPS);
}

/**
 * A generator heat raise `from → to` (`to > from`). One step is its own
 * `heat:level:` figure or seed. Several steps (a warm restore) are priced by a
 * learned figure for the whole move if there is a trusted one, else by the
 * sum of every step's own heat price: each unmeasured step pays its seed.
 */
function heatJumpAmps(
  book: CostBook,
  model: AcAmpModel,
  deviceId: string,
  from: number,
  to: number,
  now: number,
  modelDelta: number,
): CostEstimate {
  const lo = Math.max(1, from);
  if (to <= lo) return { amps: modelDelta, confidence: "seed" };
  if (to === lo + 1) return heatPrice(book, deviceId, `level:${lo}>${to}`, now, modelDelta, heatStepSeed(model, lo));
  let perStep = 0;
  for (let level = lo; level < to; level++) {
    perStep += heatPrice(book, deviceId, `level:${level}>${level + 1}`, now, model.stepAmps, heatStepSeed(model, level)).amps;
  }
  return heatPrice(book, deviceId, `level:${lo}>${to}`, now, modelDelta, perStep);
}

/** Amps to charge for turning an OFF AC on at `level` (restore admission). */
export function turnOnAmps(
  book: CostBook,
  config: LevelingConfigV2,
  deviceId: string,
  source: PowerSource,
  level: number,
  maxLevel: number,
  now: number,
  /** The room's TCL mode; an unlearned generator heat turn-on costs twice its modeled cap. */
  mode?: number,
): CostEstimate {
  const model = modelFor(config, deviceId, source);
  const modelDraw = steadyDraw(level, maxLevel, model);
  if (generatorHeat(source, mode)) {
    return heatPrice(book, deviceId, `on@L${level}`, now, modelDraw, HEAT_MODEL_FACTOR * modelDraw);
  }
  const learned = learnedFor(book, deviceId, source, `on@L${level}`, now);
  if (learned != null && learned > modelDraw) return { amps: learned, confidence: "learned" };
  return { amps: modelDraw, confidence: learned != null ? "learned" : "seed" };
}

/**
 * Amps to charge for bringing a SHED room back — the ONE definition, used by
 * BOTH the restore admission (raise.ts) and the freshly-on projection that
 * re-prices it on the next tick (controller.ts).
 *
 * They disagreed 2026-07-24→25 and that was the whole restore-bounce storm:
 * admission used the gentle steady draw while the projection charged the full
 * `on@L1` — every gen restore declared itself over-limit ~10s later and the
 * reducer shed a room. The lesson that survives: ONE function, both sides,
 * and the SAME price for one restore (the hold's `gentle` flag carries which
 * price a shipped restore was admitted at).
 *
 * Two prices, because the two incidents bracket each other:
 *   - `gentle: false` — the honest plain price, max(model, learned on-cost).
 *     2026-07-27 evening proved the fan-pin does NOT shrink the draw: three
 *     restores of Najat admitted at her steady 2.3A (fan pinned the whole
 *     time) each ramped the meter +3.5–3.8A — her on@L1 is compressor, not
 *     fan (fan steps ≈ 0.1A/gear) — and every one bounced back to shed
 *     within ~3 min, winding the backoff ladder to 15 min ("never turns on").
 *   - `gentle: true` — the PROBE price, the calibrated steady floor draw.
 *     A learned cost can also be stale-HIGH (2026-07-24: peer freed budget,
 *     restore still blocked "no headroom" behind a phantom), so raise.ts may
 *     admit ONE probe at this price while there is zero bounce evidence
 *     (restore failures = 0 this source-session). A probe that bounces feeds
 *     the pacing ladder AND re-learns the on-cost from the shed's off-drop,
 *     so the next admission is honest; a probe that sticks re-grades cheap.
 */
export function restoreCostAmps(
  book: CostBook,
  config: LevelingConfigV2,
  deviceId: string,
  source: PowerSource,
  level: number,
  maxLevel: number,
  now: number,
  opts: { gentle: boolean },
  /** The room's TCL mode: a generator heat probe costs twice the modeled cap, like an unlearned heat turn-on. */
  mode?: number,
): CostEstimate {
  if (!opts.gentle) return turnOnAmps(book, config, deviceId, source, level, maxLevel, now, mode);
  const modelDraw = steadyDraw(level, maxLevel, modelFor(config, deviceId, source));
  return {
    amps: generatorHeat(source, mode) ? HEAT_MODEL_FACTOR * modelDraw : modelDraw,
    confidence: "seed",
  };
}

/**
 * Savings credited to a level cut `from → to`. Sized like the raise jump in
 * reverse (max of model delta and learned up-jump): the static model
 * under-crediting a cut is what shed an AC to cover a 0.3A overshoot.
 */
export function levelCutSavings(
  book: CostBook,
  config: LevelingConfigV2,
  deviceId: string,
  source: PowerSource,
  from: number,
  to: number,
  maxLevel: number,
  now: number,
  mode?: number,
): number {
  // A generator HEAT cut is credited at the MODEL alone. The learned heat
  // figure is a deliberate spending worst case (fast-up, see `updateCost`) and
  // the seed is a price nobody measured: either one would over-credit the cut,
  // which shrinks the next deficit the reducer sees.
  if (generatorHeat(source, mode)) return modelCutAmps(config, deviceId, source, from, to, maxLevel);
  return raiseJumpAmps(book, config, deviceId, source, to, from, maxLevel, now).amps;
}

/** One room of a commanded end-state, as the physics envelope prices it. */
export interface EnvelopeEntry {
  deviceId: string;
  /** The level it is priced at (0 = unrestricted, one step above the top). */
  level: number;
  maxLevel: number;
  /** TCL mode: a generator heat room is priced with the heat step prices. */
  acMode?: number;
  /**
   * It ENTERS the end-state (a restore candidate, a room restarting on
   * generator entry): a generator heat room is charged at least this, the
   * price admission selected for it (the plain heat turn-on, or the probe).
   */
  enteringAmps?: number;
}

/**
 * Worst-case draw of one room at its commanded level: the physics envelope's
 * per-room cap model.
 *
 * Every room but a generator HEAT room is the plain cap model (`steadyDraw`),
 * byte for byte. A generator heat room is its lower (L1) cap plus the heat
 * price of reaching its level, read through `raiseJumpAmps`, the same function
 * admission and the jump debit read: the most expensive way there, so the sum
 * of the single steps and any learned whole jump (an 11 A learned L1 to L3
 * outranks 3.0 + 6.6 A of steps) both bound it. With an empty book a 2.3/1.5 A
 * room at L3 is 2.3 + 3.0 + 6.6 = 11.9 A, not the 5.3 A cap model. Level 0
 * (unrestricted) is the top level's heat cap plus the model's own premium for
 * unrestricted draw, as `steadyDraw` prices it (13.4 A for that room). An
 * entering heat room is charged at least `enteringAmps`. Never below the cap
 * model either way.
 */
export function envelopeCapAmps(
  entry: EnvelopeEntry,
  config: LevelingConfigV2,
  source: PowerSource,
  book: CostBook,
  now: number,
): number {
  const model = modelFor(config, entry.deviceId, source);
  const modelCap = steadyDraw(entry.level, entry.maxLevel, model);
  if (!generatorHeat(source, entry.acMode)) return modelCap;
  const top = entry.level <= 0 ? entry.maxLevel : Math.min(entry.level, entry.maxLevel);
  // caps[l]: the dearest way to reach level l, over every learned or seeded jump into it.
  const caps = [0, model.baseAmps];
  for (let level = 2; level <= top; level++) {
    let cap = 0;
    for (let from = 1; from < level; from++) {
      const jump = raiseJumpAmps(book, config, entry.deviceId, source, from, level, entry.maxLevel, now, entry.acMode);
      cap = Math.max(cap, caps[from] + jump.amps);
    }
    caps.push(cap);
  }
  const unrestricted = entry.level <= 0 ? modelCap - steadyDraw(entry.maxLevel, entry.maxLevel, model) : 0;
  let cap = Math.max(modelCap, caps[top] + unrestricted);
  if (entry.enteringAmps != null) cap = Math.max(cap, entry.enteringAmps);
  return cap;
}

/**
 * Amps a commanded cut removes, priced at the MODEL steady delta ONLY —
 * `to == null` means a power-off. This is the collapse detector's credit, NOT
 * an admission number, and the two must be priced differently:
 *
 *  - `levelCutSavings` takes max(model, learned jump) because under-crediting a
 *    reduction would leave the house over the limit — over-crediting there
 *    self-corrects when the bucket re-fires.
 *  - Here the failure is the opposite and it is silent. Every room this credit
 *    is claimed for is one we chose to cut, typically a SATISFIED one, which by
 *    definition draws below its cap; the learned book stores the largest jump
 *    ever observed. Crediting that (Najat L3→L1 prices at 7.2A learned vs 4.0A
 *    model vs a real fall nearer 2–3A) would let a genuine ~11A breaker trip
 *    inside the 180s window read as "our own cut landing" and never latch.
 *
 * Trip-safe direction for a CREDIT is therefore the conservative one: model.
 */
export function modelCutAmps(
  config: LevelingConfigV2,
  deviceId: string,
  source: PowerSource,
  from: number,
  to: number | null,
  maxLevel: number,
): number {
  const model = modelFor(config, deviceId, source);
  const fromDraw = steadyDraw(from, maxLevel, model);
  const toDraw = to == null ? 0 : steadyDraw(to, maxLevel, model);
  return Math.max(0, fromDraw - toDraw);
}

/**
 * Model-priced total of everything a batch commands OFF the meter. Runs over
 * the FINAL command list, so an up-move (a never-level-0 re-cap, a boost-floor
 * lift, a raise bundled into a swap) simply contributes 0 — there is no way to
 * accidentally credit a batch that adds load.
 */
export function commandedCutAmpsOf(
  commands: readonly Command[],
  acs: readonly AcView[],
  config: LevelingConfigV2,
  source: PowerSource,
  book: CostBook = {},
  now = 0,
): number {
  return commands.reduce((sum, cmd) => {
    const ac = acs.find((a) => a.deviceId === cmd.deviceId);
    if (ac == null) return sum;
    if (cmd.kind === "power_off") {
      return sum + modelCutAmps(config, ac.deviceId, source, ac.currentLevel, null, ac.maxLevel);
    }
    if (cmd.kind === "set_level") {
      return sum + modelCutAmps(config, ac.deviceId, source, ac.currentLevel, cmd.level, ac.maxLevel);
    }
    // A fan TRIM takes real amps off the line, and pricing it at zero is what
    // let the reducer escalate straight past it: the planner claimed 0.5–0.6A
    // of savings, the credit armed nothing, `requiredAmps` never shrank, and
    // the next evaluation — seconds later, before the trim could reach the
    // meter — shed a whole room to buy amps that were already leaving. Live
    // 2026-08-02 16:55:29 trim → 16:55:34/35 both rooms off, for a 0.5A
    // deficit. Credited at exactly what the planner claimed, and bounded by a
    // few tenths of an amp, which cannot mask the 6A collapse floor
    // (invariant 11). A fan RESTORE adds load, so it credits nothing.
    if (cmd.kind === "set_fan" && cmd.reason === "trim" && ac.fanSpeed != null) {
      const steps = ac.fanSpeed === 0 ? 6 : ac.fanSpeed - cmd.fan;
      return steps > 0 ? sum + fanTrimSavings(book, ac.deviceId, source, steps, now) : sum;
    }
    return sum;
  }, 0);
}

/** Savings credited to a fan trim of `steps` gears (small — fans are trim, not levers). */
export function fanTrimSavings(
  book: CostBook,
  deviceId: string,
  source: PowerSource,
  steps: number,
  now: number,
): number {
  const perStep = learnedFor(book, deviceId, source, "fan:step", now);
  if (perStep != null) return Math.max(0, perStep) * steps;
  return steps >= 6 ? FAN_FULL_DROP_DEFAULT_AMPS : FAN_STEP_DEFAULT_AMPS * steps;
}

/**
 * Seed rows from the 2026-07 investigation (n=1–4 meter measurements, so they
 * carry samples=2 — real graded batches overtake them within hours). Only the
 * measured cells are seeded; everything else falls back to the config model.
 */
export interface CostSeedRow {
  deviceId: string;
  source: PowerSource;
  transition: CostTransition;
  amps: number;
}

export const COST_SEEDS: CostSeedRow[] = [
  // Abdu (CA5IMhFAAAE, 2-ton): observed hot-case jump L1→L2 3.8A; restore ~4.3A (7.3 inrush seen once).
  { deviceId: "CA5IMhFAAAE", source: "gen", transition: "level:1>2", amps: 3.8 },
  { deviceId: "CA5IMhFAAAE", source: "gen", transition: "on@L1", amps: 4.3 },
  // Najat (DHihohFAAAE, 1-ton): jump L1→L2 3.6A (partly contaminated, safe direction); restores median 3.7A.
  { deviceId: "DHihohFAAAE", source: "gen", transition: "level:1>2", amps: 3.6 },
  { deviceId: "DHihohFAAAE", source: "gen", transition: "on@L1", amps: 3.7 },
  // Fan steps ≈ 0.1A/gear on all units (mined; calibration corroborates).
  { deviceId: "CA5IMhFAAAE", source: "gen", transition: "fan:step", amps: 0.15 },
  { deviceId: "Cy3aihFAAAE", source: "gen", transition: "fan:step", amps: 0.1 },
  { deviceId: "DHihohFAAAE", source: "gen", transition: "fan:step", amps: 0.1 },
];
