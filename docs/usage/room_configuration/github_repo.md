# GitHub Repository

This connection type connects a GitHub repository (e.g. https://github.com/matrix-org/matrix-hookshot) to a room.

You can run commands to create and manipulate issues, and receive notifications when something changes such as
a new release.

## Setting up

To set up a connection to a GitHub Repository in a new room:

(NB you must have permission to bridge GitHub repositories before you can use this command, see [auth](../auth.html#github).)

1. The bridge will need to either:
   - Have a GitHub installation registered with the organisation (or GitHub user account)
   - The requesting user must be authenticated with the bridge via OAuth and the repository must be part of their GitHub account.
2. Create a new, unencrypted room. It can be public or private.
3. Invite the bridge bot (e.g. `@hookshot:example.com`).
4. Give the bridge bot moderator permissions or higher (power level 50) (or otherwise configure the room so the bot can edit room state).
5. Send the command `!hookshot github repo https://github.com/my/project`.
6. If you have permission to bridge this repo, the bridge will respond with a confirmation message.

## Configuration

This connection supports a few options which can be defined in the room state:

| Option                         | Description                                                                               | Allowed values                                            | Default                                      |
| ------------------------------ | ----------------------------------------------------------------------------------------- | --------------------------------------------------------- | -------------------------------------------- |
| enableHooks [^1]               | Enable notifications for some event types                                                 | Array of: [Supported event types](#supported-event-types) | If not defined, defaults are mentioned below |
| ignoreHooks [^1]               | **deprecated** Choose to exclude notifications for some event types                       | Array of: [Supported event types](#supported-event-types) | _empty_                                      |
| commandPrefix                  | Choose the prefix to use when sending commands to the bot                                 | A string, ideally starts with "!"                         | `!gh`                                        |
| showIssueRoomLink              | When new issues are created, provide a Matrix alias link to the issue room                | `true/false`                                              | `false`                                      |
| prDiff                         | Show a diff in the room when a PR is created, subject to limits                           | `{enabled: boolean, maxLines: number}`                    | `{enabled: false}`                           |
| includingLabels                | Only notify on issues matching these label names                                          | Array of: String matching a label name                    | _empty_                                      |
| excludingLabels                | Never notify on issues matching these label names                                         | Array of: String matching a label name                    | _empty_                                      |
| hotlinkIssues                  | Send a link to an issue/PR in the room when a user mentions a prefix followed by a number | ` { prefix: string }`                                     | `{prefix: "#"}`                              |
| newIssue                       | Configuration options for new issues                                                      | `{ labels: string[] }`                                    | _empty_                                      |
| newIssue.labels                | Automatically set these labels on issues created via commands                             | Array of: String matching a label name                    | _empty_                                      |
| workflowRun                    | Configuration options for workflow run results                                            | `{ matchingBranch: string }`                              | _empty_                                      |
| workflowRun.matchingBranch     | Only report workflow runs if it matches this regex.                                       | Regex string                                              | _empty_                                      |
| workflowRun.includingWorkflows | Only report workflow runs with a matching workflow name.                                  | Array of: String matching a workflow name                 | _empty_                                      |
| workflowRun.excludingWorkflows | Never report workflow runs with a matching workflow name.                                 | Array of: String matching a workflow name                 | _empty_                                      |

[^1]: `ignoreHooks` is no longer accepted for new state events. Use `enableHooks` to explicitly state all events you want to see.

### Supported event types

This connection supports sending messages when the following actions happen on the repository.

Note: Some of these event types are enabled by default (marked with a `*`). When `ignoreHooks` _is_ defined,
the events marked as default below will be enabled. Otherwise, this is ignored.

- issue \*
  - issue.created \*
  - issue.changed \*
  - issue.edited \*
  - issue.labeled \*
- pull_request \*
  - pull_request.closed \*
  - pull_request.merged \*
  - pull_request.opened \*
  - pull_request.ready_for_review \*
  - pull_request.reviewed \*
- push
- release \*
  - release.created \*
  - release.drafted
- workflow.run
  - workflow.run.success
  - workflow.run.failure
  - workflow.run.neutral
  - workflow.run.cancelled
  - workflow.run.timed_out
  - workflow.run.stale
  - workflow.run.action_required

### One Matrix thread per GitHub item

Connect the repository as above. Edit the existing
`uk.half-shot.matrix-hookshot.github.repository` state event in that room,
keeping its state key and other settings. This example is for a dedicated
repository room where people expect their replies to reach GitHub.
**Tell members before enabling automatic publishing.**

```json
{
  "org": "my",
  "repo": "project",
  "enableHooks": ["issue", "pull_request"],
  "threading": {
    "issues": true,
    "discussions": true,
    "pullRequests": true,
    "replyMode": "automatic"
  }
}
```

The three item types default to off. The example excludes unrelated release
notifications. Enable Issues, Issue comment, Discussion and Discussion comment
events in the GitHub App. For pull requests also subscribe to Pull request,
Pull request review and Pull request review comment. Give the app read access
to the enabled resources and write access where users need to publish.

The first matching webhook creates a root with the title, author, status,
labels and description. Long descriptions link to GitHub. Later edits update
the root. New comments appear inside the thread, split across messages if
necessary. An existing item starts a thread on its next activity. Earlier
comments are not imported. Discussion replies and review comments appear
chronologically in a single thread per item. Discussion delivery is controlled
by `threading.discussions` independently of issue hooks and issue label filters.
You do not need to configure a Discussion space.

#### Choosing a reply mode

Set `threading.replyMode` separately on each repository connection. All three
modes keep incoming GitHub comments flowing into enabled threads. The setting
controls which Matrix messages become GitHub comments.

| Mode                 | What happens in a GitHub thread                                                 | When to use it                                                                                                    |
| -------------------- | ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `automatic`          | An ordinary text reply posts immediately under the sender's GitHub account.     | Dedicated project rooms. No extra command, but a casual reply can reach everyone who can read the repository.     |
| `explicit`           | Only `!gh publish Your comment here` posts. The bot removes the command prefix. | Rooms where people draft ideas or discuss sensitive details before sharing. Members have to remember the command. |
| `disabled` (default) | All thread replies stay in Matrix, including `!gh publish`.                     | Notification rooms or local discussions. Members must visit GitHub to comment.                                    |

For example, replying **I can reproduce this** in automatic mode has the same
effect as sending **!gh publish I can reproduce this** in explicit mode.
The publish command also works in automatic mode. Substitute the room's
configured command prefix for `!gh` if needed.

**Upgrading an existing room:** Replace `"allowMatrixReplies": true` with
`"replyMode": "explicit"` to keep the same behaviour, or use `"automatic"`
to start forwarding ordinary replies. If both keys are present, `replyMode`
wins. Without it, the old switch still selects explicit publishing when true
and disabled when false or absent. Changing modes affects future messages only.

#### What leaves Matrix

- Use the client's **thread** action. A timeline message, an ordinary reply
  outside a thread or a message in an unrelated thread does not become a
  GitHub comment. Hookshot checks the room, repository and thread root.
- Automatic mode forwards text, including Markdown, links and code. It skips
  notices, attachments, emotes, edits, blank messages and commands starting
  with `!` or the connection's prefix. To post text beginning with `!`,
  use `!gh publish !important`. Other bot commands still work independently.
- Comments appear at the top level of the issue, pull request or Discussion.
  Replying to a particular review or Discussion comment does not recreate
  that nesting. **Editing or deleting a message in Matrix leaves the GitHub
  comment intact.** Make corrections on GitHub.
- GitHub visibility follows repository access. Even a private Matrix room can
  publish to a public repository. In automatic mode, keep Matrix-only
  conversation outside bridged threads. If a room mixes repositories with
  different audiences, prefer explicit mode or separate rooms.

Suggested topic for a dedicated room:

> Replies in GitHub threads are posted to GitHub under your account.
> For Matrix-only chat, use the main room timeline. To change a published
> comment, edit it on GitHub.

#### Signing in and confirming delivery

The sender needs GitHub command permission in Hookshot and permission to
comment on the GitHub item. To [sign in](../auth.html#github), send
`github login` in a **direct message to the bridge bot** when OAuth is enabled.
Check the account with `github status`. Hookshot uses the sender's credentials.
It does not publish as a shared account when login is missing.

A ✅ reaction confirms publication. A login prompt means the comment was
not sent. Sign in, then send the message again. If the bot asks you to check
GitHub before retrying, look at the item first to avoid a duplicate. Missing
command permission can leave a reply in Matrix without a confirmation.

Before opening the room to members, try a harmless reply in a test issue
thread and another in the main timeline. In automatic mode only the thread
reply should appear on GitHub, once, under your account.

#### Persistence and retries

The bot keeps thread IDs and the latest 256 delivery identifiers per item in
its private Matrix room account data. Keep the same bot account across
restarts. Use one bridge process to handle events for each room. Concurrent
deliveries are serialized within that process. A crash between an external
write and saving the mapping can still result in a duplicate on retry.
