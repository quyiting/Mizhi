async function fetchJson(url, { timeoutMs = 4000, ...options } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

export async function getBrowserVersion(port, timeoutMs = 2500) {
  try {
    return await fetchJson(`http://127.0.0.1:${port}/json/version`, { timeoutMs });
  } catch {
    return null;
  }
}

export async function listTargets(port, timeoutMs = 4000) {
  return fetchJson(`http://127.0.0.1:${port}/json/list`, { timeoutMs });
}

export function isHeadlessVersion(version) {
  const text = [
    version?.['User-Agent'],
    version?.userAgent,
    version?.Browser,
    version?.browser,
  ]
    .filter(Boolean)
    .join(' ');
  return /HeadlessChrome|headless/i.test(text);
}

export class CDPClient {
  static connect(wsUrl, { timeoutMs = 7000 } = {}) {
    if (typeof WebSocket === 'undefined') {
      return Promise.reject(new Error('当前 Node 没有内置 WebSocket，请使用 Node 22 或更高版本'));
    }
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {
          // ignore
        }
        reject(new Error('连接 Chrome CDP 超时'));
      }, timeoutMs);

      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve(new CDPClient(ws));
      });
      ws.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error('无法连接 Chrome CDP WebSocket'));
      });
    });
  }

  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.closed = false;

    ws.addEventListener('message', (event) => {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!message.id) return;
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) {
        pending.reject(new Error(`${pending.method}: ${message.error.message ?? 'CDP 错误'}`));
      } else {
        pending.resolve(message.result ?? {});
      }
    });

    ws.addEventListener('close', () => {
      this.closed = true;
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error('Chrome CDP 连接已关闭'));
      }
      this.pending.clear();
    });
  }

  send(method, params = {}, timeoutMs = 15000) {
    if (this.closed) return Promise.reject(new Error('Chrome CDP 连接已关闭'));
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method}: CDP 调用超时`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  async evaluate(expression, { awaitPromise = true, returnByValue = true } = {}) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue,
    });
    if (result.exceptionDetails) {
      const description =
        result.exceptionDetails.exception?.description ??
        result.exceptionDetails.text ??
        '浏览器执行脚本出错';
      throw new Error(description);
    }
    return result.result?.value;
  }

  close() {
    if (this.closed) return;
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}
