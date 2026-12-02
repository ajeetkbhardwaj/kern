import { AgentRuntime, ContextBuilder, EventBus, Compactor, ResourceLoader, buildResourceSection, resolveSkillInvocation } from "@kern/agent-core";
import { SessionManager, SessionStore } from "@kern/session-store";
import {
  BackgroundJobManager,
  ToolRegistry,
  createReadTool,
  createWriteTool,
  createEditTool,
  createBashTool,
  createBashStatusTool,
  createBashStopTool,
  createGitStatusTool,
  createGitDiffTool,
  createGitLogTool,
  createGrepTool,
  createFindTool,
  createTodoTool,
  createWebFetchTool,
  createAskUserTool,
  DefaultPolicy,
  DEFAULT_POLICY_CONFIG,
  DEFAULT_SAFETY_POLICY_CONFIG,
  HookRegistry,
  HookExecutor,
  getDefaultSessionHooks,
  registerDefaultBuiltinHandlers,
  loadDefaultHookConfigs,
  type AuditLogger,
  type PolicyConfig,
} from "@kern/tools";
import { KernError, createLogger, type AskUserRequest, type Logger, type ModelAdapter, type ModelInfo, type AgentEventListener, type ToolResult, type ThinkingLevel, type ToolDefinition, type CostSnapshot } from "@kern/protocol";
import { createWebSearchTool } from "@kern/search";
import { ConnectManager, type LoadMcpConfigsOptions } from "@kern/connects";
import { SubagentManager, type LoadSubagentsOptions } from "@kern/subagents";
import type { BudgetLimits, BudgetUsage, ContextUsage } from "@kern/agent-core";
import { SettingsManager, type PermissionRulesSettings } from "./settings.js";

export interface CreateAgentSessionOptions {
  cwd: string;
  logger?: Logger;
  storageRoot?: string;
  /** Policy controls. Conservative defaults apply when omitted. */
  policy?: Partial<PolicyConfig>;
  /** Safety mode: "strict" | "balanced" | "restricted" | "autonomous". Default "balanced". */
  safetyMode?: "strict" | "balanced" | "restricted" | "autonomous";
  /** Declarative bash permission rules (deny → allow → ask). */
  permissionRules?: PermissionRulesSettings;
  /** Resource budgets. Conservative defaults apply when omitted. */
  budgets?: Partial<BudgetLimits>;
  /** Approval callback for write/exec/destructive ops. Absent = deny. */
  requestApproval?: (prompt: string, meta?: import("@kern/tools").ApprovalMeta) => Promise<boolean | "session">;
  /** Interactive user-question callback for ask-user tool. Absent = unavailable. */
  askUser?: (request: AskUserRequest) => Promise<string | null>;
  /** Load AGENTS.md + skill catalog into the system prompt. Default true. */
  loadResources?: boolean;
  /** Compact automatically at safe boundaries. Default true. */
  enableCompaction?: boolean;
  /** Inject a real model adapter. Defaults to an unconfigured fail-closed adapter requiring login. */
  model?: ModelAdapter;
  /** Ordered fallback adapters to use if the primary model fails on a turn. */
  fallbackModels?: ModelAdapter[];
  /** Opt-in extra tools. Registered after built-ins; name collisions are refused. */
  extraTools?: ToolDefinition[];
  /** Auto-discover and connect MCP servers from mcp.json / env. Default true. */
  enableConnects?: boolean;
  /** Optional MCP config options (extraConfigPaths, allowProjectStdio, etc.). */
  connectsOptions?: LoadMcpConfigsOptions;
  /** Optional pre-created ConnectManager instance. */
  connectManager?: ConnectManager;
  /** Auto-discover configured subagents/A2A team members (zero active by default). Default true. */
  enableSubagents?: boolean;
  /** Optional subagent discovery/trust config options. */
  subagentsOptions?: LoadSubagentsOptions;
  /** Optional pre-created SubagentManager instance. */
  subagentManager?: SubagentManager;
  /** Default reasoning mode for the active model. */
  thinkingLevel?: ThinkingLevel;
  /** Resume the most recent session instead of creating a new one. */
  resume?: boolean;
  /** Resume a specific session by session ID or file path. */
  resumeSession?: string;
  /** Optional audit logger for tool executions. */
  auditLogger?: AuditLogger;
}

export interface AgentSession {
  prompt(text: string, opts?: { signal?: AbortSignal; allowedTools?: string[] }): Promise<void>;
  subscribe(listener: AgentEventListener): () => void;
  budgetUsage(): BudgetUsage;
  budgetLimits?(): BudgetLimits;
  setBudgetLimits?(limits: Partial<BudgetLimits>): BudgetLimits;
  isBusy(): boolean;
  setModel(adapter: ModelAdapter): Promise<void>;
  modelInfo(): ModelInfo;
  /** Current reasoning mode for the active model. */
  thinkingMode(): ThinkingLevel;
  setThinkingLevel(level: ThinkingLevel): Promise<void>;
  /** Manual compaction. Resolves null when there is nothing to compact. */
  compact(instructions?: string): Promise<{ summary: string; replacesThroughId: string } | null>;
  /** Token usage of the most recent context build. */
  contextUsage(): ContextUsage | null;
  approvalMode(): string;
  setApprovalMode(mode: "ask" | "never" | "auto-allowlist"): boolean;
  /** Safety mode: "strict" | "balanced" | "restricted" | "autonomous". */
  safetyMode(): "strict" | "balanced" | "restricted" | "autonomous";
  setSafetyMode(mode: "strict" | "balanced" | "restricted" | "autonomous"): boolean;
  allowToolForSession(toolName: string): boolean;
  toolNames(): string[];
  callToolAsUser(name: string, args: unknown, signal?: AbortSignal): Promise<ToolResult>;
  abort?(): boolean;
  dispose(): void;
  isDisposed(): boolean;
  sessionName(): string | null;
  activeLeafId?(): string | null;
  setSessionName?(name: string): Promise<string | null>;
  deleteSession?(): Promise<boolean>;
  steeredPrompt?(text: string, opts?: { signal?: AbortSignal; allowedTools?: string[] }): Promise<void>;
  followUp?(text: string, opts?: { signal?: AbortSignal; allowedTools?: string[] }): Promise<void>;
  newSession?(): Promise<{ session: AgentSession; manager: SessionManager }>;
  switchSession?(file: string): Promise<{ session: AgentSession; manager: SessionManager }>;
  fork?(entryId?: string): Promise<{ session: AgentSession; manager: SessionManager }>;
  importFromJsonl?(filePath: string): Promise<{ session: AgentSession; manager: SessionManager }>;
  branchSummary?(fromId: string, summary: string): Promise<string | null>;
  listSessions?(): Promise<string[]>;
  usageSummary?(): CostSnapshot;
  exportMarkdown?(): string;
  /** Live MCP / external connector hub for this session. */
  connects?: ConnectManager;
  /** Opt-in team subagents & remote A2A delegation manager (dormant when 0 configured). */
  subagents?: SubagentManager;
}

export interface AgentSessionRuntime {
  session: AgentSession;
  manager: SessionManager;
}

export interface SessionRuntimeOps {
  newSession(): Promise<AgentSessionRuntime>;
  switchSession(file: string): Promise<AgentSessionRuntime>;
  fork(entryId?: string): Promise<AgentSessionRuntime>;
  importFromJsonl(filePath: string): Promise<AgentSessionRuntime>;
}

export async function createAgentSession(
  options: CreateAgentSessionOptions,
): Promise<{ session: AgentSession; manager: SessionManager }> {

  const settings = await SettingsManager.load(options.cwd);
  const effectivePermissionRules: PermissionRulesSettings | undefined =
    settings.permissionRules || options.permissionRules
      ? {
          denyRules: [...new Set([...(settings.permissionRules?.denyRules ?? []), ...(options.permissionRules?.denyRules ?? [])])],
          allowRules: [...new Set([...(settings.permissionRules?.allowRules ?? []), ...(options.permissionRules?.allowRules ?? [])])],
          askRules: [...new Set([...(settings.permissionRules?.askRules ?? []), ...(options.permissionRules?.askRules ?? [])])],
        }
      : undefined;
  const effectiveProps: CreateAgentSessionOptions & { _explicitThinkingLevel?: ThinkingLevel; _settingsThinkingLevel?: ThinkingLevel } = {
    ...options,
    policy: { ...(settings.policy ?? {}), ...(options.policy ?? {}) },
    safetyMode: options.safetyMode ?? settings.safetyMode,
    permissionRules: effectivePermissionRules,
    budgets: { ...(settings.budgets ?? {}), ...(options.budgets ?? {}) },
    thinkingLevel: options.thinkingLevel ?? settings.thinkingLevel ?? "medium",
    _explicitThinkingLevel: options.thinkingLevel,
    _settingsThinkingLevel: settings.thinkingLevel,
  };
  return createSessionRuntime(effectiveProps);
}

async function createSessionRuntime(options: CreateAgentSessionOptions): Promise<{ session: AgentSession; manager: SessionManager }> {
  const logger = options.logger ?? createLogger("info");
  const policyConfig = { ...DEFAULT_POLICY_CONFIG, ...(options.policy ?? {}) };
  const store = new SessionStore({ storageRoot: options.storageRoot, logger });
  let manager: SessionManager;
  if (options.resumeSession) {
    const found = await store.findSessionById(options.cwd, options.resumeSession);
    if (found) manager = await SessionManager.resume(store, options.cwd, found.filePath);
    else manager = await SessionManager.create(store, options.cwd);
  } else if (options.resume) {
    manager = await SessionManager.resume(store, options.cwd);
  } else {
    manager = await SessionManager.create(store, options.cwd);
  }

  return buildSessionWithRuntime(options, manager, logger);
}

async function buildSessionWithRuntime(
  options: CreateAgentSessionOptions & { _explicitThinkingLevel?: ThinkingLevel; _settingsThinkingLevel?: ThinkingLevel },
  manager: SessionManager,
  logger: Logger,
): Promise<{ session: AgentSession; manager: SessionManager }> {
  const policyConfig = { ...DEFAULT_POLICY_CONFIG, ...(options.policy ?? {}) };
  const policy = new DefaultPolicy(policyConfig, { ...DEFAULT_SAFETY_POLICY_CONFIG, mode: options.safetyMode ?? "balanced" });
  if (options.permissionRules) {
    policy.extendPermissionRules(options.permissionRules);
  }
  const hookRegistry = new HookRegistry();
  registerDefaultBuiltinHandlers();
  for (const reg of getDefaultSessionHooks()) {
    hookRegistry.register(reg);
  }
  await loadDefaultHookConfigs(hookRegistry, options.cwd).catch((error) => {
    logger.warn("hook_config_load_failed", { error: error instanceof Error ? error.message : String(error) });
  });
  const hookExecutor = new HookExecutor(hookRegistry);
  const backgroundJobs = new BackgroundJobManager();
  const tools = new ToolRegistry({
    workspaceRoot: options.cwd,
    policy,
    maxToolMs: 120_000,
    requestApproval: options.requestApproval,
    askUser: options.askUser,
    ...(options.auditLogger ? { auditLogger: options.auditLogger } : {}),
    sessionId: manager.sessionId ?? undefined,
    hookExecutor,
  });
  tools.register(createReadTool(options.cwd));
  tools.register(createWriteTool(options.cwd));
  tools.register(createEditTool(options.cwd));
  tools.register(createBashTool({ root: options.cwd, backgroundManager: backgroundJobs }));
  tools.register(createBashStatusTool(backgroundJobs));
  tools.register(createBashStopTool(backgroundJobs));
  tools.register(createGitStatusTool(options.cwd));
  tools.register(createGitDiffTool(options.cwd));
  tools.register(createGitLogTool(options.cwd));
  tools.register(createGrepTool(options.cwd));
  tools.register(createFindTool(options.cwd));
  tools.register(createTodoTool(options.cwd));
  tools.register(createWebFetchTool());
  tools.register(createWebSearchTool());
  tools.register(createAskUserTool());

  const ownsConnectManager = !options.connectManager;
  const connectManager =
    options.connectManager ??
    new ConnectManager({
      cwd: options.cwd,
      logger,
      ...(options.connectsOptions ?? {}),
    });
  connectManager.bindRegistry(tools);
  if (options.enableConnects !== false && ownsConnectManager) {
    try {
      const { warnings } = await connectManager.discoverAndConnect();
      for (const w of warnings) {
        logger.warn("mcp_connect_notice", { message: w });
      }
    } catch (error) {
      logger.warn("mcp_connect_disabled", {
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  for (const extra of options.extraTools ?? []) {
    if (tools.has(extra.name)) {
      logger.warn("extra_tool_name_collision", { name: extra.name });
      continue;
    }
    tools.register(extra);
  }

  const events = new EventBus(logger);

  const contextBuilder = new ContextBuilder({
    baseSystemPrompt:
      "You are Abhikarta, a minimal coding agent. Use tools when needed. When answering with web-search or web-fetch, verify primary pages when snippets are incomplete, cite factual claims inline as [n], and end with a References section listing each cited [n] title and full URL.",
    toolRegistry: tools,
    logger,
  });

  if (options.loadResources !== false) {
    const loader = new ResourceLoader({ logger });
    const project = await loader.load(options.cwd);
    for (const diagnostic of project.diagnostics) {
      logger.warn("resource_diagnostic", { diagnostic });
    }
    const section = buildResourceSection(project);
    if (section) contextBuilder.setSystemExtra(section);
  }

  let persistedThinkingLevel: ThinkingLevel | undefined;
  for (const entry of manager.getActivePath()) {
    if (
      entry.type === "model_change" &&
      (entry.thinkingLevel === "off" || entry.thinkingLevel === "low" || entry.thinkingLevel === "medium" || entry.thinkingLevel === "high")
    ) {
      persistedThinkingLevel = entry.thinkingLevel;
    }
  }
  const resolvedThinkingLevel: ThinkingLevel =
    options._explicitThinkingLevel ?? persistedThinkingLevel ?? options._settingsThinkingLevel ?? options.thinkingLevel ?? "medium";

  let activeModelAdapter = options.model ?? createUnconfiguredModel();
  const runtime = new AgentRuntime({
    model: activeModelAdapter,
    fallbackModels: options.fallbackModels,
    tools,
    sessions: manager,
    contextBuilder,
    events,
    logger,
    budgets: options.budgets,
    compactor: options.enableCompaction === false ? null : new Compactor({ logger }),
    defaultThinkingLevel: resolvedThinkingLevel,
    hookExecutor,
    requestApproval: options.requestApproval,
  });

  const ownsSubagentManager = !options.subagentManager;
  const subagentManager =
    options.subagentManager ??
    new SubagentManager({
      cwd: options.cwd,
      logger,
      ...(options.subagentsOptions ?? {}),
    });
  if (options.enableSubagents !== false) {
    subagentManager.bindRuntime(tools, {
      cwd: options.cwd,
      logger,
      getModel: () => activeModelAdapter,
      getThinkingLevel: () => runtime.thinkingMode(),
      getParentBudget: () => runtime.budgetTracker(),
      getBudgetLimits: () => runtime.budgetLimits(),
      getPolicyConfig: () => policyConfig,
      getSafetyMode: () => policy.safetyMode(),
      getPermissionRules: () => options.permissionRules,
      requestApproval: options.requestApproval,
      askUser: options.askUser,
      connects: connectManager,
      contextBuilder,
      storageRoot: options.storageRoot,
      parentSessionId: manager.sessionId,
    });
    if (ownsSubagentManager) {
      try {
        const { warnings } = await subagentManager.discover();
        for (const w of warnings) {
          logger.warn("subagent_discovery_notice", { message: w });
        }
      } catch (error) {
        logger.warn("subagent_discovery_failed", {
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
  if (policyConfig.allowlistTools.length > 0) {
    tools.setActiveTools(policyConfig.allowlistTools);
  }

  const prepareTurnInput = async (
    text: string,
    turnOpts?: { signal?: AbortSignal; allowedTools?: string[] },
  ): Promise<{ text: string; opts: { signal?: AbortSignal; allowedTools?: string[] } }> => {
    const trimmed = text.trim();
    if (!trimmed.toLowerCase().startsWith("/skill:")) {
      return { text, opts: turnOpts ?? {} };
    }
    const resolved = await resolveSkillInvocation(trimmed, options.cwd);
    if (resolved.error) {
      throw new Error(resolved.error);
    }
    if (resolved.matched && resolved.expandedPrompt) {
      const allowedTools = turnOpts?.allowedTools ?? resolved.skill?.allowedTools;
      return {
        text: resolved.expandedPrompt,
        opts: {
          ...(turnOpts ?? {}),
          ...(allowedTools !== undefined ? { allowedTools } : {}),
        },
      };
    }
    return { text, opts: turnOpts ?? {} };
  };

  const session: AgentSession = {
    prompt: async (text, opts) => {
      const prepared = await prepareTurnInput(text, opts);
      return runtime.runUserTurn(prepared.text, prepared.opts);
    },
    subscribe: (l) => events.subscribe(l),
    budgetUsage: () => runtime.budgetUsage(),
    budgetLimits: () => runtime.budgetLimits(),
    setBudgetLimits: (limits) => runtime.setBudgetLimits(limits),
    isBusy: () => runtime.isBusy(),
    setModel: async (adapter) => {
      await runtime.setModel(adapter);
      activeModelAdapter = adapter;
    },
    modelInfo: () => runtime.modelInfo(),
    thinkingMode: () => runtime.thinkingMode(),
    setThinkingLevel: (level) => runtime.setThinkingLevel(level),
    compact: (instructions) => runtime.compactNow(instructions),
    contextUsage: () => runtime.contextUsage(),
    approvalMode: () => runtime.approvalMode(),
    setApprovalMode: (mode) => runtime.setApprovalMode(mode),
    safetyMode: () => policy.safetyMode(),
    setSafetyMode: (mode) => policy.setSafetyMode(mode),
    allowToolForSession: (toolName) => runtime.allowToolForSession(toolName),
    toolNames: () => runtime.toolNames(),
    callToolAsUser: (name, args, signal) => runtime.callToolAsUser(name, args, signal),
    abort: () => runtime.abort(),
    dispose: () => {
      if (ownsSubagentManager) void subagentManager.dispose();
      void backgroundJobs.dispose();
      if (ownsConnectManager) void connectManager.dispose();
      runtime.dispose();
    },
    connects: connectManager,
    subagents: subagentManager,
    isDisposed: () => runtime.isDisposed(),
    sessionName: () => manager.sessionName,
    activeLeafId: () => manager.activeLeafId,
    setSessionName: async (name) => {
      const entry = await manager.setSessionName(name);
      return entry.name;
    },
    deleteSession: async () => {
      if (!manager.sessionFile) return false;
      return manager.deleteSession(manager.sessionFile);
    },
    steeredPrompt: async (text, opts) => {
      const prepared = await prepareTurnInput(text, opts);
      return runtime.runUserTurn(prepared.text, { ...prepared.opts, steer: true });
    },
    followUp: async (text, opts) => {
      const prepared = await prepareTurnInput(text, opts);
      return runtime.runUserTurn(prepared.text, { ...prepared.opts, followUp: true });
    },
    newSession: async () => {
      const nextOptions = { ...options, resume: false };
      return createSessionRuntime(nextOptions);
    },
    switchSession: async (filePath: string) => {
      const nextOptions = { ...options, resume: true };
      const nextStore = new SessionStore({ storageRoot: options.storageRoot, logger });
      const nextManager = await SessionManager.resume(nextStore, options.cwd, filePath);
      return buildSessionWithRuntime(nextOptions, nextManager, logger);
    },
    fork: async (entryId?: string) => {
      const nextManager = await manager.forkToNewSession(entryId);
      return buildSessionWithRuntime({ ...options, resume: false }, nextManager, logger);
    },
    importFromJsonl: async (filePath: string) => {
      const nextStore = new SessionStore({ storageRoot: options.storageRoot, logger });
      const nextManager = await SessionManager.resume(nextStore, options.cwd, filePath);
      return buildSessionWithRuntime({ ...options, resume: false }, nextManager, logger);
    },
    branchSummary: async (fromId: string, summary: string) => {
      const entry = await manager.appendBranchSummary(fromId, summary);
      return entry.summary;
    },
    listSessions: async () => manager.listSessions(20),
    usageSummary: () => runtime.budgetUsage(),
    exportMarkdown: () => {
      const lines: string[] = [`# Abhikarta Session ${manager.sessionId ?? ""}`.trim()];
      if (manager.sessionName) lines.push(`Name: ${manager.sessionName}`);
      lines.push("");
      for (const entry of manager.getActivePath()) {
        if (entry.type === "compaction") {
          lines.push(`## Compaction (${entry.timestamp})`, "", entry.summary, "");
        } else if (entry.type === "branch_summary") {
          lines.push(`## Branch Summary (${entry.timestamp})`, "", entry.summary, "");
        } else if (entry.type === "message") {
          lines.push(`## ${entry.message.role.toUpperCase()} (${entry.timestamp})`, "");
          for (const block of entry.message.content) {
            if (block.type === "text") lines.push(block.text, "");
            else if (block.type === "tool_call") lines.push(`- tool_call: \`${block.name}\``, "");
            else if (block.type === "tool_result") {
              const txt = block.content.map((c) => c.text).join("\n");
              lines.push(`- tool_result${block.isError ? " (error)" : ""}:`, "```", txt, "```", "");
            }
          }
        }
      }
      return lines.join("\n");
    },
  };
  return { session, manager };
}

export const UNCONFIGURED_MODEL_PROVIDER = "unconfigured" as const;

export function isUnconfiguredModel(info: Pick<ModelInfo, "provider">): boolean {
  return info.provider === UNCONFIGURED_MODEL_PROVIDER;
}

export function createUnconfiguredModel(): ModelAdapter {
  return {
    info: {
      provider: UNCONFIGURED_MODEL_PROVIDER,
      modelId: "not-logged-in",
      contextWindow: 128_000,
      maxOutputTokens: 4_000,
    },
    async *stream() {
      throw KernError.model(
        "auth",
        "No model configured. Log in with your own provider credentials via /login, `abhikarta login`, or the Login button.",
      );
    },
  };
}
