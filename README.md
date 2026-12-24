# poppy-conformance

HTTP conformance runner for [Personal Agent Protocol (Poppy 1.0)](https://personalagentprotocol.org/docs/1.0/spec.md) discovery and [RFC 9728](https://www.rfc-editor.org/rfc/rfc9728) OAuth protected-resource metadata.

Point it at a running server in any language and it exercises `/.well-known/poppy.json` and `/.well-known/oauth-protected-resource`. Beyond checking the JSON schemas, it probes the edge cases deployments usually miss: preview domains leaking production metadata, SPA routers returning `200 text/html` where agents expect a JSON `404`, untrusted `X-Forwarded-Host` headers overriding `Host`, and broken `HEAD` responses.

## Quick start

Requires Node.js 22.18+. Start your server, then pass its listening origin to `--url` and the public hostname it allows to `--host`:

```sh
npx poppy-conformance --url http://127.0.0.1:3000 --host example.com
```

Add `--issuer https://auth.example.com` if your server advertises OAuth.

A passing run prints:

```text
96/96 checks passed
```

Failures print the exact probe and mismatch before exiting with status `1`:

```text
FAIL GET /.well-known/oauth-protected-resource Host="example.com": Expected 404, got 200
FAIL HEAD /.well-known/poppy.json Host="example.com": HEAD status, content-type or cache policy differs from GET
94/96 checks passed
```

Run this against local or staging servers you control. Several probes intentionally send malformed `Host` headers and spoofed `X-Forwarded-Host` / `Forwarded` headers to test host isolation, which will trip most production WAFs.

## What the runner expects

### Allowed hosts (`200`)

For `--host` and any `--allow-host` values, `GET /.well-known/poppy.json` must return `200` with `Content-Type: application/json; charset=utf-8` (including `charset=utf-8`) and a valid Poppy 1.0 JSON object:

```json
{
  "protocol_version": "1.0",
  "organization": { "name": "Example", "domain": "example.com" },
  "web": {}
}
```

`organization.domain` must match the lowercase allowed hostname with default `:443` stripped, so `Host: EXAMPLE.COM:443` still produces `"domain": "example.com"`. Non-default ports are preserved: `--host shop.example.com:8443` requires `"domain": "shop.example.com:8443"`.

`200` responses may use your preferred `Cache-Control` policy, as long as `HEAD` returns the identical status, `Content-Type`, and cache directives as `GET` with an empty body. Because the runner sends requests without `Accept-Encoding`, responses must come back uncompressed.

### OAuth resource metadata (`/.well-known/oauth-protected-resource`)

- **No OAuth** (`--oauth none`, default when `--issuer` is omitted): return `404` with `Content-Type: application/json` (`charset=utf-8` optional), `Cache-Control: no-store`, and a JSON object body such as `{}` or `{"statusCode": 404}` (it must not leak discovery fields like `organization` or `authorization_servers`). Returning an HTML catch-all page fails.
- **OAuth enabled** (`--oauth configured --issuer https://auth.example.com`): return `200` with `Content-Type: application/json; charset=utf-8`, `resource` set to `"https://<host>"` with no trailing slash, and the issuer in `authorization_servers`. When `authorization_servers` lists more than one URL, `poppy.json` must set `auth.issuer` to select one.
- **Sign-in disabled** (`--oauth disabled --issuer https://auth.example.com`): for origins that serve RFC 9728 metadata for other clients or issuer identity without offering Poppy agent sign-in. `/.well-known/oauth-protected-resource` stays `200` as above, and `poppy.json` sets `auth.disabled: true`.

Pass `--skip-oauth-route` if a separate service owns `/.well-known/oauth-protected-resource` and you only want to test `poppy.json`.

### Host isolation and forwarding headers (`404` / `400`)

Requests carrying an unlisted `Host` header such as `www.`, `staging.`, `*.vercel.app`, `*.pages.dev`, `localhost`, or an unlisted port must return a JSON `404` with `Cache-Control: no-store`. If your stack emits vendor CDN cache headers (`CDN-Cache-Control`, `Cloudflare-CDN-Cache-Control`, `Netlify-CDN-Cache-Control`, `Vercel-CDN-Cache-Control`, or `Surrogate-Control`), they must also include `no-store` on `404` responses.

Forwarding headers (`X-Forwarded-Host` and `Forwarded`) must not override `Host`. Sending `Host: unlisted.example` with `X-Forwarded-Host: example.com` must return `404`, and sending `Host: example.com` with `X-Forwarded-Host: unlisted.example` must return `200` for `example.com`.

For syntactically invalid `Host` headers (empty, comma-separated, containing a slash, or a bad port), either a JSON `404` from your app or an early `400` from the HTTP server in front of it passes. `200 text/html` and `5xx` responses always fail.

## CLI reference

```text
poppy-conformance --url <http(s)://origin> [options]
```

| Flag | Description |
| --- | --- |
| `--url <origin>` | Required. Bare `http://` or `https://` origin to connect to (sets TCP target and TLS SNI). |
| `--host <authority>` | Primary allowed `Host` header, e.g. `example.com` or `shop.example.com:8443`. Defaults to `--url`'s authority. |
| `--allow-host <authority>` | Repeatable. Additional hosts the server allows; each gets its own full probe pass. |
| `--issuer <url>` | Expected `https://` OAuth issuer URL without query or fragment. |
| `--oauth <mode>` | `none`, `configured`, or `disabled`. Inferred from `--issuer` when omitted. |
| `--skip-oauth-route` | Only test `/.well-known/poppy.json`. |
| `--timeout-ms <ms>` | Per-request timeout in milliseconds (`1`–`120000`, default `5000`). |
| `--json` | Print a JSON report to stdout (see schema below). |
| `--run-official-validator` | Also run a local checkout of the upstream Poppy validator (requires `POPPY_VALIDATOR`). |
| `-v`, `--version` | Print version and exit. |
| `-h`, `--help` | Print usage and exit. |

Exit codes: `0` all checks passed, `1` failed checks (including connection errors or timeouts), `2` invalid CLI flags. Set Node's `NODE_EXTRA_CA_CERTS` environment variable when testing local HTTPS with a custom CA.

With `--json`, stdout receives `{ ok: boolean, checks: Array<{ name, ok, status?, error?, summary? }> }`, or `{ ok: false, error: string }` on exit code `2`.

## GitHub Actions

The composite action accepts `url` (required), `host`, `oauth`, and `issuer`. It runs via `npx`, so make sure Node 22.18+ is set up on the runner even when testing a Python, Ruby, or PHP server:

```yaml
jobs:
  poppy-discovery:
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with:
          node-version: 24
      - run: npm ci
      - name: Start server
        run: |
          npm start &
          curl --retry 15 --retry-connrefused --retry-delay 1 --fail --silent --show-error \
            -H 'Host: example.com' http://127.0.0.1:3000/.well-known/poppy.json
      - uses: switchfrog/poppy-conformance@v0.1.0
        with:
          url: http://127.0.0.1:3000
          host: example.com
```

For `--allow-host`, `--skip-oauth-route`, or `--json > poppy-report.json`, call `npx poppy-conformance` directly in a `run:` step.

## TypeScript API

```sh
npm install -D poppy-conformance
```

```ts
import { runPoppyConformance, type PoppyOptions, type Report } from "poppy-conformance";

const options: PoppyOptions = {
  url: "http://127.0.0.1:3000",
  host: "example.com",
  // allowHosts, oauth, issuer, skipOAuthRoute, timeoutMs, runOfficialValidator, validatorPath
};

const report: Report = await runPoppyConformance(options);
if (!report.ok) {
  const failures = report.checks.filter((c) => !c.ok);
  throw new Error(failures.map((c) => `${c.name}: ${c.error}`).join("\n"));
}
```

Invalid `PoppyOptions` throw synchronously before any sockets open. Once probes begin, HTTP mismatches, connection errors (`ECONNREFUSED`, TLS failures), and timeouts return a `Report` with `ok: false` rather than throwing; the run stops early if the first connection fails or any request hits `timeoutMs`.

## Shared config vectors (for library authors)

If you are implementing a Poppy integration library, [`vectors/config-vectors.json`](vectors/config-vectors.json) (also exported as `poppy-conformance/vectors/config-vectors.json`) contains 50 shared test cases for validating publisher config. For JavaScript and TypeScript frameworks on Web `fetch` or Node.js 22.18+, `poppy-core` already implements these checks and prebuilds the HTTP responses.

```json
{
  "id": "api-only",
  "valid": true,
  "config": {
    "organization": { "name": "Example", "domain": "example.test" },
    "web": { "disabled": true },
    "apis": [
      { "type": "openapi", "url": "https://example.test/openapi.json", "description": "Catalog" },
      { "type": "mcp", "url": "https://api.example.test/mcp", "description": "Search" }
    ]
  }
}
```

Each vector tests user-supplied library options rather than HTTP responses. Translate field names to match your library's API without pre-filling missing optional keys in your test adapter, and check that your validator agrees with `valid`:

```ts
import assert from "node:assert/strict";
import suite from "poppy-conformance/vectors/config-vectors.json" with { type: "json" };

// Replace with your library's startup config validator.
import { parseOptions as validateConfig } from "poppy-core";

for (const { id, config, valid } of suite.vectors) {
  if (valid) assert.doesNotThrow(() => validateConfig(config), id);
  else assert.throws(() => validateConfig(config), TypeError, id);
}
```

## Running the upstream Poppy validator

To cross-check an HTTPS server against a local checkout of the [official Poppy validator](https://github.com/personal-agent-protocol/personal-agent-protocol/tree/1eef4ecc98c8f6e3b7199e644a1dc8e9a95c293e/kit/company/validate), install dependencies in that repository first and point `POPPY_VALIDATOR` at its entry point:

```sh
POPPY_VALIDATOR=../personal-agent-protocol/kit/company/validate/index.ts \
  npx poppy-conformance --url https://example.com --run-official-validator
```

The upstream validator fetches live HTTPS URLs directly, so `--url` must use `https://` and match `--host` (`--allow-host` and `--skip-oauth-route` are not supported here). For a local loopback HTTPS server, set `POPPY_VALIDATOR_ALLOW_PRIVATE=1` and test against `https://127.0.0.1:<port>` with `127.0.0.1:<port>` allowed on your server (or map your test domain to `127.0.0.1` in `/etc/hosts`). Upstream errors, warnings, and inconclusive results all fail the run.

## Contributing

Requires Node.js 22.18+ and OpenSSL (used by the HTTPS test fixtures):

```sh
npm ci
npm run typecheck
npm test
npm run build
```

After building, `node dist/cli.js` runs the local CLI.

## License

[MIT](LICENSE)
