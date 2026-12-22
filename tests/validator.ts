import { get } from "node:https";
import { once } from "node:events";

const [, , command, origin] = process.argv;
if (command !== "check") throw new Error("Expected check");
const { hostname } = new URL(origin);
console.error("validator stderr");
if (hostname === "crash.test") process.exit(2);
if (hostname === "invalid.test") {
  console.log("invalid");
  process.exit(0);
}
let status = "pass";
if (hostname === "127.0.0.1") {
  const [response] = await once(get(origin + "/.well-known/poppy.json"), "response");
  response.resume();
  if (response.statusCode !== 200) status = "fail";
}
if (hostname === "fail.test") status = "fail";
if (hostname === "inconclusive.test" || hostname === "warn.test") status = "warn";
const empty = hostname === "empty.test";
const inconclusive = hostname === "inconclusive.test";
const id = hostname === "redirect.test" ? "discovery.redirects-https" : "discovery.https";
const results = empty
  ? []
  : [
      {
        id,
        status,
        level: hostname === "warn.test" ? "SHOULD" : "MUST",
        inconclusive,
        got: "connection refused",
        cause: "issuer unavailable",
      },
    ];
if (inconclusive)
  results.push({
    ...results[0],
    id: "discovery.redirects-https",
    status: "pass",
    inconclusive: false,
  });
const total = {
  pass: results.filter((r) => r.status === "pass").length,
  fail: Number(status === "fail"),
  warn: Number(status === "warn"),
  skip: 0,
};
console.log(JSON.stringify({ summary: { total }, results }));
if (status === "fail") process.exitCode = 1;
