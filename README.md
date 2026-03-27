# email

Cloudflare Worker demo that uses Cloudflare Codemode to let an LLM write and execute a short program inside a Dynamic Worker sandbox with a fixed set of tools plus a tightly allowlisted weather HTTP API.

## Run locally

1. Put your API key in `.dev.vars`.

```bash
OPENAI_API_KEY=sk-...
```

`OPENAI_KEY` also works for compatibility, but `OPENAI_API_KEY` is the preferred name.

2. Start the Worker with Wrangler.

```bash
wrangler dev --local --port 8787
```

3. Open [http://127.0.0.1:8787](http://127.0.0.1:8787).

If your API key is missing or out of quota, you can still use the "Run code directly" form on the page to test the Codemode sandbox executor without making an OpenAI request.

You can also use the package script:

```bash
npm run dev
```

## Sandbox note

The outer app runs in the local Cloudflare Workers runtime via Wrangler/Miniflare.

The app uses the official `@cloudflare/codemode` SDK. The model is forced to call a single `codemode` tool, which writes JavaScript against your typed tools and executes it through the `LOADER` Dynamic Worker binding from `wrangler.jsonc`.

The sandboxed Worker uses a custom `globalOutbound` fetcher that only allows requests to Open-Meteo's no-key forecast and geocoding APIs:

- `https://geocoding-api.open-meteo.com`
- `https://api.open-meteo.com`

All other outbound `fetch()` traffic is blocked. That means generated code can use your typed tools plus live weather lookups, without opening up general internet access or storing an API key.
