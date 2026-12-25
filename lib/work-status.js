/**
 * CodeBuddy / WorkBuddy → dsh-pet 工作状态桥接（宿主半侧）。
 *
 * DSH Desktop 2.0.3+ 对 webServer 的所有路由（含 /dsh-pet-extend/* 与
 * /dsh-pet-7340/*）加了登录闸门，外部进程裸 HTTP 一律 401。因此本模块在
 * DSH 进程内另起一个仅绑定 127.0.0.1 的独立监听端口，供 hook 直接推送；
 * 写入 dsh-pet 则复用宿主半侧已有的带 Cookie 的 fetchPetApi，失败时由
 * 客户端半侧的浏览器同源请求兜底（见 lib/client.js 的 work-status 投影轮询）。
 *
 * dsh-pet 的 /dsh-pet-7340/work-status 只有一个外部会话槽 api，不做多写者
 * 仲裁；这里在本地维护按来源的状态表，按插件同款优先级聚合出唯一投影：
 *   celebrate（完成动画独占窗口）> waiting > active > terminal > idle
 * 外加强制 TTL，防止宿主被强杀后桌宠永远卡在 working。
 */
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';

export const DEFAULT_HOOK_PORT = 17340;
export const HOOK_PORT_FILE = join(homedir(), '.dsh', 'dsh-pet-extend', 'hook-port.json');
export const VALID_STATES = new Set(['thinking', 'working', 'result', 'waiting', 'success', 'error']);
const ACTIVE_STATES = new Set(['waiting', 'working', 'thinking', 'result']);
const TERMINAL_STATES = new Set(['success', 'error']);
const WAIT_RELEASE_STATES = new Set(['thinking', 'success', 'error']);
const WORK_PRIORITY = { waiting: 60, error: 50, working: 40, thinking: 30, result: 25, success: 20 };
const STATE_LABEL = {
  waiting: '等待确认', working: '正在执行', thinking: '思考中',
  result: '整理结果', success: '任务完成', error: '执行出错',
};
const SOURCE_ORDER = ['WorkBuddy', 'CodeBuddy'];
const TASK_TEXT_MAX = 40;
const MAX_BODY = 8 * 1024;

const DEFAULTS = {
  activeTtl: 900_000,
  terminalKeep: 60_000,
  celebrateMs: 11_000,
  waitHoldMs: 3_000,
  waitTtlMs: 300_000,
};

function trimTask(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  return Array.from(trimmed).slice(0, TASK_TEXT_MAX).join('');
}

function normalizeSource(raw) {
  const source = String(raw ?? '').trim();
  if (!source || source.length > 32 || /[\\/\s<>]/.test(source)) return null;
  if (source === 'CB') return 'CodeBuddy';
  if (source === 'WB') return 'WorkBuddy';
  return source;
}

function prefixOf(source) {
  if (source === 'CodeBuddy') return 'CodeBuddy·';
  if (source === 'WorkBuddy') return 'WorkBuddy·';
  if (source === 'default') return '';
  return `${source}·`;
}

/**
 * 创建多来源状态表与投影调度器。
 * @param {object} options
 * @param {(target: {state: string|null, task: string|null}, rev: number) => Promise<boolean>} options.project
 *   把投影写到 dsh-pet；返回 true 表示宿主侧投递成功，否则留给浏览器同源兜底。
 * @param {(message: string) => void} [options.log]
 * @param {object} [options.config] 覆盖 TTL / 动画窗口（主要用于测试）
 */
export function createWorkStatusRelay({ project = null, log = () => {}, config = {} } = {}) {
  const cfg = { ...DEFAULTS, ...config };
  const table = {
    version: 3,
    sources: Object.create(null),
    seq: 0,
    rev: 0,
    hostDeliveredRev: 0,
    clientDeliveredRev: 0,
    lastTarget: null,
  };
  let stopped = false;
  const timers = new Set();

  function schedule(fn, ms) {
    const timer = setTimeout(() => {
      timers.delete(timer);
      if (!stopped) {
        try { fn(); } catch (err) { log('状态重算异常：' + String(err?.message ?? err)); }
      }
    }, ms);
    timer.unref?.();
    timers.add(timer);
    return timer;
  }

  function prune(now) {
    for (const [source, entry] of Object.entries(table.sources)) {
      if (!entry || !VALID_STATES.has(entry.state)) { delete table.sources[source]; continue; }
      const ttl = entry.state === 'waiting' ? cfg.waitTtlMs
        : TERMINAL_STATES.has(entry.state) ? cfg.terminalKeep : cfg.activeTtl;
      if (!Number.isFinite(entry.ts) || now - entry.ts > ttl) delete table.sources[source];
    }
  }

  function pick(list) {
    return list.slice().sort((a, b) =>
      (WORK_PRIORITY[b.state] ?? 0) - (WORK_PRIORITY[a.state] ?? 0)
      || (b.ts ?? 0) - (a.ts ?? 0)
      || (b.seq ?? 0) - (a.seq ?? 0))[0];
  }

  function sourceNames(list) {
    return list.map((e) => e.source).sort((a, b) => {
      const ia = SOURCE_ORDER.indexOf(a), ib = SOURCE_ORDER.indexOf(b);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.localeCompare(b);
    }).join('/');
  }

  function aggregate(now = Date.now()) {
    prune(now);
    const entries = Object.entries(table.sources)
      .filter(([, e]) => VALID_STATES.has(e?.state))
      .map(([source, e]) => ({
        source, state: e.state, task: e.task, ts: e.ts, seq: e.seq,
      }));
    const active = entries.filter((e) => ACTIVE_STATES.has(e.state));
    const terminal = entries.filter((e) => TERMINAL_STATES.has(e.state));
    const waiting = entries.filter((e) => e.state === 'waiting');
    const celebrating = terminal.filter((e) => now - e.ts < cfg.celebrateMs);
    let winner = null;
    let phase = 'idle';
    if (celebrating.length) { winner = pick(celebrating); phase = 'celebrate'; }
    else if (waiting.length) { winner = pick(waiting); phase = 'waiting'; }
    else if (active.length) { winner = pick(active); phase = 'active'; }
    else if (terminal.length) { winner = pick(terminal); phase = 'terminal'; }
    if (!winner) return { state: null, task: null, activeCount: 0, phase };

    let task;
    if (phase === 'waiting') task = trimTask(`${sourceNames(waiting)}·等待确认`);
    else if (phase === 'active' && active.length > 1) {
      task = trimTask(`${sourceNames(active)}·${STATE_LABEL[winner.state] ?? ''}`);
    } else task = trimTask(`${prefixOf(winner.source)}${winner.task ?? STATE_LABEL[winner.state] ?? ''}`);
    return { state: winner.state, task, activeCount: active.length, phase };
  }

  function snapshot() {
    const p = table.lastTarget ?? aggregate();
    return {
      ok: true,
      rev: table.rev,
      state: p.state,
      task: p.task,
      activeCount: p.activeCount,
      phase: p.phase,
      delivered: table.hostDeliveredRev >= table.rev || table.clientDeliveredRev >= table.rev,
      sources: Object.fromEntries(Object.entries(table.sources).map(([k, v]) => [k, {
        state: v.state, task: v.task, ts: v.ts,
      }])),
    };
  }

  function markDelivered(rev, by = 'client') {
    const n = Number(rev);
    if (!Number.isFinite(n) || n <= 0) return snapshot();
    const field = by === 'host' ? 'hostDeliveredRev' : 'clientDeliveredRev';
    if (n > table[field]) table[field] = n;
    return snapshot();
  }

  async function deliver(target, rev) {
    if (typeof project !== 'function') return;
    try {
      const ok = await project(target, rev);
      if (ok) markDelivered(rev, 'host');
    } catch (err) {
      log('宿主侧投影失败（等待浏览器兜底）：' + String(err?.message ?? err));
    }
  }

  function scheduleReap(source, ts, kind) {
    if (kind === 'waiting') {
      schedule(() => {
        const entry = table.sources[source];
        if (!entry || entry.ts !== ts || entry.state !== 'waiting' || !entry.pending) return;
        const pending = entry.pending;
        table.sources[source] = { state: pending.state, task: pending.task, ts: Date.now(), seq: ++table.seq };
        recompute();
      }, cfg.waitHoldMs);
      return;
    }
    if (kind === 'active') {
      // 宿主被强杀时不会再发 idle：按心跳 TTL 自动清掉，避免永远卡在 working。
      schedule(() => {
        const entry = table.sources[source];
        if (!entry || entry.ts !== ts) return;
        prune(Date.now());
        recompute();
      }, cfg.activeTtl + 60);
      return;
    }
    // 终态两拍：播完完成动画后切回仍在跑的来源；终态保留到期后清条目回空闲。
    schedule(() => recompute(), cfg.celebrateMs + 60);
    schedule(() => {
      const entry = table.sources[source];
      if (!entry || entry.ts !== ts || !TERMINAL_STATES.has(entry.state)) return;
      delete table.sources[source];
      recompute();
    }, cfg.terminalKeep + 60);
  }

  function recompute() {
    const target = aggregate();
    const prev = table.lastTarget;
    if (prev && prev.state === target.state && prev.task === target.task) return;
    table.lastTarget = target;
    const rev = ++table.rev;
    void deliver(target, rev);
  }

  function applyEvent({ source, state, task }) {
    const key = normalizeSource(source);
    if (!key) return { ok: false, reason: 'invalid-source' };
    const next = state === null || state === '' || state === 'idle' ? null : state;
    if (next !== null && !VALID_STATES.has(next)) return { ok: false, reason: 'invalid-state' };
    const text = trimTask(task);
    const now = Date.now();
    prune(now);
    if (next === null) {
      delete table.sources[key];
    } else {
      table.seq += 1;
      const prev = table.sources[key];
      const holding = prev?.state === 'waiting'
        && Number.isFinite(prev.holdUntil) && now < prev.holdUntil
        && next !== 'waiting' && !WAIT_RELEASE_STATES.has(next);
      if (holding) {
        table.sources[key] = {
          ...prev, seq: table.seq,
          pending: { state: next, task: text, ts: now },
        };
      } else {
        const entry = { state: next, task: text, ts: now, seq: table.seq };
        if (next === 'waiting') entry.holdUntil = now + cfg.waitHoldMs;
        table.sources[key] = entry;
      }
    }
    recompute();
    const snap = snapshot();
    if (next !== null && table.sources[key]?.ts === now) {
      scheduleReap(key, now, next === 'waiting' ? 'waiting' : TERMINAL_STATES.has(next) ? 'terminal' : 'active');
    }
    return { ok: true, ...snap };
  }

  function stop() {
    stopped = true;
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
  }

  return { applyEvent, aggregate, snapshot, markDelivered, stop, config: cfg };
}

function readBody(req, limit) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) { tooLarge = true; return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) { resolve(null); return; }
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { resolve(null); }
    });
    req.on('error', () => resolve(null));
  });
}

function reply(res, status, body) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

/**
 * 在 DSH 进程内起一个独立的本机监听端口，供 CodeBuddy/WorkBuddy hook 直接 POST。
 * 端口与一次性 token 写入 portFile（默认 ~/.dsh/dsh-pet-extend/hook-port.json），
 * 避免 hook 每次去猜 DSH 的随机端口，也避免同机其它进程误写桌宠状态。
 */
export function createHookServer(relay, {
  host = '127.0.0.1',
  port = DEFAULT_HOOK_PORT,
  portFile = HOOK_PORT_FILE,
  token = randomBytes(16).toString('hex'),
  log = () => {},
} = {}) {
  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const pathname = url.pathname.replace(/\/+$/, '') || '/';
      if (req.method === 'GET' && (pathname === '/health' || pathname === '/state')) {
        reply(res, 200, { ...relay.snapshot(), port: server.address()?.port ?? null });
        return;
      }
      if (req.method !== 'POST' || pathname !== '/work-status') {
        reply(res, 404, { ok: false, reason: 'not-found' });
        return;
      }
      const body = await readBody(req, MAX_BODY);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        reply(res, 400, { ok: false, reason: 'bad-json' });
        return;
      }
      const supplied = String(req.headers['x-dsh-pet-extend-token'] ?? '')
        || url.searchParams.get('token') || body.token;
      if (token && supplied !== token) {
        reply(res, 401, { ok: false, reason: 'unauthorized' });
        return;
      }
      const result = relay.applyEvent({ source: body.source, state: body.state, task: body.task });
      reply(res, result.ok === false ? 400 : 200, result);
    })().catch((err) => {
      log('Hook 接口异常：' + String(err?.message ?? err));
      reply(res, 500, { ok: false, reason: 'internal-error' });
    });
  });
  server.unref?.();

  let boundPort = null;
  let fileWritten = false;

  async function start() {
    const candidates = port > 0
      ? Array.from({ length: 10 }, (_, i) => port + i)
      : [0];
    for (const candidate of candidates) {
      try {
        await new Promise((resolve, reject) => {
          const onError = (err) => { server.removeListener('listening', onListen); reject(err); };
          const onListen = () => { server.removeListener('error', onError); resolve(); };
          server.once('error', onError);
          server.once('listening', onListen);
          server.listen(candidate, host);
        });
        boundPort = server.address()?.port ?? candidate;
        break;
      } catch (err) {
        if (err?.code !== 'EADDRINUSE') throw err;
      }
    }
    if (!boundPort) throw new Error('无法绑定 hook 监听端口');
    try {
      mkdirSync(dirname(portFile), { recursive: true });
      writeFileSync(portFile, JSON.stringify({ host, port: boundPort, token, ts: Date.now() }));
      fileWritten = true;
    } catch (err) {
      log('Hook 端口文件写入失败：' + String(err?.message ?? err));
    }
    log(`状态桥接 Hook 接口就绪：http://${host}:${boundPort}/work-status（${portFile}）`);
    return boundPort;
  }

  async function stop() {
    if (fileWritten) {
      try {
        const current = JSON.parse(readFileSync(portFile, 'utf8'));
        if (current?.port === boundPort && current?.token === token) unlinkSync(portFile);
      } catch { /* 文件已被外部清理 */ }
    }
    if (server.listening) await new Promise((resolve) => server.close(() => resolve()));
  }

  return { server, start, stop, get port() { return boundPort; }, token, portFile };
}
