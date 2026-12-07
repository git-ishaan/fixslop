import { DETECTORS } from "./detectors/index.js";
import type { ScanResult } from "./scan.js";

const GUIDE = "https://github.com/git-ishaan/fixslop/blob/main/docs/guide.md";

/**
 * SARIF 2.1.0, the format GitHub code scanning and most CI dashboards read. Findings with an edit carry it as a
 * SARIF fix (a character-range replacement), so tools that support fixes can offer the same change `--fix` would make.
 */
export function toSarif(result: ScanResult, version: string) {
  const rules = DETECTORS.map((d) => ({
    id: d.id,
    shortDescription: { text: d.description },
    helpUri: `${GUIDE}#4-detectors`,
    defaultConfiguration: { level: "warning" },
  }));
  const ruleIndex = new Map(rules.map((r, i) => [r.id, i]));
  return {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: { driver: { name: "fixslop", version, informationUri: "https://github.com/git-ishaan/fixslop", rules } },
        results: result.findings.map((f) => {
          const artifactLocation = { uri: f.file, uriBaseId: "%SRCROOT%" };
          return {
            ruleId: f.detector,
            ruleIndex: ruleIndex.get(f.detector) ?? -1,
            level: "warning",
            message: { text: `${f.message}. ${f.reason}` },
            locations: [{ physicalLocation: { artifactLocation, region: { startLine: f.line, endLine: f.endLine } } }],
            properties: { kind: f.kind },
            ...(f.edit
              ? {
                  fixes: [
                    {
                      description: { text: f.kind === "safe" ? "Safe fix (fixslop --fix applies it)" : "Suggested change" },
                      artifactChanges: [
                        {
                          artifactLocation,
                          replacements: [{ deletedRegion: { charOffset: f.edit.start, charLength: f.edit.end - f.edit.start }, insertedContent: { text: f.edit.text } }],
                        },
                      ],
                    },
                  ],
                }
              : {}),
          };
        }),
      },
    ],
  };
}
