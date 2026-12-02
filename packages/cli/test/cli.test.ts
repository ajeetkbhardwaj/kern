import { describe, expect, it } from "vitest";
import { execFile, spawn } from "node:child_process";
import { createServer } from "node:http";
import { promisify } from "node:util";
import { resolve, join } from "node:path";
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";

const execFileAsync = promisify(execFile);
const CLI_ENTRY = resolve(process.cwd(), "packages/cli/src/main.ts");
const CLI_DIST = resolve(process.cwd(), "packages/cli/dist/main.js");
const TSX_BIN = resolve(process.cwd(), "node_modules/.bin/tsx");
const runTsxCli = (args: string[], opts?: { env?: NodeJS.ProcessEnv }) =>
  execFileAsync(TSX_BIN, ["--conditions=development", CLI_ENTRY, ...args], { encoding: "utf8", ...opts });

describe("CLI v1.0 flags and modes", () => {
  it("prints version with --version (both tsx source and compiled dist binary)", async () => {
    const { stdout } = await runTsxCli(["--version"]);
    expect(stdout.trim()).toBe("abhikarta v1.0.0");

    if (existsSync(CLI_DIST)) {
      const distRes = await execFileAsync(process.execPath, [CLI_DIST, "--version"]);
      expect(distRes.stdout.trim()).toBe("abhikarta v1.0.0");
    }
  }, 15_000);

  it("includes new v1.0 and MCP flags in --help output", async () => {
    const { stdout } = await runTsxCli(["--help"]);
    expect(stdout).toContain("--max-turns");
    expect(stdout).toContain("--max-wall-time-ms");
    expect(stdout).toContain("--max-tool-calls-per-turn");
    expect(stdout).toContain("--max-total-tool-calls");
    expect(stdout).toContain("--no-mcp");
    expect(stdout).toContain("abhikarta login");
    expect(stdout).toContain("abhikarta logout");
    expect(stdout).toContain("abhikarta mcp");
    expect(stdout).toContain("abhikarta agents");
    expect(stdout).toContain("--json");
    expect(stdout).toContain("--version");
  }, 15_000);

  it("supports `kern login`, `kern login --list`, and `kern logout` with isolated ~/.kern store", async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "kern-cli-auth-"));
    const env = { ...process.env, HOME: fakeHome };
    try {
      const loginRes = await runTsxCli(
        [
          "login",
          "openai",
          "--base-url",
          "http://127.0.0.1:4010/v1",
          "--model",
          "gpt-4o-mini",
          "--api-key",
          "sk-test-login-secret-1234",
          "--no-test",
          "--default",
        ],
        { env },
      );
      expect(loginRes.stdout).toContain("Logged in to openai");

      const authRaw = JSON.parse(readFileSync(join(fakeHome, ".kern", "auth.json"), "utf8")) as Record<string, { apiKey: string }>;
      expect(authRaw["openai"]?.apiKey).toBe("sk-test-login-secret-1234");
      const modelsRaw = readFileSync(join(fakeHome, ".kern", "models.json"), "utf8");
      expect(modelsRaw).not.toContain("sk-test-login-secret-1234");

      const listRes = await runTsxCli(["login", "--list"], { env });
      expect(listRes.stdout).toContain("openai");
      expect(listRes.stdout).toContain("logged in");
      expect(listRes.stdout).not.toContain("sk-test-login-secret-1234");

      const logoutRes = await runTsxCli(["logout", "openai"], { env });
      expect(logoutRes.stdout).toContain("Logged out of openai");

      const authAfter = JSON.parse(readFileSync(join(fakeHome, ".kern", "auth.json"), "utf8")) as Record<string, unknown>;
      expect(authAfter["openai"]).toBeUndefined();
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  }, 15_000);

  it("lists built-in connector presets via `kern mcp presets`", async () => {
    const { stdout } = await runTsxCli(["mcp", "presets"]);
    expect(stdout).toContain("context7");
    expect(stdout).toContain("github");
    expect(stdout).toContain("playwright");
  }, 15_000);

  it("emits NDJSON agent events with --print --json against a configured model and fails closed without credentials", async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "kern-cli-json-"));
    const srv = createServer((req, res) => {
      if (req.url?.endsWith("/chat/completions") && req.method === "POST") {
        req.resume();
        req.on("end", () => {
          res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
          res.write(`data: ${JSON.stringify({ id: "c1", choices: [{ index: 0, delta: { content: "hi there" }, finish_reason: "stop" }] })}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as { port: number }).port;
    try {
      const { stdout } = await runTsxCli(
        [
          "--print",
          "--json",
          "--no-resources",
          "--no-compaction",
          "--no-mcp",
          "--no-agents",
          "--base-url",
          `http://127.0.0.1:${port}/v1`,
          "--model",
          "mock-json",
          "--api-key",
          "sk-mock",
          "hello",
        ],
        { env: { ...process.env, HOME: fakeHome } },
      );
      const lines = stdout
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { type: string });
      const types = lines.map((l) => l.type);
      expect(types).toContain("agent_start");
      expect(types).toContain("agent_end");
      expect(types).toContain("agent_settled");

      // Without credentials/model configured, --print --json must fail closed with E_MODEL_AUTH (never a fake model).
      const unauth = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolvePromise) => {
        const child = spawn(
          TSX_BIN,
          ["--conditions=development", CLI_ENTRY, "--print", "--json", "--no-resources", "--no-compaction", "--no-mcp", "--no-agents", "hello"],
          { env: { ...process.env, HOME: fakeHome }, stdio: ["ignore", "pipe", "pipe"] },
        );
        let out = "";
        let err = "";
        child.stdout.on("data", (d) => (out += d.toString()));
        child.stderr.on("data", (d) => (err += d.toString()));
        child.on("close", (code) => resolvePromise({ code, stdout: out, stderr: err }));
      });
      expect(unauth.code).toBe(1);
      expect(unauth.stdout).toContain("E_MODEL_AUTH");
      expect(unauth.stdout + unauth.stderr).not.toContain("fake-v1");
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
      rmSync(fakeHome, { recursive: true, force: true });
    }
  }, 15_000);

  it("validates custom models.json files including fallbackModels with --validate-config", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kern-cli-cfg-"));
    try {
      const validCfg = join(dir, "valid.json");
      writeFileSync(
        validCfg,
        JSON.stringify({
          defaultProvider: "local",
          defaultModel: "m1",
          fallbackModels: ["backup/m2"],
          providers: {
            local: { baseUrl: "http://localhost:11434/v1", models: [{ id: "m1" }] },
            backup: { baseUrl: "http://localhost:1234/v1", models: [{ id: "m2" }] },
          },
        }),
      );
      const { stdout } = await runTsxCli(["--validate-config", "--config", validCfg]);
      expect(stdout).toContain("Configuration valid:");
      expect(stdout).toContain("local, backup");

      const badCfg = join(dir, "bad.json");
      writeFileSync(
        badCfg,
        JSON.stringify({
          defaultProvider: "local",
          defaultModel: "m1",
          fallbackModels: ["missing/m2"],
          providers: {
            local: { baseUrl: "http://localhost:11434/v1", models: [{ id: "m1" }] },
          },
        }),
      );
      await expect(runTsxCli(["--validate-config", "--config", badCfg])).rejects.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  it("manages multi-format subagents via `kern agents` (format, init yaml/md, list, disable, enable, remove)", async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "kern-cli-agents-home-"));
    const projDir = mkdtempSync(join(tmpdir(), "kern-cli-agents-proj-"));
    const env = { ...process.env, HOME: fakeHome };
    try {
      const fmtRes = await runTsxCli(["agents", "format"], { env });
      expect(fmtRes.stdout).toContain("Markdown with frontmatter");
      expect(fmtRes.stdout).toContain("Single-agent YAML");

      const initRes = await runTsxCli(
        ["agents", "init", "reviewer", "--format", "yaml", "--preset", "reviewer", "--project", "--cwd", projDir],
        { env },
      );
      expect(initRes.stdout).toContain("reviewer.yaml");
      const yamlBody = readFileSync(join(projDir, ".kern", "agents", "reviewer.yaml"), "utf8");
      expect(yamlBody).toContain("name: reviewer");
      expect(yamlBody).toContain("mode: readonly");

      const listRes = await runTsxCli(["agents", "list", "--cwd", projDir], { env });
      expect(listRes.stdout).toContain("reviewer\tlocal\tproject\tready");

      const disRes = await runTsxCli(["agents", "disable", "reviewer", "--cwd", projDir], { env });
      expect(disRes.stdout).toContain("reviewer: disabled");

      const enRes = await runTsxCli(["agents", "enable", "reviewer", "--cwd", projDir], { env });
      expect(enRes.stdout).toContain("reviewer: ready");

      await expect(
        runTsxCli(["agents", "add", "..", "--project", "--cwd", projDir], { env }),
      ).rejects.toThrow();

      const rmRes = await runTsxCli(["agents", "remove", "reviewer", "--project", "--cwd", projDir], { env });
      expect(rmRes.stdout).toContain('Removed subagent "reviewer"');
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
      rmSync(projDir, { recursive: true, force: true });
    }
  }, 20_000);

  it("handles interactive ask_user_request and approval_request (allow + deny) in --rpc mode", async () => {
    const projDir = mkdtempSync(join(tmpdir(), "kern-cli-rpc-"));
    let llmCall = 0;
    const server = createServer((req, res) => {
      if (req.url?.endsWith("/chat/completions") && req.method === "POST") {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
          llmCall += 1;
          res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
          const sendChunk = (delta: Record<string, unknown>, finishReason: string | null = null) => {
            res.write(`data: ${JSON.stringify({ id: `c_${llmCall}`, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`);
          };
          if (llmCall === 1) {
            sendChunk({
              tool_calls: [{ index: 0, id: "call_ask", type: "function", function: { name: "ask-user", arguments: JSON.stringify({ question: "Target env?", options: ["staging", "prod"] }) } }],
            }, "tool_calls");
          } else if (llmCall === 2) {
            sendChunk({
              tool_calls: [{ index: 0, id: "call_write_ok", type: "function", function: { name: "write", arguments: JSON.stringify({ path: "env.txt", content: "staging\n" }) } }],
            }, "tool_calls");
          } else if (llmCall === 3) {
            sendChunk({ content: "Wrote staging file." }, "stop");
          } else if (llmCall === 4) {
            sendChunk({
              tool_calls: [{ index: 0, id: "call_write_deny", type: "function", function: { name: "write", arguments: JSON.stringify({ path: "denied.txt", content: "nope\n" }) } }],
            }, "tool_calls");
          } else {
            sendChunk({ content: "Write was denied." }, "stop");
          }
          res.write("data: [DONE]\n\n");
          res.end();
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;

    const child = spawn(
      TSX_BIN,
      [
        "--conditions=development",
        CLI_ENTRY,
        "--rpc",
        "--cwd",
        projDir,
        "--base-url",
        `http://127.0.0.1:${port}/v1`,
        "--model",
        "mock-1",
        "--api-key",
        "dummy-key",
        "--no-mcp",
        "--no-agents",
        "--no-resources",
        "--no-compaction",
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );

    try {
      const rl = createInterface({ input: child.stdout });
      const seenAskUsers: string[] = [];
      const seenApprovals: string[] = [];
      let approveNext = true;
      const rpcReplies = new Map<number, (msg: { result?: unknown; error?: unknown }) => void>();

      rl.on("line", (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line) as {
          id?: number | string;
          method?: string;
          params?: Record<string, unknown>;
          result?: unknown;
          error?: unknown;
        };
        if (msg.method === "ready") {
          rpcReplies.get(0)?.(msg);
          return;
        }
        if (msg.method === "ask_user_request" && msg.id !== undefined) {
          seenAskUsers.push(String(msg.params?.question ?? ""));
          child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { answer: "staging" } }) + "\n");
          return;
        }
        if (msg.method === "approval_request" && msg.id !== undefined) {
          seenApprovals.push(String(msg.params?.toolName ?? ""));
          child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { decision: approveNext } }) + "\n");
          return;
        }
        if (!msg.method && typeof msg.id === "number") {
          rpcReplies.get(msg.id)?.(msg);
        }
      });

      const waitReply = (id: number) =>
        new Promise<{ result?: unknown; error?: unknown }>((res) => rpcReplies.set(id, res));

      await waitReply(0);

      // Prompt 1: triggers ask_user_request -> staging, then approval_request -> true
      const p1 = waitReply(1);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "prompt", params: { text: "Ask and write" } }) + "\n");
      const r1 = await p1;
      expect(r1.error).toBeUndefined();
      expect(seenAskUsers).toEqual(["Target env?"]);
      expect(seenApprovals).toEqual(["write"]);
      expect(readFileSync(join(projDir, "env.txt"), "utf8")).toBe("staging\n");

      // Prompt 2: triggers approval_request -> false (fail closed)
      approveNext = false;
      const p2 = waitReply(2);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "prompt", params: { text: "Try denied write" } }) + "\n");
      const r2 = await p2;
      expect(r2.error).toBeUndefined();
      expect(existsSync(join(projDir, "denied.txt"))).toBe(false);

      const pClose = waitReply(99);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 99, method: "close" }) + "\n");
      await pClose;
    } finally {
      child.kill();
      await new Promise<void>((res) => server.close(() => res()));
      rmSync(projDir, { recursive: true, force: true });
    }
  }, 20_000);

  it("exits 0 cleanly on broken stdout pipe (EPIPE) when piping output", async () => {
    const res = await new Promise<{ code: number | null; stderr: string }>((resolvePromise) => {
      const child = spawn(TSX_BIN, ["--conditions=development", CLI_ENTRY, "--list-models"], {
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, HOME: tmpdir() },
      });
      let stderr = "";
      child.stderr.on("data", (d) => {
        stderr += d.toString();
      });
      child.stdout.once("data", () => {
        child.stdout.destroy();
      });
      child.on("close", (code) => resolvePromise({ code, stderr }));
    });
    expect(res.code).toBe(0);
    expect(res.stderr).not.toContain("EPIPE");
  }, 15_000);

  it("enforces --read-only by omitting write/edit/bash tools from model schemas", async () => {
    let advertisedTools: string[] = [];
    const srv = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        const parsed = JSON.parse(body || "{}") as { tools?: Array<{ function?: { name?: string }; name?: string }> };
        advertisedTools = (parsed.tools ?? []).map((t) => t.function?.name ?? t.name ?? "");
        res.setHeader("Content-Type", "text/event-stream");
        res.write(`data: ${JSON.stringify({ id: "c1", choices: [{ index: 0, delta: { content: "Read-only ok." }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ id: "c1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } })}\n\n`);
        res.end("data: [DONE]\n\n");
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const addr = srv.address() as { port: number };
    const fakeHome = mkdtempSync(join(tmpdir(), "kern-cli-ro-"));
    try {
      const { stdout } = await runTsxCli(
        [
          "--read-only",
          "--print",
          "--json",
          "--no-resources",
          "--no-compaction",
          "--no-mcp",
          "--no-agents",
          "--base-url",
          `http://127.0.0.1:${addr.port}/v1`,
          "--model",
          "mock-model",
          "--api-key",
          "sk-mock",
          "Inspect",
        ],
        { env: { ...process.env, HOME: fakeHome } },
      );
      expect(stdout).toContain("\"agent_end\"");
      expect(advertisedTools).toContain("read");
      expect(advertisedTools).toContain("grep");
      expect(advertisedTools).not.toContain("write");
      expect(advertisedTools).not.toContain("edit");
      expect(advertisedTools).not.toContain("bash");
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
      rmSync(fakeHome, { recursive: true, force: true });
    }
  }, 15_000);
});
