import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  CDPClient,
  getBrowserVersion,
  isHeadlessVersion,
  listTargets,
} from './cdp.mjs';
import { resolveProfileDir } from './config.mjs';
import { sleep } from './util.mjs';

function platformChromePaths() {
  if (process.platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    ];
  }
  if (process.platform === 'win32') {
    return [
      path.join(process.env.PROGRAMFILES ?? '', 'Google/Chrome/Application/chrome.exe'),
      path.join(process.env['PROGRAMFILES(X86)'] ?? '', 'Google/Chrome/Application/chrome.exe'),
      path.join(process.env.LOCALAPPDATA ?? '', 'Google/Chrome/Application/chrome.exe'),
      path.join(process.env.PROGRAMFILES ?? '', 'Microsoft/Edge/Application/msedge.exe'),
    ];
  }
  return [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/microsoft-edge',
  ];
}

export function findChromePath(config, root) {
  const configured = String(config.browser.chromePath ?? '').trim();
  if (configured) {
    const candidate = path.resolve(root, configured);
    if (fs.existsSync(candidate)) return candidate;
    throw new Error(`配置的 Chrome 路径不存在：${candidate}`);
  }
  for (const candidate of platformChromePaths()) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  throw new Error(
    '找不到 Chrome/Chromium。请安装 Google Chrome，或在 config.json 的 browser.chromePath 填入可执行文件路径。'
  );
}

export async function launchBrowser(config, root) {
  const port = config.browser.cdpPort;
  const current = await getBrowserVersion(port);
  if (current) {
    if (isHeadlessVersion(current)) {
      throw new Error(
        '检测到 9222 端口上是无头 Chrome。本工具不接受无头实例；请关闭它，再用 mizhi browser 启动可见窗口。'
      );
    }
    return { started: false, version: current };
  }

  const chromePath = findChromePath(config, root);
  const userDataDir = resolveProfileDir(config, root);
  fs.mkdirSync(userDataDir, { recursive: true });
  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--window-size=1440,1000',
    config.browser.startUrl,
  ];
  const child = spawn(chromePath, args, {
    detached: true,
    stdio: 'ignore',
  });
  child.on('error', () => {
    // The polling loop below will report a useful error if startup failed.
  });
  child.unref();

  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    const version = await getBrowserVersion(port, 1500);
    if (version) {
      if (isHeadlessVersion(version)) {
        throw new Error(
          'Chrome 以无头模式启动，本工具拒绝继续。请检查启动参数或配置的 chromePath。'
        );
      }
      return { started: true, version };
    }
    await sleep(700);
  }
  throw new Error(
    `Chrome 没有在 ${port} 端口启动 CDP。常见原因：该 profile 已被另一个 Chrome 窗口占用。` +
      `请关闭占用 ${userDataDir} 的窗口后重试，或改用一个新的 browser.profileDir。`
  );
}

export function isZhipinPage(target) {
  return target?.type === 'page' && /https?:\/\/(?:www\.)?zhipin\.com/i.test(target.url ?? '');
}

export async function listZhipinPages(port) {
  const targets = await listTargets(port);
  return targets.filter(isZhipinPage);
}

export async function findJobsPage(port) {
  const pages = await listZhipinPages(port);
  const page =
    pages.find((item) => /\/web\/geek\/jobs/i.test(item.url)) ||
    pages.find((item) => /\/job_detail\//i.test(item.url)) ||
    pages.find(
      (item) =>
        /\/web\/geek\//i.test(item.url) &&
        !/\/web\/geek\/chat/i.test(item.url)
    );
  if (!page) {
    const list = pages.map((item) => item.url).join('\n  ');
    throw new Error(
      `没有找到 BOSS 职位页面。请先在 Chrome 里打开并登录 BOSS，再进入职位搜索页（含筛选条件）。${
        list ? `\n当前 zhipin 页面：\n  ${list}` : ''
      }`
    );
  }
  return page;
}

export async function findAnyZhipinPage(port) {
  const pages = await listZhipinPages(port);
  const page =
    pages.find((item) => /\/web\/geek\/jobs/i.test(item.url)) ||
    pages.find((item) => /\/job_detail\//i.test(item.url)) ||
    pages.find((item) => /\/web\/geek\//i.test(item.url)) ||
    pages[0];
  if (!page) {
    throw new Error(
      '没有找到 BOSS 页面。请先运行 `node bin/mizhi.mjs browser`，在打开的 Chrome 中扫码登录并打开职位页。'
    );
  }
  return page;
}

async function createBackgroundPage(port, url) {
  let targetId = null;
  try {
    const version = await getBrowserVersion(port);
    if (version?.webSocketDebuggerUrl) {
      const browser = await CDPClient.connect(version.webSocketDebuggerUrl);
      try {
        const result = await browser.send('Target.createTarget', {
          url,
          background: true,
        });
        targetId = result.targetId ?? null;
      } finally {
        browser.close();
      }
    }
  } catch {
    // Fall back to the HTTP endpoint below; it works on all regular Chrome builds.
  }

  if (!targetId) {
    const response = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`, {
      method: 'PUT',
    });
    if (!response.ok) {
      throw new Error(`无法创建后台标签页（HTTP ${response.status}）`);
    }
    const created = await response.json();
    targetId = created.id ?? null;
  }

  const deadline = Date.now() + 20000;
  const baseUrl = url.split('?')[0];
  while (Date.now() < deadline) {
    const targets = await listTargets(port);
    const target =
      targets.find((item) => targetId && item.id === targetId) ??
      targets.find((item) => item.type === 'page' && String(item.url).startsWith(baseUrl));
    if (target?.webSocketDebuggerUrl) return target;
    await sleep(500);
  }
  throw new Error('后台标签页创建超时，请检查 Chrome 是否仍在前台运行。');
}

export async function ensureJobsPage(port, config) {
  try {
    return await findJobsPage(port);
  } catch {
    return createBackgroundPage(port, config.browser.startUrl);
  }
}

export async function ensureChatPage(port) {
  const pages = await listZhipinPages(port);
  const existing = pages.find((item) => /\/web\/geek\/chat/i.test(item.url));
  if (existing) return existing;
  return createBackgroundPage(port, 'https://www.zhipin.com/web/geek/chat');
}

export async function connectToPage(target) {
  if (!target?.webSocketDebuggerUrl) {
    throw new Error('Chrome target 缺少 webSocketDebuggerUrl');
  }
  const client = await CDPClient.connect(target.webSocketDebuggerUrl);
  await client.send('Page.enable');
  return client;
}

export async function assertVisibleBrowser(port) {
  const version = await getBrowserVersion(port);
  if (!version) {
    throw new Error('Chrome CDP 未运行。请先运行 `node bin/mizhi.mjs browser`。');
  }
  if (isHeadlessVersion(version)) {
    throw new Error('检测到无头 Chrome；本工具的工作流必须使用可见窗口，请改用 mizhi browser。');
  }
  return version;
}
