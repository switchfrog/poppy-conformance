import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer, type IncomingMessage } from "node:http";
import { createServer as tcpServer, type AddressInfo } from "node:net";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";
import { runPoppyConformance, type PoppyOptions } from "../src/index.js";

const apex = "example.test";
const issuer = "https://auth.example.test/shop";
const configured = { oauth: "configured", issuer } as const;
const servers: ReturnType<typeof tcpServer>[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

async function listen(server: ReturnType<typeof tcpServer>) {
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

interface Reply {
  status: number;
  headers: Record<string, string>;
  data: Record<string, unknown>;
  raw?: string | Buffer;
}

async function fixture(
  options: Partial<PoppyOptions> = {},
  mutate?: (reply: Reply, req: IncomingMessage, discovery: boolean) => void,
) {
  const host = options.host ?? apex;
  const url = await listen(
    createServer((req, res) => {
      const authority = req.headers.host?.toLowerCase();
      const allowed = authority === host || (!host.includes(":") && authority === host + ":443");
      const discovery = req.url === "/.well-known/poppy.json";
      const published =
        discovery || (req.url === "/.well-known/oauth-protected-resource" && options.issuer);
      const reply: Reply = {
        status: allowed && published ? 200 : 404,
        headers: { "content-type": "application/json; charset=utf-8" },
        data: { statusCode: 404 },
      };
      if (reply.status === 404) reply.headers["cache-control"] = "no-store";
      else if (discovery)
        reply.data = {
          protocol_version: "1.0",
          organization: { name: "Shop", domain: host },
          web: {},
          ...(options.issuer && { auth: { issuer: options.issuer } }),
        };
      else
        reply.data = {
          resource: `https://${host}`,
          authorization_servers: [options.issuer],
          scopes_supported: ["orders:read"],
        };
      mutate?.(reply, req, discovery);
      res.writeHead(reply.status, reply.headers);
      res.end(reply.raw ?? JSON.stringify(reply.data));
    }),
  );
  return { url, host, ...options };
}

it.each([{}, configured, { ...configured, host: "shop.test:8443" }])(
  "passes a compliant server: %j",
  async (options) => {
    const result = await runPoppyConformance(await fixture(options));
    expect(result.checks.filter((check) => !check.ok)).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.checks).toHaveLength("host" in options ? 128 : 96);
  },
);

it("sends exact Host values, including empty, without swapping in the connection host", async () => {
  const hosts = new Set<string | undefined>();
  const options = await fixture({}, (_, req) => {
    hosts.add(req.headers.host);
  });
  await runPoppyConformance(options);
  expect(hosts).toEqual(
    new Set([
      apex,
      "EXAMPLE.TEST",
      "example.test:443",
      "www.example.test",
      "staging.example.test",
      "preview.pages.dev",
      "demo.workers.dev",
      "test.vercel.app",
      "test.netlify.app",
      "example.test.",
      "",
      "example.test,preview.pages.dev",
      "example.test/path",
      "example.test:",
      "example.test:bogus",
      "example.test:0443",
      "example.test:8443",
      "example.test:8443:443",
      "example.test:443:443",
      "localhost",
      "[::1]",
    ]),
  );
});

it.each([
  [
    "SPA fallback",
    (r, _, discovery) => {
      if (!discovery) {
        r.status = 200;
        r.headers["content-type"] = "text/html";
        r.raw = "<html>";
      }
    },
    "Expected 404",
  ],
  [
    "preview leak",
    (r, req) => {
      if (req.headers.host === "test.vercel.app") r.status = 200;
    },
    "Expected 404",
  ],
  [
    "trusted forwarded host",
    (r, req) => {
      if (req.headers["x-forwarded-host"] === apex) r.status = 200;
    },
    "Expected 404",
  ],
  [
    "missing no-store",
    (r) => {
      delete r.headers["cache-control"];
    },
    "no-store",
  ],
  [
    "Cloudflare cache override",
    (r) => {
      r.headers["cloudflare-cdn-cache-control"] = "public, max-age=86400";
    },
    "cloudflare-cdn-cache-control",
  ],
  [
    "inconsistent CDN cache headers",
    (r, req) => {
      if (r.status === 200)
        r.headers["cdn-cache-control"] = req.method === "HEAD" ? "no-store" : "max-age=60";
    },
    "differs",
  ],
  [
    "Netlify ISR",
    (r) => {
      r.headers["netlify-cdn-cache-control"] = "public, max-age=180";
    },
    "netlify-cdn-cache-control",
  ],
  [
    "metadata on denial",
    (r) => {
      if (r.status === 404) r.data.resource = "https://example.test";
    },
    "exposed",
  ],
  [
    "HTML on 404",
    (r) => {
      if (r.status === 404) r.raw = "<html>";
    },
    "Invalid JSON",
  ],
  [
    "missing charset",
    (r) => {
      r.headers["content-type"] = "application/json";
    },
    "charset",
  ],
  [
    "HEAD redirects",
    (r, req) => {
      if (req.method === "HEAD") r.status = 302;
    },
    "got 302",
  ],
  [
    "HEAD cache mismatch",
    (r, req) => {
      if (req.method === "HEAD") r.headers["cache-control"] = "no-store";
    },
    "differs",
  ],
  [
    "issuerless auth",
    (r) => {
      r.data.auth = { issuer };
    },
    "auth.issuer",
  ],
] satisfies [string, NonNullable<Parameters<typeof fixture>[1]>, string][])(
  "rejects %s",
  async (_, mutate, error) => {
    const report = await runPoppyConformance(await fixture({}, mutate));
    expect(report.ok).toBe(false);
    expect(report.checks.some((check) => check.error?.includes(error))).toBe(true);
  },
);

it("accepts equivalent media types on GET and HEAD", async () => {
  const options = await fixture({}, (reply, req) => {
    if (req.method === "HEAD") reply.headers["content-type"] = 'Application/JSON; Charset="UTF-8"';
  });
  expect((await runPoppyConformance(options)).ok).toBe(true);
});

it("rejects default-port leaks on a custom-port-only deployment", async () => {
  const options = await fixture({ ...configured, host: "shop.test:8443" }, (reply, req) => {
    if (req.headers.host === "shop.test" || req.headers.host === "shop.test:443")
      reply.status = 200;
  });
  const failures = (await runPoppyConformance(options)).checks.filter((check) => !check.ok);
  expect(failures).toHaveLength(8);
});

it("catches a server stripping :443 from a custom port on both routes", async () => {
  const host = "shop.test:8443";
  const options = await fixture({ ...configured, host }, (reply, req) => {
    if (req.headers.host === `${host}:443`) reply.status = 200;
  });
  const failures = (await runPoppyConformance(options)).checks.filter((check) => !check.ok);
  expect(failures).toHaveLength(4);
  for (const check of failures) expect(check.name).toContain("shop.test:8443:443");
});

it.each([
  [{ protocol_version: "0.4" }, "protocol_version"],
  [{ supported_versions: { "0.3": "https://other.test/old.json" } }, "supported_versions"],
  [{ organization: { domain: "EXAMPLE.TEST", name: "Shop" } }, "organization.domain"],
  [{ organization: { domain: apex } }, "organization.name"],
  [{ web: undefined, apis: [] }, "channel"],
  [{ web: { unscoped: true } }, "web"],
  [{ web: { browser_session_endpoint: "http://example.test" } }, "browser_session_endpoint"],
  [
    { apis: [{ type: "mcp", url: "https://user@example.test", description: "Search" }] },
    "apis.0.url",
  ],
  [{ auth: { issuer: `${issuer}?q` } }, "auth.issuer"],
  [{ auth: { issuer: "https://different.test" } }, "auth.issuer"],
  [{ oauth: { issuer } }, "oauth"],
] as const)("rejects malformed discovery %j", async (change, error) => {
  const options = await fixture(configured, (reply, _, discovery) => {
    if (discovery && reply.status === 200) Object.assign(reply.data, change);
  });
  expect((await runPoppyConformance(options)).checks[0].error).toContain(error);
});

it.each([
  [{ resource: "https://example.test/" }, "resource"],
  [{ resource: "http://example.test" }, "resource"],
  [{ scopes_supported: ["bad scope"] }, "scopes_supported"],
  [{ authorization_servers: ["https://auth.example.test"] }, "authorization_servers"],
  [{ authorization_servers: [issuer, "http://bad.test"] }, "authorization_servers"],
  [{ authorization_servers: [issuer, "https://other.test"] }, "auth.issuer"],
] as const)("rejects malformed metadata %j", async (change, error) => {
  const options = await fixture(configured, (reply, _, discovery) => {
    if (discovery) delete reply.data.auth;
    else if (reply.status === 200) Object.assign(reply.data, change);
  });
  expect((await runPoppyConformance(options)).checks[2].error).toContain(error);
});

it("allows implicit selection for one issuer and explicit selection for multiple", async () => {
  const options = await fixture(configured, (reply, req, discovery) => {
    if (req.headers.host === apex) {
      if (discovery) delete reply.data.auth;
    } else if (!discovery && reply.status === 200)
      reply.data.authorization_servers = ["https://other.test", issuer];
  });
  expect((await runPoppyConformance(options)).ok).toBe(true);
});

it("fails HEAD responses with bytes on the wire", async () => {
  const url = await listen(
    tcpServer((socket) =>
      socket.once("data", () => {
        socket.end(
          "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: 2\r\n\r\n{}",
        );
      }),
    ),
  );
  expect((await runPoppyConformance({ url, host: apex })).checks[1].ok).toBe(false);
});

it("detects HEAD bodies sent after the header packet", async () => {
  const url = await listen(
    tcpServer((socket) =>
      socket.once("data", () => {
        socket.write(
          "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: 2\r\n\r\n",
        );
        setTimeout(() => socket.end("{}"), 5);
      }),
    ),
  );
  expect((await runPoppyConformance({ url, host: apex })).checks[1].error).toContain("HEAD body");
});

it("reports stalled connections as failures, not missing issuers", async () => {
  const url = await listen(createServer(() => {}));
  const result = await runPoppyConformance({ url, host: apex, timeoutMs: 10 });
  expect(result.ok).toBe(false);
  expect(result.checks.every((check) => !check.ok && check.error)).toBe(true);
  expect(result.checks).toHaveLength(1);
  expect(result.checks[0].error).toContain("Timed out after 10 ms");
});

it("runs the compiled CLI and separates test failures from usage errors", async () => {
  const { url } = await fixture();
  const run = (...args: string[]) =>
    promisify(execFile)(process.execPath, ["dist/cli.js", "--url", url, "--host", apex, ...args]);
  expect((await run()).stdout).toContain("96/96");
  await expect(run("--json", "--oauth", "configured", "--issuer", issuer)).rejects.toMatchObject({
    code: 1,
    stdout: expect.stringContaining('"ok": false'),
  });
  await expect(run("--oauth", "configured")).rejects.toMatchObject({ code: 2 });
  await expect(run("--run-official-validator")).rejects.toMatchObject({
    code: 2,
    stderr: expect.stringContaining("HTTPS"),
  });
});

it("permits early 400s only on ambiguous authorities", async () => {
  const malformed = [
    "",
    apex + ":",
    apex + "/path",
    apex + ":bogus",
    apex + ":8443:443",
    apex + ":443:443",
    apex + ",preview.pages.dev",
  ];
  const options = await fixture({}, (reply, req) => {
    if (malformed.includes(req.headers.host!)) {
      reply.status = 400;
      reply.headers = {};
      reply.raw = "Bad Request";
    }
  });
  const result = await runPoppyConformance(options);
  expect(result.ok).toBe(true);
  expect(result.checks.filter((c) => c.status === 400)).toHaveLength(28);
});
it.each([
  [apex, 400],
  ["preview.pages.dev", 400],
  [apex + ":8443", 400],
  [apex + "/path", 200],
  [apex + ":bogus", 500],
] as const)("rejects %s returning %i", async (host, status) => {
  const options = await fixture({}, (reply, req) => {
    if (req.headers.host === host) {
      reply.status = status;
      reply.raw = "<html>";
    }
  });
  expect((await runPoppyConformance(options)).ok).toBe(false);
});
it("rejects quoted no-store, even after an escaped quote", async () => {
  const options = await fixture({}, (reply) => {
    if (reply.status === 404)
      reply.headers["cache-control"] = 'public, no-cache="x-test\\\\", no-store, x"';
  });
  expect((await runPoppyConformance(options)).ok).toBe(false);
});
it("compares cache directive sets regardless of order or directive case", async () => {
  const options = await fixture({}, (reply, req) => {
    reply.headers["cache-control"] =
      req.method === "HEAD" ? "private, NO-STORE" : "no-store, private";
  });
  expect((await runPoppyConformance(options)).ok).toBe(true);
});
it("preserves custom ports and checks tenant siblings", async () => {
  const hosts = new Set([
    "www.shop.example.test:8443",
    "staging.shop.example.test:8443",
    "shop.example.test.:8443",
    "shop.example.test:08443",
    "shop.example.test:8443/path",
    "shop.example.test:8443:",
    "shop.example.test:8443,preview.pages.dev",
    "poppy-denied.example.test:8443",
  ]);
  const options = await fixture({ host: "shop.example.test:8443" }, (reply, req) => {
    if (hosts.has(req.headers.host!)) reply.status = 200;
  });
  expect((await runPoppyConformance(options)).checks.filter((c) => !c.ok)).toHaveLength(
    hosts.size * 4,
  );
});
it("does not deny the configured preview sentinel", async () => {
  expect((await runPoppyConformance(await fixture({ host: "preview.pages.dev" }))).ok).toBe(true);
});
it("tests every explicitly allowed host against its own authority", async () => {
  const options = await fixture({ allowHosts: ["www.example.test"] }, (reply, req, discovery) => {
    if (discovery && req.headers.host?.toLowerCase().replace(/:443$/, "") === "www.example.test") {
      reply.status = 200;
      reply.data = {
        protocol_version: "1.0",
        organization: { name: "WWW", domain: "www.example.test" },
        web: {},
      };
    }
  });
  expect((await runPoppyConformance(options)).ok).toBe(true);
});
it("requires disabled sign-in when requested and skips only explicitly unmanaged routes", async () => {
  const options = await fixture({ issuer, oauth: "disabled" }, (reply, _, discovery) => {
    if (discovery && reply.status === 200) reply.data.auth = { issuer, disabled: true };
    if (!discovery) reply.status = 404;
  });
  expect((await runPoppyConformance(options)).ok).toBe(false);
  const result = await runPoppyConformance({ ...options, skipOAuthRoute: true });
  expect(result.ok).toBe(true);
  expect(result.checks.every((c) => c.name.includes("poppy.json"))).toBe(true);
});
it.each([
  [
    "vercel denial",
    (r) => {
      if (r.status === 404) r.headers["vercel-cdn-cache-control"] = "max-age=60";
    },
  ],
  [
    "surrogate denial",
    (r) => {
      if (r.status === 404) r.headers["surrogate-control"] = "max-age=1";
    },
  ],
  [
    "auth leak",
    (r) => {
      if (r.status === 404) r.data.auth = { issuer };
    },
  ],
  [
    "content encoding",
    (r) => {
      r.headers["content-encoding"] = "gzip";
    },
  ],
  [
    "large body",
    (r) => {
      r.raw = " ".repeat(1024 * 1024 + 1);
    },
  ],
  [
    "invalid UTF-8",
    (r) => {
      r.raw = Buffer.from([255]);
    },
  ],
] satisfies [string, (reply: Reply) => void][])("detects %s", async (_, mutate) => {
  expect((await runPoppyConformance(await fixture({}, mutate))).ok).toBe(false);
});
it("returns CLI JSON instead of hanging on an HTTP upgrade", async () => {
  const url = await listen(
    tcpServer((socket) =>
      socket.once("data", () =>
        socket.end(
          "HTTP/1.1 101 Switching Protocols\r\nConnection: upgrade\r\nUpgrade: test\r\n\r\n",
        ),
      ),
    ),
  );
  await expect(
    promisify(execFile)(process.execPath, ["dist/cli.js", "--url", url, "--host", apex, "--json"]),
  ).rejects.toMatchObject({ code: 1, stdout: expect.stringContaining("101") });
});
it("escapes injected log lines in CLI diagnostics", async () => {
  const { url } = await fixture({}, (reply) => {
    reply.data.extensions = { "bad\n::error::forged": [] };
  });
  const result = await promisify(execFile)(process.execPath, [
    "dist/cli.js",
    "--url",
    url,
    "--host",
    apex,
  ]).catch((error) => error);
  expect(result.code).toBe(1);
  expect(result.stdout).toContain("extensions");
  expect(result.stdout).not.toContain("\n::error::");
});
it("reports the installed version, help, and JSON usage errors", async () => {
  const cli = (...args: string[]) =>
    promisify(execFile)(process.execPath, ["dist/cli.js", ...args]);
  expect((await cli("--version")).stdout).toMatch(/^\d+\.\d+\.\d+/);
  expect((await cli("--help")).stdout).toContain("--issuer");
  await expect(cli("--json")).rejects.toMatchObject({
    code: 2,
    stdout: expect.stringContaining("--url"),
  });
});

it("reports a failed startup connection once", async () => {
  const server = createServer();
  const url = await listen(server);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const result = await runPoppyConformance({ url, host: apex });
  expect(result.checks).toHaveLength(1);
  expect(result.checks[0].error).toMatch(/ECONNREFUSED|Connection failed/);
});
it("rejects duplicate content types", async () => {
  const url = await listen(
    createServer((req, res) => {
      res.writeHead(200, [
        "Content-Type",
        "application/json; charset=utf-8",
        "Content-Type",
        "text/html",
      ]);
      res.end("{}");
    }),
  );
  expect((await runPoppyConformance({ url, host: apex })).checks[0].error).toContain(
    "application/json",
  );
});
it("checks the JSON accept header, not only browser responses", async () => {
  const options = await fixture({}, (r, req) => {
    if (req.headers.accept === "application/json") r.status = 406;
  });
  expect((await runPoppyConformance(options)).checks.some((c) => c.error?.includes("406"))).toBe(
    true,
  );
});
it("checks disabled sign-in with retained issuer discovery", async () => {
  const options = await fixture({ issuer, oauth: "disabled" }, (r, _, p) => {
    if (p && r.status === 200) r.data.auth = { issuer, disabled: true };
  });
  expect((await runPoppyConformance(options)).ok).toBe(true);
});
