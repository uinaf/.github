import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { mock } from "node:test";

const exec = childProcess.execFileSync;
mock.method(childProcess, "execFileSync", (program: string, args: string[], options: childProcess.ExecFileSyncOptions) => {
  if (program === "pnpm") {
    assert.equal(options.cwd, "project/packages/react-json-logic");
    appendFileSync("events", `${args.slice(0, 2).join(" ")}\n`);
    if (args[1] === "test:archive") args = [...args.slice(0, 2), "--", ...args.slice(2)];
    return exec("npm", ["--offline", ...args], options);
  }
  if (program === "npm") {
    assert.deepEqual(args, ["install", "--ignore-scripts", "--no-fund", "--no-audit", `${process.cwd()}/package.tgz`]);
    return exec("npm", ["--offline", ...args], options);
  }
  assert(program === "git" || program === "tar" || (program === process.execPath && ["--check", "--permission"].includes(args[0])));
  return exec(program, args, options);
});
syncBuiltinESMExports();
