import { createHmac, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { join } from "node:path";
import { loadEnvFile } from "node:process";
import * as sandcastle from "@ai-hero/sandcastle";
import { docker } from "@ai-hero/sandcastle/sandboxes/docker";

try {
  loadEnvFile(".sandcastle/.env");
} catch {
  // Env vars may already be supplied by the host process or deployment platform.
}

const LINEAR_GRAPHQL_ENDPOINT = "https://api.linear.app/graphql";
const PORT = Number(process.env.SANDCASTLE_LINEAR_PORT || 8787);
const DELIVERY_STORE_PATH = join(
  process.cwd(),
  ".sandcastle",
  "linear-deliveries.json",
);

const hooks = {
  sandbox: { onSandboxReady: [{ command: "npm install" }] },
};

const copyToWorktree = ["node_modules"];
const activeIssues = new Map<string, Promise<void>>();

const requiredEnv = (name: string): string => {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
};

const config = {
  apiKey: requiredEnv("LINEAR_API_KEY"),
  webhookSecret: requiredEnv("LINEAR_WEBHOOK_SECRET"),
  teamKey: requiredEnv("LINEAR_TEAM_KEY"),
  inProgressStatus: process.env.LINEAR_IN_PROGRESS_STATUS || "In Progress",
  doneStatus: process.env.LINEAR_DONE_STATUS || "Done",
  agentUserId: process.env.LINEAR_AGENT_USER_ID || undefined,
};

async function graphql<T extends object>(
  query: string,
  variables: Record<string, unknown>,
): Promise<T> {
  const response = await fetch(LINEAR_GRAPHQL_ENDPOINT, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: config.apiKey,
    },
    body: JSON.stringify({ query, variables }),
  });

  if (!response.ok) {
    throw new Error(
      `Linear GraphQL request failed: ${response.status} ${response.statusText}`,
    );
  }

  const body = (await response.json()) as {
    data?: T;
    errors?: Array<{ message: string }>;
  };

  if (body.errors?.length) {
    throw new Error(
      `Linear GraphQL error: ${body.errors.map((e) => e.message).join("; ")}`,
    );
  }

  if (!body.data) {
    throw new Error("Linear GraphQL response did not include data");
  }

  return body.data;
}

type LinearIssue = {
  id: string;
  identifier: string;
  title: string;
  state: { name: string };
  team: { key: string };
};

const getIssue = async (id: string): Promise<LinearIssue> => {
  const data = await graphql<{ issue: LinearIssue | null }>(
    `
      query Issue($id: String!) {
        issue(id: $id) {
          id
          identifier
          title
          state {
            name
          }
          team {
            key
          }
        }
      }
    `,
    { id },
  );

  if (!data.issue) {
    throw new Error(`Linear issue not found: ${id}`);
  }

  return data.issue;
};

const addComment = async (issueId: string, body: string): Promise<void> => {
  await graphql(
    `
      mutation CommentCreate($input: CommentCreateInput!) {
        commentCreate(input: $input) {
          success
        }
      }
    `,
    { input: { issueId, body } },
  );
};

const updateIssue = async (
  id: string,
  input: Record<string, unknown>,
): Promise<void> => {
  await graphql(
    `
      mutation IssueUpdate($id: String!, $input: IssueUpdateInput!) {
        issueUpdate(id: $id, input: $input) {
          success
        }
      }
    `,
    { id, input },
  );
};

const findWorkflowStateId = async (statusName: string): Promise<string> => {
  const data = await graphql<{
    teams: {
      nodes: Array<{ states: { nodes: Array<{ id: string; name: string }> } }>;
    };
  }>(
    `
      query TeamStates($teamKey: String!) {
        teams(filter: { key: { eq: $teamKey } }, first: 1) {
          nodes {
            states {
              nodes {
                id
                name
              }
            }
          }
        }
      }
    `,
    { teamKey: config.teamKey },
  );

  const team = data.teams.nodes[0];
  if (!team) {
    throw new Error(`Linear team not found: ${config.teamKey}`);
  }

  const state = team.states.nodes.find(
    (candidate) => candidate.name === statusName,
  );
  if (!state) {
    throw new Error(`Linear workflow status not found: ${statusName}`);
  }

  return state.id;
};

const moveIssueToStatus = async (
  id: string,
  statusName: string,
): Promise<void> => {
  const stateId = await findWorkflowStateId(statusName);
  await updateIssue(id, { stateId });
};

const verifyLinearSignature = (
  rawBody: Buffer,
  signatureHeader: string | undefined,
): boolean => {
  if (!signatureHeader) return false;
  const expected = createHmac("sha256", config.webhookSecret)
    .update(rawBody)
    .digest();
  let actual: Buffer;
  try {
    actual = Buffer.from(signatureHeader, "hex");
  } catch {
    return false;
  }
  return actual.length === expected.length && timingSafeEqual(actual, expected);
};

const readRawBody = (request: AsyncIterable<Buffer>): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    (async () => {
      try {
        for await (const chunk of request) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        resolve(Buffer.concat(chunks));
      } catch (error) {
        reject(error);
      }
    })();
  });

const loadDeliveries = async (): Promise<Set<string>> => {
  if (!existsSync(DELIVERY_STORE_PATH)) return new Set();
  try {
    const content = await readFile(DELIVERY_STORE_PATH, "utf-8");
    const parsed = JSON.parse(content) as unknown;
    return new Set(
      Array.isArray(parsed)
        ? parsed.filter((v): v is string => typeof v === "string")
        : [],
    );
  } catch {
    return new Set();
  }
};

const saveDelivery = async (deliveryId: string): Promise<void> => {
  const deliveries = await loadDeliveries();
  deliveries.add(deliveryId);
  await writeFile(
    DELIVERY_STORE_PATH,
    JSON.stringify([...deliveries].slice(-500), null, 2),
  );
};

const slugify = (value: string): string =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 48);

const branchForIssue = (issue: LinearIssue): string =>
  `sandcastle/linear-${issue.identifier}-${slugify(issue.title)}`;

const shouldHandlePayload = (
  payload: {
    action?: string;
    webhookTimestamp?: number;
    data?: {
      id?: string;
      identifier?: string;
      team?: { key?: string };
      state?: { name?: string };
    };
    updatedFrom?: { state?: { name?: string } };
  },
  headers: IncomingHttpHeaders,
): payload is {
  action: string;
  webhookTimestamp: number;
  data: {
    id: string;
    identifier?: string;
    team: { key: string };
    state: { name: string };
  };
  updatedFrom?: { state?: { name?: string } };
} => {
  if (headers["linear-event"] !== "Issue") return false;
  if (payload.action !== "update") return false;
  if (Math.abs(Date.now() - (payload.webhookTimestamp ?? 0)) > 60_000)
    return false;
  if (payload.data?.team?.key !== config.teamKey) return false;
  if (payload.data?.state?.name !== config.inProgressStatus) return false;
  if (payload.updatedFrom?.state?.name === config.inProgressStatus)
    return false;
  return typeof payload.data?.id === "string";
};

const processIssue = async (issueId: string): Promise<void> => {
  const issue = await getIssue(issueId);
  const branch = branchForIssue(issue);

  if (config.agentUserId) {
    await updateIssue(issue.id, { assigneeId: config.agentUserId });
  }

  await addComment(
    issue.id,
    `Sandcastle started work on branch \`${branch}\`.`,
  );

  try {
    const result = await sandcastle.run({
      hooks,
      copyToWorktree,
      sandbox: docker(),
      branchStrategy: { type: "branch", branch },
      name: `linear-${issue.identifier}`,
      maxIterations: 100,
      agent: sandcastle.claudeCode("claude-sonnet-4-6"),
      promptFile: "./.sandcastle/implement-prompt.md",
      promptArgs: {
        TASK_ID: issue.identifier,
        ISSUE_TITLE: issue.title,
        BRANCH: branch,
      },
    });

    if (result.commits.length === 0) {
      await addComment(
        issue.id,
        "Sandcastle finished without producing commits. Leaving this issue open.",
      );
      return;
    }

    await moveIssueToStatus(issue.id, config.doneStatus);
    await addComment(
      issue.id,
      `Completed by Sandcastle on branch \`${branch}\`.\n\nCommits:\n${result.commits
        .map((commit) => `- ${commit.sha}`)
        .join("\n")}`,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await addComment(
      issue.id,
      `Sandcastle could not complete this issue.\n\n${message}`,
    );
  }
};

const enqueueIssue = (issueId: string): boolean => {
  if (activeIssues.has(issueId)) return false;

  const promise = processIssue(issueId).finally(() => {
    activeIssues.delete(issueId);
  });
  activeIssues.set(issueId, promise);
  promise.catch((error) => {
    console.error(error instanceof Error ? error.stack : error);
  });
  return true;
};

const server = createServer(async (request, response) => {
  if (request.method !== "POST" || request.url !== "/linear/webhook") {
    response.writeHead(404);
    response.end("Not found");
    return;
  }

  const rawBody = await readRawBody(request);
  if (
    !verifyLinearSignature(
      rawBody,
      request.headers["linear-signature"] as string | undefined,
    )
  ) {
    response.writeHead(401);
    response.end("Invalid Linear signature");
    return;
  }

  const payload = JSON.parse(rawBody.toString("utf-8"));
  if (!shouldHandlePayload(payload, request.headers)) {
    response.writeHead(200);
    response.end("Ignored");
    return;
  }

  const deliveryId = request.headers["linear-delivery"];
  if (typeof deliveryId === "string") {
    const deliveries = await loadDeliveries();
    if (deliveries.has(deliveryId)) {
      response.writeHead(200);
      response.end("Duplicate delivery");
      return;
    }
    await saveDelivery(deliveryId);
  }

  if (!enqueueIssue(payload.data.id)) {
    response.writeHead(200);
    response.end("Issue already processing");
    return;
  }

  response.writeHead(200);
  response.end("Accepted");
});

server.listen(PORT, () => {
  console.log(
    `Sandcastle Linear webhook worker listening on http://localhost:${PORT}/linear/webhook`,
  );
});
