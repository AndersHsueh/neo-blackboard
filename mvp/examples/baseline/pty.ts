// Minimal PTY driver for Neo's interactive TUI (macOS and Linux). Uses mkfifo +
// script(1), the same mechanism Neo's own scripts use, and sends only known keystrokes:
// the initial user prompt, a blank Enter to deny unexpected approval prompts, and
// /exit during shutdown.
import { closeSync, constants as fsConstants, mkdirSync, openSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function shellQuote(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

function charWidth(cp: number): number {
  if (cp === 0) return 0;
  if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  )
    return 2;
  return 1;
}

/** Small terminal screen model: enough to read the current TUI text reliably. */
class Screen {
  private rows: string[][] = [[]];
  private row = 0;
  private col = 0;
  private saved: { row: number; col: number } | null = null;
  private pending = "";

  feed(chunk: string): void {
    const data = this.pending + chunk;
    this.pending = "";
    let i = 0;
    while (i < data.length) {
      const ch = data[i]!;
      if (ch === "\x1b") {
        const used = this.consumeEscape(data, i);
        if (used === -1) {
          this.pending = data.slice(i);
          return;
        }
        i += used;
        continue;
      }
      if (ch === "\r") {
        this.col = 0;
        i += 1;
        continue;
      }
      if (ch === "\n") {
        this.row += 1;
        this.col = 0;
        this.ensureRow(this.row);
        i += 1;
        continue;
      }
      if (ch === "\b") {
        if (this.col > 0) this.col -= 1;
        i += 1;
        continue;
      }
      if (ch === "\t") {
        const stop = (Math.floor(this.col / 8) + 1) * 8;
        this.ensureRow(this.row);
        const r = this.rows[this.row]!;
        while (r.length < stop) r.push(" ");
        this.col = stop;
        i += 1;
        continue;
      }
      const cp = data.codePointAt(i)!;
      const glyph = String.fromCodePoint(cp);
      this.put(glyph);
      i += glyph.length;
    }
  }

  private ensureRow(r: number): void {
    while (this.rows.length <= r) this.rows.push([]);
  }

  private put(glyph: string): void {
    const w = charWidth(glyph.codePointAt(0)!);
    if (w === 0) return;
    this.ensureRow(this.row);
    const r = this.rows[this.row]!;
    for (let k = 0; k < w; k++) {
      const c = this.col + k;
      while (r.length < c) r.push(" ");
      r[c] = k === 0 ? glyph : "";
    }
    this.col += w;
    if (this.col > 1_000_000) this.col = 1_000_000;
  }

  private consumeEscape(s: string, i: number): number {
    const next = s[i + 1];
    if (next === undefined) return -1;
    if (next === "[") {
      const m = /^\x1b\[([0-9;?]*)([@-~])/.exec(s.slice(i));
      if (!m) return s.length - i < 32 ? -1 : 2;
      this.applyCsi(m[1] ?? "", m[2] ?? "");
      return m[0].length;
    }
    if (next === "]") {
      const bel = s.indexOf("\x07", i + 2);
      const st = s.indexOf("\x1b\\", i + 2);
      if (bel === -1 && st === -1) return -1;
      if (st !== -1 && (bel === -1 || st < bel)) return st + 2 - i;
      return bel + 1 - i;
    }
    if (next === "7") {
      this.saved = { row: this.row, col: this.col };
      return 2;
    }
    if (next === "8") {
      if (this.saved) {
        this.row = this.saved.row;
        this.col = this.saved.col;
        this.ensureRow(this.row);
      }
      return 2;
    }
    if (next === "(" || next === ")") return 3;
    return 2;
  }

  private applyCsi(paramsRaw: string, final: string): void {
    if (paramsRaw.startsWith("?")) return;
    const params = paramsRaw === "" ? [] : paramsRaw.split(";").map((x) => Number.parseInt(x, 10) || 0);
    const n = (idx: number, dflt: number): number => {
      const v = params[idx];
      return v === undefined || v === 0 ? dflt : v;
    };
    switch (final) {
      case "K": {
        this.ensureRow(this.row);
        const r = this.rows[this.row]!;
        const mode = params[0] ?? 0;
        if (mode === 2) {
          this.rows[this.row] = [];
          this.col = 0;
        } else if (mode === 1) {
          for (let c = 0; c < Math.min(this.col, r.length); c++) r[c] = " ";
        } else if (r.length > this.col) r.length = this.col;
        return;
      }
      case "J": {
        const mode = params[0] ?? 0;
        if (mode === 2) {
          this.rows = [[]];
          this.row = 0;
          this.col = 0;
        } else if (mode === 1) {
          for (let rr = 0; rr < this.row; rr++) this.rows[rr] = [];
          const r = this.rows[this.row] ?? [];
          for (let c = 0; c <= Math.min(this.col, r.length); c++) r[c] = " ";
        } else {
          const r = this.rows[this.row] ?? [];
          if (r.length > this.col) r.length = this.col;
          this.rows.length = Math.max(1, this.row + 1);
        }
        return;
      }
      case "A":
        this.row = Math.max(0, this.row - n(0, 1));
        return;
      case "B":
        this.row += n(0, 1);
        this.ensureRow(this.row);
        return;
      case "C":
        this.col += n(0, 1);
        return;
      case "D":
        this.col = Math.max(0, this.col - n(0, 1));
        return;
      case "E":
        this.row += n(0, 1);
        this.col = 0;
        this.ensureRow(this.row);
        return;
      case "F":
        this.row = Math.max(0, this.row - n(0, 1));
        this.col = 0;
        return;
      case "G":
        this.col = Math.max(0, n(0, 1) - 1);
        return;
      case "H":
      case "f":
        this.row = Math.max(0, n(0, 1) - 1);
        this.col = Math.max(0, n(1, 1) - 1);
        this.ensureRow(this.row);
        return;
      case "d":
        this.row = Math.max(0, n(0, 1) - 1);
        this.ensureRow(this.row);
        return;
      case "P": {
        this.ensureRow(this.row);
        const r = this.rows[this.row]!;
        r.splice(this.col, n(0, 1));
        return;
      }
      case "@": {
        this.ensureRow(this.row);
        const r = this.rows[this.row]!;
        const count = n(0, 1);
        for (let k = 0; k < count; k++) r.splice(this.col, 0, " ");
        return;
      }
      case "X": {
        this.ensureRow(this.row);
        const r = this.rows[this.row]!;
        for (let c = this.col; c < this.col + n(0, 1); c++) if (c < r.length) r[c] = " ";
        return;
      }
      default:
        return;
    }
  }

  lines(): string[] {
    return this.rows.map((r) => r.join("").replace(/\s+$/, ""));
  }

  text(): string {
    return this.lines().join("\n");
  }

  lastNonEmptyLine(): string {
    const lines = this.lines();
    for (let i = lines.length - 1; i >= 0; i--) if ((lines[i] ?? "").trim() !== "") return lines[i]!;
    return "";
  }
}

async function openFifoWriter(path: string, timeoutMs = 10_000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return openSync(path, fsConstants.O_WRONLY | fsConstants.O_NONBLOCK);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENXIO" && code !== "ENOENT") throw err;
      if (Date.now() > deadline) throw Error("打开 PTY FIFO 写端超时");
      await sleep(20);
    }
  }
}

async function writeFifo(fd: number, data: string): Promise<void> {
  const buf = Buffer.from(data, "utf8");
  let offset = 0;
  const deadline = Date.now() + 2500;
  while (offset < buf.length) {
    try {
      offset += writeSync(fd, buf, offset, buf.length - offset);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EAGAIN") throw err;
      if (Date.now() > deadline) throw Error("写 PTY FIFO 超时");
      await sleep(5);
    }
  }
}

export interface TerminalEvent {
  at: string;
  participant: string;
  event: string;
  detail?: string;
}

export interface NeoTerminalOptions {
  participant: string;
  cwd: string;
  env: Record<string, string>;
  token: string;
  bunPath: string;
  neoEntry: string;
  neoArgs: string[];
  preloadPath: string;
  /** Argv prefix that launches the child inside the chosen sandbox ([] = 未沙箱). */
  sandboxPrefix: string[];
  /** Extra environment for the child shell (e.g. sandbox bookkeeping). */
  shellEnv?: Record<string, string>;
  workDir: string;
  cols?: number;
  rows?: number;
  onEvent?: (event: TerminalEvent) => void;
}

export class NeoTerminal {
  readonly proc;
  readonly screen = new Screen();
  stderr = "";
  exitCode: number | null = null;
  exitSignal: string | null = null;
  private writerFd: number | null = null;
  private readonly writerReady: Promise<number>;
  private writerClosed = false;
  private ticker: ReturnType<typeof setInterval> | null = null;
  private modalActive = false;
  private lastModalAt = 0;
  private closed = false;
  private promptSent = false;
  private exited: Promise<void>;

  constructor(private readonly opts: NeoTerminalOptions) {
    mkdirSync(opts.workDir, { recursive: true, mode: 0o700 });
    const wrapper = join(opts.workDir, "wrapper.sh");
    const fifo = join(opts.workDir, "stdin.fifo");
    const cols = opts.cols ?? 160;
    const rows = opts.rows ?? 50;
    const mkfifo = Bun.which("mkfifo") ?? "/usr/bin/mkfifo";
    const cat = Bun.which("cat") ?? "/bin/cat";
    const script = Bun.which("script") ?? "/usr/bin/script";
    const mk = Bun.spawnSync([mkfifo, fifo], { stdout: "ignore", stderr: "pipe" });
    if (mk.exitCode !== 0) throw Error("mkfifo failed: " + mk.stderr.toString().slice(0, 200));
    const innerExec = [
      ...opts.sandboxPrefix.map(shellQuote),
      shellQuote(opts.bunPath),
      "--preload",
      shellQuote(opts.preloadPath),
      shellQuote(opts.neoEntry),
      ...opts.neoArgs.map(shellQuote),
    ].join(" ");
    const body = [
      "#!/bin/sh",
      `stty cols ${cols} rows ${rows} 2>/dev/null || true`,
      "exec " + innerExec,
      "",
    ].join("\n");
    writeFileSync(wrapper, body, { mode: 0o755 });
    // script(1) syntax differs: BSD (macOS) takes the command as positional
    // arguments, util-linux (Linux) takes it through -c.
    const inner = `/bin/sh ${shellQuote(wrapper)}`;
    const scriptArgs =
      process.platform === "darwin"
        ? `-q /dev/null ${inner}`
        : `-q -e -f -c ${shellQuote(inner)} /dev/null`;
    const shellLine = `${shellQuote(cat)} ${shellQuote(fifo)} | ${shellQuote(script)} ${scriptArgs}`;
    this.proc = Bun.spawn(["/bin/sh", "-c", shellLine], {
      cwd: opts.cwd,
      env: opts.env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    this.exited = this.proc.exited.then((code: number) => {
      this.exitCode = code;
      if (this.ticker) clearInterval(this.ticker);
      this.ticker = null;
    });
    void this.pump(this.proc.stdout);
    void this.pumpErr(this.proc.stderr);
    this.writerReady = openFifoWriter(fifo)
      .then((fd) => {
        this.writerFd = fd;
        return fd;
      })
      .catch(() => -1);
    this.ticker = setInterval(() => void this.tick(), 80);
    this.emit("started");
  }

  private emit(event: string, detail?: string): void {
    try {
      this.opts.onEvent?.({ at: new Date().toISOString(), participant: this.opts.participant, event, ...(detail ? { detail } : {}) });
    } catch {
      /* ignore */
    }
  }

  private async pump(stream: ReadableStream<Uint8Array>): Promise<void> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) this.screen.feed(decoder.decode(value, { stream: true }));
      }
    } catch {
      /* stream closed */
    }
  }

  private async pumpErr(stream: ReadableStream<Uint8Array>): Promise<void> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) this.stderr = (this.stderr + decoder.decode(value, { stream: true })).slice(-12_000);
      }
    } catch {
      /* stream closed */
    }
  }

  private async tick(): Promise<void> {
    if (this.closed || this.exitCode !== null) return;
    const text = this.screen.text();
    const hasAsk = text.includes("需要审批") || text.includes("y / N · Esc 拒绝");
    if (hasAsk) {
      const now = Date.now();
      if (!this.modalActive || now - this.lastModalAt > 1500) {
        this.modalActive = true;
        this.lastModalAt = now;
        if (this.writerFd !== null) {
          try {
            // Empty Enter in the ask modal resolves "" => confirmation false (deny).
            await writeFifo(this.writerFd, "\r");
            this.emit("approval_denied", this.classifyApproval(text));
          } catch {
            /* process may be exiting */
          }
        }
      }
    } else if (this.modalActive) {
      this.modalActive = false;
    }
  }

  private classifyApproval(text: string): string {
    if (text.includes("执行:") || text.includes("执行（")) return "shell";
    if (text.includes("新建文件") || text.includes("覆盖已有文件")) return "write_file";
    if (text.includes("修改 ") && text.includes("替换")) return "edit_file";
    if (text.includes("监视:")) return "monitor";
    return "other_sensitive";
  }

  isPromptReady(): boolean {
    if (this.exitCode !== null) return false;
    const text = this.screen.text();
    if (text.includes("需要审批")) return false;
    const lines = this.screen.lines().map((l) => l.trim()).filter(Boolean);
    const hasInput = lines.some((l) => l.includes("❯"));
    const last = lines[lines.length - 1] ?? "";
    return hasInput && last.includes("ctx ") && !text.includes("运行中");
  }

  async waitFor(cond: () => boolean, label: string, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (cond()) return;
      if (this.exitCode !== null) throw Error(`${this.opts.participant}: Neo 提前退出（code ${this.exitCode}）while ${label}`);
      if (Date.now() > deadline) throw Error(`${this.opts.participant}: 等待超时（${label}）`);
      await sleep(40);
    }
  }

  async waitPromptReady(timeoutMs: number): Promise<void> {
    await this.waitFor(() => this.isPromptReady(), "prompt ready", timeoutMs);
  }

  async sendPrompt(prompt: string): Promise<void> {
    if (this.promptSent) throw Error(this.opts.participant + ": prompt already sent");
    if (this.writerFd === null) await this.writerReady;
    if (this.writerFd === null) throw Error("fifo not open");
    this.promptSent = true;
    await writeFifo(this.writerFd, prompt + "\r");
    this.emit("prompt_sent");
  }

  stateTextRedacted(): string {
    return redact(this.screen.text()).split("\n").slice(-25).join("\n");
  }

  private closeWriter(): void {
    if (this.writerClosed) return;
    this.writerClosed = true;
    if (this.writerFd !== null) {
      try {
        closeSync(this.writerFd);
      } catch {
        /* ignore */
      }
      this.writerFd = null;
    }
  }

  private killTree(signal: NodeJS.Signals): void {
    const root = this.proc.pid;
    try {
      const ps = Bun.spawnSync(["ps", "-axo", "pid=,ppid="], { stdout: "pipe", stderr: "ignore" });
      const children = new Map<number, number[]>();
      for (const line of ps.stdout.toString().split("\n")) {
        const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
        if (!m) continue;
        const pid = Number(m[1]);
        const ppid = Number(m[2]);
        const arr = children.get(ppid) ?? [];
        arr.push(pid);
        children.set(ppid, arr);
      }
      const ordered: number[] = [];
      const walk = (pid: number) => {
        for (const child of children.get(pid) ?? []) {
          walk(child);
          ordered.push(child);
        }
      };
      walk(root);
      for (const pid of ordered.reverse()) {
        try {
          process.kill(pid, signal);
        } catch {
          /* already gone */
        }
      }
    } catch {
      /* ps unavailable */
    }
    try {
      this.proc.kill(signal);
    } catch {
      /* already gone */
    }
  }

  async close(graceMs = 1500): Promise<{ exitCode: number | null; signal: string | null }> {
    if (this.closed) return { exitCode: this.exitCode, signal: this.exitSignal };
    this.closed = true;
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = null;
    this.emit("terminating");
    if (this.exitCode === null && this.writerFd !== null && !this.writerClosed) {
      try {
        await writeFifo(this.writerFd, "/exit\r");
      } catch {
        /* ignore */
      }
    }
    this.closeWriter();
    if (this.exitCode === null) {
      this.killTree("SIGTERM");
      await Promise.race([this.exited, sleep(graceMs)]);
    }
    if (this.exitCode === null) {
      this.killTree("SIGKILL");
      await Promise.race([this.exited, sleep(1000)]);
    }
    this.exitSignal = this.exitCode === null ? "SIGKILL" : null;
    this.emit("exited", this.exitCode === null ? "signal" : String(this.exitCode));
    return { exitCode: this.exitCode, signal: this.exitSignal };
  }
}

export function redact(text: string): string {
  return text
    .replace(/Bearer\s+[A-Za-z0-9._~+\/-]+=*/g, "Bearer <redacted>")
    .replace(/sk-[A-Za-z0-9._-]{8,}/g, "sk-<redacted>")
    .replace(/(x-api-key|api[_-]?key|authorization)\s*[:=]\s*[^\s"']+/gi, "$1: <redacted>")
    .replace(/eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, "<jwt-redacted>");
}
