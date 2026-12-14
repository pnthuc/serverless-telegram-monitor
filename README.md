# Serverless Telegram Monitor (`$0/mo` Cloudflare Worker)

Zero-dependency Cloudflare Worker that polls configured GitHub repositories every 5 minutes using **ETag `304` conditional requests**, classifies diffs (`HOT` / `CODE` / `NOISE`), and delivers HTML alerts to Telegram with zero external npm dependencies.

```mermaid
flowchart LR
  Cron["Cron (*/5 * * * *)"] --> Head["GitHub HEAD SHA + ETag 304"]
  Head -->|304 Unchanged| Done["0 KV writes"]
  Head -->|New SHA| Cmp["Bounded Compare Diff (<=512KB)"]
  Cmp --> Cls["Keyword & Noise Classifier"]
  Cls -->|HOT / CODE| TG["Telegram Bot HTML Alert"]
  Cls -->|Persist SHA + ETag| KV["Cloudflare KV"]
```

## Free-Tier Cost (`$0/month`)
- **Cloudflare Workers Free:** 100,000 requests/day (cron uses 288 invocations/day).
- **Cloudflare KV Free:** Only writes when a tracked branch actually changes or updates its ETag (`304` ticks perform **0 KV writes**).

## 3-Step Deploy
1. Create a KV namespace and paste its ID into `wrangler.jsonc`:
   ```bash
   npx wrangler kv namespace create STATE_KV
   ```
2. Set secrets (`TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, optional `GITHUB_TOKEN`):
   ```bash
   npx wrangler secret put TELEGRAM_BOT_TOKEN
   npx wrangler secret put TELEGRAM_CHAT_ID
   ```
3. Deploy:
   ```bash
   npx wrangler deploy
   ```

## Tests
```bash
npm test
```
