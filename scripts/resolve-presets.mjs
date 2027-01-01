import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { resolveConfigPresets } from "renovate/dist/config/presets/index.js";
import { GlobalConfig } from "renovate/dist/config/global.js";
import { getConfig } from "renovate/dist/config/defaults.js";
import { mergeChildConfig } from "renovate/dist/config/utils.js";
import { CustomDatasource } from "renovate/dist/modules/datasource/custom/index.js";
import { applyPackageRules } from "renovate/dist/util/package-rules/index.js";
import { init, set } from "renovate/dist/util/cache/memory/index.js";
import { buildCacheKey } from "renovate/dist/util/cache/package/key.js";

const files = process.argv.slice(2);
if (files.length === 0) {
  console.error("usage: resolve-presets.mjs <config.json...>");
  process.exit(2);
}

init();
GlobalConfig.set({ localDir: process.cwd() });
const configs = new Map();
for (const file of files) {
  const config = JSON.parse(await readFile(file, "utf8"));
  configs.set(file, config);
  set(buildCacheKey("preset", `github>uinaf/.github:${basename(file, ".json")}`), config);
}

const effectGroup = [
  "effect",
  "@effect/platform-node",
  "alchemy",
  "@alchemy.run/cloudflare",
  "@distilled.cloud/aws",
  "@distilled.cloud/core",
];
const lintToolchain = [
  "oxlint",
  "oxlint-tsgolint",
  "tsrs",
  "@oxlint/plugins",
  "@oxlint/darwin-arm64",
  "@effect/tsgo",
  "@uinaf/oxlint-config",
  "@uinaf/oxlint-plugin-no-comments",
  "@cloudflare/oxlint-config",
  "@nkzw/oxlint-config",
];
const vitePlusCore = ["vite-plus", "@voidzero-dev/vite-plus-core"];
const vitePlusToolchain = [
  ...vitePlusCore,
  "vitest",
  "@vitest/coverage-v8",
  "@vitest/coverage-istanbul",
  "@vitest/browser-playwright",
];
const groupKeys = [
  "groupName",
  "groupSlug",
  "separateMajorMinor",
  "internalChecksFilter",
  "prCreation",
  "internalChecksAsSuccess",
  "schedule",
];

let failed = false;
for (const [file, input] of configs) {
  try {
    const { config } = await resolveConfigPresets(input);
    const preset = basename(file);
    if (preset === "renovate-config.json" || preset === "renovate-vite-plus.json") {
      await checkGroup(config, "effect", effectGroup);
      await checkSchedule(config);
    }
    if (preset === "renovate-config.json") {
      await checkGroup(config, "oxlint toolchain", lintToolchain);
      await checkGroup(config, "vite-plus toolchain", vitePlusCore);
      await checkReleaseAge(config);
    }
    if (preset === "renovate-vite-plus.json") {
      await checkVitePlus(config);
      await checkReleaseAge(config);
      await checkGroup(config, "vite-plus toolchain", [...vitePlusToolchain, ...lintToolchain], lintToolchain);
    }
    console.log(`ok   ${file}`);
  } catch (error) {
    failed = true;
    console.error(`FAIL ${file}: ${error.validationError ?? error.message}`);
  }
}
process.exit(failed ? 1 : 0);

async function checkSchedule(preset) {
  const config = mergeChildConfig(getConfig(), preset);
  assert.equal(config.osvVulnerabilityAlerts, true);
  assert.deepEqual(config.vulnerabilityAlerts.schedule, []);
  assert.equal(config.vulnerabilityAlerts.prCreation, "immediate");
  assert.equal(config.timezone, "Europe/Istanbul");
  for (const repository of ["uinaf/.github", "putdotio/.github", "altaywtf/.github", "altaywtf/dotfiles"]) {
    const dotfiles = repository === "altaywtf/dotfiles";
    const routine = dotfiles ? ["* 0-5 * * *"] : ["* 0-5 * * 0"];
    const anytime = ["at any time"];
    const update = async (depName, updateType, manager = "github-actions") => {
      const mapped = await applyPackageRules({ ...config, repository, manager, depName, packageName: depName });
      return applyPackageRules({ ...mapped, updateType });
    };
    for (const name of ["jdx/mise", "actions/checkout", "node", "python"]) {
      assert.deepEqual((await update(name, "major")).schedule, routine, `${repository} ${name} major`);
    }
    for (const name of ["node", "python"]) {
      for (const type of ["patch", "minor"]) assert.deepEqual((await update(name, type)).schedule, anytime);
    }
    for (const type of ["pin", "pinDigest"]) assert.deepEqual((await update("actions/checkout", type)).schedule, anytime);
    assert.deepEqual((await update("actions/checkout", "digest")).schedule, routine);
    const lock = await applyPackageRules({
      ...mergeChildConfig(config, config.lockFileMaintenance),
      repository,
      updateType: "lockFileMaintenance",
    });
    assert.deepEqual(lock.schedule, dotfiles ? ["* 0-5 * * 1"] : routine);
    for (const name of ["uinaf/.github", "putdotio/.github", "altaywtf/.github", "anomalyco/blood", "vite-plus", "oxlint"]) {
      const applied = await update(name, "patch", name.endsWith(".github") ? "github-actions" : "npm");
      assert.deepEqual(applied.schedule, dotfiles ? anytime : routine, `${repository} ${name}`);
    }
  }
}

async function checkGroup(preset, groupName, packageNames, required = packageNames) {
  const config = mergeChildConfig(getConfig(), preset);
  const settings = new Map();
  for (const packageName of packageNames) {
    for (const updateType of ["patch", "minor", "major"]) {
      const applied = await applyPackageRules(
        await applyPackageRules({
          ...config,
          repository: "uinaf/.github",
          manager: "npm",
          datasource: "npm",
          packageName,
          depName: packageName,
        }).then((mapped) => ({ ...mapped, updateType })),
      );
      if (required.includes(packageName)) {
        assert.equal(applied.groupName, groupName, `${packageName} ${updateType} group`);
      }
      if (applied.groupName !== groupName) continue;
      assert.deepEqual(applied.schedule, ["* 0-5 * * 0"], `${packageName} ${updateType} schedule`);
      assert.equal(applied.internalChecksFilter, "strict");
      assert.equal(applied.prCreation, "immediate");
      settings.set(
        `${packageName} ${updateType}`,
        JSON.stringify(Object.fromEntries(groupKeys.map((key) => [key, applied[key]]))),
      );
    }
  }
  const distinct = new Set(settings.values());
  assert.equal(
    distinct.size,
    1,
    `${groupName} members disagree:\n${[...settings].map(([key, value]) => `${key} ${value}`).join("\n")}`,
  );
}

async function checkReleaseAge(preset) {
  const config = mergeChildConfig(getConfig(), preset);
  for (const [packageName, expected] of [
    ["@uinaf/oxlint-config", "1 minute"],
    ["@uinaf/workspace-kit", "1 minute"],
    ["@putdotio/sdk", "1 minute"],
    ["@uinafx/pkg", "1 day"],
    ["oxlint", "1 day"],
    ["effect", "1 day"],
    ["@distilled.cloud/aws", "1 day"],
    ["vite-plus", "1 day"],
  ]) {
    for (const updateType of ["patch", "minor", "major"]) {
      const applied = await applyPackageRules(
        await applyPackageRules({
          ...config,
          manager: "npm",
          datasource: "npm",
          packageName,
          depName: packageName,
        }).then((mapped) => ({ ...mapped, updateType })),
      );
      assert.equal(applied.minimumReleaseAge, expected, `${packageName} ${updateType} release age`);
    }
  }
}

async function checkVitePlus(preset) {
  const config = mergeChildConfig(getConfig(), preset);
  const rule = (packageName) =>
    applyPackageRules({
      ...config,
      manager: "npm",
      datasource: "npm",
      packageName,
      depName: packageName,
    });
  for (const name of [
    "@vitest/eslint-plugin",
    "@vitest/coverage-c8",
    "@vitest/browser-webdriverio",
  ]) {
    assert.equal((await rule(name)).datasource, "npm", `${name} must remain independent`);
  }
  for (const packageName of vitePlusCore) {
    const applied = await applyPackageRules({
      ...config,
      packageRules: [
        ...config.packageRules,
        // Renovate appends a rule like this for each advisory.
        { matchDatasources: ["npm"], matchPackageNames: [packageName], isVulnerabilityAlert: true, force: config.vulnerabilityAlerts },
      ],
      repository: "uinaf/.github",
      manager: "npm",
      datasource: "npm",
      packageName,
      depName: packageName,
    });
    assert.equal(applied.isVulnerabilityAlert, true, `${packageName} security update`);
    assert.deepEqual(applied.force.schedule, [], `${packageName} security schedule`);
    assert.equal(applied.followTag, "latest");
  }
  const directory = await mkdtemp(join(tmpdir(), "vite-plus-mapping-"));
  const previousLocalDir = GlobalConfig.get("localDir");
  GlobalConfig.set({ localDir: directory });
  try {
    const manifest = {
      "dist-tags": { latest: "2.0.0" },
      versions: {
        "2.0.0": {
          dependencies: {
            vite: "npm:@voidzero-dev/vite-plus-core@2.0.0",
            vitest: "6.0.0",
            oxlint: "=1.2.0",
          },
        },
      },
      time: { "2.0.0": "2026-01-01T00:00:00.000Z" },
    };
    const path = join(directory, "manifest.json");
    await writeFile(path, JSON.stringify(manifest));
    const source = new CustomDatasource();
    for (const [name, expected] of [
      ["vitest", "6.0.0"],
      ["@vitest/coverage-v8", "6.0.0"],
      ["@vitest/coverage-istanbul", "6.0.0"],
      ["@vitest/browser-playwright", "6.0.0"],
      ["oxlint", "1.2.0"],
      ["@oxlint/plugins", "1.2.0"],
    ]) {
      const mapped = await rule(name);
      assert.equal(mapped.datasource, "custom.vite-plus-component");
      const updated = await applyPackageRules({
        ...mapped,
        updateType: "patch",
        sourceUrl: "https://github.com/vitest-dev/vitest",
      });
      assert.equal(updated.groupName, "vite-plus toolchain");
      assert.equal(updated.groupSlug, "vite-plus-toolchain");
      assert.deepEqual(mapped.registryUrls, ["https://registry.npmjs.org/vite-plus"]);
      const lookup = { ...mapped, registryUrl: `file://${path}` };
      const releases = await source.getReleases(lookup);
      assert.equal(releases?.tags?.latest, expected, name);
      assert.deepEqual(
        releases.releases.map(({ version, releaseTimestamp }) => ({ version, releaseTimestamp })),
        [{ version: expected, releaseTimestamp: manifest.time["2.0.0"] }],
      );
      const invalid = structuredClone(manifest);
      invalid.versions["2.0.0"].dependencies.vitest = "^6.0.0";
      const badPath = join(directory, "invalid.json");
      await writeFile(badPath, JSON.stringify(invalid));
      assert.equal(
        await source.getReleases({ ...lookup, registryUrl: `file://${badPath}` }),
        null,
        `${name} must reject an invalid bundle`,
      );
    }
    const withoutOxlint = structuredClone(manifest);
    delete withoutOxlint.versions["2.0.0"].dependencies.oxlint;
    const withoutOxlintPath = join(directory, "without-oxlint.json");
    await writeFile(withoutOxlintPath, JSON.stringify(withoutOxlint));
    for (const [name, expected] of [
      ["vitest", "6.0.0"],
      ["@oxlint/plugins", undefined],
    ]) {
      const releases = await source.getReleases({
        ...(await rule(name)),
        registryUrl: `file://${withoutOxlintPath}`,
      });
      assert.equal(releases?.tags?.latest, expected, `${name} without a bundled Oxlint`);
    }
  } finally {
    GlobalConfig.set({ localDir: previousLocalDir });
    await rm(directory, { recursive: true, force: true });
  }
}
