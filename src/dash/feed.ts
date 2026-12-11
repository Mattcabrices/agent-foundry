import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import type { FeedEvent } from '../foundry.ts';

const TAIL_BYTES = 256 * 1024;

/**
 * Tails a task's events.jsonl. Works no matter which process (this dashboard or a CLI
 * in another terminal) is producing the events.
 */
export class FeedTail {
  private file = '';
  private size = -1;
  events: FeedEvent[] = [];

  /** Returns true if the events changed. */
  poll(file: string): boolean {
    if (file !== this.file) {
      this.file = file;
      this.size = -1;
      this.events = [];
    }
    if (!existsSync(file)) {
      const changed = this.size !== 0 || this.events.length > 0;
      this.size = 0;
      this.events = [];
      return changed;
    }
    const size = statSync(file).size;
    if (size === this.size) return false;
    this.size = size;
    const start = Math.max(0, size - TAIL_BYTES);
    const buf = Buffer.alloc(size - start);
    const fd = openSync(file, 'r');
    try {
      readSync(fd, buf, 0, buf.length, start);
    } finally {
      closeSync(fd);
    }
    const lines = buf.toString('utf8').split('\n');
    if (start > 0) lines.shift(); // probably a partial line
    const events: FeedEvent[] = [];
    for (const l of lines) {
      if (!l.trim()) continue;
      try {
        const e = JSON.parse(l) as FeedEvent;
        // Step output, diffs, to-do lists and thinking are desktop-app detail; the terminal feed stays readable.
        if (e.kind !== 'toolout' && e.kind !== 'diff' && e.kind !== 'todos' && e.kind !== 'thinking') events.push(e);
      } catch {
        /* partial write */
      }
    }
    this.events = events.slice(-2000);
    return true;
  }
}
