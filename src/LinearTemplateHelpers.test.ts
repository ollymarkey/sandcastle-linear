import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

const templateDir = join(
  process.cwd(),
  "src",
  "templates",
  "linear-webhook-worker",
);

const importTemplateModule = async <T>(filename: string): Promise<T> =>
  (await import(pathToFileURL(join(templateDir, filename)).href)) as T;

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Linear webhook template helpers", () => {
  it("verifies Linear webhook signatures with the raw body", async () => {
    const { verifyLinearSignature } = await importTemplateModule<{
      verifyLinearSignature: (
        rawBody: Buffer,
        signatureHeader: string,
        secret: string,
      ) => boolean;
    }>("linear-webhook.mjs");

    const rawBody = Buffer.from(JSON.stringify({ data: { id: "issue-id" } }));
    const signature = createHmac("sha256", "secret")
      .update(rawBody)
      .digest("hex");

    expect(verifyLinearSignature(rawBody, signature, "secret")).toBe(true);
    expect(verifyLinearSignature(rawBody, signature, "wrong-secret")).toBe(
      false,
    );
    expect(verifyLinearSignature(rawBody, "bad-signature", "secret")).toBe(
      false,
    );
  });

  it("rejects stale webhook timestamps", async () => {
    const { isFreshWebhook } = await importTemplateModule<{
      isFreshWebhook: (webhookTimestamp: number, now?: number) => boolean;
    }>("linear-webhook.mjs");

    expect(isFreshWebhook(10_000, 20_000)).toBe(true);
    expect(isFreshWebhook(10_000, 80_001)).toBe(false);
  });

  it("filters issue events to configured team and In Progress transition", async () => {
    const { shouldHandleIssueEvent } = await importTemplateModule<{
      shouldHandleIssueEvent: (
        payload: unknown,
        headers: Record<string, string>,
        config: { teamKey: string; inProgressStatus: string },
      ) => boolean;
    }>("linear-webhook.mjs");

    const payload = {
      action: "update",
      data: {
        id: "issue-id",
        team: { key: "ENG" },
        state: { name: "In Progress" },
      },
      updatedFrom: { state: { name: "Todo" } },
    };

    expect(
      shouldHandleIssueEvent(
        payload,
        { "linear-event": "Issue" },
        {
          teamKey: "ENG",
          inProgressStatus: "In Progress",
        },
      ),
    ).toBe(true);

    expect(
      shouldHandleIssueEvent(
        payload,
        { "linear-event": "Comment" },
        {
          teamKey: "ENG",
          inProgressStatus: "In Progress",
        },
      ),
    ).toBe(false);

    expect(
      shouldHandleIssueEvent(
        {
          ...payload,
          updatedFrom: { state: { name: "In Progress" } },
        },
        { "linear-event": "Issue" },
        { teamKey: "ENG", inProgressStatus: "In Progress" },
      ),
    ).toBe(false);
  });

  it("dedupes Linear delivery IDs across store reloads", async () => {
    const { DeliveryStore } = await importTemplateModule<{
      DeliveryStore: new (path: string) => {
        has(deliveryId: string): Promise<boolean>;
        add(deliveryId: string): Promise<void>;
      };
    }>("linear-webhook.mjs");

    const dir = await mkdtemp(join(tmpdir(), "linear-deliveries-"));
    const storePath = join(dir, "deliveries.json");

    try {
      const store = new DeliveryStore(storePath);
      expect(await store.has("delivery-1")).toBe(false);
      await store.add("delivery-1");
      expect(await store.has("delivery-1")).toBe(true);

      const reloadedStore = new DeliveryStore(storePath);
      expect(await reloadedStore.has("delivery-1")).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("Linear client template helper", () => {
  it("throws GraphQL errors instead of accepting a partial 200 response", async () => {
    const { graphql } = await importTemplateModule<{
      graphql: (
        query: string,
        variables?: Record<string, unknown>,
        apiKey?: string,
      ) => Promise<unknown>;
    }>("linear-client.mjs");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({ errors: [{ message: "Bad query" }] }),
      })),
    );

    await expect(graphql("query", {}, "lin-api-key")).rejects.toThrow(
      "Linear GraphQL error: Bad query",
    );
  });

  it("fetches and renders issue details", async () => {
    const { getIssue, renderIssueMarkdown } = await importTemplateModule<{
      getIssue: (
        id: string,
        config: { apiKey: string; teamKey: string },
      ) => Promise<{
        identifier: string;
        title: string;
        url: string;
        priority: number;
        description: string;
        team: { key: string };
        state: { name: string };
        comments: {
          nodes: Array<{
            body: string;
            createdAt: string;
            user: { displayName: string };
          }>;
        };
      }>;
      renderIssueMarkdown: (issue: unknown) => string;
    }>("linear-client.mjs");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          data: {
            issue: {
              id: "uuid",
              identifier: "ENG-123",
              title: "Fix auth",
              description: "Details",
              url: "https://linear.app/acme/issue/ENG-123",
              priority: 2,
              team: { key: "ENG", name: "Engineering" },
              state: { id: "state", name: "In Progress" },
              assignee: null,
              comments: {
                nodes: [
                  {
                    body: "Comment body",
                    createdAt: "2026-05-03T00:00:00.000Z",
                    user: { displayName: "Olive" },
                  },
                ],
              },
            },
          },
        }),
      })),
    );

    const issue = await getIssue("ENG-123", {
      apiKey: "lin-api-key",
      teamKey: "ENG",
    });
    const markdown = renderIssueMarkdown(issue);

    expect(issue.identifier).toBe("ENG-123");
    expect(markdown).toContain("# ENG-123: Fix auth");
    expect(markdown).toContain("Comment body");
  });

  it("updates assignment, comments, and moves issues by status name", async () => {
    const { addComment, assignIssue, moveIssueToStatus } =
      await importTemplateModule<{
        addComment: (
          issueId: string,
          body: string,
          config: { apiKey: string; teamKey: string },
        ) => Promise<unknown>;
        assignIssue: (
          id: string,
          assigneeId: string,
          config: { apiKey: string; teamKey: string },
        ) => Promise<unknown>;
        moveIssueToStatus: (
          id: string,
          statusName: string,
          config: { apiKey: string; teamKey: string },
        ) => Promise<unknown>;
      }>("linear-client.mjs");

    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { query: string };
      if (body.query.includes("TeamStates")) {
        return {
          ok: true,
          json: async () => ({
            data: {
              teams: {
                nodes: [
                  {
                    states: {
                      nodes: [
                        { id: "done-state", name: "Done", type: "completed" },
                      ],
                    },
                  },
                ],
              },
            },
          }),
        };
      }

      if (body.query.includes("CommentCreate")) {
        return {
          ok: true,
          json: async () => ({
            data: {
              commentCreate: { success: true, comment: { id: "comment-id" } },
            },
          }),
        };
      }

      return {
        ok: true,
        json: async () => ({
          data: {
            issueUpdate: {
              success: true,
              issue: { id: "issue-id", identifier: "ENG-123", title: "Fix" },
            },
          },
        }),
      };
    });

    vi.stubGlobal("fetch", fetchMock);
    const config = { apiKey: "lin-api-key", teamKey: "ENG" };

    await assignIssue("issue-id", "user-id", config);
    await addComment("issue-id", "Started", config);
    await moveIssueToStatus("issue-id", "Done", config);

    expect(fetchMock).toHaveBeenCalledTimes(4);
    const updateBodies = fetchMock.mock.calls.map(([, init]) =>
      JSON.parse(String((init as RequestInit).body)),
    );
    expect(JSON.stringify(updateBodies)).toContain('"assigneeId":"user-id"');
    expect(JSON.stringify(updateBodies)).toContain('"stateId":"done-state"');
    expect(JSON.stringify(updateBodies)).toContain("Started");
  });
});
