import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import type { Check } from "./index.js";

const count = z.int().nonnegative();
const output = z.object({
  summary: z.object({ total: z.object({ pass: count, fail: count, warn: count, skip: count }) }),
  results: z.array(
    z.object({
      id: z.string(),
      status: z.enum(["pass", "fail", "warn", "skip"]),
      level: z.enum(["MUST", "SHOULD"]),
      inconclusive: z.boolean().optional(),
      got: z.string().optional(),
      cause: z.string().optional(),
      summary: z.string().optional(),
    }),
  ),
});

export async function official(origin: string, path: string | undefined): Promise<Check> {
  const name = "Official Poppy discovery and metadata";
  if (!path)
    return { name, ok: false, error: "Set POPPY_VALIDATOR to kit/company/validate/index.ts" };
  let stderr = "";
  try {
    const cwd = await mkdtemp(join(tmpdir(), "poppy-conformance-"));
    try {
      const args = [
        resolve(path),
        "check",
        origin,
        "--only",
        "discovery.",
        "--only",
        "metadata.",
        "--json",
      ];
      const { stdout, error } = await new Promise<{ stdout: string; error: Error | null }>(
        (done) => {
          execFile(
            process.execPath,
            args,
            { cwd, timeout: 60000, maxBuffer: 4 * 1024 * 1024 },
            (error, stdout, diagnostics) => {
              stderr = diagnostics.trim().slice(0, 2048);
              done({ stdout, error });
            },
          );
        },
      );
      const {
        summary: { total },
        results,
      } = output.parse(JSON.parse(stdout));
      const summary = `${total.pass} passed, ${total.fail} failed, ${total.warn} warnings, ${total.skip} skipped`;
      const problems = results
        .filter((r) => r.status === "warn" || r.status === "fail" || r.inconclusive)
        .map((r) =>
          [r.id, r.level, r.inconclusive ? "inconclusive" : r.status, r.got, r.cause, r.summary]
            .filter(Boolean)
            .join(": "),
        );
      if (!total.pass || !results.some((r) => r.id === "discovery.https" && r.status === "pass"))
        problems.push("No successful discovery.https check");
      if (error || total.fail || total.warn || problems.length)
        return {
          name,
          ok: false,
          summary,
          error: [...problems, stderr].filter(Boolean).join("; ") || "Validator failed",
        };
      return { name, ok: true, summary: stderr ? summary + "; " + stderr : summary };
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  } catch {
    return {
      name,
      ok: false,
      error:
        "Validator could not run or returned invalid JSON; check POPPY_VALIDATOR, Node and temporary directory. " +
        stderr,
    };
  }
}
