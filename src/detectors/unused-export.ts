import type { ExportNamedDeclaration } from "@babel/types";
import type { Detector, Finding, SourceFile } from "../model.js";
import { lineText, replaceLines, walk } from "../source.js";

/** Names frameworks import by convention (Next.js, Remix, SvelteKit, Astro, Nuxt…). Never reported. */
const FRAMEWORK_EXPORTS = new Set(
  "GET POST PUT PATCH DELETE HEAD OPTIONS metadata generateMetadata generateStaticParams generateViewport viewport loader action meta links headers handle config getServerSideProps getStaticProps getStaticPaths revalidate dynamic runtime preferredRegion maxDuration load prerender ssr csr trailingSlash middleware matcher".split(" "),
);
const CONVENTION_FILES = /(?:^|\/)(?:pages|app|routes|api)\/|(?:^|\/)\+[\w.-]+$|\.config\.[cm]?[jt]s$|(?:^|\/)(?:middleware|instrumentation)\.[cm]?[jt]s$/;

function exportedNames(n: ExportNamedDeclaration): string[] {
  if (n.source) return []; // re-exports are a deliberate API decision
  const d = n.declaration;
  if (d) {
    if ((d.type === "FunctionDeclaration" || d.type === "ClassDeclaration" || d.type === "TSInterfaceDeclaration" || d.type === "TSTypeAliasDeclaration" || d.type === "TSEnumDeclaration") && d.id) {
      return [d.id.type === "Identifier" ? d.id.name : ""].filter(Boolean);
    }
    if (d.type === "VariableDeclaration") return d.declarations.flatMap((x) => (x.id.type === "Identifier" ? [x.id.name] : []));
    return [];
  }
  return n.specifiers.flatMap((s) => (s.type === "ExportSpecifier" ? [s.exported.type === "Identifier" ? s.exported.name : s.exported.value] : []));
}

/** An export added in this branch that nothing in the repository imports. */
export const unusedExport: Detector = {
  id: "unused-export",
  description: "A new export that nothing imports",
  detect(file, repo) {
    if (file.isTest || CONVENTION_FILES.test(file.path)) return [];
    const added: ExportNamedDeclaration[] = [];
    walk(file.ast.program, (n) => {
      if (n.type === "ExportNamedDeclaration" && n.loc && file.changed.has(n.loc.start.line)) added.push(n);
    });
    if (added.length === 0) return [];
    const index = repo.index();
    if (index.entryPoints.has(file.path) || index.wholeModuleTargets.has(file.path)) return [];
    const findings: Finding[] = [];
    for (const n of added) {
      const unused = exportedNames(n).filter((name) => !index.importedNames.has(name) && !FRAMEWORK_EXPORTS.has(name));
      if (unused.length === 0 || unused.length !== exportedNames(n).length) continue;
      const line = n.loc?.start.line ?? 0;
      const usedLocally = unused.some((name) => countReferences(file, name) > 1);
      const finding: Finding = {
        detector: "unused-export",
        file: file.path,
        line,
        endLine: line,
        message: `export ${unused.join(", ")} isn't imported anywhere`,
        reason: usedLocally
          ? "Only this file uses it. Drop the export keyword to keep the module's surface small."
          : "Nothing uses it. Remove it, or drop the export keyword if it's needed here.",
        kind: "review",
      };
      // `export function x` → `function x` as a one-click suggestion when the keyword starts the line.
      const text = lineText(file, line);
      if (n.declaration && /^\s*export\s+(?!default\b)/.test(text)) {
        finding.kind = "suggestion";
        finding.edit = replaceLines(file, line, line, [text.replace(/^(\s*)export\s+/, "$1")]);
      }
      findings.push(finding);
    }
    return findings;
  },
};

function countReferences(file: SourceFile, name: string): number {
  let count = 0;
  walk(file.ast.program, (n) => {
    if (n.type === "Identifier" && n.name === name) count++;
  });
  return count;
}
