// ═══════════════════════════════════════════════════════════════
//  CAPTCHA SOLVER — Ultimate Edition
//  Merged best of l.js + server.js
//  • Enterprise v3/v2/v2_invisible support with full retry logic
//  • Proxy pool (per-proxy browser instances)
//  • Docker-ready (headless: true, Xvfb disabled)
//  • Auto browser recovery on disconnect
//  • Dashboard, stats, logs, token history
// ═══════════════════════════════════════════════════════════════

'use strict';

const { connect } = require('puppeteer-real-browser');
const express = require('express');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(express.json());

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ─── API Key Auth (optional) ──────────────────────────────────
// Set API_KEY env variable to enable auth, leave empty to disable
const API_KEY = process.env.API_KEY || null;

function authMiddleware(req, res, next) {
  // Skip auth for dashboard, health, stats (read-only)
  const openRoutes = ['/dashboard', '/health', '/stats', '/logs', '/errors', '/tokens', '/queue'];
  if (!API_KEY || openRoutes.includes(req.path)) return next();
  const key = req.headers['x-api-key'] || req.query.api_key;
  if (key === API_KEY) return next();
  return res.status(401).json({ ok: false, error: 'Unauthorized — invalid API key' });
}

app.use(authMiddleware);

// ─── Config ───────────────────────────────────────────────────
const CONFIG = {
  port:           Number(process.env.PORT)            || 5001,
  maxLogs:        Number(process.env.MAX_LOGS)        || 500,
  chromePath:     process.env.CHROME_PATH             || '/usr/bin/chromium',
  maxQueueSize:   Number(process.env.MAX_QUEUE_SIZE)  || 500,
  maxConcurrent:  Number(process.env.MAX_CONCURRENT)  || 10,
  batchSize:      Number(process.env.BATCH_SIZE)      || 10,
  headless:       process.env.HEADLESS !== 'false',        // true in Docker, false locally
  disableXvfb:    process.env.DISABLE_XVFB !== 'false',   // true in Docker
};

// ─── Stats ────────────────────────────────────────────────────
const stats = {
  total: 0, success: 0, failed: 0,
  times: [], logs: [],
  byType: { v3: 0, enterprise: 0, v2: 0, v2_invisible: 0 },
  startTime: Date.now(), lastSolve: null, ngrokUrl: null,
  tokenHistory: [], errorHistory: [],
  totalQueued: 0, totalBatches: 0,
};

// ─── Logger ───────────────────────────────────────────────────
function log(type, msg) {
  const entry = { time: new Date().toISOString(), type, msg };
  console.log(`[${entry.time}] [${type}] ${msg}`);
  stats.logs.unshift(entry);
  if (stats.logs.length > CONFIG.maxLogs) stats.logs.pop();
  if (type === 'ERROR') {
    stats.errorHistory.unshift(entry);
    if (stats.errorHistory.length > 50) stats.errorHistory.pop();
  }
}

// ─── Solve Queue ──────────────────────────────────────────────
class SolveQueue {
  constructor() { this.queue = []; this.processing = 0; }
  add(task) {
    return new Promise((resolve, reject) => {
      if (this.queue.length >= CONFIG.maxQueueSize)
        return reject(new Error('Queue full'));
      this.queue.push({ task, resolve, reject });
      stats.totalQueued++;
      log('INFO', `Queued. Size: ${this.queue.length}`);
      this.process();
    });
  }
  async process() {
    if (this.processing >= CONFIG.maxConcurrent || !this.queue.length) return;
    this.processing++;
    const { task, resolve, reject } = this.queue.shift();
    try { resolve(await task()); } catch (e) { reject(e); }
    finally { this.processing--; this.process(); }
  }
}

const solveQueue = new SolveQueue();

// ─── Browser Pool (per-proxy) ─────────────────────────────────
// 'default' key = no proxy; each unique proxy gets its own browser
const browserPool = new Map();

function proxyKey(proxy) {
  if (!proxy || !proxy.server) return 'default';
  return `${proxy.server}|${proxy.username || ''}|${proxy.password || ''}`;
}

async function getBrowser(proxy = null) {
  const key = proxyKey(proxy);
  let entry = browserPool.get(key);

  if (entry?.browser) return entry.browser;
  if (entry?.launching) return new Promise(r => entry.queue.push(r));

  entry = { browser: null, launching: true, queue: [] };
  browserPool.set(key, entry);

  const proxyLabel = key === 'default' ? 'none' : proxy.server;
  log('INFO', `Launching browser (proxy: ${proxyLabel})...`);

  const extraArgs = [
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    '--no-zygote',
    '--single-process',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=VizDisplayCompositor,TranslateUI',
    '--disable-software-rasterizer',
    '--ignore-certificate-errors',
    '--disable-extensions',
    '--mute-audio',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--disable-ipc-flooding-protection',
    '--window-size=1280,720',
    '--user-data-dir=/tmp/chrome-data',
    ...(proxy?.server ? [`--proxy-server=${proxy.server}`] : []),
  ];

  try {
    const result = await connect({
      headless: CONFIG.headless,
      disableXvfb: CONFIG.disableXvfb,
      customConfig: {
        chromePath: CONFIG.chromePath,
        chromiumSandbox: false,
        protocolTimeout: 180000,
        additionalArgs: extraArgs,
      },
    });

    entry.browser = result.browser;

    entry.browser.on('disconnected', async () => {
      log('WARN', `Browser disconnected (proxy: ${proxyLabel}) — recovering...`);
      browserPool.delete(key);
      setTimeout(async () => {
        try { await getBrowser(proxy); log('SUCCESS', 'Recovered!'); }
        catch (e) { log('ERROR', `Recovery failed: ${e.message}`); }
      }, 2000);
    });

    log('SUCCESS', `Browser ready! (proxy: ${proxyLabel})`);
  } catch (err) {
    entry.launching = false;
    browserPool.delete(key);
    entry.queue.forEach(r => r(null));
    entry.queue = [];
    throw err;
  }

  entry.launching = false;
  entry.queue.forEach(r => r(entry.browser));
  entry.queue = [];
  return entry.browser;
}

// ─── Enterprise: inject script with retry + backoff ───────────
async function injectEnterpriseScript(page, siteKey, maxRetries = 3) {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    log('INFO', `Enterprise inject attempt ${attempt}/${maxRetries}`);
    try {
      await page.evaluate((sk) => new Promise((res, rej) => {
        const old = document.querySelector('script[src*="recaptcha/enterprise"]');
        if (old) old.remove();
        if (window.grecaptcha) delete window.grecaptcha;

        const s = document.createElement('script');
        s.src = `https://www.google.com/recaptcha/enterprise.js?render=${sk}`;
        s.onload = res;
        s.onerror = () => rej(new Error('Enterprise script load failed'));
        document.head.appendChild(s);
      }), siteKey);

      await page.waitForFunction(
        () => typeof window.grecaptcha !== 'undefined' &&
              typeof window.grecaptcha.enterprise !== 'undefined' &&
              typeof window.grecaptcha.enterprise.execute === 'function',
        { timeout: 25000, polling: 150 }
      );

      // Wait for enterprise ready()
      await page.evaluate(() => new Promise((res, rej) => {
        const t = setTimeout(() => rej(new Error('ready() timeout')), 10000);
        try {
          window.grecaptcha.enterprise.ready(() => { clearTimeout(t); res(); });
        } catch (e) { clearTimeout(t); rej(e); }
      }));

      log('SUCCESS', `Enterprise script ready on attempt ${attempt}`);
      return true;

    } catch (err) {
      log('WARN', `Enterprise inject attempt ${attempt} failed: ${err.message}`);
      if (attempt < maxRetries) {
        await sleep(1500 * attempt);
        try { await page.reload({ waitUntil: 'domcontentloaded', timeout: 20000 }); } catch {}
      } else {
        throw new Error(`Enterprise script failed after ${maxRetries} attempts: ${err.message}`);
      }
    }
  }
}

// ─── Enterprise: execute token with retry ─────────────────────
async function executeEnterpriseToken(page, siteKey, action, maxRetries = 2) {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const token = await page.evaluate((sk, act) => {
        return new Promise((resolve, reject) => {
          const t = setTimeout(() => reject(new Error('execute() timed out')), 15000);
          try {
            window.grecaptcha.enterprise.ready(() => {
              window.grecaptcha.enterprise.execute(sk, { action: act })
                .then(tok => { clearTimeout(t); resolve(tok); })
                .catch(e  => { clearTimeout(t); reject(e); });
            });
          } catch (e) { clearTimeout(t); reject(e); }
        });
      }, siteKey, action);

      if (!token || token.length < 20) throw new Error('Invalid token received');
      return token;

    } catch (err) {
      log('WARN', `Enterprise execute attempt ${attempt} failed: ${err.message}`);
      if (attempt < maxRetries) await sleep(1000);
      else throw err;
    }
  }
}

// ─── Main Solver ──────────────────────────────────────────────
async function solveOne(url, siteKey, action, type = 'v3', proxy = null) {
  const browser = await getBrowser(proxy);
  const page = await browser.newPage();
  const t1 = Date.now();

  try {
    if (proxy?.username) {
      await page.authenticate({ username: proxy.username, password: proxy.password || '' });
    }

    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    } catch (e) {
      log('WARN', `goto timeout — continuing: ${e.message.slice(0, 60)}`);
    }

    // Set realistic user agent
    await page.setUserAgent(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
    );

    // Set extra headers to look more human
    await page.setExtraHTTPHeaders({
      'Accept-Language': 'en-US,en;q=0.9',
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
    });

    // Override webdriver flag
    await page.evaluateOnNewDocument(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
      Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4, 5] });
      Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en'] });
      window.chrome = { runtime: {} };
    });

    // Human-like mouse movement
    await page.mouse.move(100 + Math.random()*200, 200 + Math.random()*200, { steps: 10 });
    await sleep(200 + Math.random()*300);
    await page.mouse.move(400 + Math.random()*200, 300 + Math.random()*100, { steps: 12 });
    await sleep(100 + Math.random()*200);
    try { await page.evaluate(() => window.scrollBy(0, 100 + Math.random()*150)); } catch {}
    await sleep(300 + Math.random()*400);

    let token;

    // ── v2 / v2_invisible ──
    if (type === 'v2' || type === 'v2_invisible') {
      await page.evaluate((sk, inv) => new Promise((res, rej) => {
        const s = document.createElement('script');
        s.src = 'https://www.google.com/recaptcha/api.js';
        s.onload = () => {
          const d = document.createElement('div');
          d.className = 'g-recaptcha';
          d.dataset.sitekey = sk;
          if (inv) d.dataset.size = 'invisible';
          document.body.appendChild(d);
          res();
        };
        s.onerror = rej;
        document.head.appendChild(s);
      }), siteKey, type === 'v2_invisible');

      await page.waitForFunction(
        () => window.grecaptcha && typeof window.grecaptcha.getResponse === 'function',
        { timeout: 15000, polling: 100 }
      );

      token = await page.evaluate(() => new Promise(res => {
        const c = setInterval(() => {
          const r = grecaptcha.getResponse();
          if (r) { clearInterval(c); res(r); }
        }, 200);
        setTimeout(() => { clearInterval(c); res(null); }, 30000);
      }));

    // ── Enterprise ──
    } else if (type === 'enterprise') {
      await injectEnterpriseScript(page, siteKey);
      token = await executeEnterpriseToken(page, siteKey, action);

    // ── v3 (default) ──
    } else {
      await page.evaluate((sk) => new Promise((res, rej) => {
        if (window.grecaptcha) return res();
        const s = document.createElement('script');
        s.src = `https://www.google.com/recaptcha/api.js?render=${sk}`;
        s.onload = res;
        s.onerror = rej;
        document.head.appendChild(s);
      }), siteKey);

      await page.waitForFunction(
        () => window.grecaptcha && typeof window.grecaptcha.execute === 'function',
        { timeout: 15000, polling: 100 }
      );

      token = await page.evaluate((sk, act) => {
        return new Promise((resolve, reject) => {
          grecaptcha.ready(() =>
            grecaptcha.execute(sk, { action: act }).then(resolve).catch(reject)
          );
        });
      }, siteKey, action);
    }

    if (!token || token.length < 20) throw new Error('Invalid token received');

    const elapsed = Date.now() - t1;
    stats.times.push(elapsed);
    if (stats.times.length > 100) stats.times.shift();
    stats.success++;
    stats.total++;
    stats.byType[type] = (stats.byType[type] || 0) + 1;
    stats.lastSolve = new Date().toISOString();
    stats.tokenHistory.unshift({ time: stats.lastSolve, type, elapsed, token: token.substring(0, 20) + '...' });
    if (stats.tokenHistory.length > 50) stats.tokenHistory.pop();
    log('SUCCESS', `Solved [${type}] in ${elapsed}ms`);
    return token;

  } catch (err) {
    stats.failed++;
    stats.total++;
    log('ERROR', `Failed [${type}]: ${err.message}`);
    throw err;
  } finally {
    try { await page.close(); } catch {}
  }
}

function solveQueued(url, sk, action, type, proxy) {
  return solveQueue.add(() => solveOne(url, sk, action, type, proxy));
}

// ─── Proxy Parser ─────────────────────────────────────────────
// Accepts:
//   { server, username, password }
//   "host:port"
//   "host:port:user:pass"
//   "http://user:pass@host:port"
function parseProxy(input) {
  if (!input) return null;
  if (typeof input === 'object') return input.server ? input : null;
  if (typeof input !== 'string') return null;
  const str = input.trim();
  if (!str) return null;

  const urlMatch = str.match(/^(\w+):\/\/(?:([^:@]+):([^@]+)@)?(.+)$/);
  if (urlMatch) {
    const [, scheme, user, pass, hostport] = urlMatch;
    return { server: `${scheme}://${hostport}`, username: user || null, password: pass || null };
  }

  const parts = str.split(':');
  if (parts.length === 4) {
    const [host, port, user, pass] = parts;
    return { server: `http://${host}:${port}`, username: user, password: pass };
  }
  if (parts.length === 2) {
    const [host, port] = parts;
    return { server: `http://${host}:${port}`, username: null, password: null };
  }
  return null;
}

// ─── Ngrok ────────────────────────────────────────────────────
async function startNgrok() {
  try {
    const np = path.join(process.env.HOME || '/root', 'ngrok');
    if (!fs.existsSync(np)) { log('WARN', 'Ngrok not found — skipping'); return; }
    log('INFO', 'Starting ngrok...');
    spawn(np, ['http', CONFIG.port.toString()], { detached: false });
    await sleep(3000);
    const r = await fetch('http://127.0.0.1:4040/api/tunnels').catch(() => null);
    if (r) {
      const d = await r.json();
      const u = d?.tunnels?.[0]?.public_url;
      if (u) { stats.ngrokUrl = u; log('SUCCESS', `Ngrok tunnel: ${u}`); }
    }
  } catch (e) { log('WARN', `Ngrok error: ${e.message}`); }
}

// ─── Routes ───────────────────────────────────────────────────

// Single solve
app.post('/solve', async (req, res) => {
  const { url, siteKey, action = 'submit', type = 'v3', proxy } = req.body;
  if (!url || !siteKey) return res.json({ ok: false, error: 'url and siteKey required' });
  const px = parseProxy(proxy);
  log('INFO', `Request [${type}]${px ? ` via ${px.server}` : ''}`);
  try {
    const token = await solveQueued(url, siteKey, action, type, px);
    res.json({ ok: true, token, type });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

// Bulk solve (parallel)
app.post('/solve/bulk', async (req, res) => {
  const { url, siteKey, action = 'submit', count = 2, type = 'v3', proxy } = req.body;
  const px = parseProxy(proxy);
  try {
    const tokens = await Promise.all(
      Array.from({ length: Math.min(count, 10) }, () => solveQueued(url, siteKey, action, type, px))
    );
    res.json({ ok: true, tokens, type });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

// Batch solve (chunked with delay)
app.post('/solve/batch', async (req, res) => {
  const {
    url, siteKey, action = 'submit', type = 'v3',
    total = 5, batchSize = CONFIG.batchSize, delayMs = 1000, proxy,
  } = req.body;
  const px = parseProxy(proxy);
  stats.totalBatches++;
  const results = [];
  const chunks = Math.ceil(total / batchSize);
  for (let b = 0; b < chunks; b++) {
    const size = Math.min(batchSize, total - b * batchSize);
    try {
      const batch = await Promise.all(
        Array.from({ length: size }, () => solveQueued(url, siteKey, action, type, px))
      );
      results.push(...batch.map(t => ({ ok: true, token: t })));
    } catch (e) {
      results.push({ ok: false, error: e.message });
    }
    if (b < chunks - 1) await sleep(delayMs);
  }
  res.json({ ok: true, total: results.length, results });
});

// Stats
app.get('/stats', (req, res) => {
  const avg = stats.times.length
    ? Math.round(stats.times.reduce((a, b) => a + b, 0) / stats.times.length)
    : 0;
  res.json({
    total: stats.total, success: stats.success, failed: stats.failed,
    successRate: stats.total ? ((stats.success / stats.total) * 100).toFixed(1) + '%' : '0%',
    avgTime: (avg / 1000).toFixed(1) + 's',
    byType: stats.byType,
    uptime: Math.round((Date.now() - stats.startTime) / 1000) + 's',
    queue: { size: solveQueue.queue.length, processing: solveQueue.processing },
    browsers: browserPool.size,
    ram: (process.memoryUsage().rss / 1024 / 1024).toFixed(1) + 'MB',
    ngrokUrl: stats.ngrokUrl,
  });
});

// Health
app.get('/health', (req, res) => res.json({
  ok: true,
  browsers: browserPool.size,
  browserKeys: Array.from(browserPool.keys()),
  uptime: Math.round((Date.now() - stats.startTime) / 1000) + 's',
  queue: solveQueue.queue.length,
  processing: solveQueue.processing,
  ram: (process.memoryUsage().rss / 1024 / 1024).toFixed(1) + 'MB',
}));

app.get('/queue',  (req, res) => res.json({ size: solveQueue.queue.length, processing: solveQueue.processing, maxConcurrent: CONFIG.maxConcurrent, total: stats.totalQueued }));
app.get('/logs',   (req, res) => res.json(stats.logs));
app.get('/tokens', (req, res) => res.json(stats.tokenHistory));
app.get('/errors', (req, res) => res.json(stats.errorHistory));

// Browser controls
app.delete('/browser/reset', async (req, res) => {
  for (const [, entry] of browserPool) {
    try { if (entry.browser) await entry.browser.close(); } catch {}
  }
  browserPool.clear();
  log('WARN', 'All browsers reset');
  res.json({ ok: true });
});

app.post('/browser/restart', async (req, res) => {
  for (const [, entry] of browserPool) {
    try { if (entry.browser) await entry.browser.close(); } catch {}
  }
  browserPool.clear();
  await getBrowser(null);
  res.json({ ok: true });
});

// ─── Dashboard ────────────────────────────────────────────────
app.get('/dashboard', (req, res) => {
  const avg       = stats.times.length ? (stats.times.reduce((a, b) => a + b, 0) / stats.times.length / 1000).toFixed(1) : 0;
  const uptime    = Math.round((Date.now() - stats.startTime) / 1000);
  const rate      = stats.total ? ((stats.success / stats.total) * 100).toFixed(1) : 0;
  const rt        = stats.times.slice(-24);
  const mt        = rt.length ? Math.max(...rt) : 1;
  const ram       = (process.memoryUsage().rss / 1024 / 1024).toFixed(0);
  const bestTime  = stats.times.length ? (Math.min(...stats.times) / 1000).toFixed(1) : '—';
  const worstTime = stats.times.length ? (Math.max(...stats.times) / 1000).toFixed(1) : '—';
  const queuePct  = Math.round((solveQueue.queue.length / CONFIG.maxQueueSize) * 100);
  const concPct   = Math.round((solveQueue.processing / CONFIG.maxConcurrent) * 100);
  const online    = browserPool.size > 0;

  const typeColors = { v3: '#6c8ef5', enterprise: '#f5a623', v2: '#50e3c2', v2_invisible: '#bd10e0' };

  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>CAPTCHA Solver</title>
  <meta http-equiv="refresh" content="3">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link href="https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500;600&family=IBM+Plex+Sans:wght@400;500;600&display=swap" rel="stylesheet">
  <style>
    :root {
      --bg:#0d0d10;--surface:#13131a;--surface2:#1a1a24;--border:#2a2a3a;
      --text:#e0e0f0;--muted:#606080;--green:#3ddc84;--red:#ff5c5c;
      --blue:#6c8ef5;--orange:#f5a623;--purple:#bd10e0;--teal:#50e3c2;
      --glow-g:0 0 12px #3ddc8455;--glow-r:0 0 12px #ff5c5c55;--glow-b:0 0 12px #6c8ef555;
    }
    *,*::before,*::after{box-sizing:border-box;margin:0;padding:0}
    body{font-family:'IBM Plex Sans',sans-serif;background:var(--bg);color:var(--text);min-height:100vh;padding:16px}
    .header{display:flex;align-items:center;justify-content:space-between;margin-bottom:18px;flex-wrap:wrap;gap:10px}
    .header-left{display:flex;align-items:center;gap:12px}
    .logo{font-family:'IBM Plex Mono',monospace;font-size:1.15rem;font-weight:600;letter-spacing:.08em}
    .logo span{color:var(--green)}
    .pill{font-family:'IBM Plex Mono',monospace;font-size:.62rem;padding:3px 9px;border-radius:20px;letter-spacing:.1em;font-weight:500}
    .pill-green{background:#3ddc8420;color:var(--green);border:1px solid #3ddc8440}
    .pill-red{background:#ff5c5c20;color:var(--red);border:1px solid #ff5c5c40}
    .status-row{font-family:'IBM Plex Mono',monospace;font-size:.65rem;color:var(--muted);display:flex;gap:14px;flex-wrap:wrap}
    .status-row b{color:var(--text)}
    .ngrok-bar{background:var(--surface);border:1px solid var(--border);border-left:3px solid var(--blue);border-radius:6px;padding:8px 12px;margin-bottom:14px;font-family:'IBM Plex Mono',monospace;font-size:.68rem;color:var(--muted);display:flex;align-items:center;gap:8px}
    .ngrok-bar a{color:var(--blue);text-decoration:none}
    .grid-6{display:grid;grid-template-columns:repeat(6,1fr);gap:8px;margin-bottom:12px}
    .grid-2{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:12px}
    @media(max-width:700px){.grid-6{grid-template-columns:repeat(3,1fr)}}
    @media(max-width:420px){.grid-6{grid-template-columns:repeat(2,1fr)}}
    .card{background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:12px 10px;text-align:center;position:relative;overflow:hidden}
    .card::after{content:'';position:absolute;bottom:0;left:0;right:0;height:2px;background:var(--accent,var(--border));opacity:.6}
    .card-val{font-family:'IBM Plex Mono',monospace;font-size:1.35rem;font-weight:600;line-height:1;margin-bottom:5px;color:var(--accent,var(--text))}
    .card-lbl{font-size:.58rem;color:var(--muted);letter-spacing:.12em;text-transform:uppercase}
    .section{background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:14px;margin-bottom:12px}
    .section-title{font-family:'IBM Plex Mono',monospace;font-size:.65rem;color:var(--muted);letter-spacing:.14em;text-transform:uppercase;margin-bottom:12px;padding-bottom:8px;border-bottom:1px solid var(--border);display:flex;align-items:center;gap:6px}
    .dot-icon{width:6px;height:6px;border-radius:50%;background:var(--accent-dot,var(--muted))}
    .prog-row{display:flex;align-items:center;gap:10px;margin-bottom:8px}
    .prog-label{font-family:'IBM Plex Mono',monospace;font-size:.62rem;min-width:80px;color:var(--muted)}
    .prog-track{flex:1;height:6px;background:var(--surface2);border-radius:4px;overflow:hidden}
    .prog-fill{height:100%;border-radius:4px;transition:width .3s}
    .prog-count{font-family:'IBM Plex Mono',monospace;font-size:.62rem;color:var(--text);min-width:22px;text-align:right}
    .chart-wrap{display:flex;align-items:flex-end;gap:3px;height:52px;padding-top:4px}
    .chart-bar{flex:1;border-radius:3px 3px 0 0;min-height:3px;opacity:.7;transition:opacity .2s}
    .chart-bar:hover{opacity:1}
    .gauge-row{display:flex;gap:10px}
    .gauge-item{flex:1}
    .gauge-label{font-size:.6rem;color:var(--muted);margin-bottom:4px;letter-spacing:.08em}
    .gauge-track{height:8px;background:var(--surface2);border-radius:5px;overflow:hidden}
    .gauge-fill{height:100%;border-radius:5px;background:linear-gradient(90deg,var(--green),var(--teal))}
    .gauge-fill.warn{background:linear-gradient(90deg,var(--orange),var(--red))}
    .gauge-val{font-family:'IBM Plex Mono',monospace;font-size:.62rem;color:var(--text);margin-top:3px;text-align:right}
    .scroll-box{max-height:160px;overflow-y:auto;scrollbar-width:thin;scrollbar-color:var(--border) transparent}
    .scroll-box::-webkit-scrollbar{width:4px}
    .scroll-box::-webkit-scrollbar-thumb{background:var(--border);border-radius:4px}
    .log-row{display:flex;gap:8px;padding:4px 0;border-bottom:1px solid #ffffff08;font-family:'IBM Plex Mono',monospace;font-size:.63rem;align-items:flex-start}
    .log-time{color:var(--muted);min-width:62px;flex-shrink:0}
    .log-SUCCESS{color:var(--green);min-width:66px}
    .log-ERROR{color:var(--red);min-width:66px}
    .log-INFO{color:var(--blue);min-width:66px}
    .log-WARN{color:var(--orange);min-width:66px}
    .log-msg{color:#9090b0;word-break:break-all}
    .token-row{display:flex;gap:8px;padding:5px 0;border-bottom:1px solid #ffffff08;font-family:'IBM Plex Mono',monospace;font-size:.63rem;align-items:center}
    .token-time{color:var(--muted);min-width:62px}
    .token-type{font-size:.6rem;padding:1px 7px;border-radius:10px;font-weight:500;min-width:75px;text-align:center}
    .token-elapsed{color:var(--orange);min-width:38px;text-align:right}
    .token-val{color:#7070a0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1}
    .btn-row{display:flex;flex-wrap:wrap;gap:6px}
    .btn{font-family:'IBM Plex Mono',monospace;font-size:.65rem;padding:7px 12px;border-radius:6px;border:1px solid var(--border);background:var(--surface2);color:var(--text);cursor:pointer;letter-spacing:.04em;transition:background .15s,border-color .15s,box-shadow .15s}
    .btn:hover{background:#2a2a3a;border-color:var(--green);box-shadow:var(--glow-g)}
    .btn-danger:hover{border-color:var(--red);box-shadow:var(--glow-r)}
    .btn-info:hover{border-color:var(--blue);box-shadow:var(--glow-b)}
    .pulse-dot{width:7px;height:7px;border-radius:50%;flex-shrink:0}
    .pulse-dot.on{background:var(--green);box-shadow:var(--glow-g);animation:blink 1.4s infinite}
    .pulse-dot.off{background:var(--red)}
    @keyframes blink{0%,100%{opacity:1}50%{opacity:.25}}
    .empty-hint{font-size:.65rem;color:var(--muted);padding:10px 0}
  </style>
</head>
<body>

  <div class="header">
    <div class="header-left">
      <div class="logo">⚡ CAPTCHA<span>SOLVER</span></div>
      <span class="pill ${online ? 'pill-green' : 'pill-red'}">${online ? `ONLINE (${browserPool.size})` : 'OFFLINE'}</span>
    </div>
    <div class="status-row">
      <span>UP <b>${uptime}s</b></span>
      <span>RAM <b>${ram}MB</b></span>
      <span>Q <b>${solveQueue.queue.length}/${CONFIG.maxQueueSize}</b></span>
      <span>ACTIVE <b>${solveQueue.processing}/${CONFIG.maxConcurrent}</b></span>
      <span>BROWSERS <b>${browserPool.size}</b></span>
    </div>
  </div>

  ${stats.ngrokUrl ? `<div class="ngrok-bar">🌐 <span>Tunnel:</span> <a href="${stats.ngrokUrl}" target="_blank">${stats.ngrokUrl}</a></div>` : ''}

  <div class="grid-6">
    <div class="card" style="--accent:var(--text)"><div class="card-val">${stats.total}</div><div class="card-lbl">Total</div></div>
    <div class="card" style="--accent:var(--green)"><div class="card-val" style="color:var(--green)">${stats.success}</div><div class="card-lbl">Success</div></div>
    <div class="card" style="--accent:var(--red)"><div class="card-val" style="color:var(--red)">${stats.failed}</div><div class="card-lbl">Failed</div></div>
    <div class="card" style="--accent:var(--blue)"><div class="card-val" style="color:var(--blue)">${rate}%</div><div class="card-lbl">Rate</div></div>
    <div class="card" style="--accent:var(--orange)"><div class="card-val" style="color:var(--orange)">${avg}s</div><div class="card-lbl">Avg</div></div>
    <div class="card" style="--accent:var(--teal)"><div class="card-val" style="color:var(--teal)">${bestTime}s</div><div class="card-lbl">Best</div></div>
  </div>

  <div class="grid-2">
    <div class="section">
      <div class="section-title" style="--accent-dot:var(--blue)"><span class="dot-icon"></span> By Type</div>
      ${Object.entries(stats.byType).map(([k, v]) => {
        const pct = stats.total ? Math.round((v / stats.total) * 100) : 0;
        const col = typeColors[k] || '#888';
        return `<div class="prog-row"><div class="prog-label">${k}</div><div class="prog-track"><div class="prog-fill" style="width:${pct}%;background:${col}"></div></div><div class="prog-count">${v}</div></div>`;
      }).join('')}
    </div>
    <div class="section">
      <div class="section-title" style="--accent-dot:var(--orange)"><span class="dot-icon"></span> Solve Times</div>
      <div class="chart-wrap">
        ${rt.map(t => {
          const h   = Math.max(4, Math.round((t / mt) * 48));
          const hue = t < 5000 ? 'var(--green)' : t < 12000 ? 'var(--orange)' : 'var(--red)';
          return `<div class="chart-bar" style="height:${h}px;background:${hue}" title="${(t/1000).toFixed(1)}s"></div>`;
        }).join('') || '<div class="empty-hint" style="width:100%;text-align:center">No data yet</div>'}
      </div>
      <div style="display:flex;justify-content:space-between;margin-top:6px;font-family:'IBM Plex Mono',monospace;font-size:.6rem;color:var(--muted)">
        <span>BEST ${bestTime}s</span><span>WORST ${worstTime}s</span>
      </div>
    </div>
  </div>

  <div class="section">
    <div class="section-title" style="--accent-dot:var(--teal)"><span class="dot-icon"></span> Queue Status</div>
    <div class="gauge-row">
      <div class="gauge-item">
        <div class="gauge-label">QUEUE ${solveQueue.queue.length}/${CONFIG.maxQueueSize}</div>
        <div class="gauge-track"><div class="gauge-fill ${queuePct > 70 ? 'warn' : ''}" style="width:${queuePct}%"></div></div>
        <div class="gauge-val">${queuePct}%</div>
      </div>
      <div class="gauge-item">
        <div class="gauge-label">ACTIVE ${solveQueue.processing}/${CONFIG.maxConcurrent}</div>
        <div class="gauge-track"><div class="gauge-fill ${concPct > 80 ? 'warn' : ''}" style="width:${concPct}%"></div></div>
        <div class="gauge-val">${concPct}%</div>
      </div>
    </div>
  </div>

  <div class="section">
    <div class="section-title" style="--accent-dot:var(--purple)"><span class="dot-icon"></span> Recent Tokens</div>
    <div class="scroll-box">
      ${stats.tokenHistory.slice(0, 12).map(t => {
        const col = typeColors[t.type] || '#888';
        return `<div class="token-row">
          <span class="token-time">${t.time.slice(11,19)}</span>
          <span class="token-type" style="background:${col}22;color:${col};border:1px solid ${col}44">${t.type}</span>
          <span class="token-elapsed">${(t.elapsed/1000).toFixed(1)}s</span>
          <span class="token-val">${t.token}</span>
        </div>`;
      }).join('') || '<div class="empty-hint">No tokens yet</div>'}
    </div>
  </div>

  <div class="section">
    <div class="section-title" style="--accent-dot:var(--green)">
      <span class="dot-icon" style="animation:blink 1.4s infinite"></span> Live Logs
    </div>
    <div class="scroll-box">
      ${stats.logs.slice(0, 40).map(l => `
      <div class="log-row">
        <span class="log-time">${l.time.slice(11,19)}</span>
        <span class="log-${l.type}">[${l.type}]</span>
        <span class="log-msg">${l.msg}</span>
      </div>`).join('')}
    </div>
  </div>

  <div class="section">
    <div class="section-title" style="--accent-dot:var(--orange)"><span class="dot-icon"></span> Actions</div>
    <div class="btn-row">
      <button class="btn"        onclick="fetch('/browser/restart',{method:'POST'}).then(()=>location.reload())">↺ Restart Browser</button>
      <button class="btn btn-danger" onclick="fetch('/browser/reset',{method:'DELETE'}).then(()=>location.reload())">✕ Reset All Browsers</button>
      <button class="btn btn-info"   onclick="fetch('/stats').then(r=>r.json()).then(d=>alert(JSON.stringify(d,null,2)))">◈ Full Stats</button>
      <button class="btn btn-info"   onclick="fetch('/health').then(r=>r.json()).then(d=>alert(JSON.stringify(d,null,2)))">♥ Health</button>
      <button class="btn btn-danger" onclick="fetch('/errors').then(r=>r.json()).then(d=>alert(JSON.stringify(d,null,2)))">⚠ Errors</button>
      <button class="btn btn-info"   onclick="fetch('/tokens').then(r=>r.json()).then(d=>alert(JSON.stringify(d,null,2)))">🪙 Tokens</button>
    </div>
  </div>

</body>
</html>`);
});

// ─── Boot ─────────────────────────────────────────────────────
getBrowser(null)
  .then(() => {
    log('INFO', 'Browser pre-warmed!');
    startNgrok();
  })
  .catch(e => log('ERROR', `Startup browser error: ${e.message}`));

app.listen(CONFIG.port, () => log('INFO', `Solver listening on port ${CONFIG.port}`));
