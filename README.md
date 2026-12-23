# 深圳空气质量 · Apple WeatherKit Surge 模块 (US EPA 2024 直连版)

基于 [**iRingo / WeatherKit**](https://github.com/NSRingo/WeatherKit) (`v4.0.0-beta5`) 定制的 Surge 模块，同时兼容 **WeatherKit v2**（watchOS / 旧版系统）与 **WeatherKit v3**（iOS / iPadOS / macOS 26–27）。

在**深圳全市（含深汕特别合作区）**范围内，直接请求**深圳市生态环境局**官方站点实时接口，按 GPS（自动 WGS-84 → GCJ-02 纠偏）匹配最近的有效监测站，并严格按照 **US EPA 2024 标准（EPA-454/B-24-002）** 实时换算 6 项污染物分指数与综合 AQI 写入 Apple 天气与 Apple 地图。离开深圳范围后自动零开销回退至 iRingo 原版逻辑。

> **零本地后端依赖**：脚本在 Surge 端直连官方接口并自带四层本地缓存，外出 5G 环境独立可用。

---

## 一键安装（Surge）

在 Surge（macOS / iOS）的「模块」中点击「从 URL 安装模块」，填入以下地址：

```text
https://raw.githubusercontent.com/AganV/shenzhen-weatherkit-aqi/main/Shenzhen.WeatherKit.sgmodule
```

> **前提条件**：
> 1. 开启 Surge **MITM** 与 **Scripting**，并安装信任 Surge CA 证书。
> 2. 如已启用原版 ` iRingo: 🌤 WeatherKit` 模块，请先关闭原版模块避免脚本冲突。
> 3. 建议在规则中确保 `ep.meeb.sz.gov.cn` 走 `DIRECT`（国内政府域名直连速度最快）。

---

## 核心特性

1. **深圳全市 80 站官方直连 + US EPA 2024 标准**
   - 覆盖深圳各区街道站、国控站及深汕合作区。
   - 使用 2024 年 5 月修订版 US EPA 断点（PM2.5 优/良分界收紧至 `9.0 / 9.1 μg/m³`），支持 PM2.5、PM10、O3（1h/8h）、NO2、SO2、CO 全 6 项污染物实时换算与首要污染物判定。
   - 苹果天气底部的「数据来源」链接自动指向**i深圳空气质量（官方手机版）**对应站点详情页，并通过注入脚本自动识别国控站（`nationalControl`）与街道站（`streetStation`）。

2. **四层缓存 + 场景分流（稳定低延迟）**

   | 缓存键 (`$persistentStore`) | 内容 | TTL / 策略 | 作用 |
   |---|---|---|---|
   | `SZ_MEEB_DIR_V1` | 全市 80 站坐标、区划与国控标记（~3.8 KB） | 24 小时 | 本地 `<0.1ms` 匹配最近监测站 |
   | `SZ_MEEB_HL_V1` | 全市 80 站 `hourList` 6 项快照（~4.4 KB） | 10 分钟（兜底 15 分钟） | **Apple Maps 拖动地图专用快速通道**（1 次 ~280ms 覆盖全城 80 站，避免地图浏览触发雪崩）；若快照已含当前整点则直接零网络命中 |
   | `SZ_MEEB_RT_V1` | 单站 `presentHour` 实时数据（LRU 24 站） | 整点锁至下小时 `:17`；`:00~:16` 宽限期零空拉；5 分钟防抖；站点停更 >2.5h 进入 25m 冷却、无有效缓存超时进入 3m 退避（期间自动扶正邻近健康站）；`expireTime` 与 `currentWeather` 保持 1h 同步防卡片消失 | 保证天气 App / 小组件 / Watch 稳定显示且大幅减少慢请求 |
   | `SZ_MEEB_HIST_V1` | 单站 52 小时历史等级表（LRU 24 站） | 每次实时自动累积 + 冷启动解耦并发回填 + 失败 600s 退避 | 提供全 6 项严格美标「昨日对比」，且不阻塞主请求 |

3. **超时预算隔离与上游补丁**
   - Surge v2/v3 脚本显式声明 `timeout=8`，默认单站请求超时 `4500ms`、兜底 `hourList` 限制 `1500ms`，彻底避免触发 Surge 默认 5 秒 `[Script Timeout]` 强杀。
   - 顺手修复 iRingo `v4.0.0-beta5` 已知编码问题：
     - WK2 `forecastNextHour` 为空时不再写入 `undefined`（消除 `forecastNextHour must be an object` 告警）。
     - WK3 非深圳不支持位置回退时自动清洗非有限浮点（消除 `Invalid WK3 float` 编码失败）。
     - WK3 分钟级降水概率与可选 `endTime=0` 兼容修复。

4. **内置结构化可观测性（`SZ_METRIC`）**
   - 所有超时、部分失败与降级路径均输出 `WARN` 告警（在默认 `LogLevel=WARN` 下可见）。
   - 开启 `Shenzhen.MetricsLog="true"`（默认）后，每次深圳请求输出 1 行紧凑 JSON 指标，配合 `scripts/analyze_logs.py` 可随时量化缓存命中率、各接口延迟分位与数据新鲜度。

---

## 模块参数说明

| 参数 | 默认值 | 说明 |
|---|---|---|
| `Shenzhen.Enabled` | `true` | 开启/关闭深圳官方直连数据源；设为 `false` 时完全走 iRingo 原版逻辑 |
| `Shenzhen.Timeout` | `4500` | 单站实时接口（`presentHour`）超时毫秒数（范围 `1500`–`6000`） |
| `Shenzhen.MetricsLog` | `true` | 是否输出单行结构化性能指标 `📊 [SZ_METRIC] {...}`（即使 `LogLevel=WARN` 也记录） |
| `LogLevel` | `WARN` | iRingo 调试日志等级（`OFF` / `ERROR` / `WARN` / `INFO` / `DEBUG` / `ALL`） |
| 其余 `DataSets` / `Weather.*` / `API.*` | 与 iRingo 一致 | 用于天气、预警、未来一小时降水及离开深圳后的回退逻辑 |

---

## 仓库结构

```text
.
├── Shenzhen.WeatherKit.sgmodule   # Surge 模块文件（引用 dist/ 下 GitHub Raw 脚本）
├── src/
│   └── shenzhen_aqi.js            # 深圳官方直连核心模块（独立可测）
├── scripts/
│   ├── patch_weatherkit.py        # 补丁注入与上游版本合并构建工具
│   └── analyze_logs.py            # Surge 脚本日志与 [SZ_METRIC] 统计分析工具
├── tests/
│   └── test_shenzhen_aqi.mjs      # Node.js 零依赖单元与集成测试套件
├── dist/
│   ├── response.bundle.js         # 构建产物（供 Surge 直接拉取）
│   └── request.bundle.js          # 构建产物（供 Surge 直接拉取）
├── LICENSE                        # Apache License 2.0
└── NOTICE                         # 上游衍生作品署名与修改说明
```

---

## 开发、测试与上游合并

### 1. 运行自动化测试（Node.js 20+，零依赖）

```bash
node --test tests/test_shenzhen_aqi.mjs
```

### 2. 拉取并合并上游 iRingo WeatherKit 新版本

当上游 [`NSRingo/WeatherKit`](https://github.com/NSRingo/WeatherKit/releases) 发布新版本（例如 `v4.0.0-beta6` 或 `v4.0.0`）时：

```bash
# 下载指定上游 Release、自动打入深圳直连与兼容补丁、并执行 node --check 校验
python3 scripts/patch_weatherkit.py --fetch-upstream v4.0.0-beta5

# 运行完整测试套件确认无回归
node --test tests/test_shenzhen_aqi.mjs
```

若修改了 `src/shenzhen_aqi.js`，直接基于本地已缓存的上游重新打包即可：

```bash
python3 scripts/patch_weatherkit.py
```

### 3. 分析本机 Surge 日志与性能指标（macOS）

```bash
# 分析最近 7 天的 Surge 脚本日志与 [SZ_METRIC] 指标
python3 scripts/analyze_logs.py --days 7

# 导出 JSON 报告便于版本间对比
python3 scripts/analyze_logs.py --days 7 --json report.json
```

---

## 引用与致谢

本项目基于以下开源项目、官方数据源与公开标准构建，特此致谢：

- **上游框架**：[**NSRingo / WeatherKit (iRingo WeatherKit)**](https://github.com/NSRingo/WeatherKit) by [@VirgilClyne](https://github.com/VirgilClyne)（Apache License 2.0）—— 本项目的 WeatherKit v2/v3 FlatBuffers 编解码框架与非深圳地区回退逻辑均来自上游 `v4.0.0-beta5`，修改清单详见 [NOTICE](./NOTICE)。
- **官方空气质量数据源**：**深圳市生态环境局 · i深圳空气质量**（`https://ep.meeb.sz.gov.cn:8443/ishenzhenair/home`）公开的街道与国控站点小时监测接口。
- **空气质量计算标准**：**U.S. EPA Technical Assistance Document for the Reporting of Daily Air Quality – the Air Quality Index (AQI)**（[EPA-454/B-24-002](https://document.airnow.gov/technical-assistance-document-for-the-reporting-of-daily-air-quality.pdf)，2024 年 5 月修订版）。

## 合规与免责声明

- **仅限个人学习与客户端展示**：本仓库仅提供开源 Surge 规则脚本，在用户自有设备上按需实时请求公开页面同源接口，用于改善个人 Apple 天气 / 地图中的空气质量标准展示。
- **不存储、不分发任何监测数据**：本仓库不包含任何历史或实时空气质量监测数据，也不提供批量采集、入库或数据二次分发功能；监测数据版权与解释权归原发布机构所有。
- **隐私与凭证安全**：脚本不向任何第三方遥测服务器上传位置信息或使用日志，且不包含任何个人私密 API Token；开启 `Shenzhen.MetricsLog` 时仅在用户本机 Surge 日志目录记录本地性能指标。
- 使用者应自行确保遵守目标数据源及 Apple 相关服务的服务条款与适用法律法规。

## 许可证

遵循上游项目采用 [**Apache License 2.0**](./LICENSE) 开源；使用与分发时请保留 [LICENSE](./LICENSE) 与 [NOTICE](./NOTICE) 中的版权及修改声明。
