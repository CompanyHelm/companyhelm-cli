import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const packageName = "@companyhelm/cli";
const stableVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?![\s\S])/;

type Package = { name: string; version: string };
type Plan = { publish: boolean; version: string; reason: string };
export type ReleaseMode = "fast" | "full";

const registry = "https://registry.npmjs.org";
const releaseModeHelp = "End it with a final paragraph containing exactly `Release-Mode: fast` or `Release-Mode: full`";

export function compareVersions(left: string, right: string): number {
  if (!stableVersion.test(left) || !stableVersion.test(right)) {
    throw new Error("Release versions must be stable MAJOR.MINOR.PATCH without leading zeroes.");
  }
  const a = left.split(".").map(BigInt);
  const b = right.split(".").map(BigInt);
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1;
  }
  return 0;
}

export function parsePackage(value: unknown): Package {
  if (!value || typeof value !== "object" || !("name" in value) || value.name !== packageName ||
      !("version" in value) || typeof value.version !== "string" ||
      ("private" in value && value.private !== false)) {
    throw new Error("Expected the public @companyhelm/cli package.");
  }
  compareVersions(value.version, value.version);
  return { name: packageName, version: value.version };
}

export function publicationIntent(current: Package, previous?: Package): boolean {
  parsePackage(current);
  if (!previous) return true; // Explicit manual selection.
  parsePackage(previous);
  const order = compareVersions(current.version, previous.version);
  if (order < 0) throw new Error("Package versions cannot decrease; use an existing artifact for rollback.");
  return order > 0;
}

export function registryPlan(version: string, versions: string[]): Plan {
  compareVersions(version, version);
  // An existing release is never rebuilt or compared against later unversioned HEAD source.
  if (versions.includes(version)) return { publish: false, version, reason: "already-published" };
  if (versions.some((published) => stableVersion.test(published) && compareVersions(version, published) <= 0)) {
    throw new Error("The selected version must exceed every published stable version.");
  }
  return { publish: true, version, reason: "new-version" };
}

export async function publishedVersions(request: typeof fetch = fetch): Promise<string[]> {
  const response = await request("https://registry.npmjs.org/@companyhelm%2fcli", {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(30_000),
  });
  // This package already exists. Missing history is not permission to publish.
  if (!response.ok) throw new Error(`Cannot verify npm release history (HTTP ${response.status}).`);
  const document: unknown = await response.json();
  if (!document || typeof document !== "object" || !("name" in document) || document.name !== packageName ||
      !("versions" in document) || !document.versions || typeof document.versions !== "object" ||
      Array.isArray(document.versions) || Object.keys(document.versions).length === 0) {
    throw new Error("Invalid npm release history.");
  }
  return Object.keys(document.versions);
}

// git interpret-trailers is the only trailer parser: only the final trailer paragraph counts.
export function releaseModeTrailers(message: string): string[] {
  // GitHub stores PR descriptions with CRLF line endings.
  const parsed = execFileSync("git", ["interpret-trailers", "--parse"], {
    input: `${message.replace(/\r\n?/g, "\n").trimEnd()}\n`, encoding: "utf8",
  });
  return parsed.split("\n").flatMap((line) => {
    const match = /^release-mode\s*:(.*)$/i.exec(line);
    return match ? [match[1].trim()] : [];
  });
}

export function declaredReleaseMode(message: string, source: string): ReleaseMode {
  const values = new Set(releaseModeTrailers(message));
  if (values.size === 0) throw new Error(`${source} has no Release-Mode trailer. ${releaseModeHelp}.`);
  // Untrusted values are never echoed into workflow logs.
  for (const value of values) {
    if (value !== "fast" && value !== "full") throw new Error(`${source} declares an unknown Release-Mode. ${releaseModeHelp}.`);
  }
  if (values.size > 1) throw new Error(`${source} declares both fast and full Release-Mode values. Keep one.`);
  return [...values][0] as ReleaseMode;
}

export function combinedReleaseMode(modes: ReleaseMode[]): ReleaseMode {
  if (modes.length === 0) throw new Error("No release-trigger commit declares a Release-Mode.");
  return modes.includes("full") ? "full" : "fast";
}

export function dispatchReleaseMode(value: string | undefined): ReleaseMode {
  if (value === "fast" || value === "full") return value;
  throw new Error("Manual publication requires the release_mode input: fast or full.");
}

function git(args: string[]): string {
  return execFileSync("git", args, { encoding: "utf8" });
}

function versionAt(revision: string): string | undefined {
  const tree = git(["ls-tree", "--name-only", revision, "--", "package.json"]).trim();
  if (!tree) return undefined;
  const document: unknown = JSON.parse(git(["show", `${revision}:package.json`]));
  return document && typeof document === "object" && "version" in document ? String(document.version) : undefined;
}

// Every pushed commit whose package version differs from its first parent is a release trigger.
export function releaseTriggerModes(before: string, after = "HEAD"): ReleaseMode[] {
  const commits = git(["rev-list", "--reverse", `${before}..${after}`]).split("\n").filter(Boolean);
  return commits.flatMap((commit) => {
    const parent = git(["rev-list", "--parents", "-n", "1", commit]).trim().split(" ")[1];
    if (parent && versionAt(commit) === versionAt(parent)) return [];
    return [declaredReleaseMode(git(["log", "-1", "--format=%B", commit]), `Release commit ${commit.slice(0, 12)}`)];
  });
}

export function sha512Integrity(bytes: Buffer): string {
  return `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
}

type Wait = (milliseconds: number) => Promise<void>;
const sleep: Wait = (milliseconds) => new Promise((done) => setTimeout(done, milliseconds));

function field(value: unknown, ...path: string[]): unknown {
  let current = value;
  for (const key of path) {
    if (!current || typeof current !== "object" || !(key in current)) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

// Confirms that installs resolve the exact published bytes, retrying for registry propagation.
export async function confirmPublished(
  version: string, integrity: string, request: typeof fetch = fetch, wait: Wait = sleep, attempts = 20, delay = 15_000,
): Promise<void> {
  compareVersions(version, version);
  const tarballPrefix = `${registry}/@companyhelm/cli/-/`;
  let pending = "not checked";
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const signal = AbortSignal.timeout(30_000);
      const install = await request(`${registry}/@companyhelm%2fcli`, {
        headers: { Accept: "application/vnd.npm.install-v1+json" }, signal,
      });
      const exact = await request(`${registry}/@companyhelm%2fcli/${version}`, { headers: { Accept: "application/json" }, signal });
      if (!install.ok || !exact.ok) {
        pending = `HTTP ${install.status}/${exact.status}`;
      } else {
        const listed = field(await install.json(), "versions", version, "dist", "integrity");
        const document: unknown = await exact.json();
        const published = field(document, "dist", "integrity");
        for (const value of [listed, published]) {
          if (value !== undefined && value !== integrity) throw new Error(`npm serves different bytes for ${packageName}@${version}.`);
        }
        const tarball = field(document, "dist", "tarball");
        if (listed === undefined || published === undefined || field(document, "name") !== packageName ||
            field(document, "version") !== version || typeof tarball !== "string") {
          pending = "version metadata not yet available";
        } else if (!tarball.startsWith(tarballPrefix)) {
          throw new Error("npm metadata points outside the registry tarball path.");
        } else {
          const download = await request(tarball, { signal });
          if (download.ok && sha512Integrity(Buffer.from(await download.arrayBuffer())) === integrity) {
            console.log(`Confirmed ${packageName}@${version} is downloadable from npm.`);
            return;
          }
          pending = download.ok ? "tarball digest mismatch" : `tarball HTTP ${download.status}`;
        }
      }
    } catch (error) {
      if (error instanceof Error && /different bytes|outside the registry/.test(error.message)) throw error;
      pending = error instanceof Error ? error.message : "request failed";
    }
    if (attempt < attempts) await wait(delay);
  }
  throw new Error(`npm did not serve ${packageName}@${version} after ${attempts} attempts (${pending}).`);
}

export function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function verifyArchive(bytes: Buffer, expectedDigest: string, packed: unknown, version: string): void {
  if (!/^[a-f0-9]{64}$/.test(expectedDigest) || sha256(bytes) !== expectedDigest) {
    throw new Error("Packed archive checksum mismatch.");
  }
  if (parsePackage(packed).version !== version) throw new Error("Packed package version mismatch.");
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}.`);
  return value;
}

function previousPackage(revision: string): Package {
  if (!/^[a-f0-9]{40}$/.test(revision) || /^0+$/.test(revision)) throw new Error("Missing valid base revision.");
  return parsePackage(JSON.parse(execFileSync("git", ["show", `${revision}:package.json`], { encoding: "utf8" })));
}

function output(values: Record<string, string | boolean>): void {
  for (const [key, value] of Object.entries(values)) {
    console.log(`${key}=${value}`);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`);
  }
}

async function main(): Promise<void> {
  const mode = process.argv[2];
  const current = parsePackage(JSON.parse(readFileSync("package.json", "utf8")));
  if (mode === "validate") {
    if (!publicationIntent(current, previousPackage(requiredEnv("BASE_SHA")))) {
      output({ release_mode: "none" });
      return;
    }
    // The PR description from the event payload; the `edited` trigger re-runs this after a fix.
    const body = field(JSON.parse(readFileSync(requiredEnv("GITHUB_EVENT_PATH"), "utf8")), "pull_request", "body");
    output({ release_mode: declaredReleaseMode(typeof body === "string" ? body : "", "The pull request description") });
    return;
  }
  if (mode === "resolve" || mode === "registry") {
    if (requiredEnv("GITHUB_REF") !== "refs/heads/main") throw new Error("Publishing requires main.");
    const event = requiredEnv("GITHUB_EVENT_NAME");
    if (event !== "push" && event !== "workflow_dispatch") throw new Error("Unsupported release event.");
    let releaseMode: ReleaseMode | undefined;
    if (mode === "resolve" && event === "push") {
      const payload = JSON.parse(readFileSync(requiredEnv("GITHUB_EVENT_PATH"), "utf8"));
      if (!publicationIntent(current, previousPackage(payload.before))) {
        output({ publish: false, version: current.version, reason: "unchanged-version" });
        return;
      }
      // Any full declaration in the pushed range selects full mode; there is no default.
      releaseMode = combinedReleaseMode(releaseTriggerModes(payload.before));
    } else if (mode === "resolve") {
      releaseMode = dispatchReleaseMode(process.env.RELEASE_MODE);
    }
    const plan = registryPlan(current.version, await publishedVersions());
    output(releaseMode ? { ...plan, release_mode: releaseMode } : plan);
    return;
  }
  const directory = ".npm-packages";
  const archive = (): string => {
    const archives = readdirSync(directory).filter((name) => name.endsWith(".tgz"));
    if (archives.length !== 1) throw new Error("Expected exactly one packed archive.");
    if (archives[0] !== `companyhelm-cli-${current.version}.tgz`) throw new Error("Unexpected archive filename.");
    return `${directory}/${archives[0]}`;
  };
  if (mode === "confirm") {
    await confirmPublished(current.version, sha512Integrity(readFileSync(archive())));
    return;
  }
  if (mode === "record" || mode === "verify") {
    const path = archive();
    const bytes = readFileSync(path);
    const digest = sha256(bytes);
    // Reject altered bytes before asking tar to parse the downloaded archive.
    if (mode === "verify" && digest !== requiredEnv("EXPECTED_SHA256")) {
      throw new Error("Packed archive checksum mismatch.");
    }
    const packed: unknown = JSON.parse(execFileSync("tar", ["-xOf", path, "package/package.json"], { encoding: "utf8" }));
    verifyArchive(bytes, digest, packed, current.version);
    if (mode === "record") {
      writeFileSync(`${directory}/release.json`, JSON.stringify({
        ...current, sha256: digest, source: requiredEnv("GITHUB_SHA"),
        workflow: requiredEnv("GITHUB_WORKFLOW_REF"), builtAt: new Date().toISOString(),
        lockfileSha256: sha256(readFileSync("package-lock.json")),
      }, null, 2) + "\n");
    } else {
      const metadata = JSON.parse(readFileSync(`${directory}/release.json`, "utf8"));
      if (metadata.sha256 !== digest || metadata.version !== current.version || metadata.name !== current.name ||
          metadata.source !== requiredEnv("GITHUB_SHA") || metadata.workflow !== requiredEnv("GITHUB_WORKFLOW_REF") ||
          metadata.lockfileSha256 !== sha256(readFileSync("package-lock.json")) ||
          metadata.lockfileSha256 !== sha256(readFileSync(`${directory}/dependency-lock.json`))) {
        throw new Error("Release metadata does not match the reviewed revision.");
      }
    }
    output({ sha256: digest, tarball: path });
    return;
  }
  throw new Error("Expected validate, resolve, registry, record, verify, or confirm.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "Release resolution failed.");
    process.exitCode = 1;
  });
}
