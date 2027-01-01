import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { checkPublishers } from "./npm-check.ts";

const PACKAGES = ["@grove/fern", "@grove/fern-kit", "moss"];
const ENV = {
  ACTIONS_ID_TOKEN_REQUEST_URL: "https://pipelines.actions.githubusercontent.com/oidc?api-version=2.0",
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: "secret-request",
};
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
type Answer = (attempt: number, signal: AbortSignal) => Response;

// Answers like GitHub and npm. Every token contains "secret-" and is different.
async function check(t: TestContext, answers: Record<string, Answer> = {}, now = () => 0) {
  const calls: { service: string; url: string; method?: string; bearer: string | null; redirect?: string }[] = [];
  const sleeps: number[] = [];
  const attempts: Record<string, number> = {};
  const masks: string[] = [];
  let log = "";
  let ids = 0;
  const fetchMock = t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    const bearer = new Headers(init.headers).get("authorization");
    const github = url.startsWith("https://pipelines.");
    const service = github ? "GitHub" : decodeURIComponent(url.split("/package/")[1]);
    calls.push({ service, url, method: init.method, bearer, redirect: init.redirect });
    const attempt = attempts[service] = (attempts[service] ?? 0) + 1;
    const answer = answers[service]?.(attempt, init.signal!);
    return answer ?? (github ? json(200, { value: `secret-id-${++ids}` }) : json(201, { token: `secret-npm-${service.length}` }));
  });
  // The runner masks only what it prints after the command, and reads stderr first.
  const logMock = t.mock.method(console, "log", (text: string) => {
    for (const line of text.split("\n")) {
      if (line.startsWith("::add-mask::")) masks.push(line.slice(12));
      else log += `${masks.reduce((rest, secret) => rest.replaceAll(secret, "***"), line)}\n`;
    }
  });
  const errorMock = t.mock.method(console, "error", () => assert.fail("stderr is logged before masks"));
  try {
    const passed = await checkPublishers(PACKAGES, ENV, { now, sleep: async ms => { sleeps.push(ms); } });
    assert(!log.includes("secret-"), `Token in the log: ${log}`);
    assert(!/^::/m.test(log), `Workflow command in the log: ${log}`);
    return { passed, log, calls, sleeps, masks };
  } finally {
    for (const mock of [fetchMock, logMock, errorMock]) mock.mock.restore();
  }
}

test("asks npm for every package with its own GitHub token and masks each token", async t => {
  const { passed, calls, masks } = await check(t);
  assert.equal(passed, true);
  const github = {
    service: "GitHub", method: "GET", bearer: "Bearer secret-request", redirect: "manual",
    url: `${ENV.ACTIONS_ID_TOKEN_REQUEST_URL}&audience=npm%3Aregistry.npmjs.org`,
  };
  const npm = (service: string, path: string, id: number) => ({
    service, method: "POST", bearer: `Bearer secret-id-${id}`, redirect: "manual",
    url: `https://registry.npmjs.org/-/npm/v1/oidc/token/exchange/package/${path}`,
  });
  assert.deepEqual(calls, [
    github, npm("@grove/fern", "@grove%2ffern", 1),
    github, npm("@grove/fern-kit", "@grove%2ffern-kit", 2),
    github, npm("moss", "moss", 3),
  ]);
  assert.deepEqual(masks, ["secret-request", "secret-id-1", "secret-npm-11", "secret-id-2", "secret-npm-15", "secret-id-3", "secret-npm-4"]);
});

test("lists every refused package with npm's reason and what to fix", async t => {
  const { passed, log, calls, sleeps } = await check(t, {
    "@grove/fern": () => json(404, { message: "package not found" }),
    moss: () => json(401, { message: "no match for secret-id-3\n::error::oops", detail: "private" }),
  });
  assert.equal(passed, false);
  assert.match(log, /- @grove\/fern: npm refused with HTTP 404 "package not found"\n- moss: npm refused with HTTP 401 "no match for \*\*\*\\n::error::oops"\n/);
  assert(!log.includes("fern-kit") && !log.includes("private"));
  assert.match(log, /trusted publisher names this repository,\nthe calling workflow file and the environment release, and allows npm publish/);
  assert.equal(calls.length, 6);
  assert.deepEqual(sleeps, []);
});

const failures: Record<string, Answer> = {
  "HTTP 429": () => json(429, {}),
  "HTTP 500": () => json(500, {}),
  "HTTP 503": () => new Response("<html>secret-body</html>", { status: 503 }),
  ECONNRESET: () => { throw new TypeError("secret-error", { cause: { code: "ECONNRESET" } }); },
  TimeoutError: (_, signal) => { signal.throwIfAborted(); return json(500, {}); },
};
for (const [reason, fail] of Object.entries(failures)) {
  for (const service of ["GitHub", "moss"]) {
    test(`tries ${service} three times after ${reason}`, async t => {
      if (reason === "TimeoutError") t.mock.method(AbortSignal, "timeout", (ms: number) => {
        assert.equal(ms, 5000);
        return AbortSignal.abort(new DOMException("slow", "TimeoutError"));
      });
      const recovered = await check(t, { [service]: (attempt, signal) => attempt < 3 ? fail(attempt, signal) : undefined! });
      assert.equal(recovered.passed, true, recovered.log);
      assert.deepEqual(recovered.sleeps, [500, 1000]);
      const failed = await check(t, { [service]: fail });
      assert.equal(failed.passed, false);
      assert.match(failed.log, new RegExp(`- moss: ${service === "GitHub" ? "GitHub" : "npm"} .*${reason}`));
      assert.equal(failed.calls.filter(call => call.service === service).length, service === "GitHub" ? 9 : 3);
    });
  }
}

test("refuses an answer without a usable token", async t => {
  const bodies = ["{\"token\":\"secret-cut", "null", "{}", ...["", 42, "secret-a\n::error::b"].map(token => JSON.stringify({ token, value: token }))];
  for (const body of bodies) {
    for (const service of ["GitHub", "moss"]) {
      const { passed, log, sleeps } = await check(t, { [service]: () => new Response(body) });
      assert.equal(passed, false, body);
      assert.match(log, new RegExp(`- moss: ${service === "GitHub" ? "GitHub" : "npm"} sent no usable token`));
      assert.deepEqual(sleeps, []);
    }
  }
});

test("does not follow or retry a redirect", async t => {
  const { passed, log, sleeps } = await check(t, {
    moss: () => new Response(null, { status: 302, headers: { location: "https://evil.example/" } }),
  });
  assert.equal(passed, false);
  assert.match(log, /- moss: npm refused with HTTP 302\n/);
  assert.deepEqual(sleeps, []);
});

test("stops at the time limit and names the packages it did not check", async t => {
  let clock = 0;
  const { passed, log, calls } = await check(t, {
    "@grove/fern": () => { clock = 15 * 60 * 1000; return json(201, { token: "secret-npm" }); },
  }, () => clock);
  assert.equal(passed, false);
  assert.equal(calls.length, 2);
  assert.match(log, /for:\n- @grove\/fern-kit: not checked, the time limit was reached\n- moss: not checked, the time limit was reached\n/);
});

test("fails the job when a package is refused or no packages are given", () => {
  const run = (packages: unknown, status: number) => spawnSync(process.execPath, ["--import",
    `data:text/javascript,globalThis.fetch=async()=>new Response('{"value":"a","token":"b"}',{status:${status}})`,
    join(import.meta.dirname, "npm-check.ts")], { encoding: "utf8", env: { ...process.env, ...ENV, PACKAGES: JSON.stringify(packages) } }).status;
  assert.equal(run(["moss"], 201), 0);
  assert.equal(run(["moss"], 404), 1);
  assert.equal(run([], 201), 1);
});
