import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Schema } from "effect";
import { plan } from "./plan.ts";
import { digest, target } from "./publish.ts";

const { repository, sha, name } = target();
const previous = execFileSync(
  "gh",
  ["api", `repos/${repository}/releases/latest`, "--jq", "select(.immutable).tag_name"],
  { encoding: "utf8" },
).trim();
const result = await plan("project", repository, previous, sha);
if (result) {
  execFileSync("gh", ["release", "verify", previous, "-R", repository], { stdio: "inherit" });
  const manifest = JSON.parse(readFileSync("project/package.json", "utf8"));
  const pkg = Schema.decodeUnknownSync(
    Schema.Struct({
      name: Schema.Literal(name),
      scripts: Schema.Struct({ prepublishOnly: Schema.String }),
      exports: Schema.Record(Schema.String, Schema.Unknown),
    }),
  )(manifest);
  const entries = Object.keys(pkg.exports);
  if (!entries.includes(".")) throw new Error("Expected a root export");
  writeFileSync(
    "project/package.json",
    JSON.stringify({ ...manifest, version: result.version }, null, 2) + "\n",
  );
  const output = process.cwd();
  const pnpm = (...args: string[]) => execFileSync("pnpm", args, { cwd: "project", stdio: "inherit" });
  pnpm("run", "prepublishOnly");
  pnpm("pack", "--ignore-scripts", "--pack-destination", output);
  const archive = join(output, "package.tgz");
  renameSync(`${name.slice(1).replace("/", "-")}-${result.version}.tgz`, archive);
  const consumer = mkdtempSync(join(tmpdir(), "consumer-"));
  writeFileSync(join(consumer, "package.json"), '{"private":true}');
  const peer = Schema.decodeUnknownSync(Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+$/)))(
    JSON.parse(readFileSync("project/node_modules/vite-plus/package.json", "utf8")).version,
  );
  execFileSync(
    "npm",
    ["install", "--ignore-scripts", "--no-fund", "--no-audit", archive, `vite-plus@${peer}`],
    { cwd: consumer, stdio: "inherit" },
  );
  const resolve = createRequire(join(consumer, "package.json")).resolve;
  for (const entry of entries) await import(resolve(name + entry.slice(1)));
  writeFileSync("notes.md", result.notes);
  appendFileSync(
    Schema.decodeUnknownSync(Schema.String)(process.env.GITHUB_OUTPUT),
    `previous=${previous}\nversion=${result.version}\ndigest=${digest(archive)}\n`,
  );
}
