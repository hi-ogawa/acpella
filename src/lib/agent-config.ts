type AgentConfigUpdates = Record<string, string | undefined>;

export function parseAgentConfigArgs(args: string[]): {
  agentKey: string;
  updates?: AgentConfigUpdates;
} {
  const [agentKey, ...rest] = args;
  if (!agentKey) {
    throw new Error("Missing agent name.");
  }
  if (rest.length === 0) {
    return { agentKey };
  }

  const updates: AgentConfigUpdates = {};
  for (const arg of rest) {
    const eqIdx = arg.indexOf("=");
    if (eqIdx <= 0) {
      throw new Error(`Invalid argument: ${arg}\nExpected key=value pairs.`);
    }
    const key = arg.slice(0, eqIdx);
    const value = arg.slice(eqIdx + 1);
    updates[key] = value.length > 0 ? value : undefined;
  }

  return { agentKey, updates };
}

export function mergeAgentConfigOptions(options: {
  current?: Record<string, string>;
  updates: AgentConfigUpdates;
}): Record<string, string> | undefined {
  const next: Record<string, string> = { ...options.current };
  for (const [key, value] of Object.entries(options.updates)) {
    if (value === undefined) {
      delete next[key];
    } else {
      next[key] = value;
    }
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

export function renderAgentConfig(configOptions?: Record<string, string>): string {
  const entries = Object.entries(configOptions ?? {});
  if (entries.length === 0) {
    return "No config options.";
  }
  return entries.map(([key, value]) => `${key}: ${value}`).join("\n");
}

export function renderAgentListLine(options: {
  agentKey: string;
  command: string;
  configOptions?: Record<string, string>;
  isDefault: boolean;
}): string {
  const marker = options.isDefault ? " (default)" : "";
  const lines = [`- ${options.agentKey} -> ${options.command}${marker}`];
  const entries = Object.entries(options.configOptions ?? {});
  if (entries.length > 0) {
    const formatted = entries.map(([key, value]) => `${key}=${value}`).join(" ");
    lines.push(`  config: ${formatted}`);
  }
  return lines.join("\n");
}
