#!/usr/bin/env node
import { createRequire } from "node:module";
import { parseArgs } from "node:util";
import { runPoppyConformance } from "./index.js";

const usage = `poppy-conformance --url <http(s)://origin> [--host example.com]
  [--allow-host www.example.com] [--issuer https://auth.example.com]
  [--oauth none|configured|disabled] [--skip-oauth-route]
  [--timeout-ms 5000] [--json] [--run-official-validator]

Host defaults to the URL authority. OAuth is inferred from --issuer.
For official checks, set POPPY_VALIDATOR to kit/company/validate/index.ts.`;

function display(message: string) {
  return message
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"))
    .replaceAll("##[", "##\\u005b");
}

try {
  const { values } = parseArgs({
    options: {
      url: { type: "string" },
      host: { type: "string" },
      oauth: { type: "string" },
      "allow-host": { type: "string", multiple: true },
      "skip-oauth-route": { type: "boolean" },
      version: { type: "boolean", short: "v" },
      issuer: { type: "string" },
      "timeout-ms": { type: "string" },
      "run-official-validator": { type: "boolean" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.version) console.log(createRequire(import.meta.url)("../package.json").version);
  else if (values.help) console.log(usage);
  else {
    if (!values.url) throw new Error("Missing --url. Use --help for examples.");
    if (
      values.oauth !== undefined &&
      values.oauth !== "none" &&
      values.oauth !== "configured" &&
      values.oauth !== "disabled"
    )
      throw new Error(
        "Invalid --oauth " + values.oauth + "; expected none, configured or disabled",
      );
    const report = await runPoppyConformance({
      url: values.url,
      host: values.host,
      allowHosts: values["allow-host"],
      skipOAuthRoute: values["skip-oauth-route"],
      oauth: values.oauth,
      issuer: values.issuer,
      timeoutMs: Number(values["timeout-ms"] ?? 5000),
      runOfficialValidator: values["run-official-validator"],
    });
    if (values.json) console.log(JSON.stringify(report, null, 2));
    else {
      const failures = report.checks.filter((check) => !check.ok);
      for (const check of report.checks) {
        if (check.summary) console.log(`${check.name}: ${display(check.summary)}`);
        if (!check.ok)
          console.log(`FAIL ${check.name}: ${display(check.error ?? "Request failed")}`);
      }
      console.log(
        `${report.checks.length - failures.length}/${report.checks.length} checks passed`,
      );
    }
    process.exitCode = report.ok ? 0 : 1;
  }
} catch (error) {
  const message = error instanceof Error ? error.message : usage;
  if (process.argv.includes("--json")) console.log(JSON.stringify({ ok: false, error: message }));
  else console.error(display(message));
  process.exitCode = 2;
}
