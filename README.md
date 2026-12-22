# poppy-conformance

```sh
npx poppy-conformance --url http://127.0.0.1:3000 --host example.com
```

Start your server first. Replace the URL with its listening origin and `example.com` with the public authority it allows. Node 22.18+ runs the tests; the server can use any language. Before npm publication, run `npm install && npm run build` from this repository and use `node dist/cli.js` instead of `npx poppy-conformance`.

## What passes

This is a strict publisher profile for [Poppy 1.0 §3](https://personalagentprotocol.org/docs/1.0/spec.md) and [RFC 9728](https://www.rfc-editor.org/rfc/rfc9728). A minimal `GET /.well-known/poppy.json` returns 200 with `Content-Type: application/json; charset=utf-8`:

```json
{
  "protocol_version": "1.0",
  "organization": { "name": "Example", "domain": "example.com" },
  "web": {}
}
```

- `web: {}` offers guest browsing. The lowercase domain must match the allowed host, including a non-default port. HEAD must match GET's status, media type and cache policy without a body.
- Without an issuer, `/.well-known/oauth-protected-resource` must return JSON 404, **not a 200 HTML shell**. With `--issuer https://auth.example.com` expect 200 JSON, `resource` exactly `https://example.com` (no trailing slash), and the issuer in `authorization_servers`. Multiple servers require `auth.issuer` to select one.
- `--oauth none` and `--oauth configured` are inferred from whether you supply an issuer. To require `auth.disabled: true`, use `--oauth disabled --issuer https://auth.example.com`. Disabled sign-in **retains** issuer discovery. If your app owns the metadata route (`manageOAuthRoute: false`), test its actual response or explicitly use `--skip-oauth-route` for a discovery-only run.
- The URL sets the connection and TLS name. `--host` defaults to its authority. Repeat `--allow-host www.example.com` for additional public authorities; each is verified separately. Test a custom port with `--host shop.example.com:8443`. The runner checks exact, uppercase and default-port forms, preview and sibling hosts, forwarding headers, unlisted ports and malformed authorities.
- Valid unlisted hosts require JSON 404 and `Cache-Control: no-store`, without competing CDN cache policies. Only ambiguous Host probes (empty, comma, path, empty or nonnumeric port, double port) also accept HTTP 400 from the transport layer. A black-box test cannot identify which layer produced the 400. HTML success and 5xx always fail.

Use an isolated server you control. A typical single-host run makes 96 HTTP/1.1 requests. Proxies and rate limits can change results. Responses are limited to 1 MiB; `--timeout-ms` defaults to 5000 per request. The first connection failure or a timeout ends the run. HTTP is for testing; publish over HTTPS. Point `NODE_EXTRA_CA_CERTS` at your local CA if needed.

## CI and TypeScript

`--json` emits `{ ok, checks: [{ name, ok, status?, error?, summary? }] }` or `{ ok: false, error }` for invalid usage. Exit codes: 0 pass, 1 failed checks, 2 invalid invocation. `--version` prints the installed version.

```ts
import { runPoppyConformance } from "poppy-conformance";

const report = await runPoppyConformance({
  url: "http://127.0.0.1:3000",
  host: "example.com",
  issuer: "https://auth.example.com",
});
if (!report.ok) throw new Error(JSON.stringify(report.checks.filter(c => !c.ok)));
```

The API rejects invalid options. Other options include `allowHosts`, `oauth`, `skipOAuthRoute`, `timeoutMs`, `runOfficialValidator` and `validatorPath`.

After release, use this GitHub Actions job. Replace the install and start commands with your server's own and adjust its port and host.

```yaml
jobs:
  discovery:
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with:
          node-version: 24
      - run: npm ci
      - name: Start server and wait for discovery
        run: |
          npm start &
          curl --retry 15 --retry-connrefused --retry-delay 1 --fail --silent --show-error \
            -H 'Host: example.com' http://127.0.0.1:3000/.well-known/poppy.json
      - uses: switchfrog/poppy-conformance@v0.1.0
        with:
          url: http://127.0.0.1:3000
          host: example.com
```

The [composite action](action.yml) reads the package version from its checkout and accepts `oauth` and `issuer`. For machine-readable artifacts run the CLI with `--json > poppy-report.json`.

## Shared configuration cases

Download [config-vectors.json](vectors/config-vectors.json) or use `import suite from "poppy-conformance/vectors/config-vectors.json" with { type: "json" }`. Each vector is a full publisher **input**, not an HTTP response. Adapt names to your implementation, preserve omitted fields and compare acceptance, not error wording:

```ts
for (const { id, config, valid } of suite.vectors) {
  if (acceptsConfig(config) !== valid) throw new Error(id);
}
```

Use your validator for `acceptsConfig`. Format version 1 defaults to protocol version 1.0 and guest web access. Disabled web needs a nonempty API list. Config supports OpenAPI and MCP; wire documents can have additional API types. Config `oauth` maps to `auth` and protected resource metadata.

## Optional official checks

Set `POPPY_VALIDATOR` to the entry point in a **trusted checkout** of the [upstream validator](https://github.com/personal-agent-protocol/personal-agent-protocol/tree/1eef4ecc98c8f6e3b7199e644a1dc8e9a95c293e/kit/company/validate):

```sh
POPPY_VALIDATOR=../personal-agent-protocol/kit/company/validate/index.ts \
  npx poppy-conformance --url https://example.com --run-official-validator --json
```

This executes local code with `check --only discovery. --only metadata. --json` against a single matching HTTPS origin. It can contact linked documents and issuers. Set `POPPY_VALIDATOR_ALLOW_PRIVATE=1` only for isolated loopback fixtures. Warnings, inconclusive checks, failures and missing successful HTTPS discovery fail this strict profile. Skipped checks are reported. Diagnostics can include upstream stderr. This does not test sessions or complete sign-in.

## Development

Use Node 22.18+ and OpenSSL. Run `npm ci && npm run typecheck && npm test` with the public repository's package lock, or `npm install` to generate it on initial setup. Commit the lock before enabling CI. Release tags must match the package version. Prereleases publish to `next`; stable versions publish to `latest`. Only the publish job uses the protected `npm` environment and npm trusted publishing.

[MIT license](LICENSE)
