#!/usr/bin/env python3
"""
Surge 深圳空气质量 WeatherKit 插件日志与结构化指标分析工具

功能：
  - 自动扫描 ~/Library/Logs/Surge/Scripts/ 下最近 N 天的 🌤 深圳WeatherKit 脚本日志
  - 统计两类数据：
      1. 通用脚本指标：会话数、总耗时分位（p50/p90/p95/max）、[Script Timeout] 强杀次数、
         iRingo 上游编码告警（WK2 forecastNextHour / WK3 Invalid float / slot#12）
      2. sz.6+ 结构化指标（`📊 [SZ_METRIC] {...}`）：
         - 实时缓存来源分布（rt-cur / rt-grace / hl-cur / hl-hit / rt-wait / rt-backoff / rt-live / rt-stale / hl-fallback）
         - 历史对比来源分布（hist-hit / hist-live / hist-partial / hist-skip-maps / hist-backoff / hist-err）
         - 场景分流统计（full 天气卡片 vs aq-only 苹果地图）
         - 各阶段真实耗时分位（dirMs / rtMs / histMs / hlMs / 总 ms）
         - 数据新鲜度滞后（ageMin p50/p90/max）与异常汇总

用法：
  python3 surge/analyze_logs.py                         # 分析最近 7 天日志
  python3 surge/analyze_logs.py --days 3                # 分析最近 3 天
  python3 surge/analyze_logs.py --log-dir /path/to/logs # 指定日志目录
  python3 surge/analyze_logs.py --json report.json      # 导出 JSON 便于跨版本对比
"""

from __future__ import annotations

import argparse
from collections import Counter, defaultdict
from datetime import datetime, timedelta
import json
from pathlib import Path
import re
import sys
from typing import Any, Dict, List, Optional

DEFAULT_LOG_DIR = Path.home() / "Library" / "Logs" / "Surge" / "Scripts"
LINE_RE = re.compile(r"^(\d{2}:\d{2}:\d{2}\.\d+)\s+\[([0-9A-F]+)\]\s*(.*)$")
DUR_RE = re.compile(r"🕛\s*([\d.]+)\s*秒")
METRIC_RE = re.compile(r"\[SZ_METRIC\]\s*(\{.*\})\s*$")


def percentile(vals: List[float], p: float) -> float:
    if not vals:
        return 0.0
    s = sorted(vals)
    idx = min(len(s) - 1, max(0, int(len(s) * p)))
    return s[idx]


def load_sessions(path: Path) -> Dict[str, List[tuple[str, str]]]:
    sessions: Dict[str, List[tuple[str, str]]] = {}
    cur_sid: Optional[str] = None
    cur_ts = ""
    with path.open("r", encoding="utf-8", errors="replace") as f:
        for ln in f:
            s = ln.rstrip("\n")
            m = LINE_RE.match(s)
            if m:
                cur_ts, cur_sid, msg = m.group(1), m.group(2), m.group(3)
                sessions.setdefault(cur_sid, []).append((cur_ts, msg))
            elif cur_sid is not None:
                sessions[cur_sid].append((cur_ts, s))
    return sessions


def analyze_directory(log_dir: Path, days: int) -> Dict[str, Any]:
    cutoff_date = (datetime.now() - timedelta(days=max(0, days - 1))).strftime("%Y-%m-%d")
    daily_rows: List[Dict[str, Any]] = []
    metrics: List[Dict[str, Any]] = []
    warnings: Counter[str] = Counter()

    files = sorted(log_dir.glob("🌤 深圳WeatherKit.api.v*.weather.response-*.log"))
    for fp in files:
        m = re.search(r"\.api\.(v\d+)\.weather\.response-(\d{4}-\d{2}-\d{2})\.log$", fp.name)
        if not m:
            continue
        api_ver, day = m.group(1), m.group(2)
        if day < cutoff_date:
            continue

        sess = load_sessions(fp)
        durs: List[float] = []
        timeouts = 0
        sz_warns = 0
        wk2_nh_fail = 0
        wk3_aq_fail = 0
        slot12 = 0
        ge2 = 0
        ge34 = 0

        for _sid, entries in sess.items():
            txt = "\n".join(msg for _, msg in entries)
            dm = DUR_RE.search(txt)
            if dm:
                d = float(dm.group(1))
                durs.append(d)
                if d >= 2.0:
                    ge2 += 1
                if d >= 3.4:
                    ge34 += 1
            if "[Script Timeout]" in txt:
                timeouts += 1
            if "⚠️ ShenzhenAQI" in txt:
                sz_warns += 1
            if "forecastNextHour must be an object" in txt:
                wk2_nh_fail += 1
            if "Invalid WK3 float" in txt:
                wk3_aq_fail += 1
            if "未知=[slot#12]" in txt:
                slot12 += 1

            for _, msg in entries:
                mm = METRIC_RE.search(msg)
                if mm:
                    try:
                        rec = json.loads(mm.group(1))
                        rec["_day"] = day
                        metrics.append(rec)
                    except json.JSONDecodeError:
                        pass
                elif "⚠️ ShenzhenAQI" in msg or "presentHour failed" in msg or "hourList fallback failed" in msg or "trend failed" in msg or "trend partial" in msg:
                    warnings[msg.strip()[:120]] += 1

        daily_rows.append({
            "day": day,
            "api": api_ver,
            "sessions": len(sess),
            "p50_s": round(percentile(durs, 0.50), 3),
            "p90_s": round(percentile(durs, 0.90), 3),
            "p95_s": round(percentile(durs, 0.95), 3),
            "max_s": round(max(durs) if durs else 0.0, 3),
            "ge_2s": ge2,
            "ge_3_4s": ge34,
            "timeouts": timeouts,
            "sz_warns": sz_warns,
            "wk2_nexthour_fail": wk2_nh_fail,
            "wk3_aq_fail": wk3_aq_fail,
            "wk2_slot12": slot12,
        })

    # Aggregate structured SZ_METRIC telemetry
    rt_counts = Counter(m.get("rt", "") for m in metrics)
    hist_counts = Counter(m.get("hist", "") for m in metrics)
    mode_counts = Counter(m.get("mode", "") for m in metrics)
    app_counts = Counter(m.get("app", "") for m in metrics)
    station_counts = Counter(m.get("name", "") for m in metrics if m.get("name"))
    err_counts = Counter(m.get("err", "") for m in metrics if m.get("err"))

    def stage_stats(key: str, positive_only: bool = True) -> Dict[str, Any]:
        vals = [float(m[key]) for m in metrics if m.get(key) is not None and (not positive_only or float(m[key]) > 0)]
        return {
            "n": len(vals),
            "p50": round(percentile(vals, 0.50), 1),
            "p90": round(percentile(vals, 0.90), 1),
            "max": round(max(vals) if vals else 0.0, 1),
        }

    cache_hit_tags = {"rt-cur", "rt-grace", "hl-cur", "hl-hit", "hl-stale-skip", "hl-backoff-skip", "rt-maps", "rt-wait", "rt-backoff"}
    zero_net_hits = sum(c for k, c in rt_counts.items() if k in cache_hit_tags)
    total_m = len(metrics)

    return {
        "generated_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "log_dir": str(log_dir),
        "days": days,
        "daily": daily_rows,
        "telemetry": {
            "total": total_m,
            "zero_network_hit_rate": round(100.0 * zero_net_hits / total_m, 1) if total_m else 0.0,
            "rt_sources": dict(rt_counts.most_common()),
            "hist_sources": dict(hist_counts.most_common()),
            "modes": dict(mode_counts.most_common()),
            "apps": dict(app_counts.most_common(10)),
            "top_stations": dict(station_counts.most_common(10)),
            "errors": dict(err_counts.most_common(10)),
            "latency_ms": {
                "total": stage_stats("ms", positive_only=False),
                "dir": stage_stats("dirMs", positive_only=True),
                "presentHour": stage_stats("rtMs", positive_only=True),
                "trend": stage_stats("histMs", positive_only=True),
                "hourList": stage_stats("hlMs", positive_only=True),
            },
            "freshness_age_min": stage_stats("ageMin", positive_only=False),
        },
        "top_warnings": dict(warnings.most_common(15)),
    }


def print_report(rep: Dict[str, Any]) -> None:
    print(f"=== Surge 深圳 WeatherKit 日志报告（最近 {rep['days']} 天 | {rep['generated_at']}）===")
    print(f"日志目录: {rep['log_dir']}\n")

    print("1. 每日总览 (v2 / v3)")
    print(f"  {'日期':10s} {'API':3s} {'次数':>5s} {'p50':>6s} {'p90':>6s} {'p95':>6s} {'max':>6s} {'≥2s':>4s} {'≥3.4s':>5s} {'强杀':>4s} {'szWarn':>6s} {'WK2NH':>5s} {'WK3AQ':>5s}")
    for r in rep["daily"]:
        print(
            f"  {r['day']:10s} {r['api']:3s} {r['sessions']:5d} "
            f"{r['p50_s']:5.2f}s {r['p90_s']:5.2f}s {r['p95_s']:5.2f}s {r['max_s']:5.2f}s "
            f"{r['ge_2s']:4d} {r['ge_3_4s']:5d} {r['timeouts']:4d} {r['sz_warns']:6d} "
            f"{r['wk2_nexthour_fail']:5d} {r['wk3_aq_fail']:5d}"
        )

    tel = rep["telemetry"]
    print(f"\n2. 结构化指标统计 [SZ_METRIC] (共 {tel['total']} 条)")
    if tel["total"] == 0:
        print("  (当前日志尚未包含 sz.6+ 的 [SZ_METRIC] 记录；部署新版本后即可自动汇总)")
    else:
        print(f"  零网络缓存命中率: {tel['zero_network_hit_rate']}%")
        print(f"  模式分布: {tel['modes']}")
        print(f"  客户端分布: {tel['apps']}")
        print(f"  实时来源: {tel['rt_sources']}")
        print(f"  历史来源: {tel['hist_sources']}")
        print(f"  热门站点: {tel['top_stations']}")
        print("  各阶段耗时 (ms):")
        for stage, st in tel["latency_ms"].items():
            if st["n"] > 0 or stage == "total":
                print(f"    {stage:12s}: n={st['n']:4d} | p50={st['p50']:6.1f}ms p90={st['p90']:6.1f}ms max={st['max']:6.1f}ms")
        age = tel["freshness_age_min"]
        print(f"  数据新鲜度滞后 (ageMin): p50={age['p50']}m p90={age['p90']}m max={age['max']}m")
        if tel["errors"]:
            print(f"  错误统计: {tel['errors']}")

    if rep["top_warnings"]:
        print("\n3. ShenzhenAQI 告警汇总")
        for msg, cnt in rep["top_warnings"].items():
            print(f"  ({cnt}x) {msg}")


def main(argv: List[str]) -> int:
    parser = argparse.ArgumentParser(description="分析 Surge 深圳 WeatherKit 脚本日志与结构化指标")
    parser.add_argument("--log-dir", type=Path, default=DEFAULT_LOG_DIR, help="Surge Scripts 日志目录")
    parser.add_argument("--days", type=int, default=7, help="分析最近 N 天（默认 7）")
    parser.add_argument("--json", type=Path, help="将统计结果输出为 JSON 文件")
    args = parser.parse_args(argv)

    if not args.log_dir.exists():
        print(f"日志目录不存在: {args.log_dir}", file=sys.stderr)
        return 1

    rep = analyze_directory(args.log_dir, args.days)
    print_report(rep)
    if args.json:
        args.json.write_text(json.dumps(rep, ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"\n已写入 JSON 报告: {args.json}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
