import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";
import { env } from "node:process";
import { Uri, workspace } from "vscode";
import { getShellEnv } from "./getShellEnv";
import { runCommand } from "./runCommand";

export type BinarySearchResult = {
  path: string;
  loader: "node" | "native";
  yarnPnpLoaderPath?: string; // only set if loader is 'node' and found via Yarn PnP
  args?: string[]; // extra args before `--lsp`, e.g. `vp lint`
  cwd?: string; // working directory of the server process, defaults to the first workspace folder
};

/** No bundled server is available to run safely in Restricted Mode. */
export function canRunBinaryInCurrentWorkspace(): boolean {
  return workspace.isTrusted;
}

/** @internal only used for testing */
export function replaceTargetFromMainToBin(resolvedPath: string, binaryName: string): string {
  // Walk up from the resolved main file to find the nearest package.json
  // and use its "bin" entry to get the actual binary path
  let dir = path.dirname(resolvedPath);
  while (dir !== path.dirname(dir)) {
    let rawContent: string;
    try {
      rawContent = readFileSync(path.join(dir, "package.json"), "utf8");
    } catch {
      dir = path.dirname(dir);
      continue;
    }
    // Found the package.json — stop walking up here
    const packageJson: { bin?: string | Record<string, string> } = JSON.parse(rawContent);
    const binEntry =
      typeof packageJson.bin === "string" ? packageJson.bin : packageJson.bin?.[binaryName];
    if (!binEntry) {
      throw new Error(`No bin entry for "${binaryName}" found in package.json`);
    }
    return path.resolve(dir, binEntry);
  }
  throw new Error(`Could not find package.json for "${binaryName}"`);
}

async function searchNodeModulesDefaultBinPath(
  binaryName: string,
  folders: string[],
): Promise<BinarySearchResult | undefined> {
  const candidates = folders.flatMap((folder) => {
    const basePath = path.join(folder, ".bin", binaryName);
    return process.platform === "win32" ? [basePath, `${basePath}.exe`] : [basePath];
  });

  const exists = await Promise.all(
    candidates.map(async (candidate) => {
      try {
        await workspace.fs.stat(Uri.file(candidate));
        return true;
      } catch {
        return false;
      }
    }),
  );

  const firstExistingCandidateIndex = exists.findIndex(Boolean);
  if (firstExistingCandidateIndex === -1) {
    return undefined;
  }

  return { path: candidates[firstExistingCandidateIndex], loader: "native" };
}
/**
 * Returns node_modules paths derived from all package.json files found in the workspace.
 * The result is cached after the first call to avoid repeated file system scans.
 */
let cachedWorkspacePackageJsonNodeModules: Promise<string[]> | undefined;
function getWorkspacePackageJsonNodeModules(): Promise<string[]> {
  if (!cachedWorkspacePackageJsonNodeModules) {
    cachedWorkspacePackageJsonNodeModules = Promise.resolve(
      workspace
        .findFiles("**/package.json", "**/node_modules/**")
        .then((uris) => uris.map((uri) => path.join(path.dirname(uri.fsPath), "node_modules"))),
    );
  }
  return cachedWorkspacePackageJsonNodeModules;
}

/** @internal only used for clearing test states */
export function clearWorkspacePackageJsonNodeModulesCache(): void {
  cachedWorkspacePackageJsonNodeModules = undefined;
}

/**
 * Search for the binary in all workspaces' node_modules/.bin directories.
 * If multiple workspaces contain the binary, the first one found is returned.
 * With `vitePlusCommand`, the `node_modules/.bin` directories next to a `vite-plus` found by
 * `searchNestedVitePlusBins` are not searched.
 */
export async function searchProjectNodeModulesBin(
  binaryName: string,
  vitePlusCommand?: "lint" | "fmt",
): Promise<BinarySearchResult | undefined> {
  if (!workspace.isTrusted) {
    return undefined;
  }

  // try to find shared binary inside `node_modules/.bin` of each workspace folder
  const workspaceNodeModules = (workspace.workspaceFolders ?? []).map((folder) =>
    path.join(folder.uri.fsPath, "node_modules"),
  );
  const result = await searchNodeModulesDefaultBinPath(binaryName, workspaceNodeModules);
  if (result) {
    return result;
  }

  // fallback to searching for package.json in workspace subfolders (monorepo support)
  const packageJsonNodeModules = await getWorkspacePackageJsonNodeModules();
  const nestedVitePlusBins = vitePlusCommand ? await searchNestedVitePlusBins(vitePlusCommand) : [];
  // `vite-plus` depends on `oxlint` and `oxfmt`, so npm probably also links their binaries into the
  // `node_modules/.bin` next to it (not tried with npm). Those are left to `vp`, which reads `vite.config.*`.
  const vitePlusDirs = new Set(nestedVitePlusBins.map((bin) => bin.cwd));
  const result2 = await searchNodeModulesDefaultBinPath(
    binaryName,
    packageJsonNodeModules.filter((nodeModules) => !vitePlusDirs.has(path.dirname(nodeModules))),
  );
  if (result2) {
    return result2;
  }

  // fallback to direct binary lookup via require.resolve
  try {
    const resolvedPath = replaceTargetFromMainToBin(
      require.resolve(binaryName, {
        paths: workspace.workspaceFolders?.map((folder) => folder.uri.fsPath) ?? [],
      }),
      binaryName,
    );
    return { path: resolvedPath, loader: "node" };
  } catch {}
}

/**
 * Search for `vite-plus` resolvable from the workspace folders, like `searchProjectNodeModulesBin`.
 * Vite+ runs Oxlint and Oxfmt with the environment they need to read `vite.config.*`.
 */
export function searchVitePlusBin(
  command: "lint" | "fmt",
  folders: string[] = (workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath),
): BinarySearchResult | undefined {
  if (!workspace.isTrusted) {
    return undefined;
  }

  for (const folder of folders) {
    // `require.resolve` also finds a hoisted `vite-plus` from a folder that does not exist, e.g. one
    // still listed in a `.code-workspace` file, and the server cannot start in such a folder.
    if (!existsSync(folder)) {
      continue;
    }
    try {
      // `bin/vp` is a Node.js script, which avoids package manager shims in `node_modules/.bin`.
      const vpPath = replaceTargetFromMainToBin(
        require.resolve("vite-plus", { paths: [folder] }),
        "vp",
      );
      // `vp` exits with "Package not found in workspace" when neither its working directory nor a
      // parent has a package.json, which can be the case for the first workspace folder.
      return { path: vpPath, loader: "node", args: [command], cwd: folder };
    } catch {}
  }
  return undefined;
}

function isInsideFolder(folder: string, dir: string): boolean {
  const relative = path.relative(folder, dir);
  // A directory such as `..cache` inside the folder also starts with `..`.
  return !(relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative));
}

/**
 * Sorts the directories by the workspace folder that contains them (in the order of `folders`),
 * then by the depth from that folder, then by path.
 * `workspace.findFiles` returns the files in no particular order.
 * @internal exported for testing
 */
export function sortByWorkspaceFolderAndDepth(dirs: string[], folders: string[]): string[] {
  const keyedDirs = dirs.map((dir) => {
    const folderIndex = folders.findIndex((folder) => isInsideFolder(folder, dir));
    return {
      dir,
      folderIndex: folderIndex === -1 ? folders.length : folderIndex,
      depth: dir.split(path.sep).length,
    };
  });
  keyedDirs.sort(
    (a, b) =>
      a.folderIndex - b.folderIndex ||
      a.depth - b.depth ||
      (a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0),
  );
  return keyedDirs.map(({ dir }) => dir);
}

/**
 * Search for `vite-plus` installed next to the package.json files in the workspace subfolders,
 * like the monorepo fallback of `searchProjectNodeModulesBin`.
 * Without this, that fallback finds no `oxlint` or `oxfmt` with pnpm, which links only the bins of
 * direct dependencies into `node_modules/.bin`, or runs them without `vite.config.*`.
 * Returns one result per directory, in the order of `sortByWorkspaceFolderAndDepth`.
 */
export async function searchNestedVitePlusBins(
  command: "lint" | "fmt",
): Promise<BinarySearchResult[]> {
  if (!workspace.isTrusted) {
    return [];
  }

  const packageJsonDirs = sortByWorkspaceFolderAndDepth(
    (await getWorkspacePackageJsonNodeModules()).map((nodeModules) => path.dirname(nodeModules)),
    (workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath),
  );
  // Only each directory's own `node_modules` is checked. `require.resolve` would also find a
  // `vite-plus` hoisted to a parent directory, and `vp` would then run in a package without it.
  const vitePlusPackageJsons = packageJsonDirs.map((dir) =>
    path.join(dir, "node_modules", "vite-plus", "package.json"),
  );
  const hasVitePlus = await Promise.all(
    vitePlusPackageJsons.map(async (packageJson) => {
      try {
        await workspace.fs.stat(Uri.file(packageJson));
        return true;
      } catch {
        return false;
      }
    }),
  );
  return packageJsonDirs.flatMap((dir, index): BinarySearchResult[] => {
    if (!hasVitePlus[index]) {
      return [];
    }
    try {
      const vpPath = replaceTargetFromMainToBin(vitePlusPackageJsons[index], "vp");
      if (existsSync(vpPath)) {
        // `vp` exits with "Package not found in workspace" when started outside a package.
        return [{ path: vpPath, loader: "node", args: [command], cwd: dir }];
      }
    } catch {}
    // A broken install (e.g. without the `vp` bin) is skipped, and its `node_modules/.bin` is searched.
    return [];
  });
}

interface PnpApi {
  resolveRequest(request: string, issuer: string): string | null;
}

function isPnpApi(value: unknown): value is PnpApi {
  return (
    typeof value === "object" &&
    value !== null &&
    "resolveRequest" in value &&
    typeof value.resolveRequest === "function"
  );
}

/**
 * Walk up from startDir to find and load a Yarn PnP API (.pnp.cjs or .pnp.js).
 * Returns the PnP API object and the absolute path to the loader file.
 *
 * SECURITY: This function executes JavaScript via require().
 * Callers MUST verify workspace.isTrusted before invoking.
 */
function findPnpApi(startDir: string): { api: PnpApi; loaderPath: string } | undefined {
  let dir = startDir;
  while (dir !== path.dirname(dir)) {
    for (const name of [".pnp.cjs", ".pnp.js"]) {
      try {
        const pnpFilePath = path.join(dir, name);
        const loaded: unknown = require(pnpFilePath);
        if (isPnpApi(loaded)) {
          return { api: loaded, loaderPath: pnpFilePath };
        }
      } catch {
        // file doesn't exist or failed to load, try next
      }
    }
    dir = path.dirname(dir);
  }
  return undefined;
}

/**
 * Search for the binary using Yarn PnP resolution.
 * Loads .pnp.cjs/.pnp.js from the workspace (searching upward for monorepo support)
 * and uses pnpapi.resolveRequest() to locate the package.
 * Returns both the binary path and the PnP loader path (needed for --require injection).
 */
export async function searchYarnPnpBin(
  binaryName: string,
): Promise<BinarySearchResult | undefined> {
  if (!workspace.isTrusted) {
    return undefined;
  }

  const results = await Promise.all(
    (workspace.workspaceFolders ?? []).map(async (folder) => {
      const folderPath = folder.uri.fsPath;
      const pnpResult = findPnpApi(folderPath);
      if (!pnpResult) return undefined;
      try {
        const resolvedMain = pnpResult.api.resolveRequest(binaryName, folderPath + path.sep);
        if (!resolvedMain) return undefined;
        const binPath = replaceTargetFromMainToBin(resolvedMain, binaryName);
        await workspace.fs.stat(Uri.file(binPath));
        return { path: binPath, loader: "node", yarnPnpLoaderPath: pnpResult.loaderPath } as const;
      } catch {
        return undefined;
      }
    }),
  );

  return results.find(Boolean);
}

/**
 * Search for the binary in global node_modules.
 * Returns undefined if not found.
 */
export async function searchGlobalNodeModulesBin(
  binaryName: string,
): Promise<BinarySearchResult | undefined> {
  if (!workspace.isTrusted) {
    return undefined;
  }

  const globalPaths = await globalNodeModulesPaths();

  // try to find shared binary inside `node_modules/.bin` of each workspace folder
  const result = await searchNodeModulesDefaultBinPath(binaryName, globalPaths);
  if (result) {
    return result;
  }
  // fallback to direct binary lookup via require.resolve
  try {
    const resolvedPath = replaceTargetFromMainToBin(
      require.resolve(binaryName, { paths: globalPaths }),
      binaryName,
    );
    return { path: resolvedPath, loader: "node" };
  } catch {}
}

/**
 * Search for the binary in the PATH.
 * Returns undefined if not found.
 */
export async function searchEnvPath(
  defaultBinaryName: string,
): Promise<BinarySearchResult | undefined> {
  if (!workspace.isTrusted) {
    return undefined;
  }

  const envPath = env.PATH;

  if (!envPath) {
    return undefined;
  }

  // generate candidate paths by joining each PATH entry with the binary name
  // on Windows, also consider the .exe extension
  const candidates = envPath.split(path.delimiter).flatMap((folder) => {
    // filter out empty entries which can occur if PATH starts or ends with a delimiter
    if (!folder) {
      return [];
    }
    const basePath = path.join(folder, defaultBinaryName);
    return process.platform === "win32" ? [basePath, `${basePath}.exe`] : [basePath];
  });

  const binary = await Promise.all(
    candidates.map(async (candidate) => {
      const candidateUri = Uri.file(candidate);
      try {
        await workspace.fs.stat(candidateUri);
        return { path: candidateUri.fsPath, loader: "native" } as const;
      } catch {
        return undefined;
      }
    }),
  );

  return binary.find(Boolean);
}

/**
 * Search for the binary based on user settings.
 * `settingsBinary` is the setting value with its path variables already substituted, see
 * `substitutePathVariables`.
 * If the path is relative, it is resolved against the first workspace folder.
 * Returns undefined if no valid binary is found.
 * The path must already be validated by `VSCodeConfig`.
 */
export async function searchSettingsBin(
  defaultBinaryName: string,
  settingsBinary: string,
): Promise<BinarySearchResult | undefined> {
  if (!workspace.isTrusted) {
    return;
  }

  if (path.isAbsolute(settingsBinary)) {
    settingsBinary = path.normalize(settingsBinary);
  } else {
    const cwd = workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!cwd) {
      return undefined;
    }
    // if the path is not absolute, resolve it to the first workspace folder
    settingsBinary = path.normalize(path.join(cwd, settingsBinary));
  }

  if (process.platform !== "win32" && settingsBinary.endsWith(".exe")) {
    // on non-Windows, remove `.exe` extension if present
    settingsBinary = settingsBinary.slice(0, -4);
  }

  const isNode =
    settingsBinary.endsWith(".js") ||
    settingsBinary.endsWith(".cjs") ||
    settingsBinary.endsWith(".mjs") ||
    settingsBinary.endsWith(`${defaultBinaryName}${path.sep}bin${path.sep}${defaultBinaryName}`);

  try {
    await workspace.fs.stat(Uri.file(settingsBinary));
    return { path: settingsBinary, loader: isNode ? "node" : "native" };
  } catch {}

  // on Windows, also check for `.exe` extension (bun uses `.exe` for its binaries)
  if (process.platform === "win32") {
    if (!settingsBinary.endsWith(".exe")) {
      settingsBinary += ".exe";
    }

    try {
      await workspace.fs.stat(Uri.file(settingsBinary));
      return { path: settingsBinary, loader: "native" };
    } catch {}
  }

  // no valid binary found
  return undefined;
}

/** Bounds the wait for a single package manager root command, which runs on the activation path. */
const GLOBAL_ROOT_COMMAND_TIMEOUT_MS = 2000;

let cachedGlobalNodeModulesPaths: Promise<string[]> | undefined;

/**
 * Returns the global node_modules paths of npm, pnpm and bun.
 *
 * The package manager list is copied from:
 * https://github.com/biomejs/biome-vscode/blob/ae9b6df2254d0ff8ee9d626554251600eb2ca118/src/locator.ts#L28-L49
 *
 * The npm and pnpm root commands run at the same time and a command which produces no path is
 * left out of the result, the bun path is a fixed location and starts no process. The paths are
 * resolved once per session and shared by all callers, a package manager installed afterwards is
 * only seen by the next extension host.
 */
function globalNodeModulesPaths(): Promise<string[]> {
  if (!cachedGlobalNodeModulesPaths) {
    cachedGlobalNodeModulesPaths = resolveGlobalNodeModulesPaths();
  }
  return cachedGlobalNodeModulesPaths;
}

/** @internal only used for clearing test states */
export function clearGlobalNodeModulesPathsCache(): void {
  cachedGlobalNodeModulesPaths = undefined;
}

function bunGlobalNodeModulesPath(): string | undefined {
  try {
    return path.resolve(homedir(), ".bun/install/global/node_modules");
  } catch {
    // `homedir` throws when the home directory cannot be resolved, which leaves no bun path
    return undefined;
  }
}

async function resolveGlobalNodeModulesPaths(): Promise<string[]> {
  const options = {
    timeoutMs: GLOBAL_ROOT_COMMAND_TIMEOUT_MS,
    // the npm and pnpm entry points on Windows are shims which only resolve through a shell
    shell: true,
    env: await getShellEnv(),
  };

  const [npmGlobalNodeModulesPath, pnpmGlobalNodeModulesPath] = await Promise.all([
    runCommand("npm", ["root", "-g"], options),
    runCommand("pnpm", ["root", "-g"], options),
  ]);

  return [
    npmGlobalNodeModulesPath?.trim(),
    pnpmGlobalNodeModulesPath?.trim(),
    bunGlobalNodeModulesPath(),
  ].filter(Boolean) as string[];
}
