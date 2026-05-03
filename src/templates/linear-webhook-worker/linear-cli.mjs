#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import {
  addComment,
  getIssue,
  listReadyIssues,
  linearConfigFromEnv,
  moveIssueToStatus,
  renderIssueMarkdown,
} from "./linear-client.mjs";

export const runCli = async (
  argv = process.argv.slice(2),
  stdout = process.stdout,
) => {
  const [command, id] = argv;
  const config = linearConfigFromEnv();

  if (command === "list-ready") {
    const issues = await listReadyIssues(config);
    stdout.write(
      JSON.stringify(
        issues.map((issue) => ({
          id: issue.identifier,
          uuid: issue.id,
          title: issue.title,
          url: issue.url,
          priority: issue.priority,
          state: issue.state?.name,
          assignee: issue.assignee?.displayName || issue.assignee?.name || null,
        })),
        null,
        2,
      ) + "\n",
    );
    return;
  }

  if (command === "view") {
    if (!id) throw new Error("Usage: linear-cli.mjs view <ISSUE_ID>");
    const issue = await getIssue(id, config);
    stdout.write(renderIssueMarkdown(issue));
    return;
  }

  if (command === "close") {
    if (!id) throw new Error("Usage: linear-cli.mjs close <ISSUE_ID>");
    const issue = await getIssue(id, config);
    await moveIssueToStatus(issue.id, config.doneStatus, config);
    await addComment(issue.id, "Completed by Sandcastle", config);
    stdout.write(`Closed ${issue.identifier}\n`);
    return;
  }

  throw new Error("Usage: linear-cli.mjs <list-ready|view|close> [ISSUE_ID]");
};

const isDirectRun = process.argv[1] === fileURLToPath(import.meta.url);
if (isDirectRun) {
  runCli().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
