import { promises as fsPromises } from "node:fs";

import {
  CodeActionKind,
  CodeActionTriggerKind,
  commands,
  ConfigurationChangeEvent,
  Diagnostic,
  LogOutputChannel,
  Position,
  Range,
  Uri,
  window,
  workspace,
} from "vscode";
import type { CodeActionContext, TextDocument } from "vscode";

import {
  ConfigurationParams,
  DocumentDiagnosticRequest,
  ExecuteCommandRequest,
  ShowMessageNotification,
  uinteger,
  vsdiag,
} from "vscode-languageclient";

import {
  Executable,
  LanguageClient,
  LanguageClientOptions,
  ServerOptions,
} from "vscode-languageclient/node";

import { OxcCommands } from "../commands";
import { ConfigService } from "../ConfigService";
import StatusBarItemHandler from "../StatusBarItemHandler";
import { VSCodeConfig } from "../VSCodeConfig";
import { createTraceOutputChannel, onClientNotification, runExecutable } from "./lsp_helper";
import ToolInterface from "./ToolInterface";
import type { BinarySearchResult } from "../findBinary";

const languageClientName = "oxc";

const enum LspCommands {
  FixAll = "oxc.fixAll",
}

const oxlintConfigDefaultFilePattern = `**/{.oxlintrc.json,.oxlintrc.jsonc,oxlint.config.ts,oxlint.config.mts}`;

const oxlintSourceCodeActionKinds = [
  CodeActionKind.SourceFixAll.append("oxc"),
  CodeActionKind.Source.append("fixAllDangerous.oxc"),
];
const oxlintCodeActionKinds = [CodeActionKind.QuickFix, ...oxlintSourceCodeActionKinds];

type CodeActionsOnSaveSetting = boolean | "always" | "explicit" | "never";
type CodeActionsOnSave = Record<string, CodeActionsOnSaveSetting | undefined>;
type CodeActionsOnSaveConfiguration = CodeActionsOnSave | string[];

function isEnabledCodeActionsOnSaveSetting(setting: CodeActionsOnSaveSetting | undefined): boolean {
  // VS Code accepts legacy boolean values and current string values here.
  return setting === true || setting === "always" || setting === "explicit";
}

/** Checks whether save settings enable one concrete oxlint code action kind. */
export function shouldCodeActionsOnSaveRequestOxlint(
  codeActionsOnSave: CodeActionsOnSaveConfiguration,
  requestedKind: CodeActionKind,
): boolean {
  if (Array.isArray(codeActionsOnSave)) {
    return codeActionsOnSave.some((configuredKind) =>
      CodeActionKind.Empty.append(configuredKind).contains(requestedKind),
    );
  }

  let matchedKind: CodeActionKind | undefined;
  let matchedSetting: CodeActionsOnSaveSetting | undefined;
  for (const [configuredKindValue, configuredSetting] of Object.entries(codeActionsOnSave)) {
    if (configuredSetting === undefined) {
      continue;
    }
    const configuredKind = CodeActionKind.Empty.append(configuredKindValue);
    if (
      configuredKind.contains(requestedKind) &&
      (matchedKind === undefined || matchedKind.contains(configuredKind))
    ) {
      // The most specific setting overrides broader parents such as `source`.
      matchedKind = configuredKind;
      matchedSetting = configuredSetting;
    }
  }

  return isEnabledCodeActionsOnSaveSetting(matchedSetting);
}

function getCodeActionsOnSaveConfiguration(
  document: TextDocument,
): CodeActionsOnSaveConfiguration | undefined {
  return workspace
    .getConfiguration("editor", document)
    .get<CodeActionsOnSaveConfiguration>("codeActionsOnSave");
}

/** Filters code action requests before they reach the oxlint language server. */
export function shouldRequestOxlintCodeActions(
  context: CodeActionContext,
  codeActionsOnSave?: CodeActionsOnSaveConfiguration,
): boolean {
  const requestedKind = context.only;
  if (requestedKind === undefined) {
    // Empty automatic probes are used for editor UI discovery, not an explicit
    // user command or configured fix-all action. Keep diagnostic-bearing
    // automatic requests so VS Code can discover oxlint quick fixes.
    return (
      context.triggerKind !== CodeActionTriggerKind.Automatic || context.diagnostics.length > 0
    );
  }

  // Oxlint advertises generic `source.fixAll`, so VS Code also routes sibling
  // requests such as `source.fixAll.biome` to this provider. Keep only oxlint's
  // concrete kinds and their valid parents so siblings do not wait in its LSP queue.
  const requestedOxlintKinds = oxlintCodeActionKinds.filter((kind) => requestedKind.contains(kind));
  if (requestedOxlintKinds.length === 0) {
    return false;
  }

  if (context.triggerKind === CodeActionTriggerKind.Automatic) {
    const requestedSourceKinds = requestedOxlintKinds.filter((kind) =>
      CodeActionKind.Source.contains(kind),
    );
    if (requestedSourceKinds.length > 0) {
      // A broad `source` request can include safe and dangerous fix-all actions.
      // Keep it when any requested concrete action is enabled instead of letting
      // an opt-out for one action suppress the other action as well.
      return requestedSourceKinds.some(
        (kind) =>
          codeActionsOnSave !== undefined &&
          shouldCodeActionsOnSaveRequestOxlint(codeActionsOnSave, kind),
      );
    }
  }

  return true;
}

type LineAwareDocument = Pick<TextDocument, "lineAt" | "lineCount">;

function cloneDiagnostic<K extends keyof Diagnostic>(
  diagnostic: Diagnostic,
  overrides: Pick<Diagnostic, K>,
): Diagnostic {
  const clone = Object.create(
    Object.getPrototypeOf(diagnostic),
    Object.getOwnPropertyDescriptors(diagnostic),
  ) as Diagnostic;
  return Object.assign(clone, overrides);
}

/** Shortens a multi-line diagnostic range to the end of its starting line without mutating the original diagnostic. */
export function shortenDiagnosticRange(
  diagnostic: Diagnostic,
  document?: LineAwareDocument,
): Diagnostic {
  const { start, end } = diagnostic.range;
  if (start.line === end.line) {
    return diagnostic;
  }

  const endCharacter =
    document !== undefined && start.line < document.lineCount
      ? Math.max(start.character, document.lineAt(start.line).range.end.character)
      : uinteger.MAX_VALUE;

  return cloneDiagnostic(diagnostic, {
    range: new Range(start, new Position(start.line, endCharacter)),
  });
}

/** Shortens multi-line diagnostic ranges to their starting line. */
export function shortenDiagnostics(
  diagnostics: readonly Diagnostic[],
  document?: LineAwareDocument,
): Diagnostic[] {
  return diagnostics.map((diagnostic) => shortenDiagnosticRange(diagnostic, document));
}

function appendFilenameCaseNotice(diagnostics: readonly Diagnostic[]): Diagnostic[] {
  return diagnostics.map((diag) => {
    // https://github.com/oxc-project/oxc/issues/12404
    if (
      typeof diag.code === "object" &&
      // old diagnostic code since oxlint v1.63.0, but respect the js plugin version too
      (diag.code?.value === "eslint-plugin-unicorn(filename-case)" ||
        // new diagnostic code since oxlint v1.63.0
        diag.code?.value === "unicorn(filename-case)")
    ) {
      return cloneDiagnostic(diag, {
        message:
          diag.message +
          "\nYou may need to close the file and restart VSCode after renaming a file by only casing.",
      });
    }
    return diag;
  });
}

function findOpenTextDocument(uri: Uri): TextDocument | undefined {
  const targetUri = uri.toString();
  return workspace.textDocuments.find((doc) => doc.uri.toString() === targetUri);
}

export default class LinterTool implements ToolInterface {
  // Global flag to check if the user allows us to start the server.
  // When `oxc.requireConfig` is `true`, make sure one `.oxlintrc.json` file is present.
  private allowedToStartServer: boolean = false;

  // LSP client instance
  private client: LanguageClient | undefined;

  private disposeResources: (() => Promise<void>) | undefined;

  // Cached unshortened push-mode diagnostics per document URI so toggling
  // `oxc.lint.shortenToSingleLine` can immediately update push diagnostics.
  private readonly pushDiagnosticsCache: Map<string, { uri: Uri; diagnostics: Diagnostic[] }> =
    new Map();

  // Tracks open document URIs that should bypass `previousResultId` on the next
  // diagnostic pull after `oxc.lint.shortenToSingleLine` changes.
  private readonly forceFullDiagnosticPullUris: Set<string> = new Set();

  // Command disposables (registered once at construction)
  private readonly restartCommand: { dispose: () => void };
  private readonly toggleEnableCommand: { dispose: () => void };
  private readonly applyAllFixesCommand: { dispose: () => void };
  private readonly traceOutputChannel: LogOutputChannel;

  constructor(
    private readonly outputChannel: LogOutputChannel,
    private readonly configService: ConfigService,
    private readonly statusBarItemHandler: StatusBarItemHandler,
  ) {
    // Register commands once at construction
    this.restartCommand = commands.registerCommand(OxcCommands.RestartServerLint, async () => {
      if (this.outputChannel && this.configService && this.statusBarItemHandler) {
        await this.restart();
      }
    });

    this.toggleEnableCommand = commands.registerCommand(OxcCommands.ToggleEnableLint, async () => {
      if (this.configService) {
        await this.configService.vsCodeConfig.updateEnableOxlint(
          !this.configService.vsCodeConfig.enableOxlint,
        );
        // all future changes are handled by the onConfigChange listener, so we don't need to do it here
      }
    });

    this.applyAllFixesCommand = commands.registerCommand(
      OxcCommands.ApplyAllFixesFile,
      async () => {
        if (!this.client) {
          window.showErrorMessage("oxc client not found");
          return;
        }
        const textEditor = window.activeTextEditor;
        if (!textEditor) {
          window.showErrorMessage("active text editor not found");
          return;
        }

        const params = {
          command: LspCommands.FixAll,
          arguments: [
            {
              uri: textEditor.document.uri.toString(),
            },
          ],
        };

        await this.client.sendRequest(ExecuteCommandRequest.type, params);
      },
    );

    this.traceOutputChannel = createTraceOutputChannel(this.outputChannel);
  }

  getLspVersion(): string | undefined {
    return this.client?.initializeResult?.serverInfo?.version;
  }

  async getBinary(): Promise<BinarySearchResult | undefined> {
    if (process.env.SERVER_PATH_DEV_OXLINT) {
      const path = process.env.SERVER_PATH_DEV_OXLINT;
      return { path, loader: path.endsWith(".js") ? "node" : "native" };
    }
    const bin = await this.configService.getOxlintServerBinPath();
    if (bin) {
      try {
        await fsPromises.access(bin.path);
        return bin;
      } catch (e) {
        this.outputChannel.error(`Invalid bin path: ${bin.path}`, e);
      }
    }
  }

  async activate(binary?: BinarySearchResult): Promise<void> {
    if (!binary) {
      this.statusBarItemHandler.updateTool("linter", false, "No valid oxlint binary found.");
      this.outputChannel.appendLine("No valid oxlint binary found. Linter will not be activated.");
      return Promise.resolve();
    }

    this.allowedToStartServer = this.configService.vsCodeConfig.requireConfig
      ? (await workspace.findFiles(oxlintConfigDefaultFilePattern, "**/node_modules/**", 1))
          .length > 0
      : true;

    const run: Executable = await runExecutable(
      binary,
      this.configService.vsCodeConfig.useExecPath,
      this.configService.vsCodeConfig.nodePath,
      this.configService.vsCodeConfig.binPathTsGoLint,
      this.configService.vsCodeConfig.suppressProgramErrors,
    );
    const serverOptions: ServerOptions = {
      run,
      debug: run,
    };

    this.outputChannel.info(`Using server binary at: ${binary?.path}`);

    // see https://github.com/oxc-project/oxc/blob/9b475ad05b750f99762d63094174be6f6fc3c0eb/crates/oxc_linter/src/loader/partial_loader/mod.rs#L17-L20
    const supportedExtensions = [
      "astro",
      "cjs",
      "cts",
      "js",
      "jsx",
      "mjs",
      "mts",
      "svelte",
      "ts",
      "tsx",
      "vue",
    ];

    // If the extension is launched in debug mode then the debug server options are used
    // Otherwise the run options are used
    // Options to control the language client
    const clientOptions: LanguageClientOptions = {
      // Register the server for plain text documents
      documentSelector: [
        {
          pattern: `**/*.{${supportedExtensions.join(",")}}`,
          scheme: "file",
        },
      ],
      initializationOptions: this.configService.oxlintServerConfig,
      outputChannel: this.outputChannel,
      traceOutputChannel: this.traceOutputChannel,
      diagnosticPullOptions: {
        onChange: true,
        onSave: true,
        onTabs: false,
        filter: (document, mode) =>
          !this.configService.shouldRequestDiagnostics(document.uri, mode),
      },
      middleware: {
        provideCodeActions: (document, range, context, token, next) => {
          const needsCodeActionsOnSaveConfig =
            context.triggerKind === CodeActionTriggerKind.Automatic &&
            context.only !== undefined &&
            oxlintSourceCodeActionKinds.some((kind) => context.only?.contains(kind));

          if (
            !shouldRequestOxlintCodeActions(
              context,
              needsCodeActionsOnSaveConfig
                ? getCodeActionsOnSaveConfiguration(document)
                : undefined,
            )
          ) {
            return [];
          }

          return next(document, range, context, token);
        },
        provideDiagnostics: async (document, previousResultId, token, next) => {
          const uri = document instanceof Uri ? document : document.uri;
          const effectivePreviousResultId = this.forceFullDiagnosticPullUris.delete(uri.toString())
            ? undefined
            : previousResultId;

          const report = await next(document, effectivePreviousResultId, token);
          if (!report) {
            return report;
          }

          const textDocument = document instanceof Uri ? findOpenTextDocument(uri) : document;
          const formatItems = (targetUri: Uri, items: Diagnostic[], doc?: TextDocument) => {
            const normalized = appendFilenameCaseNotice(items);
            return this.configService.shouldShortenToSingleLine(targetUri)
              ? shortenDiagnostics(normalized, doc)
              : normalized;
          };

          let relatedDocuments = report.relatedDocuments;
          if (relatedDocuments) {
            const updatedRelated: NonNullable<
              vsdiag.RelatedFullDocumentDiagnosticReport["relatedDocuments"]
            > = {};
            for (const [relatedUriString, relatedReport] of Object.entries(relatedDocuments)) {
              if (relatedReport.kind === vsdiag.DocumentDiagnosticReportKind.full) {
                const relatedUri = Uri.parse(relatedUriString);
                updatedRelated[relatedUriString] = {
                  ...relatedReport,
                  items: formatItems(
                    relatedUri,
                    relatedReport.items,
                    findOpenTextDocument(relatedUri),
                  ),
                };
              } else {
                updatedRelated[relatedUriString] = relatedReport;
              }
            }
            relatedDocuments = updatedRelated;
          }

          if (report.kind === vsdiag.DocumentDiagnosticReportKind.full) {
            return {
              ...report,
              items: formatItems(uri, report.items, textDocument),
              ...(relatedDocuments ? { relatedDocuments } : {}),
            };
          }

          return relatedDocuments ? { ...report, relatedDocuments } : report;
        },
        handleDiagnostics: (uri, diagnostics, next) => {
          const normalized = appendFilenameCaseNotice(diagnostics);
          if (normalized.length === 0) {
            this.pushDiagnosticsCache.delete(uri.toString());
          } else {
            this.pushDiagnosticsCache.set(uri.toString(), { uri, diagnostics: normalized });
          }

          const output = this.configService.shouldShortenToSingleLine(uri)
            ? shortenDiagnostics(normalized, findOpenTextDocument(uri))
            : normalized;
          next(uri, output);
        },
        workspace: {
          configuration: (params: ConfigurationParams) => {
            return params.items.map((item) => {
              if (item.section !== "oxc_language_server") {
                return null;
              }
              if (item.scopeUri === undefined) {
                return null;
              }

              return (
                this.configService.getWorkspaceConfig(Uri.parse(item.scopeUri))?.toOxlintConfig() ??
                null
              );
            });
          },
        },
      },
    };

    this.client = new LanguageClient(languageClientName, serverOptions, clientOptions);

    const onNotificationDispose = this.client.onNotification(
      ShowMessageNotification.type,
      (params) => {
        onClientNotification(params, this.outputChannel);
      },
    );

    const onDeleteFilesDispose = workspace.onDidDeleteFiles((event) => {
      for (const fileUri of event.files) {
        this.pushDiagnosticsCache.delete(fileUri.toString());
        this.client?.diagnostics?.delete(fileUri);
      }
    });

    let activatorDispatcher: { dispose: () => void } | undefined;
    if (this.allowedToStartServer) {
      if (this.configService.vsCodeConfig.enableOxlint) {
        await this.client.start();
      }
    } else {
      activatorDispatcher = this.generateActivatorByConfig(this.configService.vsCodeConfig);
    }

    this.disposeResources = async () => {
      try {
        await this.client?.dispose();
      } catch {
        // do nothing, the client may already be stopped
      }
      onNotificationDispose.dispose();
      onDeleteFilesDispose.dispose();
      activatorDispatcher?.dispose();
    };

    this.updateStatusBar(this.configService.vsCodeConfig.enableOxlint);
  }

  async deactivate(): Promise<void> {
    try {
      await this.client?.stop();
    } catch {
      // do nothing, the client may already be stopped
    }
    await this.disposeResources?.();
    this.disposeResources = undefined;
    this.client = undefined;
    this.pushDiagnosticsCache.clear();
    this.forceFullDiagnosticPullUris.clear();
  }

  dispose(): void {
    this.restartCommand.dispose();
    this.toggleEnableCommand.dispose();
    this.applyAllFixesCommand.dispose();
    this.traceOutputChannel.dispose();
  }

  async toggleClient(configService: ConfigService): Promise<void> {
    if (this.client === undefined || !this.allowedToStartServer) {
      return;
    }

    if (this.client.isRunning()) {
      if (!configService.vsCodeConfig.enableOxlint) {
        await this.client.stop();
      }
    } else {
      if (configService.vsCodeConfig.enableOxlint) {
        await this.client.start();
      }
    }
  }

  async restart(): Promise<void> {
    await this.deactivate();
    const newBinaryPath = await this.getBinary();
    await this.activate(newBinaryPath);
  }

  async onConfigChange(event: ConfigurationChangeEvent): Promise<void> {
    if (
      event.affectsConfiguration(`${ConfigService.namespace}.enable`) ||
      event.affectsConfiguration(`${ConfigService.namespace}.enable.oxlint`)
    ) {
      await this.toggleClient(this.configService); // update the client state
    }
    this.updateStatusBar(this.configService.vsCodeConfig.enableOxlint);

    if (this.client === undefined) {
      return;
    }

    // update the initializationOptions for a possible restart
    this.client.clientOptions.initializationOptions = this.configService.oxlintServerConfig;

    if (this.configService.effectsWorkspaceConfigChange(event) && this.client.isRunning()) {
      await this.client.sendNotification("workspace/didChangeConfiguration", {
        settings: this.configService.oxlintServerConfig,
      });
    }

    if (
      event.affectsConfiguration(`${ConfigService.namespace}.lint.shortenToSingleLine`) &&
      this.client.isRunning()
    ) {
      this.refreshDiagnostics();
    }
  }

  private refreshDiagnostics(): void {
    if (!this.client) {
      return;
    }

    for (const doc of workspace.textDocuments) {
      this.forceFullDiagnosticPullUris.add(doc.uri.toString());
    }
    this.client.getFeature(DocumentDiagnosticRequest.method)?.refresh();

    for (const { uri, diagnostics } of this.pushDiagnosticsCache.values()) {
      const updated = this.configService.shouldShortenToSingleLine(uri)
        ? shortenDiagnostics(diagnostics, findOpenTextDocument(uri))
        : diagnostics;
      this.client.diagnostics?.set(uri, updated);
    }
  }

  /**
   * ------- Helpers -------
   */

  /**
   * Get the status bar state based on whether oxc is enabled and allowed to start.
   */
  getStatusBarState(enable: boolean): {
    isEnabled: boolean;
    tooltipText?: string;
  } {
    if (!this.allowedToStartServer) {
      return {
        isEnabled: false,
        tooltipText: "no oxlint config found",
      };
    } else if (!enable) {
      return {
        isEnabled: false,
        tooltipText: "`oxc.enable.oxlint` or `oxc.enable` is false",
      };
    }

    return {
      isEnabled: true,
    };
  }

  updateStatusBar(enable: boolean) {
    const { isEnabled, tooltipText } = this.getStatusBarState(enable);

    let text =
      `[$(terminal) Open Output](command:${OxcCommands.ShowOutputChannelLint})\n\n` +
      `[$(refresh) Restart Server](command:${OxcCommands.RestartServerLint})\n\n`;

    if (enable) {
      text += `[$(stop) Stop Server](command:${OxcCommands.ToggleEnableLint})\n\n`;
    } else {
      text += `[$(play) Start Server](command:${OxcCommands.ToggleEnableLint})\n\n`;
    }

    if (tooltipText) {
      text = `${tooltipText}\n\n` + text;
    }

    this.statusBarItemHandler.updateTool(
      "linter",
      isEnabled,
      text,
      this.client?.initializeResult?.serverInfo?.version,
    );
  }

  generateActivatorByConfig(config: VSCodeConfig): { dispose: () => void } {
    const watcher = workspace.createFileSystemWatcher(
      oxlintConfigDefaultFilePattern,
      false,
      true,
      !config.requireConfig,
    );
    watcher.onDidCreate(async () => {
      this.allowedToStartServer = true;
      this.updateStatusBar(config.enableOxlint);
      if (this.client && !this.client.isRunning() && config.enableOxlint) {
        await this.client.start();
      }
    });

    watcher.onDidDelete(async () => {
      // only can be called when config.requireConfig
      this.allowedToStartServer =
        (await workspace.findFiles(oxlintConfigDefaultFilePattern, "**/node_modules/**", 1))
          .length > 0;
      if (!this.allowedToStartServer) {
        this.updateStatusBar(false);
        if (this.client && this.client.isRunning()) {
          await this.client.stop();
        }
      }
    });

    return watcher;
  }
}
