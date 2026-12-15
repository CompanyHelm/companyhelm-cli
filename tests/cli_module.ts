import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

type CliModule = typeof import("../src/companyhelm_cli.js");

// Release full mode sets COMPANYHELM_PACKED_TARBALL so the suite exercises the exact packed
// archive. It is extracted inside the repository so its dist resolves the locked dependencies.
async function load(): Promise<CliModule> {
  const tarball = process.env.COMPANYHELM_PACKED_TARBALL;
  if (!tarball) return import("../src/companyhelm_cli.js");
  const directory = fileURLToPath(new URL("../.packed-artifact/", import.meta.url));
  rmSync(directory, { recursive: true, force: true });
  mkdirSync(directory);
  execFileSync("tar", ["-xzf", resolve(tarball), "-C", directory]);
  return import(pathToFileURL(`${directory}package/dist/companyhelm_cli.js`).href) as Promise<CliModule>;
}

export const { CompanyHelmCli } = await load();
