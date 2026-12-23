/*
 * Shenzhen MEEB Direct Air Quality (US EPA 2024) Module for iRingo WeatherKit
 * Version: 4.0.0-beta5-sz.11
 *
 * Designed to be both:
 *   1. Embedded directly into iRingo WeatherKit response.bundle.js via patch_weatherkit.py
 *   2. Imported directly by Node.js unit/integration tests (tests/test_shenzhen_aqi.mjs)
 */

const __SZ_VERSION = "sz.11";
const __SZ_LIST_URL = "https://ep.meeb.sz.gov.cn:8443/api2/pspair/airQuality/point/monitor/hourList/street";
const __SZ_NOW_URL = "https://ep.meeb.sz.gov.cn:8443/api2/pspair/airQuality/point/monitor/presentHour/street";
const __SZ_TREND_URL = "https://ep.meeb.sz.gov.cn:8443/api2/pspair/airQuality/point/monitor/trend/street";

const __SZ_DIR_KEY = "SZ_MEEB_DIR_V1";
const __SZ_RT_KEY = "SZ_MEEB_RT_V1";
const __SZ_HIST_KEY = "SZ_MEEB_HIST_V1";
const __SZ_HL_KEY = "SZ_MEEB_HL_V1";

const __SZ_MAX_LRU = 24;
const __SZ_GRACE_MIN = 17;
const __SZ_DIR_TTL_S = 86400;      // 24h station directory cache
const __SZ_HL_TTL_S = 600;         // 10m city-wide hourList snapshot cache
const __SZ_HL_FALLBACK_TTL_S = 900;// 15m snapshot acceptable for fallback
const __SZ_RT_WAIT_S = 300;           // 5m probe debounce
const __SZ_RT_BACKOFF_S = 180;        // 3m error backoff (up from 90s)
const __SZ_RT_STALE_COOLDOWN_S = 1500;// 25m cooldown when primary station is confirmed stale/offline
const __SZ_HIST_BACKOFF_S = 600;      // 10m trend error backoff (up from 300s)
const __SZ_RT_MAX_STALE_S = 9000;     // 2.5h (150m) hard staleness cutoff for primary presentHour
const __SZ_HL_MAX_STALE_S = 10800;    // 3h (180m) staleness cutoff for hourList fallback
const __SZ_EXPIRE_ALIGN_MIN = 20;     // Align Apple Weather refresh to :20 past the hour (after MEEB :17-:19 publish)
const __SZ_EXPIRE_FRESH_MIN_S = 1800; // >=30m floor when serving current-hour data (max 80m, aligned to next :20)
const __SZ_EXPIRE_LAG_MIN_S = 900;    // >=15m floor when serving previous-hour/lagging data (max 20m, aligned to cur :20)
const __SZ_MAPS_RT_FRESH_S = 5400;    // 1.5h rt freshness acceptable for Maps probes
const __SZ_HIST_WINDOW_S = 187200;    // 52h rolling history window

const __SZ_METRICS = ["pm25", "pm10", "o3", "no2", "so2", "co"];
const __SZ_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";
const __SZ_BP = {
  pm25: [[0, 9, 0, 50], [9.1, 35.4, 51, 100], [35.5, 55.4, 101, 150], [55.5, 125.4, 151, 200], [125.5, 225.4, 201, 300], [225.5, 325.4, 301, 500]],
  pm10: [[0, 54, 0, 50], [55, 154, 51, 100], [155, 254, 101, 150], [255, 354, 151, 200], [355, 424, 201, 300], [425, 604, 301, 500]],
  o3_8: [[0, 0.054, 0, 50], [0.055, 0.07, 51, 100], [0.071, 0.085, 101, 150], [0.086, 0.105, 151, 200], [0.106, 0.2, 201, 300]],
  o3_1: [[0.125, 0.164, 101, 150], [0.165, 0.204, 151, 200], [0.205, 0.404, 201, 300], [0.405, 0.604, 301, 500]],
  co: [[0, 4.4, 0, 50], [4.5, 9.4, 51, 100], [9.5, 12.4, 101, 150], [12.5, 15.4, 151, 200], [15.5, 30.4, 201, 300], [30.5, 50.4, 301, 500]],
  so2: [[0, 35, 0, 50], [36, 75, 51, 100], [76, 185, 101, 150], [186, 304, 151, 200], [305, 604, 201, 300], [605, 1004, 301, 500]],
  no2: [[0, 53, 0, 50], [54, 100, 51, 100], [101, 360, 101, 150], [361, 649, 151, 200], [650, 1249, 201, 300], [1250, 2049, 301, 500]],
};

let __szRtOverride = null;

function __szSetRuntime(rt) {
  __szRtOverride = rt || null;
}

function __szNowMs() {
  return __szRtOverride?.nowMs ? __szRtOverride.nowMs() : Date.now();
}

function __szLog() {
  if (__szRtOverride?.logger) return __szRtOverride.logger;
  if (typeof e !== "undefined" && e) return e;
  return console;
}

function __szFetch(req) {
  if (__szRtOverride?.fetch) return __szRtOverride.fetch(req);
  return n(req);
}

function __szReadStore(k) {
  try {
    if (__szRtOverride?.readStore) return __szRtOverride.readStore(k);
    let v = null;
    if (globalThis.$persistentStore?.read) v = globalThis.$persistentStore.read(k);
    else if (typeof r !== "undefined" && typeof r?.getItem === "function") v = r.getItem(k);
    return v ? (typeof v === "string" ? JSON.parse(v) : v) : null;
  } catch {
    return null;
  }
}

function __szWriteStore(k, o) {
  try {
    if (__szRtOverride?.writeStore) {
      __szRtOverride.writeStore(k, o);
      return;
    }
    const s = JSON.stringify(o);
    if (globalThis.$persistentStore?.write) globalThis.$persistentStore.write(s, k);
    else if (typeof r !== "undefined" && typeof r?.setItem === "function") r.setItem(k, s);
  } catch {}
}

function __szNum(v) {
  if (v == null || typeof v === "boolean") return null;
  const s = String(v).trim();
  if (!s || s === "-" || s === "--" || s === "—" || s === "无" || s.toLowerCase() === "null") return null;
  const x = Number(s);
  return Number.isFinite(x) && x >= 0 ? x : null;
}

function __szParseTs(s) {
  if (!s) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(String(s).trim());
  return m ? Math.floor(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4] - 8, +m[5], +m[6]) / 1e3) : null;
}

function __szFmtHHMM(ts) {
  const d = new Date((ts + 28800) * 1e3);
  return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
}

function __szWgs2Gcj(lat, lon) {
  const pi = Math.PI;
  const a = 6378245;
  const ee = 0.006693421622965943;
  const x = lon - 105;
  const y = lat - 35;
  let dLat = -100 + 2 * x + 3 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x))
    + (20 * Math.sin(6 * x * pi) + 20 * Math.sin(2 * x * pi)) * 2 / 3
    + (20 * Math.sin(y * pi) + 40 * Math.sin(y / 3 * pi)) * 2 / 3
    + (160 * Math.sin(y / 12 * pi) + 320 * Math.sin(y * pi / 30)) * 2 / 3;
  let dLon = 300 + x + 2 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x))
    + (20 * Math.sin(6 * x * pi) + 20 * Math.sin(2 * x * pi)) * 2 / 3
    + (20 * Math.sin(x * pi) + 40 * Math.sin(x / 3 * pi)) * 2 / 3
    + (150 * Math.sin(x / 12 * pi) + 300 * Math.sin(x / 30 * pi)) * 2 / 3;
  const rad = lat / 180 * pi;
  let magic = Math.sin(rad);
  magic = 1 - ee * magic * magic;
  const sq = Math.sqrt(magic);
  return [
    lat + 180 * dLat / (a * (1 - ee) / (magic * sq) * pi),
    lon + 180 * dLon / (a / sq * Math.cos(rad) * pi),
  ];
}

function __szDistKm(a1, o1, a2, o2) {
  const rad = Math.PI / 180;
  const p1 = a1 * rad;
  const p2 = a2 * rad;
  const dp = (a2 - a1) * rad;
  const dl = (o2 - o1) * rad;
  const h = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}

function __szTrunc(v, d) {
  const f = 10 ** d;
  return Math.floor(v * f + 1e-9) / f;
}

function __szLin(c, bp, ext) {
  if (c < 0) return null;
  for (const [lo, hi, il, ih] of bp) {
    if (c >= lo && c <= hi) return Math.floor((ih - il) / (hi - lo) * (c - lo) + il + 0.5);
  }
  if (ext && c > bp[bp.length - 1][1]) {
    const [lo, hi, il, ih] = bp[bp.length - 1];
    return Math.floor((ih - il) / (hi - lo) * (c - lo) + il + 0.5);
  }
  return null;
}

function __szCat(v) {
  return v == null ? null : v <= 50 ? 1 : v <= 100 ? 2 : v <= 150 ? 3 : v <= 200 ? 4 : v <= 300 ? 5 : 6;
}

function __szCmpCat(t, y) {
  if (!t || !y) return "UNKNOWN";
  const d = t - y;
  return d === 0 ? "SAME" : d === 1 ? "WORSE" : d >= 2 ? "MUCH_WORSE" : d === -1 ? "BETTER" : "MUCH_BETTER";
}

function __szCalcEpa(pm25, pm10, o3, no2, so2, co) {
  const V = 24.45;
  const sub = {};
  if (pm25 != null) sub.PM2_5 = __szLin(__szTrunc(pm25, 1), __SZ_BP.pm25, true);
  if (pm10 != null) sub.PM10 = __szLin(__szTrunc(pm10, 0), __SZ_BP.pm10, true);
  if (o3 != null) {
    const c = __szTrunc(o3 * V / 48 / 1e3, 3);
    const cs = [];
    if (c <= 0.2) {
      const v = __szLin(c, __SZ_BP.o3_8, false);
      if (v != null) cs.push(v);
    }
    if (c >= 0.125) {
      const v = __szLin(c, __SZ_BP.o3_1, true);
      if (v != null) cs.push(v);
    }
    if (cs.length) sub.OZONE = Math.max(...cs);
  }
  if (no2 != null) sub.NO2 = __szLin(__szTrunc(no2 * V / 46.0055, 0), __SZ_BP.no2, true);
  if (so2 != null) sub.SO2 = __szLin(__szTrunc(so2 * V / 64.066, 0), __SZ_BP.so2, true);
  if (co != null) sub.CO = __szLin(__szTrunc(co * V / 28.01, 1), __SZ_BP.co, true);

  let best = null;
  let pri = "NOT_AVAILABLE";
  for (const k of ["PM2_5", "PM10", "OZONE", "NO2", "SO2", "CO"]) {
    if (sub[k] != null && (best === null || sub[k] > best)) {
      best = sub[k];
      pri = k;
    }
  }
  if (best === null) return null;

  const cat = __szCat(best);
  const pol = [];
  if (pm25 != null) pol.push({ pollutantType: "PM2_5", amount: Math.round(10 * pm25) / 10, units: "MICROGRAMS_PER_CUBIC_METER" });
  if (pm10 != null) pol.push({ pollutantType: "PM10", amount: Math.round(10 * pm10) / 10, units: "MICROGRAMS_PER_CUBIC_METER" });
  if (o3 != null) pol.push({ pollutantType: "OZONE", amount: Math.round(10 * o3 * V / 48) / 10, units: "PARTS_PER_BILLION" });
  if (no2 != null) pol.push({ pollutantType: "NO2", amount: Math.round(10 * no2 * V / 46.0055) / 10, units: "PARTS_PER_BILLION" });
  if (so2 != null) pol.push({ pollutantType: "SO2", amount: Math.round(10 * so2 * V / 64.066) / 10, units: "PARTS_PER_BILLION" });
  if (co != null) pol.push({ pollutantType: "CO", amount: Math.round(10 * co * 1e3 * V / 28.01) / 10, units: "PARTS_PER_BILLION" });
  return { index: best, categoryIndex: cat, primaryPollutant: pri, pollutants: pol };
}

function __szPost(url, bodyObj, timeoutMs) {
  let timer = null;
  const reqPromise = Promise.resolve().then(() => __szFetch({
    url,
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json", "User-Agent": __SZ_UA },
    body: JSON.stringify(bodyObj),
    timeout: Math.max(1, Math.ceil(timeoutMs / 1e3)),
  }));
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timeout ${timeoutMs}ms`)), timeoutMs);
  });
  return Promise.race([reqPromise, timeoutPromise]).then((res) => {
    if (timer) clearTimeout(timer);
    if (!res?.ok && res?.statusCode !== 200 && res?.status !== 200) {
      throw new Error(`HTTP ${res?.statusCode ?? res?.status ?? "unknown"}`);
    }
    return JSON.parse(res.body || "{}");
  }, (err) => {
    if (timer) clearTimeout(timer);
    throw err;
  });
}

function __szExtractRow(x) {
  const ts = __szParseTs(x?.updateTime);
  if (!ts) return null;
  const v = [__szNum(x.pm25), __szNum(x.pm10), __szNum(x.o3), __szNum(x.no2), __szNum(x.so2), __szNum(x.co)];
  return v.every((val) => val === null) ? null : { ts, v };
}

function __szIsValidRow(row, now, maxStaleS = __SZ_RT_MAX_STALE_S) {
  return !!(row && row.ts && Array.isArray(row.v) && now - row.ts <= maxStaleS && row.ts - now <= 3600);
}

function __szCalcExpireTime(now, curHour, dataTs) {
  const alignS = __SZ_EXPIRE_ALIGN_MIN * 60;
  if (dataTs >= curHour) {
    return Math.max(now + __SZ_EXPIRE_FRESH_MIN_S, curHour + 3600 + alignS);
  }
  return Math.max(now + __SZ_EXPIRE_LAG_MIN_S, curHour + alignS);
}

function __szPruneLRU(obj, maxN) {
  const ks = Object.keys(obj);
  if (ks.length > maxN) {
    ks.sort((a, b) => (obj[b]?.u || obj[b]?.f || 0) - (obj[a]?.u || obj[a]?.f || 0));
    for (let i = maxN; i < ks.length; i++) delete obj[ks[i]];
  }
  return obj;
}

function __szEncodeSnap(snap) {
  const d = {};
  for (const k of Object.keys(snap)) {
    const row = snap[k];
    if (row && row.ts && Array.isArray(row.v)) d[k] = [row.ts, ...row.v];
  }
  return d;
}

function __szDecodeSnapRow(arr) {
  if (!Array.isArray(arr) || arr.length < 7) return null;
  const ts = Number(arr[0]);
  if (!Number.isFinite(ts) || ts <= 0) return null;
  return { ts, v: arr.slice(1, 7) };
}

function __szSaveHourListCaches(now, res) {
  if (res?.dir?.length) __szWriteStore(__SZ_DIR_KEY, { f: now, r: res.dir });
  if (res?.snap && Object.keys(res.snap).length) {
    __szWriteStore(__SZ_HL_KEY, { f: now, d: __szEncodeSnap(res.snap) });
  }
}

async function __szFetchHourList(timeoutMs) {
  const j = await __szPost(
    __SZ_LIST_URL,
    { latitude: 22.5431, longitude: 114.0579, orderFactor: "index", orderType: 0, isTopFive: 0 },
    timeoutMs,
  );
  const arr = Array.isArray(j?.data) ? j.data : [];
  if (!arr.length) throw new Error("empty hourList");
  const dir = [];
  const snap = {};
  for (const x of arr) {
    const code = String(x?.pointCode || "").trim();
    const slat = Number(x?.latitude);
    const slon = Number(x?.longitude);
    if (!code || !Number.isFinite(slat) || !Number.isFinite(slon)) continue;
    const gk = String(x?.hierarchy || "").trim() === "0" ? 1 : 0;
    dir.push([code, String(x.county || "").trim(), String(x.pointName || "").trim(), Math.round(1e5 * slat) / 1e5, Math.round(1e5 * slon) / 1e5, gk]);
    const row = __szExtractRow(x);
    if (row) snap[code] = row;
  }
  if (!dir.length) throw new Error("empty dir");
  return { dir, snap };
}

async function __szGetDir(now, timeoutMs) {
  const c = __szReadStore(__SZ_DIR_KEY);
  if (c && Array.isArray(c.r) && c.r.length && now - (c.f || 0) < __SZ_DIR_TTL_S) {
    return { dir: c.r, snap: null, dirMs: 0 };
  }
  const t0 = __szNowMs();
  try {
    const res = await __szFetchHourList(Math.min(timeoutMs, 2500));
    __szSaveHourListCaches(now, res);
    return { ...res, dirMs: Math.max(0, Math.round(__szNowMs() - t0)) };
  } catch (err) {
    if (c && Array.isArray(c.r) && c.r.length) {
      return { dir: c.r, snap: null, dirMs: Math.max(0, Math.round(__szNowMs() - t0)), dirErr: String(err?.message || err) };
    }
    throw err;
  }
}

function __szLookupHist(m, baseTs) {
  for (const t of [baseTs - 86400, baseTs - 82800, baseTs - 90000]) {
    const v = m[String(t)];
    if (v >= 1 && v <= 6) return v;
  }
  return null;
}

function __szMergeTrendRes(res, minTs, m) {
  const byTs = {};
  let okCount = 0;
  res.forEach((rItem, idx) => {
    if (rItem.status !== "fulfilled") return;
    const d = rItem.value?.data;
    const xs = d?.x;
    const ys = d?.y;
    if (!Array.isArray(xs) || !Array.isArray(ys) || xs.length !== ys.length) return;
    okCount++;
    for (let j = xs.length - 1; j >= 0; j--) {
      const ts = __szParseTs(xs[j]);
      if (!ts) continue;
      if (ts < minTs) break;
      const val = __szNum(ys[j]);
      if (val === null) continue;
      (byTs[ts] || (byTs[ts] = [null, null, null, null, null, null]))[idx] = val;
    }
  });
  if (okCount > 0) {
    for (const k of Object.keys(byTs)) {
      const a = byTs[k];
      const c = __szCalcEpa(a[0], a[1], a[2], a[3], a[4], a[5]);
      if (c) m[k] = c.categoryIndex;
    }
  }
  return okCount;
}

function __szParseReqMeta(reqCtx) {
  const ctx = reqCtx || globalThis.__szReqCtx || null;
  const rawUrl = ctx?.url || (typeof $request !== "undefined" ? $request?.url : "") || "";
  const ua = ctx?.ua || (typeof $request !== "undefined" ? ($request?.headers?.["User-Agent"] || $request?.headers?.["user-agent"]) : "") || "";
  let api = ctx?.api || "";
  let dataSets = [];
  if (rawUrl) {
    try {
      const u = new URL(rawUrl);
      if (!api) {
        const parts = u.pathname.split("/").filter(Boolean);
        api = parts[1] || "";
      }
      const ds = u.searchParams.get("dataSets") || "";
      if (ds) dataSets = ds.split(",").map((s) => s.trim()).filter(Boolean);
    } catch {}
  }
  const appMatch = /WeatherKit_([^_]+)/.exec(ua);
  const app = appMatch ? appMatch[1] : (ua.includes("Maps") ? "Maps" : "");
  const isAqOnly = (dataSets.length === 1 && dataSets[0] === "airQuality") || app === "Maps";
  return { api: api || "unk", app: app || "unk", mode: isAqOnly ? "aq-only" : "full", isAqOnly };
}

function __szEmitMetric(settings, payload) {
  const enabled = settings?.Shenzhen?.MetricsLog;
  if (enabled === false || String(enabled).toLowerCase() === "false") return;
  const lg = __szLog();
  const line = `📊 [SZ_METRIC] ${JSON.stringify(payload)}`;
  if (typeof lg.log === "function") lg.log(line);
  else if (typeof lg.info === "function") lg.info(line);
}

function __szFiniteNum(v) {
  if (v === null || v === undefined || v === "" || typeof v === "boolean") return null;
  const x = Number(v);
  return Number.isFinite(x) ? x : null;
}

function __szSanitizeAirQuality(aq, providers) {
  if (!aq || typeof aq !== "object") return aq;
  if (aq.metadata && typeof aq.metadata === "object") {
    const md = { ...aq.metadata };
    for (const [k, fallbackKeys] of [
      ["latitude", ["qWeather", "colorfulClouds", "waqi"]],
      ["longitude", ["qWeather", "colorfulClouds", "waqi"]],
    ]) {
      if (k in md) {
        const num = __szFiniteNum(md[k]);
        if (num !== null) {
          md[k] = num;
        } else {
          let fb = null;
          for (const p of fallbackKeys) {
            const cand = __szFiniteNum(providers?.[p]?.[k]);
            if (cand !== null) {
              fb = cand;
              break;
            }
          }
          if (fb !== null) md[k] = fb;
          else delete md[k];
        }
      }
    }
    aq = { ...aq, metadata: md };
  }
  if (Array.isArray(aq.pollutants)) {
    aq = {
      ...aq,
      pollutants: aq.pollutants
        .map((p) => {
          if (!p || typeof p !== "object") return null;
          const amt = __szFiniteNum(p.amount);
          return amt !== null ? { ...p, amount: amt } : null;
        })
        .filter(Boolean),
    };
  }
  if ("index" in aq) {
    const idx = __szFiniteNum(aq.index);
    if (idx === null || idx < 0) delete aq.index;
    else aq = { ...aq, index: Math.round(idx) };
  }
  if ("categoryIndex" in aq) {
    const cat = __szFiniteNum(aq.categoryIndex);
    if (cat === null || cat < 0) delete aq.categoryIndex;
    else aq = { ...aq, categoryIndex: Math.round(cat) };
  }
  return aq;
}

function __szInjectDeepLinkHtml(urlObj, resp) {
  if (urlObj?.hostname === "ep.meeb.sz.gov.cn" && urlObj?.pathname === "/ishenzhenair/PointDetail" && typeof resp?.body === "string") {
    const sc = '<script>!function(){try{var p=new URLSearchParams(location.search),c=p.get("pointCode");if(c){sessionStorage.setItem("pointCode",c);sessionStorage.setItem("pointype",p.get("pointype")||"streetStation");var n=p.get("pointName"),d=p.get("county");n&&sessionStorage.setItem("pointName",n);d&&sessionStorage.setItem("county",d)}}catch(e){}}()</script>';
    if (resp.body.includes("<body>")) resp.body = resp.body.replace("<body>", "<body>" + sc);
    else if (resp.body.includes('<div id="root">')) resp.body = resp.body.replace('<div id="root">', sc + '<div id="root">');
    if (resp.headers) {
      delete resp.headers["Content-Length"];
      delete resp.headers["content-length"];
    }
    return resp;
  }
  return null;
}

async function __szInjectAirQuality(t, i, a, reqCtx) {
  const lg = __szLog();
  const startMs = __szNowMs();
  const reqMeta = __szParseReqMeta(reqCtx);
  const metric = {
    v: __SZ_VERSION,
    api: reqMeta.api,
    mode: reqMeta.mode,
    app: reqMeta.app,
    rt: "",
    hist: "",
    st: "",
    name: "",
    km: 0,
    aqi: null,
    pri: "",
    cmp: "",
    ts: "",
    ageMin: null,
    expMin: null,
    ms: 0,
    dirMs: 0,
    rtMs: 0,
    histMs: 0,
    hlMs: 0,
    histOk: 0,
    err: "",
  };

  try {
    if (
      i?.Shenzhen?.Enabled === false || String(i?.Shenzhen?.Enabled).toLowerCase() === "false"
    ) {
      return null;
    }

    const o = Number(a?.qWeather?.latitude ?? a?.colorfulClouds?.latitude ?? a?.waqi?.latitude);
    const rLon = Number(a?.qWeather?.longitude ?? a?.colorfulClouds?.longitude ?? a?.waqi?.longitude);
    if (!Number.isFinite(o) || !Number.isFinite(rLon)) return null;

    // Fast coarse bounding box for Shenzhen + Shenshan (< 0.01ms for outside coordinates)
    const inMain = o >= 22.43 && o <= 22.87 && rLon >= 113.73 && rLon <= 114.63;
    const inSS = o >= 22.72 && o <= 23.03 && rLon >= 114.92 && rLon <= 115.23;
    if (!inMain && !inSS) return null;

    const timeoutMs = Math.max(1500, Math.min(6000, Number(i?.Shenzhen?.Timeout) || 4500));
    const now = Math.floor(__szNowMs() / 1e3);
    const curHour = 3600 * Math.floor(now / 3600);
    const minOfHour = Math.floor((now - curHour) / 60);

    const dirRes = await __szGetDir(now, timeoutMs);
    metric.dirMs = dirRes.dirMs || 0;
    if (dirRes.dirErr) {
      metric.err = `dir:${dirRes.dirErr}`;
      lg.warn("ShenzhenAQI", `dir refresh failed (using cached dir): ${dirRes.dirErr}`);
    }

    const [gLat, gLon] = __szWgs2Gcj(o, rLon);
    const ranked = dirRes.dir.map((s) => [__szDistKm(gLat, gLon, s[3], s[4]), s]).sort((x, y) => x[0] - y[0]);
    if (!ranked.length || ranked[0][0] > 7.5) {
      lg.info("ShenzhenAQI", `Outside station range (${ranked[0]?.[0]?.toFixed(2)}km), fallback`);
      return null;
    }

    const rtAllInit = __szReadStore(__SZ_RT_KEY) || {};
    const histAllInit = __szReadStore(__SZ_HIST_KEY) || {};
    const hlCacheInit = __szReadStore(__SZ_HL_KEY);

    // Promote first healthy nearby station not in cooling (25m confirmed-stale cooldown OR 3m
    // timeout backoff without valid RT cache) so a neighbor gets the exact same first-class
    // presentHour + rt-cur + parallel trend pipeline without repeatedly hitting a dead/slow primary.
    const isStaleCooling = (stCode) => {
      const ent = rtAllInit[stCode];
      return !!(ent && typeof ent === "object" && ent.s && now - ent.s < __SZ_RT_STALE_COOLDOWN_S);
    };
    const isErrCoolingNoCache = (stCode) => {
      const ent = rtAllInit[stCode];
      return !!(
        ent && typeof ent === "object" && ent.e && now - ent.e < __SZ_RT_BACKOFF_S
        && !__szIsValidRow(ent, now, __SZ_RT_MAX_STALE_S)
      );
    };
    const isStationCooling = (stCode) => isStaleCooling(stCode) || isErrCoolingNoCache(stCode);
    let activeIdx = 0;
    let promotedReason = "";
    if (!reqMeta.isAqOnly) {
      for (let idx = 0; idx < ranked.length; idx++) {
        if (ranked[idx][0] > 10.5) break;
        if (!isStationCooling(ranked[idx][1][0])) {
          activeIdx = idx;
          if (idx > 0) {
            promotedReason = isStaleCooling(ranked[0][1][0]) ? "rt:promoted-from-stale" : "rt:promoted-from-backoff";
          }
          break;
        }
      }
    }

    const primDist = ranked[activeIdx][0];
    const primSt = ranked[activeIdx][1];
    const primCode = primSt[0];
    metric.st = primCode;
    metric.name = primSt[2] || primCode;
    metric.km = Math.round(primDist * 100) / 100;

    const rtEntry = rtAllInit[primCode] && typeof rtAllInit[primCode] === "object" ? rtAllInit[primCode] : null;
    const hlCacheAge = hlCacheInit && hlCacheInit.d ? now - (hlCacheInit.f || 0) : Infinity;
    const hlSnapFresh = dirRes.snap
      ? dirRes.snap
      : (hlCacheInit?.d && hlCacheAge < __SZ_HL_TTL_S ? hlCacheInit.d : null);

    const getHlRow = (code, snapObj) => {
      if (!snapObj) return null;
      const raw = snapObj[code];
      if (!raw) return null;
      return Array.isArray(raw) ? __szDecodeSnapRow(raw) : raw;
    };

    const primHlRow = getHlRow(primCode, hlSnapFresh);
    const validPrimHl = __szIsValidRow(primHlRow, now, __SZ_HL_MAX_STALE_S) ? primHlRow : null;

    let rtFresh = false;
    let rtSrc = "rt-live";
    let rtData = null;
    let rtPatch = null;
    let liveHlSnap = dirRes.snap;

    // 1. Check existing per-station rt cache & fresh city-wide hourList snapshot
    if (rtEntry && rtEntry.ts && Array.isArray(rtEntry.v) && __szIsValidRow(rtEntry, now, __SZ_RT_MAX_STALE_S)) {
      const age = now - (rtEntry.f || 0);
      const hasCur = rtEntry.ts >= curHour;
      const hasPrev = rtEntry.ts >= curHour - 3600;
      if (hasCur) {
        rtFresh = true;
        rtSrc = "rt-cur";
        rtData = { ts: rtEntry.ts, v: rtEntry.v };
      } else if (validPrimHl && validPrimHl.ts >= curHour) {
        rtFresh = true;
        rtSrc = "hl-cur";
        rtData = validPrimHl;
        rtPatch = { f: now, u: now, e: 0, s: 0, ts: validPrimHl.ts, v: validPrimHl.v };
      } else if (minOfHour < __SZ_GRACE_MIN && hasPrev) {
        rtFresh = true;
        rtSrc = "rt-grace";
        rtData = { ts: rtEntry.ts, v: rtEntry.v };
      } else if (reqMeta.isAqOnly && now - rtEntry.ts <= __SZ_MAPS_RT_FRESH_S) {
        rtFresh = true;
        rtSrc = "rt-maps";
        rtData = { ts: rtEntry.ts, v: rtEntry.v };
      } else if (age < __SZ_RT_WAIT_S) {
        // Respect 5m probe debounce while data is still within 2.5h validity window
        rtFresh = true;
        rtSrc = "rt-wait";
        rtData = { ts: rtEntry.ts, v: rtEntry.v };
      } else if (rtEntry.e && now - rtEntry.e < __SZ_RT_BACKOFF_S) {
        rtFresh = true;
        rtSrc = "rt-backoff";
        rtData = { ts: rtEntry.ts, v: rtEntry.v };
      }
    } else if (validPrimHl && validPrimHl.ts >= curHour) {
      rtFresh = true;
      rtSrc = "hl-cur";
      rtData = validPrimHl;
      rtPatch = { f: now, u: now, e: 0, s: 0, ts: validPrimHl.ts, v: validPrimHl.v };
    }

    // 2. Apple Maps / AQ-only fast path: use ~280ms city-wide hourList instead of 3s presentHour + 6x trend
    if (!rtFresh && reqMeta.isAqOnly) {
      if (validPrimHl) {
        rtFresh = true;
        rtSrc = "hl-hit";
        rtData = validPrimHl;
      } else if (!hlSnapFresh) {
        const tHl = __szNowMs();
        try {
          const hlRes = await __szFetchHourList(Math.min(timeoutMs, 2000));
          metric.hlMs = Math.max(0, Math.round(__szNowMs() - tHl));
          __szSaveHourListCaches(now, hlRes);
          liveHlSnap = hlRes.snap;
          const row = hlRes.snap[primCode];
          if (__szIsValidRow(row, now, __SZ_HL_MAX_STALE_S)) {
            rtFresh = true;
            rtSrc = "hl-live";
            rtData = row;
            if (row.ts >= curHour) rtPatch = { f: now, u: now, e: 0, s: 0, ts: row.ts, v: row.v };
          }
        } catch (hlErr) {
          metric.hlMs = Math.max(0, Math.round(__szNowMs() - tHl));
          metric.err = `hl:${hlErr?.message || hlErr}`;
          lg.warn("ShenzhenAQI", `[aq-only] hourList failed (${metric.hlMs}ms): ${hlErr}`);
        }
      }
    }

    // Fallback only if every nearby station within 10.5km is simultaneously cooling
    const primStaleCooling = !rtFresh && !reqMeta.isAqOnly && isStaleCooling(primCode);
    const primErrCooling = !rtFresh && !reqMeta.isAqOnly && !primStaleCooling && isErrCoolingNoCache(primCode);
    const primCooling = primStaleCooling || primErrCooling;

    // 3. History / yesterday comparison check (never fire 6x slow trend on Maps aq-only probes or cooling station)
    const hEntryInit = histAllInit[primCode] && typeof histAllInit[primCode] === "object"
      ? histAllInit[primCode]
      : { u: now, e: 0, m: {} };
    const hMapInit = hEntryInit.m && typeof hEntryInit.m === "object" ? { ...hEntryInit.m } : {};
    const expectedBase = rtData ? rtData.ts : curHour;
    const hasHistReady = rtData
      ? __szLookupHist(hMapInit, rtData.ts) !== null
      : (__szLookupHist(hMapInit, curHour) !== null && __szLookupHist(hMapInit, curHour - 3600) !== null);
    const needHist = !reqMeta.isAqOnly && !primCooling && !hasHistReady && !(hEntryInit.e && now - hEntryInit.e < __SZ_HIST_BACKOFF_S);

    const jobs = [];
    if (!rtFresh && !reqMeta.isAqOnly && !primCooling) {
      const tRt = __szNowMs();
      jobs.push(
        __szPost(__SZ_NOW_URL, { pointCode: primCode }, timeoutMs).then(
          (j) => ({ k: "rt", ok: true, d: j?.data, ms: Math.max(0, Math.round(__szNowMs() - tRt)) }),
          (err) => ({ k: "rt", ok: false, err: String(err?.message || err), ms: Math.max(0, Math.round(__szNowMs() - tRt)) }),
        ),
      );
    }
    if (needHist) {
      // Decoupled bounded budget so slow trend/street (3-6s) never stretches latency past presentHour timeout
      const histTimeoutMs = rtFresh ? Math.min(2500, timeoutMs) : Math.min(3200, Math.max(1800, timeoutMs - 500));
      const tHist = __szNowMs();
      jobs.push(
        Promise.allSettled(__SZ_METRICS.map((m) => __szPost(__SZ_TREND_URL, { pointCode: primCode, timeType: "hour", aqiType: m }, histTimeoutMs)))
          .then((r) => ({ k: "hist", r, ms: Math.max(0, Math.round(__szNowMs() - tHist)) })),
      );
    }

    let histSrc = hasHistReady
      ? "hist-hit"
      : (reqMeta.isAqOnly ? "hist-skip-maps" : (needHist ? "hist-err" : (primCooling ? "hist-skip-cooling" : "hist-backoff")));
    let histErrFlag = hEntryInit.e || 0;
    const histNewMap = {};
    let primHistDirty = false;
    let rtFetchErr = "";
    let rtConfirmedStale = false;

    if (primStaleCooling) {
      metric.err = "rt:stale-cooldown";
    } else if (primErrCooling) {
      metric.err = "rt:err-backoff";
    }

    if (jobs.length) {
      const settled = await Promise.all(jobs);
      for (const it of settled) {
        if (it.k === "rt") {
          metric.rtMs = it.ms;
          if (it.ok) {
            const row = __szExtractRow(it.d);
            if (__szIsValidRow(row, now, __SZ_RT_MAX_STALE_S)) {
              rtData = row;
              rtSrc = "rt-live";
              rtPatch = { f: now, u: now, e: 0, s: 0, ts: row.ts, v: row.v };
            } else {
              rtFetchErr = "invalid/stale presentHour row";
              rtConfirmedStale = true;
            }
          } else {
            rtFetchErr = it.err || "presentHour failed";
          }
        } else if (it.k === "hist") {
          metric.histMs = it.ms;
          const okCount = __szMergeTrendRes(it.r, expectedBase - __SZ_HIST_WINDOW_S, histNewMap);
          metric.histOk = okCount;
          if (okCount === __SZ_METRICS.length) {
            histErrFlag = 0;
            histSrc = "hist-live";
          } else if (okCount > 0) {
            histErrFlag = now; // partial: still set backoff so we don't keep hammering missing metrics
            histSrc = "hist-partial";
            lg.warn("ShenzhenAQI", `trend partial (${okCount}/${__SZ_METRICS.length}) for ${primSt[2]} in ${it.ms}ms`);
          } else {
            histErrFlag = now;
            histSrc = "hist-err";
            lg.warn("ShenzhenAQI", `trend failed (0/${__SZ_METRICS.length}) for ${primSt[2]} in ${it.ms}ms`);
          }
          primHistDirty = true;
        }
      }

      if (!rtFresh && !rtData && !reqMeta.isAqOnly) {
        metric.err = rtFetchErr ? `rt:${rtFetchErr}` : "rt:empty";
        if (rtEntry && __szIsValidRow(rtEntry, now, __SZ_RT_MAX_STALE_S)) {
          rtData = { ts: rtEntry.ts, v: rtEntry.v };
          rtSrc = "rt-stale";
          rtPatch = { ...rtEntry, e: now, s: rtConfirmedStale ? now : (rtEntry.s || 0), u: now };
          lg.warn("ShenzhenAQI", `presentHour failed (${rtFetchErr}, ${metric.rtMs}ms) -> rt-stale ${primSt[2]} @${__szFmtHHMM(rtEntry.ts)}`);
        } else {
          rtPatch = { ...(rtEntry || {}), e: now, s: rtConfirmedStale ? now : (rtEntry?.s || 0), u: now };
          lg.warn("ShenzhenAQI", `presentHour failed (${rtFetchErr}, ${metric.rtMs}ms) -> trying hourList fallback for ${primSt[2]}`);
        }
      }
    }

    // 4. Fallback: first check if any non-cooling nearby station already has valid fresh rt cache,
    //    then fall back to cached or live city-wide hourList (guaranteed fast)
    let chosenSt = primSt;
    let chosenDist = primDist;
    let chosenData = rtData;

    if (!chosenData && !reqMeta.isAqOnly) {
      for (const [dist, st] of ranked) {
        if (dist > 10.5) break;
        if (st[0] === primCode || isStaleCooling(st[0])) continue;
        const candRt = rtAllInit[st[0]];
        if (candRt && __szIsValidRow(candRt, now, __SZ_RT_MAX_STALE_S)) {
          chosenSt = st;
          chosenDist = dist;
          chosenData = { ts: candRt.ts, v: candRt.v };
          rtSrc = "rt-neighbor-fallback";
          break;
        }
      }
    }

    if (!chosenData) {
      let fallbackSnap = liveHlSnap;
      let usedCachedSnap = false;
      if (!fallbackSnap && hlCacheInit?.d && hlCacheAge < __SZ_HL_FALLBACK_TTL_S) {
        fallbackSnap = hlCacheInit.d;
        usedCachedSnap = true;
      }
      if (!fallbackSnap) {
        const tHl = __szNowMs();
        try {
          const hlRes = await __szFetchHourList(1500);
          metric.hlMs += Math.max(0, Math.round(__szNowMs() - tHl));
          __szSaveHourListCaches(now, hlRes);
          fallbackSnap = hlRes.snap;
        } catch (fe) {
          metric.hlMs += Math.max(0, Math.round(__szNowMs() - tHl));
          metric.err = metric.err ? `${metric.err};hl:${fe?.message || fe}` : `hl:${fe?.message || fe}`;
          lg.warn("ShenzhenAQI", `hourList fallback failed (${metric.hlMs}ms): ${fe}`);
        }
      }
      if (fallbackSnap) {
        for (const [dist, st] of ranked) {
          if (dist > 10.5) break;
          const row = getHlRow(st[0], fallbackSnap);
          if (__szIsValidRow(row, now, __SZ_HL_MAX_STALE_S)) {
            chosenSt = st;
            chosenDist = dist;
            chosenData = row;
            rtSrc = reqMeta.isAqOnly
              ? (usedCachedSnap ? "hl-hit" : "hl-live")
              : (primStaleCooling
                ? (usedCachedSnap ? "hl-stale-skip" : "hl-stale-live")
                : (primErrCooling
                  ? (usedCachedSnap ? "hl-backoff-skip" : "hl-backoff-live")
                  : (usedCachedSnap ? "hl-cache-fallback" : "hl-fallback")));
            if (!reqMeta.isAqOnly && st[0] === primCode && (!rtPatch || !rtPatch.ts)) {
              rtPatch = { f: 0, u: now, e: now, s: rtConfirmedStale ? now : 0, ts: row.ts, v: row.v };
            }
            break;
          }
        }
      }
    }

    // Concurrent-safe merge write back to RT cache (persisted even if all fallbacks fail so backoff/cooldown always sticks)
    if (rtPatch) {
      const latestRt = __szReadStore(__SZ_RT_KEY) || {};
      const cur = latestRt[primCode];
      const allowWrite = rtPatch.e === 0
        ? (!cur || rtPatch.ts >= (cur.ts || 0))
        : (!cur || (cur.f || 0) <= (rtEntry?.f || 0));
      if (allowWrite) {
        const mergedPatch = rtPatch.e === 0
          ? rtPatch
          : { ...rtPatch, e: Math.max(rtPatch.e || 0, cur?.e || 0), s: Math.max(rtPatch.s || 0, cur?.s || 0) };
        latestRt[primCode] = mergedPatch;
        __szWriteStore(__SZ_RT_KEY, __szPruneLRU(latestRt, __SZ_MAX_LRU));
      }
    }

    if (!chosenData) {
      metric.rt = "fallback-iringo";
      metric.hist = histSrc;
      metric.ms = Math.max(0, Math.round(__szNowMs() - startMs));
      lg.warn("ShenzhenAQI", `No fresh valid station for ${primSt[2]} (${metric.err || "no data"}), fallback to iRingo`);
      __szEmitMetric(i, metric);
      return null;
    }

    const calc = __szCalcEpa(
      chosenData.v[0], chosenData.v[1], chosenData.v[2],
      chosenData.v[3], chosenData.v[4], chosenData.v[5],
    );
    if (!calc) {
      metric.rt = "fallback-iringo";
      metric.err = "invalid-epa-calc";
      metric.ms = Math.max(0, Math.round(__szNowMs() - startMs));
      lg.warn("ShenzhenAQI", "Invalid EPA calc, fallback to iRingo");
      __szEmitMetric(i, metric);
      return null;
    }

    const code = chosenSt[0];
    const county = chosenSt[1] || "深圳";
    const pname = chosenSt[2] || code;
    const isGk = !!chosenSt[5];
    const hhmm = __szFmtHHMM(chosenData.ts);

    // Resolve yesterday comparison for the actually chosen station (including fallback neighbor stations!)
    let chosenHistNewMap = {};
    let chosenHistErrFlag = 0;
    let chosenHistDirty = false;
    let combinedMap;

    if (code === primCode) {
      combinedMap = { ...hMapInit, ...histNewMap };
      chosenHistErrFlag = histErrFlag;
      chosenHistDirty = primHistDirty;
    } else {
      const fbEntry = histAllInit[code] && typeof histAllInit[code] === "object" ? histAllInit[code] : { u: now, e: 0, m: {} };
      const fbMapInit = fbEntry.m && typeof fbEntry.m === "object" ? { ...fbEntry.m } : {};
      chosenHistErrFlag = fbEntry.e || 0;
      const fbHasHist = __szLookupHist(fbMapInit, chosenData.ts) !== null;
      if (fbHasHist) {
        histSrc = "hist-hit";
      } else if (reqMeta.isAqOnly) {
        histSrc = "hist-skip-maps";
      } else if (fbEntry.e && now - fbEntry.e < __SZ_HIST_BACKOFF_S) {
        histSrc = "hist-backoff";
      } else {
        const elapsedMs = Math.max(0, Math.round(__szNowMs() - startMs));
        const fbHistBudget = Math.min(3000, Math.max(0, 6800 - elapsedMs));
        if (fbHistBudget >= 1200) {
          const tFbHist = __szNowMs();
          const fbRes = await Promise.allSettled(
            __SZ_METRICS.map((m) => __szPost(__SZ_TREND_URL, { pointCode: code, timeType: "hour", aqiType: m }, fbHistBudget)),
          );
          const fbMs = Math.max(0, Math.round(__szNowMs() - tFbHist));
          metric.histMs += fbMs;
          const okCount = __szMergeTrendRes(fbRes, chosenData.ts - __SZ_HIST_WINDOW_S, chosenHistNewMap);
          metric.histOk = okCount;
          if (okCount === __SZ_METRICS.length) {
            chosenHistErrFlag = 0;
            histSrc = "hist-live";
          } else if (okCount > 0) {
            chosenHistErrFlag = now;
            histSrc = "hist-partial";
            lg.warn("ShenzhenAQI", `fallback trend partial (${okCount}/${__SZ_METRICS.length}) for ${pname} in ${fbMs}ms`);
          } else {
            chosenHistErrFlag = now;
            histSrc = "hist-err";
            lg.warn("ShenzhenAQI", `fallback trend failed (0/${__SZ_METRICS.length}) for ${pname} in ${fbMs}ms`);
          }
          chosenHistDirty = true;
        } else {
          histSrc = "hist-budget-skip";
        }
      }
      combinedMap = { ...fbMapInit, ...chosenHistNewMap };
    }

    if (combinedMap[String(chosenData.ts)] !== calc.categoryIndex) {
      combinedMap[String(chosenData.ts)] = calc.categoryIndex;
      chosenHistDirty = true;
    }
    const yCat = __szLookupHist(combinedMap, chosenData.ts);
    if (yCat === null && (histSrc === "hist-live" || histSrc === "hist-partial")) histSrc = "hist-null";
    const prevCmp = __szCmpCat(calc.categoryIndex, yCat);

    if (chosenHistDirty || (primHistDirty && code !== primCode)) {
      const latestHist = __szReadStore(__SZ_HIST_KEY) || {};
      const cut = now - __SZ_HIST_WINDOW_S;
      if (primHistDirty && code !== primCode) {
        const prevPrim = latestHist[primCode] && typeof latestHist[primCode] === "object" ? latestHist[primCode] : { u: now, e: 0, m: {} };
        const mergedPrim = { ...(prevPrim.m && typeof prevPrim.m === "object" ? prevPrim.m : {}), ...histNewMap };
        latestHist[primCode] = { u: now, e: histErrFlag, m: mergedPrim };
      }
      if (chosenHistDirty) {
        const prevSt = latestHist[code] && typeof latestHist[code] === "object" ? latestHist[code] : { u: now, e: 0, m: {} };
        const mergedM = {
          ...(prevSt.m && typeof prevSt.m === "object" ? prevSt.m : {}),
          ...(code === primCode ? histNewMap : chosenHistNewMap),
        };
        mergedM[String(chosenData.ts)] = calc.categoryIndex;
        latestHist[code] = { u: now, e: chosenHistErrFlag, m: mergedM };
      }
      for (const k of Object.keys(latestHist)) {
        const m = latestHist[k]?.m;
        if (m) {
          for (const ts of Object.keys(m)) {
            if (Number(ts) < cut) delete m[ts];
          }
        }
      }
      __szWriteStore(__SZ_HIST_KEY, __szPruneLRU(latestHist, __SZ_MAX_LRU));
    }

    const b = t?.metadata || {};
    const lang = b.language || a?.qWeather?.weatherKitLanguage || "zh-CN";
    const ptype = isGk ? "nationalControl" : "streetStation";
    const detailUrl = `https://ep.meeb.sz.gov.cn:8443/ishenzhenair/PointDetail?pointCode=${encodeURIComponent(code)}&pointName=${encodeURIComponent(pname)}&county=${encodeURIComponent(county)}&pointype=${ptype}&v=2`;
    const expireTime = __szCalcExpireTime(now, curHour, chosenData.ts);
    const out = {
      ...t,
      categoryIndex: calc.categoryIndex,
      index: calc.index,
      isSignificant: calc.categoryIndex >= 3,
      pollutants: calc.pollutants,
      previousDayComparison: prevCmp,
      primaryPollutant: calc.primaryPollutant,
      scale: "EPA_NowCast",
      metadata: {
        ...b,
        attributionUrl: detailUrl,
        expireTime,
        language: lang,
        latitude: __szFiniteNum(b.latitude) ?? o,
        longitude: __szFiniteNum(b.longitude) ?? rLon,
        ...(b.providerLogo ? { providerLogo: b.providerLogo } : {}),
        providerName: `${county} · ${pname} (${hhmm} · US EPA 2024)`,
        readTime: now,
        reportedTime: chosenData.ts,
        temporarilyUnavailable: false,
        sourceType: "STATION",
      },
    };

    if (promotedReason && !metric.err) metric.err = promotedReason;

    metric.rt = rtSrc;
    metric.hist = histSrc;
    metric.st = code;
    metric.name = pname;
    metric.km = Math.round(chosenDist * 100) / 100;
    metric.aqi = out.index;
    metric.pri = out.primaryPollutant;
    metric.cmp = prevCmp;
    metric.ts = hhmm;
    metric.ageMin = Math.max(0, Math.round((now - chosenData.ts) / 60));
    metric.expMin = Math.max(0, Math.round((expireTime - now) / 60));
    metric.ms = Math.max(0, Math.round(__szNowMs() - startMs));

    lg.info("✅ ShenzhenAQI", `[${rtSrc}/${histSrc}] ${county}·${pname} (${chosenDist.toFixed(2)}km) AQI=${out.index} cmp=${prevCmp} primary=${out.primaryPollutant} @${hhmm}`);
    __szEmitMetric(i, metric);
    return out;
  } catch (err) {
    metric.rt = "error";
    metric.err = String(err?.message || err);
    metric.ms = Math.max(0, Math.round(__szNowMs() - startMs));
    lg.warn("ShenzhenAQI", `Fallback to iRingo: ${err}`);
    __szEmitMetric(i, metric);
    return null;
  }
}

/* __SZ_NODE_EXPORTS_START__ */
if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    __SZ_VERSION,
    __SZ_LIST_URL,
    __SZ_NOW_URL,
    __SZ_TREND_URL,
    __SZ_DIR_KEY,
    __SZ_RT_KEY,
    __SZ_HIST_KEY,
    __SZ_HL_KEY,
    __szSetRuntime,
    __szNum,
    __szParseTs,
    __szFmtHHMM,
    __szWgs2Gcj,
    __szDistKm,
    __szCalcEpa,
    __szCalcExpireTime,
    __szCmpCat,
    __szPruneLRU,
    __szParseReqMeta,
    __szSanitizeAirQuality,
    __szInjectDeepLinkHtml,
    __szInjectAirQuality,
  };
}
/* __SZ_NODE_EXPORTS_END__ */
