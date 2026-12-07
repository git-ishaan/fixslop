import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { UserError } from "./model.js";

export interface Config {
  /** Detector id → enabled. Missing ids use the detector's default (on). */
  detectors: Record<string, boolean>;
  /** Paths never scanned. */
  ignore: string[];
  /** Extra entry-point / CLI paths where logging and catch-and-report are expected. */
  boundaries: string[];
  /** Extra test paths (debug output is allowed there). */
  tests: string[];
  /** Learn the repository's own style to reduce noise (default true). */
  learn: boolean;
  /** Where the config came from, for messages. */
  source?: string;
}

const CONFIG_FILES = [".fixslop.yml", ".fixslop.yaml"];

function defaultConfig(): Config {
  return { detectors: {}, ignore: [], boundaries: [], tests: [], learn: true };
}

export function loadConfig(root: string, knownDetectors: readonly string[]): Config {
  const file = CONFIG_FILES.map((f) => join(root, f)).find((p) => existsSync(p));
  if (!file) return defaultConfig();
  const name = file.slice(root.length + 1);
  let raw: unknown;
  try {
    raw = parseYaml(readFileSync(file, "utf8"));
  } catch (err) {
    throw new UserError(`${name} is not valid YAML: ${(err as Error).message}`);
  }
  if (raw === null || raw === undefined) return { ...defaultConfig(), source: name };
  if (typeof raw !== "object" || Array.isArray(raw)) throw new UserError(`${name} must be a mapping of settings (detectors, ignore, boundaries, tests, learn).`);
  const obj = raw as Record<string, unknown>;
  const allowed = ["detectors", "ignore", "boundaries", "tests", "learn"];
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) throw new UserError(`${name}: unknown setting "${key}". Allowed: ${allowed.join(", ")}.`);
  }

  const config: Config = { ...defaultConfig(), source: name };
  if (obj.detectors !== undefined) {
    if (typeof obj.detectors !== "object" || obj.detectors === null || Array.isArray(obj.detectors)) {
      throw new UserError(`${name}: "detectors" must map detector ids to true or false.`);
    }
    for (const [id, value] of Object.entries(obj.detectors)) {
      if (!knownDetectors.includes(id)) throw new UserError(`${name}: unknown detector "${id}". Detectors: ${knownDetectors.join(", ")}.`);
      if (typeof value !== "boolean") throw new UserError(`${name}: detectors.${id} must be true or false.`);
      config.detectors[id] = value;
    }
  }
  for (const key of ["ignore", "boundaries", "tests"] as const) {
    const v = obj[key];
    if (v === undefined) continue;
    if (!Array.isArray(v) || !v.every((x) => typeof x === "string")) throw new UserError(`${name}: "${key}" must be a list of path patterns.`);
    config[key] = v;
  }
  if (obj.learn !== undefined) {
    if (typeof obj.learn !== "boolean") throw new UserError(`${name}: "learn" must be true or false.`);
    config.learn = obj.learn;
  }
  return config;
}

/**
 * Minimal glob matching on forward-slash paths: `**` any depth, `*` within a segment, `?` one character.
 * A pattern without a slash matches a file or folder name anywhere ("dist" or "*.gen.ts").
 */
export function globToRegExp(pattern: string): RegExp {
  let p = pattern.trim().replace(/^\.\//, "");
  const anywhere = !p.includes("/");
  if (p.endsWith("/")) p += "**";
  let re = "";
  for (let i = 0; i < p.length; i++) {
    const c = p[i] as string;
    if (c === "*" && p[i + 1] === "*") {
      const slash = p[i + 2] === "/";
      re += slash ? "(?:.*/)?" : ".*";
      i += slash ? 2 : 1;
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(anywhere ? `(?:^|/)${re}(?:/|$)` : `^${re}(?:/|$)`);
}

export const matchesAny = (path: string, patterns: readonly RegExp[]) => patterns.some((re) => re.test(path));

const TEST_PATTERNS = [
  /(?:^|\/)(?:__tests__|__mocks__|tests?|specs?|e2e|fixtures)\//,
  /\.(?:test|spec|stories|bench)\.[cm]?[jt]sx?$/,
  /(?:^|\/)(?:test_[^/]*|[^/]*_test|conftest)\.py$/,
];
const BOUNDARY_PATTERNS = [/(?:^|\/)(?:bin|scripts?|cli)\//, /(?:^|\/)cli\.[cm]?[jt]sx?$/, /(?:^|\/)(?:cli|__main__|manage)\.py$/, /(?:^|\/)_?(?:commands?|cli)\/[^/]*\.py$/];

export function isTestPath(path: string, config: Config): boolean {
  return matchesAny(path, TEST_PATTERNS) || matchesAny(path, config.tests.map(globToRegExp));
}

/** Scripts that are run directly read their arguments or set the exit code themselves. */
const SCRIPT_MARKERS = /\bprocess\.(?:argv|exit\s*\(|exitCode\s*=)|\bsys\.(?:argv|exit\s*\()|^if __name__ == ["']__main__["']:|^\s*(?:import|from)\s+(?:argparse|click|typer|fire|docopt)\b/m;

/** Entry points: CLI folders, bin scripts, files with a shebang or script markers, and configured boundaries. */
export function isBoundaryPath(path: string, text: string, config: Config): boolean {
  return text.startsWith("#!") || SCRIPT_MARKERS.test(text) || matchesAny(path, BOUNDARY_PATTERNS) || matchesAny(path, config.boundaries.map(globToRegExp));
}
