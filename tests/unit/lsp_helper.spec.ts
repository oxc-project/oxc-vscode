import { strictEqual } from "assert";
import { runExecutable } from "../../client/tools/lsp_helper";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { WORKSPACE_FOLDER } from "../test-helpers.js";

suite("runExecutable", () => {
  const originalPlatform = process.platform;
  const originalEnv = process.env;

  teardown(() => {
    Object.defineProperty(process, "platform", { value: originalPlatform });
    process.env = originalEnv;
  });

  test("should create Node.js executable for .js files", async () => {
    const result = await runExecutable({
      path: "/path/to/server.js",
      loader: "node",
    });

    strictEqual(result.command, "node");
    strictEqual(result.args?.[0], "/path/to/server.js");
    strictEqual(result.args?.[1], "--lsp");
  });

  test("should create Node.js executable for .cjs files", async () => {
    const result = await runExecutable({
      path: "/path/to/server.cjs",
      loader: "node",
    });

    strictEqual(result.command, "node");
    strictEqual(result.args?.[0], "/path/to/server.cjs");
    strictEqual(result.args?.[1], "--lsp");
  });

  test("should create Node.js executable for .mjs files", async () => {
    const result = await runExecutable({
      path: "/path/to/server.mjs",
      loader: "node",
    });

    strictEqual(result.command, "node");
    strictEqual(result.args?.[0], "/path/to/server.mjs");
    strictEqual(result.args?.[1], "--lsp");
  });

  test("should create binary executable for non-Node files", async () => {
    const result = await runExecutable({
      path: "/path/to/oxc-language-server",
      loader: "native",
    });

    let expectedCommand = "/path/to/oxc-language-server";
    if (process.platform === "win32") {
      expectedCommand = `"${expectedCommand}"`;
    }

    strictEqual(result.command, expectedCommand);
    strictEqual(result.args?.[0], "--lsp");
    strictEqual(result.options?.shell, process.platform === "win32");
  });

  test("should use shell on Windows for binary executables", async () => {
    Object.defineProperty(process, "platform", { value: "win32" });

    const result = await runExecutable({
      path: "C:\\Path With Spaces\\oxc-language-server",
      loader: "native",
    });

    strictEqual(result.options?.shell, true);
  });

  test("should prepend nodePath to PATH", async () => {
    Object.defineProperty(process, "platform", { value: "linux" });
    process.env.PATH = "/usr/bin:/bin";

    const result = await runExecutable(
      {
        path: "/path/to/server.js",
        loader: "node",
      },
      false,
      "/custom/node/bin/node",
    );

    strictEqual(result.command, "/custom/node/bin/node");
    strictEqual(result.options?.env?.PATH?.includes(`/custom/node/bin${path.delimiter}`), true);
  });

  test("should set path in quotes on Windows for binary executables", async () => {
    Object.defineProperty(process, "platform", { value: "win32" });

    const result = await runExecutable({
      path: "C:\\Path With Spaces\\oxc-language-server",
      loader: "native",
    });

    strictEqual(result.command, '"C:\\Path With Spaces\\oxc-language-server"');
  });

  test("should use the provided node path for Node.js executables", async () => {
    const result = await runExecutable(
      {
        path: "/path/to/server.js",
        loader: "node",
      },
      false,
      "/custom/node/bin/node",
    );

    strictEqual(result.command, "/custom/node/bin/node");
    strictEqual(result.args?.[0], "/path/to/server.js");
    strictEqual(result.args?.[1], "--lsp");
  });

  test("should resolve relative setting paths against the first workspace folder", async () => {
    const result = await runExecutable(
      {
        path: "/path/to/packages/app/node_modules/vite-plus/bin/vp",
        loader: "node",
        args: ["lint"],
        cwd: "/path/to/packages/app",
      },
      false,
      "./tools/node",
      "./tools/tsgolint",
    );

    const firstFolder = WORKSPACE_FOLDER.uri.fsPath;
    strictEqual(result.command, path.join(firstFolder, "tools", "node"));
    strictEqual(
      result.options?.env?.OXLINT_TSGOLINT_PATH,
      path.join(firstFolder, "tools", "tsgolint"),
    );
  });

  test("should not change PATH for a relative node path", async () => {
    const binary = { path: "/path/to/server.js", loader: "node" } as const;

    const withoutNodePath = await runExecutable(binary);
    const withRelativeNodePath = await runExecutable(binary, false, "./tools/node");

    strictEqual(withRelativeNodePath.options?.env?.PATH, withoutNodePath.options?.env?.PATH);
  });

  test("should look up a bare node name on PATH", async () => {
    const result = await runExecutable(
      { path: "/path/to/server.js", loader: "node" },
      false,
      "node24",
    );

    strictEqual(result.command, "node24");
  });

  test("should use 'execPath' with ELECTRON_RUN_AS_NODE", async () => {
    const result = await runExecutable(
      {
        path: "/path/to/server.js",
        loader: "node",
      },
      true,
    );

    strictEqual(result.command, process.execPath);
    strictEqual(result.options?.env?.ELECTRON_RUN_AS_NODE, "1");
  });

  test("should not set ELECTRON_RUN_AS_NODE server env", async () => {
    const result = await runExecutable(
      {
        path: "/path/to/server.js",
        loader: "node",
      },
      false,
    );
    strictEqual(result.options?.env?.ELECTRON_RUN_AS_NODE, undefined);
  });

  test("should pass the Vite+ command before --lsp", async () => {
    const result = await runExecutable({
      path: "/path/to/node_modules/vite-plus/bin/vp",
      loader: "node",
      args: ["fmt"],
    });

    strictEqual(result.command, "node");
    strictEqual(result.args?.[0], "/path/to/node_modules/vite-plus/bin/vp");
    strictEqual(result.args?.[1], "fmt");
    strictEqual(result.args?.[2], "--lsp");
  });

  test("should pass the working directory when provided", async () => {
    const result = await runExecutable({
      path: "/path/to/packages/app/node_modules/vite-plus/bin/vp",
      loader: "node",
      args: ["lint"],
      cwd: "/path/to/packages/app",
    });

    strictEqual(result.options?.cwd, "/path/to/packages/app");
  });

  test("should pass the working directory for binary executables when provided", async () => {
    const result = await runExecutable({
      path: "/path/to/packages/app/oxc-language-server",
      loader: "native",
      cwd: "/path/to/packages/app",
    });

    strictEqual(result.options?.cwd, "/path/to/packages/app");
  });

  test("should leave the working directory unset by default", async () => {
    const nodeResult = await runExecutable({
      path: "/path/to/server.js",
      loader: "node",
    });
    const nativeResult = await runExecutable({
      path: "/path/to/oxc-language-server",
      loader: "native",
    });

    strictEqual(nodeResult.options?.cwd, undefined);
    strictEqual(nativeResult.options?.cwd, undefined);
  });

  test("should set yarn PnP loader path when provided", async () => {
    const result = await runExecutable({
      path: "/path/to/server.js",
      loader: "node",
      yarnPnpLoaderPath: "/path/to/.pnp.cjs",
    });
    strictEqual(result.args?.includes("--require"), true);
    strictEqual(result.args?.includes("/path/to/.pnp.cjs"), true, JSON.stringify(result.args));
    strictEqual(result.args?.includes("--loader"), true);
    const expectedEsmLoaderPath = pathToFileURL(
      `${path.sep}path${path.sep}to${path.sep}.pnp.loader.mjs`,
    ).href;
    strictEqual(result.args?.includes(expectedEsmLoaderPath), true, JSON.stringify(result.args));
  });
});
