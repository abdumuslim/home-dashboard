import express, { type ErrorRequestHandler, type RequestHandler } from "express";
import type pg from "pg";
import type { Collector } from "./collector.js";
import type { Config } from "./config.js";
import { matchesWatchBearer } from "./auth.js";
import { STALE_POWER_MS } from "./ac-leveling.js";
import { isAcLevelingEligible } from "./ac-capabilities.js";
import { childLogger } from "./logger.js";
import { median, type DeviceControls } from "./routes.js";

const log = childLogger("watch");
const rooms = new Map([
  ["DHihohFAAAE", "ماما"], ["CA5IMhFAAAE", "عبدو"],
  ["Cy3aihFAAAE", "عبدالله"], ["DlXqDBFAAAE", "الضيوف"],
]);
// Rooms with their own thermometer (the dashboard's indoor cards): the weather station's indoor console sits
// in ماما's room and its channel 8 in عبدو's. The other rooms only have the AC's own sensor.
const roomSensors = new Map([["DHihohFAAAE", "temp_indoor_c"], ["CA5IMhFAAAE", "temp_ch8_c"]]);
const purifierModels = new Map([
  ["357465941", { name: "ماما", model: "zhimi.airpurifier.v7", fan: false, max: 16 }],
  ["317499063", { name: "عبدو", model: "zhimi.airpurifier.vb2", fan: true, max: 14 }],
]);
const acModes = ["auto", "cool", "dry", "fan", "heat"];
const purifierModes = ["auto", "silent", "favorite", "fan"];
const minute = 60_000, day = 24 * 60 * minute, yesterdayWindow = 5 * minute;
type Reading = Record<string, unknown>;
type WatchCollector = Pick<Collector, "noteWatchRequest" | "getWatchDeviceState" |
  "getLatestAir" | "getAcManualOffLockedIds" | "isAcTurnedDown" | "preserveWatchGeneratorCap">;

function number(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function epoch(value: unknown): number | null {
  if (value instanceof Date) return number(value.getTime());
  return typeof value === "string" ? number(Date.parse(value)) : number(value);
}

function acMode(value: unknown) {
  return typeof value === "number" && Number.isInteger(value) ? acModes[value] ?? null : null;
}

// Same Haurwitz model as client/src/constants/solar-model.ts. The station's
// calendar day is Baghdad's (UTC+3 year round); the solar hour is UTC.
export function watchSun(ts: number) {
  const date = new Date(ts);
  const local = new Date(ts + 3 * 60 * minute);
  const doy = Math.floor((local.getTime() - Date.UTC(local.getUTCFullYear(), 0, 0)) / 86_400_000);
  const rad = Math.PI / 180;
  const b = (doy - 1) * 360 / 365 * rad;
  const dec = 23.45 * Math.sin(360 / 365 * (doy + 284) * rad) * rad;
  const eot = 229.18 * (0.000075 + 0.001868 * Math.cos(b) - 0.032077 * Math.sin(b)
    - 0.014615 * Math.cos(2 * b) - 0.04089 * Math.sin(2 * b));
  const solarHour = date.getUTCHours() + date.getUTCMinutes() / 60 + 44.3583 / 15 + eot / 60;
  const lat = 33.3215 * rad;
  const sinElev = Math.sin(lat) * Math.sin(dec) + Math.cos(lat) * Math.cos(dec) * Math.cos((solarHour - 12) * 15 * rad);
  const elevation = Math.asin(Math.max(-1, Math.min(1, sinElev))) / rad;
  const cosZenith = Math.cos((90 - elevation) * rad);
  return { isDay: elevation > 0, elevation, ghi: elevation > 0 ? 1250 * cosZenith * Math.exp(-0.43 / cosZenith) : 0 };
}

export function watchSky(row: Reading, history: Reading[], ts: number) {
  const { isDay, ghi } = watchSun(ts);
  const rain = number(row.rain_hourly_mm);
  if (rain != null && rain > 0) return rain > 2.5 ? "heavy_rain" : "light_rain";
  if (!isDay) {
    const humidity = number(row.humidity), temp = number(row.temp_c), dew = number(row.dew_point_c);
    return (humidity != null && humidity >= 85) || (temp != null && dew != null && temp - dew < 2.5)
      ? "cloudy_night" : "clear_night";
  }
  // Sun up but too low to judge clouds (about 40 minutes after sunrise and before sunset): the watch shows the sun
  // on the horizon (owner, 24 Nov) where the dashboard shows nothing.
  if (ghi < 1) return "twilight";
  const radiation = number(row.solar_radiation);
  if (radiation == null) return null;
  const values = [radiation / ghi];
  for (const sample of history) {
    const at = epoch(sample.ts), rad = number(sample.solar_radiation);
    if (rad == null || at == null || at > ts || ts - at > 7 * minute) continue;
    const reference = watchSun(at).ghi;
    if (reference >= 50) values.push(rad / reference);
  }
  values.sort((a, b) => a - b);
  const percentile = (p: number) => {
    const idx = p * (values.length - 1), lo = Math.floor(idx);
    return values[lo] + (values[Math.ceil(idx)] - values[lo]) * (idx - lo);
  };
  const mid = percentile(0.5), spread = percentile(0.8) - percentile(0.2);
  if (mid > 0.85) return spread < 0.2 ? "sunny" : "partly_cloudy";
  if (mid > 0.55) return spread < 0.15 ? "partly_cloudy" : "mostly_cloudy";
  return mid > 0.25 ? "mostly_cloudy" : "cloudy";
}

// good = the dashboard's normal/excellent/good bands, moderate = its slightly-high
// (PM2.5 "Moderate") band, bad = anything worse (client/src/constants/thresholds.ts).
const airBands = { co2: [1000, 2000], pm25: [35, 75], tvoc: [37, 120] } as const;
export function airLevel(metric: keyof typeof airBands, value: number | null) {
  const [first, second] = airBands[metric];
  return value == null ? null : value <= first ? "good" : value <= second ? "moderate" : "bad";
}

// Same comparison as the dashboard's temperature card: the mean of the last 5
// minutes against the mean of the 5 minutes starting 24 hours earlier; null
// unless both windows hold a reading. Both windows hang off asOf, the cutoff
// the SQL used, so the fetched rows always cover them.
function meanTemp(rows: Reading[], from: number, to: number) {
  let sum = 0, count = 0;
  for (const sample of rows) {
    const temp = number(sample.temp_c), at = epoch(sample.ts);
    if (temp != null && at != null && at >= from && at <= to) { sum += temp; count++; }
  }
  return count ? sum / count : null;
}

// The dashboard wind card's amber readings, which the watch must match (owner, 28 Nov): the "10Min Med" speed and
// the amber arrow. A port of getMedianSpeed, getMeanDir and snapDir in client/src/components/cards/wind-card.tsx;
// change both together. The window is the 10 minutes ending at the newest reading (not at the clock), both ends
// included. The speed is the median rounded the way the card prints it (one decimal); the direction is the
// circular mean of wind_dir snapped to the 16 compass points. Samples are summed oldest first, like the card,
// so the mean rounds the same.
export function amberWind(rows: Reading[]) {
  const samples: { at: number; speed: number | null; dir: number | null }[] = [];
  for (const sample of rows) {
    const at = epoch(sample.ts);
    if (at != null) samples.push({ at, speed: number(sample.wind_speed_kmh), dir: number(sample.wind_dir) });
  }
  samples.sort((a, b) => a.at - b.at);
  const from = (samples.at(-1)?.at ?? 0) - 10 * minute;
  const speeds: number[] = [];
  let sin = 0, cos = 0, dirs = 0;
  for (const { at, speed, dir } of samples) {
    if (at < from) continue;
    if (speed != null) speeds.push(speed);
    if (dir != null) {
      const rad = dir * Math.PI / 180;
      sin += Math.sin(rad); cos += Math.cos(rad); dirs++;
    }
  }
  const mean = Math.atan2(sin, cos) * 180 / Math.PI;
  return {
    kmh: speeds.length ? Number(median(speeds).toFixed(1)) : null,
    dir: dirs ? Math.round((((mean % 360) + 360) % 360) / 22.5) * 22.5 % 360 : null,
  };
}

function weatherGroup(rows: Reading[], yesterdayRows: Reading[], now: number, asOf: number) {
  const row = rows[0] ?? {}, ts = epoch(row.ts);
  // Blank once the station has been silent for over 10 minutes (the dashboard keeps its last numbers).
  const wind = ts != null && now - ts <= 10 * minute ? amberWind(rows) : null;
  const today = meanTemp(rows, asOf - yesterdayWindow, asOf);
  const before = meanTemp(yesterdayRows, asOf - day, asOf - day + yesterdayWindow);
  return {
    sky: ts == null ? null : watchSky(row, rows, now),
    isDay: ts == null ? null : watchSun(now).isDay,
    tempC: number(row.temp_c), feelsLikeC: number(row.feels_like_c), humidity: number(row.humidity),
    uv: number(row.uv_index),
    vsYesterdayC: today == null || before == null ? null : Math.round((today - before) * 10) / 10,
    windKmh: wind?.kmh ?? null, windDir: wind?.dir ?? null,
    rainMmH: number(row.rain_hourly_mm), ts,
  };
}

function powerGroup(reading: ReturnType<WatchCollector["getWatchDeviceState"]>["meter"], now: number) {
  if (!reading || now - reading.ts > STALE_POWER_MS) {
    return { source: null, amps: null, limit: null, ts: null };
  }
  return { source: reading.source === "gen" ? "generator" : reading.source,
    amps: reading.amps == null ? null : Math.round(reading.amps * 10) / 10, limit: reading.limit, ts: reading.ts };
}

// The station rows behind the weather group: the 10 minutes ending at the newest reading, and the 5 minutes
// starting 24 hours before the cutoff. The snapshot and the weather-only read both go through here.
function weatherRows(pool: pg.Pool, asOf: Date) {
  return Promise.all([
    pool.query(`SELECT ts, temp_c, humidity, feels_like_c, dew_point_c, rain_hourly_mm, solar_radiation,
      uv_index, wind_speed_kmh, wind_dir, temp_indoor_c, temp_ch8_c FROM weather_readings
      WHERE ts <= $1 AND ts >= (SELECT MAX(ts) FROM weather_readings WHERE ts <= $1) - INTERVAL '10 minutes'
      ORDER BY ts DESC`, [asOf]),
    pool.query("SELECT ts, temp_c FROM weather_readings WHERE ts >= $1 AND ts <= $2",
      [new Date(asOf.getTime() - day), new Date(asOf.getTime() - day + yesterdayWindow)]),
  ]);
}

// The snapshot's envelope and weather group alone, for the always-on watch face (owner, 28 Nov): the same rows
// through the same weatherGroup, so the values, timestamps and nulls are the snapshot's. It touches no device,
// meter or air state, and with no station reading the group is all null (a 200, never the snapshot's cold 503).
async function buildWeather(pool: pg.Pool) {
  const asOf = new Date();
  const [weather, yesterday] = await weatherRows(pool, asOf);
  const now = Date.now();
  return { v: 1, ts: now, weather: weatherGroup(weather.rows, yesterday.rows, now, asOf.getTime()) };
}

async function buildSnapshot(pool: pg.Pool, collector: WatchCollector) {
  const asOf = new Date(), liveAir = collector.getLatestAir();
  const [[weather, yesterday], storedAir, locked] = await Promise.all([
    weatherRows(pool, asOf),
    liveAir ? null : pool.query("SELECT ts, co2, pm25, tvoc FROM air_readings WHERE ts <= $1 ORDER BY ts DESC LIMIT 1", [asOf]),
    collector.getAcManualOffLockedIds(),
  ]);
  const air = liveAir ?? storedAir?.rows[0], co2 = number(air?.co2), pm25 = number(air?.pm25), tvoc = number(air?.tvoc);
  const state = collector.getWatchDeviceState();
  const now = Date.now();
  const station = weather.rows[0] as Reading | undefined, stationTs = epoch(station?.ts);
  const stationFresh = stationTs != null && stationTs <= now && now - stationTs <= 10 * minute;
  if (!air && !weather.rows.length && !state.hasPowerReading && !state.acs.length && !state.lastAcs.size &&
      !state.purifiers.length) return null;

  const acs = Array.from(rooms, ([id, name]) => {
    const current = state.acs.find(d => d.id === id), saved = state.lastAcs.get(id);
    const d = saved && (saved.lastSeenAt ?? 0) > (current?.lastSeenAt ?? 0) ? saved : current;
    const power = current?.powerKnown ? current : d;
    const controller = state.leveling.acs.find(a => a.deviceId === id);
    const fanKnown = d?.capabilities.fanSpeeds.some(option => option.value >= 2 && option.value <= 6) || (d?.fanSpeed ?? 0) > 0;
    const gridOnly = !isAcLevelingEligible(id);
    return {
      id, name, online: current?.isOnline ?? d?.isOnline ?? null,
      on: power?.powerKnown ? power.power : null,
      mode: d?.capabilities.modes.length ? acMode(d.mode) : null,
      // The TCL cache substitutes 24 / 0 for a missing target / room reading;
      // its presence flags say whether the shadow really carried the value.
      setC: d?.targetTempKnown ? number(d.targetTemp) : null,
      // A fresh room-sensor reading wins (the number the dashboard shows); else the AC's own sensor.
      roomC: (stationFresh ? number(station?.[roomSensors.get(id) ?? ""]) : null) ??
        (d?.currentTempKnown ? number(d.currentTemp) : null),
      fan: d && fanKnown ? d.fanSpeed === 0 ? "A" : d.fanSpeed : null,
      level: !gridOnly && state.leveling.enabled && controller?.managed ? number(controller.level) : null,
      manualOffLock: locked.has(id),
      turnedDown: collector.isAcTurnedDown(id) || (controller || gridOnly ? false : null),
      gridOnly, ts: d?.lastSeenAt ?? null,
    };
  });
  const purifiers = Array.from(purifierModels, ([id, model]) => {
    const current = state.purifiers.find(d => d.id === id && d.model === model.model);
    const d = current?.readingsAt != null ? current : undefined;
    const pm25 = number(d?.aqi);
    return {
      id, name: model.name, online: current?.isOnline ?? null,
      on: d?.power === "on" ? true : d?.power === "off" ? false : null,
      mode: d?.mode && purifierModes.includes(d.mode) && (d.mode !== "fan" || model.fan) ? d.mode : null,
      fanLevel: model.fan ? number(d?.fan_level) : null, favoriteLevel: number(d?.favorite_level),
      favoriteMax: model.max, pm25, pm25Level: airLevel("pm25", pm25), ts: d?.readingsAt ?? null,
    };
  });
  return { v: 1, ts: now, power: powerGroup(state.meter, now), weather: weatherGroup(weather.rows, yesterday.rows, now, asOf.getTime()),
    air: { co2, co2Level: airLevel("co2", co2), pm25, pm25Level: airLevel("pm25", pm25),
      tvoc, tvocLevel: airLevel("tvoc", tvoc), ts: epoch(air?.ts) }, acs, purifiers };
}

function purifierCommand(command: unknown, value: unknown, model: { max: number; fan: boolean }) {
  if (command === "power" && typeof value === "boolean") return { command: "set_power", value: value ? "on" : "off" };
  if (command === "mode" && typeof value === "string" && purifierModes.includes(value) && (value !== "fan" || model.fan)) {
    return { command: "set_mode", value };
  }
  if (typeof value !== "number" || !Number.isInteger(value)) return null;
  if (command === "fan" && model.fan && value >= 1 && value <= 3) return { command: "set_fan_level", value };
  if (command === "favorite" && value >= 0 && value <= model.max) return { command: "set_level_favorite", value };
  return null;
}

export function createWatchGate(config: Config, pool: pg.Pool, collector: WatchCollector, controls: DeviceControls): RequestHandler {
  const collision = !!config.watchApiToken && config.watchApiToken === config.hermesApiToken;
  if (collision) log.error("Watch and Hermes bearer keys coincide. Refusing the shared bearer.");
  const router = express.Router({ caseSensitive: true, strict: true });
  const deny: RequestHandler = (_req, res) => { res.status(401).json({ error: "Unauthorized" }); };
  const json = express.json();
  router.param("id", (req, res, next, id) => {
    const known = req.route.path.startsWith("/api/watch/ac/") ? rooms : purifierModels;
    if (!known.has(id)) { deny(req, res, next); return; }
    next();
  });
  router.get("/api/watch", async (_req, res) => {
    collector.noteWatchRequest();
    const snapshot = await buildSnapshot(pool, collector);
    if (!snapshot) { res.status(503).json({ error: "No readings available" }); return; }
    res.json(snapshot);
  });
  // No noteWatchRequest here, on purpose: the watch face reads this all day, and renewing the collector's demand
  // on each read would keep the purifier and AC clouds refreshed for hours with nobody looking at them.
  router.get("/api/watch/weather", async (_req, res) => {
    res.json(await buildWeather(pool));
  });
  router.post("/api/watch/ac/:id/power", json, (req, res) => {
    const on = req.body?.on;
    if (typeof on !== "boolean") { res.status(400).json({ error: "on must be boolean" }); return; }
    collector.noteWatchRequest();
    return controls.ac(req, res, String(req.params.id), { command: "set_power", value: on ? 1 : 0 });
  });
  router.get("/api/watch/ac/:id/presets", async (req, res) => {
    collector.noteWatchRequest();
    const { rows } = await pool.query("SELECT slot, data FROM ac_presets WHERE device_id = $1 ORDER BY slot", [req.params.id]);
    res.json({ presets: rows.map(({ slot, data }) => ({
      slot, on: true, mode: acMode(data?.mode), setC: number(data?.targetTemp),
    })) });
  });
  router.post("/api/watch/ac/:id/preset", json, async (req, res) => {
    const slot = req.body?.slot, id = String(req.params.id);
    if (!Number.isInteger(slot) || slot < 1 || slot > 10 || Object.keys(req.body).length !== 1) {
      res.status(400).json({ error: "Expected a saved slot from 1 to 10" }); return;
    }
    collector.noteWatchRequest();
    await controls.preset(req, res, id, slot, async () => {
      const { rows } = await pool.query("SELECT data FROM ac_presets WHERE device_id = $1 AND slot = $2", [id, slot]);
      return rows[0]?.data ?? null;
    }, () => collector.preserveWatchGeneratorCap(id));
  });
  router.post("/api/watch/purifier/:id", json, (req, res) => {
    const id = String(req.params.id), model = purifierModels.get(id)!;
    const device = collector.getWatchDeviceState().purifiers.find(d => d.id === id && d.model === model.model);
    if (!device) { res.status(404).json({ error: "Unknown purifier" }); return; }
    const control = purifierCommand(req.body?.command, req.body?.value, model);
    if (!control) { res.status(400).json({ error: "Invalid control for this purifier" }); return; }
    collector.noteWatchRequest();
    return controls.purifier(req, res, id, { command: control.command, params: [control.value] });
  });
  router.use(deny);
  const handleError: ErrorRequestHandler = (err, req, res, next) => {
    if (err instanceof URIError) { deny(req, res, next); return; }
    const status = err.status >= 400 && err.status < 500 ? err.status : 500;
    res.status(status).json({ error: status === 500 ? "Watch API unavailable" : "Invalid request" });
  };
  router.use(handleError);
  return (req: express.Request, res, next) => {
    const bearer = matchesWatchBearer(req, config);
    if (!bearer && !/^\/api\/watch(?:\/|$)/i.test(req.path)) { next(); return; }
    res.set("Cache-Control", "no-store");
    if (!bearer || collision || (req.method !== "GET" && req.method !== "POST")) {
      deny(req, res, next); return;
    }
    req.authKind = "watch";
    router(req, res, () => deny(req, res, next));
  };
}
