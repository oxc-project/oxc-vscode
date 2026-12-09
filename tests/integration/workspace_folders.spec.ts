import { strictEqual } from "assert";
import { commands, DiagnosticSeverity, languages, Uri, window, workspace } from "vscode";
import {
  activateExtension,
  getDiagnostics,
  loadFixture,
  sleep,
  testMultiFolderMode,
  WORKSPACE_DIR,
} from "../test-helpers";
import assert = require("assert");

suiteSetup(async () => {
  await activateExtension();
});

const FIXTURES_URI = Uri.joinPath(WORKSPACE_DIR, "..", "..", "fixtures");

suite("Workspace Folders", () => {
  testMultiFolderMode("shows diagnostics to newly adding folder", async () => {
    await loadFixture("debugger");
    const folderDiagnostics = await getDiagnostics("debugger.js");

    assert(typeof folderDiagnostics[0].code == "object");
    strictEqual(folderDiagnostics[0].code.target.authority, "oxc.rs");
    strictEqual(folderDiagnostics[0].severity, DiagnosticSeverity.Warning);

    workspace.updateWorkspaceFolders(workspace.workspaceFolders?.length ?? 0, 0, {
      name: "fixtures",
      uri: FIXTURES_URI,
    });

    await sleep(500);
    // The diagnostics of the new folder arrive asynchronously after the file is opened,
    // so poll for them instead of reading them right away (too early on Windows CI).
    const thirdFileUri = Uri.joinPath(FIXTURES_URI, "debugger", "debugger.js");
    await window.showTextDocument(thirdFileUri);
    let thirdWorkspaceDiagnostics = languages.getDiagnostics(thirdFileUri);
    const startedAt = Date.now();
    while (thirdWorkspaceDiagnostics.length === 0 && Date.now() - startedAt < 5_000) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Polling for diagnostics is intentional.
      await sleep(100);
      thirdWorkspaceDiagnostics = languages.getDiagnostics(thirdFileUri);
    }
    await commands.executeCommand("workbench.action.closeActiveEditor");

    assert(typeof thirdWorkspaceDiagnostics[0].code == "object");
    strictEqual(thirdWorkspaceDiagnostics[0].code.target.authority, "oxc.rs");
    strictEqual(thirdWorkspaceDiagnostics[0].severity, DiagnosticSeverity.Warning);

    // remove the workspace folder
    workspace.updateWorkspaceFolders(workspace.workspaceFolders?.length ?? 0, 1);
  });
});
