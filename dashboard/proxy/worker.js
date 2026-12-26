/**
 * UX-audit dashboard proxy (Cloudflare Worker).
 *
 * Тонкий мост между публичным UI (GitHub Pages) и GitHub Actions:
 *
 *   POST /api/audit        — валидация URL + rate limit + workflow_dispatch
 *   GET  /api/audit/:id    — статус прогона (queued/running/publishing/ready/failed)
 *   GET  /api/runs         — последние успешные прогоны со ссылками на отчёты
 *   GET  /api/health       — проверка живости
 *
 * Токен GitHub (GITHUB_TOKEN, fine-grained PAT) живёт только здесь, в секрете
 * Worker. В браузер он не уходит: UI умеет только POST /api/audit и опрос статуса.
 *
 * Переменные (wrangler.toml [vars]):
 *   GITHUB_REPO     — owner/repo репозитория с workflow
 *   WORKFLOW_FILE   — имя workflow (audit.yml)
 *   GIT_REF         — ветка запуска (main)
 *   PAGES_BASE      — базовый URL сайта (https://owner.github.io/repo)
 *   ALLOWED_ORIGINS — список origin через запятую (или *)
 *   RATE_LIMIT      — KV-биндинг для лимитов (опционально)
 *
 * Секрет:
 *   GITHUB_TOKEN — fine-grained PAT: Actions read/write, Metadata read
 */

const CHECK_IDS = ['layout', 'touch', 'a11y', 'perf', 'funnel'];
const DEVICE_IDS = ['webkit-emu', 'chromium-emu'];
const RUN_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{3,60}$/;

const MAX_RUNS_PER_HOUR = 3;
const MAX_RUNS_PER_DAY = 60;
const ACTIVE_TTL_SECONDS = 900;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = corsHeaders(request, env);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }

    try {
      if (request.method === 'GET' && url.pathname === '/api/health') {
        return json({ ok: true }, 200, cors);
      }

      if (request.method === 'POST' && url.pathname === '/api/audit') {
        return await handleCreateAudit(request, env, cors);
      }

      if (request.method === 'GET' && url.pathname === '/api/runs') {
        return await handleListRuns(env, cors);
      }

      const statusMatch = url.pathname.match(/^\/api\/audit\/([a-z0-9._-]+)$/);
      if (request.method === 'GET' && statusMatch) {
        return await handleAuditStatus(statusMatch[1], env, cors);
      }

      return json({ error: 'not_found' }, 404, cors);
    } catch (error) {
      return json(
        { error: 'internal', detail: String((error && error.message) || error).slice(0, 200) },
        500,
        cors
      );
    }
  },
};

// --- helpers ---------------------------------------------------------------

function json(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders },
  });
}

function corsHeaders(request, env) {
  const origin = request.headers.get('Origin') || '';
  const allowed = (env.ALLOWED_ORIGINS || '*')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  let allowOrigin = allowed[0] || '*';
  if (allowed.includes('*')) allowOrigin = '*';
  else if (allowed.includes(origin)) allowOrigin = origin;

  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

async function github(env, path, init = {}) {
  const response = await fetch(`https://api.github.com${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'ux-audit-dashboard',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(init.headers || {}),
    },
  });
  return response;
}

function reportBaseFor(env, runId) {
  const base = (env.PAGES_BASE || '').replace(/\/+$/, '');
  return {
    html: `${base}/reports/${runId}/report.html`,
    pdf: `${base}/reports/${runId}/report.pdf`,
  };
}

// --- validation ------------------------------------------------------------

function isPrivateHost(host) {
  const h = host.toLowerCase();
  if (h === 'localhost') return true;
  if (
    h.endsWith('.localhost') ||
    h.endsWith('.local') ||
    h.endsWith('.internal') ||
    h.endsWith('.onion')
  ) {
    return true;
  }
  if (h === '::1' || h.startsWith('fe80:') || h.startsWith('fc') || h.startsWith('fd')) {
    return true;
  }
  const match = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (match) {
    const a = Number(match[1]);
    const b = Number(match[2]);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
  }
  return false;
}

function validateAuditRequest(body) {
  if (!body || typeof body !== 'object') return { error: 'body_invalid' };

  const rawUrl = String(body.url || '').trim();
  if (!rawUrl) return { error: 'url_required' };
  if (rawUrl.length > 2000) return { error: 'url_too_long' };

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { error: 'url_invalid' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { error: 'url_scheme' };
  }
  if (parsed.username || parsed.password) return { error: 'url_credentials' };
  if (parsed.port && !['80', '443'].includes(parsed.port)) return { error: 'url_port' };
  if (isPrivateHost(parsed.hostname)) return { error: 'url_private' };

  const checks = Array.isArray(body.checks) ? body.checks : [];
  if (checks.length === 0) return { error: 'checks_required' };
  if (checks.some((c) => !CHECK_IDS.includes(c))) return { error: 'checks_invalid' };

  const devices = Array.isArray(body.devices) ? body.devices : [];
  if (devices.length === 0) return { error: 'devices_required' };
  if (devices.some((d) => !DEVICE_IDS.includes(d))) return { error: 'devices_invalid' };

  return {
    ok: true,
    url: parsed.toString(),
    hostname: parsed.hostname,
    checks,
    devices,
    priceCheck: body.price_check !== false,
  };
}

function makeRunId(hostname) {
  const date = new Date().toISOString().slice(0, 10);
  const slug = hostname
    .replace(/^www\./, '')
    .replace(/\.{2,}/g, '.')
    .replace(/[^a-z0-9.-]+/gi, '-')
    .toLowerCase()
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  const rand = Math.random().toString(36).slice(2, 6);
  return `${date}_${slug}-${rand}`;
}

// --- rate limit ------------------------------------------------------------

async function checkRateLimit(env, request) {
  const kv = env.RATE_LIMIT;
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  if (!kv) return { ok: true, ip, kv: null };

  const now = new Date();
  const hourKey = `rl:${ip}:${now.toISOString().slice(0, 13)}`;
  const dayKey = `rl:global:${now.toISOString().slice(0, 10)}`;
  const activeKey = `active:${ip}`;

  const hourCount = Number((await kv.get(hourKey)) || 0);
  if (hourCount >= MAX_RUNS_PER_HOUR) return { ok: false, error: 'rate_limited' };

  const dayCount = Number((await kv.get(dayKey)) || 0);
  if (dayCount >= MAX_RUNS_PER_DAY) return { ok: false, error: 'rate_limited' };

  if (await kv.get(activeKey)) return { ok: false, error: 'already_running' };

  return { ok: true, ip, kv, hourKey, dayKey, activeKey };
}

async function consumeRateLimit(limit) {
  if (!limit.kv) return;
  const hourCount = Number((await limit.kv.get(limit.hourKey)) || 0);
  const dayCount = Number((await limit.kv.get(limit.dayKey)) || 0);
  await limit.kv.put(limit.hourKey, String(hourCount + 1), { expirationTtl: 3600 });
  await limit.kv.put(limit.dayKey, String(dayCount + 1), { expirationTtl: 86400 });
}

// --- handlers --------------------------------------------------------------

async function handleCreateAudit(request, env, cors) {
  if (!env.GITHUB_TOKEN) return json({ error: 'not_configured' }, 500, cors);

  let body = null;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'body_invalid' }, 400, cors);
  }

  const validated = validateAuditRequest(body);
  if (!validated.ok) return json({ error: validated.error }, 400, cors);

  const limit = await checkRateLimit(env, request);
  if (!limit.ok) return json({ error: limit.error }, 429, cors);

  const runId = makeRunId(validated.hostname);
  const inputs = {
    url: validated.url,
    checks: validated.checks.join(','),
    devices: validated.devices.join(','),
    price_check: validated.priceCheck ? 'true' : 'false',
    run_id: runId,
  };

  const dispatch = await github(
    env,
    `/repos/${env.GITHUB_REPO}/actions/workflows/${env.WORKFLOW_FILE || 'audit.yml'}/dispatches`,
    {
      method: 'POST',
      body: JSON.stringify({ ref: env.GIT_REF || 'main', inputs }),
    }
  );

  if (!dispatch.ok) {
    const detail = await dispatch.text();
    return json(
      { error: 'dispatch_failed', status: dispatch.status, detail: detail.slice(0, 300) },
      502,
      cors
    );
  }

  await consumeRateLimit(limit);
  if (limit.kv) {
    await limit.kv.put(limit.activeKey, runId, { expirationTtl: ACTIVE_TTL_SECONDS });
  }

  return json({ run_id: runId, status: 'queued' }, 202, cors);
}

async function findRun(env, runId) {
  const response = await github(
    env,
    `/repos/${env.GITHUB_REPO}/actions/runs?event=workflow_dispatch&per_page=100`
  );
  if (!response.ok) return null;
  const data = await response.json();
  const title = `audit ${runId}`;
  return (data.workflow_runs ?? []).find((r) => r.display_title === title) ?? null;
}

async function handleAuditStatus(runId, env, cors) {
  if (!RUN_ID_PATTERN.test(runId)) return json({ error: 'run_id_invalid' }, 400, cors);
  if (!env.GITHUB_TOKEN) return json({ error: 'not_configured' }, 500, cors);

  const run = await findRun(env, runId);
  if (!run) return json({ error: 'not_found', run_id: runId }, 404, cors);

  const report = reportBaseFor(env, runId);
  let stage;
  if (run.status === 'completed') {
    if (run.conclusion === 'success') {
      const head = await fetch(report.pdf, { method: 'HEAD', cf: { cacheTtl: 0 } }).catch(
        () => null
      );
      stage = head && head.ok ? 'ready' : 'publishing';
    } else {
      stage = 'failed';
    }
  } else {
    stage = run.status === 'in_progress' ? 'running' : 'queued';
  }

  return json(
    {
      run_id: runId,
      stage,
      status: run.status,
      conclusion: run.conclusion ?? null,
      html_url: run.html_url ?? null,
      report: stage === 'ready' ? report : null,
    },
    200,
    cors
  );
}

async function handleListRuns(env, cors) {
  if (!env.GITHUB_TOKEN) return json({ error: 'not_configured' }, 500, cors);

  const response = await github(
    env,
    `/repos/${env.GITHUB_REPO}/actions/runs?event=workflow_dispatch&per_page=50`
  );
  if (!response.ok) {
    return json({ error: 'github_unavailable', status: response.status }, 502, cors);
  }

  const data = await response.json();
  const runs = (data.workflow_runs ?? [])
    .filter((r) => typeof r.display_title === 'string' && r.display_title.startsWith('audit '))
    .filter((r) => RUN_ID_PATTERN.test(r.display_title.replace(/^audit /, '')))
    .filter((r) => r.conclusion === 'success')
    .slice(0, 8)
    .map((r) => {
      const runId = r.display_title.replace(/^audit /, '');
      return {
        run_id: runId,
        created_at: r.created_at ?? null,
        html_url: r.html_url ?? null,
        report: reportBaseFor(env, runId),
      };
    });

  return json({ runs }, 200, cors);
}
