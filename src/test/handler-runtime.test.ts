import fs from "node:fs";
import { expect, test, vi } from "vitest";
import type { SplitArgs } from "../lib/command.ts";
import { writeJsonFile } from "../utils/fs.ts";
import { createHandlerTester, sanitizeOutput } from "./tester.ts";

test("basic", async () => {
  const tester = await createHandlerTester();
  const session = tester.createSession("test");
  expect(await session.request("/help")).toMatchInlineSnapshot(`
    "[⚙️ System]
    Commands:
    /help - Show command help.

    /status
      /status - Show service status.

    /service
      /service systemd install - Install systemd service.
      /service exit - Exit acpella.

    /cancel
      /cancel - Cancel the active agent turn.

    /raw
      /raw -- <prompt...> - Send a prompt to the current agent session as typed, such as an agent slash command.

    /shell
      /shell [--timeout=<seconds>] <command...> - Run a shell command from ACPELLA_HOME with a default 10s timeout.

    /session
      /session info [--target <sessionName>] - Show info about a session.
      /session list - List acpella sessions.
      /session new [--target <sessionName>] [agent|agent:sessionId] [-- <prompt...>] - Start a new agent session, optionally running a first prompt.
      /session close [--target <sessionName>] - Close an acpella session.
      /session config [--target sessionName] [verbose=off|tool|thinking|all] [renew=off|daily|daily:N] - Show or update session config.

    /agent
      /agent list - List configured agents.
      /agent sessions [agent] - List backend ACP sessions.
      /agent close-session <agent:sessionId> - Close a backend ACP session.
      /agent new <name> <command...> - Save a new agent, or update an existing agent's command.
      /agent config <name> [key=value ...] - Show or update agent ACP config options.
      /agent remove <name> - Remove an agent.
      /agent default [name] - Show or set the default agent.

    /cron
      /cron status - Show cron scheduler status.
      /cron start - Start cron scheduler.
      /cron stop - Stop cron scheduler.
      /cron add <id> <minute> <hour> <day-of-month> <month> <day-of-week> [--once] [--target <sessionName>] -- <prompt...> - Add a cron job.
      /cron update <id> <minute> <hour> <day-of-month> <month> <day-of-week> [--target <sessionName>] [-- <prompt...>] - Update a cron job.
      /cron list [--full] - List cron jobs.
      /cron show <id> - Show a cron job.
      /cron enable <id> - Enable a cron job.
      /cron disable <id> - Disable a cron job.
      /cron delete <id> - Delete a cron job."
  `);
  expect(await session.request("/status")).toMatchInlineSnapshot(`
    "[⚙️ System]
    status: running
    version: v1.0.0-test
    default agent: test
    env file: (none)
    home: <home>
    current session: test"
  `);
  expect(await session.request("hello")).toMatchInlineSnapshot(`"echo: hello"`);
  expect(tester.readStateFile()).toMatchInlineSnapshot(`
    "{
      "version": 2,
      "defaultAgent": "test",
      "agents": {
        "test": {
          "command": "node <cwd>/src/bin/test-agent.js"
        }
      },
      "sessions": {
        "test": {
          "agentKey": "test",
          "agentSessionId": "__testSession1",
          "verbose": "thinking",
          "updatedAt": <time>
        }
      },
      "agentSessions": {}
    }"
  `);
});

test("agent error", async () => {
  const tester = await createHandlerTester();
  const session = tester.createSession("test");
  await expect(session.request("__throw_error__")).rejects.toMatchInlineSnapshot(
    `[RequestError: Internal error]`,
  );
});

test("logs", async () => {
  const tester = await createHandlerTester();
  const session = tester.createSession("test");
  const logFile = `${tester.config.logsDir}/acp/test/__testSession1.jsonl`;
  function readLogs() {
    if (!fs.existsSync(logFile)) {
      return null;
    }
    return "\n" + sanitizeOutput(fs.readFileSync(logFile, "utf8"), tester.config);
  }
  expect(readLogs()).toMatchInlineSnapshot(`null`);
  await session.request("__multiple_chunks:hello");
  expect(readLogs()).toMatchInlineSnapshot(`
    "
    {"t":"<time>","type":"prompt","text":"__multiple_chunks:hello"}
    {"t":"<time>","type":"update:agent_message_chunk:text","batch":[{"t":"<time>","text":"echo-1: hello"},{"t":"<time>","text":"echo-2: hello"}]}
    {"t":"<time>","type":"done","cancelled":false,"response":{"stopReason":"end_turn"}}
    "
  `);
  await session.request("__multiple_chunks_with_messageId:world");
  await session.request("__chunk_tool:Search docs");
  expect(readLogs()).toMatchInlineSnapshot(`
    "
    {"t":"<time>","type":"prompt","text":"__multiple_chunks:hello"}
    {"t":"<time>","type":"update:agent_message_chunk:text","batch":[{"t":"<time>","text":"echo-1: hello"},{"t":"<time>","text":"echo-2: hello"}]}
    {"t":"<time>","type":"done","cancelled":false,"response":{"stopReason":"end_turn"}}
    {"t":"<time>","type":"prompt","text":"__multiple_chunks_with_messageId:world"}
    {"t":"<time>","type":"update:agent_message_chunk:text:__testMessage","batch":[{"t":"<time>","text":"echo-1: world"},{"t":"<time>","text":"echo-2: world"}]}
    {"t":"<time>","type":"done","cancelled":false,"response":{"stopReason":"end_turn"}}
    {"t":"<time>","type":"prompt","text":"__chunk_tool:Search docs"}
    {"t":"<time>","type":"update:agent_message_chunk:text","text":"before"}
    {"t":"<time>","type":"update:tool_call","title":"Search docs","toolCallId":"__testToolCall"}
    {"t":"<time>","type":"update:agent_message_chunk:text","text":"after"}
    {"t":"<time>","type":"done","cancelled":false,"response":{"stopReason":"end_turn"}}
    "
  `);
});

test("logs replace image base64 with placeholder", async () => {
  const tester = await createHandlerTester();
  const session = tester.createSession("test");
  const logFile = `${tester.config.logsDir}/acp/test/__testSession1.jsonl`;
  await session.request("__tool_image");
  expect("\n" + sanitizeOutput(fs.readFileSync(logFile, "utf8"), tester.config))
    .toMatchInlineSnapshot(`
      "
      {"t":"<time>","type":"prompt","text":"__tool_image"}
      {"t":"<time>","type":"update:tool_call_update","content":[{"content":{"data":"<base64 8 chars>","mimeType":"image/png","type":"image"},"type":"content"}],"rawOutput":[{"type":"image","source":{"type":"base64","data":"<base64 8 chars>","media_type":"image/png"}}],"toolCallId":"__testToolCall"}
      {"t":"<time>","type":"update:agent_message_chunk:text","text":"echo: __tool_image"}
      {"t":"<time>","type":"done","cancelled":false,"response":{"stopReason":"end_turn"}}
      "
    `);
});

test("logs drop claudeCode toolResponse", async () => {
  const tester = await createHandlerTester();
  const session = tester.createSession("test");
  const logFile = `${tester.config.logsDir}/acp/test/__testSession1.jsonl`;
  await session.request("__claude_code_tool_update");
  expect("\n" + sanitizeOutput(fs.readFileSync(logFile, "utf8"), tester.config))
    .toMatchInlineSnapshot(`
      "
      {"t":"<time>","type":"prompt","text":"__claude_code_tool_update"}
      {"t":"<time>","type":"update:tool_call_update","_meta":{"claudeCode":{"toolName":"Bash"}},"rawOutput":"output","status":"completed","toolCallId":"__testToolCall"}
      {"t":"<time>","type":"update:agent_message_chunk:text","text":"echo: __claude_code_tool_update"}
      {"t":"<time>","type":"done","cancelled":false,"response":{"stopReason":"end_turn"}}
      "
    `);
});

test("logs available commands by name only", async () => {
  const tester = await createHandlerTester();
  const session = tester.createSession("test");
  const logFile = `${tester.config.logsDir}/acp/test/__testSession1.jsonl`;
  await session.request("__available_commands:help|model");
  expect("\n" + sanitizeOutput(fs.readFileSync(logFile, "utf8"), tester.config))
    .toMatchInlineSnapshot(`
      "
      {"t":"<time>","type":"prompt","text":"__available_commands:help|model"}
      {"t":"<time>","type":"update:available_commands_update","availableCommands":["help","model"]}
      {"t":"<time>","type":"update:agent_message_chunk:text","text":"echo: __available_commands:help|model"}
      {"t":"<time>","type":"done","cancelled":false,"response":{"stopReason":"end_turn"}}
      "
    `);
});

test("service commands", async () => {
  const tester = await createHandlerTester();
  const session = tester.createSession("test");
  expect(await session.request("/service")).toMatchInlineSnapshot(`
    "[⚙️ System]
    /service
      /service systemd install - Install systemd service.
      /service exit - Exit acpella."
  `);
  await session.request("/service exit");
  expect(tester.onServiceExit.mock.calls).toMatchInlineSnapshot(`
    [
      [],
    ]
  `);
});

test("cancel command", async () => {
  const tester = await createHandlerTester();
  const sessionName = "test";
  const session = tester.createSession(sessionName);

  expect(await session.request("/cancel")).toMatchInlineSnapshot(`
    "[⚙️ System]
    No active agent turn."
  `);

  const result = session.requestStream("__wait_cancel__");
  await expect.poll(() => result.replies).toMatchObject({ length: 1 });
  expect(result.replies).toMatchInlineSnapshot(`
    [
      "cancel-before",
    ]
  `);
  result.replies.length = 0;

  expect(await session.request("/cancel")).toMatchInlineSnapshot(`
    "[⚙️ System]
    Cancelled current agent turn."
  `);
  await result.promise;
  expect(result.replies).toMatchInlineSnapshot(`
    [
      "cancel-after",
      "[⚙️ System]
    Agent turn cancelled.",
    ]
  `);
});

test("session info and list show active turn", async () => {
  const tester = await createHandlerTester();
  const session = tester.createSession("test");

  const result = session.requestStream("__wait_cancel__");
  await expect.poll(() => result.replies).toMatchObject({ length: 1 });

  expect(await session.request("/session info")).toMatchInlineSnapshot(`
    "[⚙️ System]
    session: test
    agent: test
    agent session id: __testSession1
    updated at: <time>
    verbose: thinking
    renew: off
    active turn: yes"
  `);
  expect(await session.request("/session list")).toMatchInlineSnapshot(`
    "[⚙️ System]
    - session: test
      agent: test
      agent session id: __testSession1
      updated at: <time>
      verbose: thinking
      renew: off
      active turn: yes"
  `);

  await session.request("/cancel");
  await result.promise;

  expect(await session.request("/session info")).toMatchInlineSnapshot(`
    "[⚙️ System]
    session: test
    agent: test
    agent session id: __testSession1
    updated at: <time>
    verbose: thinking
    renew: off
    active turn: no"
  `);
  expect(await session.request("/session list")).toMatchInlineSnapshot(`
    "[⚙️ System]
    - session: test
      agent: test
      agent session id: __testSession1
      updated at: <time>
      verbose: thinking
      renew: off
      active turn: no"
  `);
});

test("serializes prompt requests for the same session", async () => {
  const tester = await createHandlerTester();
  const session = tester.createSession("test");

  const result1 = session.requestStream("__wait_cancel__");
  const result2 = session.requestStream("hello");

  await expect.poll(() => result1.replies).toMatchObject({ length: 1 });
  expect(result1.replies).toMatchInlineSnapshot(`
    [
      "cancel-before",
    ]
  `);
  result1.replies.length = 0;

  expect(await session.request("/cancel")).toMatchInlineSnapshot(`
    "[⚙️ System]
    Cancelled current agent turn."
  `);

  // first prompt holding off second prompt
  await result1.promise;
  expect(result1.replies).toMatchInlineSnapshot(`
    [
      "cancel-after",
      "[⚙️ System]
    Agent turn cancelled.",
    ]
  `);
  expect(result2.replies).toEqual([]);
  await result2.promise;
  expect(result2.replies).toMatchInlineSnapshot(`
    [
      "echo: hello",
    ]
  `);
});

test("message metadata", async () => {
  const tester = await createHandlerTester();
  let result = await tester.request({
    sessionName: "test",
    text: `__keep_metadata: ok`,
    metadata: {
      promptMetadata: {
        timestamp: Date.UTC(2024, 0, 2, 3, 4, 5),
        extraKey: "extraValue",
      },
    },
  });
  result = result
    .replace(/sender_timestamp: .+/, "sender_timestamp: <timestamp>")
    .replace(/timezone: .+/, "timezone: <timezone>");
  expect(result).toMatchInlineSnapshot(`
    "echo: <message_metadata>
    sender_timestamp: <timestamp>
    timezone: <timezone>
    session_name: test
    extraKey: extraValue
    </message_metadata>
    __keep_metadata: ok"
  `);
});

test("raw prompt", async () => {
  const tester = await createHandlerTester();
  const request = (text: string) =>
    tester.request({
      sessionName: "test",
      text,
      metadata: { promptMetadata: { timestamp: Date.UTC(2024, 0, 2, 3, 4, 5) } },
    });
  expect(await request("/raw -- /compact __keep_metadata")).toMatchInlineSnapshot(`
    "[⚙️ System]
    No agent session yet. Send a normal message first."
  `);
  expect(await request("/raw")).toMatchInlineSnapshot(`
    "[⚙️ System]
    Usage: /raw -- <prompt...>"
  `);
  await request("hello");
  expect(await request("/raw -- /compact __keep_metadata")).toMatchInlineSnapshot(
    `"echo: /compact __keep_metadata"`,
  );
});

test("state auto reloads external state file changes", async ({ onTestFinished }) => {
  vi.useFakeTimers({
    now: Date.parse("2026-04-18T07:00:00+07:00"),
  });
  onTestFinished(() => {
    vi.useRealTimers();
  });

  const tester = await createHandlerTester();
  const session = tester.createSession("test");
  expect(await session.request("/agent list")).toMatchInlineSnapshot(`
    "[⚙️ System]
    - test -> node <cwd>/src/bin/test-agent.js (default)"
  `);

  const externalTester = await createHandlerTester({
    home: tester.config.home,
    start: false,
  });
  expect(
    await externalTester.createSession("exec").request("/agent new file-agent file-agent-command"),
  ).toMatchInlineSnapshot(`
    "[⚙️ System]
    Saved new agent: file-agent"
  `);

  vi.advanceTimersByTime(1250);
  expect(await session.request("/agent list")).toMatchInlineSnapshot(`
    "[⚙️ System]
    - test -> node <cwd>/src/bin/test-agent.js (default)
    - file-agent -> file-agent-command"
  `);

  {
    using consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    writeJsonFile(tester.config.stateFile, {
      version: 12.34,
      defaultAgent: "test",
      agents: {},
      sessions: {},
      agentSessions: {},
    });
    vi.advanceTimersByTime(1250);
    expect(consoleError.mock.calls).toMatchInlineSnapshot(`
      [
        [
          "[state] Failed to reload state after external state file change: [
        {
          "code": "invalid_value",
          "values": [
            2
          ],
          "path": [
            "version"
          ],
          "message": "Invalid input: expected 2"
        }
      ]",
        ],
      ]
    `);
  }

  expect(await session.request("/agent list")).toMatchInlineSnapshot(`
    "[⚙️ System]
    - test -> node <cwd>/src/bin/test-agent.js (default)
    - file-agent -> file-agent-command"
  `);
});

test("service state writes do not clobber external state file changes before reload", async ({
  onTestFinished,
}) => {
  vi.useFakeTimers({
    toFake: ["setInterval", "clearInterval"],
  });
  onTestFinished(() => {
    vi.useRealTimers();
  });

  const tester = await createHandlerTester();
  const session = tester.createSession("test");
  expect(await session.request("hello")).toMatchInlineSnapshot(`"echo: hello"`);

  // Simulate an external `acpella exec /agent new` edit before FileWatcher polls
  const externalTester = await createHandlerTester({
    home: tester.config.home,
    start: false,
  });
  expect(
    await externalTester.createSession("exec").request("/agent new file-agent file-agent-command"),
  ).toMatchInlineSnapshot(`
    "[⚙️ System]
    Saved new agent: file-agent"
  `);

  // Trigger service-side writes (updatedAt + usage_update) without advancing FileWatcher
  expect(await session.request("__usage_update:54321:200000")).toMatchInlineSnapshot(
    `"echo: __usage_update:54321:200000"`,
  );

  // In-memory state on the running service has the reloaded external edit
  expect(await session.request("/agent list")).toMatchInlineSnapshot(`
    "[⚙️ System]
    - test -> node <cwd>/src/bin/test-agent.js (default)
    - file-agent -> file-agent-command"
  `);

  // A fresh external `acpella exec` reads both the external agent and service usage from disk
  const verifyTester = await createHandlerTester({
    home: tester.config.home,
    start: false,
  });
  const verifySession = verifyTester.createSession("exec");
  expect(await verifySession.request("/agent list")).toMatchInlineSnapshot(`
    "[⚙️ System]
    - test -> node <cwd>/src/bin/test-agent.js (default)
    - file-agent -> file-agent-command"
  `);
  expect(await verifySession.request("/session info --target test")).toMatchInlineSnapshot(`
    "[⚙️ System]
    session: test
    agent: test
    agent session id: __testSession1
    updated at: <time>
    verbose: thinking
    renew: off
    active turn: no
    context: 54321 / 200000 tokens (27%)"
  `);
});

test("extra commands", async () => {
  const echo = vi.fn(async (options: { args: string[]; text: string }) => options);
  const captureSplitArgs = vi.fn(
    async (options: { args: string[]; splitArgs: SplitArgs }) => options,
  );
  const tester = await createHandlerTester({
    extraCommands: {
      extra: {
        description: "Extra test commands",
        commands: [
          {
            tokens: ["echo"],
            usage: "/extra echo <args...>",
            description: "Echo command input.",
            withArgs: true,
            run: async ({ args, text, reply }) => {
              await echo({ args, text });
              await reply.system("echoed");
            },
          },
          {
            tokens: ["body"],
            usage: "/extra body <args...> -- <body>",
            description: "Capture command body.",
            withArgs: true,
            run: async ({ args, splitArgs, reply }) => {
              await captureSplitArgs({ args, splitArgs });
              await reply.system("captured");
            },
          },
        ],
      },
    },
  });
  const session = tester.createSession("test");

  expect(await session.request("/extra")).toMatchInlineSnapshot(`
    "[⚙️ System]
    /extra
      /extra echo <args...> - Echo command input.
      /extra body <args...> -- <body> - Capture command body."
  `);
  expect(await session.request("/extra echo one two\nthree")).toMatchInlineSnapshot(`
    "[⚙️ System]
    echoed"
  `);
  expect(echo.mock.calls).toMatchInlineSnapshot(`
    [
      [
        {
          "args": [
            "one",
            "two",
            "three",
          ],
          "text": "/extra echo one two
    three",
        },
      ],
    ]
  `);
  expect(await session.request("/extra body title -- first\n\nsecond -- later"))
    .toMatchInlineSnapshot(`
    "[⚙️ System]
    captured"
  `);
  expect(captureSplitArgs).toHaveBeenCalledWith({
    args: ["title", "--", "first", "second", "--", "later"],
    splitArgs: {
      head: ["title"],
      body: "first\n\nsecond -- later",
    },
  });
});
