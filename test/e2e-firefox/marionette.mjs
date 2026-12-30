import net from 'node:net';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * A minimal client for the Marionette socket (length-prefixed JSON frames
 * on 2828) — the wire geckodriver itself rides. Modern Firefox has cut the
 * legacy verbs: what remains is WebDriver:* plus the custom Addon:Install
 * command, in protocol-3 packets [0, id, name, params] in and
 * [1, id, errorOrNull, result] out. Chrome-scope scripting is gated behind
 * a system-access flag that release builds honour inconsistently, so this
 * client stays in content scope and a companion add-on (see companion/)
 * brings WoTched's popup on screen for us. We speak the protocol directly
 * because geckodriver/selenium on Node expose no temporary add-on install.
 */

function frame(request) {
  const body = JSON.stringify(request);
  return Buffer.from(`${Buffer.byteLength(body, 'utf8')}:${body}`, 'utf8');
}

export class Marionette {
  #sock;
  #buf = Buffer.alloc(0);
  #pending = new Map(); // requestId -> settle; protocol 3 multiplexes by id
  #seq = 0;
  #sessionId = null;

  static async launch(bin, profileDir, { headless = true, prefs = {} } = {}) {
    if (Object.keys(prefs).length) {
      writeFileSync(
        join(profileDir, 'user.js'),
        Object.entries(prefs)
          .map(([k, v]) => `user_pref("${k}", ${JSON.stringify(v)});`)
          .join('\n') + '\n'
      );
    }
    const proc = spawn(
      bin,
      ['--marionette', '--profile', profileDir, '--no-remote', ...(headless ? [] : ['--wait-for-browser']), 'about:blank'],
      {
        stdio: ['ignore', 'ignore', 'pipe'],
        env: { ...process.env, MOZ_HEADLESS: headless ? '1' : '0', MOZ_CRASHREPORTER_DISABLE: '1', MOZ_DATA_REPORTING: '0' },
      }
    );
    const stderr = [];
    proc.stderr.on('data', (c) => stderr.push(c.toString()));
    const deadline = Date.now() + 30_000;
    for (;;) {
      if (proc.exitCode !== null) throw new Error(`firefox exited (${proc.exitCode}) before marionette came up:\n${stderr.join('')}`);
      try {
        const m = new Marionette();
        await m.#connect();
        return { m, proc, stderr: () => stderr.join('') };
      } catch {
        if (Date.now() > deadline) throw new Error(`marionette socket never opened; firefox log:\n${stderr.join('')}`);
        await new Promise((r) => setTimeout(r, 250));
      }
    }
  }

  async #connect() {
    this.#sock = await new Promise((resolve, reject) => {
      const s = net.connect(2828, '127.0.0.1');
      const t = setTimeout(() => {
        s.destroy();
        reject(new Error('connect timeout'));
      }, 5000);
      s.once('connect', () => {
        clearTimeout(t);
        resolve(s);
      });
      s.once('error', reject);
    });
    this.#sock.on('data', (chunk) => {
      this.#buf = Buffer.concat([this.#buf, chunk]);
      for (;;) {
        const colon = this.#buf.indexOf(0x3a); // ':'
        if (colon < 0) return;
        const len = parseInt(this.#buf.subarray(0, colon).toString('utf8'), 10);
        if (!Number.isFinite(len)) return this.#fail(new Error(`bad marionette frame: ${this.#buf.subarray(0, 60)}`));
        if (this.#buf.length < colon + 1 + len) return;
        const body = this.#buf.subarray(colon + 1, colon + 1 + len).toString('utf8');
        this.#buf = this.#buf.subarray(colon + 1 + len);
        const msg = JSON.parse(body);
        if (!Array.isArray(msg)) continue; // hello frame: {applicationType, marionetteProtocol}
        const [, id, error, result] = msg;
        if (id === null || id === undefined) continue; // asynchronous event notification
        const settle = this.#pending.get(id);
        if (!settle) continue;
        this.#pending.delete(id);
        settle(error ?? null, result);
      }
    });
    this.#sock.on('error', (e) => this.#fail(e));
    this.#sock.on('close', () => this.#fail(new Error('marionette socket closed')));
  }

  #fail(err) {
    const waiting = [...this.#pending.values()];
    this.#pending.clear();
    for (const settle of waiting) settle(err instanceof Error ? { message: err.message } : err, null);
  }

  async #send(command, params = {}) {
    if (!this.#sock?.writable) throw new Error('not connected');
    const id = ++this.#seq;
    const p = new Promise((resolve, reject) => {
      this.#pending.set(id, (error, result) => {
        if (error) {
          const e = new Error(`marionette ${command}: ${error.message ?? JSON.stringify(error)}`);
          if (error.stack) e.stack += `\n${error.stack}`;
          reject(e);
        } else resolve(result);
      });
    });
    // protocol-3 on the current wire: one active session; strict commands
    // (SetTimeouts!) reject unknown params, so do not smuggle sessionId in
    this.#sock.write(frame([0, id, command, params]));
    return p;
  }

  /** Unwrap Marionette's habit of wrapping returns once more as { value }. */
  #value(out) {
    if (out && typeof out === 'object' && 'value' in out && Object.keys(out).length === 1) return out.value;
    return out;
  }

  async startSession(scriptTimeoutMs = 60_000) {
    const out = await this.#send('WebDriver:NewSession', { browserName: 'firefox', unhandledPromptBehavior: 'ignore' });
    this.#sessionId = out?.sessionId ?? this.#value(out)?.sessionId;
    if (!this.#sessionId) throw new Error(`no sessionId in NewSession reply: ${JSON.stringify(out)}`);
    // 156-era wire takes {type, ms}; newer builds take a {script} object — try both
    await this.#send('WebDriver:SetTimeouts', { type: 'script', ms: scriptTimeoutMs }).catch(() =>
      this.#send('WebDriver:SetTimeouts', { script: scriptTimeoutMs }).catch(() => undefined)
    );
  }

  /**
   * Install a built zip. Prefers a PERMANENT install, which survives a
   * browser restart — the restart-persistence assertions need the add-on
   * itself to persist, not just its storage. Unsigned permanent installs
   * are honoured on ESR/Dev/Nightly with xpinstall.signatures.required
   * off; release builds refuse, so fall back to a temporary install (the
   * harness pairs that with keepStorageOnUninstall so storage persists).
   */
  async installAddon(xpiPath) {
    const attempt = async (params) => {
      const out = await this.#send('Addon:Install', params);
      const id = this.#value(out) ?? out;
      if (typeof id !== 'string' || !id) throw new Error(`Addon:Install returned no id: ${JSON.stringify(out)}`);
      return id;
    };
    try {
      return { id: await attempt({ path: xpiPath, temporary: false }), permanent: true };
    } catch (e) {
      if (/already/i.test(e.message ?? '')) return { id: null, permanent: true }; // survived a restart — exactly what we want
      return { id: await attempt({ path: xpiPath, temporary: true }), permanent: false };
    }
  }

  async windowHandles() {
    return this.#value(await this.#send('WebDriver:GetWindowHandles')) ?? [];
  }

  async switchToWindow(handle) {
    // 156-era parameter is "handle"; older builds accepted "window"
    await this.#send('WebDriver:SwitchToWindow', { handle, window: handle });
  }

  async currentUrl() {
    return this.#value(await this.#send('WebDriver:GetCurrentURL'));
  }

  async navigate(url) {
    await this.#send('WebDriver:Navigate', { url });
  }

  async closeWindow() {
    await this.#send('WebDriver:CloseWindow').catch(() => this.#send('WebDriver:CloseWindow', { handle: 'current' }));
  }

  /** Synchronous script in the switched-to tab's own sandbox. */
  async script(source, args = []) {
    // WebDriver:ExecuteScript asserts every option strictly — pass them all.
    return this.#value(await this.#send('WebDriver:ExecuteScript', { script: source, args, sandbox: null, newSandbox: true, filename: 'wotched-smoke.js', line: 0 }));
  }

  /**
   * Async script: the last `arguments` entry is the callback. Poll inside
   * the page with timers — a synchronous spin loop would starve the very
   * rendering we wait on.
   */
  async asyncScript(source, args = []) {
    return this.#value(await this.#send('WebDriver:ExecuteAsyncScript', { script: source, args, sandbox: null, newSandbox: true, filename: 'wotched-smoke.js', line: 0 }));
  }

  async deleteSession() {
    try {
      await this.#send('WebDriver:DeleteSession');
    } catch {
      /* server may drop the socket as it shuts down; that is fine */
    }
  }

  destroy() {
    this.#sock?.destroy();
  }
}
