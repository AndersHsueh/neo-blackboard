import { processHandler } from "./process";
import { Runtime } from "./runtime";
import type { Board } from "./board";
import type { Fact, Input, Result } from "./types";

// The demo embeds the tiny contract directly. No worker receives a database
// handle, a lease token, another session's transcript or executable code.
const ok = {
  description: "OK",
  content: {
    "application/json": {
      schema: { type: "object", required: ["status"], properties: { status: { const: "ok" } } },
    },
  },
};
const schema: Result = {
  topic: "architecture",
  type: "schema.ready",
  summary: JSON.stringify({
    openapi: "3.1.0",
    info: { title: "Board", version: "1" },
    paths: { "/health": { get: { responses: { "200": ok } } } },
  }),
};

const developers = ["frontend", "backend"];

export function configureDemo(board: Board) {
  // Replay the idempotent setup in case an earlier process stopped between registrations.
  board.register({ agent: "architect", read: ["architecture"], publish: ["architecture"] });
  for (const agent of developers) {
    board.register({ agent, read: ["architecture"], publish: ["implementation"] });
    board.subscribe({
      agent,
      name: "build",
      all: [{ topic: "architecture", type: "schema.ready", from: "architect" }],
    });
  }
  board.register({ agent: "qa", read: ["implementation"], publish: ["verification"] });
  board.subscribe({
    agent: "qa",
    name: "verify",
    all: developers.map((from) => ({
      topic: "implementation",
      type: "implementation.ready",
      from,
    })),
  });
  board.register({ agent: "observer", read: ["verification"], publish: [] });
}

export function startDemo(board: Board, key: string): Fact {
  configureDemo(board);
  return board.publish("architect", schema, key);
}

export function demoRuntime(board: Board, onError?: (error: unknown) => void) {
  const worker = processHandler([process.execPath, import.meta.path]);
  return new Runtime(board, { frontend: worker, backend: worker, qa: worker }, { onError });
}

// Build a client contract and a stub route independently from one OpenAPI operation.
function build(agent: string, source: Fact): Result | void {
  if (source.provenance?.source === "web-human") {
    console.error("网页普通文字：", source.summary);
    return;
  }
  const document = JSON.parse(source.summary);
  const [path] = Object.keys(document.paths);
  const operation = document.paths[path].get;
  const [code] = Object.keys(operation.responses);
  const model = operation.responses[code].content["application/json"].schema;
  const route = { method: "GET", path, status: Number(code) };
  const output =
    agent === "frontend"
      ? { ...route, required: model.required, properties: model.properties }
      : {
          ...route,
          body: Object.fromEntries(
            Object.keys(model.properties).map((name) => [name, model.properties[name].const]),
          ),
        };
  return { topic: "implementation", type: "implementation.ready", summary: JSON.stringify(output) };
}

async function verify(inputs: Fact[]): Promise<Result | void> {
  if (inputs.some((f) => f.provenance?.source === "web-human")) {
    for (const f of inputs)
      if (f.provenance?.source === "web-human") console.error("网页普通文字：", f.summary);
    return;
  }
  const read = (author: string) => {
    const fact = inputs.find((item) => item.author === author);
    if (!fact) throw new Error("缺少 " + author + " 产物");
    return JSON.parse(fact.summary);
  };
  const client = read("frontend");
  const server = read("backend");
  // Exercise the generated contract in memory, without executing supplied source or making network requests.
  const request = new Request(new URL(client.path, "https://demo.invalid"), { method: client.method });
  const matches = request.method === server.method && new URL(request.url).pathname === server.path;
  const response = matches
    ? Response.json(server.body, { status: server.status })
    : Response.json({}, { status: 404 });
  const actual = await response.json();
  const passed =
    matches &&
    response.status === client.status &&
    client.required.every(
      (key: string) => Object.hasOwn(actual, key) && actual[key] === client.properties[key].const,
    );
  return {
    topic: "verification",
    type: passed ? "test.passed" : "test.failed",
    summary: `${request.method} ${client.path}  HTTP ${response.status}  ${JSON.stringify(actual)}  合约校验${passed ? "通过" : "失败"}`,
  };
}

if (import.meta.main) {
  const input: Input = await Bun.stdin.json();
  let result: Result | void;
  if (input.agent === "qa") result = await verify(input.inputs);
  else if (developers.includes(input.agent)) result = build(input.agent, input.inputs[0]);
  else throw new Error("未知演示角色");
  console.log(JSON.stringify(result ?? null));
}
