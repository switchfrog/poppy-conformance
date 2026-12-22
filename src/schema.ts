import { isIP } from "node:net";
import { z } from "zod";

const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
export const host = z
  .string()
  .refine((value) => {
    const [name, port, extra] = value.split(":");
    return (
      extra === undefined &&
      name.length <= 253 &&
      name.includes(".") &&
      (!/^[0-9.]+$/.test(name) || isIP(name) === 4) &&
      name.split(".").every((part) => label.test(part)) &&
      (port === undefined || (/^[1-9]\d{0,4}$/.test(port) && +port <= 65535 && port !== "443"))
    );
  }, "Expected a dotted host, optionally with a non-default port")
  .brand<"Authority">();

const text = z.string().trim().min(1);
const https = z.string().refine((value) => {
  const authority = /^https:\/\/([^/?#]+)/.exec(value)?.[1];
  return (
    !!authority &&
    !/[\p{Cc}\s\\]/u.test(value) &&
    host.safeParse(authority).success &&
    URL.canParse(value)
  );
}, "Expected an HTTPS URL without credentials");
export const issuer = https
  .refine((value) => !/[?#]/.test(value), "Unexpected issuer query or fragment")
  .brand<"Issuer">();
export const scope = z.string().regex(/^[\x21\x23-\x5b\x5d-\x7e]+$/);
export const organization = z.object({ name: text, domain: host, logo_uri: https.optional() });
export const api = z.object({ type: text, url: https, description: text });
export const web = z
  .object({
    disabled: z.boolean().optional(),
    unscoped: z.boolean().optional(),
    browser_session_endpoint: https.optional(),
  })
  .refine(
    (value) => !(value.disabled && value.browser_session_endpoint),
    "Disabled web cannot offer browser join",
  )
  .refine(
    (value) => !value.unscoped || !!value.browser_session_endpoint,
    "Unscoped web requires browser join",
  );

export function hasChannel(value: {
  web?: z.output<typeof web> | undefined;
  apis?: unknown[] | undefined;
  agent?: unknown;
}) {
  return !!((value.web && !value.web.disabled) || value.apis?.length || value.agent);
}

const auth = z.object({
  issuer: issuer.optional(),
  disabled: z.boolean().optional(),
  scopes: z.record(scope, text).optional(),
  scope_hints: z
    .record(
      scope,
      z.object({
        changes: z.enum(["none", "reversible", "irreversible"]),
        personal_data: z.boolean(),
      }),
    )
    .optional(),
});
const protocol = z.object({
  type: text,
  endpoint: https,
  description: text,
  access: z.string().optional(),
});
const extension = z.object({ version: z.string().min(1), endpoint: https.optional() });
const standard = new Set([
  "browser-control",
  "disclosures",
  "links",
  "mediated-sign-in",
  "operations",
  "ucp",
]);
function extensionName(name: string) {
  return (
    standard.has(name) || (/^[^/:]+\/\S+$/.test(name) && host.safeParse(name.split("/")[0]).success)
  );
}
const reserved = new Set([
  "grant_type",
  "scope",
  "client_id",
  "client_secret",
  "client_assertion",
  "client_assertion_type",
  "resource",
  "sign_in_id",
  "one_time_code",
]);
const mediated = z.union([
  extension.extend({
    version: z.literal("1"),
    fields: z
      .array(
        z.object({
          name: text.refine((name) => !reserved.has(name)),
          label: text,
          secret: z.boolean(),
        }),
      )
      .min(1),
    scopes: z.array(scope).min(1),
  }),
  extension.extend({
    version: z
      .string()
      .min(1)
      .refine((v) => v !== "1"),
  }),
]);
const extensions = z
  .object({ "mediated-sign-in": z.array(mediated).min(1).optional() })
  .catchall(z.array(extension).min(1))
  .refine((value) => Object.keys(value).every(extensionName), "Invalid extension name");
const discovery = z
  .object({
    protocol_version: z.literal("1.0"),
    organization,
    supported_versions: z.record(z.string().regex(/^\d+\.\d+$/), https).optional(),
    auth: auth.optional(),
    web: web.optional(),
    apis: z.array(api).optional(),
    agent: z.object({ protocols: z.array(protocol).min(1) }).optional(),
    tasks: z.object({ endpoint: https }).optional(),
    extensions: extensions.optional(),
    oauth: z.never().optional(),
  })
  .refine(hasChannel, "Expected a web, API or agent channel");

const algorithms = z.array(text.refine((value) => value !== "none")).optional();
const metadata = z.object({
  resource: z.string(),
  authorization_servers: z.array(issuer).min(1),
  scopes_supported: z.array(scope).optional(),
  bearer_methods_supported: z.array(text).optional(),
  jwks_uri: https.optional(),
  resource_name: text.optional(),
  resource_documentation: https.optional(),
  resource_policy_uri: https.optional(),
  resource_tos_uri: https.optional(),
  tls_client_certificate_bound_access_tokens: z.boolean().optional(),
  dpop_bound_access_tokens_required: z.boolean().optional(),
  dpop_signing_alg_values_supported: algorithms,
  resource_signing_alg_values_supported: algorithms,
});

export function checkDiscovery(
  body: unknown,
  domain: z.output<typeof host>,
  expectedIssuer: z.output<typeof issuer> | undefined,
  disabled: boolean,
) {
  const doc = discovery.parse(body);
  if (Object.values(doc.supported_versions ?? {}).some((url) => new URL(url).host !== domain)) {
    throw new Error("supported_versions must link to the serving host");
  }
  if (doc.organization.domain !== domain) throw new Error(`Expected organization.domain ${domain}`);
  if (disabled && !doc.auth?.disabled) throw new Error("Expected auth.disabled: true");
  if (doc.auth?.issuer && doc.auth.issuer !== expectedIssuer)
    throw new Error("Unexpected auth.issuer");
  const signedIn = doc.agent?.protocols.some((p) => p.type === "poppy" && p.access === "signed_in");
  if (
    (!expectedIssuer || doc.auth?.disabled) &&
    (signedIn || doc.extensions?.["mediated-sign-in"])
  ) {
    throw new Error("Sign-in requires an enabled issuer");
  }
  return doc.auth?.issuer;
}

export function checkMetadata(
  body: unknown,
  domain: z.output<typeof host>,
  expectedIssuer: z.output<typeof issuer>,
  declaredIssuer?: string,
) {
  const doc = metadata.parse(body);
  if (doc.resource !== `https://${domain}`) throw new Error(`Expected resource https://${domain}`);
  if (!doc.authorization_servers.includes(expectedIssuer))
    throw new Error("Expected issuer in authorization_servers");
  if (doc.authorization_servers.length > 1 && !declaredIssuer)
    throw new Error("Multiple issuers require auth.issuer");
}
