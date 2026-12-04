import * as os from "node:os";
import * as path from "node:path";
import { strictEqual } from "assert";
import { ConfigurationTarget, workspace } from "vscode";
import { DiagnosticPullMode } from "vscode-languageclient";
import { FixKind, RuleCustomization, WorkspaceConfig } from "../../client/WorkspaceConfig.js";
import { WORKSPACE_FOLDER } from "../test-helpers.js";

const keys = [
  "lint.run",
  "lint.quiet",
  "configPath",
  "tsConfigPath",
  "unusedDisableDirectives",
  "typeAware",
  "disableNestedConfig",
  "fixKind",
  "lint.customization",
  "fmt.configPath",
  "fmt.disableNestedConfig",
  // deprecated
  "flags",
];

suite("WorkspaceConfig", () => {
  const updateConfiguration = async (key: string, value: unknown) => {
    const workspaceConfig = workspace.getConfiguration("oxc", WORKSPACE_FOLDER);
    const globalConfig = workspace.getConfiguration("oxc");

    await Promise.all([
      workspaceConfig.update(key, value, ConfigurationTarget.WorkspaceFolder),
      // VSCode will not save different workspace configuration inside a `.code-workspace` file.
      // Do not fail, we will make sure the global config is empty too.
      globalConfig.update(key, value),
    ]);
  };

  setup(async () => {
    await Promise.all(keys.map((key) => updateConfiguration(key, undefined)));
  });
  teardown(async () => {
    await Promise.all(keys.map((key) => updateConfiguration(key, undefined)));
  });

  test("resolves path variables in path settings", async () => {
    process.env.OXC_TEST_CONFIG_DIR = "/opt/oxc";
    try {
      await updateConfiguration("configPath", "${env:OXC_TEST_CONFIG_DIR}/oxlintrc.json");
      await updateConfiguration("tsConfigPath", "${userHome}/tsconfig.json");
      await updateConfiguration("fmt.configPath", "${env:OXC_TEST_CONFIG_DIR}/.oxfmtrc.json");

      const config = new WorkspaceConfig(WORKSPACE_FOLDER);
      strictEqual(config.configPath, "/opt/oxc/oxlintrc.json");
      strictEqual(config.tsConfigPath, `${os.homedir()}/tsconfig.json`);
      strictEqual(config.formattingConfigPath, "/opt/oxc/.oxfmtrc.json");
    } finally {
      delete process.env.OXC_TEST_CONFIG_DIR;
    }
  });

  test("path setting is null when empty after substitution", async () => {
    delete process.env.OXC_TEST_CONFIG_DIR;
    await updateConfiguration("configPath", "${env:OXC_TEST_CONFIG_DIR}");

    const config = new WorkspaceConfig(WORKSPACE_FOLDER);
    strictEqual(config.configPath, null);
  });

  test("default values on initialization", () => {
    const config = new WorkspaceConfig(WORKSPACE_FOLDER);
    strictEqual(config.runTrigger, "onType");
    strictEqual(config.quiet, false);
    strictEqual(config.configPath, null);
    strictEqual(config.tsConfigPath, null);
    strictEqual(config.unusedDisableDirectives, null);
    strictEqual(config.typeAware, null);
    strictEqual(config.disableNestedConfig, false);
    strictEqual(config.fixKind, null);
    strictEqual(config.rulesCustomization, null);
    strictEqual(config.formattingConfigPath, null);
    strictEqual(config.formattingDisableNestedConfig, false);
  });

  test("deprecated values are respected", async () => {
    await updateConfiguration("flags", {
      disable_nested_config: "true",
      fix_kind: "dangerous_fix",
    });

    const config = new WorkspaceConfig(WORKSPACE_FOLDER);
    strictEqual(config.disableNestedConfig, true);
    strictEqual(config.fixKind, "dangerous_fix");
  });

  test("updating values updates the workspace configuration", async () => {
    const config = new WorkspaceConfig(WORKSPACE_FOLDER);

    await Promise.all([
      config.updateRunTrigger(DiagnosticPullMode.onSave),
      config.updateQuiet(true),
      config.updateConfigPath("./somewhere"),
      config.updateTsConfigPath("./tsconfig.json"),
      config.updateUnusedDisableDirectives("deny"),
      config.updateTypeAware(true),
      config.updateDisableNestedConfig(true),
      config.updateFixKind(FixKind.DangerousFix),
      config.updateRulesCustomization({ "some.rule": { autofix: false } }),
      config.updateFormattingConfigPath("./oxfmt.json"),
      config.updateFormattingDisableNestedConfig(true),
    ]);

    const wsConfig = workspace.getConfiguration("oxc", WORKSPACE_FOLDER);

    strictEqual(wsConfig.get("lint.run"), "onSave");
    strictEqual(wsConfig.get("lint.quiet"), true);
    strictEqual(wsConfig.get("configPath"), "./somewhere");
    strictEqual(wsConfig.get("tsConfigPath"), "./tsconfig.json");
    strictEqual(wsConfig.get("unusedDisableDirectives"), "deny");
    strictEqual(wsConfig.get("typeAware"), true);
    strictEqual(wsConfig.get("disableNestedConfig"), true);
    strictEqual(wsConfig.get("fixKind"), "dangerous_fix");
    strictEqual(
      wsConfig.get<Record<string, RuleCustomization>>("lint.customization")!["some.rule"]?.[
        "autofix"
      ],
      false,
    );
    strictEqual(wsConfig.get("fmt.configPath"), "./oxfmt.json");
    strictEqual(wsConfig.get("fmt.disableNestedConfig"), true);
  });

  test("effectsConfigChange detects lint.quiet changes", async () => {
    const config = new WorkspaceConfig(WORKSPACE_FOLDER);
    const wsConfig = workspace.getConfiguration("oxc", WORKSPACE_FOLDER);

    const promise = new Promise<void>((resolve) => {
      const disposer = workspace.onDidChangeConfiguration((event) => {
        strictEqual(config.effectsConfigChange(event), true);
        disposer.dispose();
        resolve();
      });
    });

    await wsConfig.update("lint.quiet", true, ConfigurationTarget.WorkspaceFolder);
    await promise;
  });

  test("toOxlintConfig method", async () => {
    const config = new WorkspaceConfig(WORKSPACE_FOLDER);

    const oxlintConfig = config.toOxlintConfig();
    strictEqual(oxlintConfig.run, "onType");
    strictEqual("quiet" in oxlintConfig, false);
    strictEqual(oxlintConfig.configPath, undefined);
    strictEqual(oxlintConfig.tsConfigPath, undefined);
    strictEqual(oxlintConfig.unusedDisableDirectives, undefined);
    strictEqual(oxlintConfig.typeAware, undefined);
    strictEqual(oxlintConfig.disableNestedConfig, false);
    strictEqual(oxlintConfig.fixKind, undefined);
    strictEqual(oxlintConfig.rulesCustomization, undefined);

    await Promise.all([
      config.updateRunTrigger(DiagnosticPullMode.onSave),
      config.updateQuiet(true),
      config.updateConfigPath("./somewhere"),
      config.updateTsConfigPath("./tsconfig.json"),
      config.updateUnusedDisableDirectives("deny"),
      config.updateTypeAware(true),
      config.updateDisableNestedConfig(true),
      config.updateFixKind(FixKind.DangerousFix),
      config.updateFormattingConfigPath("./oxfmt.json"),
      config.updateRulesCustomization({ "some.rule": { autofix: false } }),
    ]);

    const oxlintConfigUpdated = config.toOxlintConfig();

    strictEqual(oxlintConfigUpdated.run, "onSave");
    strictEqual("quiet" in oxlintConfigUpdated, false);
    strictEqual(oxlintConfigUpdated.configPath, "./somewhere");
    strictEqual(oxlintConfigUpdated.tsConfigPath, "./tsconfig.json");
    strictEqual(oxlintConfigUpdated.unusedDisableDirectives, "deny");
    strictEqual(oxlintConfigUpdated.typeAware, true);
    strictEqual(oxlintConfigUpdated.disableNestedConfig, true);
    strictEqual(oxlintConfigUpdated.fixKind, "dangerous_fix");
    strictEqual(oxlintConfigUpdated.rulesCustomization!["some.rule"]?.autofix, false);
  });

  test("toOxfmtConfig method", async () => {
    const config = new WorkspaceConfig(WORKSPACE_FOLDER);

    const oxfmtConfig = config.toOxfmtConfig();
    strictEqual(oxfmtConfig["fmt.configPath"], undefined);
    strictEqual(oxfmtConfig["fmt.disableNestedConfig"], false);

    await Promise.all([
      config.updateFormattingConfigPath("./oxfmt.json"),
      config.updateFormattingDisableNestedConfig(true),
    ]);

    const oxfmtConfigUpdated = config.toOxfmtConfig();

    // @ts-expect-error -- deprecated setting, kept for backward compatibility
    strictEqual(oxfmtConfigUpdated["fmt.experimental"], true);
    strictEqual(oxfmtConfigUpdated["fmt.configPath"], "./oxfmt.json");
    strictEqual(oxfmtConfigUpdated["fmt.disableNestedConfig"], true);
  });

  test("workspace-level relative paths resolve from code-workspace location", async () => {
    if (!workspace.workspaceFile) {
      return;
    }

    const relativePath = "fixtures/deep/tsconfig.json";
    await workspace
      .getConfiguration("oxc")
      .update("tsConfigPath", relativePath, ConfigurationTarget.Workspace);

    const config = new WorkspaceConfig(WORKSPACE_FOLDER);
    const oxlintConfig = config.toOxlintConfig();

    strictEqual(
      oxlintConfig.tsConfigPath,
      path.resolve(path.dirname(workspace.workspaceFile.fsPath), relativePath),
    );

    await workspace
      .getConfiguration("oxc")
      .update("tsConfigPath", undefined, ConfigurationTarget.Workspace);
  });
});
