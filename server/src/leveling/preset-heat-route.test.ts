// A preset that switches a room to HEAT and sends a level in the same profile
// (2026-11-30, recheck P2d). The leveler prices that level at the heat price
// with the preset's own mode, and the route must enforce its answer BEFORE the
// profile is published: at an 11 A meter a heat L2 to L3 (6.6 A) does not fit,
// so the device must never receive L3. The route publishes the level the
// leveler allows and answers like the non-preset manual-level path does
// (`reverted: true` with that level). The cap is a device command only
// (recheck 2): the saved automations keep the user's L3, and only a generator
// heat level is checked before publishing (cool on gen and heat on grid are
// published and saved exactly as before).
import express from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";

vi.mock("../logger.js", () => ({ childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));

import { createRouter } from "../routes.js";
import type { Config } from "../config.js";
import { signToken } from "../auth.js";
import { listenOnFetchSafePort } from "../test-http.js";

const TEST_CONFIG = { authSecret: "auth-secret", adminUser: "admin", adminPassword: "password" } as Config;
/** Najat: leveling-eligible. */
const NAJAT = "DHihohFAAAE";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
});

function cloudDouble() {
  const profiles: Array<Record<string, unknown>> = [];
  const cloud = {
    isReady: () => true,
    getDevices: () => [{ id: NAJAT, name: "Najat" }],
    cancelOffWhenOnline: () => undefined,
    claimPresetIntent: () => () => true,
    ensureDeviceCachePopulated: async () => undefined,
    sanitizeAcAction: (_id: string, action: Record<string, unknown>) => action,
    executeAcActionVerified: async (_id: string, action: Record<string, unknown>) => {
      profiles.push(action);
      return "applied" as const;
    },
  };
  return { cloud, profiles };
}

/**
 * The leveler as the route sees it. Its precheck is the controller's
 * `checkUserGenLevel`: L2 to L3 in HEAT on the generator at an 11 A meter is
 * reverted to the confirmed L2; anything else is allowed. `apply` is what the
 * hand-raise check (`onUserGenLevel`) answers after publishing, which can still
 * refuse a cool step the precheck stays out of (base behaviour).
 */
function levelerDouble(
  apply: (level: number, mode?: number) => { reverted: boolean; level: number } = (level, mode) =>
    level === 3 && mode === 4 ? { reverted: true, level: 2 } : { reverted: false, level },
) {
  const calls: Array<{ kind: string; level: number; mode?: number }> = [];
  const check = (level: number, mode?: number) =>
    level === 3 && mode === 4 ? { reverted: true, level: 2 } : { reverted: false, level };
  return {
    calls,
    handlers: {
      getConfig: async () => ({}),
      updateConfig: async () => ({}),
      getStatus: () => ({}),
      onUserPowerOff: async () => undefined,
      onUserPowerOn: async () => undefined,
      checkUserGenLevel: (_id: string, level: number, mode?: number) => {
        calls.push({ kind: "check", level, mode });
        return check(level, mode);
      },
      onUserGenLevel: async (_id: string, level: number, mode?: number) => {
        calls.push({ kind: "apply", level, mode });
        return apply(level, mode);
      },
    },
  };
}

/** The database as the route sees it: every statement recorded; an automation update matches two rules. */
function poolDouble() {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const isAutomationWrite = (sql: string) => /UPDATE\s+automations/i.test(sql);
  return {
    queries,
    automationWrites: () => queries.filter((q) => isAutomationWrite(q.sql)),
    pool: {
      query: async (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params });
        return { rows: [], rowCount: isAutomationWrite(sql) ? 2 : 0 };
      },
    },
  };
}

async function start(
  cloud: unknown,
  leveling: unknown,
  db: ReturnType<typeof poolDouble> = poolDouble(),
  onAutomationRulesChanged: () => void = () => undefined,
): Promise<string> {
  const app = express();
  app.use(express.json());
  app.use(createRouter(
    db.pool as never,
    TEST_CONFIG,
    undefined,
    (() => cloud) as never,
    undefined,
    undefined,
    undefined,
    onAutomationRulesChanged,
    undefined,
    leveling as never,
  ));
  const server = await listenOnFetchSafePort(app);
  servers.push(server);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  return `http://127.0.0.1:${address.port}`;
}

const presetApply = (url: string, presetData: Record<string, unknown>) =>
  fetch(`${url}/api/ac/preset-apply`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: `auth=${signToken({ user: "admin", exp: Date.now() + 60_000 }, TEST_CONFIG.authSecret)}`,
    },
    body: JSON.stringify({ deviceId: NAJAT, slot: 1, presetData }),
  });

describe("preset apply: the heat-price decision is enforced before the level is published", () => {
  it("a Heat + L3 preset the leveler refuses at an 11 A meter never publishes L3, and saves nothing", async () => {
    const { cloud, profiles } = cloudDouble();
    const leveler = levelerDouble();
    const db = poolDouble();
    let invalidated = 0;
    const url = await start(cloud, leveler.handlers, db, () => {
      invalidated++;
    });

    const resp = await presetApply(url, { mode: 4, targetTemp: 26, generatorMode: 3 });

    expect(resp.status).toBe(200);
    expect(await resp.json()).toMatchObject({ ok: true, reverted: true, level: 2, updated: 0 });
    // The device got the heat preset at the level the leveler allows, never L3.
    expect(profiles).toEqual([{ mode: 4, temperature: 26, generator_mode: 2 }]);
    expect(leveler.calls[0]).toEqual({ kind: "check", level: 3, mode: 4 });
    // The cap is a device command only: no saved automation is rewritten to
    // L2 (or touched at all), so the user's L3 and every preset slot stand.
    expect(db.automationWrites()).toEqual([]);
    expect(invalidated).toBe(0);
  });

  it("recheck 3: a capped preset creates no manual pin (the fallback level is never reported as a user level)", async () => {
    // The route published the leveler's fallback L2 and then called the
    // user-level hook with it: the leveler pinned `manualTarget` at L2, so the
    // breaker's fallback became a user target the room was then held at.
    const { cloud, profiles } = cloudDouble();
    const leveler = levelerDouble();
    const url = await start(cloud, leveler.handlers);

    const resp = await presetApply(url, { mode: 4, targetTemp: 26, generatorMode: 3 });

    expect(resp.status).toBe(200);
    expect(profiles).toEqual([{ mode: 4, temperature: 26, generator_mode: 2 }]);
    expect(leveler.calls).toEqual([{ kind: "check", level: 3, mode: 4 }]);
  });

  it("recheck 3: a preset at the level the room already runs at is published and saved as requested", async () => {
    // At 15.945 A the precheck answered `reverted` for a Heat + L2 preset on a
    // room already confirmed at L2, and the route skipped the save of a level
    // it had published as asked. The precheck only refuses an actual increase
    // (the controller's own test); whatever the hand-raise hook then answers
    // is discarded, as on every uncapped preset.
    const { cloud, profiles } = cloudDouble();
    const leveler = levelerDouble(() => ({ reverted: true, level: 2 }));
    const db = poolDouble();
    const url = await start(cloud, leveler.handlers, db);

    const resp = await presetApply(url, { mode: 4, targetTemp: 26, generatorMode: 2 });

    expect(resp.status).toBe(200);
    const body = await resp.json();
    expect(body.reverted).toBeUndefined();
    expect(body.updated).toBe(2);
    expect(profiles).toEqual([{ mode: 4, temperature: 26, generator_mode: 2 }]);
    expect(leveler.calls).toContainEqual({ kind: "apply", level: 2, mode: 4 });
    expect(db.automationWrites().length).toBe(1);
  });

  it("a superseded capped preset answers 409 and touches nothing else, as before", async () => {
    const { cloud, profiles } = cloudDouble();
    cloud.executeAcActionVerified = async (_id: string, action: Record<string, unknown>) => {
      profiles.push(action);
      return "superseded" as never;
    };
    const leveler = levelerDouble();
    const db = poolDouble();
    const url = await start(cloud, leveler.handlers, db);

    const resp = await presetApply(url, { mode: 4, targetTemp: 26, generatorMode: 3 });

    expect(resp.status).toBe(409);
    expect(profiles).toEqual([{ mode: 4, temperature: 26, generator_mode: 2 }]);
    expect(leveler.calls.filter((c) => c.kind === "apply")).toEqual([]);
    expect(db.automationWrites()).toEqual([]);
  });

  it("a preset the leveler accepts is published and saved as sent, exactly as before", async () => {
    const { cloud, profiles } = cloudDouble();
    const leveler = levelerDouble();
    const db = poolDouble();
    let invalidated = 0;
    const url = await start(cloud, leveler.handlers, db, () => {
      invalidated++;
    });

    const resp = await presetApply(url, { mode: 1, targetTemp: 23, generatorMode: 3 });

    expect(resp.status).toBe(200);
    const body = await resp.json();
    expect(body.reverted).toBeUndefined();
    expect(body.updated).toBe(2);
    expect(profiles).toEqual([{ mode: 1, temperature: 23, generator_mode: 3 }]);
    expect(leveler.calls).toContainEqual({ kind: "apply", level: 3, mode: 1 });
    const writes = db.automationWrites();
    expect(writes.length).toBe(1);
    expect(JSON.parse(String(writes[0].params[0]))).toMatchObject({ power: 1, mode: 1, generator_mode: 3, _preset_slot: 1 });
    expect(invalidated).toBe(1);
  });

  it("cool on the generator: published and saved at L3 even when the hand-raise check then refuses (base behaviour)", async () => {
    // At 15.2 A on a 16 A generator the cool L2 to L3 check refuses after
    // publishing; base discarded that answer, and the precheck (generator heat
    // only) does not change it.
    const { cloud, profiles } = cloudDouble();
    const leveler = levelerDouble(() => ({ reverted: true, level: 2 }));
    const db = poolDouble();
    const url = await start(cloud, leveler.handlers, db);

    const resp = await presetApply(url, { mode: 1, targetTemp: 23, generatorMode: 3 });

    expect(resp.status).toBe(200);
    const body = await resp.json();
    expect(body.reverted).toBeUndefined();
    expect(profiles).toEqual([{ mode: 1, temperature: 23, generator_mode: 3 }]);
    expect(db.automationWrites().length).toBe(1);
  });
});
