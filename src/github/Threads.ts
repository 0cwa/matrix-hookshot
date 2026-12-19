import { Intent, MatrixError } from "matrix-bot-sdk";
import { createHash } from "node:crypto";
import MarkdownIt from "markdown-it";
import { UserTokenStore } from "../tokens/UserTokenStore";
import { GithubGraphQLClient } from "./GithubInstance";
import { MatrixEvent, MatrixMessageContent } from "../MatrixEvent";
import { BridgeConfigMessaging } from "../config/sections";

const markdown = new MarkdownIt();
const prefix = "uk.half-shot.matrix-hookshot.github.thread.";
type Kind = "issues" | "discussions" | "pullRequests";
export type ThreadOptions = Partial<Record<Kind, boolean>> & {
  replyMode?: "automatic" | "explicit" | "disabled";
  /** @deprecated Use replyMode. True retains the original explicit publishing behaviour. */
  allowMatrixReplies?: boolean;
};

// Older clients include the quoted Matrix message in the plain-text body.
// Never copy that fallback (which may contain Matrix-only text) to GitHub.
function threadReplyBody(content: MatrixMessageContent): string {
  const body = content.body;
  if (!content["m.relates_to"]?.["m.in_reply_to"]) return body;
  if (
    !/^> (?:\* )?<@[^>]+>/.test(body) &&
    !content.formatted_body?.includes("<mx-reply>")
  )
    return body;
  const fallback = /^(?:>[^\n]*\r?\n)+\r?\n/.exec(body);
  return fallback ? body.slice(fallback[0].length) : "";
}

export function githubCommentBody(
  content: MatrixMessageContent,
  options: ThreadOptions,
  commandPrefix: string,
): string | undefined {
  const mode =
    options.replyMode ?? (options.allowMatrixReplies ? "explicit" : "disabled");
  if (
    mode === "disabled" ||
    content.msgtype !== "m.text" ||
    typeof content.body !== "string"
  )
    return;
  const text = threadReplyBody(content);
  const publish = commandPrefix + "publish ";
  if (text.startsWith(publish))
    return text.slice(publish.length).trim() || undefined;

  // Leave bot commands to their handlers. Preserve indentation in code examples.
  const trimmed = text.trimStart();
  if (
    mode !== "automatic" ||
    !trimmed ||
    trimmed.startsWith("!") ||
    trimmed.startsWith(commandPrefix) ||
    trimmed.trimEnd() === commandPrefix.trim()
  )
    return;
  return text;
}

interface Item {
  number: number;
  node_id: string;
  title: string;
  body?: string | null;
  html_url: string;
  user: { login: string } | null;
  state?: string;
  merged?: boolean | null;
  draft?: boolean;
  labels?: (string | { name?: string })[];
  updated_at?: string;
}

interface Comment {
  node_id: string;
  user: { login: string } | null;
  body?: string | null;
  html_url: string;
  state?: string;
}

interface Target {
  repo: string;
  kind: Kind;
  number: number;
  node: string;
}

interface Thread {
  root: string;
  indexed?: boolean;
  last: string;
  updated?: string;
  digest: string;
  recent: string[];
}

function hash(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function key(target: Target) {
  return prefix + hash([target.repo, target.kind, target.number].join(":"));
}

// Serialize both directions so an echoed webhook waits for the GitHub comment ID.
const pending = new Map<string, Promise<unknown>>();
async function serialize<T>(id: string, run: () => Promise<T>) {
  const task = (pending.get(id) ?? Promise.resolve()).then(run, run);
  pending.set(id, task);
  try {
    return await task;
  } finally {
    if (pending.get(id) === task) pending.delete(id);
  }
}

function remember(thread: Thread, ...ids: string[]) {
  thread.recent = [...thread.recent, ...ids].slice(-256);
}

export class GithubThreads {
  constructor(
    private readonly room: string,
    private readonly intent: Intent,
    private readonly tokens: UserTokenStore,
    private readonly messaging: BridgeConfigMessaging,
    private readonly showUrlPreviews: () => boolean | undefined,
  ) {}

  private get client() {
    return this.intent.underlyingClient;
  }

  private async read<T>(id: string) {
    try {
      return await this.client.getRoomAccountData<T>(id, this.room);
    } catch (error) {
      if (error instanceof MatrixError && error.errcode === "M_NOT_FOUND")
        return null;
      throw error;
    }
  }

  public async receive(
    repo: string,
    kind: Kind,
    item: Item,
    comment?: Comment,
  ) {
    const target = { repo, kind, number: item.number, node: item.node_id };
    const id = key(target);
    return serialize(this.room + id, async () => {
      let thread = await this.read<Thread>(id);
      const labels = item.labels
        ?.map((l) => (typeof l === "string" ? l : l.name))
        .join(", ");
      const status = item.merged ? "merged" : item.draft ? "draft" : item.state;
      const title = {
        issues: "Issue",
        discussions: "Discussion",
        pullRequests: "Pull request",
      }[kind];
      const text = [
        `**${title} [${repo}#${item.number}](${item.html_url})** · ${item.title}`,
        [item.user?.login, status, labels].filter(Boolean).join(" · "),
        item.body,
      ]
        .filter(Boolean)
        .join("\n\n");
      const digest = hash(text);
      // An edit carries both the fallback and the replacement. Leave room for both.
      let content = this.message(text, item.html_url);
      if (Buffer.byteLength(JSON.stringify(content)) > 24000) {
        content = this.message(
          text.slice(0, 1000) +
            "\n\n[Read more on GitHub](" +
            item.html_url +
            ")",
          item.html_url,
        );
      }
      if (!thread) {
        const root = await this.intent.sendEvent(this.room, content);
        thread = {
          root,
          last: root,
          updated: item.updated_at,
          digest,
          recent: [],
        };
        await this.client.setRoomAccountData(id, this.room, thread);
      } else if (
        !comment &&
        (!thread.updated ||
          !item.updated_at ||
          item.updated_at >= thread.updated)
      ) {
        if (digest !== thread.digest) {
          await this.intent.sendEvent(this.room, {
            ...content,
            body: "* " + content.body,
            "m.new_content": content,
            "m.relates_to": { rel_type: "m.replace", event_id: thread.root },
          });
          thread.digest = digest;
        }
        thread.updated = item.updated_at;
      }
      if (!thread.indexed) {
        await this.client.setRoomAccountData(
          prefix + hash(thread.root),
          this.room,
          target,
        );
        thread.indexed = true;
      }
      if (comment && !thread.recent.includes(comment.node_id)) {
        const header = `**[${comment.user?.login ?? "GitHub"}](${comment.html_url})** ${comment.state ?? ""}\n\n`;
        for (const part of this.parts(
          header,
          comment.body ?? "",
          comment.html_url,
        )) {
          thread.last = await this.intent.sendEvent(this.room, {
            ...part,
            "m.relates_to": {
              rel_type: "m.thread",
              event_id: thread.root,
              is_falling_back: true,
              "m.in_reply_to": { event_id: thread.last },
            },
          });
        }
        remember(thread, comment.node_id);
      }
      await this.client.setRoomAccountData(id, this.room, thread);
    });
  }

  // Measure the rendered JSON since Markdown expansion can be substantial.
  private *parts(
    header: string,
    body: string,
    url: string,
  ): Generator<ReturnType<GithubThreads["message"]>> {
    const content = this.message(header + body, url);
    if (
      Buffer.byteLength(JSON.stringify(content)) <= 48000 ||
      body.length < 2
    ) {
      yield content;
      return;
    }
    const chars = Array.from(body);
    const mid = Math.floor(chars.length / 2);
    yield* this.parts(header, chars.slice(0, mid).join(""), url);
    yield* this.parts(header, chars.slice(mid).join(""), url);
  }

  private message(body: string, url: string) {
    return this.messaging.formatMatrixMessage(
      {
        msgtype: "m.notice",
        body,
        format: "org.matrix.custom.html",
        formatted_body: markdown.render(body),
        external_url: url,
        "m.mentions": {},
      },
      { allowUrlPreviews: this.showUrlPreviews() },
    );
  }

  public async publish(
    repo: string,
    options: ThreadOptions,
    event: MatrixEvent<MatrixMessageContent>,
    root: string,
    body: string,
  ) {
    const target = await this.read<Target>(prefix + hash(root));
    if (!target || target.repo !== repo || !options[target.kind]) return false;
    const id = key(target);
    return serialize(this.room + id, async () => {
      const thread = await this.read<Thread>(id);
      if (!thread || thread.root !== root) return false;
      if (thread.recent.includes(event.event_id)) return true;
      const react = (key: string) =>
        this.client.sendEvent(this.room, "m.reaction", {
          "m.relates_to": {
            rel_type: "m.annotation",
            event_id: event.event_id,
            key,
          },
        });
      try {
        const octokit = await this.tokens.getOctokitForUser(event.sender);
        if (!octokit) {
          await react("⚠️ DM the bot: github login");
          return true;
        }
        const [owner, name] = repo.split("/");
        const node =
          target.kind === "discussions"
            ? await new GithubGraphQLClient(octokit).addDiscussionComment(
                target.node,
                body,
              )
            : (
                await octokit.issues.createComment({
                  owner,
                  repo: name,
                  issue_number: target.number,
                  body,
                })
              ).data.node_id;
        remember(thread, event.event_id, node);
        thread.last = event.event_id;
        await this.client.setRoomAccountData(id, this.room, thread);
      } catch (error) {
        await react("⚠️ Check GitHub before retrying");
        throw error;
      }
      await react("✅");
      return true;
    });
  }
}
