// GitHub Action for fixslop. Uses only Node built-ins, git and the GitHub REST API.
// Posts each finding as an inline review comment (with a ```suggestion block when there's a fix),
// never posts the same finding twice, and keeps one summary comment up to date.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SUMMARY_MARKER = "<!-- fixslop:summary -->";
const BIN = fileURLToPath(new URL("../dist/src/bin.js", import.meta.url));
const env = (name) => (process.env[`INPUT_${name}`] ?? "").trim();
const workspace = process.env.GITHUB_WORKSPACE ?? process.cwd();
const event = process.env.GITHUB_EVENT_PATH ? JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8")) : {};
const pr = event.pull_request;

const base = env("BASE") || pr?.base?.sha;
if (!base) fail("No base commit: this isn't a pull_request event. Set the `base` input (for example `base: main`).");

const args = ["--base", base, "--json"];
if (env("ONLY")) args.push("--only", env("ONLY"));
let report;
try {
  const out = execFileSync(process.execPath, [BIN, ...args], { cwd: workspace, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  report = JSON.parse(out);
} catch (err) {
  // Exit code 1 means "findings remain"; stdout still has the report.
  if (err.status === 1 && err.stdout) report = JSON.parse(err.stdout);
  else {
    const message = String(err.stderr || err.message).trim();
    const hint = /not a commit|merge-base|base/.test(message) ? " Check out with `fetch-depth: 0` so the base commit is available." : "";
    fail(`${message}${hint}`);
  }
}

const findings = report.findings;
const safe = findings.filter((f) => f.kind === "safe").length;
output("findings", String(findings.length));
output("safe", String(safe));
console.log(`fixslop: ${findings.length} finding(s), ${safe} safe to fix, ${report.linesInScope} changed line(s) scanned.`);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summaryMarkdown(findings, safe)}\n`);

if (pr) {
  const [owner, repo] = process.env.GITHUB_REPOSITORY.split("/");
  const api = github(owner, repo);
  // Review comments are anchored to the head commit; line numbers only match when that's what's checked out.
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: workspace, encoding: "utf8" }).trim();
  if (env("REVIEW_COMMENTS") !== "false" && head !== pr.head.sha) {
    console.log(
      `::warning title=fixslop::Checked out ${head.slice(0, 7)}, not the pull request head ${pr.head.sha.slice(0, 7)}, so inline comments are skipped. ` +
        "Use actions/checkout with `ref: ${{ github.event.pull_request.head.sha }}` and `fetch-depth: 0`.",
    );
  } else if (env("REVIEW_COMMENTS") !== "false") await postReview(api, pr, findings);
  if (env("SUMMARY_COMMENT") !== "false") await upsertSummary(api, pr.number, findings, safe);
}
if (env("FAIL_ON_FINDINGS") === "true" && findings.length > 0) fail(`${findings.length} finding(s) left. Run \`npx fixslop --fix\` locally to apply the safe ones.`);

/** One review with every finding that isn't already on the pull request. */
async function postReview(api, pr, list) {
  const hunks = diffHunks(base, pr.head?.sha ?? "HEAD");
  const existing = await paginate(api, `/pulls/${pr.number}/comments?per_page=100`);
  const seen = new Set(existing.flatMap((c) => [...(c.body ?? "").matchAll(/<!-- fixslop:([0-9a-f]{12}) -->/g)].map((m) => m[1])));
  const comments = [];
  for (const f of list) {
    const id = fingerprint(f);
    if (seen.has(id)) continue;
    const range = commentRange(f, hunks.get(f.file) ?? []);
    if (!range) continue; // outside the diff GitHub shows; the summary still lists it
    comments.push({ path: f.file, side: "RIGHT", line: range.end, ...(range.start < range.end ? { start_line: range.start, start_side: "RIGHT" } : {}), body: commentBody(f, id, range.withSuggestion) });
  }
  if (comments.length === 0) return console.log("fixslop: no new review comments to post.");
  await api(`/pulls/${pr.number}/reviews`, {
    method: "POST",
    body: { commit_id: pr.head.sha, event: "COMMENT", body: `fixslop found ${comments.length} new leftover(s). Safe fixes can be applied locally with \`npx fixslop --fix\`.`, comments },
  });
  console.log(`fixslop: posted ${comments.length} review comment(s).`);
}

function commentBody(f, id, withSuggestion) {
  const label = f.kind === "safe" ? "safe fix" : f.kind;
  const parts = [`<!-- fixslop:${id} -->`, `**fixslop · ${f.message}** _(${label})_`, "", f.reason];
  if (withSuggestion && f.replacement !== undefined) {
    const text = f.replacement.replace(/\r?\n$/, "");
    const fence = text.includes("```") ? "````" : "```";
    parts.push("", `${fence}suggestion`, ...(text === "" ? [] : [text]), fence);
  }
  parts.push("", `<sub>Not useful here? Add \`// fixslop-ignore ${f.detector}\` above the line.</sub>`);
  return parts.join("\n");
}

/**
 * GitHub only accepts comments on lines inside the diff. A suggestion must cover exactly the finding's lines,
 * so it's attached only when the whole range sits in one hunk; otherwise the comment goes on the first visible line.
 */
function commentRange(f, fileHunks) {
  const hunk = fileHunks.find((h) => f.line >= h.start && f.endLine <= h.end);
  if (hunk) return { start: f.line, end: f.endLine, withSuggestion: true };
  for (let l = f.line; l <= f.endLine; l++) if (fileHunks.some((h) => l >= h.start && l <= h.end)) return { start: l, end: l, withSuggestion: false };
  return undefined;
}

/** New-side line ranges of each hunk, with the 3 lines of context GitHub's diff view shows. */
function diffHunks(from, to) {
  const diff = execFileSync("git", ["-c", "core.quotePath=false", "diff", "--unified=3", "--no-color", "--no-ext-diff", from, to], { cwd: workspace, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  const out = new Map();
  let file;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) {
      const target = line.slice(4).trim();
      file = target === "/dev/null" ? undefined : target.replace(/^b\//, "");
      if (file && !out.has(file)) out.set(file, []);
    }
    const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (m && file) {
      const start = Number(m[1]);
      const count = m[2] === undefined ? 1 : Number(m[2]);
      if (count > 0) out.get(file).push({ start, end: start + count - 1 });
    }
  }
  return out;
}

/** Stable across line shifts: the detector, the file and the text of the flagged lines. */
function fingerprint(f) {
  let text = "";
  try {
    text = readFileSync(`${workspace}/${f.file}`, "utf8").split(/\r?\n/).slice(f.line - 1, f.endLine).map((l) => l.trim()).join("\n");
  } catch {
    // An unreadable file still gets a stable fingerprint from detector, path and message.
  }
  return createHash("sha1").update(`${f.detector}\0${f.file}\0${text}\0${f.message}`).digest("hex").slice(0, 12);
}

async function upsertSummary(api, number, list, safeCount) {
  const run = `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`;
  const body = `${SUMMARY_MARKER}\n${summaryMarkdown(list, safeCount)}\n\n<sub>[fixslop run](${run}) · updated on every push</sub>\n`;
  const comments = await paginate(api, `/issues/${number}/comments?per_page=100`);
  const mine = comments.find((c) => c.body?.includes(SUMMARY_MARKER));
  if (mine) await api(`/issues/comments/${mine.id}`, { method: "PATCH", body: { body } });
  else await api(`/issues/${number}/comments`, { method: "POST", body: { body } });
}

function summaryMarkdown(list, safeCount) {
  if (list.length === 0) return "### fixslop\n\nNo AI leftovers in the changed lines. ✨";
  const rows = list.map((f) => `| \`${f.file}:${f.line}\` | ${f.message.replace(/\|/g, "\\|")} | ${f.kind === "safe" ? "safe fix" : f.kind} |`);
  return [
    "### fixslop",
    "",
    `**${list.length} finding${list.length === 1 ? "" : "s"}** in the changed lines${safeCount ? `, ${safeCount} safe to fix` : ""}.`,
    "",
    "| Where | What | Fix |",
    "|---|---|---|",
    ...rows,
    "",
    safeCount ? `Apply the safe fixes locally with \`npx fixslop --fix\`, or accept the suggestions inline.` : "Review the comments inline.",
  ].join("\n");
}

function github(owner, repo) {
  const base = `${process.env.GITHUB_API_URL ?? "https://api.github.com"}/repos/${owner}/${repo}`;
  return async (path, { method = "GET", body } = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      const hint = res.status === 403 ? " Add `permissions: pull-requests: write` to the workflow (pull requests from forks get a read-only token)." : "";
      fail(`GitHub API ${method} ${path} failed: ${res.status} ${await res.text()}${hint}`);
    }
    return res.status === 204 ? undefined : { data: await res.json(), link: res.headers.get("link") ?? "" };
  };
}

async function paginate(api, path) {
  const items = [];
  let next = path;
  while (next) {
    const res = await api(next);
    items.push(...res.data);
    const m = /<[^>]*\/repos\/[^/]+\/[^/]+(\/[^>]+)>;\s*rel="next"/.exec(res.link);
    next = m ? m[1] : undefined;
  }
  return items;
}

function output(name, value) {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

function fail(message) {
  console.error(`::error title=fixslop::${message}`);
  process.exit(1);
}
