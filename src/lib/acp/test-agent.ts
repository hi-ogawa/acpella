// Minimal ACP-compatible echo agent for testing.
// Echoes back the prompt text as an agent_message_chunk.

import fs from "node:fs";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import {
  AgentSideConnection,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type Agent,
  type InitializeRequest,
  type InitializeResponse,
  type NewSessionRequest,
  type NewSessionResponse,
  type LoadSessionRequest,
  type LoadSessionResponse,
  type ListSessionsRequest,
  type ListSessionsResponse,
  type CloseSessionRequest,
  type CloseSessionResponse,
  type AuthenticateRequest,
  type AuthenticateResponse,
  type SetSessionModeRequest,
  type SetSessionModeResponse,
  type SetSessionConfigOptionRequest,
  type SetSessionConfigOptionResponse,
  type SessionConfigOption,
  type PromptRequest,
  type PromptResponse,
  type CancelNotification,
} from "@agentclientprotocol/sdk";
import { z } from "zod";
import { readJsonFile } from "../../utils/fs.ts";

const testAgentStateSchema = z.object({
  nextSessionNumber: z.number().int().min(1),
  sessions: z.array(
    z.object({
      sessionId: z.string().min(1),
      cwd: z.string().min(1),
    }),
  ),
});

type TestAgentState = z.infer<typeof testAgentStateSchema>;

function getStateFile(cwd: string): string {
  return path.join(cwd, ".acpella/.test-agent.json");
}

function readState(cwd: string): TestAgentState {
  const stateFile = getStateFile(cwd);
  if (fs.existsSync(stateFile)) {
    try {
      return testAgentStateSchema.parse(readJsonFile(stateFile));
    } catch (e) {
      console.error(`[test-agent] Failed to read state file: ${stateFile}`, e);
    }
  }
  return {
    nextSessionNumber: 1,
    sessions: [],
  };
}

function writeState(cwd: string, state: TestAgentState): void {
  const stateFile = getStateFile(cwd);
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
}

const DEFAULT_CONFIG_OPTIONS = {
  model: ["default", "alt"],
  thought_level: ["low", "medium", "high"],
} as const;

type ConfigKey = keyof typeof DEFAULT_CONFIG_OPTIONS;

class EchoAgent implements Agent {
  private connection: AgentSideConnection;
  private pendingCancels = new Map<string, () => void>();
  // Kept in memory only so a fresh process running `loadSession` starts from
  // defaults, matching backends such as `agy acp`.
  private sessionConfig = new Map<string, Record<ConfigKey, string>>();
  private appliedConfigLog = new Map<string, string[]>();

  constructor(connection: AgentSideConnection) {
    this.connection = connection;
  }

  private initSessionConfig(sessionId: string): void {
    this.sessionConfig.set(sessionId, {
      model: "default",
      thought_level: "high",
    });
    this.appliedConfigLog.set(sessionId, []);
  }

  private renderConfigOptions(sessionId: string): SessionConfigOption[] {
    const current = this.sessionConfig.get(sessionId) ?? {
      model: "default",
      thought_level: "high",
    };
    return [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: current.model,
        options: DEFAULT_CONFIG_OPTIONS.model.map((value) => ({ value, name: value })),
      },
      {
        id: "thought_level",
        name: "Thinking Level",
        category: "thought_level",
        type: "select",
        currentValue: current.thought_level,
        options: DEFAULT_CONFIG_OPTIONS.thought_level.map((value) => ({ value, name: value })),
      },
    ];
  }

  async initialize(_params: InitializeRequest): Promise<InitializeResponse> {
    return {
      protocolVersion: PROTOCOL_VERSION,
      agentCapabilities: { loadSession: true },
    };
  }

  async newSession(params: NewSessionRequest): Promise<NewSessionResponse> {
    const state = readState(params.cwd);
    const sessionId = `__testSession${state.nextSessionNumber}`;
    state.nextSessionNumber += 1;
    state.sessions.push({ sessionId, cwd: params.cwd });
    writeState(params.cwd, state);
    this.initSessionConfig(sessionId);
    return { sessionId, configOptions: this.renderConfigOptions(sessionId) };
  }

  async loadSession(params: LoadSessionRequest): Promise<LoadSessionResponse> {
    const state = readState(params.cwd);
    if (!state.sessions.some((session) => session.sessionId === params.sessionId)) {
      throw new Error(`unknown session: ${params.sessionId}`);
    }
    this.initSessionConfig(params.sessionId);
    return { configOptions: this.renderConfigOptions(params.sessionId) };
  }

  async listSessions(params: ListSessionsRequest): Promise<ListSessionsResponse> {
    const cwd = params.cwd ?? process.cwd();
    const state = readState(cwd);
    return {
      sessions: state.sessions.filter((session) => session.cwd === cwd),
    };
  }

  async unstable_closeSession(params: CloseSessionRequest): Promise<CloseSessionResponse> {
    const cwd = process.cwd();
    const state = readState(cwd);
    const sessions = state.sessions.filter((session) => session.sessionId !== params.sessionId);
    if (sessions.length === state.sessions.length) {
      throw new Error(`unknown session: ${params.sessionId}`);
    }
    writeState(cwd, { ...state, sessions });
    return {};
  }

  async authenticate(_params: AuthenticateRequest): Promise<AuthenticateResponse> {
    return {};
  }

  async setSessionMode(_params: SetSessionModeRequest): Promise<SetSessionModeResponse> {
    return {};
  }

  async setSessionConfigOption(
    params: SetSessionConfigOptionRequest,
  ): Promise<SetSessionConfigOptionResponse> {
    const current = this.sessionConfig.get(params.sessionId);
    if (!current) {
      throw new Error(`unknown session: ${params.sessionId}`);
    }
    if (typeof params.value !== "string") {
      throw RequestError.invalidParams(
        undefined,
        `unsupported config value for ${params.configId}`,
      );
    }
    if (!(params.configId in DEFAULT_CONFIG_OPTIONS)) {
      throw RequestError.invalidParams(undefined, `unknown config option: ${params.configId}`);
    }
    const key = params.configId as ConfigKey;
    const allowed: readonly string[] = DEFAULT_CONFIG_OPTIONS[key];
    if (!allowed.includes(params.value)) {
      throw RequestError.invalidParams(undefined, `invalid value for ${key}: ${params.value}`);
    }
    current[key] = params.value;
    // Simulate changing `model` resetting dependent `thought_level` back to default.
    if (key === "model") {
      current.thought_level = "high";
    }
    this.appliedConfigLog.get(params.sessionId)?.push(`${key}=${params.value}`);
    return { configOptions: this.renderConfigOptions(params.sessionId) };
  }

  async prompt(params: PromptRequest): Promise<PromptResponse> {
    // Echo the prompt text back
    let text =
      params.prompt
        .filter((c) => c.type === "text")
        .map((c) => c.text)
        .join("") || "(empty)";

    if (!text.includes("__keep_runtime") && text.startsWith("<acpella_runtime>")) {
      text = text.replace(/^<acpella_runtime>[\s\S]*?<\/acpella_runtime>\s*/, "");
    }

    if (!text.includes("__keep_metadata") && text.startsWith("<message_metadata>")) {
      text = text.replace(/^<message_metadata>[\s\S]*?<\/message_metadata>/, "").trim();
    }

    if (text.includes("__throw_error__")) {
      throw new Error("simulated error");
    }

    if (text === "__wait_cancel__") {
      if (this.pendingCancels.has(params.sessionId)) {
        throw new Error(`session already waiting for cancel: ${params.sessionId}`);
      }
      const cancelled = Promise.withResolvers<void>();
      this.pendingCancels.set(params.sessionId, cancelled.resolve);
      await this.connection.sessionUpdate({
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "cancel-before" },
        },
      });
      // TODO: for now, call tool to force flush in handler.ts
      await this.connection.sessionUpdate({
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "__testToolCall",
          title: "wait_cancel",
        },
      });
      await cancelled.promise;
      this.pendingCancels.delete(params.sessionId);
      await this.connection.sessionUpdate({
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "cancel-after" },
        },
      });
      return { stopReason: "end_turn" };
    }

    let reportText: string;
    const rawMarker = "__raw:";
    const rawMarkerIndex = text.indexOf(rawMarker);
    if (rawMarkerIndex >= 0) {
      reportText = text.slice(rawMarkerIndex + rawMarker.length).trim();
    } else if (text.startsWith("__env:")) {
      const key = text.slice(6);
      const value = process.env[key] ?? "(unset)";
      reportText = `env: ${key}=${value}`;
    } else if (text.includes("__include_session__")) {
      reportText = `session: ${params.sessionId}\n${text.replace("__include_session__", "").trim()}`;
    } else if (text === "__session") {
      reportText = `session: ${params.sessionId}`;
    } else if (text === "__config") {
      const current = this.sessionConfig.get(params.sessionId);
      const applied = this.appliedConfigLog.get(params.sessionId) ?? [];
      reportText = `config: model=${current?.model} thought_level=${current?.thought_level} (applied: ${applied.join(", ") || "none"})`;
    } else if (text === "__ext_notification") {
      await this.connection.extNotification("_test/status_update", { status: "ok" });
      reportText = "ext notification sent";
    } else if (text.startsWith("__chunk_tool:")) {
      const title = text.slice(13);
      await this.connection.sessionUpdate({
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "before" },
        },
      });
      await this.connection.sessionUpdate({
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "__testToolCall",
          title,
        },
      });
      reportText = "after";
    } else if (text.startsWith("__tool:")) {
      const title = text.slice(7);
      await this.connection.sessionUpdate({
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "__testToolCall",
          title,
        },
      });
      reportText = `echo: ${text}`;
    } else if (text === "__tool_image") {
      const data = "aGVsbG8=";
      await this.connection.sessionUpdate({
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "__testToolCall",
          content: [{ type: "content", content: { type: "image", data, mimeType: "image/png" } }],
          rawOutput: [{ type: "image", source: { type: "base64", data, media_type: "image/png" } }],
        },
      });
      reportText = `echo: ${text}`;
    } else if (text === "__claude_code_tool_update") {
      await this.connection.sessionUpdate({
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "__testToolCall",
          status: "completed",
          rawOutput: "output",
          _meta: {
            claudeCode: {
              toolName: "Bash",
              toolResponse: { stdout: "output", stderr: "" },
            },
          },
        },
      });
      reportText = `echo: ${text}`;
    } else if (text.startsWith("__thinking:")) {
      const thought = text.slice(11);
      await this.connection.sessionUpdate({
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: thought },
        },
      });
      reportText = `echo: ${text}`;
    } else if (text.startsWith("__thinking_chunks:")) {
      for (const thought of text.slice(18).split("|")) {
        await this.connection.sessionUpdate({
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: thought },
          },
        });
      }
      reportText = `echo: ${text}`;
    } else if (text.startsWith("__thinking_only:")) {
      await this.connection.sessionUpdate({
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: text.slice(16) },
        },
      });
      return { stopReason: "end_turn" };
    } else if (text.startsWith("__usage_update:")) {
      const parts = text.slice(15).split(":");
      const used = Number(parts[0]);
      const size = Number(parts[1]);
      await this.connection.sessionUpdate({
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "usage_update",
          used,
          size,
        },
      });
      reportText = `echo: ${text}`;
    } else if (text.startsWith("__available_commands:")) {
      const names = text.slice(21).split("|");
      await this.connection.sessionUpdate({
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands: names.map((name) => ({
            name,
            description: `description of ${name}`,
            input: { hint: "args" },
          })),
        },
      });
      reportText = `echo: ${text}`;
    } else if (text.startsWith("__multiple_chunks:")) {
      const title = text.slice(18);
      await this.connection.sessionUpdate({
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `echo-1: ${title}` },
        },
      });
      reportText = `echo-2: ${title}`;
    } else if (text.startsWith("__multiple_chunks_with_messageId:")) {
      const title = text.slice(33);
      await this.connection.sessionUpdate({
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          messageId: "__testMessage",
          content: { type: "text", text: `echo-1: ${title}` },
        },
      });
      await this.connection.sessionUpdate({
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          messageId: "__testMessage",
          content: { type: "text", text: `echo-2: ${title}` },
        },
      });
      return { stopReason: "end_turn" };
    } else {
      reportText = `echo: ${text}`;
    }

    await this.connection.sessionUpdate({
      sessionId: params.sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: reportText },
      },
    });

    return { stopReason: "end_turn" };
  }

  async cancel(params: CancelNotification): Promise<void> {
    const resolve = this.pendingCancels.get(params.sessionId);
    resolve?.();
  }
}

function main() {
  const input = Writable.toWeb(process.stdout);
  const output = Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>;
  const stream = ndJsonStream(input, output);
  new AgentSideConnection((conn) => new EchoAgent(conn), stream);
}

main();
