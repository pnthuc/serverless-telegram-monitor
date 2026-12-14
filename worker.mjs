// Zero-dependency Cloudflare Worker: polls configured GitHub repos via ETag 304 and sends Telegram HTML alerts.

const API_BASE = "https://api.github.com";
const STATE_KEY = "state_v1";
const MAX_CHANGED_PER_TICK = 6;
const CONCURRENCY = 5;
const MAX_COMPARE_BYTES = 512 * 1024;
const FETCH_TIMEOUT_MS = 10_000;
const RATELIMIT_ALERT_COOLDOWN_MS = 6 * 60 * 60 * 1000;

export const REPOS = [
  "cloudflare/workers-sdk:main",
  "modelcontextprotocol/servers:main",
];

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const BRANCH_RE = /^[A-Za-z0-9_./-]+$/;
const NOISE_FILES_RE = /(^|\/)(CHANGELOG\.md|feed\.xml|README\.md|LICENSE.*|.*\.md)$/i;
const NOISE_MSG_RE = /(dependabot\[bot\]|chore\(deps\)|update translations|chore:\s*update changelog|bump version)/i;

const HOT_KEYWORDS = [
  "auth", "oauth", "jwt", "token", "cred", "secret", "sandbox", "proxy", "tls", "cert",
  "verify", "sign", "permission", "policy", "hook", "sanitiz", "html", "parse", "path",
  "exec", "spawn", "shell", "workflow", "plugin", "middleware", "cookie", "redirect",
  "cors", "csrf", "sql", "mcp", "security", "cve", "bypass", "escape", "inject",
];

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function isValidTelegramToken(token) {
  return Boolean(token) && token.includes(":") && !token.includes("/") && !/\s/.test(token);
}

export function parseRepoSpec(spec) {
  const trimmed = String(spec ?? "").trim();
  const colonIdx = trimmed.indexOf(":");
  const repoPart = colonIdx >= 0 ? trimmed.slice(0, colonIdx) : trimmed;
  const branch = colonIdx >= 0 ? trimmed.slice(colonIdx + 1) : "main";
  if (!REPO_RE.test(repoPart) || repoPart.includes("..")) {
    throw new Error(`Invalid repo spec: ${trimmed}`);
  }
  if (!branch || !BRANCH_RE.test(branch) || branch.includes("..") || branch.startsWith("/")) {
    throw new Error(`Invalid branch in spec: ${trimmed}`);
  }
  const [owner, repo] = repoPart.split("/", 2);
  return { owner, repo, branch, key: `${owner}/${repo}:${branch}` };
}

export function classifyChange(commits, files) {
  const reasons = new Set();
  for (const f of files) {
    const fl = String(f.filename ?? "").toLowerCase();
    for (const kw of HOT_KEYWORDS) {
      if (fl.includes(kw)) reasons.add(`file:${kw}`);
    }
  }
  for (const c of commits) {
    const ml = String(c.message ?? "").toLowerCase();
    for (const kw of HOT_KEYWORDS) {
      if (ml.includes(kw)) reasons.add(`msg:${kw}`);
    }
  }
  if (reasons.size > 0) {
    return { cls: "HOT", reasons: [...reasons].sort().slice(0, 8) };
  }
  const allNoiseFiles = files.length > 0 && files.every((f) => NOISE_FILES_RE.test(String(f.filename ?? "")));
  const allNoiseMsgs = commits.length > 0 && commits.every((c) => NOISE_MSG_RE.test(String(c.message ?? "")));
  if (allNoiseFiles || allNoiseMsgs) {
    return { cls: "NOISE", reasons: [] };
  }
  return { cls: "CODE", reasons: [] };
}

export function shouldNotify(_owner, cls, notifyMode = "smart") {
  const mode = String(notifyMode || "smart").toLowerCase();
  if (mode === "hot") return cls === "HOT";
  if (mode === "code") return cls === "HOT" || cls === "CODE";
  return cls === "HOT" || cls === "CODE";
}

export function formatTelegramHtml(event) {
  const cls = String(event.cls ?? "CODE");
  const badge = cls === "HOT" ? "🔥" : cls === "NOISE" ? "ℹ️" : "📦";
  const repo = escapeHtml(event.repo);
  const branch = escapeHtml(event.branch);
  const oldSha = escapeHtml(event.oldSha);
  const newSha = escapeHtml(event.newSha);
  const commitCount = Number(event.commitCount ?? 0);
  const title = escapeHtml(String(event.title ?? "").slice(0, 200));

  const lines = [
    `${badge} <b>[${escapeHtml(cls)}]</b> <code>${repo}:${branch}</code> (${oldSha}..${newSha}, ${commitCount} commits)`,
  ];
  if (title) lines.push(title);

  const reasons = Array.isArray(event.reasons) ? event.reasons : [];
  if (reasons.length > 0) {
    lines.push(`Reasons: <code>${escapeHtml(reasons.join(", "))}</code>`);
  }

  const files = Array.isArray(event.files) ? event.files : [];
  if (files.length > 0) {
    const shown = files.slice(0, 10).map((f) => escapeHtml(f));
    let fileText = shown.join(", ");
    if (files.length > 10) fileText += `, ... +${files.length - 10} more`;
    lines.push(`Files: <code>${fileText}</code>`);
  }

  const compareUrl = String(event.compareUrl ?? "");
  if (compareUrl.startsWith("https://github.com/")) {
    lines.push(`<a href="${escapeHtml(compareUrl)}">Compare diff</a>`);
  }

  let text = lines.join("\n");
  if (text.length > 3800) text = `${text.slice(0, 3797)}...`;
  return text;
}

function ghHeaders(accept, token, etag) {
  const headers = {
    Accept: accept,
    "User-Agent": "serverless-telegram-monitor/1.0",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (etag) headers["If-None-Match"] = etag;
  return headers;
}

async function readBoundedText(resp, maxBytes) {
  const contentLength = Number(resp.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await resp.body?.cancel();
    return { tooLarge: true, text: "" };
  }
  if (!resp.body) {
    const text = await resp.text();
    return text.length > maxBytes ? { tooLarge: true, text: "" } : { tooLarge: false, text };
  }
  const reader = resp.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return { tooLarge: true, text: "" };
    }
    chunks.push(value);
  }
  const buf = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    buf.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { tooLarge: false, text: new TextDecoder().decode(buf) };
}

async function sendTelegramHtml(fetchImpl, token, chatId, htmlText) {
  const url = `https://api.telegram.org/bot${token}/sendMessage`;
  try {
    const resp = await fetchImpl(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "serverless-telegram-monitor/1.0",
      },
      body: JSON.stringify({
        chat_id: chatId,
        text: htmlText,
        parse_mode: "HTML",
        disable_web_page_preview: true,
      }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!resp.ok) {
      await resp.body?.cancel();
      return false;
    }
    await resp.body?.cancel();
    return true;
  } catch {
    return false;
  }
}

async function fetchHead(fetchImpl, parsed, etag, token) {
  const url = `${API_BASE}/repos/${parsed.owner}/${parsed.repo}/commits/${parsed.branch}`;
  const resp = await fetchImpl(url, {
    headers: ghHeaders("application/vnd.github.sha", token, etag),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (resp.status === 304) return { notModified: true, sha: null, etag, rateLimited: false, status: 304 };
  if (resp.status === 403 || resp.status === 429) {
    await resp.body?.cancel();
    return { notModified: false, sha: null, etag, rateLimited: true, status: resp.status };
  }
  if (!resp.ok) {
    await resp.body?.cancel();
    return { notModified: false, sha: null, etag, rateLimited: false, status: resp.status };
  }
  const sha = (await resp.text()).trim();
  return { notModified: false, sha, etag: resp.headers.get("ETag") ?? etag ?? null, rateLimited: false, status: resp.status };
}

function extractCommitMeta(commitObj) {
  const msg = String(commitObj?.commit?.message ?? "").split(/\r?\n/, 1)[0] ?? "";
  return { sha: String(commitObj?.sha ?? "").slice(0, 8), message: msg };
}

async function fetchCompare(fetchImpl, parsed, oldSha, newSha, token) {
  const compareUrl = `https://github.com/${parsed.owner}/${parsed.repo}/compare/${oldSha.slice(0, 8)}...${newSha.slice(0, 8)}`;
  const url = `${API_BASE}/repos/${parsed.owner}/${parsed.repo}/compare/${oldSha}...${newSha}`;
  let resp = await fetchImpl(url, {
    headers: ghHeaders("application/vnd.github+json", token, null),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  let fallbackCommit = false;
  if (resp.status === 404) {
    await resp.body?.cancel();
    fallbackCommit = true;
    resp = await fetchImpl(`${API_BASE}/repos/${parsed.owner}/${parsed.repo}/commits/${newSha}`, {
      headers: ghHeaders("application/vnd.github+json", token, null),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  }
  if (resp.status === 403 || resp.status === 429) {
    await resp.body?.cancel();
    return { rateLimited: true, status: resp.status };
  }
  if (!resp.ok) {
    await resp.body?.cancel();
    return { error: true, status: resp.status, compareUrl };
  }
  const bounded = await readBoundedText(resp, MAX_COMPARE_BYTES);
  if (bounded.tooLarge) {
    return {
      tooLarge: true,
      compareUrl,
      commits: [{ sha: newSha.slice(0, 8), message: "Large diff (> 512 KB) — inspect compare link" }],
      files: [],
    };
  }
  const data = JSON.parse(bounded.text);
  const commits = fallbackCommit
    ? [extractCommitMeta(data)]
    : (Array.isArray(data.commits) ? data.commits.map(extractCommitMeta) : []);
  const files = Array.isArray(data.files) ? data.files.map((f) => ({ filename: String(f?.filename ?? "") })) : [];
  return {
    tooLarge: false,
    compareUrl: fallbackCommit ? `https://github.com/${parsed.owner}/${parsed.repo}/commit/${newSha.slice(0, 8)}` : compareUrl,
    commits,
    files,
  };
}

async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let nextIdx = 0;
  async function worker() {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      results[idx] = await fn(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return results;
}

export async function runCheck(env, options = {}) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const nowMs = options.nowMs ?? Date.now();
  const repoSpecs = options.repos ?? REPOS;
  const nowIso = new Date(nowMs).toISOString();

  const tgToken = String(env?.TELEGRAM_BOT_TOKEN ?? "").trim();
  const tgChatId = String(env?.TELEGRAM_CHAT_ID ?? "").trim();
  const ghToken = String(env?.GITHUB_TOKEN ?? "").trim() || null;
  const notifyMode = String(env?.NOTIFY_MODE ?? "smart").trim().toLowerCase() || "smart";

  const missing = [];
  if (!tgToken) missing.push("TELEGRAM_BOT_TOKEN");
  if (!tgChatId) missing.push("TELEGRAM_CHAT_ID");
  if (missing.length > 0) return { skipped: true, reason: "waiting_for_secrets", missing };
  if (!isValidTelegramToken(tgToken)) return { skipped: true, reason: "invalid_telegram_token_format" };

  const rawState = await env.STATE_KV.get(STATE_KEY, { type: "json" });
  const state = rawState && typeof rawState === "object" ? rawState : { repos: {} };
  if (!state.repos || typeof state.repos !== "object") state.repos = {};

  const parsedRepos = repoSpecs.map(parseRepoSpec);
  const headResults = await mapWithConcurrency(parsedRepos, CONCURRENCY, async (parsed) => {
    const prev = state.repos[parsed.key];
    try {
      const res = await fetchHead(fetchImpl, parsed, prev?.etag ?? null, ghToken);
      return { parsed, prev, res, err: null };
    } catch (err) {
      return { parsed, prev, res: null, err: err?.name ?? "Error" };
    }
  });

  let dirty = false;
  let notModified = 0;
  let initialized = 0;
  let notified = 0;
  let skippedNoise = 0;
  let rateLimited = false;
  const isFirstRun = !state.initialized_at;
  const changed = [];

  for (const item of headResults) {
    const { parsed, prev, res, err } = item;
    if (err || !res) continue;
    if (res.rateLimited) { rateLimited = true; continue; }
    if (res.notModified) { notModified += 1; continue; }
    if (!res.sha) continue;
    if (!prev?.sha) {
      state.repos[parsed.key] = { sha: res.sha, etag: res.etag, updated_at: nowIso };
      dirty = true;
      initialized += 1;
      continue;
    }
    if (res.sha === prev.sha) {
      if (res.etag && res.etag !== prev.etag) {
        state.repos[parsed.key] = { ...prev, etag: res.etag };
        dirty = true;
      }
      notModified += 1;
      continue;
    }
    changed.push(item);
  }

  if (isFirstRun && initialized > 0) {
    state.initialized_at = nowIso;
    await env.STATE_KV.put(STATE_KEY, JSON.stringify(state));
    await sendTelegramHtml(
      fetchImpl,
      tgToken,
      tgChatId,
      `✅ <b>serverless-telegram-monitor online</b>\nWatching ${initialized} repos every 5m (mode: <code>${escapeHtml(notifyMode)}</code>).`
    );
    return { skipped: false, initialized, notModified: 0, notified: 0, rateLimited };
  }

  const batch = changed.slice(0, MAX_CHANGED_PER_TICK);
  for (const item of batch) {
    const { parsed, prev, res } = item;
    let cmp;
    try {
      cmp = await fetchCompare(fetchImpl, parsed, prev.sha, res.sha, ghToken);
    } catch {
      continue;
    }
    if (cmp.rateLimited) { rateLimited = true; continue; }
    if (cmp.error) continue;

    const { cls, reasons } = cmp.tooLarge
      ? { cls: "HOT", reasons: ["large_diff"] }
      : classifyChange(cmp.commits, cmp.files);

    if (shouldNotify(parsed.owner, cls, notifyMode)) {
      const title = cmp.commits.length > 0 ? cmp.commits[cmp.commits.length - 1].message : "";
      const sent = await sendTelegramHtml(
        fetchImpl,
        tgToken,
        tgChatId,
        formatTelegramHtml({
          repo: `${parsed.owner}/${parsed.repo}`,
          branch: parsed.branch,
          oldSha: prev.sha.slice(0, 8),
          newSha: res.sha.slice(0, 8),
          cls,
          reasons,
          commitCount: cmp.commits.length,
          title,
          files: cmp.files.map((f) => f.filename),
          compareUrl: cmp.compareUrl,
        })
      );
      if (!sent) continue;
      notified += 1;
    } else {
      skippedNoise += 1;
    }

    state.repos[parsed.key] = { sha: res.sha, etag: res.etag, updated_at: nowIso };
    dirty = true;
  }

  if (rateLimited) {
    const lastAlertMs = state.last_ratelimit_alert_at ? Date.parse(state.last_ratelimit_alert_at) : 0;
    if (!lastAlertMs || nowMs - lastAlertMs > RATELIMIT_ALERT_COOLDOWN_MS) {
      const sent = await sendTelegramHtml(
        fetchImpl,
        tgToken,
        tgChatId,
        "⚠️ <b>monitor rate limited</b>\nGitHub API returned 403/429. Configure a read-only <code>GITHUB_TOKEN</code> secret."
      );
      if (sent) {
        state.last_ratelimit_alert_at = nowIso;
        dirty = true;
      }
    }
  }

  if (dirty) {
    await env.STATE_KV.put(STATE_KEY, JSON.stringify(state));
  }

  return {
    skipped: false,
    checked: parsedRepos.length,
    notModified,
    changed: changed.length,
    processed: batch.length,
    initialized,
    notified,
    skippedNoise,
    rateLimited,
    kvWrite: dirty,
  };
}

export default {
  fetch() {
    return new Response("Not Found", { status: 404 });
  },
  scheduled(_controller, env, ctx) {
    ctx.waitUntil(runCheck(env));
  },
};
