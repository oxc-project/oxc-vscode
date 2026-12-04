import { ConfigurationChangeEvent, Uri, workspace, WorkspaceFolder } from "vscode";
import { DiagnosticPullMode } from "vscode-languageclient";
import {
  BinarySearchResult,
  searchGlobalNodeModulesBin,
  searchEnvPath,
  searchProjectNodeModulesBin,
  searchSettingsBin,
  searchVitePlusBin,
  searchYarnPnpBin,
} from "./findBinary";
import { IDisposable } from "./types";
import { VSCodeConfig } from "./VSCodeConfig";
import {
  OxfmtWorkspaceConfigInterface,
  OxlintWorkspaceConfigInterface,
  WorkspaceConfig,
} from "./WorkspaceConfig";

export class ConfigService implements IDisposable {
  public static readonly namespace = "oxc";
  private readonly _disposables: IDisposable[] = [];

  public vsCodeConfig: VSCodeConfig;

  private workspaceConfigs: Map<string, WorkspaceConfig> = new Map();

  public onConfigChange:
    | ((this: ConfigService, config: ConfigurationChangeEvent) => Promise<void>)
    | undefined;

  constructor() {
    this.vsCodeConfig = new VSCodeConfig();
    const { workspaceFolders } = workspace;
    if (workspaceFolders) {
      for (const folder of workspaceFolders) {
        this.addWorkspaceConfig(folder);
      }
    }
    this.onConfigChange = undefined;

    const disposeChangeListener = workspace.onDidChangeConfiguration(
      this.onVscodeConfigChange.bind(this),
    );
    this._disposables.push(disposeChangeListener);

    // `${env:NAME}` is only substituted in trusted workspaces, so resolve again once trust is granted
    this._disposables.push(
      workspace.onDidGrantWorkspaceTrust(async () => {
        this.vsCodeConfig.refresh();
        for (const workspaceConfig of this.workspaceConfigs.values()) {
          workspaceConfig.refresh();
        }
        await this.onConfigChange?.({ affectsConfiguration: () => true });
      }),
    );
  }

  public get oxlintServerConfig(): {
    workspaceUri: string;
    options: OxlintWorkspaceConfigInterface;
  }[] {
    return [...this.workspaceConfigs.entries()].map(([path, config]) => {
      const options = config.toOxlintConfig();

      return {
        workspaceUri: Uri.file(path).toString(),
        options,
      };
    });
  }

  public get formatterServerConfig(): {
    workspaceUri: string;
    options: OxfmtWorkspaceConfigInterface;
  }[] {
    return [...this.workspaceConfigs.entries()].map(([path, config]) => ({
      workspaceUri: Uri.file(path).toString(),
      options: config.toOxfmtConfig(),
    }));
  }

  public addWorkspaceConfig(workspace: WorkspaceFolder): void {
    this.workspaceConfigs.set(workspace.uri.fsPath, new WorkspaceConfig(workspace));
  }

  public removeWorkspaceConfig(workspace: WorkspaceFolder): void {
    this.workspaceConfigs.delete(workspace.uri.fsPath);
  }

  public getWorkspaceConfig(workspace: Uri): WorkspaceConfig | undefined {
    return this.workspaceConfigs.get(workspace.fsPath);
  }

  public effectsWorkspaceConfigChange(event: ConfigurationChangeEvent): boolean {
    for (const workspaceConfig of this.workspaceConfigs.values()) {
      if (workspaceConfig.effectsConfigChange(event)) {
        return true;
      }
    }
    return false;
  }

  public async getOxlintServerBinPath(): Promise<BinarySearchResult | undefined> {
    return this.searchBinaryPath(this.vsCodeConfig.binPathOxlint, "oxlint");
  }

  public async getOxfmtServerBinPath(): Promise<BinarySearchResult | undefined> {
    return this.searchBinaryPath(this.vsCodeConfig.binPathOxfmt, "oxfmt");
  }

  public shouldRequestDiagnostics(
    textDocumentUri: Uri,
    diagnosticPullMode: DiagnosticPullMode,
  ): boolean {
    if (!this.vsCodeConfig.enableOxlint) {
      return false;
    }

    const ws = workspace.getWorkspaceFolder(textDocumentUri);
    if (!ws) {
      return false;
    }
    const workspaceConfig = this.getWorkspaceConfig(ws.uri);

    return workspaceConfig?.shouldRequestDiagnostics(diagnosticPullMode) ?? false;
  }

  public shouldShortenToSingleLine(textDocumentUri: Uri): boolean {
    const ws = workspace.getWorkspaceFolder(textDocumentUri);
    if (ws) {
      const workspaceConfig = this.getWorkspaceConfig(ws.uri);
      if (workspaceConfig) {
        return workspaceConfig.shortenToSingleLine;
      }
    }

    return (
      workspace
        .getConfiguration(ConfigService.namespace, textDocumentUri)
        .get<boolean>("lint.shortenToSingleLine") ?? false
    );
  }

  private async searchBinaryPath(
    settingsBinary: string | undefined,
    defaultBinaryName: string,
  ): Promise<BinarySearchResult | undefined> {
    if (settingsBinary) {
      return searchSettingsBin(defaultBinaryName, settingsBinary);
    }

    return (
      searchVitePlusBin(defaultBinaryName === "oxlint" ? "lint" : "fmt") ??
      (await searchProjectNodeModulesBin(defaultBinaryName)) ??
      (await searchYarnPnpBin(defaultBinaryName)) ??
      (await searchGlobalNodeModulesBin(defaultBinaryName)) ??
      (await searchEnvPath(defaultBinaryName))
    );
  }

  private async onVscodeConfigChange(event: ConfigurationChangeEvent): Promise<void> {
    let isConfigChanged = false;

    if (event.affectsConfiguration(ConfigService.namespace)) {
      this.vsCodeConfig.refresh();
      isConfigChanged = true;
    }

    for (const workspaceConfig of this.workspaceConfigs.values()) {
      if (workspaceConfig.effectsConfigChange(event)) {
        workspaceConfig.refresh();
        isConfigChanged = true;
      }
    }

    if (isConfigChanged) {
      await this.onConfigChange?.(event);
    }
  }

  dispose() {
    for (const disposable of this._disposables) {
      void disposable.dispose();
    }
  }
}
