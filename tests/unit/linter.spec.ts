import { deepStrictEqual, notStrictEqual, strictEqual } from "assert";
import {
  CodeActionKind,
  CodeActionTriggerKind,
  Diagnostic,
  DiagnosticRelatedInformation,
  DiagnosticSeverity,
  DiagnosticTag,
  Location,
  Position,
  Range,
  Uri,
} from "vscode";
import type { CodeActionContext, TextLine } from "vscode";
import { uinteger } from "vscode-languageclient";
import {
  shortenDiagnosticRange,
  shortenDiagnostics,
  shouldCodeActionsOnSaveRequestOxlint,
  shouldRequestOxlintCodeActions,
} from "../../client/tools/linter.js";

const oxlintFixAllCodeActionKind = CodeActionKind.SourceFixAll.append("oxc");
const oxlintFixAllDangerousCodeActionKind = CodeActionKind.Source.append("fixAllDangerous.oxc");
type CodeActionsOnSave = Record<string, boolean | "always" | "explicit" | "never">;

function codeActionContext(
  only: CodeActionKind | undefined,
  triggerKind: CodeActionTriggerKind = CodeActionTriggerKind.Invoke,
  diagnostics: Diagnostic[] = [],
): CodeActionContext {
  return {
    diagnostics,
    only,
    triggerKind,
  };
}

function diagnostic(): Diagnostic {
  return new Diagnostic(new Range(new Position(0, 0), new Position(0, 1)), "test");
}

function createFakeDocument(lines: string[]) {
  return {
    lineCount: lines.length,
    lineAt(lineOrPos: number | Position): TextLine {
      const line = typeof lineOrPos === "number" ? lineOrPos : lineOrPos.line;
      const text = lines[line] ?? "";
      const range = new Range(new Position(line, 0), new Position(line, text.length));
      return {
        lineNumber: line,
        text,
        range,
        rangeIncludingLineBreak: range,
        firstNonWhitespaceCharacterIndex: 0,
        isEmptyOrWhitespace: text.trim().length === 0,
      };
    },
  };
}

suite("linter code actions on save settings", () => {
  test("allows broad source actions on save", () => {
    strictEqual(
      shouldCodeActionsOnSaveRequestOxlint(
        { [CodeActionKind.Source.value]: "always" },
        oxlintFixAllCodeActionKind,
      ),
      true,
    );
  });

  test("allows generic and oxlint fix-all actions on save", () => {
    strictEqual(
      shouldCodeActionsOnSaveRequestOxlint(
        { [CodeActionKind.SourceFixAll.value]: "explicit" },
        oxlintFixAllCodeActionKind,
      ),
      true,
    );
    strictEqual(
      shouldCodeActionsOnSaveRequestOxlint(
        { [oxlintFixAllCodeActionKind.value]: true },
        oxlintFixAllCodeActionKind,
      ),
      true,
    );
  });

  test("honors source.fixAll.oxc opt-out over broader source settings", () => {
    strictEqual(
      shouldCodeActionsOnSaveRequestOxlint(
        {
          [CodeActionKind.Source.value]: "always",
          [oxlintFixAllCodeActionKind.value]: "never",
        },
        oxlintFixAllCodeActionKind,
      ),
      false,
    );
    strictEqual(
      shouldCodeActionsOnSaveRequestOxlint(
        {
          [CodeActionKind.SourceFixAll.value]: "always",
          [oxlintFixAllCodeActionKind.value]: false,
        },
        oxlintFixAllCodeActionKind,
      ),
      false,
    );
  });

  test("honors source.fixAll opt-out over broad source settings", () => {
    strictEqual(
      shouldCodeActionsOnSaveRequestOxlint(
        {
          [CodeActionKind.Source.value]: "always",
          [CodeActionKind.SourceFixAll.value]: "never",
        },
        oxlintFixAllCodeActionKind,
      ),
      false,
    );
  });

  test("keeps dangerous fixes enabled when normal fix-all is opted out", () => {
    const codeActionsOnSave: CodeActionsOnSave = {
      [CodeActionKind.Source.value]: "always",
      [oxlintFixAllCodeActionKind.value]: "never",
    };

    strictEqual(
      shouldCodeActionsOnSaveRequestOxlint(codeActionsOnSave, oxlintFixAllCodeActionKind),
      false,
    );
    strictEqual(
      shouldCodeActionsOnSaveRequestOxlint(codeActionsOnSave, oxlintFixAllDangerousCodeActionKind),
      true,
    );
  });

  test("allows legacy array source action settings", () => {
    strictEqual(
      shouldCodeActionsOnSaveRequestOxlint(
        [CodeActionKind.Source.value],
        oxlintFixAllDangerousCodeActionKind,
      ),
      true,
    );
    strictEqual(
      shouldCodeActionsOnSaveRequestOxlint(
        [CodeActionKind.SourceFixAll.value],
        oxlintFixAllCodeActionKind,
      ),
      true,
    );
    strictEqual(
      shouldCodeActionsOnSaveRequestOxlint(
        [oxlintFixAllCodeActionKind.value],
        oxlintFixAllCodeActionKind,
      ),
      true,
    );
  });
});

suite("linter code action routing", () => {
  test("allows unscoped code action requests", () => {
    strictEqual(shouldRequestOxlintCodeActions(codeActionContext(undefined)), true);
  });

  test("skips unscoped automatic code action requests", () => {
    strictEqual(
      shouldRequestOxlintCodeActions(codeActionContext(undefined, CodeActionTriggerKind.Automatic)),
      false,
    );
  });

  test("allows unscoped automatic code action requests with diagnostics", () => {
    strictEqual(
      shouldRequestOxlintCodeActions(
        codeActionContext(undefined, CodeActionTriggerKind.Automatic, [diagnostic()]),
      ),
      true,
    );
  });

  test("allows quick fixes and fix-all requests", () => {
    strictEqual(shouldRequestOxlintCodeActions(codeActionContext(CodeActionKind.QuickFix)), true);
    strictEqual(
      shouldRequestOxlintCodeActions(codeActionContext(CodeActionKind.SourceFixAll)),
      true,
    );
    strictEqual(
      shouldRequestOxlintCodeActions(codeActionContext(CodeActionKind.SourceFixAll.append("oxc"))),
      true,
    );
    strictEqual(
      shouldRequestOxlintCodeActions(codeActionContext(oxlintFixAllDangerousCodeActionKind)),
      true,
    );
  });

  test("skips kinds oxlint does not handle", () => {
    strictEqual(
      shouldRequestOxlintCodeActions(codeActionContext(CodeActionKind.QuickFix.append("example"))),
      false,
    );
    strictEqual(
      shouldRequestOxlintCodeActions(codeActionContext(CodeActionKind.Source.append("format.oxc"))),
      false,
    );
    strictEqual(
      shouldRequestOxlintCodeActions(
        codeActionContext(CodeActionKind.SourceFixAll.append("biome")),
      ),
      false,
    );
  });

  test("skips broad automatic source requests", () => {
    strictEqual(
      shouldRequestOxlintCodeActions(
        codeActionContext(CodeActionKind.Source, CodeActionTriggerKind.Automatic),
      ),
      false,
    );
  });

  test("skips automatic fix-all requests when oxlint is opted out on save", () => {
    strictEqual(
      shouldRequestOxlintCodeActions(
        codeActionContext(CodeActionKind.SourceFixAll, CodeActionTriggerKind.Automatic),
      ),
      false,
    );
    strictEqual(
      shouldRequestOxlintCodeActions(
        codeActionContext(oxlintFixAllCodeActionKind, CodeActionTriggerKind.Automatic),
      ),
      false,
    );
  });

  test("allows automatic source requests when fix-all runs on save", () => {
    const codeActionsOnSave: CodeActionsOnSave = {
      [oxlintFixAllCodeActionKind.value]: "explicit",
    };

    strictEqual(
      shouldRequestOxlintCodeActions(
        codeActionContext(CodeActionKind.Source, CodeActionTriggerKind.Automatic),
        codeActionsOnSave,
      ),
      true,
    );
    strictEqual(
      shouldRequestOxlintCodeActions(
        codeActionContext(CodeActionKind.SourceFixAll, CodeActionTriggerKind.Automatic),
        codeActionsOnSave,
      ),
      true,
    );
    strictEqual(
      shouldRequestOxlintCodeActions(
        codeActionContext(oxlintFixAllCodeActionKind, CodeActionTriggerKind.Automatic),
        codeActionsOnSave,
      ),
      true,
    );
  });
});

suite("linter shortenDiagnostics", () => {
  test("returns single-line diagnostics unchanged", () => {
    const doc = createFakeDocument(["const x = 1;"]);
    const singleLine = new Diagnostic(
      new Range(new Position(0, 6), new Position(0, 7)),
      "unused variable",
      DiagnosticSeverity.Warning,
    );

    const shortened = shortenDiagnosticRange(singleLine, doc);
    strictEqual(shortened, singleLine);
    strictEqual(shortened.range.start.line, 0);
    strictEqual(shortened.range.start.character, 6);
    strictEqual(shortened.range.end.line, 0);
    strictEqual(shortened.range.end.character, 7);
  });

  test("shortens multi-line diagnostics to end of start line without mutating original", () => {
    const doc = createFakeDocument(["let x = 0;", "if ((x =", "  1)) {", "  console.log(x);", "}"]);
    const originalRange = new Range(new Position(1, 4), new Position(2, 4));
    const multiLine = new Diagnostic(
      originalRange,
      "Unexpected constant condition",
      DiagnosticSeverity.Warning,
    );

    const [shortened] = shortenDiagnostics([multiLine], doc);
    notStrictEqual(shortened, multiLine);
    strictEqual(shortened.range.start.line, 1);
    strictEqual(shortened.range.start.character, 4);
    strictEqual(shortened.range.end.line, 1);
    strictEqual(shortened.range.end.character, 8);

    // Original diagnostic must remain untouched
    strictEqual(multiLine.range.start.line, 1);
    strictEqual(multiLine.range.start.character, 4);
    strictEqual(multiLine.range.end.line, 2);
    strictEqual(multiLine.range.end.character, 4);
  });

  test("falls back to uinteger.MAX_VALUE when document is unavailable or out of bounds", () => {
    const multiLine = new Diagnostic(
      new Range(new Position(3, 2), new Position(5, 10)),
      "multi-line problem",
    );

    const withoutDoc = shortenDiagnosticRange(multiLine);
    strictEqual(withoutDoc.range.start.line, 3);
    strictEqual(withoutDoc.range.start.character, 2);
    strictEqual(withoutDoc.range.end.line, 3);
    strictEqual(withoutDoc.range.end.character, uinteger.MAX_VALUE);

    const shortDoc = createFakeDocument(["only one line"]);
    const outOfBounds = shortenDiagnosticRange(multiLine, shortDoc);
    strictEqual(outOfBounds.range.end.line, 3);
    strictEqual(outOfBounds.range.end.character, uinteger.MAX_VALUE);
  });

  test("preserves diagnostic metadata and subclass fields", () => {
    class CustomProtocolDiagnostic extends Diagnostic {
      data: unknown;
      constructor(range: Range, message: string, severity: DiagnosticSeverity, data: unknown) {
        super(range, message, severity);
        this.data = data;
      }
    }

    const doc = createFakeDocument(["function foo() {", "  return 1;", "}"]);
    const targetUri = Uri.parse("https://oxc.rs/docs/guide/usage/linter/rules.html");
    const relatedUri = Uri.file("/tmp/example.ts");
    const original = new CustomProtocolDiagnostic(
      new Range(new Position(0, 0), new Position(2, 1)),
      "rule message",
      DiagnosticSeverity.Error,
      { ruleId: "test-rule" },
    );
    original.code = { value: "eslint(test-rule)", target: targetUri };
    original.source = "oxc";
    original.tags = [DiagnosticTag.Unnecessary];
    original.relatedInformation = [
      new DiagnosticRelatedInformation(
        new Location(relatedUri, new Range(new Position(0, 0), new Position(0, 5))),
        "related span",
      ),
    ];

    const shortened = shortenDiagnosticRange(original, doc);
    strictEqual(shortened instanceof CustomProtocolDiagnostic, true);
    strictEqual(shortened.message, "rule message");
    strictEqual(shortened.severity, DiagnosticSeverity.Error);
    strictEqual(shortened.source, "oxc");
    deepStrictEqual(shortened.code, { value: "eslint(test-rule)", target: targetUri });
    deepStrictEqual(shortened.tags, [DiagnosticTag.Unnecessary]);
    strictEqual(shortened.relatedInformation?.length, 1);
    deepStrictEqual((shortened as CustomProtocolDiagnostic).data, { ruleId: "test-rule" });
    strictEqual(shortened.range.end.line, 0);
    strictEqual(shortened.range.end.character, 16);
  });
});
