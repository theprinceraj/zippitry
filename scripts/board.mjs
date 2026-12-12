#!/usr/bin/env node
// Keeps the Zippitry project board in sync for the moves GitHub's built-in
// project workflows cannot make. Requires `gh` logged in with the `project` scope.
//
//   node scripts/board.mjs ready              list Ready issues, milestone order
//   node scripts/board.mjs start <issue>      set the issue's status to In progress
//   node scripts/board.mjs promote [--dry-run]
//       move open Backlog issues to Ready when every issue under their
//       "## Depends on" heading is closed

import { execFileSync } from "node:child_process";

const OWNER = "theprinceraj";
const REPO = `${OWNER}/zippitry`;
const PROJECT = "2";

function gh(args) {
  return execFileSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}
const ghJson = (args) => JSON.parse(gh(args));

function statusField() {
  const { fields } = ghJson([
    "project",
    "field-list",
    PROJECT,
    "--owner",
    OWNER,
    "--format",
    "json",
  ]);
  const field = fields.find((f) => f.name === "Status");
  if (!field) throw new Error("Project has no Status field");
  const option = (name) => {
    const o = field.options.find((x) => x.name === name);
    if (!o) throw new Error(`Status option "${name}" not found`);
    return o.id;
  };
  return { id: field.id, option };
}

function projectId() {
  return ghJson(["project", "view", PROJECT, "--owner", OWNER, "--format", "json"]).id;
}

function items() {
  return ghJson([
    "project",
    "item-list",
    PROJECT,
    "--owner",
    OWNER,
    "--limit",
    "1000",
    "--format",
    "json",
  ]).items;
}

function issues() {
  const list = ghJson([
    "issue",
    "list",
    "-R",
    REPO,
    "--state",
    "all",
    "--limit",
    "1000",
    "--json",
    "number,state,body,title,milestone",
  ]);
  return new Map(list.map((i) => [i.number, i]));
}

function dependsOn(body) {
  // `## Depends on` (scripted issues) or `### Depends on` (issue forms render labels as h3)
  const m = /^#{2,3}\s*Depends on\s*$([\s\S]*?)(?=^#{1,3}\s|(?![\s\S]))/m.exec(body ?? "");
  if (!m) return [];
  return [...m[1].matchAll(/#(\d+)/g)].map((x) => Number(x[1]));
}

function setStatus(itemId, optionName, ctx) {
  gh([
    "project",
    "item-edit",
    "--id",
    itemId,
    "--project-id",
    ctx.projectId,
    "--field-id",
    ctx.field.id,
    "--single-select-option-id",
    ctx.field.option(optionName),
  ]);
}

function issueItem(all, number) {
  return all.find((i) => i.content?.type === "Issue" && i.content?.number === number);
}

const milestoneOrder = (i) => {
  const m = /^M(\d+)/.exec(i?.milestone?.title ?? "");
  return m ? Number(m[1]) : 999;
};

const [cmd, arg] = process.argv.slice(2);
const dryRun = process.argv.includes("--dry-run");

if (cmd === "ready") {
  const byNum = issues();
  const ready = items()
    .filter((i) => i.content?.type === "Issue" && i.status === "Ready")
    .map((i) => byNum.get(i.content.number))
    .filter((i) => i && i.state === "OPEN")
    .toSorted((a, b) => milestoneOrder(a) - milestoneOrder(b) || a.number - b.number);
  if (!ready.length) console.log("No Ready issues. Run `promote` after merges.");
  for (const i of ready) console.log(`#${i.number}\t${i.milestone?.title ?? "-"}\t${i.title}`);
} else if (cmd === "start") {
  const n = Number(arg);
  if (!Number.isInteger(n)) throw new Error("usage: board.mjs start <issue-number>");
  const item = issueItem(items(), n);
  if (!item) throw new Error(`Issue #${n} is not on the board`);
  if (item.status !== "Ready") console.warn(`Warning: #${n} was "${item.status}", not Ready.`);
  if (!dryRun) setStatus(item.id, "In progress", { projectId: projectId(), field: statusField() });
  console.log(`${dryRun ? "[dry-run] " : ""}#${n} -> In progress`);
} else if (cmd === "promote") {
  const byNum = issues();
  const ctx = dryRun ? null : { projectId: projectId(), field: statusField() };
  let moved = 0;
  for (const item of items()) {
    if (item.content?.type !== "Issue" || item.status !== "Backlog") continue;
    const issue = byNum.get(item.content.number);
    if (!issue || issue.state !== "OPEN") continue;
    const deps = dependsOn(issue.body);
    const open = deps.filter((d) => byNum.get(d)?.state !== "CLOSED");
    if (open.length) continue;
    if (!dryRun) setStatus(item.id, "Ready", ctx);
    console.log(
      `${dryRun ? "[dry-run] " : ""}#${issue.number} -> Ready${deps.length ? ` (deps ${deps.map((d) => "#" + d).join(", ")} closed)` : " (no deps)"}`,
    );
    moved++;
  }
  if (!moved) console.log("Nothing to promote.");
} else {
  console.log("usage: node scripts/board.mjs <ready | start <issue> | promote [--dry-run]>");
  process.exit(cmd ? 1 : 0);
}
