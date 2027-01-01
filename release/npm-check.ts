import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";

// The runner handles stderr before stdout, so an error there could be logged before its token is masked.
// Everything goes to stdout.
function mask(token: unknown, service: string) {
  assert(typeof token === "string" && /^[\w.~+/=-]+$/.test(token), `${service} sent no usable token`);
  console.log(`::add-mask::${token}`);
  return token;
}

type Clock = { now: () => number; sleep: (ms: number) => Promise<unknown> };

export async function checkPublishers(packages: string[], env = process.env, clock: Clock = { now: Date.now, sleep }) {
  // Below the 20 minute limit of the job, so that the result is always printed.
  const deadline = clock.now() + 15 * 60 * 1000;

  async function requestToken(service: "GitHub" | "npm", url: string, method: string, bearer: string): Promise<unknown> {
    for (let attempt = 1; ; attempt++) {
      assert(clock.now() < deadline, "not checked, the time limit was reached");
      let problem: string;
      let retry = true;
      try {
        const response = await fetch(url, {
          method,
          headers: { Accept: "application/json", Authorization: `Bearer ${bearer}` },
          redirect: "manual",
          signal: AbortSignal.timeout(5000),
        });
        const text = await response.text();
        let answer;
        try { answer = JSON.parse(text); } catch {}
        if (response.ok) return answer?.[service === "npm" ? "token" : "value"];
        problem = `${service} refused with HTTP ${response.status}`;
        // JSON keeps the message on one line, where it cannot start a workflow command.
        if (service === "npm" && answer?.message) problem += ` ${JSON.stringify(answer.message)}`;
        retry = response.status === 429 || response.status >= 500;
      } catch (error) {
        const { name, cause } = error as Error & { cause?: { code?: string } };
        problem = `${service} did not answer (${cause?.code ?? name})`;
      }
      assert(retry && attempt < 3, problem);
      await clock.sleep(attempt * 500);
    }
  }

  const requestBearer = mask(env.ACTIONS_ID_TOKEN_REQUEST_TOKEN, "GitHub");
  const idUrl = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL!);
  idUrl.searchParams.set("audience", "npm:registry.npmjs.org");
  const failures: string[] = [];
  for (const name of packages) {
    try {
      // GitHub ID tokens expire after minutes, so each package gets its own, as in npm's client.
      const id = await requestToken("GitHub", idUrl.href, "GET", requestBearer);
      const exchange = `https://registry.npmjs.org/-/npm/v1/oidc/token/exchange/package/${name.replace("/", "%2f")}`;
      const npm = await requestToken("npm", exchange, "POST", mask(id, "GitHub"));
      mask(npm, "npm");
    } catch (error) {
      failures.push(`- ${name}: ${(error as Error).message}`);
    }
  }
  if (failures.length === 0) {
    console.log("npm gives this workflow a publish token for every package.");
    return true;
  }
  console.log(["No publish token for:", ...failures,
    "If npm refused a package, check on npmjs.com that it exists and that its trusted publisher names this repository,",
    "the calling workflow file and the environment release, and allows npm publish. An unused publisher expires after 2 days.",
    "Nothing was tagged or uploaded. Re-run the failed jobs after the fix."].join("\n"));
  return false;
}

if (import.meta.main) {
  const packages = JSON.parse(process.env.PACKAGES!);
  assert(Array.isArray(packages) && packages.length > 0, "Missing packages");
  if (!await checkPublishers(packages)) process.exitCode = 1;
}
