import { describe, expect, it } from "vitest";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

async function getFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolvePort(port)));
    });
  });
}

describe("server.ts stop / abort support", () => {
  it("exposes Stop button + Escape shortcut in UI and aborts in-flight /api/prompt runs via POST /api/stop", async () => {
    const tmpHome = mkdtempSync(join(tmpdir(), "kern-srv-stop-"));
    let llmReqCount = 0;
    let streamStartedResolve: (() => void) | null = null;
    const streamStarted = new Promise<void>((r) => {
      streamStartedResolve = r;
    });

    const mockOpenAi = createServer((req, res) => {
      if (req.url?.endsWith("/chat/completions") && req.method === "POST") {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
          llmReqCount += 1;
          res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
          if (llmReqCount === 1) {
            res.write(
              `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "working..." }, finish_reason: null }] })}\n\n`,
            );
            streamStartedResolve?.();
            // Hold stream open until server aborts it via POST /api/stop
            const timer = setTimeout(() => {
              if (!res.writableEnded) {
                res.write("data: [DONE]\n\n");
                res.end();
              }
            }, 15_000);
            res.on("close", () => clearTimeout(timer));
            return;
          }
          res.write(
            `data: ${JSON.stringify({ id: "c2", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "after stop ok" }, finish_reason: "stop" }] })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((r) => mockOpenAi.listen(0, "127.0.0.1", () => r()));
    const mockAddr = mockOpenAi.address();
    const mockPort = typeof mockAddr === "object" && mockAddr ? mockAddr.port : 0;
    const serverPort = await getFreePort();

    const tsxBin = resolve(process.cwd(), "node_modules/.bin/tsx");
    const serverEntry = resolve(process.cwd(), "server.ts");
    const child = spawn(tsxBin, ["--conditions=development", serverEntry], {
      env: { ...process.env, HOME: tmpHome, KERN_PORT: String(serverPort) },
      stdio: ["ignore", "pipe", "pipe"],
    });

    const sseCtrl = new AbortController();
    const sseEvents: Array<{ event: string; data: Record<string, unknown> }> = [];

    try {
      const baseUrl = `http://127.0.0.1:${serverPort}`;
      let ready = false;
      for (let i = 0; i < 80; i++) {
        try {
          const r = await fetch(`${baseUrl}/api/health`);
          if (r.ok) {
            ready = true;
            break;
          }
        } catch {
          // retry
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      expect(ready).toBe(true);

      // Verify UI contains Stop button + Escape handler + /api/stop wiring
      const htmlRes = await fetch(`${baseUrl}/`);
      const html = await htmlRes.text();
      expect(html).toContain('id="btn-stop"');
      expect(html).toContain("/api/stop");
      expect(html).toContain('"Escape"');

      // Stop while idle returns stopped: false cleanly
      const idleStopRes = await fetch(`${baseUrl}/api/stop`, { method: "POST" });
      const idleStop = (await idleStopRes.json()) as { ok: boolean; stopped: boolean };
      expect(idleStop).toMatchObject({ ok: true, stopped: false });

      // Attach SSE listener
      const sseRes = await fetch(`${baseUrl}/api/events`, { signal: sseCtrl.signal });
      const reader = sseRes.body!.getReader();
      const decoder = new TextDecoder();
      void (async () => {
        let buf = "";
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            let idx: number;
            while ((idx = buf.indexOf("\n\n")) !== -1) {
              const block = buf.slice(0, idx);
              buf = buf.slice(idx + 2);
              const evMatch = block.match(/^event:\s*(.+)$/m);
              const dataMatch = block.match(/^data:\s*(.+)$/m);
              if (evMatch && dataMatch) {
                sseEvents.push({
                  event: evMatch[1]!.trim(),
                  data: JSON.parse(dataMatch[1]!) as Record<string, unknown>,
                });
              }
            }
          }
        } catch {
          // aborted at cleanup
        }
      })();

      // Configure session model to point at mockOpenAi (in-memory only via save: false)
      const loginRes = await fetch(`${baseUrl}/api/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          provider: "mock",
          modelId: "mock-slow",
          baseUrl: `http://127.0.0.1:${mockPort}/v1`,
          apiKey: "dummy",
          save: false,
        }),
      });
      expect(loginRes.ok).toBe(true);

      // Start a slow streaming prompt
      const promptPromise = fetch(`${baseUrl}/api/prompt`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "Run long streaming job" }),
      });

      await streamStarted;

      // Trigger stop while running
      const stopRes = await fetch(`${baseUrl}/api/stop`, { method: "POST" });
      const stopData = (await stopRes.json()) as { ok: boolean; stopped: boolean };
      expect(stopData.ok).toBe(true);
      expect(stopData.stopped).toBe(true);

      const promptRes = await promptPromise;
      const promptData = (await promptRes.json()) as { ok: boolean; aborted?: boolean; snapshot: { busy: boolean } };
      expect(promptData.ok).toBe(true);
      expect(promptData.aborted).toBe(true);
      expect(promptData.snapshot.busy).toBe(false);

      await new Promise((r) => setTimeout(r, 80));
      expect(
        sseEvents.some((e) => e.event === "agent_event" && e.data["type"] === "agent_end" && e.data["reason"] === "aborted"),
      ).toBe(true);
      expect(sseEvents.some((e) => e.event === "agent_event" && e.data["type"] === "agent_settled")).toBe(true);

      // Verify subsequent prompt works normally after stopping
      const nextRes = await fetch(`${baseUrl}/api/prompt`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "Quick check" }),
      });
      const nextData = (await nextRes.json()) as { ok: boolean; aborted?: boolean };
      expect(nextData.ok).toBe(true);
      expect(nextData.aborted).toBe(false);
    } finally {
      sseCtrl.abort();
      child.kill();
      await new Promise<void>((r) => mockOpenAi.close(() => r()));
      rmSync(tmpHome, { recursive: true, force: true });
    }
  }, 20_000);

  it("handles upstream 403 auth errors in POST /api/prompt and malformed JSON without unhandled http_request_error 500", async () => {
    const tmpHome = mkdtempSync(join(tmpdir(), "kern-srv-auth-"));
    const mockOpenAi = createServer((req, res) => {
      if (req.url === "/v1/chat/completions" && req.method === "POST") {
        res.writeHead(403, { "content-type": "application/problem+json" });
        res.end(JSON.stringify({ status: 403, title: "Forbidden", detail: "Authorization failed" }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolveReady) => mockOpenAi.listen(0, "127.0.0.1", () => resolveReady()));
    const mockAddr = mockOpenAi.address();
    const mockPort = typeof mockAddr === "object" && mockAddr ? mockAddr.port : 0;
    const port = await getFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const tsxBin = resolve(process.cwd(), "node_modules/.bin/tsx");
    const serverEntry = resolve(process.cwd(), "server.ts");
    const child = spawn(
      tsxBin,
      ["--conditions=development", serverEntry],
      {
        env: {
          ...process.env,
          HOME: tmpHome,
          USERPROFILE: tmpHome,
          KERN_PORT: String(port),
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let serverLogs = "";
    child.stdout?.on("data", (d) => {
      serverLogs += d.toString("utf8");
    });
    child.stderr?.on("data", (d) => {
      serverLogs += d.toString("utf8");
    });

    const sseCtrl = new AbortController();
    const sseEvents: Array<{ event: string; data: Record<string, unknown> }> = [];
    try {
      let ready = false;
      for (let i = 0; i < 30; i++) {
        try {
          const r = await fetch(`${baseUrl}/api/health`);
          if (r.ok) {
            ready = true;
            break;
          }
        } catch {
          // retry
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      expect(ready).toBe(true);
      const sseRes = await fetch(`${baseUrl}/api/events`, { signal: sseCtrl.signal });
      const reader = sseRes.body!.getReader();
      const decoder = new TextDecoder();
      void (async () => {
        let buf = "";
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const frames = buf.split("\n\n");
          buf = frames.pop() ?? "";
          for (const frame of frames) {
            let evName = "message";
            let dataStr = "";
            for (const line of frame.split("\n")) {
              if (line.startsWith("event:")) evName = line.slice(6).trim();
              else if (line.startsWith("data:")) dataStr += line.slice(5).trim();
            }
            if (dataStr) {
              try {
                sseEvents.push({ event: evName, data: JSON.parse(dataStr) as Record<string, unknown> });
              } catch {
                // ignore
              }
            }
          }
        }
      })().catch(() => {});

      const loginRes = await fetch(`${baseUrl}/api/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          provider: "nvidia",
          modelId: "nvidia/nemotron-3.5-lightning-30b-a3b",
          baseUrl: `http://127.0.0.1:${mockPort}/v1`,
          apiKey: "nvapi-invalid-test",
          save: false,
        }),
      });
      expect(loginRes.ok).toBe(true);

      const promptRes = await fetch(`${baseUrl}/api/prompt`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "hello" }),
      });
      expect(promptRes.status).toBe(422);
      const promptData = (await promptRes.json()) as { ok: boolean; code?: string; error?: string };
      expect(promptData.ok).toBe(false);
      expect(promptData.code).toBe("E_MODEL_AUTH");
      expect(promptData.error).toContain("Authentication failed for provider nvidia (HTTP 403)");
      expect(promptData.error).toContain("Authorization failed");

      const badJsonRes = await fetch(`${baseUrl}/api/prompt`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{not-json",
      });
      expect(badJsonRes.status).toBe(400);

      await new Promise((r) => setTimeout(r, 60));
      expect(serverLogs).not.toContain("http_request_error");
      expect(
        sseEvents.some(
          (e) =>
            e.event === "agent_event" &&
            e.data["type"] === "agent_error" &&
            (e.data["error"] as { code?: string })?.code === "E_MODEL_AUTH",
        ),
      ).toBe(true);
      expect(sseEvents.some((e) => e.event === "agent_event" && e.data["type"] === "agent_settled")).toBe(true);
    } finally {
      sseCtrl.abort();
      child.kill();
      await new Promise<void>((r) => mockOpenAi.close(() => r()));
      rmSync(tmpHome, { recursive: true, force: true });
    }
  }, 20_000);

  it("starts unconfigured (never fake/fake-v1), rejects unauthenticated prompts, and resets to unconfigured on logout", async () => {
    const tmpHome = mkdtempSync(join(tmpdir(), "kern-srv-unconf-"));
    const port = await getFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const tsxBin = resolve(process.cwd(), "node_modules/.bin/tsx");
    const serverEntry = resolve(process.cwd(), "server.ts");
    const child = spawn(tsxBin, ["--conditions=development", serverEntry], {
      env: { ...process.env, HOME: tmpHome, USERPROFILE: tmpHome, KERN_PORT: String(port) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    try {
      let ready = false;
      for (let i = 0; i < 40; i++) {
        try {
          const r = await fetch(`${baseUrl}/api/health`);
          if (r.ok) {
            ready = true;
            break;
          }
        } catch {
          // retry
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      expect(ready).toBe(true);

      const health = (await (await fetch(`${baseUrl}/api/health`)).json()) as { model: { provider: string; modelId: string } };
      expect(health.model.provider).toBe("unconfigured");
      expect(health.model.modelId).toBe("not-logged-in");

      const authBefore = (await (await fetch(`${baseUrl}/api/auth`)).json()) as { configured: boolean; activeProvider: string };
      expect(authBefore).toMatchObject({ configured: false, activeProvider: "unconfigured" });

      const unauthPrompt = await fetch(`${baseUrl}/api/prompt`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "hello" }),
      });
      expect(unauthPrompt.status).toBe(422);
      const unauthData = (await unauthPrompt.json()) as { ok: boolean; code?: string };
      expect(unauthData).toMatchObject({ ok: false, code: "E_MODEL_AUTH" });

      const loginRes = await fetch(`${baseUrl}/api/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          provider: "openai",
          modelId: "gpt-4o-mini",
          baseUrl: "http://127.0.0.1:9/v1",
          apiKey: "sk-user-owned-credential-1234",
          save: true,
          makeDefault: true,
        }),
      });
      expect(loginRes.ok).toBe(true);
      const authAfterLogin = (await (await fetch(`${baseUrl}/api/auth`)).json()) as { configured: boolean; activeProvider: string; loggedInProviders: Array<{ provider: string }> };
      expect(authAfterLogin.configured).toBe(true);
      expect(authAfterLogin.activeProvider).toBe("openai");
      expect(authAfterLogin.loggedInProviders.some((p) => p.provider === "openai")).toBe(true);

      const logoutRes = await fetch(`${baseUrl}/api/logout`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "openai" }),
      });
      expect(logoutRes.ok).toBe(true);
      const logoutData = (await logoutRes.json()) as { ok: boolean; loggedOut: string[]; model: { provider: string } };
      expect(logoutData.ok).toBe(true);
      expect(logoutData.loggedOut).toEqual(["openai"]);
      expect(logoutData.model.provider).toBe("unconfigured");
    } finally {
      child.kill();
      rmSync(tmpHome, { recursive: true, force: true });
    }
  }, 20_000);
});
