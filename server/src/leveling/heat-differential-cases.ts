// Seeded cases for the generator-heat differential (2026-11-30, test support
// only: nothing in the controller imports this).
//
// The heat prices change what a generator HEAT room costs, and nothing else.
// `heat-differential.test.ts` proves the "nothing else" half: it builds a few
// hundred random cool-only generator cases and some grid cases (heat rooms
// included, since grid is never generator heat), runs today's `planRaise` and
// `planReduction` on them, and compares a digest of each plan against digests
// frozen from the BASE planner (commit 6cc9aa2). The base side was produced
// once, outside the worktree, by importing these same builders next to
// `git show 6cc9aa2:` copies of the planner modules; see the test file for the
// method. Builders and the digest live here so both sides share one definition.

import { createHash } from "node:crypto";
import { DEFAULT_LEVELING_CONFIG_V2, type LevelingConfigV2 } from "./config.js";
import type { CostBook } from "./costs.js";
import { initialPacingState, noteAttempt, noteFailure, type PacingState } from "./pacing.js";
import type { AcView, PowerSource } from "./types.js";

/** The planner inputs a case carries. Structural, so base and current planners both accept it. */
export interface DiffRaiseCase {
  acs: AcView[];
  headroomAmps: number;
  smoothedAmps: number;
  rampDebitAmps: number;
  nonAcAmps: number;
  flickerMarginAmps: number;
  cutAnchorAmps?: number;
  commandedCutAmps?: number;
  spendableCreditAmps?: number;
  fundedOnly?: boolean;
  roomyLane?: { houseAmps: number };
  limitAmps: number;
  calmMs: number;
  config: LevelingConfigV2;
  book: CostBook;
  source: Exclude<PowerSource, "none">;
  now: number;
  pacing: PacingState;
  fundingCooldown?: (deviceId: string) => boolean;
  victimCooldown?: (deviceId: string) => boolean;
  shedBarAmps?: (deviceId: string) => number;
  swapAllowed?: boolean;
  swapInFlight?: { donorId: string; receiverId: string } | null;
  flickerRefusedSince?: (deviceId: string) => number | undefined;
}

export interface DiffReduceCase {
  acs: AcView[];
  requiredAmps: number;
  requireShed: boolean;
  allowShed?: boolean;
  preferShed?: string | null;
  fanTrimEnabled: boolean;
  book: CostBook;
  config: LevelingConfigV2;
  source: Exclude<PowerSource, "none">;
  now: number;
}

const NOW = 1_800_000_000_000;
const IDS = ["najat", "abdullah", "abdu"] as const;
/** TCL modes a cool-only case may carry: none, auto, cool, dry, fan. Never 4 (heat). */
const COOL_MODES = [undefined, 0, 1, 2, 3] as const;
/** Grid cases may carry heat too: grid is never generator heat. */
const GRID_MODES = [undefined, 1, 4, 4, 2] as const;

const CONFIG: LevelingConfigV2 = {
  ...DEFAULT_LEVELING_CONFIG_V2,
  genLimitAmps: 16,
  gridLimitAmps: 30,
  marginAmps: 0.1,
  restingBufferAmps: 0.2,
  ampModels: {
    najat: { baseAmps: 2.3, stepAmps: 1.6 },
    abdullah: { baseAmps: 2.5, stepAmps: 1.5 },
    abdu: { baseAmps: 4.2, stepAmps: 1.9 },
  },
  genAmpModels: {
    najat: { baseAmps: 2.3, stepAmps: 1.5 },
    abdullah: { baseAmps: 2.3, stepAmps: 1.5 },
    abdu: { baseAmps: 4.2, stepAmps: 1.9 },
  },
};

/** mulberry32: small, seeded, identical on every run and machine. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Rand = () => number;
const pick = <T>(r: Rand, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)];
const chance = (r: Rand, p: number): boolean => r() < p;
/** A value in [lo, hi) rounded to 0.1, like a meter reading. */
const amps = (r: Rand, lo: number, hi: number): number => Math.round((lo + r() * (hi - lo)) * 10) / 10;

function book(r: Rand): CostBook {
  const out: Record<string, { ewmaAmps: number; samples: number; updatedAt: number }> = {};
  const transitions = ["level:1>2", "level:2>3", "level:1>3", "on@L1", "on@L2", "on@L3", "fan:step"];
  for (const id of IDS) {
    for (const source of ["gen", "grid"]) {
      for (const t of transitions) {
        if (chance(r, 0.35)) {
          out[`${id}|${source}|${t}`] = {
            ewmaAmps: t === "fan:step" ? amps(r, 0.05, 0.3) : amps(r, 0.5, 6),
            samples: 1 + Math.floor(r() * 10),
            updatedAt: NOW - Math.floor(r() * 40 * 24 * 3_600_000),
          };
        }
        // Heat rows sit in the same book. A cool or grid decision must never read them.
        if (chance(r, 0.3)) {
          out[`${id}|${source}|heat:${t}`] = {
            ewmaAmps: amps(r, 1, 12),
            samples: 1 + Math.floor(r() * 6),
            updatedAt: NOW - Math.floor(r() * 10 * 24 * 3_600_000),
          };
        }
      }
    }
  }
  return out;
}

function view(r: Rand, id: string, modes: readonly (number | undefined)[]): AcView {
  const on = chance(r, 0.78);
  const shed = !on && chance(r, 0.8);
  const currentLevel = chance(r, 0.05) ? 0 : 1 + Math.floor(r() * 3);
  const envelopeLevel = chance(r, 0.04) ? 0 : chance(r, 0.2) ? Math.min(3, currentLevel + 1) : currentLevel;
  const needDelta = amps(r, -2, 8);
  const ramping = on && chance(r, 0.15);
  return {
    deviceId: id,
    name: id,
    acMode: pick(r, modes),
    on,
    managed: chance(r, 0.95),
    shed,
    maxLevel: 3,
    currentLevel,
    envelopeLevel,
    fanSpeed: chance(r, 0.1) ? null : Math.floor(r() * 8),
    fanExempt: chance(r, 0.15),
    needDelta,
    roomTempC: chance(r, 0.7) ? amps(r, 18, 34) : null,
    rankNeedDelta: chance(r, 0.7) ? needDelta : amps(r, -2, 8),
    satisfiedForMs: chance(r, 0.6) ? 0 : Math.floor(r() * 1_800_000),
    subFloorStalledMs: chance(r, 0.85) ? 0 : Math.floor(r() * 1_800_000),
    compressorOffLikely: chance(r, 0.05),
    minLevel: chance(r, 0.75) ? 1 : 2,
    boostFloorHard: chance(r, 0.1),
    manualCap: chance(r, 0.08) ? 1 + Math.floor(r() * 3) : null,
    manualTarget: chance(r, 0.08) ? 1 + Math.floor(r() * 3) : null,
    slotCap: chance(r, 0.1) ? 1 + Math.floor(r() * 3) : null,
    reachableCap: chance(r, 0.05) ? 2 : null,
    warmStartLevel: chance(r, 0.15) ? 2 + Math.floor(r() * 2) : null,
    ramping,
    rampBaselineAmps: ramping && chance(r, 0.8) ? amps(r, 3, 12) : null,
    rampAbsorbedAmps: ramping && chance(r, 0.6) ? amps(r, 0, 4) : null,
    startBaselineAmps: on && chance(r, 0.12) ? amps(r, 3, 12) : null,
    unmeteredJumpAmps: chance(r, 0.15) ? amps(r, 0, 3) : 0,
    reshedPenalized: chance(r, 0.05),
    recentlyExternalOn: chance(r, 0.1),
  };
}

function pacing(r: Rand, source: PowerSource): PacingState {
  let p = initialPacingState(source);
  for (const id of IDS) {
    if (chance(r, 0.15)) p = noteAttempt(p, id, "restore", NOW - Math.floor(r() * 600_000), amps(r, 8, 15));
    if (chance(r, 0.1)) p = noteFailure(p, id, "restore", NOW - Math.floor(r() * 600_000));
    if (chance(r, 0.1)) p = noteAttempt(p, id, "raise", NOW - Math.floor(r() * 300_000));
    if (chance(r, 0.05)) p = noteFailure(p, id, "raise", NOW - Math.floor(r() * 300_000));
  }
  return p;
}

/** A seeded raise case: generator cases carry cool modes only, grid cases any mode. */
export function raiseCase(seed: number, source: Exclude<PowerSource, "none">): DiffRaiseCase {
  const r = rng(seed);
  const modes = source === "gen" ? COOL_MODES : GRID_MODES;
  const acs = IDS.map((id) => view(r, id, modes));
  const limitAmps = source === "gen" ? pick(r, [16, 16, 15]) : pick(r, [30, 30, 25]);
  const smoothedAmps = source === "gen" ? amps(r, 4, 16.5) : amps(r, 5, 31);
  const restingCeiling = limitAmps - CONFIG.marginAmps - CONFIG.restingBufferAmps;
  const cutLive = chance(r, 0.2);
  const fundingIds = new Set(IDS.filter(() => chance(r, 0.08)));
  const victimIds = new Set(IDS.filter(() => chance(r, 0.08)));
  const bars = new Map(IDS.filter(() => chance(r, 0.1)).map((id) => [id, amps(r, 8, 16)] as const));
  const flicker = new Map(IDS.filter(() => chance(r, 0.08)).map((id) => [id, NOW - Math.floor(r() * 200_000)] as const));
  const swapDonor = chance(r, 0.05) ? pick(r, IDS) : null;
  const swapReceiver = swapDonor != null ? pick(r, IDS.filter((id) => id !== swapDonor)) : null;
  return {
    acs,
    headroomAmps: Math.round((restingCeiling - smoothedAmps) * 100) / 100,
    smoothedAmps,
    rampDebitAmps: chance(r, 0.7) ? 0 : amps(r, 0, 4),
    nonAcAmps: amps(r, 0, source === "gen" ? 6 : 10),
    flickerMarginAmps: chance(r, 0.6) ? 0 : amps(r, 0, 1.2),
    cutAnchorAmps: cutLive ? amps(r, 10, 18) : 0,
    commandedCutAmps: cutLive ? amps(r, 0.5, 5) : 0,
    spendableCreditAmps: chance(r, 0.15) ? amps(r, 0, 4) : 0,
    fundedOnly: chance(r, 0.1),
    roomyLane: source === "grid" && chance(r, 0.4) ? { houseAmps: amps(r, 2, 12) } : undefined,
    limitAmps,
    calmMs: chance(r, 0.7) ? 120_000 : Math.floor(r() * 60_000),
    config: CONFIG,
    book: book(r),
    source,
    now: NOW,
    pacing: pacing(r, source),
    fundingCooldown: (id) => fundingIds.has(id as (typeof IDS)[number]),
    victimCooldown: (id) => victimIds.has(id as (typeof IDS)[number]),
    shedBarAmps: (id) => bars.get(id as (typeof IDS)[number]) ?? 0,
    swapAllowed: chance(r, 0.3),
    swapInFlight: swapDonor != null && swapReceiver != null ? { donorId: swapDonor, receiverId: swapReceiver } : null,
    flickerRefusedSince: (id) => flicker.get(id as (typeof IDS)[number]),
  };
}

/** A seeded cool-only generator reduction case (the protective cuts). */
export function reduceCase(seed: number): DiffReduceCase {
  const r = rng(seed);
  const acs = IDS.map((id) => ({ ...view(r, id, COOL_MODES), on: true, shed: false, managed: true }))
    .filter(() => chance(r, 0.85));
  return {
    acs,
    requiredAmps: amps(r, 0.2, 9),
    requireShed: chance(r, 0.1),
    allowShed: chance(r, 0.85),
    preferShed: chance(r, 0.1) && acs.length > 0 ? pick(r, acs).deviceId : null,
    fanTrimEnabled: chance(r, 0.7),
    book: book(r),
    config: CONFIG,
    source: "gen",
    now: NOW,
  };
}

/** First 16 hex digits of the sha256 of a plan's JSON: one frozen figure per case. */
export function planDigest(plan: unknown): string {
  return createHash("sha256").update(JSON.stringify(plan)).digest("hex").slice(0, 16);
}

/** Case counts, and the seed each family starts from. */
export const DIFF_GEN_RAISE = { first: 1_000, count: 300 } as const;
export const DIFF_GRID_RAISE = { first: 5_000, count: 100 } as const;
export const DIFF_GEN_REDUCE = { first: 9_000, count: 150 } as const;
