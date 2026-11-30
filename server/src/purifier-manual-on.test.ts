// A purifier that is already on, or that a person switched on, must not be
// switched off by a PM2.5 (metric) rule (owner, 2026-11-30): the rule's turn-off
// at the end touches only the purifiers IT switched on in the current episode.
// Schedule automations may still switch it off. Any observed OFF and any other
// power command (a person's, a schedule's, another rule's) takes the purifier out
// of the rule's hands. Owner, 2026-11-30 08:10: the simple version, with no lock
// and no per-rule guard, so a hung Xiaomi call never holds anything else up (the
// AC rules above all); the rare few-second timing cases are accepted.
import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";

// Persistence stays off disk; nothing in these tests reads it back.
vi.mock("fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("fs/promises")>();
  return {
    ...actual,
    readFile: vi.fn(async (path: string) => {
      throw Object.assign(new Error(`ENOENT: ${String(path)}`), { code: "ENOENT" });
    }),
    writeFile: vi.fn(async () => undefined),
    rename: vi.fn(async () => undefined),
  };
});

const logLines = vi.hoisted(() => [] as string[]);
vi.mock("./logger.js", () => {
  const capture = (...args: unknown[]) => {
    logLines.push(args.map(String).join(" "));
  };
  return { childLogger: () => ({ info: capture, warn: capture, error: capture, debug: capture }) };
});

import { Collector } from "./collector.js";
import { createRouter } from "./routes.js";
import { signToken } from "./auth.js";
import type { Config } from "./config.js";

const T0 = Date.UTC(2026, 10, 30, 9, 0, 0); // 12:00 PM Baghdad
const P1 = "purifier-1";
const P2 = "purifier-2";
const AC = "ac-unmanaged";

const config: Config = {
  qpAppKey: "",
  qpAppSecret: "",
  awApiKey: "",
  awAppKey: "",
  databaseUrl: "",
  vapidPublicKey: "",
  vapidPrivateKey: "",
  vapidSubject: "",
  mqttBrokerUrl: "",
  mqttUsername: "",
  mqttPassword: "",
  mqttQingpingMac: "",
  miEmail: "",
  miPassword: "",
  miRegion: "sg",
  tclUsername: "user",
  tclPassword: "pass",
  authSecret: "auth-secret",
  adminUser: "admin",
  adminPassword: "password",
  hermesApiToken: "",
  observedOffLocks: true,
};

interface CollectorSeam {
  checkMetricAutomation: (rule: unknown) => Promise<void>;
  checkScheduleAutomation: (rule: unknown) => Promise<void>;
  checkAutomations: () => Promise<void>;
  refreshAutomationRules: () => Promise<void>;
  latestAirRow: Record<string, unknown>;
  latestAirTs: Date;
  automationState: Map<number, { status: string }>;
  purifierMetricOwned: Map<number, Set<string>>;
  devicePowerCache: Map<string, { power?: string }>;
}

/** A collector over a fake Xiaomi cloud whose purifiers hold the power in `power`.
 * The pool answers the automation SELECT with `rows` (fresh row objects on every
 * fetch, as the database does) and every other query with nothing. */
function setup(initial: Record<string, "on" | "off">) {
  const power: Record<string, "on" | "off"> = { ...initial };
  /** Every command the fake cloud accepted, in order. */
  const sent: string[] = [];
  const xiaomi = {
    isReady: () => true,
    getDevicePower: vi.fn(async (did: string) => power[did]),
    executeAction: vi.fn(async (did: string, action: { power?: "on" | "off" }) => {
      sent.push(`${did} ${String(action.power)}`);
      if (action.power) power[did] = action.power;
    }),
  };
  const db = { rows: [] as unknown[] };
  const pool = {
    query: vi.fn(async (sql: string) => {
      if (String(sql).includes("FROM automations")) {
        const rows = db.rows.map((r) => ({ ...(r as object) }));
        return { rows, rowCount: rows.length };
      }
      return { rows: [], rowCount: 0 };
    }),
  };
  const collector = new Collector(pool as never, config);
  collector.xiaomiCloud = xiaomi as never;
  const cseam = collector as unknown as CollectorSeam;
  /** Every send a person's command made (dashboard or Test button), in order. */
  const manualSent: string[] = [];
  return {
    collector,
    cseam,
    power,
    sent,
    manualSent,
    xiaomi,
    db,
    /** A person's power command, as the routes run it. */
    manual(did: string, to: "on" | "off"): Promise<void> {
      return collector.runPurifierManualPower(did, to, async () => {
        manualSent.push(`${did} ${to}`);
        power[did] = to;
      });
    },
    /** Air quality at `pm25`, and the clock `advanceMs` later (clears the 5 s power cache). */
    air(pm25: number, advanceMs = 10_000): void {
      vi.setSystemTime(Date.now() + advanceMs);
      cseam.latestAirRow = { pm25 };
      cseam.latestAirTs = new Date();
    },
    /** Change the automation rows and make the next sweep fetch them. */
    setRows(rows: unknown[]): void {
      db.rows = rows;
      collector.invalidateAutomationRules();
    },
    owns(ruleId: number, did: string): boolean {
      return cseam.purifierMetricOwned.get(ruleId)?.has(did) ?? false;
    },
    /** Holds the next executeAction for `did` until the returned gate is released. */
    hold(did: string) {
      const gate = deferred<void>();
      const realExecute = xiaomi.executeAction.getMockImplementation()!;
      let held = false;
      xiaomi.executeAction.mockImplementation(async (d, action) => {
        if (d === did && !held) {
          held = true;
          await gate.promise;
        }
        return realExecute(d, action);
      });
      return gate;
    },
  };
}

/** A fake TCL cloud with one AC that reads ON; `executed` records every AC action. */
function seatAc(collector: Collector) {
  const executed: Array<[string, number | undefined]> = [];
  const tcl = {
    isReady: () => true,
    ensureDeviceCachePopulated: async () => undefined,
    executeAcAction: vi.fn(async (did: string, action: { power?: number }) => { executed.push([did, action.power]); }),
    fetchDevicesLive: vi.fn(async () => [{ id: AC, power: true }]),
    getDevices: () => [{ id: AC, name: "Unmanaged AC" }],
    sanitizeAcAction: (_id: string, action: unknown) => action,
  };
  collector.tclCloud = tcl as never;
  return { executed, tcl };
}

/** The live rule: "PM2.5 above 38", turn off when resolved, default OFF action. */
function pmRule(overrides: Record<string, unknown> = {}) {
  return {
    id: 3,
    name: "PM2.5 above 38",
    enabled: true,
    automation_type: "metric",
    device_type: "purifier",
    metric: "pm25",
    condition: "above",
    threshold: 38,
    threshold_low: null,
    time_start: null,
    time_end: null,
    device_id: P1,
    device_name: "Purifier 1",
    device_ids: [P1],
    device_names: ["Purifier 1"],
    turn_off_at_end: true,
    sustained_minutes: 0,
    start_mode: "exact",
    start_prayer: null,
    start_prayer_offset: null,
    end_mode: "exact",
    end_prayer: null,
    end_prayer_offset: null,
    action_on: { power: "on" },
    action_off: null,
    cooldown_secs: 0,
    range_slots: null,
    smart_leveling: false,
    ...overrides,
  };
}

/** A purifier schedule for P1 whose window (11 AM to 1 PM Baghdad) holds T0. */
function scheduleRule(overrides: Record<string, unknown> = {}) {
  return pmRule({
    id: 4,
    name: "Midday schedule",
    automation_type: "schedule",
    metric: null,
    condition: null,
    threshold: null,
    time_start: "11:00",
    time_end: "13:00",
    turn_off_at_end: false,
    cooldown_secs: 60,
    ...overrides,
  });
}

/** An AC metric rule on the unmanaged AC, also "PM2.5 above 38". */
function acRule() {
  return pmRule({
    id: 9,
    name: "AC on when the air is bad",
    device_type: "ac",
    device_id: AC,
    device_ids: [AC],
    device_names: ["Unmanaged AC"],
    action_on: { power: 1 },
    action_off: null,
  });
}

/** A promise the test settles by hand. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

/** Let the real async plumbing run until `condition` holds. */
async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !condition(); i++) await new Promise<void>((resolve) => setImmediate(resolve));
  if (!condition()) throw new Error("condition not reached");
}

/** Let pending async work run for a while (to show that something is still waiting). */
async function settle(): Promise<void> {
  for (let i = 0; i < 50; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

beforeEach(() => {
  logLines.length = 0;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("purifier metric rule: only what it switched on, it switches off", () => {
  it("(a) a purifier already on when the condition rose stays on when the rule clears", async () => {
    const s = setup({ [P1]: "on" });
    const rule = pmRule();

    s.air(60);
    await s.cseam.checkMetricAutomation(rule); // first trigger: P1 is already on
    expect(s.sent).toEqual([]);
    expect(s.cseam.automationState.get(3)?.status).toBe("triggered"); // still an episode
    expect(logLines.some((l) => l.includes(`device ${P1} is already on, left to its owner`))).toBe(true);

    s.air(60);
    await s.cseam.checkMetricAutomation(rule); // re-check: on, nothing to do
    expect(s.sent).toEqual([]);

    s.air(10);
    await s.cseam.checkMetricAutomation(rule); // cleared
    expect(s.sent).toEqual([]);
    expect(s.power[P1]).toBe("on");
    expect(s.cseam.automationState.get(3)?.status).toBe("idle");
    expect(logLines.some((l) => l.includes(`device ${P1} left on`))).toBe(true);
  });

  it("(b) a purifier the rule turned on is turned off when the rule clears", async () => {
    const s = setup({ [P1]: "off" });
    const rule = pmRule();

    s.air(60);
    await s.cseam.checkMetricAutomation(rule);
    expect(s.sent).toEqual([`${P1} on`]);
    expect(s.owns(3, P1)).toBe(true);

    s.air(10);
    await s.cseam.checkMetricAutomation(rule);
    expect(s.sent).toEqual([`${P1} on`, `${P1} off`]);
    expect(s.cseam.automationState.get(3)?.status).toBe("idle");
    expect(s.cseam.purifierMetricOwned.has(3)).toBe(false); // the episode's ownership is gone
  });

  it("(b2) an unreadable fresh power still sends the ON, but the purifier is NOT owned (leave it on when in doubt)", async () => {
    const s = setup({});
    const rule = pmRule();

    s.air(60);
    await s.cseam.checkMetricAutomation(rule); // getDevicePower answers undefined
    expect(s.sent).toEqual([`${P1} on`]);
    expect(s.owns(3, P1)).toBe(false);

    s.air(10);
    await s.cseam.checkMetricAutomation(rule);
    expect(s.sent).toEqual([`${P1} on`]); // never switched off
  });

  it("(b3) a power read that throws also leaves the purifier unowned after the accepted ON", async () => {
    const s = setup({ [P1]: "off" });
    s.xiaomi.getDevicePower.mockRejectedValueOnce(new Error("cloud timeout"));
    const rule = pmRule();

    s.air(60);
    await s.cseam.checkMetricAutomation(rule);
    expect(s.sent).toEqual([`${P1} on`]);
    expect(s.owns(3, P1)).toBe(false);

    s.air(10);
    await s.cseam.checkMetricAutomation(rule);
    expect(s.sent).toEqual([`${P1} on`]);
  });

  it("(b4) the first trigger reads the power FRESH: a cached off cannot grant ownership of a purifier now on", async () => {
    const s = setup({ [P1]: "off" });
    s.cseam.devicePowerCache.set(P1, { power: "off", ts: Date.now() } as never);
    s.power[P1] = "on"; // switched on at the button after the cached read
    s.cseam.latestAirRow = { pm25: 60 };
    s.cseam.latestAirTs = new Date(); // same instant: the cache entry is still fresh
    await s.cseam.checkMetricAutomation(pmRule());
    expect(s.sent).toEqual([]);
    expect(s.owns(3, P1)).toBe(false);
  });

  it("(c) a person's dashboard power command after the rule's ON takes the purifier out of the rule's hands", async () => {
    const s = setup({ [P1]: "off" });
    const rule = pmRule();

    s.air(60);
    await s.cseam.checkMetricAutomation(rule); // the rule turns it on
    expect(s.sent).toEqual([`${P1} on`]);

    await s.manual(P1, "on"); // the person presses ON on the dashboard
    expect(s.owns(3, P1)).toBe(false);

    s.air(10);
    await s.cseam.checkMetricAutomation(rule);
    expect(s.sent).toEqual([`${P1} on`]); // no off
    expect(s.power[P1]).toBe("on");
  });

  it("(c2) a dashboard OFF drops ownership; a cached OFF cannot reclaim a purifier restarted by hand", async () => {
    const s = setup({ [P1]: "off" });
    const rule = pmRule();

    s.air(60);
    await s.cseam.checkMetricAutomation(rule);
    expect(s.sent).toEqual([`${P1} on`]);

    await s.manual(P1, "off"); // the person turns it off on the dashboard...
    s.power[P1] = "on"; // ...and straight back on at the purifier's own button (invisible to us)

    s.air(70, 1_000); // inside the 5 s cache window: the cache still says off
    await s.cseam.checkMetricAutomation(rule); // the re-check must confirm with a FRESH read
    expect(s.owns(3, P1)).toBe(false);
    expect(s.sent).toEqual([`${P1} on`]); // and sends nothing: it is on

    s.air(10);
    await s.cseam.checkMetricAutomation(rule); // cleared
    expect(s.sent).toEqual([`${P1} on`]);
    expect(s.power[P1]).toBe("on");
  });

  it("(d) a purifier observed off while triggered is re-turned on by the rule, and then owned", async () => {
    const s = setup({ [P1]: "on" }); // on when the condition rose: not owned
    const rule = pmRule();

    s.air(60);
    await s.cseam.checkMetricAutomation(rule);
    expect(s.sent).toEqual([]);

    s.power[P1] = "off"; // it goes off while the air is still bad
    s.air(60);
    await s.cseam.checkMetricAutomation(rule); // observed off: the rule re-turns it on
    expect(s.sent).toEqual([`${P1} on`]);
    expect(s.owns(3, P1)).toBe(true);

    s.air(10);
    await s.cseam.checkMetricAutomation(rule);
    expect(s.sent).toEqual([`${P1} on`, `${P1} off`]);
  });

  it("(d2) the rule's own ON that later reads off is re-turned on and still turned off at the end", async () => {
    const s = setup({ [P1]: "off" });
    const rule = pmRule();

    s.air(60);
    await s.cseam.checkMetricAutomation(rule);
    s.power[P1] = "off";
    s.air(60);
    await s.cseam.checkMetricAutomation(rule);
    expect(s.sent).toEqual([`${P1} on`, `${P1} on`]);

    s.air(10);
    await s.cseam.checkMetricAutomation(rule);
    expect(s.sent).toEqual([`${P1} on`, `${P1} on`, `${P1} off`]);
  });

  it("(d3) an owned purifier read OFF and then ON (someone restarted it) is no longer the rule's", async () => {
    const s = setup({ [P1]: "off" });
    const rule = pmRule();
    s.air(60);
    await s.cseam.checkMetricAutomation(rule);
    expect(s.owns(3, P1)).toBe(true);

    s.xiaomi.getDevicePower.mockResolvedValueOnce("off"); // the re-check's first read sees it off...
    s.power[P1] = "on"; // ...and the fresh re-read sees it back on: a person restarted it
    s.air(60);
    await s.cseam.checkMetricAutomation(rule);
    expect(s.sent).toEqual([`${P1} on`]);
    expect(s.owns(3, P1)).toBe(false);

    s.air(10);
    await s.cseam.checkMetricAutomation(rule);
    expect(s.sent).toEqual([`${P1} on`]); // the person's run stays on
  });

  it("(d4) an owned purifier read OFF twice whose re-ON fails is no longer the rule's", async () => {
    const s = setup({ [P1]: "off" });
    const rule = pmRule();
    s.air(60);
    await s.cseam.checkMetricAutomation(rule);

    s.power[P1] = "off";
    s.xiaomi.executeAction.mockRejectedValueOnce(new Error("cloud timeout"));
    s.air(60);
    await s.cseam.checkMetricAutomation(rule); // both reads off, the re-ON fails
    expect(s.owns(3, P1)).toBe(false);

    s.power[P1] = "on"; // a person switches it on at the button
    s.air(10);
    await s.cseam.checkMetricAutomation(rule);
    expect(s.sent).toEqual([`${P1} on`]);
    expect(s.power[P1]).toBe("on");
  });

  it("with two purifiers, only the one that was off is turned on and later off", async () => {
    const s = setup({ [P1]: "on", [P2]: "off" });
    const rule = pmRule({ device_ids: [P1, P2], device_names: ["Purifier 1", "Purifier 2"] });

    s.air(60);
    await s.cseam.checkMetricAutomation(rule);
    expect(s.sent).toEqual([`${P2} on`]);

    s.air(10);
    await s.cseam.checkMetricAutomation(rule);
    expect(s.sent).toEqual([`${P2} on`, `${P2} off`]);
    expect(s.power).toEqual({ [P1]: "on", [P2]: "off" });
  });

  it("(4a) one device's ON failing does not strand the other: the rule goes triggered and turns P1 off at the end", async () => {
    const s = setup({ [P1]: "off", [P2]: "off" });
    const rule = pmRule({ device_ids: [P1, P2], device_names: ["Purifier 1", "Purifier 2"] });
    const realExecute = s.xiaomi.executeAction.getMockImplementation()!;
    s.xiaomi.executeAction.mockImplementation(async (did, action) => {
      if (did === P2) throw new Error("cloud timeout");
      return realExecute(did, action);
    });

    s.air(60);
    await s.cseam.checkMetricAutomation(rule); // P1 on, P2 fails
    expect(s.sent).toEqual([`${P1} on`]);
    expect(s.cseam.automationState.get(3)?.status).toBe("triggered");

    s.air(10);
    await s.cseam.checkMetricAutomation(rule); // clears at once
    expect(s.sent).toEqual([`${P1} on`, `${P1} off`]);
  });

  it("(4b) after a partial first trigger the re-check loop retries the failed device and the end turns both off", async () => {
    const s = setup({ [P1]: "off", [P2]: "off" });
    const rule = pmRule({ device_ids: [P1, P2], device_names: ["Purifier 1", "Purifier 2"] });
    let failP2 = true;
    const realExecute = s.xiaomi.executeAction.getMockImplementation()!;
    s.xiaomi.executeAction.mockImplementation(async (did, action) => {
      if (did === P2 && failP2) throw new Error("cloud timeout");
      return realExecute(did, action);
    });

    s.air(60);
    await s.cseam.checkMetricAutomation(rule);
    failP2 = false;
    s.air(60);
    await s.cseam.checkMetricAutomation(rule); // re-check: P2 is off, re-turned on by the rule, owned
    expect(s.sent).toEqual([`${P1} on`, `${P2} on`]);

    s.air(10);
    await s.cseam.checkMetricAutomation(rule);
    expect(s.sent).toEqual([`${P1} on`, `${P2} on`, `${P1} off`, `${P2} off`]);
  });

  it("(4c) when every send fails the rule stays idle and nothing is owned", async () => {
    const s = setup({ [P1]: "off" });
    const rule = pmRule();
    s.xiaomi.executeAction.mockRejectedValue(new Error("cloud down"));

    s.air(60);
    await s.cseam.checkMetricAutomation(rule);
    expect(s.cseam.automationState.get(3)?.status).toBe("idle");
    expect(s.owns(3, P1)).toBe(false);
  });

  it("(5) a schedule's OFF takes the purifier out of the metric rule's ownership; a person's switch-on then survives the clear", async () => {
    const s = setup({ [P1]: "off" });
    const rule = pmRule();
    s.air(60);
    await s.cseam.checkMetricAutomation(rule);
    expect(s.owns(3, P1)).toBe(true);

    await (s.collector as unknown as { executeAutomationAction: (r: unknown, a: unknown, d: string[]) => Promise<void> })
      .executeAutomationAction(scheduleRule(), { power: "off" }, [P1]); // schedule OFF
    expect(s.owns(3, P1)).toBe(false);
    s.power[P1] = "on"; // a person switches it back on

    s.air(10);
    await s.cseam.checkMetricAutomation(rule);
    expect(s.sent).toEqual([`${P1} on`, `${P1} off`]); // only the schedule's own OFF, no metric OFF
    expect(s.power[P1]).toBe("on");
  });

  it("(5a) a schedule observes OFF, its own ON is rejected, a person restarts the purifier at the panel: the metric clear sends no OFF", async () => {
    const s = setup({ [P1]: "off" });
    const rule = pmRule();
    s.air(60);
    await s.cseam.checkMetricAutomation(rule); // the rule's own ON, owned
    expect(s.owns(3, P1)).toBe(true);

    s.power[P1] = "off"; // it goes off
    vi.setSystemTime(Date.now() + 10_000); // past the 5 s power cache
    s.xiaomi.executeAction.mockRejectedValueOnce(new Error("cloud rejected"));
    await s.cseam.checkScheduleAutomation(scheduleRule()); // reads OFF, sends ON, rejected
    expect(s.xiaomi.executeAction).toHaveBeenCalledTimes(2);
    expect(logLines.some((l) => l.includes(`Schedule "Midday schedule" check failed for ${P1}`))).toBe(true);
    expect(s.owns(3, P1)).toBe(false);

    s.power[P1] = "on"; // a person restarts it at the panel
    s.air(10);
    await s.cseam.checkMetricAutomation(rule);
    expect(s.sent).toEqual([`${P1} on`]); // no metric OFF
    expect(s.power[P1]).toBe("on");
  });

  it("(5b) another metric rule's ON drops the purifier from this rule's ownership, and owns it for itself", async () => {
    const s = setup({ [P1]: "off" });
    s.air(60);
    await s.cseam.checkMetricAutomation(pmRule());
    expect(s.owns(3, P1)).toBe(true);

    s.power[P1] = "off";
    s.air(60);
    await s.cseam.checkMetricAutomation(pmRule({ id: 5, name: "PM2.5 above 20", threshold: 20 }));
    expect(s.owns(3, P1)).toBe(false);
    expect(s.owns(5, P1)).toBe(true);
  });

  it("(5c) a power command claims the purifier BEFORE its send: a rejected schedule ON still ends the rule's ownership", async () => {
    const s = setup({ [P1]: "off" });
    s.air(60);
    await s.cseam.checkMetricAutomation(pmRule());
    expect(s.owns(3, P1)).toBe(true);

    s.xiaomi.executeAction.mockRejectedValueOnce(new Error("cloud rejected"));
    await expect((s.collector as unknown as { executeAutomationAction: (r: unknown, a: unknown, d: string[]) => Promise<void> })
      .executeAutomationAction(scheduleRule(), { power: "on" }, [P1])).rejects.toThrow("cloud rejected");
    expect(s.owns(3, P1)).toBe(false);
  });

  it("(6) a rule that disappears loses its ownership with its state", async () => {
    const s = setup({ [P1]: "off" });
    s.setRows([pmRule()]);

    s.air(60);
    await s.cseam.checkMetricAutomation(pmRule());
    expect(s.cseam.purifierMetricOwned.has(3)).toBe(true);

    await s.cseam.refreshAutomationRules(); // the rule is still there
    expect(s.cseam.purifierMetricOwned.has(3)).toBe(true);

    s.setRows([]);
    await s.cseam.refreshAutomationRules(); // it was deleted
    expect(s.cseam.purifierMetricOwned.has(3)).toBe(false);
    expect(s.cseam.automationState.has(3)).toBe(false);
  });

  it("(6a) a pass that outlives its rule's removal books no ownership, writes no state and sends nothing further", async () => {
    const s = setup({ [P1]: "off", [P2]: "off" });
    const rule = pmRule({ device_ids: [P1, P2], device_names: ["Purifier 1", "Purifier 2"] });
    s.setRows([rule]);
    const gate = s.hold(P1);

    s.air(60);
    const tick = s.cseam.checkMetricAutomation(rule);
    await until(() => s.xiaomi.executeAction.mock.calls.length === 1);
    s.setRows([]);
    await s.cseam.refreshAutomationRules(); // the rule was disabled/deleted mid-send
    gate.resolve();
    await tick;

    expect(s.sent).toEqual([`${P1} on`]); // P2 never got an ON
    expect(s.cseam.automationState.has(3)).toBe(false); // no state recreated
    expect(s.cseam.purifierMetricOwned.has(3)).toBe(false);
  });

  it("(6b) a pass whose rule was edited meanwhile (rule set re-installed) books nothing", async () => {
    const s = setup({ [P1]: "off" });
    const rule = pmRule();
    s.setRows([rule]);
    const gate = s.hold(P1);

    s.air(60);
    const tick = s.cseam.checkMetricAutomation(rule);
    await until(() => s.xiaomi.executeAction.mock.calls.length === 1);
    s.setRows([pmRule({ threshold: 50 })]); // edited: same id, new row
    await s.cseam.refreshAutomationRules();
    gate.resolve();
    await tick;

    expect(s.owns(3, P1)).toBe(false);
    expect(s.cseam.automationState.get(3)?.status).not.toBe("triggered");
  });

  it("(6c) a clear whose rule was edited mid-OFF sends no further OFF and books nothing", async () => {
    const s = setup({ [P1]: "off", [P2]: "off" });
    const rule = pmRule({ device_ids: [P1, P2], device_names: ["Purifier 1", "Purifier 2"] });
    s.setRows([rule]);
    s.air(60);
    await s.cseam.checkMetricAutomation(rule);
    expect(s.owns(3, P1) && s.owns(3, P2)).toBe(true);

    const gate = s.hold(P1);
    s.air(10);
    const clear = s.cseam.checkMetricAutomation(rule); // P1's OFF is out
    await until(() => s.xiaomi.executeAction.mock.calls.length === 3);
    s.setRows([pmRule({ threshold: 50, device_ids: [P1, P2], device_names: ["Purifier 1", "Purifier 2"] })]);
    await s.cseam.refreshAutomationRules(); // edited meanwhile: the newer sweep owns the rule now
    gate.resolve();
    await clear;

    expect(s.sent).toEqual([`${P1} on`, `${P2} on`, `${P1} off`]); // the stale pass stopped
    expect(s.cseam.automationState.get(3)?.status).toBe("triggered"); // left for the newer pass
  });
});

describe("no lock, no per-rule guard: nothing waits on anything but the Xiaomi call itself", () => {
  it("a person's command is sent at once while the rule's ON for the same purifier is still out", async () => {
    const s = setup({ [P1]: "off" });
    const gate = s.hold(P1);
    s.air(60);
    const tick = s.cseam.checkMetricAutomation(pmRule());
    await until(() => s.xiaomi.executeAction.mock.calls.length === 1);

    await s.manual(P1, "on"); // returns without waiting for the rule's call
    expect(s.manualSent).toEqual([`${P1} on`]);
    // (Accepted residual, owner 2026-11-30: a tap within the seconds of the
    // rule's own ON does not undo the rule's claim once that ON is accepted.)
    gate.resolve();
    await tick;
  });

  it("a pass abandoned mid-ON does not block the next pass; the stale completion books nothing over it", async () => {
    const s = setup({ [P1]: "off" });
    const rule = pmRule();
    const gate = s.hold(P1);

    s.air(60);
    const stale = s.cseam.checkMetricAutomation(rule); // its ON hangs (the step timeout abandons it)
    await until(() => s.xiaomi.executeAction.mock.calls.length === 1);
    s.air(60);
    await s.cseam.checkMetricAutomation(rule); // the next tick's pass runs in full
    expect(s.sent).toEqual([`${P1} on`]);
    expect(s.owns(3, P1)).toBe(true);
    expect(s.cseam.automationState.get(3)?.status).toBe("triggered");

    gate.resolve();
    await stale;
    s.air(10);
    await s.cseam.checkMetricAutomation(rule);
    expect(s.sent).toEqual([`${P1} on`, `${P1} on`, `${P1} off`]); // one OFF, for the rule's own ON
  });

  it("a clear while another purifier's call is still pending gives the owned purifier its end action", async () => {
    const s = setup({ [P1]: "off", [P2]: "off" });
    const rule = pmRule({ device_ids: [P1, P2], device_names: ["Purifier 1", "Purifier 2"] });
    const gate = s.hold(P2);

    s.air(60);
    const first = s.cseam.checkMetricAutomation(rule);
    await until(() => s.xiaomi.executeAction.mock.calls.length === 2); // P1 done, P2 pending
    expect(s.cseam.automationState.get(3)?.status).toBe("triggered");
    expect(s.owns(3, P1)).toBe(true);

    s.air(10);
    await s.cseam.checkMetricAutomation(rule); // cleared while P2's ON is still out
    expect(s.sent).toEqual([`${P1} on`, `${P1} off`]);
    expect(s.cseam.automationState.get(3)?.status).toBe("idle");

    gate.resolve();
    await first;
    // The late ON lands after the clear and is not the rule's (accepted residual: left on).
    expect(s.sent).toEqual([`${P1} on`, `${P1} off`, `${P2} on`]);
    expect(s.cseam.automationState.get(3)?.status).toBe("idle");
    expect(s.cseam.purifierMetricOwned.get(3)?.size ?? 0).toBe(0);
  });

  it("the sweep skips a purifier rule removed while it was awaiting an earlier rule: no command, no state", async () => {
    const s = setup({ [P1]: "off", [P2]: "off" });
    const ruleA = pmRule();
    const ruleB = pmRule({ id: 7, name: "PM2.5 above 30", threshold: 30, device_id: P2, device_name: "Purifier 2", device_ids: [P2], device_names: ["Purifier 2"] });
    s.setRows([ruleA, ruleB]);
    const gate = s.hold(P1);

    s.air(60);
    const sweep = s.cseam.checkAutomations();
    await until(() => s.xiaomi.executeAction.mock.calls.length === 1); // rule A's ON is out
    s.setRows([ruleA]); // rule B deleted meanwhile
    await s.cseam.refreshAutomationRules(); // a newer tick installs the new rule set
    gate.resolve();
    await sweep;

    expect(s.sent).toEqual([`${P1} on`]);
    expect(s.xiaomi.getDevicePower.mock.calls.some(([did]) => did === P2)).toBe(false);
    expect(s.cseam.automationState.has(7)).toBe(false);
    expect(s.cseam.purifierMetricOwned.has(7)).toBe(false);
  });

  it("a hung purifier call delays an AC rule after it in the same sweep only by that call itself", async () => {
    const s = setup({ [P1]: "off" });
    const { executed } = seatAc(s.collector);
    s.setRows([pmRule(), acRule()]);
    const gate = s.hold(P1);

    s.air(60);
    const sweep = s.cseam.checkAutomations();
    await until(() => s.xiaomi.executeAction.mock.calls.length === 1);
    await settle();
    expect(executed).toEqual([]); // the sweep is on the purifier's call, as before the feature
    gate.resolve();
    await sweep;
    expect(executed).toEqual([[AC, 1]]); // the AC rule ran in the same sweep
  });

  it("while one sweep is stuck on a purifier call, the next sweep (schedule on the same purifier, then an AC rule) runs at once", async () => {
    const s = setup({ [P1]: "off" });
    const { executed } = seatAc(s.collector);
    s.setRows([pmRule(), scheduleRule(), acRule()]);
    const gate = s.hold(P1);

    s.air(60);
    const stuck = s.cseam.checkAutomations();
    await until(() => s.xiaomi.executeAction.mock.calls.length === 1);

    let done = false;
    const next = s.cseam.checkAutomations().then(() => { done = true; }); // the next tick
    await until(() => done); // nothing waits for the stuck call
    await next;
    expect(executed).toEqual([[AC, 1]]);
    expect(s.owns(3, P1)).toBe(true); // the newer pass read off and sent its own ON

    gate.resolve();
    await stuck;
    expect(s.sent).toEqual([`${P1} on`, `${P1} on`]); // no OFF anywhere
    expect(executed).toEqual([[AC, 1]]); // the stuck sweep's AC pass is a re-check: AC already on
  });
});

describe("an AC metric rule is unaffected", () => {
  it("(e) the plain AC rule turns its unit on and off exactly as before, with no ownership bookkeeping", async () => {
    const s = setup({});
    const { executed } = seatAc(s.collector);
    const rule = acRule();

    s.air(60);
    await s.cseam.checkMetricAutomation(rule);
    expect(executed).toEqual([[AC, 1]]);
    expect(s.cseam.purifierMetricOwned.size).toBe(0);
    expect(s.xiaomi.executeAction).not.toHaveBeenCalled();

    s.air(10);
    await s.cseam.checkMetricAutomation(rule);
    expect(executed).toEqual([[AC, 1], [AC, 0]]);
    expect(s.xiaomi.getDevicePower).not.toHaveBeenCalled();
    expect(s.cseam.automationState.get(9)?.status).toBe("idle");
  });
});

describe("routes: a person's purifier power command goes through runPurifierManualPower", () => {
  const servers: Server[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((srv) => new Promise<void>((resolve) => srv.close(() => resolve()))));
  });

  type Manual = <T>(id: string, power: "on" | "off" | undefined, send: () => Promise<T>) => Promise<T>;
  interface FakeCloud {
    sendControlCommand?: (id: string, command: string, params: unknown[]) => Promise<unknown>;
    sendCommand?: (id: string, method: string, params: unknown[]) => Promise<unknown>;
  }

  async function start(cloud: FakeCloud, onManual?: Manual, rows: unknown[] = []) {
    const app = express();
    app.use(express.json());
    app.use(createRouter(
      { query: async () => ({ rows, rowCount: rows.length }) } as never,
      config,
      (() => cloud) as never,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      onManual,
    ));
    const server = await new Promise<Server>((resolve) => { const srv = app.listen(0, () => resolve(srv)); });
    servers.push(server);
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    return `http://127.0.0.1:${address.port}`;
  }

  const cookie = () => `auth=${signToken({ user: "admin", exp: Date.now() + 60_000 }, config.authSecret)}`;

  function control(url: string, command: string, params: unknown[]) {
    return fetch(`${url}/api/devices/${P1}/control`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie() },
      body: JSON.stringify({ command, params }),
    });
  }

  function testButton(url: string, ruleId: number) {
    return fetch(`${url}/api/automations/${ruleId}/test`, { method: "POST", headers: { Cookie: cookie() } });
  }

  it("set_power passes the commanded power; other commands send directly", async () => {
    vi.useRealTimers();
    const calls: Array<[string, string | undefined]> = [];
    const cloudSends: string[] = [];
    const url = await start(
      { sendControlCommand: async (_id, command, params) => { cloudSends.push(`${command} ${String(params[0])}`); return {}; } },
      async (id, power, send) => { calls.push([id, power]); return send(); },
    );

    expect((await control(url, "set_power", ["on"])).status).toBe(200);
    expect((await control(url, "set_power", ["off"])).status).toBe(200);
    expect((await control(url, "set_fan_level", [3])).status).toBe(200);
    expect(calls).toEqual([[P1, "on"], [P1, "off"]]);
    expect(cloudSends).toEqual(["set_power on", "set_power off", "set_fan_level 3"]);
  });

  it("a failed set_power send answers 500, caches no commanded state, and still ends the rule's ownership", async () => {
    const s = setup({ [P1]: "off" });
    s.air(60);
    await s.cseam.checkMetricAutomation(pmRule());
    expect(s.owns(3, P1)).toBe(true);

    vi.useRealTimers();
    const url = await start(
      { sendControlCommand: async () => { throw new Error("cloud down"); } },
      (id, power, send) => s.collector.runPurifierManualPower(id, power, send),
    );
    expect((await control(url, "set_power", ["on"])).status).toBe(500);
    expect(s.cseam.devicePowerCache.has(P1)).toBe(false);
    expect(s.owns(3, P1)).toBe(false); // claimed before the send: it may have landed
  });

  it("end to end: the dashboard ON after the rule's ON keeps the purifier on when the rule clears", async () => {
    const s = setup({ [P1]: "off" });
    const rule = pmRule();
    s.air(60);
    await s.cseam.checkMetricAutomation(rule);
    expect(s.sent).toEqual([`${P1} on`]);

    vi.useRealTimers();
    const url = await start({ sendControlCommand: async () => ({}) }, (id, power, send) => s.collector.runPurifierManualPower(id, power, send));
    expect((await control(url, "set_power", ["on"])).status).toBe(200);

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0 + 60_000);
    s.air(10);
    await s.cseam.checkMetricAutomation(rule);
    expect(s.sent).toEqual([`${P1} on`]);
  });

  it("end to end: the automation Test button is a person's ON, so the rule's clear leaves the purifier on", async () => {
    const s = setup({ [P1]: "off" });
    const rule = pmRule();
    s.air(60);
    await s.cseam.checkMetricAutomation(rule);
    expect(s.owns(3, P1)).toBe(true);

    vi.useRealTimers();
    const testSends: string[] = [];
    const url = await start(
      { sendCommand: async (id, method, params) => { testSends.push(`${id} ${method} ${String(params[0])}`); s.power[id] = "on"; return {}; } },
      (id, power, send) => s.collector.runPurifierManualPower(id, power, send),
      [rule],
    );
    expect((await testButton(url, 3)).status).toBe(200);
    expect(testSends).toEqual([`${P1} set_power on`]);
    expect(s.owns(3, P1)).toBe(false);

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0 + 120_000);
    s.air(10);
    await s.cseam.checkMetricAutomation(rule);
    expect(s.sent).toEqual([`${P1} on`]); // never an OFF
    expect(s.power[P1]).toBe("on");
  });
});
