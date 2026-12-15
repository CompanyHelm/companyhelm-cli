import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  combinedReleaseMode, compareVersions, confirmPublished, declaredReleaseMode, dispatchReleaseMode, parsePackage,
  publicationIntent, publishedVersions, registryPlan, sha256, sha512Integrity, verifyArchive,
} from "../scripts/release.ts";

const pkg = (version: string) => ({ name: "@companyhelm/cli", version });

test("source and metadata changes without a bump do not request publication", () => {
  assert.equal(publicationIntent(pkg("0.4.8"), pkg("0.4.8")), false);
});

test("a package bump or explicit manual selection requests registry resolution", () => {
  assert.equal(publicationIntent(pkg("0.4.9"), pkg("0.4.8")), true);
  assert.equal(publicationIntent(pkg("0.4.9")), true);
});

test("decrements fail but numeric version increments work", () => {
  assert.throws(() => publicationIntent(pkg("0.4.7"), pkg("0.4.8")), /cannot decrease/);
  assert.equal(compareVersions("0.10.0", "0.9.99"), 1);
  assert.equal(compareVersions("1.0.0", "0.99.99"), 1);
  assert.equal(compareVersions("1.0.10", "1.0.9"), 1);
});

for (const version of ["v1.0.0", "01.0.0", "1.0", "1.0.0-beta.1", "1.0.0+build", "1.0.-1", "1.0.0\n"]) {
  test(`reject invalid release version ${JSON.stringify(version)}`, () => {
    assert.throws(() => parsePackage(pkg(version)), /stable/);
  });
}

test("reject renamed, private, or malformed package manifests", () => {
  for (const value of [null, {}, { ...pkg("1.0.0"), name: "other" }, { ...pkg("1.0.0"), private: true }, { name: "@companyhelm/cli", version: 1 }]) {
    assert.throws(() => parsePackage(value), /public @companyhelm/);
  }
});

test("publish only a new version above the entire stable history, not a mutable latest tag", () => {
  assert.equal(registryPlan("1.0.10", ["1.0.9", "1.0.1"]).publish, true);
  assert.throws(() => registryPlan("1.0.8", ["1.0.9", "1.0.1"]), /exceed every published/);
  assert.equal(registryPlan("1.0.0", ["0.9.0", "2.0.0-beta.1"]).publish, true);
});

test("already published versions remain no-ops, including manual retries after later development", () => {
  assert.deepEqual(registryPlan("1.0.0", ["1.0.0", "1.1.0"]), {
    publish: false, version: "1.0.0", reason: "already-published",
  });
});

test("query only the public package history with a bounded timeout", async () => {
  const versions = await publishedVersions(async (url, options) => {
    assert.equal(url, "https://registry.npmjs.org/@companyhelm%2fcli");
    assert.ok(options?.signal);
    return Response.json({ name: "@companyhelm/cli", versions: { "0.4.8": {}, "0.4.9": {} } });
  });
  assert.deepEqual(versions, ["0.4.8", "0.4.9"]);
});

for (const status of [401, 403, 404, 429, 500]) {
  test(`registry HTTP ${status} never authorizes publication`, async () => {
    await assert.rejects(publishedVersions(async () => new Response(null, { status })), /Cannot verify/);
  });
}

test("malformed, missing, empty, and unavailable history fail closed", async () => {
  for (const value of [null, {}, { name: "other", versions: { "1.0.0": {} } }, { name: "@companyhelm/cli", versions: [] }, { name: "@companyhelm/cli", versions: {} }]) {
    await assert.rejects(publishedVersions(async () => Response.json(value)), /Invalid npm/);
  }
  await assert.rejects(publishedVersions(async () => new Response("not JSON")));
  await assert.rejects(publishedVersions(async () => { throw new Error("network unavailable"); }), /network unavailable/);
});

test("transferred archives require exact digest, package identity, and version", () => {
  const bytes = Buffer.from("packed artifact");
  const digest = sha256(bytes);
  verifyArchive(bytes, digest, pkg("1.0.0"), "1.0.0");
  assert.throws(() => verifyArchive(Buffer.from("changed bytes"), digest, pkg("1.0.0"), "1.0.0"), /checksum/);
  assert.throws(() => verifyArchive(bytes, "", pkg("1.0.0"), "1.0.0"), /checksum/);
  assert.throws(() => verifyArchive(bytes, digest, { ...pkg("1.0.0"), name: "other" }, "1.0.0"), /public @companyhelm/);
  assert.throws(() => verifyArchive(bytes, digest, pkg("1.0.1"), "1.0.0"), /version mismatch/);
});

const footer = "🤖 Generated with [Claude Code](https://claude.com/claude-code)";

test("Release-Mode is read from any line that starts with it", () => {
  assert.equal(declaredReleaseMode(`Bump to 1.0.1\n\n${footer}\n\nRelease-Mode: fast`, "PR"), "fast");
  assert.equal(declaredReleaseMode("Bump\r\n\r\nRelease-Mode: full\r\n", "PR"), "full");
  assert.equal(declaredReleaseMode(`Bump\n\n${footer}\nRelease-Mode: fast`, "PR"), "fast");
  assert.equal(declaredReleaseMode("Bump\n\nRelease-Mode: fast\nRelease-Mode: fast", "PR"), "fast");
});

test("regression: GitHub's squash footer after the Release-Mode line does not hide it", () => {
  // The shape caltra-dev/caltra#93 produced: PR body, then GitHub's co-author footer.
  const squash = `ci: bump to 1.0.1 (#93)\n\nBump the version.\n\n${footer}\n\nRelease-Mode: fast\n\n---------\n\n` +
    "Co-authored-by: Claude <noreply@anthropic.com>\nCo-authored-by: Someone <someone@example.invalid>\n";
  assert.equal(declaredReleaseMode(squash, "Release commit"), "fast");
});

test("regression: a Release-Mode line in the middle of the description counts", () => {
  assert.equal(declaredReleaseMode("Summary\n\nRelease-Mode: full\n\n## Details\n\nMore text.\n", "PR"), "full");
});

for (const [kind, message, error] of [
  ["missing", "Bump the version", /no Release-Mode/],
  ["empty", "", /no Release-Mode/],
  ["only mentioned mid-line (regression)", "Use Release-Mode: fast here.\n\nSee `Release-Mode: full` docs.", /no Release-Mode/],
  ["indented", "Bump\n\n  Release-Mode: fast", /no Release-Mode/],
  ["unknown", "Bump\n\nRelease-Mode: quick", /unknown Release-Mode/],
  ["wrong case", "Bump\n\nRelease-Mode: Full", /unknown Release-Mode/],
  ["blank", "Bump\n\nRelease-Mode:", /unknown Release-Mode/],
  ["contradictory (regression)", "Bump\n\nRelease-Mode: fast\n\nNotes\n\nRelease-Mode: full", /both fast and full/],
] as const) {
  test(`Release-Mode fails closed when ${kind}`, () => {
    assert.throws(() => declaredReleaseMode(message, "PR"), error);
  });
}

test("unknown Release-Mode values are not echoed into workflow logs", () => {
  assert.throws(() => declaredReleaseMode("Bump\n\nRelease-Mode: ::error::injected", "PR"), (error: Error) => {
    assert.doesNotMatch(error.message, /injected/);
    return true;
  });
});

test("any full release commit selects full mode; there is no default", () => {
  assert.equal(combinedReleaseMode(["fast", "fast"]), "fast");
  assert.equal(combinedReleaseMode(["fast", "full", "fast"]), "full");
  assert.throws(() => combinedReleaseMode([]), /No release-trigger/);
  assert.equal(dispatchReleaseMode("fast"), "fast");
  assert.equal(dispatchReleaseMode("full"), "full");
  for (const value of [undefined, "", "FULL", " fast"]) assert.throws(() => dispatchReleaseMode(value), /release_mode input/);
});

const published = Buffer.from("published archive");
const integrity = sha512Integrity(published);
const tarballUrl = "https://registry.npmjs.org/@companyhelm/cli/-/cli-1.0.1.tgz";
function registryStub(states: Array<"missing" | "ready" | "other" | "offsite">) {
  let call = 0;
  const requests: string[] = [];
  const request = (async (input: string | URL | Request) => {
    const url = String(input);
    requests.push(url);
    const state = states[Math.min(call, states.length - 1)];
    if (url === tarballUrl) { call += 1; return new Response(published); }
    if (state === "missing") {
      if (url.endsWith("/1.0.1")) call += 1;
      return new Response(null, { status: 404 });
    }
    const dist = { integrity: state === "other" ? sha512Integrity(Buffer.from("x")) : integrity,
      tarball: state === "offsite" ? "https://example.invalid/cli.tgz" : tarballUrl };
    if (url.endsWith("/1.0.1")) return Response.json({ name: "@companyhelm/cli", version: "1.0.1", dist });
    return Response.json({ versions: { "1.0.1": { dist } } });
  }) as typeof fetch;
  return { request, requests };
}

test("publication is confirmed only when npm serves the exact bytes, retrying a bounded number of times", async () => {
  const waits: number[] = [];
  const wait = async (ms: number) => { waits.push(ms); };
  const ready = registryStub(["missing", "missing", "ready"]);
  await confirmPublished("1.0.1", integrity, ready.request, wait, 5, 7);
  assert.deepEqual(waits, [7, 7]);
  assert.ok(ready.requests.includes(tarballUrl));
  waits.length = 0;
  await assert.rejects(confirmPublished("1.0.1", integrity, registryStub(["missing"]).request, wait, 3, 7), /after 3 attempts/);
  assert.deepEqual(waits, [7, 7]);
  waits.length = 0;
  await assert.rejects(confirmPublished("1.0.1", integrity, registryStub(["other"]).request, wait, 3, 7), /different bytes/);
  await assert.rejects(confirmPublished("1.0.1", integrity, registryStub(["offsite"]).request, wait, 3, 7), /outside the registry/);
  assert.deepEqual(waits, []);
});

test("release entry point resolves push/manual intent and fails closed before builds", () => {
  const directory = mkdtempSync(join(tmpdir(), "cli-release-"));
  try {
    writeFileSync(join(directory, "package.json"), JSON.stringify(pkg("1.0.0")));
    execFileSync("git", ["init", "--quiet"], { cwd: directory });
    execFileSync("git", ["add", "package.json"], { cwd: directory });
    execFileSync("git", ["-c", "user.name=Release test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "base"], { cwd: directory });
    const before = execFileSync("git", ["rev-parse", "HEAD"], { cwd: directory, encoding: "utf8" }).trim();
    writeFileSync(join(directory, "event.json"), JSON.stringify({ before }));
    const mock = join(directory, "registry.mjs");
    writeFileSync(mock, `globalThis.fetch = async () => {
      if (process.env.REJECT_REGISTRY === "1") throw new Error("unexpected registry request");
      return Response.json({ name: "@companyhelm/cli", versions: { "1.0.0": {} } });
    };`);
    const run = (mode: string, overrides: Record<string, string> = {}) => spawnSync(process.execPath, [
      "--import", import.meta.resolve("tsx"), "--import", mock,
      fileURLToPath(new URL("../scripts/release.ts", import.meta.url)), mode,
    ], {
      cwd: directory, encoding: "utf8",
      env: { ...process.env, GITHUB_OUTPUT: "", BASE_SHA: before, GITHUB_REF: "refs/heads/main",
        GITHUB_EVENT_NAME: "push", GITHUB_EVENT_PATH: join(directory, "event.json"), ...overrides },
    });
    const commit = (version: string, message: string) => {
      writeFileSync(join(directory, "package.json"), JSON.stringify(pkg(version)));
      execFileSync("git", ["add", "package.json"], { cwd: directory });
      execFileSync("git", ["-c", "user.name=Release test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "--quiet", "--allow-empty", "-m", message], { cwd: directory });
    };
    const unchanged = run("resolve", { REJECT_REGISTRY: "1" });
    assert.equal(unchanged.status, 0, unchanged.stderr);
    assert.match(unchanged.stdout, /publish=false[\s\S]*reason=unchanged-version/);
    const unchangedPr = run("validate");
    assert.equal(unchangedPr.status, 0, unchangedPr.stderr);
    assert.match(unchangedPr.stdout, /release_mode=none/);
    const undeclared = run("resolve", { GITHUB_EVENT_NAME: "workflow_dispatch", RELEASE_MODE: "", REJECT_REGISTRY: "1" });
    assert.notEqual(undeclared.status, 0);
    assert.match(undeclared.stderr, /release_mode input/);
    const existing = run("resolve", { GITHUB_EVENT_NAME: "workflow_dispatch", RELEASE_MODE: "full" });
    assert.equal(existing.status, 0, existing.stderr);
    assert.match(existing.stdout, /reason=already-published[\s\S]*release_mode=full/);

    // A release commit without a trailer fails before any registry request.
    commit("1.0.1", "Bump version");
    const missing = run("resolve", { REJECT_REGISTRY: "1" });
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /Release commit [a-f0-9]{12} has no Release-Mode/);
    const prEvent = (body: unknown) => {
      const path = join(directory, "pr.json");
      writeFileSync(path, JSON.stringify({ pull_request: { body } }));
      return run("validate", { GITHUB_EVENT_PATH: path });
    };
    for (const body of [null, "Bump", "Bump\n\nRelease-Mode: fast\nRelease-Mode: full"]) {
      assert.notEqual(prEvent(body).status, 0);
    }
    const declaredPr = prEvent("Bump\r\n\r\nRelease-Mode: full");
    assert.equal(declaredPr.status, 0, declaredPr.stderr);
    assert.match(declaredPr.stdout, /release_mode=full/);

    execFileSync("git", ["reset", "--quiet", "--hard", before], { cwd: directory });
    commit("1.0.0", "Unrelated change without a trailer");
    commit("1.0.1", `Bump version\n\n${footer}\n\nRelease-Mode: fast`);
    const increased = run("resolve");
    assert.equal(increased.status, 0, increased.stderr);
    assert.match(increased.stdout, /publish=true[\s\S]*release_mode=fast/);
    commit("1.0.2", "Bump again\n\nRelease-Mode: full");
    const combined = run("resolve");
    assert.equal(combined.status, 0, combined.stderr);
    assert.match(combined.stdout, /publish=true[\s\S]*release_mode=full/);
    assert.notEqual(run("resolve", { REJECT_REGISTRY: "1" }).status, 0);
    assert.notEqual(run("resolve", { GITHUB_REF: "refs/heads/feature" }).status, 0);
    assert.notEqual(run("resolve", { GITHUB_EVENT_NAME: "pull_request" }).status, 0);
    writeFileSync(join(directory, "package.json"), JSON.stringify(pkg("0.9.0")));
    assert.notEqual(run("validate").status, 0);
    assert.notEqual(run("resolve").status, 0);
    writeFileSync(join(directory, "event.json"), JSON.stringify({ before: "0".repeat(40) }));
    assert.notEqual(run("resolve").status, 0);
    execFileSync("git", ["reset", "--quiet", "--hard", before], { cwd: directory });
    mkdirSync(join(directory, ".npm-packages"));
    writeFileSync(join(directory, ".npm-packages/companyhelm-cli-1.0.0.tgz"), "not a tar archive");
    const tampered = run("verify", { EXPECTED_SHA256: "0".repeat(64) });
    assert.notEqual(tampered.status, 0);
    assert.match(tampered.stderr, /checksum mismatch/);
    assert.doesNotMatch(tampered.stderr, /tar:/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
