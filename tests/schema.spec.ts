import { expect, it } from "vitest";
import { checkDiscovery, host, issuer } from "../src/schema.js";

const domain = host.parse("example.test");
const expected = issuer.parse("https://auth.example.test");
const base = { organization: { name: "Shop", domain }, protocol_version: "1.0", web: {} };
const field = { name: "code", label: "Code", secret: true };
const signIn = { version: "1", fields: [field], scopes: ["orders:read"] };
it.each([
  { "BAD NAME": [{ version: "1" }] },
  { "mediated-sign-in": [{ version: "1" }] },
  { "mediated-sign-in": [{ ...signIn, fields: [] }] },
  { "mediated-sign-in": [{ ...signIn, fields: [{ ...field, name: "grant_type" }] }] },
  { "mediated-sign-in": [{ ...signIn, scopes: ["bad scope"] }] },
])("rejects invalid extensions %j", (extensions) => {
  expect(() => checkDiscovery({ ...base, extensions }, domain, expected, false)).toThrow();
});
it("supports reserved and domain-qualified extensions", () => {
  const extensions = {
    "example.test/gift-wrap": [{ version: "1" }],
    "mediated-sign-in": [signIn],
    ucp: [{ version: "1" }],
  };
  expect(() => checkDiscovery({ ...base, extensions }, domain, expected, false)).not.toThrow();
  expect(() =>
    checkDiscovery({ ...base, extensions, auth: { disabled: true } }, domain, expected, true),
  ).toThrow();
});
it.each([
  "https://@auth.test",
  "https://auth.test:443",
  "https://auth.test/\x00",
  "https://auth.test/\x7f",
])("rejects an unsafe issuer %s", (value) => {
  expect(issuer.safeParse(value).success).toBe(false);
});
it("requires the disabled marker if configured", () => {
  expect(() => checkDiscovery(base, domain, expected, true)).toThrow("auth.disabled");
  expect(() =>
    checkDiscovery({ ...base, auth: { disabled: true, issuer: expected } }, domain, expected, true),
  ).not.toThrow();
});
