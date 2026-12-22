import { execFile, execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { official } from "../src/official.js";

const validator = fileURLToPath(new URL("./validator.ts", import.meta.url));
it.each(["warn", "inconclusive", "redirect", "empty", "fail", "invalid", "crash"])(
  "rejects upstream %s with diagnostics",
  async (mode) => {
    const result = await official(`https://${mode}.test`, validator);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("validator stderr");
    if (mode === "inconclusive") {
      expect(result.error).toContain("MUST");
      expect(result.error).toContain("connection refused");
    }
  },
);
it("runs the CLI over trusted HTTPS and fails on a 500 response", async ({ onTestFinished }) => {
  const dir = mkdtempSync(join(tmpdir(), "poppy-https-"));
  const cert = join(dir, "cert.pem"),
    key = join(dir, "key.pem");
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-nodes",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:P-256",
      "-days",
      "1",
      "-keyout",
      key,
      "-out",
      cert,
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
    ],
    { stdio: "ignore" },
  );
  let broken = false;
  const server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
    const found = req.headers.host === domain && req.url === "/.well-known/poppy.json";
    res.writeHead(broken ? 500 : found ? 200 : 404, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    });
    res.end(
      JSON.stringify(
        found
          ? { protocol_version: "1.0", organization: { name: "Test", domain }, web: {} }
          : { error: "not found" },
      ),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(() => {
    server.close();
  });
  const domain = "127.0.0.1:" + (server.address() as AddressInfo).port;
  const run = (ca: string) =>
    promisify(execFile)(
      process.execPath,
      ["dist/cli.js", "--url", "https://" + domain, "--run-official-validator", "--json"],
      {
        env: { ...process.env, NODE_EXTRA_CA_CERTS: ca, POPPY_VALIDATOR: validator },
      },
    );
  const report = JSON.parse((await run(cert)).stdout);
  expect(report.ok).toBe(true);
  expect(report.checks.at(-1).summary).toContain("1 passed");
  const tls = await run("").catch((error) => error);
  expect(tls.code).toBe(1);
  expect(JSON.parse(tls.stdout).checks).toHaveLength(1);
  broken = true;
  await expect(run(cert)).rejects.toMatchObject({
    code: 1,
    stdout: expect.stringContaining("got 500"),
  });
}, 20000);
