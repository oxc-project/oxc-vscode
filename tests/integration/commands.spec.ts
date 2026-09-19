import { deepStrictEqual, notEqual, strictEqual } from "assert";
import { commands, Uri, window, workspace, WorkspaceEdit } from "vscode";
import { ConfigService } from "../../client/ConfigService";
import {
  activateExtension,
  deleteFixtures,
  sleep,
  testSingleFolderMode,
  WORKSPACE_DIR,
} from "../test-helpers";

const fileUri = Uri.joinPath(WORKSPACE_DIR, "debugger.js");

suiteSetup(async () => {
  await activateExtension();
});

teardown(async () => {
  const edit = new WorkspaceEdit();
  edit.deleteFile(fileUri, {
    ignoreIfNotExists: true,
  });
  await workspace.applyEdit(edit);
  await deleteFixtures();
});

suite("commands", () => {
  testSingleFolderMode("listed commands", async () => {
    const oxcCommands = (await commands.getCommands(true)).filter((x) => x.startsWith("oxc."));

    const expectedCommands = [
      "oxc.showOutputChannel",
      "oxc.showOutputChannelFormatter",
      "oxc.copyDebugInfo",
    ];

    if (process.env.SKIP_LINTER_TEST !== "true") {
      expectedCommands.push(
        "oxc.restartServer",
        "oxc.toggleEnable",
        "oxc.applyAllFixesFile",
        "oxc.fixAll",
      );
    }

    if (
      process.env.SKIP_FORMATTER_TEST !== "true" &&
      !process.env.SERVER_PATH_DEV_OXFMT?.includes("oxc_language_server")
    ) {
      expectedCommands.push("oxc.restartServerFormatter", "oxc.toggleEnableFormatter");
    }

    deepStrictEqual(expectedCommands, oxcCommands);
  });

  testSingleFolderMode("oxc.showOutputChannel", async () => {
    await commands.executeCommand("oxc.showOutputChannel");
    await sleep(250);

    notEqual(window.activeTextEditor, undefined);
    const { uri } = window.activeTextEditor!.document;
    strictEqual(uri.toString(), "output:oxc.oxc-vscode.Oxc%20%28Lint%29.log");

    await commands.executeCommand("workbench.action.closeActiveEditor");
  });

  testSingleFolderMode("oxc.showOutputChannelFormatter", async () => {
    await commands.executeCommand("oxc.showOutputChannelFormatter");
    await sleep(250);

    notEqual(window.activeTextEditor, undefined);
    const { uri } = window.activeTextEditor!.document;
    strictEqual(uri.toString(), "output:oxc.oxc-vscode.Oxc%20%28Fmt%29.log");

    await commands.executeCommand("workbench.action.closeActiveEditor");
  });

  testSingleFolderMode("oxc.toggleEnable", async () => {
    if (process.env.SKIP_LINTER_TEST === "true") {
      return;
    }
    const service = new ConfigService();
    strictEqual(service.vsCodeConfig.isEnabled("oxlint"), true);

    await commands.executeCommand("oxc.toggleEnable");
    await sleep(500);

    strictEqual(service.vsCodeConfig.isEnabled("oxlint"), false);

    // enable it for other tests
    await commands.executeCommand("oxc.toggleEnable");
    await sleep(500);
    service.dispose();
  });

  testSingleFolderMode("oxc.toggleEnableFormatter", async () => {
    if (process.env.SKIP_FORMATTER_TEST === "true") {
      return;
    }
    const service = new ConfigService();
    strictEqual(service.vsCodeConfig.isEnabled("oxfmt"), true);

    await commands.executeCommand("oxc.toggleEnableFormatter");
    await sleep(500);

    strictEqual(service.vsCodeConfig.isEnabled("oxfmt"), false);

    // restore it for other tests
    await commands.executeCommand("oxc.toggleEnableFormatter");
    await sleep(500);
    service.dispose();
  });

  test("oxc.fixAll", async () => {
    // Skip tests if linter tests are disabled
    if (process.env.SKIP_LINTER_TEST === "true") {
      return;
    }
    const edit = new WorkspaceEdit();
    edit.createFile(fileUri, {
      // `no-unused-labels` has a safe fix, which `oxc.fixAll` applies by default.
      // The emoji checks the offsets after a multi-byte character.
      contents: Buffer.from("/* 😊 */label: for (;;) { break; }"),
      overwrite: true,
    });

    await workspace.applyEdit(edit);
    await window.showTextDocument(fileUri);
    await commands.executeCommand("oxc.fixAll", {
      uri: fileUri.toString(),
    });
    await workspace.saveAll();

    const content = await workspace.fs.readFile(fileUri);

    strictEqual(content.toString(), "/* 😊 */for (;;) { break; }");
  });
});
