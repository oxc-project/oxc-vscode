import { Func } from "mocha";
import {
  commands,
  Diagnostic,
  extensions,
  languages,
  Uri,
  window,
  workspace,
  WorkspaceEdit,
  WorkspaceFolder,
} from "vscode";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path = require("path");
import { clearWorkspacePackageJsonNodeModulesCache } from "../client/findBinary";

type OxlintConfigPlugins = string[];
type OxlintConfigCategories = Record<string, unknown>;
type OxlintConfigGlobals = Record<string, "readonly" | "writable" | "off">;
type OxlintConfigEnv = Record<string, boolean>;
type OxlintConfigIgnorePatterns = string[];
type OxlintRuleSeverity = "off" | "warn" | "error";
type OxlintConfigRules = Record<
  string,
  OxlintRuleSeverity | [OxlintRuleSeverity, Record<string, unknown>]
>;

export type OxlintConfigOverride = {
  files: string[];
  env?: OxlintConfigEnv;
  globals?: OxlintConfigGlobals;
  plugins?: OxlintConfigPlugins;
  categories?: OxlintConfigCategories;
  rules?: OxlintConfigRules;
};

export type OxlintConfig = {
  $schema?: string;
  env?: OxlintConfigEnv;
  globals?: OxlintConfigGlobals;
  plugins?: OxlintConfigPlugins;
  categories?: OxlintConfigCategories;
  rules?: OxlintConfigRules;
  overrides?: OxlintConfigOverride[];
  ignorePatterns?: OxlintConfigIgnorePatterns;
};

export const WORKSPACE_FOLDER: WorkspaceFolder = workspace.workspaceFolders![0];
export const WORKSPACE_SECOND_FOLDER: WorkspaceFolder | undefined = workspace.workspaceFolders![1];

export const WORKSPACE_DIR = WORKSPACE_FOLDER.uri;
export const WORKSPACE_SECOND_DIR = WORKSPACE_SECOND_FOLDER?.uri;

const rootOxlintConfigUri = Uri.joinPath(WORKSPACE_DIR, ".oxlintrc.json");

export function testSingleFolderMode(title: string, fn: Func) {
  if (process.env["SINGLE_FOLDER_WORKSPACE"] !== "true") {
    return;
  }

  test(`${title} (single folder workspace)`, fn);
}

export function testMultiFolderMode(title: string, fn: Func) {
  if (process.env["MULTI_FOLDER_WORKSPACE"] !== "true") {
    return;
  }

  test(`${title} (multi folder workspace)`, fn);
}

export async function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function activateExtension(full: boolean = true): Promise<void> {
  const ext = extensions.getExtension("oxc.oxc-vscode")!;
  if (!ext.isActive) {
    await ext.activate();
  }

  if (full) {
    await loadFixture("debugger");
    const fileUri = Uri.joinPath(fixturesWorkspaceUri(), "fixtures", "debugger.js");
    await window.showTextDocument(fileUri);
    // wait for initialized requests
    await sleep(250);
    await commands.executeCommand("workbench.action.closeActiveEditor");
  }
}

export async function createOxlintConfiguration(configuration: OxlintConfig): Promise<void> {
  const edit = new WorkspaceEdit();
  edit.createFile(rootOxlintConfigUri, {
    contents: Buffer.from(JSON.stringify(configuration)),
    overwrite: true,
  });
  await workspace.applyEdit(edit);
}

export async function deleteOxlintConfiguration(): Promise<void> {
  await workspace.fs.delete(rootOxlintConfigUri, { useTrash: false });
}

/** Installs a fake package into `<dir>/node_modules` and returns the path of its `binName` bin. */
export function installFakePackage(dir: string, name: string, binName: string): string {
  const pkgDir = path.join(dir, "node_modules", name);
  mkdirSync(path.join(pkgDir, "bin"), { recursive: true });
  writeFileSync(
    path.join(pkgDir, "package.json"),
    JSON.stringify({ name, main: "index.js", bin: { [binName]: `./bin/${binName}` } }),
  );
  writeFileSync(path.join(pkgDir, "index.js"), "");
  writeFileSync(path.join(pkgDir, "bin", binName), "");
  // `require.resolve` returns real paths, e.g. `/private/var` for `/var` on macOS.
  return realpathSync(path.join(pkgDir, "bin", binName));
}

export function installFakeVitePlus(dir: string): string {
  return installFakePackage(dir, "vite-plus", "vp");
}

/** Paths built from `Uri.fsPath`, e.g. of `workspace.findFiles`, have a lowercase drive letter on Windows. */
export function toFsPath(filePath: string): string {
  return Uri.file(filePath).fsPath;
}

export type TemporaryWorkspace = {
  /** The real path of the only workspace folder. */
  root: string;
  /** Creates a package.json in `dir`, which `workspace.findFiles` returns after the earlier ones. */
  createPackage(dir: string): void;
  findFilesCalls(): number;
  dispose(): void;
};

/**
 * Replaces the workspace folders with a new temporary directory outside the oxc project, where the
 * project's own `oxlint` and `oxfmt` are not resolvable.
 * Removing fixtures from the test workspace right after a test sometimes failed with EPERM on Windows,
 * probably because a file watcher still held them, which a temporary directory also avoids.
 */
export function stubTemporaryWorkspace(): TemporaryWorkspace {
  // Paths are compared with real paths, e.g. `/private/var` for `/var` on macOS.
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "test-workspace-")));
  const packageDirs: string[] = [];
  let findFilesCalls = 0;
  const foldersDescriptor = Object.getOwnPropertyDescriptor(workspace, "workspaceFolders")!;
  const findFilesDescriptor = Object.getOwnPropertyDescriptor(workspace, "findFiles")!;
  Object.defineProperty(workspace, "workspaceFolders", {
    configurable: true,
    get: () => [{ uri: Uri.file(root), name: path.basename(root), index: 0 }],
  });
  Object.defineProperty(workspace, "findFiles", {
    configurable: true,
    value: async () => {
      findFilesCalls += 1;
      return packageDirs.map((dir) => Uri.file(path.join(dir, "package.json")));
    },
  });
  clearWorkspacePackageJsonNodeModulesCache();

  return {
    root,
    createPackage(dir) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: path.basename(dir) }));
      packageDirs.push(dir);
    },
    findFilesCalls: () => findFilesCalls,
    dispose() {
      Object.defineProperty(workspace, "workspaceFolders", foldersDescriptor);
      Object.defineProperty(workspace, "findFiles", findFilesDescriptor);
      clearWorkspacePackageJsonNodeModulesCache();
      // On Windows, removing it right after a test can fail with EPERM, probably because another
      // process (e.g. a virus scanner) still has a file open.
      rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    },
  };
}

// in multi folder setup we want to load the fixtures into the second folder.
// the first folder should be already covered by the single folder setup.
export function fixturesWorkspaceUri(): Uri {
  if (process.env["MULTI_FOLDER_WORKSPACE"] === "true") {
    return WORKSPACE_SECOND_DIR!;
  }

  return WORKSPACE_DIR;
}

export async function loadFixture(
  fixture: string,
  workspaceDir: Uri = fixturesWorkspaceUri(),
): Promise<void> {
  const absolutePath = path.resolve(`${__dirname}/../fixtures/${fixture}`);
  // do not copy directly into the workspace folder. FileWatcher will detect them as a deletion and stop itself.
  await workspace.fs.copy(Uri.file(absolutePath), Uri.joinPath(workspaceDir, "fixtures"), {
    overwrite: true,
  });
}

export async function deleteFixtures(workspaceDir: Uri = fixturesWorkspaceUri()): Promise<void> {
  await commands.executeCommand("workbench.action.closeActiveEditor");
  const fixtureUri = Uri.joinPath(workspaceDir, "fixtures");
  await workspace.fs.delete(fixtureUri, { recursive: true, useTrash: false });
}

export async function getDiagnostics(
  file: string,
  workspaceDir: Uri = fixturesWorkspaceUri(),
  sleepDuration = 0,
): Promise<Diagnostic[]> {
  const diagnostics = await getDiagnosticsWithoutClose(file, workspaceDir, sleepDuration);
  await commands.executeCommand("workbench.action.closeActiveEditor");
  return diagnostics;
}

// Diagnostics arrive asynchronously after a file is opened (slower on Windows CI),
// so poll until there are some instead of reading them right away.
// Use `getDiagnostics` when the file may have no diagnostics.
export async function waitForDiagnostics(
  file: string,
  workspaceDir: Uri = fixturesWorkspaceUri(),
): Promise<Diagnostic[]> {
  const fileUri = Uri.joinPath(workspaceDir, "fixtures", file);
  let diagnostics = await getDiagnosticsWithoutClose(file, workspaceDir);
  const deadline = Date.now() + 5_000;
  while (diagnostics.length === 0 && Date.now() < deadline) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Polling for diagnostics is intentional.
    await sleep(100);
    diagnostics = languages.getDiagnostics(fileUri);
  }
  await commands.executeCommand("workbench.action.closeActiveEditor");
  return diagnostics;
}

export async function getDiagnosticsWithoutClose(
  file: string,
  workspaceDir: Uri = fixturesWorkspaceUri(),
  sleepDuration = 0,
): Promise<Diagnostic[]> {
  const fileUri = Uri.joinPath(workspaceDir, "fixtures", file);
  await window.showTextDocument(fileUri);
  await sleep(sleepDuration);
  const diagnostics = languages.getDiagnostics(fileUri);
  return diagnostics;
}

export async function writeToFixtureFile(
  file: string,
  content: string,
  workspaceDir: Uri = fixturesWorkspaceUri(),
): Promise<void> {
  const fileUri = Uri.joinPath(workspaceDir, "fixtures", file);
  await window.showTextDocument(fileUri);

  for (const char of content) {
    // oxlint-disable eslint/no-await-in-loop -- simulate key presses
    await commands.executeCommand("type", { text: char });
    await sleep(50);
    // oxlint-enable eslint/no-await-in-loop
  }
}

export async function waitForDiagnosticChange(): Promise<void> {
  return new Promise<void>((resolve) =>
    languages.onDidChangeDiagnostics(() => {
      resolve();
    }),
  );
}
