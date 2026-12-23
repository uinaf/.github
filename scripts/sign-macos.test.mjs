import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const requirement = (certificate) =>
  `identifier "dev.uinaf.tool" and anchor apple generic and certificate ${certificate}[field.1.2.840.113635.100.6.2.6]`;
const slice = (entitlements, certificate = "1") => ({
  superBlob: {
    signatures: [{}],
    ...(entitlements && { entitlements: { entitlements } }),
    requirements: [{ requirements: [{ detail: requirement(certificate) }] }],
  },
});

function sign(t, { before, after = before }) {
  const root = mkdtempSync(join(tmpdir(), "sign-macos-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ["sign-macos", "scan", "caller"]) mkdirSync(join(root, dir));
  copyFileSync(join(import.meta.dirname, "../.github/actions/sign-macos/sign.sh"), join(root, "sign-macos/sign.sh"));
  const executable = (path, text) => {
    writeFileSync(join(root, path), text);
    chmodSync(join(root, path), 0o755);
  };
  executable("scan/install.sh", `#!/bin/sh\necho "${root}/quill"\n`);
  executable("quill", `#!/bin/sh
ls -A . "$HOME" "$XDG_CONFIG_HOME" | grep quill && exit 9
if [ "$1" = describe ]; then
  if [ -f "${root}/signed" ]; then cat "${root}/after.json"; else cat "${root}/before.json"; fi
else
  printf '%s\\n' "$@" >"${root}/signed"
fi
`);
  writeFileSync(join(root, "before.json"), JSON.stringify(before));
  writeFileSync(join(root, "after.json"), JSON.stringify(after));
  writeFileSync(join(root, "caller/tool"), "");
  writeFileSync(join(root, "caller/.quill.yaml"), "dry-run: true\n");
  const secrets = ["SIGN_P12", "SIGN_PASSWORD", "NOTARY_KEY", "NOTARY_KEY_ID", "NOTARY_ISSUER"];
  const result = spawnSync("bash", [join(root, "sign-macos/sign.sh")], {
    cwd: join(root, "caller"),
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: join(root, "caller"),
      RUNNER_OS: "Linux",
      BINARY: "tool",
      IDENTIFIER: "dev.uinaf.tool",
      ...Object.fromEntries(secrets.map((name) => [`QUILL_${name}`, "x"])),
    },
  });
  const signed = join(root, "signed");
  return { ...result, args: existsSync(signed) ? readFileSync(signed, "utf8").split("\n") : undefined };
}

test("signs with notarization forced on and the caller's Quill config ignored", (t) => {
  const { status, stderr, args } = sign(t, { before: [slice()] });
  assert.equal(status, 0, stderr);
  for (const flag of ["--ad-hoc=false", "--dry-run=false", "--wait=true"]) assert.ok(args.includes(flag), flag);
  assert.ok(!args.includes("--entitlements"));
});

test("passes on entitlements that every architecture shares", (t) => {
  const { status, stderr, args } = sign(t, { before: [slice("jit"), slice("jit")] });
  assert.equal(status, 0, stderr);
  assert.ok(args.includes("--entitlements"));
});

test("refuses architectures with different entitlements before signing", (t) => {
  for (const before of [[slice("jit"), slice()], [slice(), slice("jit")], [slice("jit"), slice("debug")]]) {
    const { status, stderr, args } = sign(t, { before });
    assert.equal(status, 1);
    assert.match(stderr, /different entitlements/);
    assert.equal(args, undefined);
  }
});

test("refuses a result macOS cannot match to its own identity", (t) => {
  for (const after of [[slice("", "root")], [slice("jit")], [{ superBlob: { signatures: [] } }], []]) {
    const { status, stderr } = sign(t, { before: [slice()], after });
    assert.equal(status, 1);
    assert.match(stderr, /wrong identity, requirement, or entitlements/);
  }
});
