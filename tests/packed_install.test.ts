import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

const tarball = process.env.COMPANYHELM_PACKED_TARBALL;

test("the packed archive installs from the registry and runs as the companyhelm binary", {
  skip: tarball ? false : "release full mode sets COMPANYHELM_PACKED_TARBALL",
}, () => {
  const archive = resolve(tarball ?? "");
  const directory = mkdtempSync(join(tmpdir(), "companyhelm-packed-"));
  try {
    writeFileSync(join(directory, "package.json"), JSON.stringify({ private: true }));
    // Installs dependency ranges as consumers do, not the repository lockfile.
    execFileSync("npm", ["install", "--no-audit", "--no-fund", archive], { cwd: directory, stdio: "pipe" });
    const installed = join(directory, "node_modules/@companyhelm/cli/package.json");
    const { version } = JSON.parse(readFileSync(installed, "utf8")) as { version: string };
    const binary = join(directory, "node_modules/.bin/companyhelm");
    assert.equal(execFileSync(binary, ["--version"], { encoding: "utf8" }).trim(), version);
    assert.match(execFileSync(binary, ["--help"], { encoding: "utf8" }), /CompanyHelm self-hosting CLI\./);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
