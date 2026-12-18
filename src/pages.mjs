import { RiskError, detectRisk, riskToError } from './safety.mjs';
import { interruptibleSleep, sleep } from './util.mjs';

const EXPERIENCE_CODES = {
  经验不限: '101',
  '1年以内': '103',
  '1-3年': '104',
  '3-5年': '105',
  '5-10年': '106',
  '10年以上': '107',
};

function scaleCodes(maxCompanySize) {
  if (maxCompanySize <= 20) return ['301'];
  if (maxCompanySize <= 99) return ['301', '302'];
  if (maxCompanySize <= 499) return ['301', '302', '303'];
  return ['301', '302', '303', '304'];
}

export function buildSearchUrl(config, query) {
  const experience = (config.profile.allowedExperiences ?? [])
    .map((item) => EXPERIENCE_CODES[item])
    .filter(Boolean);
  const params = new URLSearchParams();
  params.set('query', query);
  params.set('city', String(config.profile.cityCode));
  if (experience.length > 0) params.set('experience', experience.join(','));
  params.set('scale', scaleCodes(config.profile.maxCompanySize).join(','));
  return `https://www.zhipin.com/web/geek/jobs?${params.toString()}`;
}

export async function inspectPage(client, { bodyLimit = 4000 } = {}) {
  return client.evaluate(`(() => {
    const body = document.body?.innerText || '';
    const btn = document.querySelector('.btn-startchat');
    const input = document.querySelector('#chat-input');
    return {
      url: location.href,
      title: document.title,
      readyState: document.readyState,
      bodyStart: body.slice(0, ${Number(bodyLimit)}),
      cardCount: document.querySelectorAll('.job-card-wrap').length,
      btnText: btn ? btn.innerText.trim() : null,
      btnClass: btn ? String(btn.className) : null,
      hasChatInput: !!input,
      chatSelected: document.querySelector('li[role="listitem"] .friend-content.selected')?.innerText?.replace(/\\s+/g, ' ').slice(0, 160) || '',
      chatItemCount: document.querySelectorAll('li[role="listitem"]').length,
    };
  })()`);
}

function throwIfRisk(page) {
  const risk = detectRisk({
    url: page.url,
    title: page.title,
    body: page.bodyStart,
  });
  if (risk) throw riskToError(risk);
}

export async function waitForSearchPage(client, { timeoutMs = 25000, shouldStop } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await inspectPage(client);
    throwIfRisk(last);
    if (last.cardCount > 0) return last;
    if (
      last.readyState === 'complete' &&
      /没有找到|暂无|相关职位|换个搜索词|没有更多/.test(last.bodyStart) &&
      Date.now() > deadline - timeoutMs + 4000
    ) {
      return last;
    }
    if (shouldStop?.()) break;
    await interruptibleSleep(700, shouldStop);
  }
  return last;
}

export async function waitForJobDetail(client, { timeoutMs = 25000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    await sleep(650);
    last = await inspectPage(client, { bodyLimit: 6000 });
    throwIfRisk(last);
    if (
      last.btnText !== null ||
      /职位已关闭|该职位已下线|职位不存在|职位已失效|已停止招聘|不太靠谱/.test(last.bodyStart)
    ) {
      return last;
    }
  }
  throw new Error(`职位页没有就绪：${JSON.stringify({ url: last?.url, title: last?.title })}`);
}

export async function extractJobCards(client) {
  return client.evaluate(`(() => {
    const clean = (value) => String(value ?? '').replace(/\\s+/g, ' ').trim();
    return [...document.querySelectorAll('.job-card-wrap')].map((card) => {
      const a = card.querySelector('a.job-name');
      const href = a?.getAttribute('href') || '';
      const tags = [...card.querySelectorAll('.tag-list li')].map((li) => clean(li.innerText));
      const area = clean(card.querySelector('.company-location')?.innerText);
      const text = clean(card.innerText);
      const sizeMatch = text.match(/(\\d+)\\s*[-~至]\\s*(\\d+)\\s*人|\\d+\\s*人以上|\\d+\\s*人以下/);
      return {
        title: clean(a?.innerText),
        url: href ? new URL(href, location.origin).href : '',
        jobId: (href.match(/job_detail\\/([^/]+)\\.html/) || [])[1] || '',
        salary: clean(card.querySelector('.job-salary')?.innerText),
        experience: tags[0] || '',
        degree: tags[1] || '',
        skills: tags.slice(2),
        labels: tags,
        company: clean(card.querySelector('.boss-name')?.innerText),
        area,
        city: (area.split(/[·\\s]/)[0] || '').replace(/市$/u, ''),
        companySize: sizeMatch ? sizeMatch[0] : '',
        companyUrl: card.querySelector('a.boss-info')?.href || '',
      };
    });
  })()`);
}

export async function inspectJobDetail(client) {
  return client.evaluate(`(() => {
     const clean = (value) => String(value ?? '').replace(/\\s+/g, ' ').trim();
     const body = document.body?.innerText || '';
     const btn = document.querySelector('.btn-startchat');
     const isVisible = (el) => {
       if (!el) return false;
       const style = window.getComputedStyle(el);
       const rect = el.getBoundingClientRect();
       return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
     };
     const salaryNode =
       [...document.querySelectorAll('.job-banner .salary, .job-primary .salary, .info-primary .salary')].find(isVisible) ||
       [...document.querySelectorAll('.salary')].find(isVisible);
     const salaryText = clean(salaryNode?.innerText);
     const companyNodes = [...document.querySelectorAll('.company-name')];
     const primaryCompany =
       companyNodes.find((el) => isVisible(el) && !el.closest('[class*="similar-job"]')) ||
       companyNodes.find(isVisible) ||
       null;
     const companyName = clean(primaryCompany?.innerText).replace(/^公司名称\\s*/, '');
     const companyText = [
       '.job-detail .company-info',
       '.job-detail-header .company-info',
       '.sider-company',
       '.company-info',
       '.company-detail',
     ]
       .flatMap((selector) => [...document.querySelectorAll(selector)])
       .filter(isVisible)
       .map((el) => clean(el.innerText))
       .filter(Boolean)
       .join(' ');
    const allSizeText = clean([companyText, body.slice(0, 5000)].join(' '));
    const size = allSizeText.match(/\\d+\\s*[-~至]\\s*\\d+\\s*人|\\d+\\s*人以上|\\d+\\s*人以下/);
    return {
      url: location.href,
      title: document.title,
      bodyStart: body.slice(0, 6000),
      jobTitle: clean(document.querySelector('.job-name, .job-title')?.innerText),
      companyName,
      salaryText,
      companyText,
      companySize: size ? size[0] : '',
      btnText: btn ? btn.innerText.trim() : null,
      closed: /职位已关闭|该职位已下线|职位不存在|职位已失效|已停止招聘|不太靠谱/.test(body.slice(0, 2500)),
    };
  })()`);
}

export async function waitForJobDetailInfo(client, { timeoutMs = 25000, expectedUrl = '' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    await sleep(650);
    last = await inspectJobDetail(client);
    const risk = detectRisk({ url: last.url, title: last.title, body: last.bodyStart });
    if (risk) throw riskToError(risk);
    if (expectedUrl) {
      const expectedPath = new URL(expectedUrl).pathname;
      let actualPath = '';
      try {
        actualPath = new URL(last.url).pathname;
      } catch {
        // Keep waiting while the page is in transition.
      }
      if (actualPath !== expectedPath) continue;
    }
    if (last.btnText !== null || last.closed) return last;
  }
  throw new Error(`职位页没有就绪：${JSON.stringify({ url: last?.url, title: last?.title, expectedUrl })}`);
}

export async function waitForChatPage(client, { timeoutMs = 15000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await inspectPage(client);
    const risk = detectRisk({ url: last.url, title: last.title, body: last.bodyStart });
    if (risk) throw riskToError(risk);
    // 会话列表已加载但没有选中会话时，聊天输入框不会挂载。
    if (last.hasChatInput || last.chatItemCount > 0) return last;
    await sleep(600);
  }
  throw new Error(`聊天页没有就绪：${JSON.stringify({ url: last?.url, title: last?.title })}`);
}

export function normalizeChatText(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[\s·\-_/()（）]/g, '');
}

export async function chatHasConversation(client, company) {
  const target = normalizeChatText(String(company).replace(/(?:\.\.\.|…)+$/, ''));
  return client.evaluate(`(() => {
    const norm = (value) => String(value ?? '').toLowerCase().replace(/[\\s·\\-_/()（）]/g, '');
    const target = ${JSON.stringify(target)};
    return [...document.querySelectorAll('li[role="listitem"]')].some((item) =>
      norm(item.innerText).includes(target)
    );
  })()`);
}

export async function selectConversation(client, company) {
  const target = normalizeChatText(String(company).replace(/(?:\.\.\.|…)+$/, ''));
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const selected = await client.evaluate(`(() => {
      const norm = (value) => String(value ?? '').toLowerCase().replace(/[\\s·\\-_/()（）]/g, '');
      const target = ${JSON.stringify(target)};
      const items = [...document.querySelectorAll('li[role="listitem"]')];
      const item = items.find((el) => {
        const text = norm(el.innerText);
        return text.includes(target);
      });
      if (!item) return false;
      (item.querySelector('.friend-content') || item).click();
      return true;
    })()`);
    if (selected) {
      await sleep(900);
      const active = await client.evaluate(`(() => {
        const el = document.querySelector('li[role="listitem"] .friend-content.selected');
        return el ? el.innerText.replace(/\\s+/g, ' ').slice(0, 180) : '';
      })()`);
      if (normalizeChatText(active).includes(target)) return active;
    }
    if (attempt < 3) {
      await client.send('Page.reload', { ignoreCache: true });
      await sleep(2800);
      const page = await inspectPage(client);
      throwIfRisk(page);
    }
  }
  return null;
}

async function readChatInput(client) {
  return client.evaluate(`(() => {
    const input = document.querySelector('#chat-input');
    const btn = document.querySelector('.btn-send');
    return {
      text: input?.innerText ?? '',
      btnDisabled: btn ? btn.classList.contains('disabled') : null,
      active: document.querySelector('li[role="listitem"] .friend-content.selected')?.innerText?.replace(/\\s+/g, ' ').slice(0, 160) || '',
    };
  })()`);
}

export async function sendChatMessage(client, company, message) {
  const active = await selectConversation(client, company);
  if (!active) throw new Error(`聊天列表找不到会话：${company}`);

  await client.evaluate(`(() => {
    const el = document.querySelector('#chat-input');
    if (!el) return false;
    el.focus();
    const range = document.createRange();
    range.selectNodeContents(el);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    document.execCommand('delete');
    return true;
  })()`);
  await client.send('Input.insertText', { text: message });

  let state = null;
  for (let i = 0; i < 24; i += 1) {
    await sleep(250);
    state = await readChatInput(client);
    if (state.text.includes(message) && state.btnDisabled === false) break;
  }

  if (!state || !state.text.includes(message)) {
    await client.evaluate(`(() => {
      const el = document.querySelector('#chat-input');
      if (!el) return false;
      el.focus();
      const range = document.createRange();
      range.selectNodeContents(el);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      document.execCommand('delete');
      document.execCommand('insertText', false, ${JSON.stringify(message)});
      el.dispatchEvent(new InputEvent('input', {
        bubbles: true,
        data: ${JSON.stringify(message)},
        inputType: 'insertText',
      }));
      return true;
    })()`);
    for (let i = 0; i < 24; i += 1) {
      await sleep(250);
      state = await readChatInput(client);
      if (state.text.includes(message) && state.btnDisabled === false) break;
    }
  }
  if (!state || !state.text.includes(message) || state.btnDisabled !== false) {
    throw new Error(`聊天输入框未就绪：${company}`);
  }
  const target = normalizeChatText(String(company).replace(/(?:\.\.\.|…)+$/, ''));
  if (!normalizeChatText(state.active).includes(target)) {
    throw new Error(`发送前会话已切换（当前：${state.active || '未知'}）`);
  }

  const clicked = await client.evaluate(`(() => {
    const norm = (value) => String(value ?? '').toLowerCase().replace(/[\\s·\\-_/()（）]/g, '');
    const target = ${JSON.stringify(target)};
    const active = document.querySelector('li[role="listitem"] .friend-content.selected');
    if (!active || !norm(active.innerText).includes(target)) {
      return { ok: false, reason: '会话已切换', active: active?.innerText?.slice(0, 120) || '' };
    }
    const btn = document.querySelector('.btn-send');
    if (!btn || btn.classList.contains('disabled')) return { ok: false, reason: '发送按钮不可用' };
    btn.click();
    return { ok: true };
  })()`);
  if (!clicked?.ok) throw new Error(`发送前检查失败：${company}：${clicked?.reason ?? '未知'}`);

  let after = null;
  for (let i = 0; i < 12; i += 1) {
    await sleep(500);
    after = await client.evaluate(`(() => ({
      input: document.querySelector('#chat-input')?.innerText ?? '',
      lastSelf: [...document.querySelectorAll('.message-item.item-myself')]
        .slice(-5)
        .map((el) => el.innerText.replace(/\\s+/g, ' ').slice(0, 400)),
      active: document.querySelector('li[role="listitem"] .friend-content.selected')?.innerText?.replace(/\\s+/g, ' ').slice(0, 160) || '',
    }))()`);
    if (after.lastSelf.some((text) => text.includes(message))) break;
  }
  if (!after || !after.lastSelf.some((text) => text.includes(message))) {
    throw new Error(`消息发送未能确认：${company}`);
  }
  return after;
}

export { RiskError };
