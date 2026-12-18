import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { applyBatch } from './apply.mjs';
import { launchBrowser } from './browser.mjs';
import {
  APPLY_PRESETS,
  getApplyPreset,
  loadConfig,
  presetApplyFields,
  resolvePresetName,
  resolveProfileDir,
  saveConfig,
  writeDefaultConfig,
} from './config.mjs';
import { migrateLegacy } from './migrate.mjs';
import { getPaths, PROJECT_ROOT } from './paths.mjs';
import { checkApplyGate, getTodayApplied } from './safety.mjs';
import { scanJobs } from './scan.mjs';
import {
  acquireLock,
  countStatuses,
  createInitialState,
  loadState,
  queueCandidates,
  saveState,
} from './store.mjs';
import { addHours, dateKey, formatDateTime, parseDateTime } from './time.mjs';

const HELP = `觅职 Mizhi — 本地优先、低频率、可中断的 BOSS 直聘投递助手

用法：
  node bin/mizhi.mjs <命令> [选项]

命令：
  init [--preset <名称>] 创建 config.json 和 data/state.json（不会覆盖已有文件）
  migrate              导入旧脚本生成的候选人、投递记录和屏蔽名单
  status [--json]      查看目标进度、今日额度、冷却状态和队列
  scan                 扫描配置中的关键词，把符合条件的新岗位加入队列
  apply [选项]         投递队列中的岗位；默认只发招呼语 + 常用语
  preset [名称]        查看或切换投递节奏档位：conservative（保守）、balanced（日常）、aggressive（激进）、turbo（极速）
  browser              启动/检查可见的 Chrome，并登录 BOSS
  cooldown show|set|clear  查看、设置或清除账户冷却
  config               打印合并默认值后的完整配置
  version              显示版本
  help                 显示本帮助

apply 选项：
  --limit <n>          本次最多投递几家（默认 apply.runMax，硬上限 50）
  --dry-run            只打印当前门禁和待投队列，不打开浏览器、不发消息

scan 选项：
  --query <关键词>     可重复；不传则扫描 scan.queries 中的全部关键词
  --force              重新扫描已扫描过的关键词

cooldown 选项：
  --until <时间>       例如 "2026-12-20 09:00" 或 "2026-12-20T09:00:00+08:00"
  --hours <小时>       从现在开始 N 小时
  --reason <说明>      冷却原因

通用选项：
  --root <目录>        使用其他项目目录（默认：本工具所在目录）

安全说明：
  - 工具只操作可见 Chrome，拒绝无头浏览器，不调用 BOSS 搜索 API，不自动同意附件简历。
  - 请先运行 browser 并手动扫码登录；扫描/投递前确保账户没有冷却。
  - 检测到验证码、登录失效、访问受限等风控时立即停止并写入冷却状态。
  - 遇到“您已达到沟通上限”的 BOSS 每日上限提示时停止，次日自动恢复。
  - 投递间隔不得低于 30 秒；日上限不超过 150，单次不超过 50。
`;

function version() {
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    return pkg.version ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

function formatCounts(counts) {
  const order = ['new', 'greeting_sent', 'greeting_uncertain', 'applied', 'skipped'];
  const keys = [...new Set([...order, ...Object.keys(counts)])];
  return keys
    .filter((key) => counts[key] !== undefined)
    .map((key) => `${key}=${counts[key]}`)
    .join('  ');
}

function printCooldown(state, config) {
  if (!state.cooldown?.until) {
    console.log('冷却：无');
    return;
  }
  const until = new Date(state.cooldown.until);
  const expired = Number.isNaN(until.getTime()) || until <= new Date();
  console.log(
    `冷却：${expired ? '已结束' : '进行中'}，至 ${formatDateTime(until, config.timezone)}` +
      (state.cooldown.reason ? `；原因：${state.cooldown.reason}` : '')
  );
}

function printPlatformLimit(state, config) {
  const limit = state.platformLimit;
  if (!limit || limit.date !== dateKey(new Date(), config.timezone)) return;
  console.log(`平台提示：${limit.message ?? '今日沟通已达上限'}（${limit.date}）`);
}

function printHelp() {
  console.log(HELP);
}

function installStopHandler() {
  let stopping = false;
  let signals = 0;
  const handler = () => {
    signals += 1;
    if (signals > 1) {
      process.exit(130);
    }
    stopping = true;
    console.error('\n收到中断信号：当前步骤完成后停止（再按一次立即退出）...');
  };
  process.on('SIGINT', handler);
  process.on('SIGTERM', handler);
  return {
    shouldStop: () => stopping,
    dispose() {
      process.removeListener('SIGINT', handler);
      process.removeListener('SIGTERM', handler);
    },
  };
}

function createApplyLogger() {
  return (entry) => {
    if (typeof entry === 'string') {
      console.log(entry);
      return;
    }
    switch (entry.event) {
      case 'processing':
        console.log(
          `\n[${entry.index}] ${entry.company}｜${entry.title}` +
            (entry.status === 'greeting_sent' ? '（上次已发招呼语，本次补发常用语）' : '')
        );
        break;
      case 'greeting_sent':
        console.log(`  招呼语已发：${entry.company}`);
        break;
      case 'applied':
        console.log(`  常用语已发：${entry.company}`);
        break;
      case 'skip':
        console.log(`  跳过：${entry.company}｜${entry.reason}`);
        break;
      case 'wait':
        console.log(`  等待 ${Math.round(Number(entry.ms) / 1000)} 秒`);
        break;
      case 'long_break':
        console.log(`  长休息 ${Math.round(Number(entry.ms) / 1000)} 秒`);
        break;
      default:
        console.log(JSON.stringify(entry));
    }
  };
}

function commandInit(root, values) {
  const created = writeDefaultConfig(root, { preset: values.preset });
  const paths = getPaths(root);
  fs.mkdirSync(paths.dataDir, { recursive: true });
  fs.chmodSync(paths.dataDir, 0o700);
  const config = loadConfig(root);
  let stateCreated = false;
  if (!fs.existsSync(paths.state)) {
    saveState(root, createInitialState(config, new Date()));
    stateCreated = true;
  }
  for (const file of [paths.config, paths.state]) {
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      // Best effort on platforms without POSIX permission bits.
    }
  }
  console.log(`配置：${paths.config}${created.created ? '（已创建）' : '（已存在，未覆盖）'}`);
  console.log(`状态：${paths.state}${stateCreated ? '（已创建）' : '（已存在，未覆盖）'}`);
  console.log(`投递节奏：${config.apply.dailyMax} 家/天，单次 ${config.apply.runMax} 家`);
  console.log(`Chrome profile：${resolveProfileDir(config, root)}`);
  console.log('下一步：node bin/mizhi.mjs browser');
  return 0;
}

function commandMigrate(root, values) {
  const config = loadConfig(root);
  const lock = acquireLock(root, 'migrate');
  try {
    const legacyDir = values.legacy ? path.resolve(root, values.legacy) : path.resolve(root, '..');
    const result = migrateLegacy({ root, config, legacyDir });
    if (values.json) {
      console.log(JSON.stringify(result, null, 2));
      return 0;
    }
    console.log(`旧数据目录：${result.legacyDir}`);
    console.log(
      `候选：新增 ${result.candidatesAdded}，已存在 ${result.candidatesAlreadyExisted}，规则过滤 ${result.candidatesSkippedByRules}`
    );
    console.log(
      `投递：新增 ${result.applicationsAdded}，已存在 ${result.applicationsAlreadyExisted}`
    );
    console.log(`屏蔽名单：新增 ${result.blocklistAdded}`);
    console.log(`迁移后状态：${formatCounts(result.statusesAfter ?? {})}`);
    if (result.warnings?.length) {
      for (const warning of result.warnings) console.log(`警告：${warning}`);
    }
    return 0;
  } finally {
    lock.release();
  }
}

function commandStatus(root, values) {
  const config = loadConfig(root);
  const state = loadState(root, config);
  const gate = checkApplyGate({ config, state });
  const counts = countStatuses(state);
  const queue = queueCandidates(state);
  const todayApplied = getTodayApplied(state, config.timezone);
  if (values.json) {
    console.log(
      JSON.stringify(
        {
          target: config.target,
          completed: state.applications.length,
          remaining: Math.max(0, config.target - state.applications.length),
          todayApplied,
          dailyMax: config.apply.dailyMax,
          runMax: config.apply.runMax,
          queue: queue.length,
          counts,
          cooldown: state.cooldown,
          platformLimit: state.platformLimit,
          gate,
          lastScanAt: state.meta?.lastScanAt ?? null,
          lastApplyAt: state.meta?.lastApplyAt ?? null,
          recentApplications: state.applications.slice(-5),
        },
        null,
        2
      )
    );
    return 0;
  }
  const paths = getPaths(root);
  console.log(`配置：${paths.config}`);
  console.log(`目标：${config.target} 家；已完成 ${state.applications.length}；剩余 ${Math.max(0, config.target - state.applications.length)}`);
  console.log(`今日：${todayApplied}/${config.apply.dailyMax}`);
  console.log(`队列：${queue.length} 家可投（greeting_sent 优先，其余按匹配分排序）`);
  console.log(`候选状态：${formatCounts(counts) || '空'}`);
  printCooldown(state, config);
  printPlatformLimit(state, config);
  console.log(`门禁：${gate.ok ? '可投递' : `不可投递（${gate.kind}）：${gate.reason}`}`);
  if (state.meta?.lastScanAt) {
    console.log(`上次扫描：${formatDateTime(new Date(state.meta.lastScanAt), config.timezone)}`);
  }
  const recent = state.applications.slice(-5);
  if (recent.length) {
    console.log('最近投递：');
    for (const app of recent) {
      console.log(
        `  - ${formatDateTime(new Date(app.appliedAt), config.timezone)}  ${app.company}｜${app.title ?? ''}`
      );
    }
  }
  return 0;
}

async function commandScan(root, values) {
  const config = loadConfig(root);
  const lock = acquireLock(root, 'scan');
  const stop = installStopHandler();
  try {
    const queries =
      values.query && values.query.length > 0 ? values.query : config.scan.queries;
    const result = await scanJobs({
      root,
      config,
      queries,
      force: Boolean(values.force),
      shouldStop: stop.shouldStop,
      log: (line) => console.log(line),
    });
    if (result.skippedByGate) {
      console.log(`当前不可扫描（${result.gate.kind}）：${result.gate.reason}`);
      return 0;
    }
    console.log(
      `扫描完成：关键词 ${result.queries}，卡片 ${result.cards}，新增 ${result.added}，重复 ${result.duplicates}，不合规 ${result.rejected}，已屏蔽 ${result.blocked}`
    );
    return 0;
  } finally {
    stop.dispose();
    lock.release();
  }
}

function commandPreset(root, positionals) {
  const config = loadConfig(root);
  const requested = positionals[1];
  if (!requested || requested === 'show') {
    console.log(
      `当前节奏：每日 ${config.apply.dailyMax} 家，单次 ${config.apply.runMax} 家，` +
        `间隔 ${config.apply.minDelaySec}–${config.apply.maxDelaySec} 秒，` +
        `每 ${config.apply.longBreakEvery} 家长休 ${Math.round(config.apply.longBreakMinSec / 60)}–${Math.round(
          config.apply.longBreakMaxSec / 60
        )} 分钟`
    );
    for (const [key, preset] of Object.entries(APPLY_PRESETS)) {
      console.log(
        `- ${key}（${preset.label}）：每日 ${preset.dailyMax}，单次 ${preset.runMax}，` +
          `间隔 ${preset.minDelaySec}–${preset.maxDelaySec} 秒；${preset.description}`
      );
    }
    return 0;
  }
  const key = resolvePresetName(requested);
  if (!key) {
    console.error(
      `未知节奏档位：${requested}；可选：${Object.keys(APPLY_PRESETS).join('、')}（保守/日常/激进/极速）`
    );
    return 1;
  }
  const preset = getApplyPreset(key);
  const lock = acquireLock(root, 'preset');
  try {
    Object.assign(config.apply, presetApplyFields(key));
    saveConfig(root, config);
  } finally {
    lock.release();
  }
  console.log(
    `已切换为 ${key}（${preset.label}）：每日 ${preset.dailyMax} 家，单次 ${preset.runMax} 家，` +
      `间隔 ${preset.minDelaySec}–${preset.maxDelaySec} 秒，` +
      `每 ${preset.longBreakEvery} 家长休 ${Math.round(preset.longBreakMinSec / 60)}–${Math.round(
        preset.longBreakMaxSec / 60
      )} 分钟。`
  );
  console.log('配置已保存；冷却/风控状态不受影响。');
  return 0;
}

async function commandApply(root, values) {
  const config = loadConfig(root);
  const state = loadState(root, config);
  const gate = checkApplyGate({ config, state });
  const dryRun = Boolean(values['dry-run']);
  let limit = config.apply.runMax;
  if (values.limit !== undefined) {
    limit = Number(values.limit);
    if (!Number.isInteger(limit) || limit < 1) {
      throw new Error('--limit 必须是正整数');
    }
    if (limit > config.apply.runMax) {
      console.log(`提示：单次投递上限为 ${config.apply.runMax}，已按 ${config.apply.runMax} 执行。`);
      limit = config.apply.runMax;
    }
  }

  if (dryRun) {
    const result = await applyBatch({
      root,
      config,
      count: limit,
      dryRun: true,
      shouldStop: () => false,
    });
    console.log(
      `目标：${config.target} 家；已完成 ${config.target - (result.remaining ?? 0)}`
    );
    console.log(`门禁：${result.gate.ok ? '可投递' : `不可投递（${result.gate.kind}）：${result.gate.reason}`}`);
    console.log(`本次额度：${result.runLimit}；队列：${result.eligibleQueue} 家`);
    console.log(`常用语：${result.phrase}`);
    if (result.queue.length) {
      console.log('候选预览：');
      for (const item of result.queue) {
        console.log(
          `  - ${item.score ?? '?'} 分  ${item.company}｜${item.title}｜${item.salary ?? ''}｜${item.status}`
        );
      }
    } else {
      console.log('没有符合条件的候选。请先运行 scan。');
    }
    return 0;
  }

  if (!gate.ok) {
    console.log(`当前不可投递（${gate.kind}）：${gate.reason}`);
    return 0;
  }

  const lock = acquireLock(root, 'apply');
  const stop = installStopHandler();
  try {
    const result = await applyBatch({
      root,
      config,
      count: limit,
      dryRun: false,
      shouldStop: stop.shouldStop,
      log: createApplyLogger(),
    });
    if (result.gate && !result.gate.ok && result.applied === 0) {
      console.log(`未开始：${result.gate.reason}`);
      return 0;
    }
    console.log(
      `\n结束：本次投递 ${result.applied} 家，跳过 ${result.skipped} 家；队列剩余 ${result.queueRemaining ?? '?'} 家；总进度 ${config.target - (result.remaining ?? 0)}/${config.target}`
    );
    return 0;
  } catch (error) {
    if (error?.kind === 'daily_limit') {
      console.log(`\nBOSS 提示：${error.message}。已停止，明天继续。`);
      return 0;
    }
    throw error;
  } finally {
    stop.dispose();
    lock.release();
  }
}

async function commandBrowser(root) {
  const config = loadConfig(root);
  const result = await launchBrowser(config, root);
  console.log(
    result.started
      ? `已启动可见 Chrome（CDP 端口 ${config.browser.cdpPort}）。`
      : `已检测到 CDP 端口 ${config.browser.cdpPort} 上的可见 Chrome。`
  );
  console.log('请在这个 Chrome 中：');
  console.log('  1. 完成 BOSS 扫码登录；');
  console.log('  2. 打开职位搜索页并确认城市/方向筛选；');
  console.log('  3. 保持窗口不要关闭，再运行 scan 或 apply。');
  return 0;
}

function commandConfig(root) {
  const config = loadConfig(root);
  console.log(`配置文件：${getPaths(root).config}`);
  console.log(JSON.stringify(config, null, 2));
  return 0;
}

function commandCooldown(root, values, positionals) {
  const action = positionals[1] ?? 'show';
  if (!['show', 'set', 'clear'].includes(action)) {
    throw new Error('用法：cooldown show|set|clear [--until ... | --hours ...] [--reason ...]');
  }
  const config = loadConfig(root);
  const state = loadState(root, config);
  if (action === 'show') {
    printCooldown(state, config);
    if (state.cooldown?.until) {
      console.log(`ISO：${state.cooldown.until}`);
    }
    return 0;
  }
  const lock = acquireLock(root, `cooldown-${action}`);
  try {
    if (action === 'clear') {
      state.cooldown = { until: null, reason: null, setAt: null };
      saveState(root, state);
      console.log('冷却已清除。');
      return 0;
    }
    if (values.until && values.hours) {
      throw new Error('--until 与 --hours 只能二选一');
    }
    let until;
    if (values.until) {
      until = parseDateTime(values.until);
      if (!until) throw new Error(`无法解析 --until：${values.until}`);
    } else if (values.hours) {
      const hours = Number(values.hours);
      if (!Number.isFinite(hours) || hours <= 0) throw new Error('--hours 必须是正数');
      until = addHours(new Date(), hours);
    } else {
      throw new Error('cooldown set 需要 --until <时间> 或 --hours <小时>');
    }
    state.cooldown = {
      until: until.toISOString(),
      reason: values.reason ?? '手动设置',
      setAt: new Date().toISOString(),
    };
    saveState(root, state);
    console.log(`已设置冷却至 ${formatDateTime(until, config.timezone)}：${state.cooldown.reason}`);
    return 0;
  } finally {
    lock.release();
  }
}

export async function main(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      root: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean' },
      json: { type: 'boolean' },
      force: { type: 'boolean' },
      query: { type: 'string', multiple: true },
      limit: { type: 'string' },
      'dry-run': { type: 'boolean' },
      legacy: { type: 'string' },
      until: { type: 'string' },
      hours: { type: 'string' },
      reason: { type: 'string' },
      preset: { type: 'string' },
    },
  });
  const root = values.root ? path.resolve(values.root) : PROJECT_ROOT;
  const command = positionals[0];
  if (values.version) {
    console.log(version());
    return 0;
  }
  if (values.help || !command || command === 'help') {
    printHelp();
    return 0;
  }
  switch (command) {
    case 'init':
      return commandInit(root, values);
    case 'migrate':
      return commandMigrate(root, values);
    case 'status':
      return commandStatus(root, values);
    case 'scan':
      return await commandScan(root, values);
    case 'apply':
      return await commandApply(root, values);
    case 'preset':
      return commandPreset(root, positionals);
    case 'browser':
      return await commandBrowser(root);
    case 'config':
      return commandConfig(root);
    case 'cooldown':
      return commandCooldown(root, values, positionals);
    case 'version':
      console.log(version());
      return 0;
    default:
      console.error(`未知命令：${command}`);
      console.error('运行 node bin/mizhi.mjs help 查看用法。');
      return 1;
  }
}
