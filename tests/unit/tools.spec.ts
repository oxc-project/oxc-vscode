import { ok, strictEqual } from "assert";
import { commands, EventEmitter, LogLevel, type LogOutputChannel, workspace } from "vscode";
import { ConfigService } from "../../client/ConfigService.js";
import StatusBarItemHandler from "../../client/StatusBarItemHandler.js";
import FormatterTool from "../../client/tools/formatter.js";
import LinterTool from "../../client/tools/linter.js";

function createFakeOutputChannel(): { channel: LogOutputChannel; lines: string[] } {
  const lines: string[] = [];
  const logLevelEmitter = new EventEmitter<LogLevel>();
  const channel: LogOutputChannel = {
    name: "Oxc Test",
    logLevel: LogLevel.Info,
    onDidChangeLogLevel: logLevelEmitter.event,
    trace: (message) => lines.push(message),
    debug: (message) => lines.push(message),
    info: (message) => lines.push(message),
    warn: (message) => lines.push(message),
    error: (message) => lines.push(String(message)),
    append: (value) => lines.push(value),
    appendLine: (value) => lines.push(value),
    replace: () => {},
    clear: () => {
      lines.length = 0;
    },
    show: () => {},
    hide: () => {},
    dispose: () => {
      logLevelEmitter.dispose();
    },
  };
  return { channel, lines };
}

function getTooltipValue(handler: StatusBarItemHandler): string {
  const tooltip = (handler as unknown as { statusBarItem: { tooltip?: { value?: string } } })
    .statusBarItem.tooltip;
  return tooltip?.value ?? "";
}

function getStatusBarText(handler: StatusBarItemHandler): string {
  return (handler as unknown as { statusBarItem: { text: string } }).statusBarItem.text;
}

suite("LinterTool and FormatterTool in Restricted Mode", () => {
  test("reports Restricted Mode and keeps status bar disabled on config changes", async () => {
    const descriptor = Object.getOwnPropertyDescriptor(workspace, "isTrusted")!;
    const registerCommand = commands.registerCommand;
    Object.defineProperty(workspace, "isTrusted", { configurable: true, get: () => false });
    // The extension may already be active, depending on the test file order (differs on Windows),
    // and the tools register its commands again in their constructors, which would throw.
    commands.registerCommand = () => ({ dispose() {} });

    let configService: ConfigService | undefined;
    let statusBar: StatusBarItemHandler | undefined;
    let linter: LinterTool | undefined;
    let formatter: FormatterTool | undefined;
    try {
      configService = new ConfigService();
      statusBar = new StatusBarItemHandler("1.0.0");
      const lintOutput = createFakeOutputChannel();
      const fmtOutput = createFakeOutputChannel();
      linter = new LinterTool(lintOutput.channel, configService, statusBar);
      formatter = new FormatterTool(fmtOutput.channel, configService, statusBar);

      await linter.activate(undefined);
      await formatter.activate(undefined);

      strictEqual(getStatusBarText(statusBar), "$(circle-slash) oxc");
      ok(getTooltipValue(statusBar).includes("Restricted Mode blocks oxlint server startup."));
      ok(getTooltipValue(statusBar).includes("Restricted Mode blocks oxfmt server startup."));
      ok(
        lintOutput.lines.some((line) =>
          line.includes("Restricted Mode blocks oxlint server startup."),
        ),
      );
      ok(
        fmtOutput.lines.some((line) =>
          line.includes("Restricted Mode blocks oxfmt server startup."),
        ),
      );

      const allChanged = { affectsConfiguration: () => true };
      await linter.onConfigChange(allChanged);
      await formatter.onConfigChange(allChanged);

      strictEqual(getStatusBarText(statusBar), "$(circle-slash) oxc");
      ok(getTooltipValue(statusBar).includes("Restricted Mode blocks oxlint server startup."));
      ok(getTooltipValue(statusBar).includes("Restricted Mode blocks oxfmt server startup."));
    } finally {
      linter?.dispose();
      formatter?.dispose();
      statusBar?.dispose();
      configService?.dispose();
      commands.registerCommand = registerCommand;
      Object.defineProperty(workspace, "isTrusted", descriptor);
    }
  });
});
