import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Board } from "../src/board";
import { neoHandler } from "../src/process";
import { Runtime } from "../src/runtime";

const source = process.env.NEO_SOURCE_DIR;

test.skipIf(!source)(
  "real Neo CLI, isolated HOME, local provider (requires NEO_SOURCE_DIR)",
  async () => {
    const directory = mkdtempSync(join(tmpdir(), "board-neo-"));
    const requests: string[] = [];
    const stub = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === "/v1/models") return Response.json({ object: "list", data: [{ id: "stub" }] });
        if (path !== "/v1/chat/completions") return new Response(null, { status: 404 });
        requests.push(await request.text());
        return new Response(
          [
            'data: {"choices":[{"delta":{"content":"Reviewed locally."}}]}',
            'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}',
            "data: [DONE]",
            "",
          ].join("\n\n"),
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    const board = new Board(":memory:", "local", { maxAttempts: 1 });
    try {
      writeFileSync(
        join(directory, "settings.json"),
        JSON.stringify({
          default_provider: "local",
          default_model_tier: "default",
          classifier_provider: "local",
          classifier_model_name: "stub",
          providers: [
            {
              provider_name: "local",
              provider_type: "openai",
              base_url: `http://127.0.0.1:${stub.port}/v1`,
              api_key: "local-test",
              default_model_name: "stub",
              deep_reasoning_model_name: "stub",
              balanced_model_name: "stub",
              fast_model_name: "stub",
              max_tokens: 64,
              temperature: 0,
              context_window: 100_000,
            },
          ],
          retry: { max_attempts: 1 },
          memory: { enabled: false },
        }),
      );
      board.register({ agent: "source", read: ["review"], publish: ["draft"] });
      board.register({ agent: "reviewer", read: ["draft"], publish: ["review"] });
      board.subscribe({
        agent: "reviewer",
        name: "review",
        all: [{ topic: "draft", type: "submitted" }],
      });
      const draft = board.publish(
        "source",
        { topic: "draft", type: "submitted", summary: "Draft 831" },
        "once",
      );
      const reviewer = neoHandler({
        executable: process.execPath,
        entrypoint: resolve(source!, "src/index.ts"),
        cwd: directory,
        env: {
          HOME: directory,
          NEO_ENV_HOME: directory,
          NEO_MEMORY_DISABLE: "1",
          NEO_SESSIONS_DIR: join(directory, "sessions"),
        },
        instruction: "Review this draft.",
        topic: "review",
        type: "reviewed",
      });
      await new Runtime(board, { reviewer }, { timeoutMs: 10_000 }).drain();
      expect(requests.some((body) => body.includes("Draft 831") && body.includes(draft.id))).toBe(true);
      expect(board.facts("source")).toMatchObject([
        {
          author: "reviewer",
          summary: "Reviewed locally.",
          parents: [draft.id],
          workflow: draft.workflow,
        },
      ]);
      expect(board.status().jobs[0].state).toBe("done");
    } finally {
      board.close();
      stub.stop(true);
      rmSync(directory, { recursive: true, force: true });
    }
  },
  15_000,
);

test.skipIf(!source)(
  "resident Neo processes see a real tool response, injected fact and restored private turn",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "neo-turn-"));
    const seen: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        if (new URL(req.url).pathname !== "/v1/chat/completions")
          return new Response(null, { status: 404 });
        const body = (await req.json()) as { messages: { role: string; content: string }[] };
        const users = body.messages.filter((m) => m.role === "user");
        const last = JSON.stringify(users.at(-1)?.content);
        const all = JSON.stringify(body.messages);
        let answer: string;
        if (last.includes("第一轮。请在私有会话")) {
          seen.push("tool");
          return stream(
            {
              tool_calls: [
                {
                  index: 0,
                  id: "call_01",
                  type: "function",
                  function: { name: "await_board", arguments: "{}" },
                },
              ],
            },
            "tool_calls",
          );
        } else if (last.includes("现在定稿")) {
          const ticket = all.match(/BB-[0-9a-f]{8}/)?.[0];
          if (ticket && !last.includes(ticket) && all.includes("DRAFT_FIXTURE")) seen.push("resume");
          answer = ticket + " 536 280 256";
        } else if (last.includes("这是编辑的草稿")) {
          if (all.includes("A01,129") && !all.includes("BB-")) seen.push("idle");
          answer = "OK";
        } else if (last.includes("ANALYSIS_FIXTURE")) {
          if (
            body.messages[body.messages.lastIndexOf(users.at(-1)!) - 1]?.role === "tool" &&
            !all.includes("A01,129")
          )
            seen.push("inbox");
          answer = "DRAFT_FIXTURE";
        } else {
          answer = "ANALYSIS_FIXTURE";
        }
        return stream({ content: answer }, "stop");
      },
    });
    function stream(delta: object, reason: string) {
      const data = [{ delta }, { delta: {}, finish_reason: reason }].map(
        (choice) => "data: " + JSON.stringify({ choices: [choice] }),
      );
      return new Response([...data, "data: [DONE]", ""].join("\n\n"), {
        headers: { "content-type": "text/event-stream" },
      });
    }
    try {
      writeFileSync(
        join(dir, "settings.json"),
        JSON.stringify({
          default_provider: "stub",
          classifier_provider: "stub",
          default_model_tier: "default",
          providers: [
            {
              provider_name: "stub",
              provider_type: "openai",
              base_url: "http://127.0.0.1:" + server.port + "/v1",
              api_key: "local-only",
              default_model_name: "stub",
              fast_model_name: "stub",
              balanced_model_name: "stub",
              deep_reasoning_model_name: "stub",
              context_window: 100000,
              max_tokens: 512,
            },
          ],
        }),
      );
      const p = Bun.spawn(
        [
          process.execPath,
          join(import.meta.dir, "../live.ts"),
          "--online",
          "--settings",
          dir,
          "--dir",
          join(dir, "run"),
        ],
        {
          env: { PATH: process.env.PATH, HOME: dir, NEO_SOURCE_DIR: resolve(source!) },
          timeout: 12000,
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [code, out, err] = await Promise.all([
        p.exited,
        new Response(p.stdout).text(),
        new Response(p.stderr).text(),
      ]);
      expect(code, out + err).toBe(0);
      expect(seen).toEqual(["tool", "inbox", "idle", "resume"]);
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  },
  15000,
);
