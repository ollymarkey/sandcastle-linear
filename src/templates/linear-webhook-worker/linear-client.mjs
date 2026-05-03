import { loadEnvFile } from "node:process";

const LINEAR_GRAPHQL_ENDPOINT = "https://api.linear.app/graphql";

try {
  loadEnvFile(".sandcastle/.env");
} catch {
  // Env vars may already be supplied by the host process, sandbox, or deployment platform.
}

const requiredEnv = (name) => {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
};

export const linearConfigFromEnv = () => ({
  apiKey: requiredEnv("LINEAR_API_KEY"),
  teamKey: requiredEnv("LINEAR_TEAM_KEY"),
  inProgressStatus: process.env.LINEAR_IN_PROGRESS_STATUS || "In Progress",
  doneStatus: process.env.LINEAR_DONE_STATUS || "Done",
  agentUserId: process.env.LINEAR_AGENT_USER_ID || undefined,
});

export const graphql = async (
  query,
  variables = {},
  apiKey = requiredEnv("LINEAR_API_KEY"),
) => {
  const response = await fetch(LINEAR_GRAPHQL_ENDPOINT, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: apiKey,
    },
    body: JSON.stringify({ query, variables }),
  });

  if (!response.ok) {
    throw new Error(
      `Linear GraphQL request failed: ${response.status} ${response.statusText}`,
    );
  }

  const body = await response.json();
  if (body.errors?.length) {
    const message = body.errors.map((error) => error.message).join("; ");
    throw new Error(`Linear GraphQL error: ${message}`);
  }

  return body.data;
};

export const getIssue = async (id, config = linearConfigFromEnv()) => {
  const data = await graphql(
    `
      query Issue($id: String!) {
        issue(id: $id) {
          id
          identifier
          title
          description
          url
          priority
          team {
            key
            name
          }
          state {
            id
            name
            type
          }
          assignee {
            id
            name
            displayName
          }
          comments(first: 50) {
            nodes {
              body
              createdAt
              user {
                name
                displayName
              }
            }
          }
        }
      }
    `,
    { id },
    config.apiKey,
  );

  if (!data.issue) {
    throw new Error(`Linear issue not found: ${id}`);
  }

  return data.issue;
};

export const findWorkflowStateId = async (
  statusName,
  config = linearConfigFromEnv(),
) => {
  const data = await graphql(
    `
      query TeamStates($teamKey: String!) {
        teams(filter: { key: { eq: $teamKey } }, first: 1) {
          nodes {
            states {
              nodes {
                id
                name
                type
              }
            }
          }
        }
      }
    `,
    { teamKey: config.teamKey },
    config.apiKey,
  );

  const team = data.teams.nodes[0];
  if (!team) {
    throw new Error(`Linear team not found: ${config.teamKey}`);
  }

  const state = team.states.nodes.find(
    (candidate) => candidate.name === statusName,
  );
  if (!state) {
    throw new Error(
      `Linear workflow status not found for ${config.teamKey}: ${statusName}`,
    );
  }

  return state.id;
};

export const updateIssue = async (
  id,
  input,
  config = linearConfigFromEnv(),
) => {
  const data = await graphql(
    `
      mutation IssueUpdate($id: String!, $input: IssueUpdateInput!) {
        issueUpdate(id: $id, input: $input) {
          success
          issue {
            id
            identifier
            title
            state {
              id
              name
            }
            assignee {
              id
              name
              displayName
            }
          }
        }
      }
    `,
    { id, input },
    config.apiKey,
  );

  if (!data.issueUpdate.success) {
    throw new Error(`Linear issue update failed: ${id}`);
  }

  return data.issueUpdate.issue;
};

export const addComment = async (
  issueId,
  body,
  config = linearConfigFromEnv(),
) => {
  const data = await graphql(
    `
      mutation CommentCreate($input: CommentCreateInput!) {
        commentCreate(input: $input) {
          success
          comment {
            id
            body
          }
        }
      }
    `,
    { input: { issueId, body } },
    config.apiKey,
  );

  if (!data.commentCreate.success) {
    throw new Error(`Linear comment create failed: ${issueId}`);
  }

  return data.commentCreate.comment;
};

export const assignIssue = async (
  id,
  assigneeId,
  config = linearConfigFromEnv(),
) => updateIssue(id, { assigneeId }, config);

export const moveIssueToStatus = async (
  id,
  statusName,
  config = linearConfigFromEnv(),
) => {
  const stateId = await findWorkflowStateId(statusName, config);
  return updateIssue(id, { stateId }, config);
};

export const listReadyIssues = async (config = linearConfigFromEnv()) => {
  const data = await graphql(
    `
      query ReadyIssues($teamKey: String!, $statusName: String!) {
        issues(
          first: 50
          filter: {
            team: { key: { eq: $teamKey } }
            state: { name: { eq: $statusName } }
          }
          orderBy: updatedAt
        ) {
          nodes {
            id
            identifier
            title
            url
            priority
            state {
              name
            }
            assignee {
              name
              displayName
            }
          }
        }
      }
    `,
    { teamKey: config.teamKey, statusName: config.inProgressStatus },
    config.apiKey,
  );

  return data.issues.nodes;
};

export const renderIssueMarkdown = (issue) => {
  const assignee =
    issue.assignee?.displayName || issue.assignee?.name || "Unassigned";
  const comments = issue.comments?.nodes ?? [];
  const renderedComments = comments.length
    ? comments
        .map((comment) => {
          const author =
            comment.user?.displayName || comment.user?.name || "Unknown";
          return `## Comment by ${author} at ${comment.createdAt}\n\n${comment.body}`;
        })
        .join("\n\n")
    : "No comments.";

  return `# ${issue.identifier}: ${issue.title}

URL: ${issue.url}
Team: ${issue.team.key}
Status: ${issue.state.name}
Assignee: ${assignee}
Priority: ${issue.priority ?? "None"}

## Description

${issue.description || "No description."}

## Comments

${renderedComments}
`;
};
