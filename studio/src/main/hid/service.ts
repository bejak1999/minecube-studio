/**
 * HID service -- runs as an Electron utilityProcess.
 *
 * Every hidapi read and write is a blocking syscall, and a single frame set is
 * ~200 reports. Doing that on the main thread would stall the UI, so all panel
 * traffic lives here. Frames arrive straight from the renderer over a
 * MessagePort; only control traffic goes through the main process.
 */
import type { HidRequest, HidResponse, HidStats, PanelDescriptor, PanelStatus } from '@shared/types';
import { PING_SERIAL } from '@shared/types';

import { discoverPanels, Panel } from '../protocol/panel';

const panels = new Map<string, Panel>();

/** Newest frame awaiting a write, one per panel -- older ones are dropped. */
const pending = new Map<string, Uint8Array>();
let drainScheduled = false;

/**
 * The last frame received for each panel, written or not.
 *
 * A panel showing static content gets exactly one frame and then nothing, so a
 * panel that comes back after dropping off the bus would stay black until its
 * content happened to change. Re-queueing this on recovery repaints it at once.
 */
const lastFrame = new Map<string, Uint8Array>();

/**
 * Panels that were lost from USB enumeration and are being looked for.
 *
 * A panel that vanished used to be forgotten entirely: it was dropped from
 * `panels`, every further frame for it was discarded as "unknown", and nothing
 * ever enumerated again -- so a panel that was only gone for the second it
 * takes to re-enumerate stayed black until the app was restarted, while the
 * log filled with one warning per frame (35,000 lines in an hour, enough to
 * rotate away every earlier record).
 */
const missing = new Set<string>();

/**
 * Consecutive failed attempts to (re)open each panel, for backoff.
 *
 * Opening a panel whose firmware has stopped answering blocks this process for
 * seconds at a time -- a handshake waits up to 1s per write and 3s per reply --
 * and this process drives all four panels. Retrying a dead panel every two
 * seconds therefore froze the healthy ones too, and while the event loop was
 * stuck the incoming frames piled up unread (the service grew to 1.4 GB in ten
 * minutes). Backing off exponentially keeps a dead panel's cost negligible.
 */
const failStreak = new Map<string, number>();
const MAX_COOLDOWN_MS = 60000;

/**
 * Last good port label per serial. The label comes from the product string,
 * and a panel in trouble returns a garbled one -- which turned every log line
 * about it into "?", exactly when the lines mattered.
 */
const knownPort = new Map<string, string>();

function withKnownPort(desc: PanelDescriptor): PanelDescriptor {
  if (desc.port !== '?') {
    knownPort.set(desc.serial, desc.port);
    return desc;
  }
  const port = knownPort.get(desc.serial);
  return port ? { ...desc, port } : desc;
}

function labelOf(serial: string): string {
  return knownPort.get(serial) ?? serial;
}

function statusOf(panel: Panel): PanelStatus {
  return {
    serial: panel.serial,
    product: panel.product,
    port: panel.port,
    path: panel.path,
    connected: panel.isOpen,
    info: panel.info,
    error: panel.lastError,
  };
}

/** Enumerate USB and fold the result into the panel map, keeping open handles. */
function refresh(): PanelStatus[] {
  const seen = new Set<string>();
  for (const raw of discoverPanels()) {
    const desc = withKnownPort(raw);
    seen.add(desc.serial);
    if (!panels.has(desc.serial)) {
      // Worth recording: this is the moment a panel that had fallen off the
      // bus comes back, which dates the recovery in the log.
      console.log(`enumerated ${desc.port} (${desc.serial})`);
      panels.set(desc.serial, new Panel(desc));
    }
  }
  for (const [serial, panel] of panels) {
    if (seen.has(serial)) continue;
    // And this is the moment it disappears -- the single most useful line in
    // the log when the panels freeze and Windows reports an unknown device.
    console.error(`${panel.port} (${serial}) VANISHED from USB enumeration`);
    panel.close(); // unplugged
    panels.delete(serial);
    lastWriteAt.delete(serial);
    missing.add(serial);
  }
  return [...panels.values()].map(statusOf);
}

/**
 * When each panel was last written to, so the keepalive below knows which ones
 * have gone quiet -- and so the log can show how long a panel had been idle
 * before it died, which is what tells us whether idle suspend is the cause.
 */
const lastWriteAt = new Map<string, number>();

/**
 * Set while the machine is asleep.
 *
 * Without it the two recovery paths would fight the shutdown: both reopen a
 * closed panel on sight, so they would immediately undo what the suspend
 * handler just released -- and reopen a device that is about to lose power.
 */
let suspended = false;

/** Serials already reported as closed, so the warning is not repeated for every dropped frame. */
const reportedClosed = new Set<string>();
/** Same, for frames addressed to a panel that is not in the map at all. */
const reportedUnknown = new Set<string>();

/**
 * Windows suspends a USB device that has seen no traffic, and this hardware
 * does not reliably come back from it. Well under the default idle timeout.
 */
const KEEPALIVE_MS = 15000;

function runKeepAlive(): void {
  const now = Date.now();
  // Look for lost panels here as well as in drain(): a panel that was showing
  // static content receives no further frames, so drain() alone would never
  // try again.
  for (const serial of [...missing]) {
    if (!panels.has(serial)) ensureOpenThrottled(serial);
  }
  for (const [serial, panel] of panels) {
    if (!panel.isOpen) {
      // Second safety net alongside drain(): a panel showing static content
      // produces no frames at all, so without this a closed one would never
      // even be noticed, let alone reopened.
      ensureOpenThrottled(serial);
      continue;
    }
    const idleMs = now - (lastWriteAt.get(serial) ?? 0);
    if (idleMs < KEEPALIVE_MS) continue;
    try {
      panel.keepAlive();
      lastWriteAt.set(serial, Date.now());
    } catch (err) {
      panel.lastError = err instanceof Error ? err.message : String(err);
      console.error(`${panel.port}: keepalive failed after ${Math.round(idleMs / 1000)}s idle: ${panel.lastError}`);
      reconnectThrottled(serial);
    }
  }
}

/**
 * Rebuild one panel's handle from a fresh USB enumeration.
 *
 * A suspend/resume cycle re-enumerates the USB tree, which leaves the open
 * hidapi handle dead: every subsequent write throws, the panel keeps showing
 * its last frame forever, and only a restart brought it back. Reopening the
 * stored path is not enough either -- the path itself can change across
 * re-enumeration -- so the Panel object is dropped and rebuilt from a current
 * descriptor.
 */
function reconnect(serial: string): Panel | null {
  const port = panels.get(serial)?.port ?? labelOf(serial);
  panels.get(serial)?.close();
  panels.delete(serial);

  const raw = discoverPanels().find((d) => d.serial === serial);
  if (!raw) {
    // Not on the bus right now. Keep looking for it rather than forgetting it.
    if (!missing.has(serial)) console.error(`${port}: not present on USB -- will keep looking for it`);
    missing.add(serial);
    noteFailure(serial);
    return null;
  }

  const panel = new Panel(withKnownPort(raw));
  panels.set(serial, panel);
  try {
    panel.connect();
    console.log(`${port}: reconnected`);
    noteRecovered(serial);
    return panel;
  } catch (err) {
    panel.lastError = err instanceof Error ? err.message : String(err);
    panel.close();
    noteFailure(serial);
    return null;
  }
}

/** A USB enumeration is not free, so a panel that stays broken is not retried on every frame. */
const RECONNECT_COOLDOWN_MS = 2000;
const lastReconnectAt = new Map<string, number>();

/** 2s, 4s, 8s ... capped at a minute, for a panel that keeps failing. */
function cooldownFor(serial: string): number {
  const streak = failStreak.get(serial) ?? 0;
  return Math.min(RECONNECT_COOLDOWN_MS * 2 ** Math.min(streak, 10), MAX_COOLDOWN_MS);
}

function noteFailure(serial: string): void {
  const streak = (failStreak.get(serial) ?? 0) + 1;
  failStreak.set(serial, streak);
  // Say so once, when it starts costing real time -- not on every attempt.
  if (cooldownFor(serial) === MAX_COOLDOWN_MS && streak === 5) {
    console.error(`${labelOf(serial)}: still failing after ${streak} attempts -- now retrying once a minute`);
  }
}

/** A panel is back: clear its backoff and repaint it with whatever it should be showing. */
function noteRecovered(serial: string): void {
  const streak = failStreak.get(serial) ?? 0;
  failStreak.delete(serial);
  if (missing.delete(serial) || streak >= 5) {
    console.log(`${labelOf(serial)}: back after ${streak} failed attempt(s)`);
  }
  reportedUnknown.delete(serial);
  const frame = lastFrame.get(serial);
  if (frame && !pending.has(serial)) {
    pending.set(serial, frame);
    scheduleDrain();
  }
}

function reconnectThrottled(serial: string): Panel | null {
  const now = Date.now();
  if (now - (lastReconnectAt.get(serial) ?? 0) < cooldownFor(serial)) return null;
  lastReconnectAt.set(serial, now);
  return reconnect(serial);
}

/** Open and handshake one panel, recording the failure rather than throwing. */
function openPanel(serial: string, panel: Panel): boolean {
  try {
    panel.connect();
    reportedClosed.delete(serial);
    lastWriteAt.set(serial, Date.now());
    console.log(`${panel.port}: connected`);
    noteRecovered(serial);
    return true;
  } catch (err) {
    panel.lastError = err instanceof Error ? err.message : String(err);
    panel.close();
    console.error(`${panel.port}: connect failed: ${panel.lastError}`);
    noteFailure(serial);
    return false;
  }
}

/**
 * Get a panel that is sitting closed back online.
 *
 * A closed panel used to be a dead end: drain() skipped it and the keepalive
 * ignored it, so nothing ever opened it again and it stayed black until the
 * app was restarted. That is reachable in normal use -- a reconnect that races
 * the USB tree coming back after sleep leaves exactly this state.
 *
 * Tries the handle it already has first, since that is cheap, and only falls
 * back to a full rebuild if the device came back under a different path.
 */
function ensureOpenThrottled(serial: string): Panel | null {
  if (suspended) return null;
  const now = Date.now();
  if (now - (lastReconnectAt.get(serial) ?? 0) < cooldownFor(serial)) return null;
  lastReconnectAt.set(serial, now);

  const existing = panels.get(serial);
  if (existing && !existing.isOpen && openPanel(serial, existing)) return existing;
  return reconnect(serial);
}

/** Open everything that is currently closed -- used after a bulk reconnect. */
function openAllClosed(): void {
  for (const [serial, panel] of panels) {
    if (!panel.isOpen) openPanel(serial, panel);
  }
}

function drain(): void {
  drainScheduled = false;
  // One frame per panel per pass, so a slow panel cannot starve the others.
  for (const [serial, jpeg] of [...pending]) {
    pending.delete(serial);
    const panel = panels.get(serial);
    if (!panel) {
      // A panel we lost (or never had). Once per spell, then go looking for
      // it -- throttled and backed off like every other reopen.
      if (!reportedUnknown.has(serial)) {
        reportedUnknown.add(serial);
        console.warn(`frames for ${labelOf(serial)}, which is not connected -- looking for it on USB`);
      }
      missing.add(serial);
      ensureOpenThrottled(serial);
      continue;
    }
    if (!panel.isOpen) {
      // Not a dead end any more: this is where a panel left closed by a
      // reconnect that raced the USB tree used to stay black forever.
      // Reported once per spell rather than per frame -- frames arrive at up
      // to 30/s, and while the machine is asleep this ran for hours and
      // buried everything else in the log.
      if (!reportedClosed.has(serial)) {
        reportedClosed.add(serial);
        console.warn(`frame for closed panel ${panel.port} -- will try to reopen`);
      }
      ensureOpenThrottled(serial);
      continue;
    }
    reportedClosed.delete(serial);
    try {
      const chunks = panel.sendJpeg(jpeg);
      if (panel.framesSent === 1) {
        console.log(`${panel.port}: first frame written, ${jpeg.length} bytes in ${chunks} chunks`);
      }
      lastWriteAt.set(serial, Date.now());
      panel.lastError = null;
    } catch (err) {
      panel.lastError = err instanceof Error ? err.message : String(err);
      // The idle gap is the interesting part: a write that fails after a long
      // quiet spell points at the device having been suspended, one that fails
      // mid-stream points at something else entirely.
      const idleMs = Date.now() - (lastWriteAt.get(serial) ?? Date.now());
      console.error(
        `${panel.port}: write failed after ${Math.round(idleMs / 1000)}s idle ` +
          `(${panel.framesSent} frames, ${panel.writes} reports written): ${panel.lastError}`,
      );
      // Most likely a handle that went stale while the machine slept. Rebuild
      // it and push this same frame again, so a panel showing static content
      // recovers now rather than whenever its content next happens to change.
      const fresh = reconnectThrottled(serial);
      if (fresh) {
        try {
          fresh.sendJpeg(jpeg);
          fresh.lastError = null;
        } catch (retryErr) {
          fresh.lastError = retryErr instanceof Error ? retryErr.message : String(retryErr);
        }
      }
    }
  }
  if (pending.size > 0) scheduleDrain();
}

function scheduleDrain(): void {
  if (drainScheduled) return;
  drainScheduled = true;
  setImmediate(drain);
}

function collectStats(): HidStats {
  const stats: HidStats = { writes: {}, framesSent: {}, lastError: {} };
  for (const [serial, panel] of panels) {
    stats.writes[serial] = panel.writes;
    stats.framesSent[serial] = panel.framesSent;
    stats.lastError[serial] = panel.lastError;
  }
  return stats;
}

function handle(req: HidRequest): HidResponse {
  switch (req.type) {
    case 'discover':
      return { type: 'panels', panels: refresh() };

    case 'connect': {
      // A manual reconnect from the UI also means we are awake again.
      suspended = false;
      refresh();
      for (const serial of req.serials) {
        const panel = panels.get(serial);
        if (!panel) continue;
        try {
          panel.connect();
        } catch (err) {
          panel.lastError = err instanceof Error ? err.message : String(err);
          panel.close();
        }
      }
      return { type: 'panels', panels: [...panels.values()].map(statusOf) };
    }

    case 'disconnect': {
      for (const serial of req.serials) panels.get(serial)?.close();
      return { type: 'panels', panels: [...panels.values()].map(statusOf) };
    }

    case 'suspend': {
      suspended = true;
      for (const [serial, panel] of panels) {
        if (!panel.isOpen) continue;
        panel.suspend();
        lastWriteAt.delete(serial);
      }
      console.log('suspending: released all panel handles');
      return { type: 'panels', panels: [...panels.values()].map(statusOf) };
    }

    case 'reconnect': {
      suspended = false;
      // Snapshot first: reconnect() replaces entries in `panels` as it goes.
      // Bypass the write-failure cooldown -- this was asked for explicitly.
      for (const serial of [...panels.keys()]) {
        lastReconnectAt.delete(serial);
        failStreak.delete(serial);
        reconnect(serial);
      }
      // Catch panels that were unplugged (or renamed) while the machine slept.
      refresh();
      // refresh() builds Panel objects for whatever it finds but never opens
      // them, and reconnect() leaves nothing behind for a device the USB tree
      // had not produced yet. After waking, the four panels come back over
      // several seconds, so some of them reliably land in one of those states
      // -- and a closed panel is never written to, which is how three of them
      // ended up black while the one that happened to enumerate in time
      // carried on working.
      openAllClosed();
      return { type: 'panels', panels: [...panels.values()].map(statusOf) };
    }

    case 'realtime': {
      const panel = panels.get(req.serial);
      if (panel?.isOpen) {
        try {
          panel.setRealtime(req.enable);
        } catch (err) {
          panel.lastError = err instanceof Error ? err.message : String(err);
        }
      }
      return { type: 'panels', panels: [...panels.values()].map(statusOf) };
    }

    case 'stats':
      return { type: 'stats', stats: collectStats() };
  }
}

/**
 * Coerce whatever the transferred payload arrives as into bytes.
 *
 * A structured-clone transfer crosses a realm boundary, so `instanceof
 * ArrayBuffer` is not dependable here -- duck-type instead.
 */
function toBytes(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  // last resort: something ArrayBuffer-shaped from another realm
  const maybe = value as { byteLength?: unknown } | null;
  if (maybe && typeof maybe.byteLength === 'number') {
    try {
      return new Uint8Array(value as ArrayBuffer);
    } catch {
      return null;
    }
  }
  return null;
}

let warnedAboutPayload = false;

/** Frames come in on a port handed over by the main process at startup. */
function attachFramePort(port: Electron.MessagePortMain): void {
  port.on('message', (event) => {
    const data = event.data as { serial?: unknown; jpeg?: unknown } | null;
    // Ports carry handshake and teardown traffic too; a stray message must never
    // take the service -- and with it all four panels -- down.
    if (!data || typeof data.serial !== 'string') return;
    if (data.serial === PING_SERIAL) {
      console.log('frame channel confirmed');
      return;
    }
    // Tell the sender this frame has been taken off the port. It stops sending
    // while too many are unacknowledged, so frames can no longer pile up in
    // this process whenever a blocking USB call keeps the event loop busy.
    port.postMessage({ ack: 1 });

    const bytes = toBytes(data.jpeg);
    if (!bytes) {
      if (!warnedAboutPayload) {
        warnedAboutPayload = true;
        console.error(
          `frame payload is not byte-like: ${Object.prototype.toString.call(data.jpeg)}`,
        );
      }
      return;
    }
    pending.set(data.serial, bytes);
    lastFrame.set(data.serial, bytes);
    scheduleDrain();
  });
  port.start();
}

// Checked often, but only actually writes to a panel that has gone quiet.
setInterval(runKeepAlive, 5000);

process.parentPort.on('message', (event) => {
  if (event.ports.length > 0) {
    attachFramePort(event.ports[0]);
    return;
  }
  const payload = event.data as { id?: unknown; req?: HidRequest } | null;
  if (!payload || typeof payload.id !== 'number' || !payload.req) return;
  const { id, req } = payload as { id: number; req: HidRequest };
  let res: HidResponse;
  try {
    res = handle(req);
  } catch (err) {
    res = { type: 'error', message: err instanceof Error ? err.message : String(err) };
  }
  process.parentPort.postMessage({ id, res });
});

// A crash in here would silently take all four panels down; make it loud, and
// close the handles so the panels are not left held by a dying process.
process.on('uncaughtException', (err) => {
  console.error('uncaughtException:', err);
  for (const panel of panels.values()) panel.close();
  process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  console.error('unhandledRejection:', reason);
});

process.on('exit', () => {
  for (const panel of panels.values()) panel.close();
});
