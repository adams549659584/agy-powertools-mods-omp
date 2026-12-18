import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const ADAPTER_PATH = join(ROOT_DIR, 'adapter.mjs');
const FAKE_OMP = join(ROOT_DIR, 'test', 'fake-omp.mjs');

function runAdapter(action, payload, envExtra = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [ADAPTER_PATH, action], {
      cwd: ROOT_DIR,
      env: { ...process.env, ...envExtra },
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', d => { stdout += d; });
    child.stderr.setEncoding('utf8').on('data', d => { stderr += d; });
    child.once('error', reject);
    child.once('close', code => {
      const events = stdout.split(/\r?\n/).filter(Boolean).map(line => {
        try { return JSON.parse(line); } catch { return { raw: line }; }
      });
      resolve({ code, stdout, stderr, events });
    });
    child.stdin.end(JSON.stringify(payload) + '\n');
  });
}

function readJsonLines(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
}

test('manifests declare the omp adapter and valid capabilities', () => {
  const plugin = JSON.parse(readFileSync(join(ROOT_DIR, 'plugin.json'), 'utf8'));
  const adapter = JSON.parse(readFileSync(join(ROOT_DIR, 'subagent-adapter.json'), 'utf8'));
  const pkg = JSON.parse(readFileSync(join(ROOT_DIR, 'package.json'), 'utf8'));

  assert.equal(plugin.name, 'agy-powertools-mods-omp');
  assert.equal(plugin.version, '1.0.0');
  assert.equal(pkg.name, 'agy-powertools-mods-omp');
  assert.equal(pkg.version, '1.0.0');
  assert.equal(adapter.schemaVersion, 1);
  assert.equal(adapter.id, 'omp');
  assert.equal(adapter.runtime, 'node');
  assert.equal(adapter.entry, 'adapter.mjs');
  assert.deepEqual(adapter.capabilities.permissions, [
    'read-only',
    'workspace-write',
    'workspace-exec',
    'full-access'
  ]);
  assert.ok(adapter.capabilities.efforts.includes('max'));
  assert.ok(existsSync(join(ROOT_DIR, adapter.entry)));
});

test('probe reports version and provider-qualified models', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'omp-mod-probe-'));
  const argvLog = join(dir, 'argv.jsonl');
  try {
    const res = await runAdapter('probe', { protocolVersion: 1, action: 'probe' }, {
      OMP_CLI_BIN: FAKE_OMP,
      FAKE_OMP_ARGV_LOG: argvLog
    });
    assert.equal(res.code, 0);
    const payload = JSON.parse(res.stdout.trim());
    assert.equal(payload.available, true);
    assert.equal(payload.version, '9.9.9');
    assert.equal(payload.defaultModel, 'default');
    assert.deepEqual(payload.models.map(m => m.model), [
      'hky/group/coding',
      'hky/group/deepseek-flash',
      'magpie/group/deepseek-flash'
    ]);
    const magpie = payload.models.find(m => m.model === 'magpie/group/deepseek-flash');
    assert.equal(magpie.displayName, 'Deepseek Flash');
    assert.equal(magpie.contextWindow, 922000);
    assert.deepEqual(magpie.supportedEfforts, ['low', 'medium', 'high', 'xhigh', 'max']);
    const calls = readJsonLines(argvLog);
    assert.deepEqual(calls[0], ['--version']);
    assert.ok(calls[1].includes('--mode'));
    assert.ok(calls[1].includes('--no-session'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('probe reports unavailable when omp cannot be spawned', async () => {
  const res = await runAdapter('probe', { protocolVersion: 1, action: 'probe' }, {
    OMP_CLI_BIN: join(tmpdir(), 'definitely-missing-omp-cli.exe')
  });
  assert.equal(res.code, 0);
  const payload = JSON.parse(res.stdout.trim());
  assert.equal(payload.available, false);
  assert.ok(payload.error);
});

test('run enforces four permission tiers and streams omp events', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'omp-mod-run-'));
  try {
    const expectations = {
      'read-only': { tools: 'read,grep,glob', isolated: true },
      'workspace-write': { tools: 'read,grep,glob,edit,write', isolated: true },
      'workspace-exec': { tools: 'read,grep,glob,edit,write,bash', isolated: true },
      'full-access': { tools: 'read,grep,glob,edit,write,bash', isolated: false }
    };

    for (const [permission, expected] of Object.entries(expectations)) {
      const sDir = join(dir, permission, 'sessions');
      const argvLog = join(dir, `${permission}-argv.jsonl`);
      const framesLog = join(dir, `${permission}-frames.jsonl`);
      const res = await runAdapter('run', {
        protocolVersion: 1,
        action: 'run',
        prompt: 'do it',
        systemPrompt: 'be terse',
        cwd: ROOT_DIR,
        permission,
        model: '',
        reasoningEffort: 'high',
        sessionId: '',
        ephemeral: false
      }, {
        OMP_CLI_BIN: FAKE_OMP,
        AGY_OMP_SESSIONS_DIR: sDir,
        FAKE_OMP_ARGV_LOG: argvLog,
        FAKE_OMP_FRAMES_LOG: framesLog
      });

      assert.equal(res.code, 0, `${permission}: ${res.stderr}`);
      const argv = readJsonLines(argvLog)[0];
      const toolsIndex = argv.indexOf('--tools');
      assert.ok(toolsIndex >= 0);
      assert.equal(argv[toolsIndex + 1], expected.tools);
      assert.equal(argv.includes('--no-tools'), expected.isolated);
      assert.equal(argv.includes('--no-extensions'), expected.isolated);
      assert.ok(argv.includes('--session-dir'));
      assert.equal(argv[argv.indexOf('--thinking') + 1], 'high');
      assert.equal(argv.includes('--session'), false);

      const frames = readJsonLines(framesLog);
      const promptFrame = frames.find(f => f.type === 'prompt');
      assert.equal(promptFrame.message, 'be terse\n\ndo it');
      assert.ok(frames.some(f => f.type === 'get_state'));

      const byType = type => res.events.filter(e => e.type === type);
      const init = byType('init')[0];
      assert.match(init.sessionId, /^omp_[0-9a-f]{12}$/);
      assert.equal(byType('thinking')[0].text, 'plan');
      assert.equal(byType('delta').map(e => e.text).join(''), 'Hello world');
      const toolStart = byType('tool_start')[0];
      assert.deepEqual({ id: toolStart.id, name: toolStart.name, path: toolStart.path }, {
        id: 't1',
        name: 'glob',
        path: 'src/app.js'
      });
      const toolEnd = byType('tool_end')[0];
      assert.equal(toolEnd.ok, true);
      assert.equal(toolEnd.output, 'a\nb');
      const usage = byType('usage')[0];
      assert.deepEqual(
        { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, cachedInputTokens: usage.cachedInputTokens, totalTokens: usage.totalTokens },
        { inputTokens: 120, outputTokens: 30, cachedInputTokens: 40, totalTokens: 150 }
      );
      const phase = byType('phase')[0];
      assert.equal(phase.model, 'magpie/group/deepseek-flash');
      assert.equal(phase.contextWindow, 922000);
      const done = byType('done')[0];
      assert.equal(done.text, 'Hello world');
      assert.equal(done.sessionId, init.sessionId);
      assert.equal(done.model, 'magpie/group/deepseek-flash');
      assert.match(done.resumeCommand, /^omp --session /);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('session persistence resumes by sessionId and validates ids', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'omp-mod-session-'));
  const sDir = join(dir, 'sessions');
  try {
    const turn1 = await runAdapter('run', {
      protocolVersion: 1,
      action: 'run',
      prompt: 'first',
      cwd: ROOT_DIR,
      permission: 'read-only',
      sessionId: '',
      ephemeral: false
    }, { OMP_CLI_BIN: FAKE_OMP, AGY_OMP_SESSIONS_DIR: sDir });
    assert.equal(turn1.code, 0, turn1.stderr);
    const done1 = turn1.events.find(e => e.type === 'done');
    assert.match(done1.sessionId, /^omp_/);
    const metaPath = join(sDir, `${done1.sessionId}.meta.json`);
    assert.ok(existsSync(metaPath));
    const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
    assert.equal(meta.sessionId, done1.sessionId);
    assert.ok(meta.sessionFile.endsWith('_fake-omp-session.jsonl'));
    assert.ok(meta.ompSessionId);

    const argvLog = join(dir, 'turn2-argv.jsonl');
    const turn2 = await runAdapter('run', {
      protocolVersion: 1,
      action: 'run',
      prompt: 'second',
      cwd: ROOT_DIR,
      permission: 'read-only',
      sessionId: done1.sessionId,
      ephemeral: false
    }, { OMP_CLI_BIN: FAKE_OMP, AGY_OMP_SESSIONS_DIR: sDir, FAKE_OMP_ARGV_LOG: argvLog });
    assert.equal(turn2.code, 0, turn2.stderr);
    const argv2 = readJsonLines(argvLog)[0];
    const sessionIndex = argv2.indexOf('--session');
    assert.ok(sessionIndex >= 0);
    assert.equal(argv2[sessionIndex + 1], meta.sessionFile);
    const done2 = turn2.events.find(e => e.type === 'done');
    assert.equal(done2.sessionId, done1.sessionId);

    const ephemeralLog = join(dir, 'ephemeral-argv.jsonl');
    const ephemeral = await runAdapter('run', {
      protocolVersion: 1,
      action: 'run',
      prompt: 'ephemeral',
      cwd: ROOT_DIR,
      permission: 'read-only',
      sessionId: '',
      ephemeral: true
    }, { OMP_CLI_BIN: FAKE_OMP, AGY_OMP_SESSIONS_DIR: sDir, FAKE_OMP_ARGV_LOG: ephemeralLog });
    assert.equal(ephemeral.code, 0, ephemeral.stderr);
    const argv3 = readJsonLines(ephemeralLog)[0];
    assert.ok(argv3.includes('--no-session'));
    assert.equal(argv3.includes('--session-dir'), false);
    const done3 = ephemeral.events.find(e => e.type === 'done');
    assert.equal(done3.sessionId, undefined);
    assert.equal(done3.resumeCommand, undefined);

    const invalid = await runAdapter('run', {
      protocolVersion: 1,
      action: 'run',
      prompt: 'bad',
      cwd: ROOT_DIR,
      permission: 'read-only',
      sessionId: 'bad/id',
      ephemeral: false
    }, { OMP_CLI_BIN: FAKE_OMP, AGY_OMP_SESSIONS_DIR: sDir });
    assert.equal(invalid.code, 1);
    assert.equal(invalid.events.find(e => e.type === 'error').code, 'invalid-session-id');

    const missing = await runAdapter('run', {
      protocolVersion: 1,
      action: 'run',
      prompt: 'missing',
      cwd: ROOT_DIR,
      permission: 'read-only',
      sessionId: 'omp_missing',
      ephemeral: false
    }, { OMP_CLI_BIN: FAKE_OMP, AGY_OMP_SESSIONS_DIR: sDir });
    assert.equal(missing.code, 1);
    assert.equal(missing.events.find(e => e.type === 'error').code, 'session-not-found');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('run surfaces prompt errors, spawn failures, and cancels blocking UI', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'omp-mod-errors-'));
  const sDir = join(dir, 'sessions');
  try {
    const failed = await runAdapter('run', {
      protocolVersion: 1,
      action: 'run',
      prompt: 'fail',
      cwd: ROOT_DIR,
      permission: 'read-only',
      sessionId: '',
      ephemeral: true
    }, { OMP_CLI_BIN: FAKE_OMP, FAKE_OMP_MODE: 'error' });
    assert.equal(failed.code, 1);
    const errEvent = failed.events.find(e => e.type === 'error');
    assert.equal(errEvent.code, 'provider_error');
    assert.equal(errEvent.message, 'boom');
    assert.equal(failed.events.some(e => e.type === 'done'), false);

    const spawnFailed = await runAdapter('run', {
      protocolVersion: 1,
      action: 'run',
      prompt: 'nope',
      cwd: ROOT_DIR,
      permission: 'read-only',
      sessionId: '',
      ephemeral: true
    }, { OMP_CLI_BIN: join(tmpdir(), 'definitely-missing-omp-cli.exe') });
    assert.equal(spawnFailed.code, 1);
    assert.equal(spawnFailed.events.find(e => e.type === 'error').code, 'spawn-failed');

    const framesLog = join(dir, 'ui-frames.jsonl');
    const blocked = await runAdapter('run', {
      protocolVersion: 1,
      action: 'run',
      prompt: 'needs ui',
      cwd: ROOT_DIR,
      permission: 'read-only',
      sessionId: '',
      ephemeral: false
    }, {
      OMP_CLI_BIN: FAKE_OMP,
      AGY_OMP_SESSIONS_DIR: sDir,
      FAKE_OMP_MODE: 'block-ui',
      FAKE_OMP_FRAMES_LOG: framesLog
    });
    assert.equal(blocked.code, 1);
    assert.equal(blocked.events.find(e => e.type === 'error').code, 'needs-input');
    const frames = readJsonLines(framesLog);
    assert.ok(frames.some(f => f.type === 'extension_ui_response' && f.id === 'ui1' && f.cancelled === true));
    assert.ok(frames.some(f => f.type === 'abort'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
