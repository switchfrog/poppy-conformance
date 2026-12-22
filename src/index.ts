import { z } from "zod";
import { probes, request, checkHead, jsonBody, checkResponse } from "./http.js";
import { checkDiscovery, checkMetadata, host, issuer } from "./schema.js";
import { official } from "./official.js";

export interface PoppyOptions {
  url: string;
  host?: string | undefined;
  allowHosts?: string[] | undefined;
  oauth?: "none" | "configured" | "disabled" | undefined;
  issuer?: string | undefined;
  skipOAuthRoute?: boolean | undefined;
  timeoutMs?: number | undefined;
  runOfficialValidator?: boolean | undefined;
  validatorPath?: string | undefined;
}

export interface Check {
  name: string;
  ok: boolean;
  status?: number;
  error?: string;
  summary?: string;
}

export interface Report {
  ok: boolean;
  checks: Check[];
}

const poppy = "/.well-known/poppy.json";
const oauth = "/.well-known/oauth-protected-resource";

function settings(options: PoppyOptions) {
  const origin = new URL(options.url);
  if (!/^https?:$/.test(origin.protocol) || origin.href !== origin.origin + "/")
    throw new Error("Expected --url to be a bare HTTP(S) origin without credentials");
  const domains = new Set(
    [options.host ?? origin.host, ...(options.allowHosts ?? [])].map((value) => {
      const result = host.safeParse(value.toLowerCase());
      if (!result.success)
        throw new Error(
          "Set --host and --allow-host to dotted domains, optionally with a non-443 port",
        );
      return result.data;
    }),
  );
  const mode = options.oauth ?? (options.issuer === undefined ? "none" : "configured");
  if (mode !== "none" && mode !== "configured" && mode !== "disabled")
    throw new Error("Invalid --oauth " + mode + "; expected none, configured or disabled");
  if (mode === "none" && options.issuer !== undefined)
    throw new Error("--oauth none cannot include --issuer");
  const expectedIssuer = mode === "none" ? undefined : issuer.safeParse(options.issuer);
  if (expectedIssuer && !expectedIssuer.success)
    throw new Error("Set --issuer to an HTTPS issuer without credentials, query or fragment");
  const timeout = options.timeoutMs ?? 5000;
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 120000)
    throw new Error("--timeout-ms must be 1–120000");
  if (
    options.runOfficialValidator &&
    ([...domains][0] !== origin.host ||
      origin.protocol !== "https:" ||
      domains.size !== 1 ||
      options.skipOAuthRoute)
  )
    throw new Error("Official validation requires one matching HTTPS origin and both routes");
  return {
    origin,
    domains,
    timeout,
    issuer: expectedIssuer?.data,
    disabled: mode === "disabled",
    paths: options.skipOAuthRoute ? [poppy] : [poppy, oauth],
  };
}

function describeError(error: unknown, timeout: number) {
  if (error instanceof z.ZodError)
    return error.issues
      .slice(0, 8)
      .map((issue) => `${issue.path.join(".") || "document"}: ${issue.message}`)
      .join("; ");
  if (!(error instanceof Error)) return "Request failed";
  if (error.name === "AbortError") return `Timed out after ${timeout} ms`;
  if (/wrong version number|packet length too long/i.test(error.message))
    return "TLS handshake failed. Is the server using http://?";
  const cause = error instanceof AggregateError ? error.errors[0] : error;
  return cause?.message || "Connection failed. Check --url and server readiness.";
}

export async function runPoppyConformance(options: PoppyOptions): Promise<Report> {
  const { origin, domains, timeout, issuer, disabled, paths } = settings(options);
  const checks: Check[] = [];
  for (const domain of domains) {
    for (const probe of probes(domain, domains)) {
      let declaredIssuer: string | undefined;
      for (const path of paths) {
        const expected = probe.policy === "allow" && (path === poppy || issuer) ? 200 : 404;
        let get;
        for (const method of ["GET", "HEAD"]) {
          const check: Check = {
            name: `${method} ${path} Host=${JSON.stringify(probe.host)}${probe.forwarded ? " X-Forwarded-Host=" + probe.forwarded : ""}${probe.accept ? " Accept=" + probe.accept : ""}`,
            ok: false,
          };
          checks.push(check);
          try {
            const response = await request(origin, path, method, probe, timeout);
            check.status = response.status;
            const early = probe.policy === "ambiguous" && response.status === 400;
            const policy = checkResponse(response, early ? 400 : expected);
            if (method === "GET") {
              get = policy;
              const body = early ? undefined : jsonBody(response);
              if (expected === 200 && path === poppy)
                declaredIssuer = checkDiscovery(body, domain, issuer, disabled);
              else if (expected === 200 && issuer)
                checkMetadata(body, domain, issuer, declaredIssuer);
            } else if (get) checkHead(policy, get);
            check.ok = true;
          } catch (error) {
            check.error = describeError(error, timeout);
            if (
              check.status === undefined &&
              (checks.length === 1 || (error instanceof Error && error.name === "AbortError"))
            )
              return { ok: false, checks };
          }
        }
      }
    }
  }
  if (options.runOfficialValidator)
    checks.push(
      await official(origin.origin, options.validatorPath ?? process.env.POPPY_VALIDATOR),
    );
  return { ok: checks.every((check) => check.ok), checks };
}
