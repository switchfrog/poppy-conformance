import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { z } from "zod";
import { api, host, scope, issuer, web, organization, hasChannel } from "../src/schema.js";

const config = z
  .object({
    protocol_version: z.literal("1.0").optional(),
    organization,
    hosts: z.array(host).optional(),
    web: web.default({}),
    apis: z.array(api.extend({ type: z.enum(["openapi", "mcp"]) })).optional(),
    oauth: z
      .object({
        issuer,
        disabled: z.boolean().optional(),
        scopes_supported: z.array(scope).optional(),
      })
      .optional(),
  })
  .refine(hasChannel, "Enable web or list an API");

const suite: {
  version: number;
  protocol_version: string;
  vectors: { id: string; config: unknown; valid: boolean }[];
} = JSON.parse(readFileSync(new URL("../vectors/config-vectors.json", import.meta.url), "utf8"));

it("keeps the vector IDs unique and the format version explicit", () => {
  expect(suite).toMatchObject({ version: 1, protocol_version: "1.0" });
  expect(new Set(suite.vectors.map(({ id }) => id)).size).toBe(suite.vectors.length);
  expect(new Set(suite.vectors.map(({ valid }) => valid))).toEqual(new Set([true, false]));
});

it.each(suite.vectors)("$id", (vector) => {
  expect(config.safeParse(vector.config).success).toBe(vector.valid);
});
