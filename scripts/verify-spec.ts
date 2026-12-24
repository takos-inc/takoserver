import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import registry from "../tests/requirements.json";

const pins = [
  {
    name: "takoform",
    commit: "5fac681ad4e6090c26222b190bf5064755d4c26b",
    path: "conformance/v1/requirements.json",
    sha256: "478b42b8d7c026bf3488b937ae35da298ccaa17dd6d9b766e52d2956ce4f73b1",
  },
  {
    name: "takoform-forms",
    commit: "fda21a944123654a533a15865d69a72231ec7298",
    path: "spec/forms.freeze.json",
    sha256: "ccda60c3adf5d3437c6c8b07d781c79e10164816650a8b3d56b5fdfc064b877f",
  },
] as const;

function git(repo: string, ...args: string[]): Buffer {
  return execFileSync("git", ["-C", repo, ...args], { maxBuffer: 16 * 1024 * 1024 });
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function fail(message: string): never {
  console.error(`verify-spec: ${message}`);
  process.exit(1);
}

const [takoformArg, formsArg] = process.argv.slice(2);
if (!takoformArg || !formsArg || process.argv.length !== 4) {
  fail("usage: env -u NODE_ENV bun scripts/verify-spec.ts <takoform-path> <takoform-forms-path>");
}

const repos = [resolve(takoformArg), resolve(formsArg)] as const;
for (const [index, pin] of pins.entries()) {
  const repo = repos[index];
  if (!repo) fail(`missing path for ${pin.name}`);
  const actualCommit = git(repo, "rev-parse", `${pin.commit}^{commit}`).toString("utf8").trim();
  if (actualCommit !== pin.commit)
    fail(`${pin.name} resolved ${actualCommit}, expected ${pin.commit}`);
  const frozenFile = git(repo, "show", `${pin.commit}:${pin.path}`);
  const actualHash = sha256(frozenFile);
  if (actualHash !== pin.sha256)
    fail(`${pin.name}:${pin.path} SHA-256 ${actualHash}, expected ${pin.sha256}`);
  console.log(`${pin.name} ${pin.commit} ${pin.path} sha256:${actualHash}`);
}

const coreManifest = git(repos[0], "show", `${pins[0].commit}:spec/v1.freeze.json`);
if (sha256(coreManifest) !== "f1fb720de5054acfa772a80ba23667cf8d79961b521a20766c5178802d2f8c74")
  fail("Unexpected protocol freeze manifest");
const coreFiles = JSON.parse(coreManifest.toString("utf8")).normativeFiles as {
  path: string;
  sha256: string;
  status: string;
}[];
if (coreFiles.length !== 5) fail("Expected five frozen protocol files");
for (const entry of coreFiles) {
  const bytes = git(repos[0], "show", `${pins[0].commit}:${entry.path}`);
  if (entry.status !== "frozen" || entry.sha256 !== "sha256:" + sha256(bytes))
    fail("Unexpected frozen protocol file " + entry.path);
}
const requirementsSource = git(repos[0], "show", `${pins[0].commit}:${pins[0].path}`).toString(
  "utf8",
);
const requirements = JSON.parse(requirementsSource) as {
  requirements: Array<{ id: string; class: string; section: string }>;
};
const requirementsIds = requirements.requirements.map(({ id }) => id).sort();
if (requirementsIds.length !== 47)
  fail(`expected 47 requirements, found ${requirementsIds.length}`);
const registered = registry.requirements.map(({ id }) => id).sort();
if (JSON.stringify(requirementsIds) !== JSON.stringify(registered)) {
  fail("checked-in requirements.json IDs do not match the frozen upstream requirements");
}
const coreCount = requirements.requirements.filter(({ class: kind }) => kind === "core").length;
const settlementCount = requirements.requirements.filter(
  ({ class: kind }) => kind === "settlement",
).length;
if (coreCount !== 31 || settlementCount !== 16) {
  fail(
    `expected 31 Core and 16 Settlement requirements, found ${coreCount} and ${settlementCount}`,
  );
}
for (const item of requirements.requirements) {
  const entry = registry.requirements.find(({ id }) => id === item.id);
  if (!entry || entry.class !== item.class || entry.section !== item.section) {
    fail(`checked-in mapping differs from frozen upstream requirement ${item.id}`);
  }
}

const freezeSource = git(repos[1], "show", `${pins[1].commit}:${pins[1].path}`).toString("utf8");
const frozen = JSON.parse(freezeSource) as {
  forms: Array<{ url: string; path: string; sha256: string }>;
};
const forms = frozen.forms.filter(
  ({ url }) => url.startsWith("https://edge.forms.takoform.com/forms/") && url.includes("/1.0.0/"),
);
if (forms.length !== 18) fail(`expected 18 Forms 1.0.0 pins, found ${forms.length}`);
for (const entry of frozen.forms) {
  const actualHash = sha256(git(repos[1], "show", `${pins[1].commit}:${entry.path}`));
  if (entry.sha256 !== `sha256:${actualHash}`) {
    fail(`${entry.path} SHA-256 ${actualHash}, expected ${entry.sha256}`);
  }
}
const metersSource = git(repos[1], "show", `${pins[1].commit}:spec/meters/1.0.0/index.md`).toString(
  "utf8",
);
const meters = [
  ...metersSource.matchAll(/`(https:\/\/edge\.forms\.takoform\.com\/meters\/[^`]+)`/g),
].map((match) => match[1]);
if (meters.length !== 23) fail(`expected 23 Meters 1.0.0, found ${meters.length}`);
console.log(
  `verified 47 requirements (31 Core + 16 Settlement), ${forms.length} Forms 1.0.0, and ${meters.length} Meters 1.0.0`,
);
