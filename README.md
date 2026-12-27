# Vercel Token Pass Usage for OpenChamber

Shows your Vercel Token Pass usage in OpenChamber's **Usage** page, next to the
built-in providers:

```
Vercel Token Pass
  Monthly                   1%
  Five-hour window          2%
```

- **Monthly** — the percentage of the subscription's monthly allowance used,
  with the reset date. Vercel reports the allowance as Token Pass credit (for
  example `$5` on Token Pass or `$20` on Token Pass Plus), not the list-price
  token equivalent; the extension turns `remaining / granted` into a
  percentage so the card reads like the built-in usage rows.
- **Five-hour window** — the rolling 5-hour limit on Token Pass (`20%` of the
  monthly allowance) as a percentage, with when it resets. Token Pass Plus has
  no 5-hour window, so only the monthly row is shown.

The extension registers as a usage provider (`ext-vercel-token-pass`), so the
card works in **Settings → Usage**, the header dropdown, Work Status, and the
agent's usage tool, and the rows follow OpenChamber's used/remaining toggle.

## Install

Requirements:

- OpenChamber 2.6 or newer.
- A Vercel AI Gateway API key for a team with an active Token Pass. A standard
  or Token Pass-scoped key both work.

### From the repository

Go to **Settings → Extensions**, paste the repository URL and choose **Add**:

```
https://github.com/GurrehmatO/openchamber-vercel-token-pass-usage
```

Or clone the repository and add the folder (or a zip of it) from the same
screen.

Then approve:

- the local **service** (the small usage reader),
- the **usage provider** `ext-vercel-token-pass`.

The **Vercel Token Pass** card appears in **Settings → Usage** after the
built-in providers. Tick its box / **Show in Work Status** to also see it in
the side panel and the header.

Tested with OpenChamber 2.12.0 on Windows 11. The service is plain Node and the
key lookup follows XDG paths on macOS and Linux, but those platforms have not
been tested yet.

### Key

The extension finds the AI Gateway key without any extra setup when OpenCode is
already configured for Vercel, because it reads the same key OpenCode uses.

OpenChamber's quota-extension credential hand-over only forwards credentials
held in OpenCode's credential store or environment. The usual `vercel`
provider setup keeps its key in `provider.vercel.options.apiKey` inside
OpenCode's global `opencode.json`, so this extension declares no OpenCode
providers and reads that key itself. It stays on the machine and is sent only
to `ai-gateway.vercel.sh` for the usage request.

In order, the extension uses:

1. **Settings → Extensions → Vercel Token Pass → AI Gateway API key** — optional
   secret field; overrides everything below.
2. `VERCEL_TOKEN_PASS_API_KEY`, `AI_GATEWAY_API_KEY`, or
   `VERCEL_AI_GATEWAY_API_KEY` in the service environment (normally not set
   for an extension service).
3. `provider.vercel.options.apiKey` (or the newer
   `providers.vercel.settings.apiKey`) in OpenCode's global
   `~/.config/opencode/opencode.json` or `opencode.jsonc`. `{env:NAME}` and
   `{file:PATH}` references are resolved.
4. A `vercel` entry in OpenCode's `auth.json`.

If none is found, the card explains that no key was found. A key with no active
Token Pass, a refused key, or a Vercel outage is shown as an error on the card.

## How it works

On each usage refresh OpenChamber starts the extension's local Node service
(`service/main.js`) and posts one `usage.read` call to it. The service reads:

```
GET https://ai-gateway.vercel.sh/v1/credits
Authorization: Bearer <AI Gateway API key>
```

and maps `token_pass.granted`, `token_pass.remaining`, `token_pass.resets_at`
and `token_pass.window` (`limit`, `used`, `resets_at`) to the monthly and
5-hour windows. If an older response omits `granted`, the monthly allowance is
inferred from `window.limit * 5` while a 5-hour window is reported.

Nothing is stored by the extension. It has no dependencies and no build step.
The service runs on `127.0.0.1` with the bearer token OpenChamber assigns to
it, and only the key is sent to `ai-gateway.vercel.sh`.

## Privacy

- No telemetry, analytics, or third-party requests.
- The AI Gateway key is read from the extension setting, environment, OpenCode
  config, or `auth.json`, whichever is found first.
- The only network request is `GET https://ai-gateway.vercel.sh/v1/credits`
  with that key as a bearer token.
- No prompts, sessions, or usage history are read or stored.

## Status

A small community extension, not an official Vercel or OpenChamber product.
Token Pass usage comes from Vercel's `/v1/credits` response; if Vercel changes
that API the card reports the upstream error until the service is updated.

## Development

```bash
node test/smoke.mjs
# or
npm test
```

The tests start the service with a fake Vercel credits API and a fake
OpenChamber settings callback, and cover:

- healthy Token Pass and Token Pass Plus responses,
- keys from `opencode.json`, `opencode.jsonc`, `{env:...}`, `auth.json`, and
  the extension setting override,
- missing key, no active pass, a refused key and an upstream error,
- malformed requests and the `/health` endpoint.

## Files

| Path | Purpose |
| --- | --- |
| `package.json` | OpenChamber manifest (`contributes.service`, `quota`, `settings`) |
| `service/main.js` | Dependency-free usage service (`POST /quota`, `GET /health`) |
| `assets/icon.svg` | Card icon |
| `test/smoke.mjs` | End-to-end smoke tests with a fake upstream |

## Notes

- Not affiliated with Vercel or OpenChamber. Vercel, Vercel AI Gateway and
  Token Pass are trademarks of Vercel, Inc.
- Replace the upstream URL only for tests through
  `OPENCHAMBER_VERCEL_CREDITS_URL`; production always uses
  `https://ai-gateway.vercel.sh/v1/credits`.

## License

MIT
