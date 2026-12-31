import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const sz = require(path.join(REPO_ROOT, "src", "shenzhen_aqi.js"));

// Public Shenzhen civic landmark coordinates for synthetic test fixtures
const STATION_A_LAT_WGS = 22.5431;
const STATION_A_LON_WGS = 114.0579;
const STATION_B_LAT_WGS = 22.5330;
const STATION_B_LON_WGS = 113.9300;

function fmtBjTime(unixSec) {
  const d = new Date((unixSec + 28800) * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

function makeMockEnv(initialClockSec, fetchHandler) {
  let clockMs = initialClockSec * 1000;
  const store = new Map();
  const logs = { info: [], warn: [], error: [], debug: [], log: [] };
  const calls = [];

  const logger = {
    info: (...a) => logs.info.push(a.join(" ")),
    warn: (...a) => logs.warn.push(a.join(" ")),
    error: (...a) => logs.error.push(a.join(" ")),
    debug: (...a) => logs.debug.push(a.join(" ")),
    log: (...a) => logs.log.push(a.join(" ")),
  };

  sz.__szSetRuntime({
    nowMs: () => clockMs,
    logger,
    readStore: (k) => (store.has(k) ? JSON.parse(store.get(k)) : null),
    writeStore: (k, o) => store.set(k, JSON.stringify(o)),
    fetch: async (req) => {
      const body = JSON.parse(req.body || "{}");
      calls.push({ url: req.url, body, at: clockMs });
      return fetchHandler(req.url, body, { advanceMs: (ms) => { clockMs += ms; } });
    },
  });

  return {
    store,
    logs,
    calls,
    setClockSec: (sec) => { clockMs = sec * 1000; },
    advanceSec: (sec) => { clockMs += sec * 1000; },
    lastMetric: () => {
      const mLines = logs.log.filter((l) => l.includes("[SZ_METRIC]"));
      if (!mLines.length) return null;
      const last = mLines[mLines.length - 1];
      return JSON.parse(last.slice(last.indexOf("{")));
    },
  };
}

function makeHourListResponse(tsSec, extraOverrides = {}) {
  const tsStr = fmtBjTime(tsSec);
  const [aLat, aLon] = sz.__szWgs2Gcj(STATION_A_LAT_WGS, STATION_A_LON_WGS);
  const [bLat, bLon] = sz.__szWgs2Gcj(STATION_B_LAT_WGS, STATION_B_LON_WGS);
  return {
    ok: true,
    statusCode: 200,
    body: JSON.stringify({
      data: [
        {
          pointCode: "TEST_ST_01",
          county: "福田区",
          pointName: "示例街道站A",
          latitude: aLat + 0.004,
          longitude: aLon + 0.004,
          hierarchy: "1",
          updateTime: tsStr,
          pm25: "21",
          pm10: "33",
          o3: "40",
          no2: "22",
          so2: "8",
          co: "0.8",
          ...(extraOverrides.TEST_ST_01 || {}),
        },
        {
          pointCode: "TEST_ST_02",
          county: "南山区",
          pointName: "示例国控站B",
          latitude: bLat + 0.003,
          longitude: bLon + 0.003,
          hierarchy: "0",
          updateTime: tsStr,
          pm25: "15",
          pm10: "25",
          o3: "50",
          no2: "18",
          so2: "6",
          co: "0.6",
          ...(extraOverrides.TEST_ST_02 || {}),
        },
      ],
    }),
  };
}

function makeTrendResponse(baseHourSec, val = "20") {
  const xs = [];
  const ys = [];
  for (let h = 48; h >= 0; h--) {
    xs.push(fmtBjTime(baseHourSec - h * 3600));
    ys.push(val);
  }
  return { ok: true, statusCode: 200, body: JSON.stringify({ data: { x: xs, y: ys } }) };
}

const DEFAULT_SETTINGS = { Shenzhen: { Enabled: "true", Timeout: "4500", MetricsLog: "true" } };
const FULL_REQ_CTX = {
  url: "https://weatherkit.apple.com/api/v3/weather/zh-Hans-CN/22.543/114.058?dataSets=airQuality,currentWeather,forecastDaily",
  ua: "WeatherKit_WeatherWidget_iOS_Version 27.3",
  api: "v3",
};
const MAPS_REQ_CTX = {
  url: "https://weatherkit.apple.com/api/v3/weather/zh-Hans-CN/22.533/113.930?dataSets=airQuality&country=CN",
  ua: "WeatherKit_Maps_iOS_Version 27.3",
  api: "v3",
};

test("US EPA 2024 calculation accuracy across pollutants", () => {
  const r1 = sz.__szCalcEpa(9.0, 20, 40, 10, 5, 0.5);
  assert.equal(r1.index, 50);
  assert.equal(r1.categoryIndex, 1);
  assert.equal(r1.primaryPollutant, "PM2_5");

  const r2 = sz.__szCalcEpa(9.1, 20, 40, 10, 5, 0.5);
  assert.equal(r2.index, 51);
  assert.equal(r2.categoryIndex, 2);
  assert.equal(r2.primaryPollutant, "PM2_5");

  const r3 = sz.__szCalcEpa(35.4, null, null, null, null, null);
  assert.equal(r3.index, 100);
  assert.equal(r3.categoryIndex, 2);

  const r4 = sz.__szCalcEpa(35.5, null, null, null, null, null);
  assert.equal(r4.index, 101);
  assert.equal(r4.categoryIndex, 3);

  const r5 = sz.__szCalcEpa(5.0, 10, 200, 10, 5, 0.3);
  assert.equal(r5.primaryPollutant, "OZONE");
  assert.ok(r5.index >= 185 && r5.index <= 198, `unexpected O3 index ${r5.index}`);
});

test("Outside Shenzhen fast bailout performs zero IO and zero network", async () => {
  const env = makeMockEnv(1797387600, async () => {
    throw new Error("should not fetch");
  });
  const res = await sz.__szInjectAirQuality(
    {},
    DEFAULT_SETTINGS,
    { qWeather: { latitude: 35.6762, longitude: 139.6503 } },
    FULL_REQ_CTX,
  );
  assert.equal(res, null);
  assert.equal(env.calls.length, 0);
  assert.equal(env.lastMetric(), null);
});

test("Full Weather flow: live fetch -> rt-cur lock -> rt-grace on next hour :05", async () => {
  const h10 = sz.__szParseTs("2026-12-16 10:00:00");
  const env = makeMockEnv(h10 + 25 * 60, async (url, body, ctl) => {
    if (url === sz.__SZ_LIST_URL) {
      ctl.advanceMs(250);
      return makeHourListResponse(h10 - 3600);
    }
    if (url === sz.__SZ_NOW_URL) {
      ctl.advanceMs(2400);
      return {
        ok: true,
        statusCode: 200,
        body: JSON.stringify({
          data: { updateTime: "2026-12-16 10:00:00", pm25: "21", pm10: "33", o3: "40", no2: "22", so2: "8", co: "0.8" },
        }),
      };
    }
    if (url === sz.__SZ_TREND_URL) {
      ctl.advanceMs(1500);
      const lowVals = { pm25: "8.0", pm10: "15", o3: "30", no2: "10", so2: "5", co: "0.4" };
      return makeTrendResponse(h10, lowVals[body.aqiType] || "5");
    }
    throw new Error(`unexpected url ${url}`);
  });

  const out1 = await sz.__szInjectAirQuality(
    {},
    DEFAULT_SETTINGS,
    { qWeather: { latitude: STATION_A_LAT_WGS, longitude: STATION_A_LON_WGS } },
    FULL_REQ_CTX,
  );
  assert.ok(out1);
  assert.equal(out1.categoryIndex, 2);
  assert.equal(out1.previousDayComparison, "WORSE");
  assert.match(out1.metadata.providerName, /示例街道站A \(10:00 · US EPA 2024\)/);
  assert.match(out1.metadata.attributionUrl, /pointype=streetStation/);
  // expireTime strictly matches iRingo currentWeather (1h = 3600s) so iOS weatherd never hides AQI mid-hour
  assert.equal(out1.metadata.expireTime - out1.metadata.readTime, 3600);
  const m1 = env.lastMetric();
  assert.equal(m1.expMin, 60);
  assert.equal(m1.rt, "rt-live");
  assert.equal(m1.hist, "hist-live");
  assert.equal(m1.histOk, 6);
  assert.equal(m1.mode, "full");
  assert.equal(env.calls.length, 8);

  env.setClockSec(h10 + 40 * 60);
  const out2 = await sz.__szInjectAirQuality(
    {},
    DEFAULT_SETTINGS,
    { qWeather: { latitude: STATION_A_LAT_WGS, longitude: STATION_A_LON_WGS } },
    FULL_REQ_CTX,
  );
  assert.equal(out2.index, out1.index);
  assert.equal(env.calls.length, 8);
  assert.equal(env.lastMetric().rt, "rt-cur");
  assert.equal(env.lastMetric().hist, "hist-hit");

  // :16 is still within 17m grace period -> rt-grace, 0 network calls!
  env.setClockSec(h10 + 76 * 60);
  const out3 = await sz.__szInjectAirQuality(
    {},
    DEFAULT_SETTINGS,
    { qWeather: { latitude: STATION_A_LAT_WGS, longitude: STATION_A_LON_WGS } },
    FULL_REQ_CTX,
  );
  assert.equal(out3.index, out1.index);
  assert.equal(env.calls.length, 8);
  assert.equal(env.lastMetric().rt, "rt-grace");

  // :17 exits grace period -> triggers presentHour probe
  env.setClockSec(h10 + 77 * 60);
  const out4 = await sz.__szInjectAirQuality(
    {},
    DEFAULT_SETTINGS,
    { qWeather: { latitude: STATION_A_LAT_WGS, longitude: STATION_A_LON_WGS } },
    FULL_REQ_CTX,
  );
  assert.ok(out4);
  assert.equal(env.calls.length, 9);
  assert.equal(env.lastMetric().rt, "rt-live");
});

test("Apple Maps aq-only does NOT re-fetch hourList when fresh snapshot lacks nearest station", async () => {
  const h10 = sz.__szParseTs("2026-12-16 10:00:00");
  // Place Station B 3km from Station A so neighbor fallback is within 10.5km
  const nearLat = STATION_A_LAT_WGS + 0.02;
  const nearLon = STATION_A_LON_WGS + 0.02;
  const [aLat, aLon] = sz.__szWgs2Gcj(STATION_A_LAT_WGS, STATION_A_LON_WGS);
  const [nLat, nLon] = sz.__szWgs2Gcj(nearLat, nearLon);
  let hlCalls = 0;

  const env = makeMockEnv(h10 + 25 * 60, async (url) => {
    if (url === sz.__SZ_LIST_URL) {
      hlCalls++;
      return {
        ok: true,
        statusCode: 200,
        body: JSON.stringify({
          data: [
            // Nearest station has missing/null pollutants
            { pointCode: "TEST_EMPTY", county: "福田区", pointName: "缺值站", latitude: aLat, longitude: aLon, hierarchy: "1", updateTime: fmtBjTime(h10 - 3600), pm25: "-", pm10: "-", o3: "-", no2: "-", so2: "-", co: "-" },
            // Neighbor 3km away has valid values
            { pointCode: "TEST_NEIGHBOR", county: "福田区", pointName: "邻近有效站", latitude: nLat, longitude: nLon, hierarchy: "1", updateTime: fmtBjTime(h10 - 3600), pm25: "16", pm10: "28", o3: "45", no2: "20", so2: "7", co: "0.7" },
          ],
        }),
      };
    }
    throw new Error(`unexpected ${url}`);
  });

  // 1st Maps call: fetches hourList once (for dir + snapshot), falls back to neighbor
  const out1 = await sz.__szInjectAirQuality({}, DEFAULT_SETTINGS, { qWeather: { latitude: STATION_A_LAT_WGS, longitude: STATION_A_LON_WGS } }, MAPS_REQ_CTX);
  assert.ok(out1);
  assert.match(out1.metadata.providerName, /邻近有效站/);
  assert.equal(hlCalls, 1);

  // 2nd Maps call 15s later on same missing-data station: MUST use fresh cached snapshot (0 extra hourList calls!)
  env.advanceSec(15);
  const out2 = await sz.__szInjectAirQuality({}, DEFAULT_SETTINGS, { qWeather: { latitude: STATION_A_LAT_WGS, longitude: STATION_A_LON_WGS } }, MAPS_REQ_CTX);
  assert.ok(out2);
  assert.match(out2.metadata.providerName, /邻近有效站/);
  assert.equal(hlCalls, 1);
  assert.equal(env.lastMetric().rt, "hl-hit");
  assert.equal(env.lastMetric().hlMs, 0);
});

test("Apple Maps pan storm: 1 city-wide hourList serves multiple stations with 0 presentHour & 0 trend", async () => {
  const h10 = sz.__szParseTs("2026-12-16 10:00:00");
  const env = makeMockEnv(h10 + 25 * 60, async (url, _body, ctl) => {
    if (url === sz.__SZ_LIST_URL) {
      ctl.advanceMs(260);
      return makeHourListResponse(h10 - 3600);
    }
    throw new Error(`Maps aq-only must NOT call ${url}`);
  });

  const out1 = await sz.__szInjectAirQuality(
    {},
    DEFAULT_SETTINGS,
    { qWeather: { latitude: STATION_B_LAT_WGS, longitude: STATION_B_LON_WGS } },
    MAPS_REQ_CTX,
  );
  assert.ok(out1);
  assert.match(out1.metadata.providerName, /示例国控站B/);
  assert.match(out1.metadata.attributionUrl, /pointype=nationalControl/);
  assert.equal(env.calls.length, 1);
  assert.equal(env.lastMetric().mode, "aq-only");
  assert.equal(env.lastMetric().rt, "hl-hit");
  assert.equal(env.lastMetric().hist, "hist-skip-maps");

  env.advanceSec(5);
  const out2 = await sz.__szInjectAirQuality(
    {},
    DEFAULT_SETTINGS,
    { qWeather: { latitude: STATION_A_LAT_WGS, longitude: STATION_A_LON_WGS } },
    MAPS_REQ_CTX,
  );
  assert.ok(out2);
  assert.match(out2.metadata.providerName, /示例街道站A/);
  assert.equal(env.calls.length, 1);
  assert.equal(env.lastMetric().rt, "hl-hit");
});

test("Official server freeze within 2.5h still respects 5-min rt-wait debounce", async () => {
  const h00 = sz.__szParseTs("2026-12-12 00:00:00");
  let nowCalls = 0;
  const env = makeMockEnv(h00 + 2 * 3600 + 10 * 60, async (url) => {
    if (url === sz.__SZ_LIST_URL) return makeHourListResponse(h00);
    if (url === sz.__SZ_NOW_URL) {
      nowCalls++;
      return {
        ok: true,
        statusCode: 200,
        body: JSON.stringify({ data: { updateTime: "2026-12-12 00:00:00", pm25: "18" } }),
      };
    }
    if (url === sz.__SZ_TREND_URL) return makeTrendResponse(h00, "18");
    throw new Error(url);
  });

  await sz.__szInjectAirQuality({}, DEFAULT_SETTINGS, { qWeather: { latitude: STATION_A_LAT_WGS, longitude: STATION_A_LON_WGS } }, FULL_REQ_CTX);
  assert.equal(nowCalls, 1);

  env.advanceSec(120);
  await sz.__szInjectAirQuality({}, DEFAULT_SETTINGS, { qWeather: { latitude: STATION_A_LAT_WGS, longitude: STATION_A_LON_WGS } }, FULL_REQ_CTX);
  assert.equal(nowCalls, 1);
  assert.equal(env.lastMetric().rt, "rt-wait");

  env.advanceSec(240);
  await sz.__szInjectAirQuality({}, DEFAULT_SETTINGS, { qWeather: { latitude: STATION_A_LAT_WGS, longitude: STATION_A_LON_WGS } }, FULL_REQ_CTX);
  assert.equal(nowCalls, 2);
});

test("presentHour failure logs WARN, falls back cleanly, and enters 180s rt-backoff", async () => {
  const h10 = sz.__szParseTs("2026-12-16 10:00:00");
  let failNow = true;
  let nowCalls = 0;
  const env = makeMockEnv(h10 + 20 * 60, async (url) => {
    if (url === sz.__SZ_LIST_URL) return makeHourListResponse(h10 - 3600);
    if (url === sz.__SZ_NOW_URL) {
      nowCalls++;
      if (failNow) throw new Error("timeout 4500ms");
      return { ok: true, statusCode: 200, body: JSON.stringify({ data: { updateTime: "2026-12-16 10:00:00", pm25: "19" } }) };
    }
    if (url === sz.__SZ_TREND_URL) return makeTrendResponse(h10 - 3600, "19");
    throw new Error(url);
  });

  const out1 = await sz.__szInjectAirQuality({}, DEFAULT_SETTINGS, { qWeather: { latitude: STATION_A_LAT_WGS, longitude: STATION_A_LON_WGS } }, FULL_REQ_CTX);
  assert.ok(out1);
  assert.equal(nowCalls, 1);
  assert.ok(env.logs.warn.some((w) => w.includes("presentHour failed")));
  assert.equal(env.lastMetric().rt, "hl-fallback");

  env.advanceSec(60);
  const out2 = await sz.__szInjectAirQuality({}, DEFAULT_SETTINGS, { qWeather: { latitude: STATION_A_LAT_WGS, longitude: STATION_A_LON_WGS } }, FULL_REQ_CTX);
  assert.ok(out2);
  assert.equal(nowCalls, 1);
  assert.equal(env.lastMetric().rt, "rt-backoff");

  failNow = false;
  env.advanceSec(130);
  const out3 = await sz.__szInjectAirQuality({}, DEFAULT_SETTINGS, { qWeather: { latitude: STATION_A_LAT_WGS, longitude: STATION_A_LON_WGS } }, FULL_REQ_CTX);
  assert.ok(out3);
  assert.equal(nowCalls, 2);
  assert.equal(env.lastMetric().rt, "rt-live");
});

test("Sanitizer fixes upstream WK3 Invalid float bug on unsupported locations", () => {
  const broken = {
    index: NaN,
    categoryIndex: undefined,
    pollutants: [
      { pollutantType: "PM2_5", amount: "12.5", units: "MICROGRAMS_PER_CUBIC_METER" },
      { pollutantType: "OZONE", amount: NaN, units: "PARTS_PER_BILLION" },
      { pollutantType: "NO2", amount: "", units: "PARTS_PER_BILLION" },
    ],
    metadata: {
      latitude: "22.5431",
      longitude: "",
      providerName: "ColorfulClouds",
      temporarilyUnavailable: true,
    },
  };
  const fixed = sz.__szSanitizeAirQuality(broken, { colorfulClouds: { latitude: 22.5431, longitude: 114.0579 } });
  assert.equal(fixed.metadata.latitude, 22.5431);
  assert.equal(fixed.metadata.longitude, 114.0579);
  assert.equal("index" in fixed, false);
  assert.equal(fixed.pollutants.length, 1);
  assert.equal(fixed.pollutants[0].amount, 12.5);
});

test("Deeplink injector injects sessionStorage script and strips Content-Length", () => {
  const url = new URL("https://ep.meeb.sz.gov.cn:8443/ishenzhenair/PointDetail?pointCode=TEST_ST_01&pointName=%E7%A4%BA%E4%BE%8B&pointype=streetStation");
  const resp = { headers: { "Content-Length": "42", "Content-Type": "text/html" }, body: '<html><body><div id="root"></div></body></html>' };
  const out = sz.__szInjectDeepLinkHtml(url, resp);
  assert.ok(out);
  assert.ok(out.body.includes("sessionStorage.setItem"));
  assert.equal("Content-Length" in out.headers, false);
});

test("Partial trend failure does not block presentHour and triggers 600s hist-backoff", async () => {
  const h10 = sz.__szParseTs("2026-12-16 10:00:00");
  let trendCalls = 0;
  const env = makeMockEnv(h10 + 25 * 60, async (url, body, ctl) => {
    if (url === sz.__SZ_LIST_URL) return makeHourListResponse(h10 - 3600);
    if (url === sz.__SZ_NOW_URL) {
      ctl.advanceMs(2200);
      return { ok: true, statusCode: 200, body: JSON.stringify({ data: { updateTime: "2026-12-16 10:00:00", pm25: "21" } }) };
    }
    if (url === sz.__SZ_TREND_URL) {
      trendCalls++;
      if (["o3", "no2", "so2"].includes(body.aqiType)) {
        throw new Error("timeout 3200ms");
      }
      return makeTrendResponse(h10, body.aqiType === "co" ? "0.4" : "8.0");
    }
    throw new Error(url);
  });

  const out1 = await sz.__szInjectAirQuality({}, DEFAULT_SETTINGS, { qWeather: { latitude: STATION_A_LAT_WGS, longitude: STATION_A_LON_WGS } }, FULL_REQ_CTX);
  assert.ok(out1);
  assert.equal(trendCalls, 6);
  assert.equal(env.lastMetric().rt, "rt-live");
  assert.equal(env.lastMetric().hist, "hist-partial");
  assert.equal(env.lastMetric().histOk, 3);
  assert.ok(env.logs.warn.some((w) => w.includes("trend partial (3/6)")));

  env.advanceSec(120);
  const hStore = JSON.parse(env.store.get(sz.__SZ_HIST_KEY));
  hStore.TEST_ST_01.m = {};
  env.store.set(sz.__SZ_HIST_KEY, JSON.stringify(hStore));
  await sz.__szInjectAirQuality({}, DEFAULT_SETTINGS, { qWeather: { latitude: STATION_A_LAT_WGS, longitude: STATION_A_LON_WGS } }, FULL_REQ_CTX);
  assert.equal(trendCalls, 6);
  assert.equal(env.lastMetric().hist, "hist-backoff");
});

test("analyze_logs.py parses SZ_METRIC telemetry and daily summaries accurately", () => {
  const tmpDir = fs.mkdtempSync("/tmp/sz-log-test-");
  const today = new Date();
  const ymd = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
  const sampleLog = [
    `10:01:00.100000 [AAAA1111] 📊 [SZ_METRIC] {"v":"sz.6","api":"v3","mode":"full","app":"WeatherWidget","rt":"rt-cur","hist":"hist-hit","st":"TEST_ST_01","name":"示例街道站A","km":1.25,"aqi":58,"pri":"PM2_5","cmp":"SAME","ts":"10:00","ageMin":1,"ms":2,"dirMs":0,"rtMs":0,"histMs":0,"hlMs":0,"histOk":0,"err":""}`,
    `10:01:00.120000 [AAAA1111] 🕛 0.18 秒`,
    `10:01:00.125000 [AAAA1111] [Script Completed]`,
    `10:02:00.100000 [BBBB2222] 📊 [SZ_METRIC] {"v":"sz.6","api":"v3","mode":"aq-only","app":"Maps","rt":"hl-live","hist":"hist-skip-maps","st":"TEST_ST_02","name":"示例国控站B","km":0.95,"aqi":45,"pri":"PM2_5","cmp":"UNKNOWN","ts":"09:00","ageMin":62,"ms":275,"dirMs":0,"rtMs":0,"histMs":0,"hlMs":270,"histOk":0,"err":""}`,
    `10:02:00.400000 [BBBB2222] 🕛 0.31 秒`,
    `10:02:00.405000 [BBBB2222] [Script Completed]`,
  ].join("\n");
  fs.writeFileSync(path.join(tmpDir, `🌤 深圳WeatherKit.api.v3.weather.response-${ymd}.log`), sampleLog);
  const outJson = path.join(tmpDir, "report.json");
  const pyBin = ["/opt/homebrew/bin/python3", "/usr/bin/python3"].find((p) => fs.existsSync(p)) || "python3";
  execFileSync(pyBin, [path.join(REPO_ROOT, "scripts", "analyze_logs.py"), "--log-dir", tmpDir, "--days", "1", "--json", outJson]);
  const rep = JSON.parse(fs.readFileSync(outJson, "utf-8"));
  assert.equal(rep.telemetry.total, 2);
  assert.equal(rep.telemetry.zero_network_hit_rate, 50.0);
  assert.equal(rep.telemetry.modes.full, 1);
  assert.equal(rep.telemetry.modes["aq-only"], 1);
  assert.equal(rep.telemetry.latency_ms.hourList.p50, 270);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("P0-1, P0-2 & sz.10-12: Stale primary promotes neighbor to first-class presentHour, keeps 1h expireTime synced with currentWeather, and recovers cleanly", async () => {
  const h10 = sz.__szParseTs("2026-12-16 10:00:00");
  const nearLat = STATION_A_LAT_WGS + 0.02;
  const nearLon = STATION_A_LON_WGS + 0.02;
  const [aLat, aLon] = sz.__szWgs2Gcj(STATION_A_LAT_WGS, STATION_A_LON_WGS);
  const [nLat, nLon] = sz.__szWgs2Gcj(nearLat, nearLon);

  let primaryRecovered = false;
  const nowStations = [];
  const trendStations = [];

  const env = makeMockEnv(h10 + 40 * 60, async (url, body) => {
    if (url === sz.__SZ_LIST_URL) {
      return {
        ok: true,
        statusCode: 200,
        body: JSON.stringify({
          data: [
            { pointCode: "TEST_PRIM", county: "光明区", pointName: "主站停更", latitude: aLat, longitude: aLon, hierarchy: "4", updateTime: null, pm25: null },
            { pointCode: "TEST_NBR", county: "光明区", pointName: "邻近正常站", latitude: nLat, longitude: nLon, hierarchy: "4", updateTime: fmtBjTime(h10 - 2 * 3600), pm25: "45", pm10: "70", o3: "40", no2: "25", so2: "5", co: "0.7" },
          ],
        }),
      };
    }
    if (url === sz.__SZ_NOW_URL) {
      nowStations.push(body.pointCode);
      if (body.pointCode === "TEST_PRIM") {
        if (!primaryRecovered) {
          return {
            ok: true,
            statusCode: 200,
            body: JSON.stringify({ data: { updateTime: fmtBjTime(h10 - 2 * 3600), pm25: "15" } }),
          };
        }
        return {
          ok: true,
          statusCode: 200,
          body: JSON.stringify({ data: { updateTime: fmtBjTime(h10 + 2 * 3600), pm25: "12", pm10: "20", o3: "30", no2: "15", so2: "5", co: "0.6" } }),
        };
      }
      if (body.pointCode === "TEST_NBR") {
        return {
          ok: true,
          statusCode: 200,
          body: JSON.stringify({ data: { updateTime: fmtBjTime(h10), pm25: "48", pm10: "72", o3: "42", no2: "24", so2: "5", co: "0.7" } }),
        };
      }
    }
    if (url === sz.__SZ_TREND_URL) {
      trendStations.push(body.pointCode);
      const vals = { pm25: "8.0", pm10: "15", o3: "30", no2: "10", so2: "4", co: "0.4" };
      return makeTrendResponse(h10 + 2 * 3600, vals[body.aqiType] || "5");
    }
    throw new Error(`unexpected ${url}`);
  });

  // 1st call (10:40): primary >2.5h stale -> falls back to 2h40m hourList neighbor, expireTime stays 3600s synced with currentWeather, backfills neighbor trend
  const out1 = await sz.__szInjectAirQuality({}, DEFAULT_SETTINGS, { qWeather: { latitude: STATION_A_LAT_WGS, longitude: STATION_A_LON_WGS } }, FULL_REQ_CTX);
  assert.ok(out1);
  assert.match(out1.metadata.providerName, /邻近正常站 \(08:00/);
  assert.equal(out1.previousDayComparison, "MUCH_WORSE");
  assert.equal(out1.metadata.expireTime - out1.metadata.readTime, 3600);
  assert.deepEqual(nowStations, ["TEST_PRIM"]);
  assert.ok(trendStations.includes("TEST_NBR"));

  // 2nd call (10:45, inside 25m cooldown): promotes TEST_NBR to first-class presentHour -> gets fresh 10:00 + expireTime=3600s + hist-hit!
  const trendBefore2 = trendStations.length;
  env.advanceSec(300);
  const out2 = await sz.__szInjectAirQuality({}, DEFAULT_SETTINGS, { qWeather: { latitude: STATION_A_LAT_WGS, longitude: STATION_A_LON_WGS } }, FULL_REQ_CTX);
  assert.ok(out2);
  assert.match(out2.metadata.providerName, /邻近正常站 \(10:00/);
  assert.equal(out2.previousDayComparison, "MUCH_WORSE");
  assert.equal(out2.metadata.expireTime - out2.metadata.readTime, 3600);
  assert.deepEqual(nowStations, ["TEST_PRIM", "TEST_NBR"]);
  assert.equal(trendStations.length, trendBefore2);
  assert.equal(env.lastMetric().rt, "rt-live");
  assert.equal(env.lastMetric().hist, "hist-hit");
  assert.equal(env.lastMetric().err, "rt:promoted-from-stale");

  // 3rd call (10:47, inside 25m cooldown): hits TEST_NBR rt-cur with 0 network calls!
  env.advanceSec(120);
  const out3 = await sz.__szInjectAirQuality({}, DEFAULT_SETTINGS, { qWeather: { latitude: STATION_A_LAT_WGS, longitude: STATION_A_LON_WGS } }, FULL_REQ_CTX);
  assert.ok(out3);
  assert.match(out3.metadata.providerName, /邻近正常站 \(10:00/);
  assert.deepEqual(nowStations, ["TEST_PRIM", "TEST_NBR"]);
  assert.equal(env.lastMetric().rt, "rt-cur");
  assert.equal(env.lastMetric().rtMs, 0);

  // 4th call (11:12, cooldown expired, primary STILL dead): probes TEST_PRIM once, re-arms cooldown, serves cached TEST_NBR rt-neighbor-fallback (10:00, not 08:00 hourList!)
  env.setClockSec(h10 + 72 * 60);
  const out4 = await sz.__szInjectAirQuality({}, DEFAULT_SETTINGS, { qWeather: { latitude: STATION_A_LAT_WGS, longitude: STATION_A_LON_WGS } }, FULL_REQ_CTX);
  assert.ok(out4);
  assert.match(out4.metadata.providerName, /邻近正常站 \(10:00/);
  assert.equal(env.lastMetric().rt, "rt-neighbor-fallback");
  assert.equal(out4.metadata.expireTime - out4.metadata.readTime, 3600);

  // 5th call (12:25, cooldown expired, primary RECOVERED): automatically switches back to TEST_PRIM with fresh 12:00!
  primaryRecovered = true;
  env.setClockSec(h10 + 2 * 3600 + 25 * 60);
  const out5 = await sz.__szInjectAirQuality({}, DEFAULT_SETTINGS, { qWeather: { latitude: STATION_A_LAT_WGS, longitude: STATION_A_LON_WGS } }, FULL_REQ_CTX);
  assert.ok(out5);
  assert.match(out5.metadata.providerName, /主站停更 \(12:00/);
  assert.equal(env.lastMetric().rt, "rt-live");
  assert.equal(out5.metadata.expireTime - out5.metadata.readTime, 3600);
});

test("sz.11: Timeout on expired/empty primary enters 180s backoff, promotes neighbor cleanly, then escalates to 25m stale cooldown", async () => {
  const h21 = sz.__szParseTs("2026-12-23 21:00:00");
  const nearLat = STATION_A_LAT_WGS + 0.02;
  const nearLon = STATION_A_LON_WGS + 0.02;
  const [aLat, aLon] = sz.__szWgs2Gcj(STATION_A_LAT_WGS, STATION_A_LON_WGS);
  const [nLat, nLon] = sz.__szWgs2Gcj(nearLat, nearLon);

  let primMode = "timeout"; // "timeout" | "stale200"
  const nowStations = [];

  const env = makeMockEnv(h21 + 12 * 60, async (url, body) => {
    if (url === sz.__SZ_LIST_URL) {
      return {
        ok: true,
        statusCode: 200,
        body: JSON.stringify({
          data: [
            { pointCode: "TEST_PRIM", county: "光明区", pointName: "凤凰子站", latitude: aLat, longitude: aLon, hierarchy: "4", updateTime: null, pm25: null },
            { pointCode: "TEST_NBR", county: "光明区", pointName: "光明街道", latitude: nLat, longitude: nLon, hierarchy: "4", updateTime: fmtBjTime(h21 - 2 * 3600), pm25: "40", pm10: "60", o3: "40", no2: "20", so2: "5", co: "0.6" },
          ],
        }),
      };
    }
    if (url === sz.__SZ_NOW_URL) {
      nowStations.push(body.pointCode);
      if (body.pointCode === "TEST_PRIM") {
        if (primMode === "timeout") throw new Error("timeout 4500ms");
        return { ok: true, statusCode: 200, body: JSON.stringify({ data: { updateTime: "2026-12-23 04:00:00", pm25: "25" } }) };
      }
      if (body.pointCode === "TEST_NBR") {
        return { ok: true, statusCode: 200, body: JSON.stringify({ data: { updateTime: fmtBjTime(h21 - 3600), pm25: "38", pm10: "55", o3: "42", no2: "22", so2: "5", co: "0.7" } }) };
      }
    }
    if (url === sz.__SZ_TREND_URL) return makeTrendResponse(h21, "20");
    throw new Error(`unexpected ${url}`);
  });

  // Pre-seed expired 04:00 RT entry for TEST_PRIM + valid 20:00 RT entry for TEST_NBR (exact 21:12 real-world state!)
  env.store.set(sz.__SZ_RT_KEY, JSON.stringify({
    TEST_PRIM: { f: h21 - 17 * 3600, u: h21 - 17 * 3600, e: 0, s: 0, ts: sz.__szParseTs("2026-12-23 04:00:00"), v: [25, 40, 30, 15, 5, 0.5] },
    TEST_NBR: { f: h21 - 20 * 60, u: h21 - 20 * 60, e: 0, s: 0, ts: h21 - 3600, v: [38, 55, 42, 22, 5, 0.7] },
  }));

  // 21:12: TEST_PRIM times out -> persists e: 21:12 (not s), serves TEST_NBR rt-neighbor-fallback (20:00)
  const out1 = await sz.__szInjectAirQuality({}, DEFAULT_SETTINGS, { qWeather: { latitude: STATION_A_LAT_WGS, longitude: STATION_A_LON_WGS } }, FULL_REQ_CTX);
  assert.ok(out1);
  assert.match(out1.metadata.providerName, /光明街道 \(20:00/);
  assert.equal(env.lastMetric().rt, "rt-neighbor-fallback");
  assert.deepEqual(nowStations, ["TEST_PRIM"]);

  // 21:14 (120s later, < 180s backoff): MUST skip TEST_PRIM (0 timeouts!) and promote TEST_NBR via rt-grace (0ms!)
  env.advanceSec(120);
  const out2 = await sz.__szInjectAirQuality({}, DEFAULT_SETTINGS, { qWeather: { latitude: STATION_A_LAT_WGS, longitude: STATION_A_LON_WGS } }, FULL_REQ_CTX);
  assert.ok(out2);
  assert.match(out2.metadata.providerName, /光明街道 \(20:00/);
  assert.deepEqual(nowStations, ["TEST_PRIM"]); // zero re-probe of TEST_PRIM!
  assert.equal(env.lastMetric().rt, "rt-grace");
  assert.equal(env.lastMetric().rtMs, 0);
  assert.equal(env.lastMetric().err, "rt:promoted-from-backoff");

  // 21:15:30 (210s after 21:12, > 180s): backoff expired -> probes TEST_PRIM once -> server returns HTTP 200 stale (04:00) -> enters 25m stale cooldown!
  primMode = "stale200";
  env.advanceSec(90);
  const out3 = await sz.__szInjectAirQuality({}, DEFAULT_SETTINGS, { qWeather: { latitude: STATION_A_LAT_WGS, longitude: STATION_A_LON_WGS } }, FULL_REQ_CTX);
  assert.ok(out3);
  assert.match(out3.metadata.providerName, /光明街道 \(20:00/);
  assert.deepEqual(nowStations, ["TEST_PRIM", "TEST_PRIM"]);
  assert.equal(env.lastMetric().rt, "rt-neighbor-fallback");

  // 21:20 (4.5m later, > 180s but inside 25m stale cooldown): promotes TEST_NBR with rt:promoted-from-stale!
  env.setClockSec(h21 + 20 * 60);
  const out4 = await sz.__szInjectAirQuality({}, DEFAULT_SETTINGS, { qWeather: { latitude: STATION_A_LAT_WGS, longitude: STATION_A_LON_WGS } }, FULL_REQ_CTX);
  assert.ok(out4);
  assert.match(out4.metadata.providerName, /光明街道/);
  assert.deepEqual(nowStations, ["TEST_PRIM", "TEST_PRIM", "TEST_NBR"]);
  assert.equal(env.lastMetric().err, "rt:promoted-from-stale");
});

test("sz.11: Total outage persists 180s backoff even on iRingo fallback and preserves monotonic stale cooldown", async () => {
  const h21 = sz.__szParseTs("2026-12-23 21:00:00");
  const [aLat, aLon] = sz.__szWgs2Gcj(STATION_A_LAT_WGS, STATION_A_LON_WGS);
  let nowCalls = 0;

  const env = makeMockEnv(h21 + 25 * 60, async (url) => {
    if (url === sz.__SZ_LIST_URL) throw new Error("timeout 1500ms");
    if (url === sz.__SZ_NOW_URL) {
      nowCalls++;
      throw new Error("timeout 4500ms");
    }
    if (url === sz.__SZ_TREND_URL) throw new Error("timeout 3200ms");
    throw new Error(`unexpected ${url}`);
  });

  // Pre-seed directory with only 1 station (no healthy neighbor)
  env.store.set(sz.__SZ_DIR_KEY, JSON.stringify({
    f: h21,
    r: [["TEST_SOLO", "光明区", "孤立站", aLat, aLon, 0]],
  }));

  // 1st call: total outage -> returns null (fallback to iRingo), BUT MUST persist e: now to RT store!
  const out1 = await sz.__szInjectAirQuality({}, DEFAULT_SETTINGS, { qWeather: { latitude: STATION_A_LAT_WGS, longitude: STATION_A_LON_WGS } }, FULL_REQ_CTX);
  assert.equal(out1, null);
  assert.equal(nowCalls, 1);
  const rtAfter1 = JSON.parse(env.store.get(sz.__SZ_RT_KEY));
  assert.equal(rtAfter1.TEST_SOLO.e, h21 + 25 * 60);

  // 2nd call 60s later: MUST NOT re-hammer presentHour (err-backoff skips it cleanly!)
  env.advanceSec(60);
  const out2 = await sz.__szInjectAirQuality({}, DEFAULT_SETTINGS, { qWeather: { latitude: STATION_A_LAT_WGS, longitude: STATION_A_LON_WGS } }, FULL_REQ_CTX);
  assert.equal(out2, null);
  assert.equal(nowCalls, 1);
  assert.equal(env.lastMetric().hist, "hist-skip-cooling");
  assert.match(env.lastMetric().err, /rt:err-backoff/);

  // 3rd call: simulate concurrent request writing confirmed stale `s` while this request times out -> MUST preserve `s`!
  const concurrentStaleTs = h21 + 25 * 60 + 210;
  const env2 = makeMockEnv(concurrentStaleTs, async (url) => {
    if (url === sz.__SZ_LIST_URL) throw new Error("timeout 1500ms");
    if (url === sz.__SZ_NOW_URL) {
      // Simulate another concurrent session writing confirmed stale cooldown while we are in-flight
      env2.store.set(sz.__SZ_RT_KEY, JSON.stringify({ TEST_SOLO: { f: 0, u: concurrentStaleTs, e: concurrentStaleTs, s: concurrentStaleTs } }));
      throw new Error("timeout 4500ms");
    }
    if (url === sz.__SZ_TREND_URL) throw new Error("timeout 3200ms");
    throw new Error(`unexpected ${url}`);
  });
  env2.store.set(sz.__SZ_DIR_KEY, JSON.stringify({ f: h21, r: [["TEST_SOLO", "光明区", "孤立站", aLat, aLon, 0]] }));
  await sz.__szInjectAirQuality({}, DEFAULT_SETTINGS, { qWeather: { latitude: STATION_A_LAT_WGS, longitude: STATION_A_LON_WGS } }, FULL_REQ_CTX);
  const rtAfterConcurrent = JSON.parse(env2.store.get(sz.__SZ_RT_KEY));
  assert.equal(rtAfterConcurrent.TEST_SOLO.s, concurrentStaleTs);
});

test("Built Surge bundles in dist/ pass Node syntax check", () => {
  for (const name of ["response.bundle.js", "request.bundle.js"]) {
    execFileSync(process.execPath, ["--check", path.join(REPO_ROOT, "dist", name)]);
  }
});

test("Built dist/response.bundle.js executes end-to-end in Surge v3 JSON runtime without minified-name regressions", async () => {
  const bundleCode = fs.readFileSync(path.join(REPO_ROOT, "dist", "response.bundle.js"), "utf-8");
  const nowSec = Math.floor(Date.now() / 1000);
  const curHour = 3600 * Math.floor(nowSec / 3600);
  const store = new Map();
  const logs = [];
  let donePayload = null;

  const [aLat, aLon] = sz.__szWgs2Gcj(STATION_A_LAT_WGS, STATION_A_LON_WGS);
  const donePromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("bundle $done timeout")), 5000);
    const sandbox = {
      console: {
        log: (...a) => logs.push(a.join(" ")),
        info: (...a) => logs.push(a.join(" ")),
        warn: (...a) => logs.push(a.join(" ")),
        error: (...a) => logs.push(a.join(" ")),
        debug: (...a) => logs.push(a.join(" ")),
      },
      URL,
      URLSearchParams,
      TextEncoder,
      TextDecoder,
      Uint8Array,
      ArrayBuffer,
      DataView,
      Map,
      Set,
      Promise,
      Date,
      Math,
      JSON,
      Number,
      String,
      Object,
      Array,
      RegExp,
      Error,
      TypeError,
      RangeError,
      setTimeout,
      clearTimeout,
      encodeURIComponent,
      decodeURIComponent,
      $environment: { "surge-version": "6.0.0" },
      $script: { startTime: Date.now() / 1000 },
      $argument: 'Shenzhen.Enabled="true"&Shenzhen.Timeout="4500"&Shenzhen.MetricsLog="true"&DataSets="airQuality"&Storage="Argument"&LogLevel="WARN"',
      $persistentStore: {
        read: (k) => (store.has(k) ? store.get(k) : null),
        write: (v, k) => { store.set(k, v); return true; },
      },
      $request: {
        url: `https://weatherkit.apple.com/api/v3/weather/zh-Hans-CN/${STATION_A_LAT_WGS}/${STATION_A_LON_WGS}?dataSets=airQuality&country=CN`,
        headers: { "User-Agent": "WeatherKit_Maps_iOS_Version 27.3" },
      },
      $response: {
        status: 200,
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({ airQuality: { metadata: { temporarilyUnavailable: true } } }),
      },
      $httpClient: {
        post: (req, cb) => {
          if (req.url === sz.__SZ_LIST_URL) {
            cb(null, { status: 200, headers: {} }, JSON.stringify({
              data: [{
                pointCode: "SMOKE_01",
                county: "福田区",
                pointName: "冒烟测试站",
                latitude: aLat,
                longitude: aLon,
                hierarchy: "1",
                updateTime: fmtBjTime(curHour),
                pm25: "21",
                pm10: "33",
                o3: "40",
                no2: "22",
                so2: "8",
                co: "0.8",
              }],
            }));
            return;
          }
          cb(new Error(`unexpected POST ${req.url}`));
        },
        get: (req, cb) => cb(new Error(`unexpected GET ${req.url}`)),
      },
      $done: (res) => {
        clearTimeout(timer);
        donePayload = res;
        resolve(res);
      },
    };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(bundleCode, sandbox, { filename: "dist/response.bundle.js" });
  });

  await donePromise;
  assert.ok(donePayload && typeof donePayload.body === "string");
  const parsed = JSON.parse(donePayload.body);
  assert.ok(parsed.airQuality, "airQuality missing from v3 JSON output");
  assert.equal(parsed.airQuality.categoryIndex, 2);
  assert.match(parsed.airQuality.metadata.providerName, /冒烟测试站.*US EPA 2024/);
  assert.equal(parsed.airQuality.metadata.temporarilyUnavailable, false);
  assert.equal(parsed.airQuality.metadata.expireTime - parsed.airQuality.metadata.readTime, 3600);
  const metricLine = logs.find((l) => l.includes("[SZ_METRIC]"));
  assert.ok(metricLine, `expected SZ_METRIC log, got: ${logs.join("\n")}`);
  const m = JSON.parse(metricLine.slice(metricLine.indexOf("{")));
  assert.equal(m.v, sz.__SZ_VERSION);
  assert.equal(m.name, "冒烟测试站");
  assert.equal(m.rt, "hl-cur");
});
