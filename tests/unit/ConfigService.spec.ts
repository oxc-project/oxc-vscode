import { deepStrictEqual, notStrictEqual, strictEqual } from "assert";
import { workspace } from "vscode";
import { ConfigService } from "../../client/ConfigService.js";
import {
  installFakePackage,
  installFakeVitePlus,
  stubTemporaryWorkspace,
  TemporaryWorkspace,
  toFsPath,
  WORKSPACE_FOLDER,
} from "../test-helpers.js";
import { mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve, sep } from "node:path";

const conf = workspace.getConfiguration("oxc");
const ENV_VARIABLE = "OXC_TEST_SETTINGS_BINARY";

suite("ConfigService", () => {
  setup(async () => {
    const keys = ["path.server", "path.oxlint", "path.oxfmt", "path.tsgolint"];

    await Promise.all(keys.map((key) => conf.update(key, undefined)));
  });

  teardown(async () => {
    const keys = ["path.server", "path.oxlint", "path.oxfmt", "path.tsgolint"];

    await Promise.all(keys.map((key) => conf.update(key, undefined)));
    delete process.env[ENV_VARIABLE];
  });

  const getWorkspaceFolderPlatformSafe = (folder = WORKSPACE_FOLDER) => {
    return folder.uri.fsPath;
  };

  const createWorkspaceFolderFileUri = async (relativePath: string, folder = WORKSPACE_FOLDER) => {
    const workspace_path = getWorkspaceFolderPlatformSafe(folder);
    const path =
      process.platform === "win32"
        ? `${workspace_path}\\${relativePath}`
        : `${workspace_path}/${relativePath}`;

    await workspace.fs.writeFile(folder.uri.with({ path }), new Uint8Array());
  };

  const deleteWorkspaceFolderFileUri = async (relativePath: string, folder = WORKSPACE_FOLDER) => {
    const workspace_path = getWorkspaceFolderPlatformSafe(folder);
    const path =
      process.platform === "win32"
        ? `${workspace_path}\\${relativePath}`
        : `${workspace_path}/${relativePath}`;

    await workspace.fs.delete(folder.uri.with({ path }));
  };

  suite("getOxfmtServerBinPath", () => {
    test("falls back to node resolving when server path is not set", async () => {
      const service = new ConfigService();
      const cwd = process.env.VSCODE_CWD!.replace(`${sep}editors${sep}vscode`, "");
      let oxfmtPath = (await service.getOxfmtServerBinPath())!;
      // on windows, uppercase the driver letter for consistent path comparison
      if (process.platform === "win32") {
        oxfmtPath.path = oxfmtPath.path[0].toUpperCase() + oxfmtPath.path.slice(1);
      }

      // it targets the oxc project's oxlint/bin/oxlint path
      strictEqual(oxfmtPath.loader, "node");
      strictEqual(
        oxfmtPath.path.startsWith(cwd),
        true,
        `path should start with cwd, cwd: ${cwd}, actual: ${oxfmtPath.path}`,
      );
      strictEqual(
        oxfmtPath.path.endsWith(`oxfmt${sep}bin${sep}oxfmt`),
        true,
        "path should end with oxfmt/bin/oxfmt",
      );
    });

    test("resolves relative server path with workspace folder", async () => {
      const service = new ConfigService();
      const workspace_path = getWorkspaceFolderPlatformSafe();

      await createWorkspaceFolderFileUri("absolute/oxfmt");
      await createWorkspaceFolderFileUri("relative/oxfmt");

      await conf.update("path.oxfmt", `${workspace_path}/absolute/oxfmt`);
      const absoluteServer = await service.getOxfmtServerBinPath();

      strictEqual(absoluteServer?.loader, "native");
      // the configured path is normalized, which turns the separators into platform ones
      strictEqual(absoluteServer?.path, `${workspace_path}${sep}absolute${sep}oxfmt`);

      await conf.update("path.oxfmt", "./relative/oxfmt");
      const relativeServer = await service.getOxfmtServerBinPath();

      strictEqual(relativeServer?.loader, "native");
      strictEqual(relativeServer?.path, `${workspace_path}${sep}relative${sep}oxfmt`);

      await deleteWorkspaceFolderFileUri("absolute/oxfmt");
      await deleteWorkspaceFolderFileUri("relative/oxfmt");
    });

    test("resolves server path outside of the workspace folder", async () => {
      const workspace_path = getWorkspaceFolderPlatformSafe();
      await createWorkspaceFolderFileUri("../outside/oxfmt");
      const service = new ConfigService();
      await conf.update("path.oxfmt", "../outside/oxfmt");
      const outsideServerPath = await service.getOxfmtServerBinPath();

      strictEqual(outsideServerPath?.loader, "native");
      strictEqual(outsideServerPath?.path, resolve(workspace_path, "../outside/oxfmt"));
      await deleteWorkspaceFolderFileUri("../outside/oxfmt");
    });

    test("resolves server path with an environment variable", async () => {
      const workspace_path = getWorkspaceFolderPlatformSafe();
      await createWorkspaceFolderFileUri("variable/oxfmt");
      const service = new ConfigService();
      process.env[ENV_VARIABLE] = workspace_path;
      await conf.update("path.oxfmt", `\${env:${ENV_VARIABLE}}/variable/oxfmt`);
      service.vsCodeConfig.refresh();
      const variableServer = await service.getOxfmtServerBinPath();

      strictEqual(variableServer?.loader, "native");
      strictEqual(variableServer?.path, `${workspace_path}${sep}variable${sep}oxfmt`);
      await deleteWorkspaceFolderFileUri("variable/oxfmt");
    });

    test("resolves server path with an optional variable prefix", async () => {
      const workspace_path = getWorkspaceFolderPlatformSafe();
      await createWorkspaceFolderFileUri("optional/oxfmt");
      await createWorkspaceFolderFileUri("package/optional/oxfmt");
      const service = new ConfigService();
      await conf.update("path.oxfmt", `./\${env:${ENV_VARIABLE}}optional/oxfmt`);
      service.vsCodeConfig.refresh();
      const unsetServer = await service.getOxfmtServerBinPath();

      strictEqual(unsetServer?.path, `${workspace_path}${sep}optional${sep}oxfmt`);

      process.env[ENV_VARIABLE] = "package/";
      service.vsCodeConfig.refresh();
      const packageServer = await service.getOxfmtServerBinPath();

      strictEqual(packageServer?.path, `${workspace_path}${sep}package${sep}optional${sep}oxfmt`);
      await deleteWorkspaceFolderFileUri("optional/oxfmt");
      await deleteWorkspaceFolderFileUri("package/optional/oxfmt");
    });

    test("falls back to the default search when the server path is empty after substitution", async () => {
      const service = new ConfigService();
      const defaultServer = await service.getOxfmtServerBinPath();

      notStrictEqual(defaultServer, undefined);

      await conf.update("path.oxfmt", `\${env:${ENV_VARIABLE}}`);
      service.vsCodeConfig.refresh();
      deepStrictEqual(await service.getOxfmtServerBinPath(), defaultServer);

      process.env[ENV_VARIABLE] = "";
      service.vsCodeConfig.refresh();
      deepStrictEqual(await service.getOxfmtServerBinPath(), defaultServer);
    });

    test("returns backslashes path on Windows", async () => {
      if (process.platform !== "win32") {
        return;
      }
      await createWorkspaceFolderFileUri("./relative/oxfmt");
      const service = new ConfigService();
      await conf.update("path.oxfmt", "./relative/oxfmt");
      const relativeServer = await service.getOxfmtServerBinPath();
      const workspace_path = getWorkspaceFolderPlatformSafe();

      strictEqual(
        workspace_path[1],
        ":",
        "The test workspace folder must be an absolute path with a drive letter on Windows",
      );
      strictEqual(relativeServer?.path, `${workspace_path}\\relative\\oxfmt`);
      await deleteWorkspaceFolderFileUri("./relative/oxfmt");
    });
  });

  suite("getOxlintServerBinPath", () => {
    test("falls back to node resolving when server path is not set", async () => {
      const service = new ConfigService();
      const cwd = process.env.VSCODE_CWD!.replace(`${sep}editors${sep}vscode`, "");
      let oxlintPath = (await service.getOxlintServerBinPath())!;
      // on windows, uppercase the driver letter for consistent path comparison
      if (process.platform === "win32") {
        oxlintPath.path = oxlintPath.path[0].toUpperCase() + oxlintPath.path.slice(1);
      }
      // it targets the oxc project's oxlint/bin/oxlint path
      strictEqual(oxlintPath.loader, "node");
      strictEqual(
        oxlintPath.path.startsWith(cwd),
        true,
        `path should start with cwd, cwd: ${cwd}, actual: ${oxlintPath.path}`,
      );
      strictEqual(
        oxlintPath.path.endsWith(`oxlint${sep}bin${sep}oxlint`),
        true,
        "path should end with oxlint/bin/oxlint",
      );
    });

    test("resolves relative server path with workspace folder", async () => {
      const service = new ConfigService();
      const workspace_path = getWorkspaceFolderPlatformSafe();

      await createWorkspaceFolderFileUri("absolute/oxlint");
      await createWorkspaceFolderFileUri("relative/oxlint");

      await conf.update("path.oxlint", `${workspace_path}/absolute/oxlint`);
      const absoluteServer = await service.getOxlintServerBinPath();

      strictEqual(absoluteServer?.loader, "native");
      // the configured path is normalized, which turns the separators into platform ones
      strictEqual(absoluteServer?.path, `${workspace_path}${sep}absolute${sep}oxlint`);

      await conf.update("path.oxlint", "./relative/oxlint");
      const relativeServer = await service.getOxlintServerBinPath();

      strictEqual(relativeServer?.loader, "native");
      strictEqual(relativeServer?.path, `${workspace_path}${sep}relative${sep}oxlint`);

      await deleteWorkspaceFolderFileUri("absolute/oxlint");
      await deleteWorkspaceFolderFileUri("relative/oxlint");
    });

    test("resolves server path outside of the workspace folder", async () => {
      const workspace_path = getWorkspaceFolderPlatformSafe();
      await createWorkspaceFolderFileUri("../outside/oxlint");
      const service = new ConfigService();
      await conf.update("path.oxlint", "../outside/oxlint");
      const outsideServerPath = await service.getOxlintServerBinPath();

      strictEqual(outsideServerPath?.loader, "native");
      strictEqual(outsideServerPath?.path, resolve(workspace_path, "../outside/oxlint"));
      await deleteWorkspaceFolderFileUri("../outside/oxlint");
    });

    test("resolves server path with an environment variable", async () => {
      const workspace_path = getWorkspaceFolderPlatformSafe();
      await createWorkspaceFolderFileUri("variable/oxlint");
      const service = new ConfigService();
      process.env[ENV_VARIABLE] = workspace_path;
      await conf.update("path.oxlint", `\${env:${ENV_VARIABLE}}/variable/oxlint`);
      service.vsCodeConfig.refresh();
      const variableServer = await service.getOxlintServerBinPath();

      strictEqual(variableServer?.loader, "native");
      strictEqual(variableServer?.path, `${workspace_path}${sep}variable${sep}oxlint`);
      await deleteWorkspaceFolderFileUri("variable/oxlint");
    });

    test("resolves server path with an optional variable prefix", async () => {
      const workspace_path = getWorkspaceFolderPlatformSafe();
      await createWorkspaceFolderFileUri("optional/oxlint");
      await createWorkspaceFolderFileUri("package/optional/oxlint");
      const service = new ConfigService();
      await conf.update("path.oxlint", `./\${env:${ENV_VARIABLE}}optional/oxlint`);
      service.vsCodeConfig.refresh();
      const unsetServer = await service.getOxlintServerBinPath();

      strictEqual(unsetServer?.path, `${workspace_path}${sep}optional${sep}oxlint`);

      process.env[ENV_VARIABLE] = "package/";
      service.vsCodeConfig.refresh();
      const packageServer = await service.getOxlintServerBinPath();

      strictEqual(packageServer?.path, `${workspace_path}${sep}package${sep}optional${sep}oxlint`);
      await deleteWorkspaceFolderFileUri("optional/oxlint");
      await deleteWorkspaceFolderFileUri("package/optional/oxlint");
    });

    test("falls back to the default search when the server path is empty after substitution", async () => {
      const service = new ConfigService();
      const defaultServer = await service.getOxlintServerBinPath();

      notStrictEqual(defaultServer, undefined);

      await conf.update("path.oxlint", `\${env:${ENV_VARIABLE}}`);
      service.vsCodeConfig.refresh();
      deepStrictEqual(await service.getOxlintServerBinPath(), defaultServer);

      process.env[ENV_VARIABLE] = "";
      service.vsCodeConfig.refresh();
      deepStrictEqual(await service.getOxlintServerBinPath(), defaultServer);
    });

    test("returns backslashes path on Windows", async () => {
      if (process.platform !== "win32") {
        return;
      }

      await createWorkspaceFolderFileUri("./relative/oxlint");
      const service = new ConfigService();
      await conf.update("path.oxlint", "./relative/oxlint");
      const relativeServer = await service.getOxlintServerBinPath();
      const workspace_path = getWorkspaceFolderPlatformSafe();

      strictEqual(
        workspace_path[1],
        ":",
        "The test workspace folder must be an absolute path with a drive letter on Windows",
      );
      strictEqual(relativeServer?.path, `${workspace_path}\\relative\\oxlint`);

      await deleteWorkspaceFolderFileUri("./relative/oxlint");
    });
  });

  suite("nested vite-plus", () => {
    let tmp: TemporaryWorkspace;
    let packageDir: string;

    setup(function () {
      tmp = stubTemporaryWorkspace();
      packageDir = join(tmp.root, "packages", "app");
      tmp.createPackage(packageDir);
      // e.g. these packages in `~/node_modules` or `NODE_PATH` would be found before the nested `vite-plus`.
      const resolvable = ["vite-plus", "oxlint", "oxfmt"].some((name) => {
        try {
          require.resolve(name, { paths: [tmp.root] });
          return true;
        } catch {
          return false;
        }
      });
      if (resolvable) {
        this.skip();
      }
    });

    teardown(() => {
      tmp.dispose();
    });

    test("uses a nested vite-plus when no standalone tools are found", async () => {
      const vpPath = installFakeVitePlus(packageDir);
      const service = new ConfigService();

      try {
        const oxlintPath = await service.getOxlintServerBinPath();
        const oxfmtPath = await service.getOxfmtServerBinPath();

        strictEqual(oxlintPath?.path, toFsPath(vpPath));
        deepStrictEqual(oxlintPath?.args, ["lint"]);
        strictEqual(oxlintPath?.cwd, toFsPath(packageDir));
        strictEqual(oxfmtPath?.path, toFsPath(vpPath));
        deepStrictEqual(oxfmtPath?.args, ["fmt"]);
        strictEqual(oxfmtPath?.cwd, toFsPath(packageDir));
      } finally {
        service.dispose();
      }
    });

    test("prefers a nested vite-plus over the standalone tools next to it", async () => {
      // npm probably links these next to `vite-plus`, which depends on them.
      const vpPath = installFakeVitePlus(packageDir);
      const binDir = join(packageDir, "node_modules", ".bin");
      mkdirSync(binDir, { recursive: true });
      writeFileSync(join(binDir, "oxlint"), "");
      writeFileSync(join(binDir, "oxfmt"), "");
      const service = new ConfigService();

      try {
        const oxlintPath = await service.getOxlintServerBinPath();
        const oxfmtPath = await service.getOxfmtServerBinPath();

        strictEqual(oxlintPath?.path, toFsPath(vpPath));
        deepStrictEqual(oxlintPath?.args, ["lint"]);
        strictEqual(oxfmtPath?.path, toFsPath(vpPath));
        deepStrictEqual(oxfmtPath?.args, ["fmt"]);
      } finally {
        service.dispose();
      }
    });

    test("prefers a nested vite-plus over the tools on PATH", async () => {
      const vpPath = installFakeVitePlus(packageDir);
      const pathDir = join(tmp.root, "path-bin");
      mkdirSync(pathDir, { recursive: true });
      writeFileSync(join(pathDir, "oxlint"), "");
      writeFileSync(join(pathDir, "oxfmt"), "");
      const originalPath = process.env.PATH;
      process.env.PATH = [pathDir, originalPath].filter(Boolean).join(delimiter);
      const service = new ConfigService();

      try {
        const oxlintPath = await service.getOxlintServerBinPath();
        const oxfmtPath = await service.getOxfmtServerBinPath();

        strictEqual(oxlintPath?.path, toFsPath(vpPath));
        deepStrictEqual(oxlintPath?.args, ["lint"]);
        strictEqual(oxfmtPath?.path, toFsPath(vpPath));
        deepStrictEqual(oxfmtPath?.args, ["fmt"]);
      } finally {
        service.dispose();
        if (originalPath === undefined) {
          delete process.env.PATH;
        } else {
          process.env.PATH = originalPath;
        }
      }
    });

    test("prefers the standalone tools of another subfolder over a nested vite-plus", async () => {
      installFakeVitePlus(packageDir);
      const otherPackageDir = join(tmp.root, "apps", "web");
      tmp.createPackage(otherPackageDir);
      const binDir = join(otherPackageDir, "node_modules", ".bin");
      mkdirSync(binDir, { recursive: true });
      writeFileSync(join(binDir, "oxlint"), "");
      writeFileSync(join(binDir, "oxfmt"), "");
      const service = new ConfigService();

      try {
        const oxlintPath = await service.getOxlintServerBinPath();
        const oxfmtPath = await service.getOxfmtServerBinPath();

        strictEqual(oxlintPath?.path, toFsPath(join(binDir, "oxlint")));
        strictEqual(oxlintPath?.args, undefined);
        strictEqual(oxfmtPath?.path, toFsPath(join(binDir, "oxfmt")));
        strictEqual(oxfmtPath?.args, undefined);
      } finally {
        service.dispose();
      }
    });

    test("prefers the standalone tools resolved from the workspace folder over a nested vite-plus", async () => {
      installFakeVitePlus(packageDir);
      // Without `node_modules/.bin`, only `require.resolve` finds them, as when hoisted above the workspace folder.
      const oxlintPath = installFakePackage(tmp.root, "oxlint", "oxlint");
      const oxfmtPath = installFakePackage(tmp.root, "oxfmt", "oxfmt");
      const service = new ConfigService();

      try {
        const oxlint = await service.getOxlintServerBinPath();
        const oxfmt = await service.getOxfmtServerBinPath();

        strictEqual(oxlint?.path, toFsPath(oxlintPath));
        strictEqual(oxlint?.args, undefined);
        strictEqual(oxfmt?.path, toFsPath(oxfmtPath));
        strictEqual(oxfmt?.args, undefined);
      } finally {
        service.dispose();
      }
    });

    test("prefers the workspace folder's standalone tools over a nested vite-plus", async () => {
      installFakeVitePlus(packageDir);
      const binDir = join(tmp.root, "node_modules", ".bin");
      mkdirSync(binDir, { recursive: true });
      writeFileSync(join(binDir, "oxlint"), "");
      writeFileSync(join(binDir, "oxfmt"), "");
      const service = new ConfigService();

      try {
        const oxlintPath = await service.getOxlintServerBinPath();
        const oxfmtPath = await service.getOxfmtServerBinPath();

        strictEqual(oxlintPath?.path, toFsPath(join(binDir, "oxlint")));
        strictEqual(oxlintPath?.args, undefined);
        strictEqual(oxfmtPath?.path, toFsPath(join(binDir, "oxfmt")));
        strictEqual(oxfmtPath?.args, undefined);
      } finally {
        service.dispose();
      }
    });
  });

  suite("untrusted workspace", () => {
    test("returns undefined for both server binaries when untrusted", async () => {
      const service = new ConfigService();
      const descriptor = Object.getOwnPropertyDescriptor(workspace, "isTrusted")!;
      Object.defineProperty(workspace, "isTrusted", { configurable: true, get: () => false });

      try {
        strictEqual(await service.getOxlintServerBinPath(), undefined);
        strictEqual(await service.getOxfmtServerBinPath(), undefined);
      } finally {
        Object.defineProperty(workspace, "isTrusted", descriptor);
        service.dispose();
      }
    });
  });
});
