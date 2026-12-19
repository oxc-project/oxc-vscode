import { readFileSync } from "node:fs";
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

/** The most `workspace.fs.stat` calls one binary search runs at once. */
const STAT_BATCH_SIZE = 16;

/** @internal only used for testing */
export async function searchNodeModulesDefaultBinPath(
  binaryName: string,
  folders: string[],
  stat: (uri: Uri) => Thenable<unknown> = (uri) => workspace.fs.stat(uri),
): Promise<BinarySearchResult | undefined> {
  const candidates = folders.flatMap((folder) => {
    const basePath = path.join(folder, ".bin", binaryName);
    return process.platform === "win32" ? [basePath, `${basePath}.exe`] : [basePath];
  });

  for (let batchStart = 0; batchStart < candidates.length; batchStart += STAT_BATCH_SIZE) {
    const batch = candidates.slice(batchStart, batchStart + STAT_BATCH_SIZE);
    // oxlint-disable-next-line eslint/no-await-in-loop -- a batch must finish before the next one starts
    const exists = await Promise.all(
      batch.map(async (candidate) => {
        try {
          await stat(Uri.file(candidate));
          return true;
        } catch {
          return false;
        }
      }),
    );

    const firstExistingCandidateIndex = exists.findIndex(Boolean);
    if (firstExistingCandidateIndex !== -1) {
      return { path: batch[firstExistingCandidateIndex], loader: "native" };
    }
  }

  return undefined;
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
 */
export async function searchProjectNodeModulesBin(
  binaryName: string,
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
  const result2 = await searchNodeModulesDefaultBinPath(binaryName, packageJsonNodeModules);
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

  try {
    // `bin/vp` is a Node.js script, which avoids package manager shims in `node_modules/.bin`.
    const vpPath = replaceTargetFromMainToBin(
      require.resolve("vite-plus", { paths: folders }),
      "vp",
    );
    return { path: vpPath, loader: "node", args: [command] };
  } catch {}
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
