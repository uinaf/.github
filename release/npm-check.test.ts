import assert from "node:assert/strict";
import { data, Evaluator, Lexer, Parser } from "@actions/expressions";
import { load } from "js-yaml";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { checkTrustedPublishers } from "./npm-check.ts";

const REQUEST_TOKEN = "ghs_request_secret_123";
const ID_TOKEN = "eyJhbGciOiJSUzI1NiJ9.id_token_secret_456.sig";
const NPM_TOKEN = "npm_publish_secret_789";
const PACKAGES = ["@grove/fern", "@grove/fern-kit", "moss"];
const ID_URL = "https://pipelines.actions.githubusercontent.com/oidc?api-version=2.0";

type RequestRecord = {
  kind: "id" | "exchange";
  url: string;
  method: string;
  headers: Record<string, string>;
  redirect: string | undefined;
  signal: AbortSignal;
  name?: string;
  attempt?: number;
};

type Exchange = (name: string, attempt: number, record: RequestRecord) => Response | Promise<Response>;
type IdRequest = (record: RequestRecord) => Response | Promise<Response>;

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function text(status: number, body: string) {
  return new Response(body, { status, headers: { "content-type": "application/json" } });
}

function harness(t: TestContext, options: {
  exchange?: Exchange;
  id?: IdRequest;
  packages?: unknown;
  env?: Record<string, string>;
  requestTimeoutMs?: number;
  retryDelaysMs?: number[];
  totalLimitMs?: number;
  now?: () => number;
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "npm-check-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const outputFile = join(dir, "output");
  const summaryFile = join(dir, "summary");
  let stdout = "";
  let stderr = "";
  const requests: RequestRecord[] = [];
  const sleeps: number[] = [];
  const attempts = new Map<string, number>();
  const exchange: Exchange = options.exchange ??
    (() => json(201, { token: NPM_TOKEN, token_type: "oidc" }));
  const id: IdRequest = options.id ?? (() => json(200, { value: ID_TOKEN }));
  const fakeFetch: typeof fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (init.method ?? "GET").toUpperCase();
    assert(init.headers && typeof init.headers === "object" && !Array.isArray(init.headers) &&
      !(init.headers instanceof Headers), "headers must be a plain object");
    const headers = init.headers as Record<string, string>;
    assert.equal(init.redirect, "manual", "redirects must be disabled");
    assert(init.signal instanceof AbortSignal, "missing timeout signal");
    const parsed = new URL(url);
    assert.equal(parsed.protocol, "https:");
    if (parsed.hostname === "pipelines.actions.githubusercontent.com") {
      assert.equal(parsed.pathname, "/oidc");
      assert.equal(parsed.searchParams.get("api-version"), "2.0");
      assert.equal(parsed.searchParams.get("audience"), "npm:registry.npmjs.org");
      assert.equal(method, "GET");
      assert.deepEqual(headers, { Accept: "application/json", Authorization: `Bearer ${REQUEST_TOKEN}` });
      assert.equal(init.body, undefined);
      assert(stdout.includes(`::add-mask::${REQUEST_TOKEN}`), "request token masked before use");
      const record: RequestRecord = {
        kind: "id", url, method, headers, redirect: init.redirect, signal: init.signal,
      };
      requests.push(record);
      return await id(record);
    }
    assert.equal(parsed.origin, "https://registry.npmjs.org");
    assert.equal(method, "POST");
    assert.deepEqual(headers, { Accept: "application/json", Authorization: `Bearer ${ID_TOKEN}` });
    assert.equal(init.body, undefined);
    assert(stdout.includes(`::add-mask::${ID_TOKEN}`), "ID token masked before use");
    const escaped = parsed.pathname.split("/").pop();
    const name = PACKAGES.find(packageName => packageName.replace("/", "%2f") === escaped);
    assert(name, `unexpected package path ${parsed.pathname}`);
    assert.equal(parsed.pathname, `/-/npm/v1/oidc/token/exchange/package/${name.replace("/", "%2f")}`);
    assert.equal(parsed.search, "");
    const attempt = (attempts.get(name) ?? 0) + 1;
    attempts.set(name, attempt);
    const record: RequestRecord = {
      kind: "exchange", url, method, headers, redirect: init.redirect, signal: init.signal, name, attempt,
    };
    requests.push(record);
    return await exchange(name, attempt, record);
  };
  const env: NodeJS.ProcessEnv = {
    PACKAGES: JSON.stringify(options.packages ?? PACKAGES),
    ACTIONS_ID_TOKEN_REQUEST_URL: ID_URL,
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: REQUEST_TOKEN,
    GITHUB_ACTIONS: "true",
    GITHUB_OUTPUT: outputFile,
    GITHUB_STEP_SUMMARY: summaryFile,
    ...options.env,
  };
  const result = checkTrustedPublishers({
    env,
    fetch: fakeFetch,
    write: value => { stdout += value; },
    writeError: value => { stderr += value; },
    sleep: async ms => { sleeps.push(ms); },
    requestTimeoutMs: options.requestTimeoutMs,
    retryDelaysMs: options.retryDelaysMs,
    totalLimitMs: options.totalLimitMs,
    now: options.now,
  }).then(status => ({ status, stdout, stderr, requests, sleeps, outputFile, summaryFile }));
  return result;
}

function assertNoSecrets(result: { stdout: string; stderr: string; outputFile: string; summaryFile: string },
  secrets = [REQUEST_TOKEN, ID_TOKEN, NPM_TOKEN]) {
  for (const [label, value] of [["stdout", result.stdout], ["stderr", result.stderr]] as const) {
    for (const secret of secrets) {
      for (const line of value.split("\n")) {
        if (line === `::add-mask::${secret}`) continue;
        assert(!line.includes(secret), `${label} leaked a secret: ${line.replaceAll(secret, "<secret>")}`);
      }
    }
  }
  for (const file of [result.outputFile, result.summaryFile]) {
    if (!existsSync(file)) continue;
    const value = readFileSync(file, "utf8");
    for (const secret of secrets) assert(!value.includes(secret), `${file} leaked a secret`);
  }
}

function exchangeRequests(requests: RequestRecord[]) {
  return requests.filter(request => request.kind === "exchange");
}

test("checks every package with npm's audience, endpoint and request", async (t) => {
  const result = await harness(t);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.requests.map(request => request.kind), ["id", "exchange", "id", "exchange", "id", "exchange"]);
  assert.deepEqual(exchangeRequests(result.requests).map(request => request.name), PACKAGES);
  assert.deepEqual(exchangeRequests(result.requests).map(request => request.url), [
    "https://registry.npmjs.org/-/npm/v1/oidc/token/exchange/package/@grove%2ffern",
    "https://registry.npmjs.org/-/npm/v1/oidc/token/exchange/package/@grove%2ffern-kit",
    "https://registry.npmjs.org/-/npm/v1/oidc/token/exchange/package/moss",
  ]);
  assert.match(result.stdout, /Trusted publisher check passed for 3 packages\./);
  assert(result.stdout.includes(`::add-mask::${REQUEST_TOKEN}`));
  assert(result.stdout.includes(`::add-mask::${ID_TOKEN}`));
  assert(result.stdout.includes(`::add-mask::${NPM_TOKEN}`));
  assert.equal(result.stderr, "");
  assertNoSecrets(result);
  assert.equal(existsSync(result.outputFile), false);
  assert.equal(existsSync(result.summaryFile), false);
});

test("accepts every success status with a token, like npm's own client", async (t) => {
  const token = "n".repeat(8000);
  const result = await harness(t, { exchange: () => json(200, { token }) });
  assert.equal(result.status, 0, result.stderr);
  const empty = await harness(t, { exchange: () => json(200, {}) });
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /no token/);
});

test("reports every missing package and tests the rest", async (t) => {
  const result = await harness(t, {
    exchange: name => name === PACKAGES[0]
      ? json(404, { message: "OIDC token exchange error - package not found" })
      : json(201, { token: NPM_TOKEN }),
  });
  assert.equal(result.status, 1);
  assert.deepEqual(exchangeRequests(result.requests).map(request => request.name), PACKAGES);
  assert.match(result.stderr, /failed for 1 of 3 packages/);
  assert.match(result.stderr, /- @grove\/fern: npm refused \(HTTP 404\): OIDC token exchange error - package not found/);
  assert.match(result.stderr, /organization or user and repository, workflow filename, environment release, and that direct publishing \(npm publish\) is allowed/);
  assert.match(result.stderr, /No tag was created and nothing was uploaded\./);
  assert(!result.stderr.includes("@grove/fern-kit"));
  assertNoSecrets(result);
});

test("reports several failures together with npm's reasons", async (t) => {
  const result = await harness(t, {
    exchange: name => {
      if (name === PACKAGES[0]) return json(404, { message: "package not found" });
      if (name === PACKAGES[2]) return json(401, { message: "OIDC token exchange failed" });
      return json(201, { token: NPM_TOKEN });
    },
  });
  assert.equal(result.status, 1);
  assert.deepEqual(exchangeRequests(result.requests).map(request => request.name), PACKAGES);
  assert.match(result.stderr, /failed for 2 of 3 packages/);
  assert.match(result.stderr, /- @grove\/fern: npm refused \(HTTP 404\): package not found/);
  assert.match(result.stderr, /- moss: npm refused \(HTTP 401\): OIDC token exchange failed/);
  assertNoSecrets(result);
});

test("refuses malformed JSON without printing the response body", async (t) => {
  const exchange = await harness(t, {
    exchange: name => name === PACKAGES[0]
      ? text(201, `{"token":"${NPM_TOKEN}"`)
      : json(201, { token: NPM_TOKEN }),
  });
  assert.equal(exchange.status, 1);
  assert.deepEqual(exchangeRequests(exchange.requests).map(request => request.name), PACKAGES);
  assert.match(exchange.stderr, /- @grove\/fern: npm token exchange returned malformed JSON/);
  assertNoSecrets(exchange);

  const error = await harness(t, {
    exchange: name => name === PACKAGES[0]
      ? text(400, `bad ${ID_TOKEN} ::set-output name=x::y`)
      : json(201, { token: NPM_TOKEN }),
  });
  assert.equal(error.status, 1);
  assert.match(error.stderr, /- @grove\/fern: npm refused \(HTTP 400\)\n/);
  assertNoSecrets(error);

  const id = await harness(t, {
    id: () => text(200, `{"value":"${ID_TOKEN}"`),
  });
  assert.equal(id.status, 1);
  assert.deepEqual(exchangeRequests(id.requests), []);
  assert.match(id.stderr, /GitHub ID token response was not valid JSON/);
  assertNoSecrets(id);
});

test("refuses a response without a token", async (t) => {
  for (const body of [{ token_type: "oidc" }, { token: "" }, { token: 42 }]) {
    const result = await harness(t, {
      exchange: name => name === PACKAGES[0] ? json(201, body) : json(201, { token: NPM_TOKEN }),
    });
    assert.equal(result.status, 1);
    assert.deepEqual(exchangeRequests(result.requests).map(request => request.name), PACKAGES);
    assert.match(result.stderr, /- @grove\/fern: npm token exchange response had no token/);
    assertNoSecrets(result);
  }
  const invalid = await harness(t, {
    exchange: name => name === PACKAGES[0]
      ? json(201, { token: "bad\n::set-output name=x::y" })
      : json(201, { token: NPM_TOKEN }),
  });
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /- @grove\/fern: npm token exchange response had an invalid token/);
  assert(!invalid.stdout.includes("::set-output"));
  assert(!invalid.stderr.includes("::set-output"));
  assertNoSecrets(invalid);
  const id = await harness(t, { id: () => json(200, {}) });
  assert.equal(id.status, 1);
  assert.match(id.stderr, /GitHub ID token response had no token/);
  assertNoSecrets(id);
  const idInvalid = await harness(t, { id: () => json(200, { value: "bad\nvalue" }) });
  assert.equal(idInvalid.status, 1);
  assert.match(idInvalid.stderr, /GitHub ID token response had an invalid token/);
  assertNoSecrets(idInvalid);
});

test("refuses redirects for both GitHub and npm", async (t) => {
  const exchange = await harness(t, {
    exchange: name => name === PACKAGES[0]
      ? new Response(null, { status: 302, headers: { location: "https://evil.example/" } })
      : json(201, { token: NPM_TOKEN }),
  });
  assert.equal(exchange.status, 1);
  assert.equal(exchangeRequests(exchange.requests).filter(request => request.name === PACKAGES[0]).length, 1);
  assert.deepEqual(exchangeRequests(exchange.requests).map(request => request.name), PACKAGES);
  assert.match(exchange.stderr, /- @grove\/fern: npm token exchange was redirected \(HTTP 302\)/);
  assertNoSecrets(exchange);

  const id = await harness(t, {
    id: () => new Response(null, { status: 302, headers: { location: "https://evil.example/" } }),
  });
  assert.equal(id.status, 1);
  assert.deepEqual(exchangeRequests(id.requests), []);
  assert.match(id.stderr, /GitHub ID token request was redirected \(HTTP 302\)/);
  assertNoSecrets(id);
});

test("retries 429 and 5xx with backoff", async (t) => {
  const retried = await harness(t, {
    exchange: (name, attempt) => name === PACKAGES[0] && attempt === 1
      ? json(429, { message: "slow down" })
      : json(201, { token: NPM_TOKEN }),
  });
  assert.equal(retried.status, 0, retried.stderr);
  assert.deepEqual(retried.sleeps, [500]);
  assert.equal(exchangeRequests(retried.requests).filter(request => request.name === PACKAGES[0]).length, 2);
  assert.deepEqual(exchangeRequests(retried.requests).map(request => request.name),
    [PACKAGES[0], PACKAGES[0], PACKAGES[1], PACKAGES[2]]);
  assertNoSecrets(retried);

  const failed = await harness(t, {
    exchange: name => name === PACKAGES[0]
      ? json(500, { message: "npm is down" })
      : json(201, { token: NPM_TOKEN }),
  });
  assert.equal(failed.status, 1);
  assert.deepEqual(failed.sleeps, [500, 1000]);
  assert.equal(exchangeRequests(failed.requests).filter(request => request.name === PACKAGES[0]).length, 3);
  assert.deepEqual(exchangeRequests(failed.requests).map(request => request.name),
    [PACKAGES[0], PACKAGES[0], PACKAGES[0], PACKAGES[1], PACKAGES[2]]);
  assert.match(failed.stderr, /- @grove\/fern: npm returned HTTP 500: npm is down/);
  assert.match(failed.stderr, /failed for 1 of 3 packages/);
  assertNoSecrets(failed);
});

test("times out each request and retries the timeout", async (t) => {
  const result = await harness(t, {
    requestTimeoutMs: 20,
    retryDelaysMs: [0, 0],
    exchange: (name, _attempt, record) => {
      if (name !== PACKAGES[0]) return json(201, { token: NPM_TOKEN });
      return new Promise<Response>((_, reject) => {
        const abort = () => reject(record.signal.reason ?? new DOMException("timed out", "TimeoutError"));
        if (record.signal.aborted) abort();
        else record.signal.addEventListener("abort", abort, { once: true });
      });
    },
  });
  assert.equal(result.status, 1);
  assert.equal(exchangeRequests(result.requests).filter(request => request.name === PACKAGES[0]).length, 3);
  assert.deepEqual(exchangeRequests(result.requests).map(request => request.name),
    [PACKAGES[0], PACKAGES[0], PACKAGES[0], PACKAGES[1], PACKAGES[2]]);
  assert.match(result.stderr, /- @grove\/fern: npm token exchange failed: timed out/);
  assertNoSecrets(result);
});

test("a slow check never sends an expired GitHub ID token", async (t) => {
  let clock = 0;
  let issued = 0;
  const result = await harness(t, {
    now: () => clock,
    id: () => {
      issued = clock;
      return json(200, { value: ID_TOKEN });
    },
    exchange: () => {
      if (clock - issued > 5 * 60 * 1000) return json(401, { message: "expired" });
      clock += 200 * 1000;
      return json(201, { token: NPM_TOKEN });
    },
  });
  assert.equal(result.status, 0, result.stderr);
});

test("reports refused packages and the unchecked rest when GitHub stops giving ID tokens", async (t) => {
  let ids = 0;
  const result = await harness(t, {
    id: () => ++ids === 1 ? json(200, { value: ID_TOKEN }) : json(403, {}),
    exchange: () => json(404, { message: "package not found" }),
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /- @grove\/fern: npm refused \(HTTP 404\): package not found/);
  assert.match(result.stderr, /GitHub ID token request failed \(HTTP 403\)\nNot checked: @grove\/fern-kit, moss\n/);
  assertNoSecrets(result);
});

test("stops before the total time limit", async (t) => {
  let clock = 0;
  const result = await harness(t, {
    totalLimitMs: 1000,
    now: () => clock,
    exchange: name => {
      if (name === PACKAGES[0]) {
        clock += 1000;
        return json(201, { token: NPM_TOKEN });
      }
      return json(201, { token: NPM_TOKEN });
    },
  });
  assert.equal(result.status, 1);
  assert.deepEqual(exchangeRequests(result.requests).map(request => request.name), [PACKAGES[0]]);
  assert.match(result.stderr, /Total time limit reached\nNot checked: @grove\/fern-kit, moss\n/);
  assertNoSecrets(result);
});

test("does not print secrets from thrown errors or npm messages", async (t) => {
  const thrown = await harness(t, {
    exchange: name => {
      if (name === PACKAGES[0]) throw new Error(`boom ${ID_TOKEN} ${REQUEST_TOKEN} ${NPM_TOKEN}`);
      return json(201, { token: NPM_TOKEN });
    },
  });
  assert.equal(thrown.status, 1);
  assert.equal(exchangeRequests(thrown.requests).filter(request => request.name === PACKAGES[0]).length, 3);
  assert.match(thrown.stderr, /- @grove\/fern: npm token exchange failed: network error/);
  assertNoSecrets(thrown);

  const idThrown = await harness(t, {
    id: () => { throw new Error(`id failed ${REQUEST_TOKEN} ${ID_TOKEN}`); },
  });
  assert.equal(idThrown.status, 1);
  assert.deepEqual(exchangeRequests(idThrown.requests), []);
  assert.match(idThrown.stderr, /GitHub ID token request failed: network error/);
  assertNoSecrets(idThrown);

  const raw = `bad ${ID_TOKEN} and ${REQUEST_TOKEN} and ${NPM_TOKEN} ::set-output name=token::${NPM_TOKEN}\n` +
    `second line\r\n::error::oops\u0000\u001b[31m ${"x".repeat(300)}`;
  const message = await harness(t, {
    exchange: name => name === PACKAGES[0]
      ? json(400, { token: NPM_TOKEN, message: raw })
      : json(201, { token: NPM_TOKEN }),
  });
  assert.equal(message.status, 1);
  assert.match(message.stderr,
    /- @grove\/fern: npm refused \(HTTP 400\): bad \[redacted\] and \[redacted\] and \[redacted\] : set-output name=token: \[redacted\] second line : error: oops \[31m/);
  assert(!message.stderr.includes("::set-output"));
  assert(!message.stderr.includes("::error::"));
  assert(!message.stderr.includes("x".repeat(200)));
  const messageLine = message.stderr.split("\n").find(line => line.includes("second line"));
  assert(messageLine?.includes("bad [redacted]"), "message must stay on one line");
  assertNoSecrets(message);
});

function evaluate(expression: string, context: Record<string, unknown>) {
  const source = expression.replace(/\bcancelled\(\)/g, "false");
  const contextData = JSON.parse(JSON.stringify(context), data.reviver);
  const tokens = new Lexer(source).lex().tokens;
  return new Evaluator(new Parser(tokens, ["github", "inputs", "needs", "steps", "matrix", "job"], []).parse(),
    contextData).evaluate().coerceString();
}

type Step = {
  name?: string;
  if?: string;
  run?: string;
  uses?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
};
type Job = {
  needs?: string | string[];
  if?: string;
  name?: string;
  "timeout-minutes"?: number;
  permissions?: Record<string, string>;
  environment?: unknown;
  strategy?: Record<string, unknown>;
  outputs?: Record<string, string>;
  env?: Record<string, string>;
  steps?: Step[];
};

test("publish-npm checks trusted publishers before tagging and skips the check for archive delivery", () => {
  const source = readFileSync(join(import.meta.dirname, "../.github/workflows/publish-npm.yml"), "utf8");
  const workflow = load(source) as { jobs: Record<string, Job> };
  const preflight = workflow.jobs.preflight;
  assert(preflight, "Missing preflight job");
  for (const forbidden of ["tag", "npm", "github", "release"]) assert.notEqual("preflight", forbidden);
  assert(!/^npm \(/.test("preflight"));
  assert.deepEqual([preflight.needs].flat(), ["package"]);
  assert.equal(preflight.if, "needs.package.outputs.version != '' && inputs.track-policy == ''");
  assert.equal(preflight["timeout-minutes"], 20);
  assert.deepEqual(preflight.environment, { name: "release", deployment: false });
  assert.deepEqual(preflight.permissions, { contents: "read", "id-token": "write" });
  const npm = workflow.jobs.npm;
  assert.deepEqual(preflight.environment, npm.environment);
  assert.deepEqual(preflight.permissions, npm.permissions);
  const uses = preflight.steps?.filter(step => step.uses).map(step => step.uses);
  const npmUses = npm.steps?.filter(step => step.uses).map(step => step.uses);
  assert.deepEqual(uses, [npmUses?.[0], npmUses?.[1]]);
  const runs = preflight.steps?.filter(step => step.run);
  assert.deepEqual(runs?.map(step => step.run), ["node tools/release/npm-check.ts"]);
  assert.deepEqual(runs?.[0].env, { PACKAGES: "${{ needs.package.outputs.packages }}" });
  assert(!preflight.steps?.some(step => step.with?.path === "project" || step.run?.includes("wax") ||
    step.run?.includes("npm publish")));
  const tag = workflow.jobs.tag;
  assert.deepEqual(tag.needs, ["package", "preflight"]);
  assert.match(tag.if ?? "", /needs\.preflight\.result == 'success'/);
  const base = {
    github: {},
    inputs: { "track-policy": "" },
    needs: {
      package: { result: "success", outputs: { version: "1.3.0", packages: JSON.stringify(PACKAGES) } },
      preflight: { result: "success" },
      tag: { result: "success", outputs: { state: "reserved", attempt: "1" } },
    },
  };
  const check = (expression: string | undefined, mutate?: (context: typeof base) => void) => {
    const context = structuredClone(base);
    mutate?.(context);
    return evaluate(expression ?? "", context) === "true";
  };
  assert.equal(check(preflight.if), true);
  assert.equal(check(preflight.if, context => { context.needs.package.outputs.version = ""; }), false);
  assert.equal(check(preflight.if, context => { context.inputs["track-policy"] = "sha256:fixture"; }), false);
  assert.equal(check(tag.if), true);
  assert.equal(check(tag.if, context => { context.needs.preflight.result = "failure"; }), false);
  assert.equal(check(tag.if, context => { context.needs.preflight.result = "skipped"; }), false);
  assert.equal(check(tag.if, context => { context.needs.package.outputs.version = ""; }), false);
  assert.equal(check(tag.if, context => { context.inputs["track-policy"] = "sha256:fixture"; }), false);
  assert.equal(check(npm.if, context => {
    context.inputs["track-policy"] = "sha256:fixture";
    context.needs.tag = { result: "skipped", outputs: {} } as typeof context.needs.tag;
  }), true);
});
