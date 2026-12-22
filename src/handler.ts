import path from "node:path";
import type { SessionUpdate } from "@agentclientprotocol/sdk";
import type { AppConfig } from "./config.ts";
import { AgentManager } from "./lib/acp/index.ts";
import type { AgentSessionProcess } from "./lib/acp/index.ts";
import {
  mergeAgentConfigOptions,
  parseAgentConfigArgs,
  renderAgentConfig,
  renderAgentListLine,
} from "./lib/agent-config.ts";
import { CommandHandler, type CommandTree } from "./lib/command.ts";
import {
  parseCronArgs,
  parseCronIdArg,
  parseCronListArgs,
  renderCronList,
  renderCronShow,
} from "./lib/cron/command.ts";
import type { CronRunner, CronRunnerAgentOptions } from "./lib/cron/runner.ts";
import type { CronDeliveryTarget, CronJob, CronStore } from "./lib/cron/store.ts";
import { parseSessionCronDeliveryTarget } from "./lib/cron/target.ts";
import type { MessageMetadata } from "./lib/prompt.ts";
import { buildFirstPrompt, buildMessageMetadataPrompt } from "./lib/prompt.ts";
import { MESSAGE_SPLIT_BUDGET, ReplyManager } from "./lib/reply.ts";
import {
  parseSessionConfig,
  parseSessionTarget,
  renderSessionConfig,
  renderSessionInfo,
  renderSessionUpdatedAt,
} from "./lib/session/command.ts";
import { shouldRenewSession } from "./lib/session/renew.ts";
import { getVerboseSessionUpdateTypes } from "./lib/session/verbose.ts";
import { handleShellCommand, parseShellCommandArgs } from "./lib/shell.ts";
import { handleSystemdInstall } from "./lib/systemd.ts";
import { parseAgentSessionKey, SessionStateStore, toAgentSessionKey } from "./state.ts";
import type { StateAgentSession } from "./state.ts";
import { AsyncLane, DefaultMap, formatError } from "./utils/index.ts";
import { formatSessionUpdateLogEntry, JsonLogger } from "./utils/logger.ts";

export interface Handler {
  handle: (context: HandlerContext) => Promise<void>;
  prompt: CronRunnerAgentOptions["prompt"];
  commands: Record<string, string>;
  start: () => void;
  stop: () => void;
}

export interface HandlerContext {
  sessionName: string;
  text: string;
  send: (text: string) => Promise<unknown>;
  replyLimit?: number;
  formatThinking?: (text: string) => string;
  metadata?: {
    promptMetadata?: MessageMetadata;
    cronDeliveryTarget?: CronDeliveryTarget;
  };
}

interface HandlerExtraContext extends HandlerContext {
  reply: ReplyManager;
}

type SystemCommandTree = CommandTree<HandlerExtraContext>;

export type HandlerExtraCommandGroup = {
  description: string;
  commands: SystemCommandTree[string];
};

export type HandlerExtraCommands = Record<string, HandlerExtraCommandGroup>;

export async function createHandler(
  config: AppConfig,
  handlerOptions: {
    version?: string;
    onServiceExit: () => void;
    cronStore: CronStore;
    getCronRunner?: () => CronRunner;
    extraCommands?: HandlerExtraCommands;
  },
): Promise<Handler> {
  const stateStore = new SessionStateStore(config.stateFile);
  const cronStore = handlerOptions.cronStore;
  const activeSessions = new Map<string, AgentSessionProcess>();
  const cancelledSessions = new WeakSet<AgentSessionProcess>();
  // TODO: refactor activeSessions/cancelledSessions by AsyncLane?
  const activePromptLanes = new DefaultMap<string, AsyncLane>({
    init: () => new AsyncLane(),
  });

  async function getAgentManager(agentKey: string) {
    const agent = stateStore.get().agents[agentKey];
    if (!agent) {
      throw new Error(`Unknown agent: ${agentKey}`);
    }
    return new AgentManager({
      command: agent.command,
      cwd: config.home,
      configOptions: agent.configOptions,
    });
  }

  async function handlePrompt(
    context: HandlerExtraContext,
    options: { raw?: boolean } = {},
  ): Promise<void> {
    let { reply, sessionName, metadata } = context;
    let promptText = "";
    if (
      !options.raw &&
      metadata?.promptMetadata &&
      Object.keys(metadata.promptMetadata).length > 0
    ) {
      promptText = buildMessageMetadataPrompt(metadata.promptMetadata, {
        timezone: config.timezone,
        sessionName,
      });
    }
    promptText += context.text;

    let lastUpdate: SessionUpdate | undefined;
    let thinkingText = "";
    const stateSession = stateStore.getSession(sessionName);
    const verboseTypes = getVerboseSessionUpdateTypes(stateSession.verbose);

    async function flushThinking() {
      if (!thinkingText) {
        return;
      }
      const text = `[thinking] ${thinkingText}`;
      thinkingText = "";
      await reply.write(context.formatThinking?.(text) ?? text);
    }

    const result = await handlePromptImpl({
      sessionName,
      text: promptText,
      raw: options.raw,
      onUpdate: async (update) => {
        const sessionUpdate = update.sessionUpdate;
        const changed =
          sessionUpdate !== lastUpdate?.sessionUpdate ||
          ("messageId" in update &&
            update.messageId !==
              (lastUpdate && "messageId" in lastUpdate ? lastUpdate.messageId : undefined));
        lastUpdate = update;
        if (changed) {
          await flushThinking();
          await reply.flush();
        }
        if (sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
          await reply.write(update.content.text);
        }
        if (
          sessionUpdate === "agent_thought_chunk" &&
          update.content.type === "text" &&
          verboseTypes.has(sessionUpdate)
        ) {
          thinkingText += update.content.text;
        }
        if (sessionUpdate === "tool_call" && verboseTypes.has(sessionUpdate)) {
          await reply.write(`Tool: ${update.title}`);
          await reply.flush();
        }
      },
    });

    if (result.cancelled) {
      await flushThinking();
      await reply.flush();
      await reply.system("Agent turn cancelled.");
      return;
    }
    await flushThinking();
    await reply.finish();
  }

  // This ensures that prompts from multiple sources (for example, normal prompts
  // and cron) for the same session are processed sequentially.
  // Note that Telegram requests for the same session are already serialized
  // at the bot handler level via `@grammyjs/runner`.
  const handlePromptImpl: typeof handlePromptImplInner = (options) => {
    return activePromptLanes.get(options.sessionName).run(() => handlePromptImplInner(options));
  };

  async function handlePromptImplInner(options: {
    sessionName: string;
    text: string;
    // Sends `text` to the existing agent session without renewing it, since a
    // new session would need the first prompt in front of `text`. The turn also
    // leaves `updatedAt` alone, so the next normal prompt still renews.
    raw?: boolean;
    onText?: (text: string) => Promise<void> | void;
    onUpdate?: (update: SessionUpdate) => Promise<void> | void;
  }): Promise<{ cancelled: boolean }> {
    const { sessionName, text } = options;
    const stateSession = stateStore.getSession(sessionName);
    const manager = await getAgentManager(stateSession.agentKey);
    const now = Date.now();
    const createNewSession =
      !stateSession.agentSessionId ||
      (!options.raw &&
        shouldRenewSession({
          updatedAt: stateSession.updatedAt,
          renew: stateSession.renew,
          now,
          timezone: config.timezone,
        }));

    let session: AgentSessionProcess;
    let promptText = "";
    if (!createNewSession) {
      session = await manager.loadSession({
        sessionCwd: config.home,
        sessionId: stateSession.agentSessionId!,
      });
      if (!options.raw) {
        stateStore.setSession(sessionName, { updatedAt: now });
      }
    } else {
      session = await manager.newSession({ sessionCwd: config.home });
      stateStore.setSession(sessionName, {
        agentKey: stateSession.agentKey,
        agentSessionId: session.sessionId,
        updatedAt: now,
      });
      promptText += buildFirstPrompt(config.prompt.file);
    }
    promptText += text;

    const logger = new JsonLogger({
      file: path.join(config.logsDir, `acp/${stateSession.agentKey}/${session.sessionId}.jsonl`),
    });

    logger.log({ type: "prompt", text: promptText });

    try {
      const result = session.prompt(promptText);
      activeSessions.set(sessionName, session);

      for await (const update of result.consume()) {
        logger.queue(formatSessionUpdateLogEntry(update));
        await options.onUpdate?.(update);
        if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
          await options.onText?.(update.content.text);
        }
        if (update.sessionUpdate === "usage_update") {
          stateStore.setAgentSessionUsage(
            { agentKey: stateSession.agentKey, agentSessionId: session.sessionId },
            update,
          );
        }
      }
      const cancelled = cancelledSessions.has(session);
      const response = await result.promise;
      logger.log({ type: "done", cancelled, response });
      return { cancelled };
    } catch (e) {
      logger.log({ type: "error", error: formatError(e) });
      throw e;
    } finally {
      logger.finish();
      if (activeSessions.get(sessionName) === session) {
        activeSessions.delete(sessionName);
      }
      session.stop();
    }
  }

  const systemSessionCommands: SystemCommandTree[string] = [
    {
      tokens: ["info"],
      usage: "/session info [--target <sessionName>]",
      description: "Show info about a session.",
      withArgs: true,
      run: async ({ args, reply, sessionName }) => {
        const parsed = parseSessionTarget(args);
        if (parsed.args.length > 0) {
          await reply.system(`Invalid argument: ${parsed.args[0]}`);
          return;
        }
        if (parsed.target) {
          if (!stateStore.get().sessions[parsed.target]) {
            await reply.system(`Unknown session: ${parsed.target}`);
            return;
          }
          sessionName = parsed.target;
        }
        const stateSession = stateStore.getSession(sessionName);
        const output = renderSessionInfo({
          name: sessionName,
          session: stateSession,
          usage: stateStore.getAgentSessionUsageByName(sessionName),
          timezone: config.timezone,
          activeTurn: activeSessions.has(sessionName),
        });
        await reply.system(output);
      },
    },
    {
      tokens: ["list"],
      usage: "/session list",
      description: "List acpella sessions.",
      run: async ({ reply }) => {
        const state = stateStore.get();
        const entries: string[] = [];
        for (const [sessionName, stateSession] of Object.entries(state.sessions)) {
          const output = renderSessionInfo({
            name: sessionName,
            session: stateSession,
            usage: stateStore.getAgentSessionUsageByName(sessionName),
            timezone: config.timezone,
            indent: "  ",
            activeTurn: activeSessions.has(sessionName),
          });
          entries.push(output.replace(/^  /, "- "));
        }
        await reply.system(entries.join("\n\n") || "No sessions.");
      },
    },
    {
      tokens: ["new"],
      usage: "/session new [--target <sessionName>] [agent|agent:sessionId] [-- <prompt...>]",
      description: "Start a new agent session, optionally running a first prompt.",
      withArgs: true,
      run: async (context) => {
        let { splitArgs, reply, sessionName } = context;
        const parsedTarget = parseSessionTarget(splitArgs.head);
        if (parsedTarget.args.length > 1) {
          throw new Error(`Invalid argument: ${parsedTarget.args[1]}`);
        }
        const prompt = splitArgs.body;
        if (prompt !== undefined) {
          if (!prompt.trim()) {
            await reply.system(context.usage);
            return;
          }
          // The prompt would run in the target session but reply here with
          // this conversation's metadata. Use `/discord send-message` instead.
          if (parsedTarget.target) {
            await reply.system("Cannot combine --target with a prompt.");
            return;
          }
        }
        if (parsedTarget.target) {
          if (!stateStore.get().sessions[parsedTarget.target]) {
            await reply.system(`Unknown session: ${parsedTarget.target}`);
            return;
          }
          sessionName = parsedTarget.target;
        }

        const agentArg = parsedTarget.args[0];
        let agentKey: string | undefined;
        let agentSession: StateAgentSession | undefined;
        if (agentArg?.includes(":")) {
          agentSession = parseAgentSessionKey(agentArg);
          agentKey = agentSession.agentKey;
        } else {
          agentKey = agentArg;
        }

        if (agentKey) {
          if (!stateStore.get().agents[agentKey]) {
            await reply.system(`Unknown agent: ${agentKey}`);
            return;
          }
        }

        if (agentSession) {
          const manager = await getAgentManager(agentSession.agentKey);
          const session = await manager.loadSession({
            sessionCwd: config.home,
            sessionId: agentSession.agentSessionId,
          });
          const newStateSession: StateAgentSession = {
            agentKey: agentSession.agentKey,
            agentSessionId: session.sessionId,
          };
          try {
            stateStore.setSession(sessionName, newStateSession);
            await reply.system(`Loaded session: ${toAgentSessionKey(newStateSession)}`);
          } finally {
            session.stop();
          }
        } else {
          if (agentKey) {
            stateStore.setSession(sessionName, { agentKey });
          }
          stateStore.setSession(sessionName, { agentSessionId: undefined });
          await reply.system("New session ready.");
        }

        if (prompt !== undefined) {
          // Queued through the session's prompt lane like a normal message.
          await handlePrompt({ ...context, text: prompt });
        }
      },
    },
    {
      tokens: ["close"],
      usage: "/session close [--target <sessionName>]",
      description: "Close an acpella session.",
      withArgs: true,
      run: async ({ args, reply, sessionName }) => {
        const parsedTarget = parseSessionTarget(args);
        if (parsedTarget.args.length > 0) {
          await reply.system(`Invalid argument: ${parsedTarget.args[0]}`);
          return;
        }

        if (parsedTarget.target) {
          if (!stateStore.get().sessions[parsedTarget.target]) {
            await reply.system(`Unknown session: ${parsedTarget.target}`);
            return;
          }
          sessionName = parsedTarget.target;
        }

        if (!stateStore.get().sessions[sessionName]) {
          await reply.system("No session mapping.");
          return;
        }
        stateStore.deleteSessionByName(sessionName);
        await reply.system(`Session closed: ${sessionName}.`);
      },
    },
    {
      tokens: ["config"],
      usage:
        "/session config [--target sessionName] [verbose=off|tool|thinking|all] [renew=off|daily|daily:N]",
      description: "Show or update session config.",
      withArgs: true,
      run: async ({ args, reply, sessionName }) => {
        const parsed = parseSessionConfig(args);
        if (parsed.target) {
          if (!stateStore.get().sessions[parsed.target]) {
            await reply.system(`Unknown session: ${parsed.target}`);
            return;
          }
          sessionName = parsed.target;
        }

        if (parsed.patch) {
          stateStore.setSession(sessionName, parsed.patch);
        }

        const stateSession = stateStore.getSession(sessionName);
        await reply.system(
          renderSessionConfig({
            session: stateSession,
            timezone: config.timezone,
          }),
        );
      },
    },
  ];

  const systemAgentCommands: SystemCommandTree[string] = [
    {
      tokens: ["list"],
      usage: "/agent list",
      description: "List configured agents.",
      run: async ({ reply }) => {
        const state = stateStore.get();
        const lines: string[] = [];
        for (const [agentKey, agent] of Object.entries(state.agents)) {
          lines.push(
            renderAgentListLine({
              agentKey,
              command: agent.command,
              configOptions: agent.configOptions,
              isDefault: agentKey === state.defaultAgent,
            }),
          );
        }
        await reply.system(lines.join("\n") || "No agents.");
      },
    },
    {
      tokens: ["sessions"],
      usage: "/agent sessions [agent]",
      description: "List backend ACP sessions.",
      withArgs: true,
      run: async ({ args, reply }) => {
        const state = stateStore.get();
        const agentArg = args[0];
        if (agentArg && !state.agents[agentArg]) {
          await reply.system(`Unknown agent: ${agentArg}`);
          return;
        }

        const agentKeys = agentArg ? [agentArg] : Object.keys(state.agents);
        if (agentKeys.length === 0) {
          await reply.system("No agents.");
          return;
        }

        for (const agentKey of agentKeys) {
          try {
            const manager = await getAgentManager(agentKey);
            const agentSessions = await manager.listSessions();
            const sessions = agentSessions.sessions;
            let entry = `${agentKey}:\n`;
            if (sessions.length === 0) {
              entry += "  none";
            } else {
              for (const session of sessions) {
                entry += `- ${session.sessionId}\n`;
              }
            }
            await reply.system(entry);
          } catch (error) {
            await reply.system(`\
${agentKey}:
  error: ${formatError(error)}
`);
          }
        }
      },
    },
    {
      tokens: ["close-session"],
      usage: "/agent close-session <agent:sessionId>",
      description: "Close a backend ACP session.",
      withArgs: true,
      run: async ({ args, reply, usage }) => {
        const sessionArg = args[0];
        if (!sessionArg) {
          await reply.system(usage);
          return;
        }
        if (args.length > 1) {
          await reply.system(`Invalid argument: ${args[1]}`);
          return;
        }

        const target = parseAgentSessionKey(sessionArg);
        const state = stateStore.get();
        if (!state.agents[target.agentKey]) {
          await reply.system(`Unknown agent: ${target.agentKey}`);
          return;
        }

        const referencedSessions = Object.entries(state.sessions).filter(
          ([, session]) =>
            session.agentKey === target.agentKey &&
            session.agentSessionId === target.agentSessionId,
        );
        if (referencedSessions.length > 0) {
          const renderedSessions = referencedSessions
            .map(
              ([sessionName, session]) => `\
- ${sessionName}
  agent session id: ${session.agentSessionId ?? "none"}
  ${renderSessionUpdatedAt(session.updatedAt, config.timezone)}`,
            )
            .join("\n");
          await reply.system(`\
Cannot close agent session: ${toAgentSessionKey(target)}
Referenced sessions:
${renderedSessions}
`);
          return;
        }

        try {
          const manager = await getAgentManager(target.agentKey);
          await manager.closeSession({ sessionId: target.agentSessionId });
          await reply.system(`Agent session closed: ${toAgentSessionKey(target)}.`);
        } catch (error) {
          await reply.system(`\
Failed to close agent session: ${toAgentSessionKey(target)}
${formatError(error)}
`);
        }
      },
    },
    {
      tokens: ["new"],
      usage: "/agent new <name> <command...>",
      description: "Save a new agent, or update an existing agent's command.",
      withArgs: true,
      run: async ({ args, reply, usage }) => {
        const [name, ...commandParts] = args;
        const command = commandParts.join(" ");
        if (!name || !command) {
          await reply.system(usage);
          return;
        }
        // Keep other fields such as configOptions when the agent already exists.
        const existing = stateStore.get().agents[name];
        stateStore.set((state) => {
          state.agents[name] = { ...existing, command };
        });
        await reply.system(
          existing ? `Updated agent command: ${name}` : `Saved new agent: ${name}`,
        );
      },
    },
    {
      tokens: ["config"],
      usage: "/agent config <name> [key=value ...]",
      description: "Show or update agent ACP config options.",
      withArgs: true,
      run: async ({ args, reply, usage }) => {
        if (args.length === 0) {
          await reply.system(usage);
          return;
        }
        const { agentKey, updates } = parseAgentConfigArgs(args);
        if (!stateStore.get().agents[agentKey]) {
          await reply.system(`Unknown agent: ${agentKey}`);
          return;
        }
        if (updates) {
          stateStore.set((state) => {
            const agent = state.agents[agentKey];
            const next = mergeAgentConfigOptions({
              current: agent.configOptions,
              updates,
            });
            if (next) {
              agent.configOptions = next;
            } else {
              delete agent.configOptions;
            }
          });
        }
        await reply.system(renderAgentConfig(stateStore.get().agents[agentKey].configOptions));
      },
    },
    {
      tokens: ["remove"],
      usage: "/agent remove <name>",
      description: "Remove an agent.",
      withArgs: true,
      run: async ({ args, reply, usage }) => {
        const name = args[0];
        const state = stateStore.get();
        if (!name) {
          await reply.system(usage);
          return;
        }
        if (!state.agents[name]) {
          await reply.system(`Unknown agent: ${name}`);
          return;
        }
        if (state.defaultAgent === name) {
          await reply.system(`Cannot remove default agent: ${name}`);
          return;
        }
        const referencedSessions = Object.entries(state.sessions).filter(
          ([, session]) => session.agentKey === name,
        );
        if (referencedSessions.length > 0) {
          const renderedSessions = referencedSessions
            .map(
              ([sessionName, session]) => `\
- ${sessionName}
  agent session id: ${session.agentSessionId ?? "none"}
  ${renderSessionUpdatedAt(session.updatedAt, config.timezone)}`,
            )
            .join("\n");
          await reply.system(`\
Cannot remove agent: ${name}
Referenced sessions:
${renderedSessions}
`);
          return;
        }
        stateStore.set((state) => {
          delete state.agents[name];
        });
        await reply.system(`Removed agent: ${name}`);
      },
    },
    {
      tokens: ["default"],
      usage: "/agent default [name]",
      description: "Show or set the default agent.",
      withArgs: true,
      run: async ({ args, reply }) => {
        const name = args[0];
        const state = stateStore.get();
        if (!name) {
          await reply.system(`Default agent: ${state.defaultAgent}`);
          return;
        }
        if (!state.agents[name]) {
          await reply.system(`Unknown agent: ${name}`);
          return;
        }
        stateStore.set((s) => {
          s.defaultAgent = name;
        });
        await reply.system(`Set default agent: ${name}`);
      },
    },
  ];

  const getCronRunner = () => handlerOptions.getCronRunner?.();
  const systemCronCommands: SystemCommandTree[string] = [
    {
      tokens: ["status"],
      usage: "/cron status",
      description: "Show cron scheduler status.",
      run: async ({ reply }) => {
        const cronRunner = getCronRunner();
        const jobs = cronStore.listJobs();
        const enabledJobs = jobs.filter((job) => job.enabled);
        await reply.system(`\
cron runner: ${cronRunner?.isRunning() ? "running" : "stopped"}
jobs: ${jobs.length}
enabled jobs: ${enabledJobs.length}
`);
      },
    },
    {
      tokens: ["start"],
      usage: "/cron start",
      description: "Start cron scheduler.",
      run: async ({ reply }) => {
        const cronRunner = getCronRunner();
        if (!cronRunner) {
          await reply.system("Cron runner is unavailable.");
          return;
        }
        cronRunner.start();
        await reply.system("Cron runner started.");
      },
    },
    {
      tokens: ["stop"],
      usage: "/cron stop",
      description: "Stop cron scheduler.",
      run: async ({ reply }) => {
        const cronRunner = getCronRunner();
        if (!cronRunner) {
          await reply.system("Cron runner is unavailable.");
          return;
        }
        cronRunner.stop();
        await reply.system("Cron runner stopped.");
      },
    },
    {
      tokens: ["add"],
      usage:
        "/cron add <id> <minute> <hour> <day-of-month> <month> <day-of-week> [--once] [--target <sessionName>] -- <prompt...>",
      description: "Add a cron job.",
      withArgs: true,
      run: async ({ splitArgs, reply, sessionName, metadata }) => {
        const cron = parseCronArgs(splitArgs, config.timezone);
        if (!cron.prompt) {
          await reply.system(`Missing prompt`);
          return;
        }
        let delivery = metadata?.cronDeliveryTarget;
        if (cron.target) {
          if (!stateStore.get().sessions[cron.target]) {
            await reply.system(`Unknown session: ${cron.target}`);
            return;
          }
          const deliveryBySession = parseSessionCronDeliveryTarget(cron.target);
          if (!deliveryBySession) {
            await reply.system(`Invalid session as delivery target: ${cron.target}`);
            return;
          }
          delivery = deliveryBySession;
          sessionName = cron.target;
        }
        if (!delivery) {
          await reply.system("Cannot add cron job: delivery target is unavailable.");
          return;
        }
        try {
          cronStore.addJob({
            id: cron.id,
            enabled: true,
            once: cron.once,
            schedule: cron.schedule,
            timezone: config.timezone,
            prompt: cron.prompt,
            target: {
              sessionName,
              delivery,
            },
          });
          getCronRunner()?.refresh();
          await reply.system(`Added cron job: ${cron.id}`);
        } catch (error) {
          await reply.system(`Failed to add cron job: ${formatError(error)}`);
        }
      },
    },
    {
      tokens: ["update"],
      usage:
        "/cron update <id> <minute> <hour> <day-of-month> <month> <day-of-week> [--target <sessionName>] [-- <prompt...>]",
      description: "Update a cron job.",
      withArgs: true,
      run: async ({ splitArgs, reply }) => {
        const cron = parseCronArgs(splitArgs, config.timezone);
        const job = cronStore.getJob(cron.id);
        if (!job) {
          await reply.system(`Unknown cron job: ${cron.id}`);
          return;
        }
        const patch: Partial<CronJob> = {
          schedule: cron.schedule,
          timezone: config.timezone,
        };
        if (cron.prompt) {
          patch.prompt = cron.prompt;
        }
        if (cron.target) {
          if (!stateStore.get().sessions[cron.target]) {
            await reply.system(`Unknown session: ${cron.target}`);
            return;
          }
          const deliveryBySession = parseSessionCronDeliveryTarget(cron.target);
          if (!deliveryBySession) {
            await reply.system(`Invalid session as delivery target: ${cron.target}`);
            return;
          }
          const delivery = deliveryBySession;
          patch.target = {
            sessionName: cron.target,
            delivery,
          };
        }
        try {
          cronStore.updateJob(cron.id, patch);
          getCronRunner()?.refresh();
          await reply.system(`Updated cron job: ${cron.id}`);
        } catch (error) {
          await reply.system(`Failed to update cron job: ${formatError(error)}`);
        }
      },
    },
    {
      tokens: ["list"],
      usage: "/cron list [--full]",
      description: "List cron jobs.",
      withArgs: true,
      run: async ({ args, reply }) => {
        const parsed = parseCronListArgs(args);
        const output = renderCronList(cronStore, { ...parsed, now: Date.now() });
        await reply.system(output);
      },
    },
    {
      tokens: ["show"],
      usage: "/cron show <id>",
      description: "Show a cron job.",
      withArgs: true,
      run: async ({ args, reply }) => {
        const id = parseCronIdArg(args);
        const job = cronStore.getJob(id);
        if (!job) {
          await reply.system(`Unknown cron job: ${id}`);
          return;
        }
        const output = renderCronShow(job, {
          latestRun: cronStore.getLatestRun({ cronId: id }),
          now: Date.now(),
        });
        await reply.system(output);
      },
    },
    {
      tokens: ["enable"],
      usage: "/cron enable <id>",
      description: "Enable a cron job.",
      withArgs: true,
      run: async ({ args, reply }) => {
        const id = parseCronIdArg(args);
        if (!cronStore.getJob(id)) {
          await reply.system(`Unknown cron job: ${id}`);
          return;
        }
        try {
          cronStore.updateJob(id, { enabled: true });
          getCronRunner()?.refresh();
          await reply.system(`Enabled cron job: ${id}`);
        } catch (error) {
          await reply.system(`Failed to enable cron job: ${formatError(error)}`);
        }
      },
    },
    {
      tokens: ["disable"],
      usage: "/cron disable <id>",
      description: "Disable a cron job.",
      withArgs: true,
      run: async ({ args, reply }) => {
        const id = parseCronIdArg(args);
        if (!cronStore.getJob(id)) {
          await reply.system(`Unknown cron job: ${id}`);
          return;
        }
        try {
          cronStore.updateJob(id, { enabled: false });
          getCronRunner()?.refresh();
          await reply.system(`Disabled cron job: ${id}`);
        } catch (error) {
          await reply.system(`Failed to disable cron job: ${formatError(error)}`);
        }
      },
    },
    {
      tokens: ["delete"],
      usage: "/cron delete <id>",
      description: "Delete a cron job.",
      withArgs: true,
      run: async ({ args, reply }) => {
        const id = parseCronIdArg(args);
        if (!cronStore.getJob(id)) {
          await reply.system(`Unknown cron job: ${id}`);
          return;
        }
        try {
          cronStore.deleteJob(id);
          getCronRunner()?.refresh();
          await reply.system(`Deleted cron job: ${id}`);
        } catch (error) {
          await reply.system(`Failed to delete cron job: ${formatError(error)}`);
        }
      },
    },
  ];

  const systemCommands: SystemCommandTree = {
    status: [
      {
        tokens: [],
        usage: "/status",
        description: "Show service status.",
        run: async ({ reply, sessionName }) => {
          await reply.system(`\
status: running
version: ${handlerOptions.version ?? "(unknown)"}
default agent: ${stateStore.get().defaultAgent}
env file: ${config.envFile ?? "(none)"}
home: ${config.home}
current session: ${sessionName}`);
        },
      },
    ],
    service: [
      {
        tokens: ["systemd", "install"],
        usage: "/service systemd install",
        description: "Install systemd service.",
        run: async ({ reply }) => {
          const message = handleSystemdInstall();
          await reply.system(message);
        },
      },
      {
        tokens: ["exit"],
        usage: "/service exit",
        description: "Exit acpella.",
        run: async ({ reply }) => {
          await reply.system("Exiting acpella.");
          handler.stop();
          handlerOptions.onServiceExit();
        },
      },
    ],
    cancel: [
      {
        tokens: [],
        usage: "/cancel",
        description: "Cancel the active agent turn.",
        run: async ({ reply, sessionName }) => {
          const session = activeSessions.get(sessionName);
          if (!session) {
            await reply.system("No active agent turn.");
            return;
          }
          cancelledSessions.add(session);
          let response = "Cancelled current agent turn.";
          try {
            await session.cancel();
          } catch (e) {
            console.error("[acp] cancel failed, killing agent process:", e);
            session.stop();
            response = "Cancelled current agent turn by killing the agent process.";
          }
          await reply.system(response);
        },
      },
    ],
    raw: [
      {
        tokens: [],
        usage: "/raw -- <prompt...>",
        description:
          "Send a prompt to the current agent session as typed, such as an agent slash command.",
        withArgs: true,
        run: async (context) => {
          const { splitArgs, reply, sessionName } = context;
          const prompt = splitArgs.body;
          if (splitArgs.head.length > 0 || !prompt?.trim()) {
            await reply.system(context.usage);
            return;
          }
          if (!stateStore.getSession(sessionName).agentSessionId) {
            await reply.system("No agent session yet. Send a normal message first.");
            return;
          }
          await handlePrompt({ ...context, text: prompt }, { raw: true });
        },
      },
    ],
    shell: [
      {
        tokens: [],
        usage: "/shell [--timeout=<seconds>] <command...>",
        description: "Run a shell command from ACPELLA_HOME with a default 10s timeout.",
        withArgs: true,
        run: async ({ args, reply }) => {
          const parsed = parseShellCommandArgs(args);
          const result = await handleShellCommand({
            ...parsed,
            cwd: config.home,
          });
          await reply.system(result);
        },
      },
    ],
    session: systemSessionCommands,
    agent: systemAgentCommands,
    cron: systemCronCommands,
  };

  // TODO: this parallel record was squeezed in as an afterthought for the
  // Telegram command menu (its only consumer, via `handler.commands` ->
  // `setMyCommands`); `/help` never shows these descriptions. The natural
  // unification is a first-class group description on the CommandTree util,
  // rendered in help output and derived here for menus, which also dissolves
  // the HandlerExtraCommands wrapper shape. `help` itself needs special-casing
  // since it is not a tree group.
  const systemCommandsMetadata: Record<string, string> = {
    help: "Show available commands",
    status: "Show service status",
    service: "Manager service",
    cancel: "Cancel currently active agent turn",
    raw: "Send a prompt to the agent as typed",
    shell: "Run shell commands",
    session: "Manage sessions",
    agent: "Manage agents",
    cron: "Manage cron jobs",
  };

  for (const [name, group] of Object.entries(handlerOptions.extraCommands ?? {})) {
    if (systemCommands[name]) {
      throw new Error(`Duplicate command group: ${name}`);
    }
    systemCommands[name] = group.commands;
    systemCommandsMetadata[name] = group.description;
  }

  const systemCommandHandler = new CommandHandler({
    commands: systemCommands,
    onUsage: async (usage, context) => {
      await context.reply.system(usage);
    },
  });

  const handle: Handler["handle"] = async (context) => {
    const reply = new ReplyManager({
      send: context.send,
      limit: context.replyLimit ?? MESSAGE_SPLIT_BUDGET,
    });
    const extraContext: HandlerExtraContext = { ...context, reply };

    const handledSystem = await systemCommandHandler.handle({
      text: extraContext.text,
      context: extraContext,
    });
    if (handledSystem) {
      return;
    }

    await handlePrompt(extraContext);
  };

  const handleCronPrompt: Handler["prompt"] = async ({ sessionName, text }) => {
    const chunks: string[] = [];
    const result = await handlePromptImpl({
      sessionName,
      text,
      onText: (chunk) => {
        chunks.push(chunk);
      },
    });
    if (result.cancelled) {
      throw new Error("Agent turn cancelled.");
    }
    return chunks.join("");
  };

  let started = false;

  const handler: Handler = {
    start() {
      if (!started) {
        started = true;
        stateStore.watcher.start();
      }
    },
    stop() {
      if (started) {
        started = false;
        stateStore.watcher.stop();
        for (const session of activeSessions.values()) {
          session.stop();
        }
      }
    },
    handle,
    prompt: handleCronPrompt,
    commands: systemCommandsMetadata,
  };

  return handler;
}
