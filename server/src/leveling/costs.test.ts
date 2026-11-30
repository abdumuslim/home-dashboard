import { describe, it, expect } from "vitest";
import {
  EWMA_ALPHA,
  FAN_FULL_DROP_DEFAULT_AMPS,
  FAN_STEP_DEFAULT_AMPS,
  LEARNED_STALE_MS,
  envelopeCapAmps,
  fanTrimSavings,
  generatorHeat,
  learnedFor,
  levelCutSavings,
  modelCutAmps,
  modelFor,
  modeTransition,
  raiseJumpAmps,
  restoreCostAmps,
  steadyDraw,
  turnOnAmps,
  updateCost,
  type CostBook,
} from "./costs.js";
import { DEFAULT_LEVELING_CONFIG_V2, type LevelingConfigV2 } from "./config.js";

const T = 1_000_000;

const cfg: LevelingConfigV2 = {
  ...DEFAULT_LEVELING_CONFIG_V2,
  ampModels: { a: { baseAmps: 4.1, stepAmps: 2.2 } },
  genAmpModels: { a: { baseAmps: 4.5, stepAmps: 2.4 } },
};

describe("steadyDraw & modelFor", () => {
  it("level 0 budgets one step above max; levels clamp to max", () => {
    const m = { baseAmps: 2, stepAmps: 1 };
    expect(steadyDraw(0, 3, m)).toBe(5);
    expect(steadyDraw(1, 3, m)).toBe(2);
    expect(steadyDraw(3, 3, m)).toBe(4);
    expect(steadyDraw(9, 3, m)).toBe(4);
  });

  it("gen model overrides on gen, grid model is the fallback", () => {
    expect(modelFor(cfg, "a", "gen").baseAmps).toBe(4.5);
    expect(modelFor(cfg, "a", "grid").baseAmps).toBe(4.1);
    expect(modelFor(cfg, "unknown", "gen")).toEqual({ baseAmps: 2, stepAmps: 1 });
  });
});

describe("updateCost / learnedFor", () => {
  it("first observation adopts; later ones EWMA", () => {
    let book: CostBook = {};
    book = updateCost(book, "a", "gen", "level:1>2", 4.0, T);
    expect(learnedFor(book, "a", "gen", "level:1>2", T)).toBe(4.0);
    book = updateCost(book, "a", "gen", "level:1>2", 2.0, T + 1_000);
    expect(learnedFor(book, "a", "gen", "level:1>2", T + 1_000)).toBeCloseTo(4.0 + EWMA_ALPHA * (2.0 - 4.0));
    expect(book[`a|gen|level:1>2`].samples).toBe(2);
  });

  it("a stale entry is ignored and a new observation restarts it", () => {
    let book: CostBook = updateCost({}, "a", "gen", "level:1>2", 4.0, T);
    expect(learnedFor(book, "a", "gen", "level:1>2", T + LEARNED_STALE_MS)).toBeNull();
    book = updateCost(book, "a", "gen", "level:1>2", 2.5, T + LEARNED_STALE_MS + 1);
    const entry = book[`a|gen|level:1>2`];
    expect(entry.ewmaAmps).toBe(2.5);
    expect(entry.samples).toBe(1);
  });
});

describe("raiseJumpAmps (admission is trip-safe: max of model and learned)", () => {
  it("uses the model delta when nothing is learned", () => {
    const est = raiseJumpAmps({}, cfg, "a", "gen", 1, 2, 3, T);
    expect(est.amps).toBeCloseTo(2.4);
    expect(est.confidence).toBe("seed");
  });

  it("a learned jump above the model wins; below the model the model floors it", () => {
    const hot = updateCost({}, "a", "gen", "level:1>2", 3.8, T);
    expect(raiseJumpAmps(hot, cfg, "a", "gen", 1, 2, 3, T)).toEqual({ amps: 3.8, confidence: "learned" });
    const cool = updateCost({}, "a", "gen", "level:1>2", 1.0, T);
    const est = raiseJumpAmps(cool, cfg, "a", "gen", 1, 2, 3, T);
    expect(est.amps).toBeCloseTo(2.4);
  });

  it("a learned single-step jump charges multi-step targets per step", () => {
    const book = updateCost({}, "a", "gen", "level:1>2", 3.5, T);
    const est = raiseJumpAmps(book, cfg, "a", "gen", 1, 3, 3, T);
    expect(est.amps).toBeCloseTo(7.0); // 2 steps × 3.5 > model 4.8
    expect(est.confidence).toBe("learned");
  });

  it("charges nothing for a re-fill to the current level", () => {
    expect(raiseJumpAmps({}, cfg, "a", "gen", 2, 2, 3, T).amps).toBe(0);
  });
});

describe("turnOnAmps / levelCutSavings / fanTrimSavings", () => {
  it("restore admission uses max(model floor draw, learned on-cost)", () => {
    expect(turnOnAmps({}, cfg, "a", "gen", 1, 3, T).amps).toBeCloseTo(4.5);
    const book = updateCost({}, "a", "gen", "on@L1", 7.3, T);
    expect(turnOnAmps(book, cfg, "a", "gen", 1, 3, T)).toEqual({ amps: 7.3, confidence: "learned" });
  });

  it("level-cut savings mirror the raise jump (under-crediting a cut caused premature sheds)", () => {
    const book = updateCost({}, "a", "gen", "level:1>2", 3.8, T);
    expect(levelCutSavings(book, cfg, "a", "gen", 2, 1, 3, T)).toBe(3.8);
    expect(levelCutSavings({}, cfg, "a", "gen", 2, 1, 3, T)).toBeCloseTo(2.4);
  });

  it("fan savings use the learned step cost, else tiny defaults", () => {
    expect(fanTrimSavings({}, "a", "gen", 2, T)).toBeCloseTo(FAN_STEP_DEFAULT_AMPS * 2);
    expect(fanTrimSavings({}, "a", "gen", 6, T)).toBe(FAN_FULL_DROP_DEFAULT_AMPS);
    const book = updateCost({}, "a", "gen", "fan:step", 0.2, T);
    expect(fanTrimSavings(book, "a", "gen", 3, T)).toBeCloseTo(0.6);
  });
});

describe("restoreCostAmps — ONE price for a shed room's return", () => {
  // The 2026-07-25 storm: admission used the gentle steady draw while the
  // freshly-on projection re-charged the fan-slam learned cost, so every gen
  // restore declared itself over-limit ~10s later and a room got shed.
  // Learned ABOVE the model draw (4.5A at L1) — that gap is the fan slam.
  const slam = updateCost({}, "a", "gen", "on@L1", 6.0, T);

  it("a gentle restore is priced at the calibrated steady floor draw", () => {
    // Fan pinned to 1 → the fan-slam that inflated on@L1 no longer applies.
    expect(restoreCostAmps(slam, cfg, "a", "gen", 1, 3, T, { gentle: true }).amps).toBeCloseTo(4.5);
  });

  it("a fan-slamming turn-on keeps the full learned cost", () => {
    expect(restoreCostAmps(slam, cfg, "a", "gen", 1, 3, T, { gentle: false }).amps).toBe(6.0);
  });

  it("gentle and non-gentle agree when nothing was learned", () => {
    const gentle = restoreCostAmps({}, cfg, "a", "gen", 1, 3, T, { gentle: true }).amps;
    const plain = restoreCostAmps({}, cfg, "a", "gen", 1, 3, T, { gentle: false }).amps;
    expect(gentle).toBeCloseTo(plain);
  });

  it("non-gentle is exactly turnOnAmps (no second code path to drift)", () => {
    expect(restoreCostAmps(slam, cfg, "a", "gen", 1, 3, T, { gentle: false })).toEqual(
      turnOnAmps(slam, cfg, "a", "gen", 1, 3, T),
    );
  });
});

describe("modelCutAmps — the collapse credit's conservative price", () => {
  const cutCfg = { ...cfg, genAmpModels: { najat: { baseAmps: 2.3, stepAmps: 2.0 } } };

  it("prices a level cut at the model steady delta, ignoring a bigger learned jump", () => {
    const book = updateCost({}, "najat", "gen", "level:1>2", 3.6, T);
    // The learned per-step jump (3.6 × 2 steps = 7.2A) is what the ADMISSION
    // side would charge; the credit must stay at the model's 4.0A.
    expect(levelCutSavings(book, cutCfg, "najat", "gen", 3, 1, 3, T)).toBeCloseTo(7.2, 5);
    expect(modelCutAmps(cutCfg, "najat", "gen", 3, 1, 3)).toBeCloseTo(4.0, 5);
  });

  it("prices a shed at the whole modeled draw", () => {
    expect(modelCutAmps(cutCfg, "najat", "gen", 3, null, 3)).toBeCloseTo(6.3, 5);
  });

  it("never returns a negative credit for an up-move", () => {
    expect(modelCutAmps(cutCfg, "najat", "gen", 1, 3, 3)).toBe(0);
  });

  it("treats an unrestricted (level 0) AC as drawing more than L3", () => {
    expect(modelCutAmps(cutCfg, "najat", "gen", 0, 3, 3)).toBeGreaterThan(0);
  });
});

// Generator HEAT prices (2026-11-30, owner: heat prices only). Winter: every AC
// on the generator runs in heat (TCL mode 4), and heat steps were priced with
// the cool book. 27 Nov 07:12 to 07:15 UTC Najat L1 to L2 to L3: L3 priced at
// the 1.5 A model step, the meter rose about +6.6 A. 28 Nov 12:40 Abdullah
// L2 to L3, again 1.5 A.
describe("generator heat prices", () => {
  // Najat and Abdullah are both 1-ton rooms modeled 2.3 A at L1 + 1.5 A/level on gen.
  const heatCfg: LevelingConfigV2 = {
    ...DEFAULT_LEVELING_CONFIG_V2,
    genAmpModels: {
      najat: { baseAmps: 2.3, stepAmps: 1.5 },
      abdullah: { baseAmps: 2.3, stepAmps: 1.5 },
      big: { baseAmps: 4.2, stepAmps: 4 },
      small: { baseAmps: 2, stepAmps: 1 },
    },
  };
  const HEAT = 4;
  const COOL = 1;
  const jump = (book: CostBook, id: string, from: number, to: number, mode?: number) =>
    raiseJumpAmps(book, heatCfg, id, "gen", from, to, 3, T, mode);

  it("only a generator room in heat mode is generator heat, and only it learns under heat: keys", () => {
    expect(generatorHeat("gen", HEAT)).toBe(true);
    expect(generatorHeat("grid", HEAT)).toBe(false);
    expect(generatorHeat("gen", COOL)).toBe(false);
    expect(generatorHeat("gen", undefined)).toBe(false);
    expect(modeTransition("gen", HEAT, "level:2>3")).toBe("heat:level:2>3");
    expect(modeTransition("gen", HEAT, "on@L1")).toBe("heat:on@L1");
    expect(modeTransition("grid", HEAT, "level:2>3")).toBe("level:2>3");
    expect(modeTransition("gen", COOL, "level:2>3")).toBe("level:2>3");
  });

  it("27 Nov replay: Najat's unlearned heat L2 to L3 costs at least 6.6 A, not the 1.5 A cool step", () => {
    // Her cool book is full of summer numbers (the seeded 3.6 A L1 to L2 among
    // them); none of it may price a heat step, in either direction.
    const book: CostBook = {
      "najat|gen|level:1>2": { ewmaAmps: 3.6, samples: 2, updatedAt: T },
      "najat|gen|level:2>3": { ewmaAmps: 0.9, samples: 12, updatedAt: T },
    };
    expect(jump(book, "najat", 2, 3, HEAT)).toEqual({ amps: 6.6, confidence: "seed" });
    // The lowest step's seed is 2.8 A, raised to twice her 1.5 A modeled step.
    expect(jump(book, "najat", 1, 2, HEAT)).toEqual({ amps: 3, confidence: "seed" });
    // A warm two-step raise pays each step's own seed.
    expect(jump(book, "najat", 1, 3, HEAT).amps).toBeCloseTo(3 + 6.6, 9);
    // Cool pricing is exactly what it was.
    expect(jump(book, "najat", 2, 3, COOL)).toEqual(jump(book, "najat", 2, 3));
    expect(jump(book, "najat", 2, 3, COOL)).toEqual({ amps: 1.5, confidence: "learned" });
    expect(jump(book, "najat", 1, 2, COOL)).toEqual({ amps: 3.6, confidence: "learned" });
  });

  it("28 Nov replay: Abdullah's unlearned heat L2 to L3 costs 6.6 A, never the 1.5 A seed", () => {
    expect(jump({}, "abdullah", 2, 3, HEAT).amps).toBe(6.6);
    expect(jump({}, "abdullah", 2, 3, COOL).amps).toBe(1.5);
    // Grid is never generator heat.
    expect(raiseJumpAmps({}, heatCfg, "abdullah", "grid", 2, 3, 3, T, HEAT)).toEqual(
      raiseJumpAmps({}, heatCfg, "abdullah", "grid", 2, 3, 3, T),
    );
  });

  it("each unlearned heat step costs at least twice the room's modeled step", () => {
    expect(jump({}, "small", 1, 2, HEAT).amps).toBe(2.8);
    expect(jump({}, "small", 2, 3, HEAT).amps).toBe(6.6);
    expect(jump({}, "big", 1, 2, HEAT).amps).toBe(8);
    expect(jump({}, "big", 2, 3, HEAT).amps).toBe(8);
  });

  it("an unlearned heat turn-on, and a heat probe, cost twice the modeled cap at the commanded level", () => {
    expect(turnOnAmps({}, heatCfg, "najat", "gen", 1, 3, T, HEAT)).toEqual({ amps: 4.6, confidence: "seed" });
    expect(turnOnAmps({}, heatCfg, "najat", "gen", 2, 3, T, HEAT).amps).toBeCloseTo(7.6, 9);
    for (const gentle of [false, true]) {
      expect(restoreCostAmps({}, heatCfg, "najat", "gen", 1, 3, T, { gentle }, HEAT).amps).toBeCloseTo(4.6, 9);
      // Cool keeps its own pricing: the model draw, plain or gentle.
      expect(restoreCostAmps({}, heatCfg, "najat", "gen", 1, 3, T, { gentle }, COOL)).toEqual(
        restoreCostAmps({}, heatCfg, "najat", "gen", 1, 3, T, { gentle }),
      );
    }
    // A cool on-cost never prices a heat turn-on.
    const book: CostBook = { "najat|gen|on@L1": { ewmaAmps: 3.7, samples: 9, updatedAt: T } };
    expect(turnOnAmps(book, heatCfg, "najat", "gen", 1, 3, T, HEAT).amps).toBeCloseTo(4.6, 9);
    expect(turnOnAmps(book, heatCfg, "najat", "gen", 1, 3, T, COOL).amps).toBe(3.7);
  });

  it("learning fast-up: a heat sample above the running figure replaces it at once", () => {
    let book = updateCost({}, "najat", "gen", "heat:level:2>3", 4, T);
    // One cheap grade never retires the seed.
    expect(jump(book, "najat", 2, 3, HEAT)).toEqual({ amps: 6.6, confidence: "seed" });
    book = updateCost(book, "najat", "gen", "heat:level:2>3", 8, T + 1_000);
    // A plain EWMA would read 4 + 0.35 × (8 − 4) = 5.4 A and drop the 6.6 A price.
    expect(book["najat|gen|heat:level:2>3"].ewmaAmps).toBe(8);
    expect(jump(book, "najat", 2, 3, HEAT)).toEqual({ amps: 8, confidence: "learned" });
    // A first sample above the seed is charged at once.
    expect(jump(updateCost({}, "najat", "gen", "heat:level:2>3", 7.4, T), "najat", 2, 3, HEAT).amps).toBe(7.4);
    // Cool keys keep the plain EWMA byte for byte.
    const cool = updateCost(updateCost({}, "najat", "gen", "level:2>3", 4, T), "najat", "gen", "level:2>3", 8, T + 1_000);
    expect(cool["najat|gen|level:2>3"].ewmaAmps).toBeCloseTo(4 + EWMA_ALPHA * 4, 9);
  });

  it("learning blend-down: lower heat samples blend down, never below the lower of price and sample", () => {
    let book = updateCost({}, "najat", "gen", "heat:level:2>3", 8, T);
    book = updateCost(book, "najat", "gen", "heat:level:2>3", 5, T + 1_000);
    const blended = 8 + EWMA_ALPHA * (5 - 8);
    expect(jump(book, "najat", 2, 3, HEAT).amps).toBeCloseTo(blended, 9);
    expect(jump(book, "najat", 2, 3, HEAT).amps).toBeGreaterThanOrEqual(5);
    // Two fresh heat observations may lower an ordinary price as far as the model floor, never under it.
    let low = updateCost({}, "najat", "gen", "heat:level:2>3", 1, T);
    low = updateCost(low, "najat", "gen", "heat:level:2>3", 1, T + 1_000);
    expect(jump(low, "najat", 2, 3, HEAT)).toEqual({ amps: 1.5, confidence: "learned" });
    // A stale heat figure is ignored: back to the seed.
    expect(raiseJumpAmps(low, heatCfg, "najat", "gen", 2, 3, 3, T + 1_000 + LEARNED_STALE_MS, HEAT).amps).toBe(6.6);
  });

  it("property: across random heat sample runs the price never falls below the lower of price and sample", () => {
    let seed = 7;
    const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    for (let run = 0; run < 200; run++) {
      let book: CostBook = {};
      for (let i = 0; i < 6; i++) {
        const before = jump(book, "najat", 2, 3, HEAT).amps;
        const sample = 1 + rand() * 10;
        book = updateCost(book, "najat", "gen", "heat:level:2>3", sample, T + i * 1_000);
        const after = jump(book, "najat", 2, 3, HEAT).amps;
        if (sample >= before) expect(after).toBeGreaterThanOrEqual(sample - 1e-9);
        expect(after).toBeGreaterThanOrEqual(Math.min(before, sample) - 1e-9);
      }
    }
  });

  it("a heat cut is credited at the MODEL only: neither a learned heat figure nor a seed enters it", () => {
    const book: CostBook = {
      "najat|gen|heat:level:2>3": { ewmaAmps: 8, samples: 5, updatedAt: T },
      "najat|gen|heat:level:1>2": { ewmaAmps: 3.4, samples: 5, updatedAt: T },
      "najat|gen|level:2>3": { ewmaAmps: 3.9, samples: 5, updatedAt: T },
    };
    expect(levelCutSavings(book, heatCfg, "najat", "gen", 3, 2, 3, T, HEAT)).toBeCloseTo(1.5, 9);
    expect(levelCutSavings(book, heatCfg, "najat", "gen", 3, 1, 3, T, HEAT)).toBeCloseTo(3, 9);
    expect(levelCutSavings({}, heatCfg, "najat", "gen", 3, 2, 3, T, HEAT)).toBeCloseTo(1.5, 9);
    // Cool keeps max(model, learned jump) as before.
    expect(levelCutSavings(book, heatCfg, "najat", "gen", 3, 2, 3, T, COOL)).toBe(3.9);
    expect(levelCutSavings(book, heatCfg, "najat", "gen", 3, 2, 3, T)).toBe(3.9);
  });

  describe("envelopeCapAmps: the per-room cap model", () => {
    const cap = (level: number, acMode?: number, extra: { enteringAmps?: number; book?: CostBook; source?: "gen" | "grid" } = {}) =>
      envelopeCapAmps(
        { deviceId: "najat", level, maxLevel: 3, acMode, enteringAmps: extra.enteringAmps },
        heatCfg,
        extra.source ?? "gen",
        extra.book ?? {},
        T,
      );

    it("an unlearned 2.3/1.5 A heat room at L3 is 11.9 A, not the 5.3 A cap model", () => {
      expect(cap(3, HEAT)).toBeCloseTo(2.3 + 3 + 6.6, 9);
      expect(cap(3, HEAT)).toBeCloseTo(11.9, 9);
      expect(cap(2, HEAT)).toBeCloseTo(5.3, 9);
      expect(cap(1, HEAT)).toBeCloseTo(2.3, 9);
      // Cool, no mode and grid are the plain cap model, byte for byte.
      for (const level of [0, 1, 2, 3]) {
        const model = steadyDraw(level, 3, heatCfg.genAmpModels.najat);
        expect(cap(level, COOL)).toBe(model);
        expect(cap(level)).toBe(model);
        expect(cap(level, HEAT, { source: "grid" })).toBe(steadyDraw(level, 3, modelFor(heatCfg, "najat", "grid")));
      }
    });

    it("review P3: level 0 is the real heat steps through L3 plus the modeled unrestricted premium (13.4 A)", () => {
      // Not a fictitious fourth heat step (18.5 A, more than the breaker alone).
      expect(cap(0, HEAT)).toBeCloseTo(11.9 + 1.5, 9);
      expect(cap(0, HEAT)).toBeCloseTo(13.4, 9);
      expect(cap(0, HEAT)).toBeGreaterThan(cap(3, HEAT));
    });

    it("review P2a: a learned whole heat jump above the sum of its steps bounds the cap", () => {
      // 11 A learned L1 to L3 (trusted: two samples) against 3.0 + 6.6 = 9.6 A of steps.
      const book: CostBook = { "najat|gen|heat:level:1>3": { ewmaAmps: 11, samples: 2, updatedAt: T } };
      expect(raiseJumpAmps(book, heatCfg, "najat", "gen", 1, 3, 3, T, HEAT).amps).toBe(11);
      expect(cap(3, HEAT, { book })).toBeCloseTo(2.3 + 11, 9);
      // …and level 0 builds on it.
      expect(cap(0, HEAT, { book })).toBeCloseTo(2.3 + 11 + 1.5, 9);
      // A learned whole jump BELOW the steps never lowers the cap.
      const low: CostBook = { "najat|gen|heat:level:1>3": { ewmaAmps: 5, samples: 4, updatedAt: T } };
      expect(cap(3, HEAT, { book: low })).toBeCloseTo(11.9, 9);
    });

    it("reads the heat step price through raiseJumpAmps, learned figures included", () => {
      const book: CostBook = { "najat|gen|heat:level:2>3": { ewmaAmps: 7.5, samples: 3, updatedAt: T } };
      expect(cap(3, HEAT, { book })).toBeCloseTo(2.3 + 3 + 7.5, 9);
    });

    it("an entering heat room is charged at least the restore price selected for it", () => {
      expect(cap(1, HEAT, { enteringAmps: 4.6 })).toBeCloseTo(4.6, 9);
      expect(cap(1, HEAT, { enteringAmps: 8 })).toBe(8);
      expect(cap(3, HEAT, { enteringAmps: 2 * 5.3 })).toBeCloseTo(Math.max(11.9, 2 * 5.3), 9);
      // An entering cool room is the plain cap model, as before, whatever it is priced at.
      expect(cap(1, COOL, { enteringAmps: 8 })).toBe(2.3);
    });
  });
});
