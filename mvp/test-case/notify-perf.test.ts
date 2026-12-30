import { test, expect } from "bun:test";
import { Board } from "../src/board";

// Preload N routed work events, then measure dispatch and claim with those events present.
// Compare across revisions by running this file on each revision; timings are printed, not asserted,
// because absolute times depend on the machine. Correctness of the measured calls is asserted.
const N = Number(process.env.NOTIFY_PERF_EVENTS ?? 2000);

test("dispatch and claim stay cheap with 2000 already routed events", () => {
  const board = new Board(":memory:", "perf");
  try {
    board.register({ agent: "author", read: [], publish: ["task"] });
    board.register({ agent: "dev", read: ["task"], publish: [] });
    board.subscribe({
      agent: "dev",
      name: "task",
      all: [{ topic: "task", type: "task.created", from: "author" }],
    });
    for (let i = 0; i < N; i++)
      board.publish("author", { topic: "task", type: "task.created", summary: "t" + i }, "k" + i);
    let routed = 0;
    let t = performance.now();
    for (;;) {
      const n = board.dispatch(64);
      routed += n;
      if (n < 64) break;
    }
    const preloadDispatchMs = performance.now() - t;
    expect(routed).toBe(N);
    expect(board.status().pending).toBe(0);

    t = performance.now();
    const first = board.claim("dev");
    const preloadClaimMs = performance.now() - t;
    expect(first).not.toBeNull();
    board.complete(first!);

    const dispatches: number[] = [];
    const claims: number[] = [];
    for (let i = 0; i < 20; i++) {
      board.publish("author", { topic: "task", type: "task.created", summary: "s" + i }, "s" + i);
      t = performance.now();
      expect(board.dispatch(64)).toBe(1);
      dispatches.push(performance.now() - t);
      t = performance.now();
      const job = board.claim("dev");
      claims.push(performance.now() - t);
      expect(job).not.toBeNull();
      board.complete(job!);
    }
    const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
    console.log(
      "NOTIFY_PERF " +
        JSON.stringify({
          events: N,
          preloadDispatchMs: +preloadDispatchMs.toFixed(1),
          preloadClaimMs: +preloadClaimMs.toFixed(2),
          steadyDispatchMs: +avg(dispatches).toFixed(3),
          steadyClaimMs: +avg(claims).toFixed(3),
        }),
    );
  } finally {
    board.close();
  }
});
