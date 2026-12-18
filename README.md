# 觅职 Mizhi

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Tests](https://github.com/quyiting/Mizhi/actions/workflows/test.yml/badge.svg)](https://github.com/quyiting/Mizhi/actions/workflows/test.yml)

一个本地优先、低频率、可中断的个人 BOSS 直聘投递助手。

它把自动投递中容易造成账号风险的步骤拆掉或重写：

- **只操作可见 Chrome**，拒绝无头模式；
- **不调用 BOSS 搜索 API**，改走搜索页 DOM 读取；
- **不自动同意附件简历**，不自动回复招聘者；
- 默认采用“日常”节奏：每天最多 50 家、单次最多 20 家，投递间隔 45–90 秒，每 5 家强制长休 4–10 分钟；
- 提供“保守 / 日常 / 激进 / 极速”四个节奏预设；最低间隔始终不低于 30 秒，工具日上限最高 150、单次最高 50；
- 遇到登录失效、验证码、访问受限、网络异常等风险时停止并写入冷却时间；
- 遇到 BOSS 的“您已达到沟通上限”提示时停止并记录平台日限额，次日自动恢复，不误记候选状态；
- 投递前核对公司规模、职位详情和当前页面，发送常用语前再次核对聊天对象。

> 工具不会绕过平台限制。请遵守 BOSS 直聘的使用规则，低频使用，账号风险由使用者自行承担。

## English overview

Mizhi is a local-first, low-throughput CLI for semi-automated job applications
on BOSS Zhipin. It drives only a visible Chrome window over CDP, never calls the
BOSS search API, never auto-sends resumes or replies, enforces a 30-second
minimum gap, and stops on login, CAPTCHA, access-restriction, network, or
daily-limit signals. Use it only where automation is permitted, at your own
risk.

## 状态与安全

```bash
# 查看本地状态：进度、队列、今日已投、风控冷却
node bin/mizhi.mjs status

# 查看配置
node bin/mizhi.mjs config

# 查看/设置/清除冷却
node bin/mizhi.mjs cooldown show
node bin/mizhi.mjs cooldown set --until "2026-12-20 09:00" --reason "平台限制"
node bin/mizhi.mjs cooldown clear
```

当平台提示登录失效、验证码、访问受限或账号异常时，`scan` 和 `apply` 会在打开浏览器前拒绝运行。**不要为了赶进度主动清除平台限制产生的冷却。**

当 BOSS 页面出现“您已达到沟通上限”时，`apply` 会立即停止，并在本地记录 `platformLimit`（平台当日上限）。该标记只对当天有效，次日自动失效；不会把候选错误标记为 `greeting_uncertain`。`status` 会显示当前平台提示。

## 快速开始

环境要求：Node.js 22+，Google Chrome（可见窗口）。

```bash
git clone https://github.com/quyiting/Mizhi.git
cd Mizhi

# 创建本地配置和状态（不会覆盖已有文件）
node bin/mizhi.mjs init
node bin/mizhi.mjs status

# 查看或切换投递节奏（保守 / 日常 / 激进 / 极速）
node bin/mizhi.mjs preset show
node bin/mizhi.mjs preset 保守

# 离线测试
npm test
```

首次运行需要启动可见 Chrome，并在窗口中手动扫码登录 BOSS：

```bash
# 1. 启动或复用可见 Chrome，连接 127.0.0.1:9222
node bin/mizhi.mjs browser

# 2. 扫描配置中的关键词，补充候选池（浏览器需已登录）
node bin/mizhi.mjs scan

# 3. 只预览，不会打开浏览器、不会发消息
node bin/mizhi.mjs apply --dry-run

# 4. 实际投递，先用 1 家观察完整链路
node bin/mizhi.mjs apply --limit 1

# 5. 确认无误后按本次额度投递
node bin/mizhi.mjs apply
```

## 常用命令

```text
node bin/mizhi.mjs init
node bin/mizhi.mjs migrate
node bin/mizhi.mjs status [--json]
node bin/mizhi.mjs browser
node bin/mizhi.mjs scan [--query 关键词]... [--force]
node bin/mizhi.mjs apply [--limit 3] [--dry-run]
node bin/mizhi.mjs preset [show|保守|日常|激进|极速]
node bin/mizhi.mjs cooldown show|set|clear
node bin/mizhi.mjs config
node bin/mizhi.mjs help
```

## 完整流程

1. `browser` 启动可见 Chrome，并连接 `127.0.0.1:9222`。
2. 在 Chrome 中登录 BOSS，打开杭州 Java 职位搜索页。
3. `scan` 读取搜索页的职位卡片，按筛选规则加入队列。
4. `apply --dry-run` 查看门禁、今日额度和候选预览。
5. `apply`：
   - 打开职位详情；
   - 确认职位详情页仍有“立即沟通”；
   - 确认详情页薪资上限不低于 `profile.minSalaryK`（默认 13K）；
   - 确认公司规模小于 1000 人；
   - 点击“立即沟通”，等待 BOSS 的招呼语发送成功；
   - 在聊天页选中该公司，发送常用语；
   - 记录投递、把公司加入屏蔽名单；
   - 按当前预设的间隔随机等待，每达到批次数量就长休一次。
6. 识别到风控时立即停止，写入冷却并保留证据。

## 配置说明

`init` 会生成 `config.json`。主要配置：

| 配置 | 默认值 | 说明 |
| --- | --- | --- |
| `target` | 100 | 总目标 |
| `profile.city` / `cityCode` | 杭州 / `101210100` | 城市筛选 |
| `profile.targetKeywords` | Java、后端等 | 职位、技能、标签中至少命中一个 |
| `profile.otherLanguageKeywords` | JavaScript、Python、Go 等 | 未看到 Java 时排除其他语言岗位 |
| `profile.allowedExperiences` | 经验不限、1年以内、1-3年 | 经验要求筛选 |
| `profile.maxCompanySize` | 1000 | 公司人数上限 |
| `profile.minSalaryK` | 13 | 薪资上限低于 13K 时跳过；以职位详情页的薪资文本为准 |
| `apply.phrase` | 示例常用语 | 点击“立即沟通”后追加发送 |
| `apply.minDelaySec` / `maxDelaySec` | 45 / 90 | 两次投递之间的随机等待 |
| `apply.dailyMax` | 50 | 每日上限（默认“日常”档） |
| `apply.runMax` | 20 | 单次运行上限（默认“日常”档） |
| `apply.longBreakEvery` | 5 | 每投几家强制长休 |
| `apply.longBreakMinSec` / `longBreakMaxSec` | 240 / 600 | 长休的随机时长 |
| `apply.workStartHour` / `workEndHour` | 9 / 21 | 可投递时段 |
| `browser.cdpPort` | 9222 | 可见 Chrome 的调试端口 |

安全相关下限会被强制校验：投递间隔不少于 30 秒，日上限不超过 150，单次不超过 50。

## 投递节奏预设

```bash
node bin/mizhi.mjs preset show
node bin/mizhi.mjs preset 保守
node bin/mizhi.mjs preset 日常
node bin/mizhi.mjs preset 激进
node bin/mizhi.mjs preset 极速
node bin/mizhi.mjs init --preset conservative
```

| 预设 | 每日上限 | 单次上限 | 随机间隔 | 长休 |
| --- | --- | --- | --- | --- |
| 保守（conservative） | 15 | 10 | 60–120 秒 | 每 5 家 5–10 分钟 |
| 日常（balanced，默认） | 50 | 20 | 45–90 秒 | 每 5 家 4–10 分钟 |
| 激进（aggressive） | 150 | 50 | 30–60 秒 | 每 5 家 2–5 分钟 |
| 极速（turbo） | 150 | 50 | 30–40 秒 | 每 10 家 1–2 分钟 |

切换预设只会改 `config.json` 中的节奏参数，不会改动城市的筛选规则、招呼语、目标数量，也不会清除已有冷却。

## 频率策略

自动投递速度过快、短时间大量投递，可能触发平台的风控。调研的开源项目中有一些可参考的做法：

- [boss-agent-cli](https://github.com/can4hou6joeng4/boss-agent-cli) 的平台风控记录给出实测：15 秒间隔在第 3 次请求触发 `code 37`，30 秒及以上通过；它强调有限预算、检查点恢复、遇风控立即停，不做无限重试。
- [ghost-job](https://github.com/InfernalAzazel/ghost-job) 默认每天只跑一轮，出现安全验证当天停止，并建议先 1 轮、1–2 个城市。
- [get_jobs](https://github.com/loks666/get_jobs) 提到 BOSS 每日约 150 次招呼上限；需要时可以把 150 作为每日目标，但出现平台提示应立即停止。
- [boss-helper](https://github.com/Ocyss/boss-helper)、[boss_batch_push](https://github.com/yangfeng20/boss_batch_push) 等扩展/脚本提供更快的批量操作，但它们也不保证账号安全；其中的超短间隔策略没有在本工具采用。

本工具保留了以下与社区项目一致或更严格的原则：

- 只用可见 Chrome，不调 BOSS 搜索 API，不用无头浏览器；
- 投递之间随机等待，最低 30 秒，每几家长休；
- 默认“日常”档 50 家/天；只有显式选择“激进/极速”或调整配置，才会把日上限推到平台约 150 的上限；
- 检测到验证码、登录失效、访问受限或账号异常时立即停止，写入冷却并保留证据；
- 不为了赶进度自动清除平台限制产生的冷却。

账号保护优先于速度。即使切换到“激进”或“极速”档，也建议先用 `--limit 1` 观察完整链路，再逐步提高频率；不要把它当作多账号或绕过平台限制的工具。

## 迁移旧数据（可选）

如果本地已有旧版脚本生成的候选人、投递记录或屏蔽名单，可以运行：

```bash
node bin/mizhi.mjs migrate
```

迁移是幂等的：重复运行不会重复导入。旧文件不会被删除。

## 测试

```bash
npm test
```

当前 27 项离线测试覆盖：

- 关键词边界（Java 与 JavaScript 区分）；
- 薪资/公司规模解析；
- 高级、校招、非杭州、超规模、低薪岗位排除；
- 风控识别、恢复时间提取；
- BOSS 每日沟通上限识别、平台日限额与次日自动恢复；
- 公司品牌名、简称和截断名称的兼容判断；
- 节奏预设解析、档位切换与硬上限校验；
- 目标/冷却/日限额/时段门禁；
- 屏蔽名单、去重、队列优先级；
- 旧数据幂等迁移；
- 冷却期间 `scan` 在打开浏览器前拒绝；
- CLI `init` / `status` / `cooldown` / `apply --dry-run`。

**未测试部分**：真实 BOSS 页面链路。建议首次真实运行时先 `apply --dry-run`，再用 `--limit 1` 观察结果，确认无误后再继续。

## 已知限制

- BOSS 前端 DOM 可能变化，选择器需要随页面更新；
- 如果不关闭 BOSS 账号内的自动回复/自动简历设置，平台仍可能代发消息或简历，本工具不能保证完全阻止；
- 不处理验证码，遇到即停止；
- Chrome 必须可见；
- 主要在 macOS 路径上开发和测试，Windows/Linux 的 Chrome 路径虽已内置但未实测；
- 不调用 BOSS 搜索 API；
- BOSS 每日上限依赖页面弹窗文案识别；若平台改文案，需要更新 `src/safety.mjs` 中的匹配规则。

## 目录结构

```text
.
├── .github/workflows/test.yml  CI 测试（Node 22 / 24）
├── bin/mizhi.mjs          CLI 入口
├── config.json            本地配置（init 生成，已 gitignore）
├── data/state.json        本地状态（init 生成，已 gitignore）
├── src/
│   ├── cli.mjs            命令定义
│   ├── config.mjs         配置默认值与校验
│   ├── paths.mjs          路径
│   ├── time.mjs           时区/时间解析
│   ├── util.mjs           工具函数
│   ├── safety.mjs         风控识别与门禁
│   ├── store.mjs          状态、锁、队列
│   ├── migrate.mjs        旧数据迁移
│   ├── matcher.mjs        职位筛选与评分
│   ├── pages.mjs          BOSS 页面操作
│   ├── cdp.mjs            CDP 客户端
│   ├── browser.mjs        Chrome 生命周期
│   ├── scan.mjs           扫描
│   └── apply.mjs          投递执行
├── tests/                 离线测试
├── CHANGELOG.md           版本变更
└── SECURITY.md            安全说明
```

## 下一步

1. 启动 `browser`，登录后先跑 `status` 与 `apply --dry-run`；
2. 先 `apply --limit 1` 观察完整链路；
3. 确认无误后再按每日额度投递，直至达到配置的目标数量。

## 开源协议

本项目采用 [MIT License](LICENSE) 开源。许可证仅涉及本项目代码，不构成对 BOSS 直聘或任何第三方平台服务条款的授权；使用时请遵守平台规则，账号风险由使用者自行承担。

## 相关文档

- [CHANGELOG.md](CHANGELOG.md)
- [SECURITY.md](SECURITY.md)
- [CI 工作流](.github/workflows/test.yml)
