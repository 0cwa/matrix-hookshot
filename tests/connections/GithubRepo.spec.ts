import { MemoryStorageProvider } from "../../src/stores/MemoryStorageProvider";
import { describe, it, expect, vi } from "vitest";
import {
  GitHubRepoConnection,
  GitHubRepoConnectionState,
} from "../../src/Connections/GithubRepo";
import { GithubInstance } from "../../src/github/GithubInstance";
import { createMessageQueue } from "../../src/messageQueue";
import { UserTokenStore } from "../../src/tokens/UserTokenStore";
import { DefaultConfig } from "../../src/config/Defaults";
import { AppserviceMock } from "../utils/AppserviceMock";
import { ApiError, ErrCode, ValidatorApiError } from "../../src/api";
import { IntentMock } from "../utils/IntentMock";
import { GitHubGrantChecker } from "../../src/github/GrantChecker";
import { GrantRejectedError } from "../../src/grants/GrantCheck";

const ROOM_ID = "!foo:bar";

const GITHUB_ORG_REPO = {
  org: "a-fake-org",
  repo: "a-fake-repo",
};

const GITHUB_ISSUE = {
  id: 1234,
  number: 1234,
  user: {
    login: "alice",
  },
  html_url: `https://github.com/${GITHUB_ORG_REPO.org}/${GITHUB_ORG_REPO.repo}/issues/1234`,
  title: "My issue",
  assignees: [],
};

const GITHUB_PULL_REQUEST = {
  id: 42,
  number: 42,
  user: { login: "alice" },
  html_url: `https://github.com/${GITHUB_ORG_REPO.org}/${GITHUB_ORG_REPO.repo}/pull/42`,
  title: "My pull request",
  labels: [],
  draft: false,
  merged: false,
  diff_url: `https://github.com/${GITHUB_ORG_REPO.org}/${GITHUB_ORG_REPO.repo}/pull/42.diff`,
};

const GITHUB_ISSUE_CREATED_PAYLOAD = {
  action: "opened",
  issue: GITHUB_ISSUE,
  repository: {
    full_name: `${GITHUB_ORG_REPO.org}/${GITHUB_ORG_REPO.repo}`,
    id: 1234,
    html_url: `https://github.com/${GITHUB_ORG_REPO.org}/${GITHUB_ORG_REPO.repo}`,
  },
};

function createConnection(
  state: Record<string, unknown> = {},
  isExistingState = false,
  tokens = {} as UserTokenStore,
  storage = new MemoryStorageProvider(),
) {
  const mq = createMessageQueue();
  mq.subscribe("*");
  const as = AppserviceMock.create();
  const intent = as.getIntentForUserId("@github:example.test");
  const mock = intent as IntentMock;
  const getEvent = vi.fn(async (_room: string, id: string) => ({
    sender: mock.userId,
    content: mock.sentEvents[Number(id.split("_")[1])]?.content ?? {},
  }));
  Object.assign(mock.underlyingClient, { getEvent });
  const githubInstance = new GithubInstance(
    "foo",
    "bar",
    new URL("https://github.com"),
  );
  const connection = new GitHubRepoConnection(
    ROOM_ID,
    as,
    intent,
    GitHubRepoConnection.validateState(
      {
        org: "a-fake-org",
        repo: "a-fake-repo",
        ...state,
      },
      isExistingState,
    ),
    tokens,
    "state_key",
    githubInstance,
    // Default config always contains GitHub
    DefaultConfig.github!,
    DefaultConfig.messaging,
    storage,
  );
  return { connection, intent: mock, as, storage, getEvent };
}

describe("GitHubRepoConnection", () => {
  describe("validateState", () => {
    it("can validate a completes state config", () => {
      GitHubRepoConnection.validateState({
        org: "foo",
        repo: "bar",
        enableHooks: ["issue", "pull_request", "release"],
        commandPrefix: "!foo",
        showIssueRoomLink: true,
        prDiff: {
          enabled: true,
          maxLines: 55,
        },
        includingLabels: ["this", "and", "that"],
        excludingLabels: ["not", "those"],
        hotlinkIssues: {
          prefix: "foo",
        },
        newIssue: {
          labels: ["this", "and", "that"],
        },
      } as GitHubRepoConnectionState as unknown as Record<string, unknown>);
    });

    it("will convert ignoredHooks for existing state", () => {
      const state = GitHubRepoConnection.validateState(
        {
          org: "foo",
          repo: "bar",
          ignoreHooks: ["issue"],
          enableHooks: ["issue", "pull_request", "release"],
          commandPrefix: "!foo",
        } as GitHubRepoConnectionState as unknown as Record<string, unknown>,
        true,
      );
      expect(state.enableHooks).not.toContain("issue");
    });

    it("will disallow invalid state", () => {
      try {
        GitHubRepoConnection.validateState({
          org: "foo",
          repo: false,
        });
      } catch (ex) {
        if (
          ex instanceof ValidatorApiError === false ||
          ex.errcode !== ErrCode.BadValue
        ) {
          throw ex;
        }
      }
    });

    it("will disallow enabledHooks to contains invalid enums if this is new state", () => {
      try {
        GitHubRepoConnection.validateState(
          {
            org: "foo",
            repo: "bar",
            enabledHooks: ["not-real"],
          },
          false,
        );
      } catch (ex) {
        if (
          ex instanceof ApiError === false ||
          ex.errcode !== ErrCode.BadValue
        ) {
          throw ex;
        }
      }
    });

    it("will allow enabledHooks to contains invalid enums if this is old state", () => {
      GitHubRepoConnection.validateState(
        {
          org: "foo",
          repo: "bar",
          enabledHooks: ["not-real"],
        },
        true,
      );
    });
  });

  describe("repository threads", () => {
    const threading = {
      issues: true,
      discussions: true,
      pullRequests: true,
      replyMode: "explicit",
    };
    const issue = {
      ...GITHUB_ISSUE,
      node_id: "I_1",
      body: "Description",
      state: "open",
    };
    const comment = {
      body: "Full text ".repeat(50),
      user: issue.user,
      node_id: "C_1",
      html_url: issue.html_url + "#comment",
    };
    const message = (body: string, root = "event_0") => ({
      sender: "@alice:example.com",
      event_id: "$local",
      type: "m.room.message",
      state_key: undefined,
      origin_server_ts: 1,
      content: {
        body,
        msgtype: "m.text" as const,
        "m.relates_to": { rel_type: "m.thread", event_id: root },
      },
    });
    it("creates a single root on concurrent first comments and reuses the stored root after reloading the connection", async () => {
      const { connection, intent, storage } = createConnection({ threading });
      const payload = { issue, comment } as never;
      await Promise.all([
        connection.onIssueCommentCreated(payload),
        connection.onIssueCommentCreated(payload),
      ]);
      expect(intent.sentEvents).toHaveLength(2);
      expect(intent.sentEvents[0].content.body).toContain(issue.body);
      expect(intent.sentEvents[1].content.body).toContain(comment.body);
      expect(intent.sentEvents[1].content["m.relates_to"]).toMatchObject({
        rel_type: "m.thread",
        event_id: "event_0",
      });
      const restarted = createConnection(
        { threading },
        false,
        undefined,
        storage,
      );
      await restarted.connection.onIssueEdited({
        issue: { ...issue, title: "New title" },
      } as never);
      expect(restarted.intent.sentEvents[0].content["m.relates_to"]).toEqual({
        rel_type: "m.replace",
        event_id: "event_0",
      });
      await restarted.connection.onIssueCommentCreated({
        issue,
        comment: { ...comment, node_id: "C_2" },
      } as never);
      expect(
        restarted.intent.sentEvents[1].content["m.relates_to"]["m.in_reply_to"]
          .event_id,
      ).toBe("event_1");
    });

    it("threads Discussion comments without a space and edits the original post", async () => {
      const { connection, intent } = createConnection({ threading });
      await connection.onDiscussion({ discussion: issue } as never);
      await connection.onDiscussion({ discussion: issue, comment } as never);
      await connection.onDiscussion({
        discussion: { ...issue, title: "Updated" },
      } as never);
      expect(
        intent.sentEvents.map((e) => e.content["m.relates_to"]?.rel_type),
      ).toEqual([undefined, "m.thread", "m.replace"]);
      expect(intent.sentEvents[2].content["m.new_content"].body).toContain(
        "Updated",
      );
    });

    it("keeps oversized Unicode comments in one thread without losing text", async () => {
      const { connection, intent } = createConnection({ threading });
      const body = "🦊".repeat(16000);
      await connection.onIssueCommentCreated({
        issue,
        comment: { ...comment, body },
      } as never);
      const replies = intent.sentEvents.slice(1);
      expect(replies.length).toBeGreaterThan(1);
      for (const { content } of replies) {
        expect(content["m.relates_to"].event_id).toBe("event_0");
        expect(Buffer.byteLength(JSON.stringify(content))).toBeLessThan(60000);
      }
      expect(replies.map((e) => e.content.body.split("\n\n")[1]).join("")).toBe(
        body,
      );
    });

    it("does not recreate a root on a failed storage read", async () => {
      const { connection, intent, storage } = createConnection({ threading });
      vi.spyOn(storage, "getGitHubThread").mockRejectedValueOnce(
        new Error("offline"),
      );
      await expect(
        connection.onIssueCreated({ issue } as never),
      ).rejects.toThrow("offline");
      intent.expectNoEvent();
    });

    it("respects label filters and leaves Matrix publishing disabled by default", async () => {
      const { connection, intent } = createConnection({
        threading: { issues: true },
        excludingLabels: ["hidden"],
      });
      await connection.onIssueCommentCreated({
        issue: { ...issue, labels: [{ name: "hidden" }] },
        comment,
      } as never);
      intent.expectNoEvent();
      await connection.onIssueCreated({ issue } as never);
      expect(
        await connection.onMessageEvent(
          message("!gh publish disabled"),
          () => true,
        ),
      ).toBe(false);
      expect(intent.sentEvents).toHaveLength(1);
    });

    it("publishes only explicit, permitted comments and drops echoes", async () => {
      const createComment = vi
        .fn()
        .mockResolvedValue({ data: { node_id: comment.node_id } });
      const tokens = {
        getOctokitForUser: vi
          .fn()
          .mockResolvedValue({ issues: { createComment } }),
      } as unknown as UserTokenStore;
      const { connection, intent } = createConnection(
        { threading },
        false,
        tokens,
      );
      Object.assign(intent.underlyingClient, { sendEvent: vi.fn() });
      await connection.onIssueCreated({ issue } as never);
      await connection.onMessageEvent(message("private"), () => true);
      await connection.onMessageEvent(
        message("!gh publish denied"),
        () => false,
      );
      await connection.onMessageEvent(
        message("!gh publish unknown", "$other"),
        () => true,
      );
      expect(createComment).not.toHaveBeenCalled();
      const request = message("!gh publish Public reply");
      await connection.onMessageEvent(request, () => true);
      await connection.onMessageEvent(request, () => true);
      expect(createComment).toHaveBeenCalledExactlyOnceWith({
        owner: GITHUB_ORG_REPO.org,
        repo: GITHUB_ORG_REPO.repo,
        issue_number: issue.number,
        body: "Public reply",
      });
      await connection.onIssueCommentCreated({ issue, comment } as never);
      expect(intent.sentEvents).toHaveLength(1);
    });

    function setupReplies(replyMode: string, commandPrefix = "!gh") {
      const createComment = vi
        .fn()
        .mockResolvedValue({ data: { node_id: comment.node_id } });
      const getOctokitForUser = vi
        .fn()
        .mockResolvedValue({ issues: { createComment } });
      const { connection, intent, getEvent } = createConnection(
        { threading: { ...threading, replyMode }, commandPrefix },
        false,
        { getOctokitForUser } as unknown as UserTokenStore,
      );
      const sendEvent = vi.fn();
      Object.assign(intent.underlyingClient, { sendEvent });
      return {
        connection,
        intent,
        createComment,
        getOctokitForUser,
        sendEvent,
        getEvent,
      };
    }

    it("rejects unknown reply modes", () => {
      expect(() => setupReplies("always")).toThrow(ValidatorApiError);
    });

    it("automatically publishes only the new text and suppresses retries and echoes", async () => {
      const { connection, intent, createComment, getOctokitForUser } =
        setupReplies("automatic");
      await connection.onIssueCreated({ issue } as never);
      const event = message(
        "> <@bob:example.com> Private context\n> More context\n\nHere is my answer",
      );
      const reply = {
        ...event,
        content: {
          ...event.content,
          "m.relates_to": {
            ...event.content["m.relates_to"],
            "m.in_reply_to": { event_id: "$previous" },
          },
        },
      };
      await connection.onMessageEvent(reply, () => true);
      await connection.onMessageEvent(reply, () => true);
      expect(getOctokitForUser).toHaveBeenCalledExactlyOnceWith(event.sender);
      expect(createComment).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          body: "Here is my answer",
          issue_number: issue.number,
        }),
      );
      await connection.onIssueCommentCreated({ issue, comment } as never);
      expect(intent.sentEvents).toHaveLength(1);
    });

    it("ignores unrelated messages, edits, commands and senders without permission", async () => {
      const { connection, getOctokitForUser } = setupReplies(
        "automatic",
        "bot",
      );
      await connection.onIssueCreated({ issue } as never);
      const event = message("Ordinary text");
      for (const content of [
        { ...event.content, "m.relates_to": undefined },
        {
          ...event.content,
          "m.relates_to": { rel_type: "m.replace", event_id: "event_0" },
        },
        { ...event.content, msgtype: "m.notice" as const },
        message("unrelated", "$elsewhere").content,
        message("!other command").content,
        message("bot unknown").content,
        message("   ").content,
      ])
        await connection.onMessageEvent({ ...event, content }, () => true);
      await connection.onMessageEvent(event, () => false);
      expect(getOctokitForUser).not.toHaveBeenCalled();
    });

    it.each(["disabled", "explicit", "automatic"])(
      "honours %s and recognises the configured prefix",
      async (replyMode) => {
        const { connection, createComment } = setupReplies(replyMode, "!repo");
        await connection.onIssueCreated({ issue } as never);
        await connection.onMessageEvent(message("ordinary"), () => true);
        expect(createComment).toHaveBeenCalledTimes(
          replyMode === "automatic" ? 1 : 0,
        );
        createComment.mockClear();
        await connection.onMessageEvent(
          { ...message("!repo publish intentional"), event_id: "$explicit" },
          () => true,
        );
        if (replyMode === "disabled")
          expect(createComment).not.toHaveBeenCalled();
        else
          expect(createComment).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ body: "intentional" }),
          );
      },
    );

    it("routes an automatic pull request reply to the matching repository only", async () => {
      const { connection, getEvent, createComment } = setupReplies("automatic");
      await connection.onPROpened({
        pull_request: GITHUB_PULL_REQUEST,
      } as never);
      const other = createConnection({
        repo: "another",
        threading: { pullRequests: true, replyMode: "automatic" },
      });
      Object.assign(other.intent.underlyingClient, {
        getEvent,
      });
      const event = message("This looks good");
      expect(await other.connection.onMessageEvent(event, () => true)).toBe(
        false,
      );
      expect(await connection.onMessageEvent(event, () => true)).toBe(true);
      expect(createComment).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          issue_number: GITHUB_PULL_REQUEST.number,
          body: event.content.body,
        }),
      );
    });

    it("rejects copied root metadata and superseded roots before looking up credentials", async () => {
      const { connection, intent, getEvent, getOctokitForUser } =
        setupReplies("automatic");
      await connection.onIssueCreated({ issue } as never);
      const content = intent.sentEvents[0].content;
      getEvent.mockResolvedValueOnce({
        sender: "@someone:example.com",
        content,
      });
      expect(
        await connection.onMessageEvent(message("private"), () => true),
      ).toBe(false);
      getEvent.mockResolvedValueOnce({ sender: intent.userId, content });
      expect(
        await connection.onMessageEvent(
          message("old thread", "$old"),
          () => true,
        ),
      ).toBe(false);
      expect(getOctokitForUser).not.toHaveBeenCalled();
    });

    it("prompts unauthenticated users to log in without publishing", async () => {
      const { connection, sendEvent, getOctokitForUser, createComment } =
        setupReplies("automatic");
      getOctokitForUser.mockResolvedValue(null);
      await connection.onIssueCreated({ issue } as never);
      await connection.onMessageEvent(message("Hello"), () => true);
      expect(createComment).not.toHaveBeenCalled();
      expect(sendEvent).toHaveBeenCalledWith(ROOM_ID, "m.reaction", {
        "m.relates_to": expect.objectContaining({
          event_id: "$local",
          key: expect.stringContaining("github login"),
        }),
      });
    });

    it("keeps Discussions and pull requests separate and posts to the Discussion node", async () => {
      const graphql = vi.fn().mockResolvedValue({
        addDiscussionComment: { comment: { id: "DC_2" } },
      });
      const tokens = {
        getOctokitForUser: vi.fn().mockResolvedValue({ graphql }),
      } as unknown as UserTokenStore;
      const { connection, intent } = createConnection(
        {
          threading: {
            discussions: true,
            pullRequests: true,
            replyMode: "automatic",
          },
        },
        false,
        tokens,
      );
      Object.assign(intent.underlyingClient, { sendEvent: vi.fn() });
      await connection.onDiscussion({ discussion: issue, comment } as never);
      await connection.onIssueCommentCreated({
        issue: { ...issue, pull_request: {} },
        comment,
      } as never);
      expect(intent.sentEvents[3].content["m.relates_to"].event_id).toBe(
        "event_2",
      );
      await connection.onMessageEvent(message("Answer"), () => true);
      expect(graphql).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          discussionId: issue.node_id,
          body: "Answer",
        }),
      );
    });
  });

  describe("onIssueCreated", () => {
    it("will handle a simple issue", async () => {
      const { connection, intent } = createConnection();
      await connection.onIssueCreated(GITHUB_ISSUE_CREATED_PAYLOAD as never);
      // Statement text.
      intent.expectEventBodyContains("**alice** created new issue", 0);
      intent.expectEventBodyContains(
        GITHUB_ISSUE_CREATED_PAYLOAD.issue.html_url,
        0,
      );
      intent.expectEventBodyContains(
        GITHUB_ISSUE_CREATED_PAYLOAD.issue.title,
        0,
      );
    });

    it("will handle assignees on issue creation", async () => {
      const { connection, intent } = createConnection();
      await connection.onIssueCreated({
        ...GITHUB_ISSUE_CREATED_PAYLOAD,
        issue: {
          ...GITHUB_ISSUE,
          assignees: [{ login: "alice" }, { login: "bob" }],
        },
      } as never);
      // Statement text.
      intent.expectEventBodyContains("**alice** created new issue", 0);
      intent.expectEventBodyContains('"My issue" assigned to alice, bob', 0);
      intent.expectEventBodyContains(
        GITHUB_ISSUE_CREATED_PAYLOAD.issue.html_url,
        0,
      );
      intent.expectEventBodyContains(
        GITHUB_ISSUE_CREATED_PAYLOAD.issue.title,
        0,
      );
    });

    it("will filter out issues not matching includingLabels.", async () => {
      const { connection, intent } = createConnection({
        includingLabels: ["include-me"],
      });
      await connection.onIssueCreated({
        ...GITHUB_ISSUE_CREATED_PAYLOAD,
        issue: {
          ...GITHUB_ISSUE,
          labels: [
            {
              name: "foo",
            },
          ],
        },
      } as never);
      // ..or issues with no labels
      await connection.onIssueCreated(GITHUB_ISSUE_CREATED_PAYLOAD as never);
      intent.expectNoEvent();
    });

    it("will filter out issues matching excludingLabels.", async () => {
      const { connection, intent } = createConnection({
        excludingLabels: ["exclude-me"],
      });
      await connection.onIssueCreated({
        ...GITHUB_ISSUE_CREATED_PAYLOAD,
        issue: {
          ...GITHUB_ISSUE,
          labels: [
            {
              name: "exclude-me",
            },
          ],
        },
      } as never);
      intent.expectNoEvent();
    });

    it("will include issues matching includingLabels.", async () => {
      const { connection, intent } = createConnection({
        includingIssues: ["include-me"],
      });
      await connection.onIssueCreated({
        ...GITHUB_ISSUE_CREATED_PAYLOAD,
        issue: {
          ...GITHUB_ISSUE,
          labels: [
            {
              name: "include-me",
            },
          ],
        },
      } as never);
      intent.expectEventBodyContains("**alice** created new issue", 0);
    });
  });

  describe("onIssueCommentCreated", () => {
    it("will handle a comment on an issue", async () => {
      const { connection, intent } = createConnection({
        enableHooks: ["issue.comment.created"],
      });
      await connection.onIssueCommentCreated({
        action: "created",
        comment: { user: { login: "alice" }, body: "This is a test comment" },
        issue: { ...GITHUB_ISSUE, labels: [] },
        repository: GITHUB_ISSUE_CREATED_PAYLOAD.repository,
        sender: { login: "alice" },
      } as never);
      intent.expectEventBodyContains("**alice**", 0);
      intent.expectEventBodyContains("This is a test comment", 0);
      intent.expectEventBodyContains(GITHUB_ISSUE.html_url, 0);
    });
  });

  describe("onIssueStateChange", () => {
    it("will handle a closed issue", async () => {
      const { connection, intent } = createConnection();
      await connection.onIssueStateChange({
        action: "closed",
        issue: { ...GITHUB_ISSUE, state: "closed", labels: [] },
        repository: GITHUB_ISSUE_CREATED_PAYLOAD.repository,
        sender: { login: "alice" },
      } as never);
      intent.expectEventBodyContains("**alice**", 0);
      intent.expectEventBodyContains("closed", 0);
      intent.expectEventBodyContains(GITHUB_ISSUE.title, 0);
    });

    it("will handle a reopened issue", async () => {
      const { connection, intent } = createConnection();
      await connection.onIssueStateChange({
        action: "reopened",
        issue: { ...GITHUB_ISSUE, state: "open", labels: [] },
        repository: GITHUB_ISSUE_CREATED_PAYLOAD.repository,
        sender: { login: "alice" },
      } as never);
      intent.expectEventBodyContains("**alice**", 0);
      intent.expectEventBodyContains("reopened", 0);
    });
  });

  describe("onIssueEdited", () => {
    it("will handle an edited issue", async () => {
      const { connection, intent } = createConnection();
      await connection.onIssueEdited({
        action: "edited",
        issue: { ...GITHUB_ISSUE, state: "open", labels: [] },
        repository: GITHUB_ISSUE_CREATED_PAYLOAD.repository,
        sender: { login: "alice" },
        changes: {},
      } as never);
      intent.expectEventBodyContains("**alice**", 0);
      intent.expectEventBodyContains("edited issue", 0);
      intent.expectEventBodyContains(GITHUB_ISSUE.title, 0);
    });
  });

  describe("onIssueLabeled", () => {
    it("will send an event for a matching label after debounce", async () => {
      const { connection, intent } = createConnection({
        includingLabels: ["include-me"],
      });
      vi.useFakeTimers();
      await connection.onIssueLabeled({
        action: "labeled",
        label: { name: "include-me" },
        issue: {
          ...GITHUB_ISSUE,
          created_at: "2020-01-01T00:00:00Z",
          labels: [{ name: "include-me", description: null, color: "#0000FF" }],
        },
        repository: GITHUB_ISSUE_CREATED_PAYLOAD.repository,
        sender: { login: "alice" },
      } as never);
      vi.runAllTimers();
      vi.useRealTimers();
      intent.expectEventBodyContains("**alice**", 0);
      intent.expectEventBodyContains("labeled issue", 0);
    });

    it("will skip events when includingLabels is not configured", async () => {
      const { connection, intent } = createConnection();
      await connection.onIssueLabeled({
        action: "labeled",
        label: { name: "any-label" },
        issue: {
          ...GITHUB_ISSUE,
          created_at: "2020-01-01T00:00:00Z",
          labels: [{ name: "any-label" }],
        },
        repository: GITHUB_ISSUE_CREATED_PAYLOAD.repository,
        sender: { login: "alice" },
      } as never);
      intent.expectNoEvent();
    });
  });

  describe("onPROpened", () => {
    it("will handle an opened PR", async () => {
      const { connection, intent } = createConnection();
      await connection.onPROpened({
        action: "opened",
        pull_request: GITHUB_PULL_REQUEST,
        repository: GITHUB_ISSUE_CREATED_PAYLOAD.repository,
        sender: { login: "alice" },
      } as never);
      intent.expectEventBodyContains("**alice**", 0);
      intent.expectEventBodyContains("opened a new PR", 0);
      intent.expectEventBodyContains(GITHUB_PULL_REQUEST.title, 0);
      intent.expectEventBodyContains(GITHUB_PULL_REQUEST.html_url, 0);
    });

    it("will handle a draft PR", async () => {
      const { connection, intent } = createConnection();
      await connection.onPROpened({
        action: "opened",
        pull_request: { ...GITHUB_PULL_REQUEST, draft: true },
        repository: GITHUB_ISSUE_CREATED_PAYLOAD.repository,
        sender: { login: "alice" },
      } as never);
      intent.expectEventBodyContains("drafted", 0);
    });

    it("will include label names in the plain text body", async () => {
      const { connection, intent } = createConnection();
      await connection.onPROpened({
        action: "opened",
        pull_request: {
          ...GITHUB_PULL_REQUEST,
          labels: [{ name: "bug", description: null, color: null }],
        },
        repository: GITHUB_ISSUE_CREATED_PAYLOAD.repository,
        sender: { login: "alice" },
      } as never);
      intent.expectEventBodyContains("bug", 0);
    });
  });

  describe("onPRReadyForReview", () => {
    it("will handle a PR marked as ready for review", async () => {
      const { connection, intent } = createConnection();
      await connection.onPRReadyForReview({
        action: "ready_for_review",
        pull_request: GITHUB_PULL_REQUEST,
        repository: GITHUB_ISSUE_CREATED_PAYLOAD.repository,
        sender: { login: "alice" },
      } as never);
      intent.expectEventBodyContains("**alice**", 0);
      intent.expectEventBodyContains("ready to review", 0);
      intent.expectEventBodyContains(GITHUB_PULL_REQUEST.title, 0);
    });
  });

  describe("onPRReviewed", () => {
    it("will handle an approved review", async () => {
      const { connection, intent } = createConnection();
      await connection.onPRReviewed({
        action: "submitted",
        review: { state: "approved", user: { login: "bob" } },
        pull_request: GITHUB_PULL_REQUEST,
        repository: GITHUB_ISSUE_CREATED_PAYLOAD.repository,
        sender: { login: "bob" },
      } as never);
      intent.expectEventBodyContains("**bob**", 0);
      intent.expectEventBodyContains("approved", 0);
      intent.expectEventBodyContains(GITHUB_PULL_REQUEST.title, 0);
    });

    it("will handle a changes_requested review", async () => {
      const { connection, intent } = createConnection();
      await connection.onPRReviewed({
        action: "submitted",
        review: { state: "changes_requested", user: { login: "bob" } },
        pull_request: GITHUB_PULL_REQUEST,
        repository: GITHUB_ISSUE_CREATED_PAYLOAD.repository,
        sender: { login: "bob" },
      } as never);
      intent.expectEventBodyContains("**bob**", 0);
      intent.expectEventBodyContains("changes_requested", 0);
    });

    it("will skip unrecognised review states", async () => {
      const { connection, intent } = createConnection();
      await connection.onPRReviewed({
        action: "submitted",
        review: { state: "commented", user: { login: "bob" } },
        pull_request: GITHUB_PULL_REQUEST,
        repository: GITHUB_ISSUE_CREATED_PAYLOAD.repository,
        sender: { login: "bob" },
      } as never);
      intent.expectNoEvent();
    });
  });

  describe("onPRClosed", () => {
    it("will handle a merged PR", async () => {
      const { connection, intent } = createConnection();
      await connection.onPRClosed({
        action: "closed",
        pull_request: { ...GITHUB_PULL_REQUEST, merged: true },
        repository: GITHUB_ISSUE_CREATED_PAYLOAD.repository,
        sender: { login: "alice" },
      } as never);
      intent.expectEventBodyContains("**alice**", 0);
      intent.expectEventBodyContains("merged PR", 0);
      intent.expectEventBodyContains(GITHUB_PULL_REQUEST.title, 0);
    });

    it("will handle a closed (not merged) PR", async () => {
      const { connection, intent } = createConnection();
      await connection.onPRClosed({
        action: "closed",
        pull_request: { ...GITHUB_PULL_REQUEST, merged: false },
        repository: GITHUB_ISSUE_CREATED_PAYLOAD.repository,
        sender: { login: "alice" },
      } as never);
      intent.expectEventBodyContains("**alice**", 0);
      intent.expectEventBodyContains("closed PR", 0);
    });
  });

  describe("onReleasePublished", () => {
    it("will handle a published release", async () => {
      const { connection, intent } = createConnection();
      await connection.onReleasePublished({
        action: "published",
        release: {
          name: "v1.0.0",
          tag_name: "v1.0.0",
          html_url:
            "https://github.com/a-fake-org/a-fake-repo/releases/tag/v1.0.0",
          body: "Release notes here.",
          draft: false,
        },
        repository: GITHUB_ISSUE_CREATED_PAYLOAD.repository,
        sender: { login: "alice" },
      } as never);
      intent.expectEventBodyContains("**alice**", 0);
      intent.expectEventBodyContains("released", 0);
      intent.expectEventBodyContains("v1.0.0", 0);
    });
  });

  describe("onReleaseDrafted", () => {
    it("will handle a drafted release", async () => {
      const { connection, intent } = createConnection({
        enableHooks: ["release.drafted"],
      });
      await connection.onReleaseDrafted({
        action: "created",
        release: {
          name: "v2.0.0-draft",
          tag_name: "v2.0.0",
          html_url:
            "https://github.com/a-fake-org/a-fake-repo/releases/tag/v2.0.0",
          body: "Draft release notes.",
          draft: true,
        },
        repository: GITHUB_ISSUE_CREATED_PAYLOAD.repository,
        sender: { login: "alice" },
      } as never);
      intent.expectEventBodyContains("**alice**", 0);
      intent.expectEventBodyContains("drafted release", 0);
      intent.expectEventBodyContains("v2.0.0-draft", 0);
    });

    it("will skip non-draft releases", async () => {
      const { connection, intent } = createConnection({
        enableHooks: ["release.drafted"],
      });
      await connection.onReleaseDrafted({
        action: "created",
        release: {
          name: "v2.0.0",
          tag_name: "v2.0.0",
          html_url:
            "https://github.com/a-fake-org/a-fake-repo/releases/tag/v2.0.0",
          body: "",
          draft: false,
        },
        repository: GITHUB_ISSUE_CREATED_PAYLOAD.repository,
        sender: { login: "alice" },
      } as never);
      intent.expectNoEvent();
    });
  });

  describe("onWorkflowCompleted", () => {
    it("will handle a successful workflow run", async () => {
      const { connection, intent } = createConnection({
        enableHooks: ["workflow"],
      });
      await connection.onWorkflowCompleted({
        action: "completed",
        workflow_run: {
          id: 1,
          name: "CI",
          conclusion: "success",
          html_url: "https://github.com/a-fake-org/a-fake-repo/actions/runs/1",
          head_branch: "main",
        },
        workflow: { name: "CI" },
        repository: GITHUB_ISSUE_CREATED_PAYLOAD.repository,
        sender: { login: "alice" },
      } as never);
      intent.expectEventBodyContains("CI", 0);
      intent.expectEventBodyContains("completed successfully", 0);
      intent.expectEventBodyContains("main", 0);
    });

    it("will handle a failed workflow run", async () => {
      const { connection, intent } = createConnection({
        enableHooks: ["workflow"],
      });
      await connection.onWorkflowCompleted({
        action: "completed",
        workflow_run: {
          id: 1,
          name: "CI",
          conclusion: "failure",
          html_url: "https://github.com/a-fake-org/a-fake-repo/actions/runs/1",
          head_branch: "main",
        },
        workflow: { name: "CI" },
        repository: GITHUB_ISSUE_CREATED_PAYLOAD.repository,
        sender: { login: "alice" },
      } as never);
      intent.expectEventBodyContains("failed", 0);
    });

    it("will filter out runs not matching matchingBranch", async () => {
      const { connection, intent } = createConnection({
        enableHooks: ["workflow"],
        workflowRun: { matchingBranch: "^main$" },
      });
      await connection.onWorkflowCompleted({
        action: "completed",
        workflow_run: {
          id: 1,
          name: "CI",
          conclusion: "success",
          html_url: "https://github.com/a-fake-org/a-fake-repo/actions/runs/1",
          head_branch: "feature/foo",
        },
        workflow: { name: "CI" },
        repository: GITHUB_ISSUE_CREATED_PAYLOAD.repository,
        sender: { login: "alice" },
      } as never);
      intent.expectNoEvent();
    });
  });

  describe("onPush", () => {
    it("will handle a push with multiple commits", async () => {
      const { connection, intent } = createConnection({
        enableHooks: ["push"],
      });
      await connection.onPush({
        sender: { login: "alice" },
        commits: [{ id: "abc123" }, { id: "def456" }],
        compare: "https://github.com/a-fake-org/a-fake-repo/compare/abc..def",
        ref: "refs/heads/main",
        repository: GITHUB_ISSUE_CREATED_PAYLOAD.repository,
        pusher: { name: "alice", email: "alice@example.com" },
        base_ref: null,
      } as never);
      intent.expectEventBodyContains("**alice**", 0);
      intent.expectEventBodyContains("2 commits", 0);
      intent.expectEventBodyContains("refs/heads/main", 0);
    });

    it("will use singular form for a single-commit push", async () => {
      const { connection, intent } = createConnection({
        enableHooks: ["push"],
      });
      await connection.onPush({
        sender: { login: "alice" },
        commits: [{ id: "abc123" }],
        compare: "https://github.com/a-fake-org/a-fake-repo/compare/abc..def",
        ref: "refs/heads/main",
        repository: GITHUB_ISSUE_CREATED_PAYLOAD.repository,
        pusher: { name: "alice", email: "alice@example.com" },
        base_ref: null,
      } as never);
      intent.expectEventBodyContains("1 commit", 0);
    });
  });

  describe("grants", () => {
    const OTHER_USER = "@bob:example.test";

    function stateEvent(content: Record<string, unknown>) {
      return {
        content,
        event_id: "$state",
        origin_server_ts: 0,
        sender: OTHER_USER,
        state_key: "state_key",
        type: GitHubRepoConnection.CanonicalEventType,
      };
    }

    async function createGrantedConnection() {
      const result = createConnection();
      await new GitHubGrantChecker(
        result.as,
        {} as UserTokenStore,
      ).grantConnection(ROOM_ID, GITHUB_ORG_REPO);
      return result;
    }

    it("checks the grant when a state update changes the repository", async () => {
      const { connection } = await createGrantedConnection();
      await expect(
        connection.onStateUpdate(
          stateEvent({ org: "other-org", repo: "other-repo" }),
        ),
      ).rejects.toBeInstanceOf(GrantRejectedError);
      expect(connection.org).toBe(GITHUB_ORG_REPO.org);
      expect(connection.repo).toBe(GITHUB_ORG_REPO.repo);
    });

    it("will accept a state update for an already granted repository", async () => {
      const { connection } = await createGrantedConnection();
      await connection.onStateUpdate(
        stateEvent({ ...GITHUB_ORG_REPO, commandPrefix: "!new" }),
      );
      expect(connection.conflictsWithCommandPrefix("!new")).toBe(true);
    });

    it("does not allow the provisioner to change the repository", async () => {
      const { connection } = await createGrantedConnection();
      await expect(
        connection.provisionerUpdateConfig(OTHER_USER, {
          repo: "other-repo",
        }),
      ).rejects.toMatchObject({ errcode: ErrCode.UnsupportedOperation });
      expect(connection.repo).toBe(GITHUB_ORG_REPO.repo);
    });

    it("will allow a provisioner update that keeps the repository", async () => {
      const { connection } = await createGrantedConnection();
      await connection.provisionerUpdateConfig(OTHER_USER, {
        org: GITHUB_ORG_REPO.org.toUpperCase(),
        commandPrefix: "!new",
      });
      expect(connection.conflictsWithCommandPrefix("!new")).toBe(true);
    });
  });
});
