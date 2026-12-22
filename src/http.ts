import * as http from "node:http";
import * as https from "node:https";
import { isIP } from "node:net";
import { isDeepStrictEqual } from "node:util";

const cacheHeaders = [
  "cache-control",
  "cdn-cache-control",
  "netlify-cdn-cache-control",
  "vercel-cdn-cache-control",
  "cloudflare-cdn-cache-control",
  "surrogate-control",
];

export interface Probe {
  host: string;
  policy: "allow" | "deny" | "ambiguous";
  forwarded?: string;
  accept?: "application/json";
}

export function probes(domain: string, allowed: Set<string>): Probe[] {
  const [name, port] = domain.split(":");
  const preview = [
    "preview.pages.dev",
    "demo.workers.dev",
    "test.vercel.app",
    "test.netlify.app",
    "localhost",
    "[::1]",
  ];
  let sentinel = "preview.pages.dev";
  while (allowed.has(sentinel)) sentinel = "other." + sentinel;
  const denied = new Set([
    ...preview,
    `www.${name}`,
    `staging.${name}`,
    `${name}.`,
    `${name}:0443`,
    `${name}:${port === "8443" ? "9443" : "8443"}`,
  ]);
  const ambiguous = new Set(["", `${name}:bogus`, `${name}:8443:443`, `${name}:443:443`]);
  if (port) {
    for (const host of [
      name,
      `${name}:443`,
      `www.${domain}`,
      `staging.${domain}`,
      `${name}.:${port}`,
      `${name}:0${port}`,
    ])
      denied.add(host);
    ambiguous.add(`${domain}:443`);
  }
  for (const authority of port ? [name, domain] : [domain]) {
    ambiguous.add(`${authority},${sentinel}`);
    ambiguous.add(`${authority}/path`);
    ambiguous.add(`${authority}:`);
    if (!isIP(name) && name.split(".").length > 2) {
      let sibling = authority.replace(/^[^.]+/, "poppy-denied");
      while (allowed.has(sibling)) sibling = "x-" + sibling;
      denied.add(sibling);
    }
  }
  const cases: Probe[] = [
    { host: domain, policy: "allow" },
    { host: domain, policy: "allow", accept: "application/json" },
  ];
  if (domain.toUpperCase() !== domain) cases.push({ host: domain.toUpperCase(), policy: "allow" });
  if (!port) cases.push({ host: name + ":443", policy: "allow" });
  cases.push(
    { host: domain, forwarded: sentinel, policy: "allow" },
    { host: sentinel, forwarded: domain, policy: "deny" },
  );
  for (const host of denied)
    if (!allowed.has(host.replace(/:443$/, ""))) cases.push({ host, policy: "deny" });
  for (const host of ambiguous) cases.push({ host, policy: "ambiguous" });
  return cases;
}

interface Response {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

export function request(origin: URL, path: string, method: string, probe: Probe, timeout: number) {
  const transport = origin.protocol === "https:" ? https : http;
  return new Promise<Response>((resolve, reject) => {
    const req = transport.request(
      new URL(path, origin),
      {
        agent: false,
        method,
        setHost: false,
        joinDuplicateHeaders: true,
        servername: isIP(origin.hostname) || origin.hostname.startsWith("[") ? "" : origin.hostname,
        signal: AbortSignal.timeout(timeout),
        headers: {
          Host: probe.host,
          Accept: probe.accept ?? "text/html",
          Connection: "close",
          ...(probe.forwarded && {
            "X-Forwarded-Host": probe.forwarded,
            Forwarded: `host="${probe.forwarded}"`,
          }),
        },
      },
      (res) => {
        const { statusCode: status, headers } = res;
        res.on("error", reject);
        if (method === "HEAD" && headers.connection?.toLowerCase() === "close") {
          const socket = res.socket;
          socket.once("data", () => socket.destroy(new Error("Unexpected HEAD body")));
          socket.once("close", () => {
            res.resume();
            resolve({ status: status!, headers, body: "" });
          });
          return;
        }
        const chunks: Buffer[] = [];
        let bytes = 0;
        res.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > 1024 * 1024) res.destroy(new Error("Response exceeds 1 MiB"));
          else chunks.push(chunk);
        });
        res.on("end", () => {
          try {
            const body = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
            resolve({ status: status!, headers, body });
          } catch {
            reject(new Error("Invalid UTF-8"));
          }
        });
      },
    );
    req.once("upgrade", (_, socket) => {
      socket.destroy();
      reject(new Error("Unexpected HTTP upgrade (101)"));
    });
    req.once("error", reject);
    req.end();
  });
}

function directives(value: string) {
  const parts: string[] = [];
  let start = 0,
    quoted = false;
  for (let i = 0; i <= value.length; i++) {
    if (quoted && value[i] === "\\") {
      i++;
      continue;
    }
    if (value[i] === '"') quoted = !quoted;
    if (!quoted && (value[i] === "," || i === value.length)) {
      const part = value
        .slice(start, i)
        .trim()
        .replace(/^[^=]+/, (name) => name.trim().toLowerCase());
      if (part) parts.push(part);
      start = i + 1;
    }
  }
  if (quoted) throw new Error("Unclosed quote in cache directive");
  return [...new Set(parts)].sort();
}

export function checkResponse(response: Response, expected: number) {
  const { status, headers } = response;
  if (status !== expected) throw new Error(`Expected ${expected}, got ${status}`);
  if (status === 400) return { status };
  const contentType = headers["content-type"] ?? "";
  if (
    !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(contentType) ||
    (expected === 200 && !contentType.includes(";"))
  ) {
    throw new Error("Expected application/json" + (expected === 200 ? "; charset=utf-8" : ""));
  }
  if (headers["content-encoding"] && headers["content-encoding"].toLowerCase() !== "identity")
    throw new Error("Unexpected Content-Encoding");
  const cache = new Map<string, string[]>();
  for (const name of cacheHeaders) {
    const value = headers[name];
    if (value === undefined && name !== "cache-control") continue;
    const parsed = directives(String(value ?? ""));
    if (status === 404 && !parsed.includes("no-store"))
      throw new Error(`Expected ${name}: no-store`);
    cache.set(name, parsed);
  }
  return { status, charset: contentType.includes(";"), cache };
}

export function checkHead(
  head: ReturnType<typeof checkResponse>,
  get: ReturnType<typeof checkResponse>,
) {
  if (!isDeepStrictEqual(head, get))
    throw new Error("HEAD status, content-type or cache policy differs from GET");
}

export function jsonBody({ body, status }: Response) {
  let object: unknown;
  try {
    object = JSON.parse(body);
  } catch {
    throw new Error("Invalid JSON");
  }
  if (!object || typeof object !== "object" || Array.isArray(object))
    throw new Error("Expected a JSON object");
  if (
    status === 404 &&
    [
      "organization",
      "resource",
      "authorization_servers",
      "auth",
      "apis",
      "protocol_version",
      "scopes_supported",
    ].some((key) => key in object)
  )
    throw new Error("404 exposed discovery metadata");
  return object;
}
