import { describe, it, expect, onTestFinished, vi } from "vitest";
import { TEST_AGENT_COMMAND } from "../../state.ts";
import { useFs } from "../../test/helper.ts";
import { AgentManager } from "./index.ts";

describe(AgentManager, () => {
  it("basic", async () => {
    const { root } = useFs({ prefix: "acp" });
    const manager = new AgentManager({
      command: TEST_AGENT_COMMAND,
      cwd: root,
    });
    const session = await manager.newSession({
      sessionCwd: root,
    });
    onTestFinished(() => session.stop());

    const result = session.prompt("hello");
    const updates = await arrayFromAsyncIterator(result.consume());
    expect(updates).toMatchInlineSnapshot(`
      [
        {
          "content": {
            "text": "echo: hello",
            "type": "text",
          },
          "sessionUpdate": "agent_message_chunk",
        },
      ]
    `);
  });

  it("ignores extension notifications", async () => {
    const { root } = useFs({ prefix: "acp" });
    const manager = new AgentManager({
      command: TEST_AGENT_COMMAND,
      cwd: root,
    });
    const session = await manager.newSession({
      sessionCwd: root,
    });
    onTestFinished(() => session.stop());
    const consoleError = vi.spyOn(console, "error");
    onTestFinished(() => consoleError.mockRestore());

    const result = session.prompt("__ext_notification");
    const updates = await arrayFromAsyncIterator(result.consume());
    expect(updates).toMatchInlineSnapshot(`
      [
        {
          "content": {
            "text": "ext notification sent",
            "type": "text",
          },
          "sessionUpdate": "agent_message_chunk",
        },
      ]
    `);
    expect(consoleError).not.toHaveBeenCalled();
  });

  it("loadSession", async () => {
    const { root } = useFs({ prefix: "acp" });
    const manager = new AgentManager({
      command: TEST_AGENT_COMMAND,
      cwd: root,
    });
    const newSession = await manager.newSession({
      sessionCwd: root,
    });
    onTestFinished(() => newSession.stop());

    const listedSessions = await manager.listSessions();
    expect(listedSessions).toEqual({
      sessions: [{ sessionId: "__testSession1", cwd: root }],
    });

    const session = await manager.loadSession({
      sessionId: "__testSession1",
      sessionCwd: root,
    });
    onTestFinished(() => session.stop());

    const result = session.prompt("world");
    const updates = await arrayFromAsyncIterator(result.consume());
    expect(updates).toMatchInlineSnapshot(`
      [
        {
          "content": {
            "text": "echo: world",
            "type": "text",
          },
          "sessionUpdate": "agent_message_chunk",
        },
      ]
    `);

    await manager.closeSession({ sessionId: "__testSession1" });
    await expect(manager.listSessions()).resolves.toEqual({ sessions: [] });
  });

  it("applies configOptions on newSession and loadSession with model first", async () => {
    const { root } = useFs({ prefix: "acp" });
    const manager = new AgentManager({
      command: TEST_AGENT_COMMAND,
      cwd: root,
      configOptions: {
        thought_level: "low",
        model: "alt",
      },
    });
    const created = await manager.newSession({ sessionCwd: root });
    try {
      const updates = await arrayFromAsyncIterator(created.prompt("__config").consume());
      expect(updates).toMatchInlineSnapshot(`
        [
          {
            "content": {
              "text": "config: model=alt thought_level=low (applied: model=alt, thought_level=low)",
              "type": "text",
            },
            "sessionUpdate": "agent_message_chunk",
          },
        ]
      `);
    } finally {
      created.stop();
    }

    const loaded = await manager.loadSession({
      sessionId: created.sessionId,
      sessionCwd: root,
    });
    try {
      const updates = await arrayFromAsyncIterator(loaded.prompt("__config").consume());
      expect(updates).toMatchInlineSnapshot(`
        [
          {
            "content": {
              "text": "config: model=alt thought_level=low (applied: model=alt, thought_level=low)",
              "type": "text",
            },
            "sessionUpdate": "agent_message_chunk",
          },
        ]
      `);
    } finally {
      loaded.stop();
    }
  });

  it("rejects invalid configOptions", async () => {
    const { root } = useFs({ prefix: "acp" });
    const manager = new AgentManager({
      command: TEST_AGENT_COMMAND,
      cwd: root,
      configOptions: {
        thought_level: "invalid",
      },
    });
    await expect(manager.newSession({ sessionCwd: root })).rejects.toThrow(
      "Failed to set ACP config option thought_level=invalid: Internal error: invalid value for thought_level: invalid",
    );
  });

  it("cancel", async () => {
    const { root } = useFs({ prefix: "acp" });
    const manager = new AgentManager({
      command: TEST_AGENT_COMMAND,
      cwd: root,
    });
    const session = await manager.newSession({
      sessionCwd: root,
    });
    onTestFinished(() => session.stop());

    const result = session.prompt("__wait_cancel__");
    const updates: any[] = [];
    const promise = (async () => {
      for await (const update of result.consume()) {
        updates.push(update);
      }
    })();
    await expect.poll(() => updates).toMatchObject({ length: 2 });
    expect(updates).toMatchInlineSnapshot(`
      [
        {
          "content": {
            "text": "cancel-before",
            "type": "text",
          },
          "sessionUpdate": "agent_message_chunk",
        },
        {
          "sessionUpdate": "tool_call",
          "title": "wait_cancel",
          "toolCallId": "__testToolCall",
        },
      ]
    `);
    await session.cancel();
    expect(updates).toMatchObject({ length: 2 });
    updates.length = 0;
    await promise;
    expect(updates).toMatchInlineSnapshot(`
      [
        {
          "content": {
            "text": "cancel-after",
            "type": "text",
          },
          "sessionUpdate": "agent_message_chunk",
        },
      ]
    `);
  });
});

async function arrayFromAsyncIterator<T>(iter: AsyncIterable<T>): Promise<T[]> {
  const result: T[] = [];
  for await (const item of iter) {
    result.push(item);
  }
  return result;
}
