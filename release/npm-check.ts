const REGISTRY = "https://registry.npmjs.org";
const AUDIENCE = "npm:registry.npmjs.org";
const MAX_PACKAGES = 50;
const MAX_ATTEMPTS = 3;
const REQUEST_TIMEOUT_MS = 5000;
const RETRY_DELAYS_MS = [500, 1000];
// 50 packages, 3 attempts and two retries fit in 15 minutes, below the 20 minute job timeout.
const TOTAL_LIMIT_MS = 15 * 60 * 1000;
const MAX_MESSAGE = 160;
const MAX_TOKEN = 16384;

type Outcome = { ok: true } | { ok: false; reason: string };

export type CheckOptions = {
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  write?: (text: string) => void;
  writeError?: (text: string) => void;
  requestTimeoutMs?: number;
  retryDelaysMs?: number[];
  totalLimitMs?: number;
};

function npmPackageName(text: string) {
  const parts = text.split("/");
  if (parts.length > 2 || (parts.length === 2 && !parts[0].startsWith("@"))) return false;
  for (const part of parts) {
    const name = parts.length === 2 && part.startsWith("@") ? part.slice(1) : part;
    if (!/^[a-z0-9._-]+$/.test(name) || name === "." || name === "..") return false;
  }
  return !parts[parts.length - 1].startsWith("@");
}

function errorReason(error: unknown) {
  if (error && typeof error === "object") {
    const name = Reflect.get(error, "name");
    if (name === "TimeoutError" || name === "AbortError") return "timed out";
    const cause = Reflect.get(error, "cause");
    if (cause && typeof cause === "object") {
      const code = Reflect.get(cause, "code");
      if (typeof code === "string" && /^[A-Z0-9_]+$/.test(code)) return `network error (${code})`;
    }
  }
  return "network error";
}

export async function checkTrustedPublishers(options: CheckOptions = {}): Promise<number> {
  const env = options.env ?? process.env;
  const doFetch = options.fetch ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const write = options.write ?? ((text: string) => { process.stdout.write(text); });
  const writeError = options.writeError ?? ((text: string) => { process.stderr.write(text); });
  const requestTimeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  const retryDelaysMs = options.retryDelaysMs ?? RETRY_DELAYS_MS;
  const deadline = now() + (options.totalLimitMs ?? TOTAL_LIMIT_MS);
  const secrets = new Set<string>();

  function printableSecret(value: unknown): value is string {
    return typeof value === "string" && value.length > 0 && value.length <= MAX_TOKEN && /^[\x21-\x7e]+$/.test(value);
  }

  function rememberSecret(value: string) {
    if (value.length <= MAX_TOKEN) secrets.add(value);
  }

  function addSecret(value: string) {
    if (secrets.has(value)) return;
    secrets.add(value);
    if (env.GITHUB_ACTIONS === "true") write(`::add-mask::${value}\n`);
  }

  function redact(text: string) {
    let result = text;
    for (const secret of secrets) result = result.split(secret).join("[redacted]");
    return result;
  }

  function cleanMessage(value: unknown) {
    if (typeof value !== "string") return undefined;
    let text = redact(value)
      .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .replaceAll("::", ": ");
    if (!text) return undefined;
    if (text.length > MAX_MESSAGE) text = `${text.slice(0, MAX_MESSAGE - 3)}...`;
    return text;
  }

  function delayFor(attempt: number) {
    return retryDelaysMs[Math.min(attempt, retryDelaysMs.length - 1)] ?? 0;
  }

  async function wait(attempt: number) {
    const delay = delayFor(attempt);
    if (deadline - now() <= delay) return false;
    await sleep(delay);
    return true;
  }

  async function request(url: string, init: RequestInit, timeoutMs: number) {
    return doFetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
  }

  async function getIdToken(): Promise<{ ok: true; token: string } | { ok: false; reason: string }> {
    const rawUrl = env.ACTIONS_ID_TOKEN_REQUEST_URL;
    const requestToken = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
    if (!rawUrl || !requestToken) {
      return { ok: false, reason: "GitHub OIDC is not available. Check id-token: write and the job environment." };
    }
    if (!printableSecret(requestToken)) {
      return { ok: false, reason: "GitHub OIDC request token is malformed" };
    }
    addSecret(requestToken);
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      return { ok: false, reason: "GitHub OIDC request URL is invalid" };
    }
    if (url.protocol !== "https:") return { ok: false, reason: "GitHub OIDC request URL must use HTTPS" };
    url.searchParams.append("audience", AUDIENCE);
    let lastReason = "GitHub ID token request failed";
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const remaining = deadline - now();
      if (remaining <= 0) return { ok: false, reason: `${lastReason}; total time limit reached` };
      const timeout = Math.max(1, Math.min(requestTimeoutMs, remaining));
      let response: Response;
      try {
        response = await request(url.href, {
          headers: { Accept: "application/json", Authorization: `Bearer ${requestToken}` },
        }, timeout);
      } catch (error) {
        lastReason = `GitHub ID token request failed: ${errorReason(error)}`;
        if (attempt + 1 < MAX_ATTEMPTS) {
          if (!(await wait(attempt))) return { ok: false, reason: `${lastReason}; total time limit reached` };
          continue;
        }
        return { ok: false, reason: lastReason };
      }
      if (response.redirected || (response.status >= 300 && response.status < 400)) {
        return { ok: false, reason: `GitHub ID token request was redirected (HTTP ${response.status})` };
      }
      if (response.status === 429 || response.status >= 500) {
        lastReason = `GitHub ID token request failed (HTTP ${response.status})`;
        if (attempt + 1 < MAX_ATTEMPTS) {
          if (!(await wait(attempt))) return { ok: false, reason: `${lastReason}; total time limit reached` };
          continue;
        }
        return { ok: false, reason: lastReason };
      }
      if (!response.ok) return { ok: false, reason: `GitHub ID token request failed (HTTP ${response.status})` };
      let text: string;
      try {
        text = await response.text();
      } catch {
        return { ok: false, reason: "GitHub ID token response could not be read" };
      }
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        return { ok: false, reason: "GitHub ID token response was not valid JSON" };
      }
      if (!json || typeof json !== "object" || Array.isArray(json)) {
        return { ok: false, reason: "GitHub ID token response was malformed" };
      }
      const value = Reflect.get(json, "value");
      if (typeof value !== "string" || value.length === 0) {
        return { ok: false, reason: "GitHub ID token response had no token" };
      }
      if (!printableSecret(value)) {
        return { ok: false, reason: "GitHub ID token response had an invalid token" };
      }
      return { ok: true, token: value };
    }
    return { ok: false, reason: lastReason };
  }

  async function exchange(name: string, idToken: string): Promise<Outcome> {
    const url = `${REGISTRY}/-/npm/v1/oidc/token/exchange/package/${name.replace("/", "%2f")}`;
    let lastReason = "npm token exchange failed";
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const remaining = deadline - now();
      if (remaining <= 0) return { ok: false, reason: `${lastReason}; total time limit reached` };
      const timeout = Math.max(1, Math.min(requestTimeoutMs, remaining));
      let response: Response;
      try {
        response = await request(url, {
          method: "POST",
          headers: { Accept: "application/json", Authorization: `Bearer ${idToken}` },
        }, timeout);
      } catch (error) {
        lastReason = `npm token exchange failed: ${errorReason(error)}`;
        if (attempt + 1 < MAX_ATTEMPTS) {
          if (!(await wait(attempt))) return { ok: false, reason: `${lastReason}; total time limit reached` };
          continue;
        }
        return { ok: false, reason: lastReason };
      }
      if (response.redirected || (response.status >= 300 && response.status < 400)) {
        return { ok: false, reason: `npm token exchange was redirected (HTTP ${response.status})` };
      }
      let text: string | undefined;
      try {
        text = await response.text();
      } catch {
        text = undefined;
      }
      // npm documents 201, but its own client accepts every success status.
      if (response.ok) {
        let json: unknown;
        try {
          json = JSON.parse(text ?? "");
        } catch {
          return { ok: false, reason: "npm token exchange returned malformed JSON" };
        }
        if (!json || typeof json !== "object" || Array.isArray(json)) {
          return { ok: false, reason: "npm token exchange returned malformed JSON" };
        }
        const token = Reflect.get(json, "token");
        if (typeof token !== "string" || token.length === 0) {
          return { ok: false, reason: "npm token exchange response had no token" };
        }
        if (!printableSecret(token)) {
          return { ok: false, reason: "npm token exchange response had an invalid token" };
        }
        addSecret(token);
        // Drop the token immediately. This check never uploads.
        Reflect.deleteProperty(json, "token");
        text = undefined;
        return { ok: true };
      }
      let message: string | undefined;
      if (text !== undefined) {
        try {
          const parsed: unknown = JSON.parse(text);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            const token = Reflect.get(parsed, "token");
            if (typeof token === "string" && token.length > 0) {
              rememberSecret(token);
              Reflect.deleteProperty(parsed, "token");
            }
            message = cleanMessage(Reflect.get(parsed, "message"));
          }
        } catch {
          message = undefined;
        }
      }
      const detail = message ? `: ${message}` : "";
      if (response.status === 429 || response.status >= 500) {
        lastReason = `npm returned HTTP ${response.status}${detail}`;
        if (attempt + 1 < MAX_ATTEMPTS) {
          if (!(await wait(attempt))) return { ok: false, reason: `${lastReason}; total time limit reached` };
          continue;
        }
        return { ok: false, reason: lastReason };
      }
      return { ok: false, reason: `npm refused (HTTP ${response.status})${detail}` };
    }
    return { ok: false, reason: lastReason };
  }

  const rawPackages = env.PACKAGES;
  if (!rawPackages) {
    writeError("Missing package list from the package job.\n");
    return 1;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawPackages);
  } catch {
    writeError("Package list is not valid JSON.\n");
    return 1;
  }
  if (!Array.isArray(parsed) || parsed.length < 1 || parsed.length > MAX_PACKAGES ||
    !parsed.every(name => typeof name === "string" && npmPackageName(name))) {
    writeError(`Package list must name one to ${MAX_PACKAGES} npm packages.\n`);
    return 1;
  }
  const names = parsed as string[];

  const failures: { name: string; reason: string }[] = [];
  let stopped: { reason: string; names: string[] } | undefined;
  for (const [index, name] of names.entries()) {
    // GitHub ID tokens expire after minutes, so each package gets its own, as in npm's client.
    const id = deadline - now() > 0 ? await getIdToken() : { ok: false as const, reason: "Total time limit reached" };
    if (!id.ok) {
      stopped = { reason: id.reason, names: names.slice(index) };
      break;
    }
    addSecret(id.token);
    const result = await exchange(name, id.token);
    if (!result.ok) failures.push({ name, reason: result.reason });
  }
  if (failures.length === 0 && !stopped) {
    write(`Trusted publisher check passed for ${names.length} package${names.length === 1 ? "" : "s"}.\n`);
    return 0;
  }
  if (failures.length > 0) writeError(`Trusted publisher check failed for ${failures.length} of ${names.length} package${names.length === 1 ? "" : "s"}:\n`);
  for (const failure of failures) {
    writeError(`- ${failure.name}: ${redact(failure.reason)}\n`);
    writeError("  Check the trusted publisher on npmjs.com: the package exists, organization or user and repository, workflow filename, environment release, and that direct publishing (npm publish) is allowed. A new trusted publisher expires after 2 days without a successful publish.\n");
  }
  if (stopped) writeError(`${redact(stopped.reason)}\nNot checked: ${stopped.names.join(", ")}\n`);
  writeError("No tag was created and nothing was uploaded.\n");
  return 1;
}

if (import.meta.main) {
  process.exitCode = await checkTrustedPublishers();
}
