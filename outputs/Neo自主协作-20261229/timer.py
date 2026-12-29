#!/usr/bin/env python3
"""Pomodoro timer for the terminal.

Usage: python3 timer.py [focus_seconds] [rest_seconds]
Commands, one per line on stdin: start, pause, resume, status, history, quit.
"""
import os
import select
import sys
import time

IDLE = "idle"
FOCUS = "focus"
REST = "rest"
PAUSED = "paused"
KNOWN = ("start", "pause", "resume", "status", "history", "quit")
EOF_MAX_SWITCHES = 2
EOF_WALL_LIMIT = 10.0


def emit(text):
    try:
        sys.stdout.write(text + "\n")
        sys.stdout.flush()
    except (BrokenPipeError, OSError):
        raise SystemExit(0)


class Pomodoro(object):
    def __init__(self, focus_seconds, rest_seconds):
        self.focus_seconds = focus_seconds
        self.rest_seconds = rest_seconds
        self.phase = IDLE
        self.paused = False
        self.frozen = 0.0
        self.deadline = None
        self.completed = 0

    def state(self):
        return PAUSED if self.paused else self.phase

    def remaining(self):
        if self.paused:
            return max(0.0, self.frozen)
        if self.phase == IDLE or self.deadline is None:
            return 0.0
        return max(0.0, self.deadline - time.monotonic())

    def status_line(self):
        text = "state=%s remaining=%.2f" % (self.phase, self.remaining())
        if self.paused:
            text += " paused=true"
        return text

    def until_next(self):
        if self.paused or self.phase == IDLE or self.deadline is None:
            return None
        return max(0.0, self.deadline - time.monotonic())

    def start(self):
        if self.phase == IDLE:
            self.phase = FOCUS
            self.paused = False
            self.frozen = 0.0
            self.deadline = time.monotonic() + self.focus_seconds
        return [self.state()]

    def pause(self):
        if self.phase == IDLE:
            return [IDLE]
        if not self.paused:
            self.frozen = self.remaining()
            self.paused = True
            self.deadline = None
        return [PAUSED]

    def resume(self):
        if self.paused and self.phase in (FOCUS, REST):
            self.paused = False
            self.deadline = time.monotonic() + self.frozen
            self.frozen = 0.0
        return []

    def tick(self):
        lines = []
        guard = 0
        while (not self.paused and self.phase != IDLE
               and self.deadline is not None
               and time.monotonic() >= self.deadline and guard < 64):
            guard += 1
            if self.phase == FOCUS:
                self.completed += 1
                self.phase = REST
                self.deadline += self.rest_seconds
            else:
                self.phase = FOCUS
                self.deadline += self.focus_seconds
            lines.append(self.phase)
        return lines


def parse_seconds(argv):
    focus = 1500.0
    rest = 300.0
    if len(argv) > 1:
        try:
            focus = float(argv[1])
        except ValueError:
            pass
    if len(argv) > 2:
        try:
            rest = float(argv[2])
        except ValueError:
            pass
    if not focus > 0.0:
        focus = 0.001
    if not rest > 0.0:
        rest = 0.001
    return focus, rest


def main(argv):
    focus_seconds, rest_seconds = parse_seconds(argv)
    timer = Pomodoro(focus_seconds, rest_seconds)
    try:
        fd = sys.stdin.fileno()
    except Exception:
        fd = None

    def handle(command):
        if command == "start":
            for line in timer.start():
                emit(line)
        elif command == "pause":
            for line in timer.pause():
                emit(line)
        elif command == "resume":
            timer.resume()
        elif command == "status":
            emit(timer.status_line())
        elif command == "history":
            emit("completed=%d" % timer.completed)
        elif command == "quit":
            return True
        return False

    buffer = b""
    eof = fd is None
    eof_switches = 0
    eof_started = time.monotonic()

    while True:
        for text in timer.tick():
            emit(text)
            if eof:
                eof_switches += 1
        if eof:
            if timer.phase == IDLE or timer.paused or timer.deadline is None:
                return 0
            if eof_switches >= EOF_MAX_SWITCHES:
                return 0
            if time.monotonic() - eof_started >= EOF_WALL_LIMIT:
                return 0
            wait = timer.until_next()
            time.sleep(0.2 if wait is None else max(0.001, min(wait, 0.2)))
            continue

        wait = timer.until_next()
        timeout = 0.2 if wait is None else max(0.001, min(wait, 1.0))
        try:
            ready, _, _ = select.select([fd], [], [], timeout)
        except (OSError, ValueError):
            ready = []
        if not ready:
            if buffer and b"\n" not in buffer:
                word = buffer.decode("utf-8", "replace").strip().lower()
                if word in KNOWN:
                    buffer = b""
                    if handle(word):
                        return 0
            continue
        try:
            chunk = os.read(fd, 65536)
        except InterruptedError:
            continue
        except OSError:
            chunk = b""
        if not chunk:
            eof = True
            eof_started = time.monotonic()
            tail = buffer.decode("utf-8", "replace").strip().lower()
            buffer = b""
            if tail and handle(tail.split()[0]):
                return 0
            continue
        buffer += chunk
        while b"\n" in buffer:
            for text in timer.tick():
                emit(text)
            raw, buffer = buffer.split(b"\n", 1)
            text = raw.decode("utf-8", "replace").strip().lower()
            if not text:
                continue
            if handle(text.split()[0]):
                return 0


if __name__ == "__main__":
    try:
        code = main(sys.argv)
    except KeyboardInterrupt:
        code = 0
    except SystemExit as exc:
        code = exc.code if isinstance(exc.code, int) else 0
    sys.exit(code)