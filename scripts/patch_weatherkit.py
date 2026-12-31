#!/usr/bin/env python3
"""
从官方 iRingo WeatherKit (NSRingo/WeatherKit) 生成「深圳空气质量 · 官方直连版」Surge 脚本。

版本：v4.1.0-sz.1
用法：
  # 使用本地已缓存的纯净上游（默认 upstream/v4.1.0/）
  python3 scripts/patch_weatherkit.py

  # 指定上游路径
  python3 scripts/patch_weatherkit.py <upstream_response.bundle.js> <upstream_request.bundle.js>

  # 从 GitHub Release 拉取指定上游版本并合并补丁（例如未来发布 v4.2.0）
  python3 scripts/patch_weatherkit.py --fetch-upstream v4.1.0
"""

from __future__ import annotations

import argparse
from pathlib import Path
import re
import shutil
import subprocess
import sys
import urllib.request

REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_UPSTREAM_TAG = "v4.1.0"
UPSTREAM_BASE = REPO_ROOT / "upstream"
SHENZHEN_JS_PATH = REPO_ROOT / "src" / "shenzhen_aqi.js"
DIST_DIR = REPO_ROOT / "dist"
GITHUB_RELEASE_URL = "https://github.com/NSRingo/WeatherKit/releases/download/{tag}/{asset}"

FETCH_FN_PATTERN = re.compile(r"async function ([a-zA-Z_$][\w$]*)\(e,s=\{\}\)\{switch\(typeof e\)")
ENTRY_ANCHOR = "async function xi(t,s){const n=new URL(t.url);"
AQ_FN_ANCHOR = 'case"airQuality":d?.airQuality(),c.airQuality=await async function(t,i,s,n){'
AQ_RETURN_ANCHOR = "e.debug(`airQuality: ${JSON.stringify(t,null,2)}`),t}"

# Capture request context (api / dataSets / User-Agent) + handle /ishenzhenair/PointDetail deep link
SZ_ENTRY_HOOK = (
    'globalThis.__szReqCtx={url:t.url,ua:t.headers?.["User-Agent"]||t.headers?.["user-agent"]||"",'
    'api:n.pathname.split("/").filter(Boolean)[1]||""};'
    'const __szDl=__szInjectDeepLinkHtml(n,s);if(__szDl)return __szDl;'
)

# Guard against non-finite float / string numbers on non-Shenzhen fallback airQuality before WK3 FlatBuffer encoding
AQ_RETURN_FIX = "t=__szSanitizeAirQuality(t,n),e.debug(`airQuality: ${JSON.stringify(t,null,2)}`),t}"

# Defensive fixes still not covered in upstream v4.1.0 (ColorfulClouds minutely probability & precipitation sentence matching):
# Note: WK2 forecastNextHour undefined assignment and WK3 endTime=0 are natively fixed in v4.1.0 and intentionally removed.
WK3_PROB_ANCHOR = "e.result.minutely.probability=e.result.minutely.probability.map(t=>Math.round(100*t));"
WK3_PROB_FIX = (
    "const __szP=Array.isArray(e?.result?.minutely?.probability)?e.result.minutely.probability:[],"
    "__szFrac=__szP.some(t=>Number(t)>0&&Number(t)<1);"
    "e.result.minutely.probability=__szP.map(t=>Math.max(0,Math.min(100,Math.round(__szFrac?100*Number(t):Number(t)))));"
)

WK3_PTYPE_MAP_ANCHOR = 'PrecipitationType:{"晴朗":"CLEAR","雨夹雪":"SLEET",rain:"RAIN","雨":"RAIN",snow:"SNOW","雪":"SNOW","冰雹":"HAIL"}'
WK3_PTYPE_MAP_FIX = 'PrecipitationType:{"晴朗":"CLEAR","雨夹雪":"SLEET",rain:"RAIN","雨":"RAIN","降水":"RAIN",precipitation:"RAIN",snow:"SNOW","雪":"SNOW","冰雹":"HAIL"}'

WK3_PTYPE_FN_ANCHOR = 'static PrecipitationType(t){e.info("☑️ PrecipitationType",`sentence: ${t}`);const i=Object.entries(_i.#f.PrecipitationType).find(([e])=>t.includes(e))?.[1]??"CLEAR";return e.info(`✅ PrecipitationType: ${i}`),i}'
WK3_PTYPE_FN_FIX = 'static PrecipitationType(t){e.info("☑️ PrecipitationType",`sentence: ${t}`);const s=String(t??"").toLowerCase(),i=Object.entries(_i.#f.PrecipitationType).find(([e])=>s.includes(e.toLowerCase()))?.[1]??"CLEAR";return e.info(`✅ PrecipitationType: ${i}`),i}'

WK3_MINUTE_ANCHOR = 'static Minute(t=[],i="",s="mmph"){e.info("☑️ Minute");const n=_i.PrecipitationType(i);return t=t.map((t,e)=>{if(t.precipitationIntensity=Math.trunc(1e6*t.precipitationIntensity)/1e6,t.perceivedPrecipitationIntensity=_i.#y(t.precipitationIntensity,s),t.perceivedPrecipitationIntensity>2){switch(n){case"RAIN":t.condition="HEAVY_RAIN";break;case"SNOW":t.condition="HEAVY_SNOW";break;default:t.condition=n}t.summaryCondition=n,t.clear=!1}else if(t.perceivedPrecipitationIntensity>1){switch(n){case"RAIN":t.condition="RAIN";break;case"SNOW":t.condition="SNOW";break;default:t.condition=n}t.summaryCondition=n,t.clear=!1}else if(t.perceivedPrecipitationIntensity>.1){switch(n){case"RAIN":t.condition="DRIZZLE";break;case"SNOW":t.condition="FLURRIES";break;default:t.condition=n}t.summaryCondition=n,t.clear=!1}else if(t.perceivedPrecipitationIntensity>0){switch(n){case"RAIN":t.condition="POSSIBLE_DRIZZLE";break;case"SNOW":t.condition="POSSIBLE_FLURRIES";break;default:t.condition=`POSSIBLE_${n}`}t.summaryCondition=n,t.clear=!1}'
WK3_MINUTE_FIX = 'static Minute(t=[],i="",s="mmph"){e.info("☑️ Minute");const __szRaw=_i.PrecipitationType(i),n="CLEAR"===__szRaw?"RAIN":__szRaw;return t=t.map((t,e)=>{if(t.precipitationIntensity=Math.trunc(1e6*t.precipitationIntensity)/1e6,t.perceivedPrecipitationIntensity=_i.#y(t.precipitationIntensity,s),t.perceivedPrecipitationIntensity>2){switch(n){case"RAIN":t.condition="HEAVY_RAIN";break;case"SNOW":t.condition="HEAVY_SNOW";break;default:t.condition=n}t.summaryCondition=n,t.clear=!1}else if(t.perceivedPrecipitationIntensity>1){switch(n){case"RAIN":t.condition="RAIN";break;case"SNOW":t.condition="SNOW";break;default:t.condition=n}t.summaryCondition=n,t.clear=!1}else if(t.perceivedPrecipitationIntensity>.1){switch(n){case"RAIN":t.condition="DRIZZLE";break;case"SNOW":t.condition="FLURRIES";break;default:t.condition=n}t.summaryCondition=n,t.clear=!1}else if(t.perceivedPrecipitationIntensity>0){switch(n){case"RAIN":t.condition="POSSIBLE_DRIZZLE";break;case"SNOW":t.condition="POSSIBLE_FLURRIES";break;default:t.condition=`POSSIBLE_${n}`}t.summaryCondition=n,t.clear=!1}'


def load_shenzhen_helper_js() -> str:
    raw = SHENZHEN_JS_PATH.read_text(encoding="utf-8")
    stripped = re.sub(
        r"/\*\s*__SZ_NODE_EXPORTS_START__\s*\*/.*?/\*\s*__SZ_NODE_EXPORTS_END__\s*\*/",
        "",
        raw,
        flags=re.DOTALL,
    )
    return "\n" + stripped.strip() + "\n"


def fetch_upstream(tag: str) -> tuple[Path, Path]:
    dest_dir = UPSTREAM_BASE / tag
    dest_dir.mkdir(parents=True, exist_ok=True)
    resp_path = dest_dir / "response.bundle.js"
    req_path = dest_dir / "request.bundle.js"
    for asset, out_path in [("response.bundle.js", resp_path), ("request.bundle.js", req_path)]:
        url = GITHUB_RELEASE_URL.format(tag=tag, asset=asset)
        print(f"Downloading {url} -> {out_path}")
        req = urllib.request.Request(url, headers={"User-Agent": "Shenzhen-WeatherKit-Patcher/1.0"})
        with urllib.request.urlopen(req, timeout=30) as r:
            out_path.write_bytes(r.read())
        print(f"  Saved {out_path.stat().st_size} bytes")
    return resp_path, req_path


def verify_js_syntax(path: Path) -> None:
    node = shutil.which("node")
    if not node:
        print(f"Warning: node not found, skipping syntax check for {path.name}")
        return
    res = subprocess.run([node, "--check", str(path)], capture_output=True, text=True)
    if res.returncode != 0:
        raise RuntimeError(f"Syntax check failed for {path}:\n{res.stderr}")
    print(f"Syntax OK: {path.relative_to(REPO_ROOT)}")


def patch(upstream_response: Path, upstream_request: Path) -> None:
    raw = upstream_response.read_text(encoding="utf-8")
    fetch_matches = FETCH_FN_PATTERN.findall(raw)
    if len(fetch_matches) != 1:
        raise RuntimeError(f"Expected 1 upstream fetch helper match, found {len(fetch_matches)}: {fetch_matches}")
    upstream_fetch_fn = fetch_matches[0]
    print(f"  [OK]   FETCH_FN ({upstream_fetch_fn})")

    helper_js = f"\nconst __szUpstreamFetch={upstream_fetch_fn};\n" + load_shenzhen_helper_js()

    replacements = [
        ("ENTRY_ANCHOR", ENTRY_ANCHOR, helper_js + ENTRY_ANCHOR + SZ_ENTRY_HOOK, True),
        ("AQ_FN_ANCHOR", AQ_FN_ANCHOR, AQ_FN_ANCHOR + "const __sz=await __szInjectAirQuality(t,i,n);if(__sz)return __sz;", True),
        ("AQ_RETURN_ANCHOR", AQ_RETURN_ANCHOR, AQ_RETURN_FIX, True),
        ("WK3_PROB_ANCHOR", WK3_PROB_ANCHOR, WK3_PROB_FIX, False),
        ("WK3_PTYPE_MAP_ANCHOR", WK3_PTYPE_MAP_ANCHOR, WK3_PTYPE_MAP_FIX, False),
        ("WK3_PTYPE_FN_ANCHOR", WK3_PTYPE_FN_ANCHOR, WK3_PTYPE_FN_FIX, False),
        ("WK3_MINUTE_ANCHOR", WK3_MINUTE_ANCHOR, WK3_MINUTE_FIX, False),
    ]

    patched = raw
    for name, anchor, repl, required in replacements:
        cnt = patched.count(anchor)
        if cnt == 1:
            patched = patched.replace(anchor, repl, 1)
            print(f"  [OK]   {name}")
        elif cnt == 0 and not required:
            print(f"  [SKIP] {name} (not present; likely already fixed in newer upstream)")
        else:
            raise RuntimeError(f"Expected 1 occurrence of {name}, found {cnt}")

    DIST_DIR.mkdir(parents=True, exist_ok=True)
    out_resp = DIST_DIR / "response.bundle.js"
    out_req = DIST_DIR / "request.bundle.js"
    out_resp.write_text(patched, encoding="utf-8")
    shutil.copyfile(upstream_request, out_req)

    verify_js_syntax(out_resp)
    verify_js_syntax(out_req)
    print(f"Generated: {out_resp} ({len(patched)} bytes)")
    print(f"Copied:    {out_req} ({out_req.stat().st_size} bytes)")


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description="Patch upstream iRingo WeatherKit bundles with Shenzhen MEEB direct AQI.")
    parser.add_argument("--fetch-upstream", metavar="TAG", help="Download upstream release tag (e.g. v4.0.0-beta5) from GitHub before patching.")
    parser.add_argument("upstream_response", nargs="?", help="Path to upstream response.bundle.js")
    parser.add_argument("upstream_request", nargs="?", help="Path to upstream request.bundle.js")
    args = parser.parse_args(argv)

    if args.fetch_upstream:
        resp_path, req_path = fetch_upstream(args.fetch_upstream)
    elif args.upstream_response and args.upstream_request:
        resp_path = Path(args.upstream_response)
        req_path = Path(args.upstream_request)
    else:
        resp_path = UPSTREAM_BASE / DEFAULT_UPSTREAM_TAG / "response.bundle.js"
        req_path = UPSTREAM_BASE / DEFAULT_UPSTREAM_TAG / "request.bundle.js"
        if not resp_path.exists() or not req_path.exists():
            print(f"Default upstream bundles not found under {UPSTREAM_BASE / DEFAULT_UPSTREAM_TAG}.")
            print(f"Run: python3 scripts/patch_weatherkit.py --fetch-upstream {DEFAULT_UPSTREAM_TAG}")
            return 1

    patch(resp_path, req_path)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
