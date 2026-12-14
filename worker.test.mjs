import test from "node:test";
import assert from "node:assert/strict";
import { parseRepoSpec, classifyChange, shouldNotify, formatTelegramHtml, runCheck } from "./worker.mjs";

function makeKv(initial = null) {
  let store = initial ? JSON.stringify(initial) : null;
  return {
    async get(_key, opts) {
      if (!store) return null;
      return opts?.type === "json" ? JSON.parse(store) : store;
    },
    async put(_key, val) {
      store = val;
    },
  };
}

test("parseRepoSpec parses owner/repo:branch and rejects traversal", () => {
  assert.deepEqual(parseRepoSpec("cloudflare/workers-sdk:main"), {
    owner: "cloudflare",
    repo: "workers-sdk",
    branch: "main",
    key: "cloudflare/workers-sdk:main",
  });
  assert.throws(() => parseRepoSpec("bad/../repo:main"));
});

test("classifyChange separates HOT, NOISE, and CODE", () => {
  assert.equal(classifyChange([{ message: "fix auth" }], [{ filename: "src/index.ts" }]).cls, "HOT");
  assert.equal(classifyChange([{ message: "docs" }], [{ filename: "README.md" }]).cls, "NOISE");
  assert.equal(classifyChange([{ message: "feat: add cache" }], [{ filename: "src/cache.ts" }]).cls, "CODE");
});

test("shouldNotify respects notifyMode", () => {
  assert.equal(shouldNotify("org", "HOT", "hot"), true);
  assert.equal(shouldNotify("org", "CODE", "hot"), false);
  assert.equal(shouldNotify("org", "CODE", "smart"), true);
  assert.equal(shouldNotify("org", "NOISE", "smart"), false);
});

test("formatTelegramHtml escapes HTML safely", () => {
  const html = formatTelegramHtml({
    repo: "org/repo",
    branch: "main",
    oldSha: "11111111",
    newSha: "22222222",
    cls: "HOT",
    reasons: ["file:auth"],
    commitCount: 1,
    title: "<script>alert(1)</script>",
    files: ["src/auth.ts"],
    compareUrl: "https://github.com/org/repo/compare/11111111...22222222",
  });
  assert.ok(!html.includes("<script>"));
  assert.ok(html.includes("&lt;script&gt;"));
});

test("runCheck initializes state, skips 304, sends HOT alert, and debounces rate limits", async () => {
  const sent = [];
  const kv = makeKv();
  const env = { TELEGRAM_BOT_TOKEN: "12345:abc", TELEGRAM_CHAT_ID: "999", NOTIFY_MODE: "smart", STATE_KV: kv };

  const initFetch = async (url) => {
    if (url.includes("api.telegram.org")) { sent.push(url); return new Response("{}", { status: 200 }); }
    return new Response("aaaa1111", { status: 200, headers: { ETag: '"e1"' } });
  };
  const r1 = await runCheck(env, { fetchImpl: initFetch, repos: ["org/repo:main"] });
  assert.equal(r1.initialized, 1);
  assert.equal(sent.length, 1);

  const skipFetch = async () => new Response(null, { status: 304 });
  const r2 = await runCheck(env, { fetchImpl: skipFetch, repos: ["org/repo:main"] });
  assert.equal(r2.notModified, 1);
  assert.equal(r2.notified, 0);

  const hotFetch = async (url) => {
    if (url.includes("api.telegram.org")) { sent.push(url); return new Response("{}", { status: 200 }); }
    if (url.includes("/compare/")) {
      return new Response(JSON.stringify({ commits: [{ sha: "bbbb2222", message: "fix auth guard" }], files: [{ filename: "src/auth.ts" }] }), { status: 200 });
    }
    return new Response("bbbb2222", { status: 200, headers: { ETag: '"e2"' } });
  };
  const r3 = await runCheck(env, { fetchImpl: hotFetch, repos: ["org/repo:main"] });
  assert.equal(r3.notified, 1);

  const rlFetch = async (url) => {
    if (url.includes("api.telegram.org")) { sent.push("rl"); return new Response("{}", { status: 200 }); }
    return new Response("", { status: 429 });
  };
  const r4 = await runCheck(env, { fetchImpl: rlFetch, repos: ["org/repo:main"], nowMs: 1_000_000 });
  assert.equal(r4.rateLimited, true);
  assert.equal(sent.filter((x) => x === "rl").length, 1);
});
