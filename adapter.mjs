// Agy Powertools Subagent Adapter v1 for OMP CLI (`omp --mode rpc`).
// Aligned with the Powertools Companion Adapter v1 NDJSON protocol and the OMP RPC protocol:
// - Strict LF/CRLF JSONL framing (preserves U+2028/U+2029 inside JSON strings)
// - Enforces 4 permission tiers via OMP --no-tools/--tools/--no-extensions
// - Persists & validates multi-turn session files inside plugin_data via `get_state`
// - Completes on `prompt_result` + `session_settled` (OMP has no Pi `agent_settled` frame)
// - Sends `abort` on cancellation, closes stdin cleanly, cancels blocking extension UI requests

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

const PERMISSION_PROFILES = Object.freeze({
  'read-only': Object.freeze({ tools: 'read,grep,glob', isolated: true }),
  'workspace-write': Object.freeze({ tools: 'read,grep,glob,edit,write', isolated: true }),
  'workspace-exec': Object.freeze({ tools: 'read,grep,glob,edit,write,bash', isolated: true }),
  'full-access': Object.freeze({ tools: 'read,grep,glob,edit,write,bash', isolated: false })
});

const EFFORT_TO_THINKING = Object.freeze({
  none: 'off',
  minimal: 'minimal',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'max',
  auto: 'auto'
});

const COMPANION_EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']);
const BLOCKING_UI_METHODS = new Set(['select', 'confirm', 'input', 'editor', 'ask', 'form']);
const SESSION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/;
const SHUTDOWN_SIGTERM_DELAY_MS = 500;
const MAX_PROBE_MODELS = 128;
const MAX_CONTEXT_WINDOW = 100_000_000;

const emit = obj => process.stdout.write(JSON.stringify(obj) + '\n');

function splitJsonlBuffer(buf) {
  const parts = buf.split('\n');
  const rest = parts.pop() ?? '';
  const lines = parts.map(line => (line.endsWith('\r') ? line.slice(0, -1) : line));
  return { lines, rest };
}

async function readStdinJson() {
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  return JSON.parse(raw.trim() || '{}');
}

function resolveOmpSpawn(args) {
  const bin = (process.env.OMP_CLI_BIN || '').trim() || 'omp';
  if (/\.(?:cmd|bat)$/i.test(bin)) {
    throw new Error('OMP_CLI_BIN cannot be a .cmd/.bat shim with shell:false; use omp.exe or a .mjs/.cjs/.js wrapper');
  }
  if (/\.(?:mjs|cjs|js)$/i.test(bin)) {
    return { cmd: process.execPath, args: [bin, ...args] };
  }
  return { cmd: bin, args };
}

function sessionsDir() {
  const dir = (process.env.AGY_OMP_SESSIONS_DIR || '').trim()
    || join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-powertools-mods-omp', 'sessions');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function isPathInsideDir(dirPath, candidatePath) {
  try {
    const realDir = realpathSync(dirPath);
    const resolvedCandidate = resolve(candidatePath);
    const parentReal = realpathSync(dirname(resolvedCandidate));
    const targetComparable = existsSync(resolvedCandidate)
      ? realpathSync(resolvedCandidate)
      : join(parentReal, relative(dirname(resolvedCandidate), resolvedCandidate));
    const a = process.platform === 'win32' ? realDir.toLowerCase() : realDir;
    const b = process.platform === 'win32' ? targetComparable.toLowerCase() : targetComparable;
    if (a === b) return false;
    const rel = relative(a, b);
    return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel);
  } catch {
    return false;
  }
}

function isContainedRegularFile(dirPath, candidatePath) {
  if (typeof candidatePath !== 'string' || !candidatePath.trim()) return false;
  try {
    const st = lstatSync(candidatePath);
    if (st.isSymbolicLink() || !st.isFile()) return false;
    return isPathInsideDir(dirPath, candidatePath);
  } catch {
    return false;
  }
}

function sessionMetaPath(sDir, sid) {
  return join(sDir, `${sid}.meta.json`);
}

function writeSessionMeta(sDir, sid, sessionFile, ompSessionId = '') {
  if (!sDir || !sid || !sessionFile) return;
  if (!isPathInsideDir(sDir, sessionFile)) return;
  const metaFile = sessionMetaPath(sDir, sid);
  const tmpFile = `${metaFile}.${process.pid}.tmp`;
  try {
    writeFileSync(tmpFile, JSON.stringify({
      sessionId: sid,
      sessionFile,
      ...(ompSessionId ? { ompSessionId } : {}),
      updatedAt: Date.now()
    }), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmpFile, metaFile);
  } catch {}
}

function resolveExistingSessionFile(sDir, sid) {
  const metaFile = sessionMetaPath(sDir, sid);
  if (isContainedRegularFile(sDir, metaFile)) {
    try {
      const parsed = JSON.parse(readFileSync(metaFile, 'utf8'));
      if (typeof parsed?.sessionFile === 'string' && isContainedRegularFile(sDir, parsed.sessionFile)) {
        return parsed.sessionFile;
      }
    } catch {}
  }
  const directFile = join(sDir, `${sid}.jsonl`);
  if (isContainedRegularFile(sDir, directFile)) {
    return directFile;
  }
  try {
    for (const entry of readdirSync(sDir)) {
      if (!entry.endsWith('.jsonl')) continue;
      if (entry === `${sid}.jsonl` || entry.endsWith(`_${sid}.jsonl`)) {
        const candidate = join(sDir, entry);
        if (isContainedRegularFile(sDir, candidate)) return candidate;
      }
    }
  } catch {}
  return '';
}

function listJsonlFiles(sDir) {
  try {
    return readdirSync(sDir)
      .filter(name => name.endsWith('.jsonl'))
      .map(name => join(sDir, name))
      .filter(full => isContainedRegularFile(sDir, full));
  } catch {
    return [];
  }
}

function formatResumeCommand(sessionFile) {
  if (!sessionFile) return '';
  return /\s/.test(sessionFile) ? `omp --session "${sessionFile.replace(/"/g, '\\"')}"` : `omp --session ${sessionFile}`;
}

function modelLabel(model) {
  if (typeof model === 'string') return model.trim();
  if (model && typeof model === 'object') {
    const id = typeof model.id === 'string' ? model.id.trim() : '';
    const provider = typeof model.provider === 'string' ? model.provider.trim() : '';
    if (id && provider && !id.startsWith(`${provider}/`)) return `${provider}/${id}`;
    if (id) return id;
    if (typeof model.name === 'string') return model.name.trim();
  }
  return '';
}

function extractMessageText(message) {
  if (!message || typeof message !== 'object') return '';
  if (typeof message.text === 'string' && message.text) return message.text;
  if (Array.isArray(message.content)) {
    return message.content
      .filter(block => block && block.type === 'text' && typeof block.text === 'string')
      .map(block => block.text)
      .join('');
  }
  return '';
}

function normalizeProbedModels(rawModels) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(rawModels) ? rawModels : []) {
    if (out.length >= MAX_PROBE_MODELS) break;
    let id = '';
    let provider = '';
    let name = '';
    let contextWindow = null;
    let efforts = [];
    if (typeof item === 'string') {
      id = item.trim();
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      id = typeof item.id === 'string'
        ? item.id.trim()
        : (typeof item.model === 'string' ? item.model.trim() : '');
      provider = typeof item.provider === 'string' ? item.provider.trim() : '';
      name = typeof item.name === 'string'
        ? item.name
        : (typeof item.displayName === 'string' ? item.displayName : '');
      const cw = Number(item.contextWindow);
      if (Number.isFinite(cw) && cw >= 1024 && cw <= MAX_CONTEXT_WINDOW) contextWindow = Math.floor(cw);
      const rawEfforts = Array.isArray(item.thinking?.efforts) ? item.thinking.efforts : item.supportedEfforts;
      if (Array.isArray(rawEfforts)) {
        efforts = [...new Set(rawEfforts.filter(e => typeof e === 'string' && COMPANION_EFFORTS.has(e)))];
      }
    }
    if (!id || id === 'default') continue;
    const slug = provider && !id.startsWith(`${provider}/`) ? `${provider}/${id}` : id;
    if (seen.has(slug)) continue;
    seen.add(slug);
    out.push({
      model: slug,
      ...(name && name !== slug ? { displayName: name } : {}),
      ...(contextWindow ? { contextWindow } : {}),
      ...(efforts.length > 0 ? { supportedEfforts: efforts } : {})
    });
  }
  return out;
}

function runQuickProcess(args, timeoutMs = 1500) {
  return new Promise(resolveRun => {
    let stdout = '';
    let settled = false;
    const finish = val => { if (!settled) { settled = true; resolveRun(val); } };
    let child;
    try {
      const target = resolveOmpSpawn(args);
      child = spawn(target.cmd, target.args, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      finish({ ok: false, stdout: '', error: err?.message || String(err) });
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch {}
      finish({ ok: false, stdout, error: 'timeout' });
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.setEncoding('utf8').on('data', d => { if (stdout.length < 32768) stdout += d; });
    child.once('error', err => { clearTimeout(timer); finish({ ok: false, stdout, error: err?.message || String(err) }); });
    child.once('close', code => { clearTimeout(timer); finish({ ok: code === 0, stdout }); });
  });
}

function probeModelsViaRpc(timeoutMs = 2000) {
  return new Promise(resolveProbe => {
    let settled = false;
    let buf = '';
    let models = [];
    let defaultModel = 'default';
    let sent = false;
    let child;
    let timer = null;
    let readyFallback = null;
    const sendProbe = () => {
      if (sent || settled) return;
      sent = true;
      try {
        child?.stdin?.write(JSON.stringify({ id: 'probe_models', type: 'get_available_models' }) + '\n');
      } catch {}
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(readyFallback);
      try { child?.stdin?.end(); } catch {}
      setTimeout(() => { try { child?.kill('SIGTERM'); } catch {} }, 200).unref?.();
      resolveProbe({ defaultModel, models });
    };
    try {
      const target = resolveOmpSpawn(['--mode', 'rpc', '--no-session', '--no-extensions', '--no-skills']);
      child = spawn(target.cmd, target.args, {
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe']
      });
    } catch {
      finish();
      return;
    }
    timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    readyFallback = setTimeout(sendProbe, 600);
    readyFallback.unref?.();
    child.stdout?.setEncoding('utf8').on('data', chunk => {
      buf += chunk;
      const framed = splitJsonlBuffer(buf);
      buf = framed.rest;
      for (const raw of framed.lines) {
        if (!raw.trim()) continue;
        let msg;
        try { msg = JSON.parse(raw); } catch { continue; }
        if (msg.type === 'ready') {
          sendProbe();
          continue;
        }
        if (msg.type === 'response' && msg.id === 'probe_models') {
          if (msg.success !== false) {
            const data = msg.data && typeof msg.data === 'object' ? msg.data : {};
            const list = Array.isArray(data.models) ? data.models : (Array.isArray(msg.data) ? msg.data : []);
            models = normalizeProbedModels(list);
            if (typeof data.defaultModel === 'string' && data.defaultModel.trim() && data.defaultModel.trim() !== 'default') {
              defaultModel = data.defaultModel.trim().slice(0, 160);
            }
          }
          finish();
          return;
        }
      }
    });
    child.once('error', finish);
    child.once('close', finish);
  });
}

async function handleProbe() {
  const ver = await runQuickProcess(['--version'], 1500);
  if (!ver.ok) {
    emit({ available: false, error: ver.error || 'omp CLI not found in PATH' });
    return;
  }
  const version = (ver.stdout.match(/\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/)?.[0] || ver.stdout.trim()).slice(0, 40);
  const rpcInfo = await probeModelsViaRpc(2000);
  emit({
    available: true,
    version,
    defaultModel: rpcInfo.defaultModel || 'default',
    models: rpcInfo.models
  });
}

async function handleRun(req) {
  const permissionKey = Object.hasOwn(PERMISSION_PROFILES, req.permission) ? req.permission : 'read-only';
  const profile = PERMISSION_PROFILES[permissionKey];
  const ephemeral = Boolean(req.ephemeral);

  const rawRequestedSid = typeof req.sessionId === 'string' ? req.sessionId.trim() : '';
  if (!ephemeral && rawRequestedSid && !SESSION_ID_RE.test(rawRequestedSid)) {
    emit({ type: 'error', code: 'invalid-session-id', message: 'Invalid sessionId format' });
    process.exitCode = 1;
    return;
  }

  const sDir = ephemeral ? '' : sessionsDir();
  let resolvedSessionFile = '';
  if (!ephemeral && rawRequestedSid) {
    resolvedSessionFile = resolveExistingSessionFile(sDir, rawRequestedSid);
    if (!resolvedSessionFile) {
      emit({
        type: 'error',
        code: 'session-not-found',
        message: `OMP session not found in plugin_data: ${rawRequestedSid}`
      });
      process.exitCode = 1;
      return;
    }
  }

  const activeSid = ephemeral ? '' : (rawRequestedSid || `omp_${randomBytes(6).toString('hex')}`);
  const preExistingJsonl = (!ephemeral && !resolvedSessionFile) ? new Set(listJsonlFiles(sDir)) : null;

  const args = ['--mode', 'rpc'];
  if (profile.isolated) args.push('--no-tools');
  args.push('--tools', profile.tools);
  if (profile.isolated) args.push('--no-extensions');
  if (ephemeral) {
    args.push('--no-session');
  } else {
    args.push('--session-dir', sDir);
    if (resolvedSessionFile) {
      args.push('--session', resolvedSessionFile);
    }
  }
  if (req.model && req.model !== 'default') {
    args.push('--model', String(req.model));
  }
  const effort = req.reasoningEffort ? String(req.reasoningEffort).trim() : '';
  const mappedThinking = effort ? EFFORT_TO_THINKING[effort] : '';
  if (mappedThinking) {
    args.push('--thinking', mappedThinking);
  }

  let activeModel = req.model || 'default';
  let contextWindow = 0;
  emit({
    type: 'init',
    ...(activeSid ? { sessionId: activeSid } : {}),
    model: activeModel
  });

  let child;
  try {
    const target = resolveOmpSpawn(args);
    child = spawn(target.cmd, target.args, {
      cwd: req.cwd || process.cwd(),
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    });
  } catch (err) {
    emit({ type: 'error', code: 'spawn-failed', message: err?.message || String(err) });
    process.exitCode = 1;
    return;
  }

  const send = obj => {
    try {
      if (!child.stdin.destroyed && child.stdin.writable) {
        child.stdin.write(JSON.stringify(obj) + '\n');
      }
    } catch {}
  };

  let aborting = false;
  let shuttingDown = false;
  let settled = false;
  let buf = '';
  let errText = '';
  let noticeError = '';
  let finalText = '';
  let blockedPromptError = '';
  let promptRejectedError = '';
  let promptError = '';
  let promptResultSeen = false;
  let sessionSettledSeen = false;
  let ompSessionId = '';
  let usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0 };

  const shutdownChild = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try { child.stdin.end(); } catch {}
    setTimeout(() => { try { child.kill('SIGTERM'); } catch {} }, SHUTDOWN_SIGTERM_DELAY_MS).unref?.();
  };

  const onSigTerm = () => {
    if (aborting) return;
    aborting = true;
    send({ id: 'abort_1', type: 'abort' });
    setTimeout(() => { shutdownChild(); }, 250).unref?.();
  };
  process.once('SIGTERM', onSigTerm);
  process.once('SIGINT', onSigTerm);

  child.stdout.setEncoding('utf8').on('data', chunk => {
    buf += chunk;
    const framed = splitJsonlBuffer(buf);
    buf = framed.rest;
    for (const raw of framed.lines) {
      if (!raw.trim()) continue;
      let ev;
      try { ev = JSON.parse(raw); } catch { continue; }
      const evType = String(ev.type || '');

      if (evType === 'response') {
        if (ev.id === 'state_init') {
          if (ev.success !== false && ev.data && typeof ev.data === 'object') {
            const d = ev.data;
            if (typeof d.sessionId === 'string' && SESSION_ID_RE.test(d.sessionId.trim())) {
              ompSessionId = d.sessionId.trim();
            }
            if (!ephemeral && typeof d.sessionFile === 'string' && d.sessionFile.trim()) {
              const candidate = d.sessionFile.trim();
              if (isPathInsideDir(sDir, candidate)) {
                resolvedSessionFile = candidate;
                if (isContainedRegularFile(sDir, candidate)) {
                  writeSessionMeta(sDir, activeSid, candidate, ompSessionId);
                }
              }
            }
            const label = modelLabel(d.model);
            if (label && label !== 'default') activeModel = label;
            const cw = Number(d.model?.contextWindow ?? d.contextWindow);
            if (Number.isFinite(cw) && cw >= 1024 && cw <= MAX_CONTEXT_WINDOW) {
              contextWindow = Math.floor(cw);
            }
            if ((label && label !== 'default') || contextWindow) {
              emit({
                type: 'phase',
                phase: 'thinking',
                ...(activeSid ? { sessionId: activeSid } : {}),
                model: activeModel,
                ...(contextWindow ? { contextWindow } : {})
              });
            }
          }
          continue;
        }

        if (ev.id === 'prompt_1' || ev.command === 'prompt') {
          if (ev.success === false) {
            promptRejectedError = String(ev.error || 'OMP rejected prompt command');
            emit({ type: 'error', code: 'prompt-rejected', message: promptRejectedError });
            shutdownChild();
            continue;
          }
          if (ev.data && ev.data.agentInvoked === false) {
            if (typeof ev.data.message === 'string' && ev.data.message && !finalText) {
              finalText = ev.data.message;
            }
            shutdownChild();
          }
        }
        continue;
      }

      if (evType === 'prompt_result') {
        if (ev.id && ev.id !== 'prompt_1') continue;
        promptResultSeen = true;
        const status = String(ev.status || 'completed');
        if (status === 'completed') {
          if (ev.sessionSettled === true || sessionSettledSeen) shutdownChild();
        } else if (status === 'error') {
          const errObj = ev.error;
          const message = typeof errObj === 'string'
            ? errObj
            : (errObj && typeof errObj.message === 'string' ? errObj.message : 'OMP prompt failed');
          const code = errObj && typeof errObj.code === 'string' && /^[a-z0-9_-]{1,48}$/i.test(errObj.code)
            ? errObj.code
            : 'prompt-failed';
          promptError = message;
          emit({ type: 'error', code, message });
          process.exitCode = 1;
          shutdownChild();
        } else if (status === 'aborted') {
          if (!aborting) {
            promptError = 'OMP aborted the prompt';
            emit({ type: 'error', code: 'aborted', message: promptError });
          }
          process.exitCode = 1;
          shutdownChild();
        } else {
          promptError = `OMP prompt ended with status: ${status}`;
          emit({ type: 'error', code: 'prompt-failed', message: promptError });
          process.exitCode = 1;
          shutdownChild();
        }
        continue;
      }

      if (evType === 'session_settled') {
        sessionSettledSeen = true;
        if (promptResultSeen) shutdownChild();
        continue;
      }

      if (evType === 'extension_ui_request') {
        const method = String(ev.method || '');
        if (BLOCKING_UI_METHODS.has(method)) {
          send({
            type: 'extension_ui_response',
            id: ev.id,
            cancelled: true
          });
          const title = String(ev.title || ev.message || method).slice(0, 180);
          blockedPromptError = `OMP 请求交互确认（无头模式已快速中止）：${title}`;
          emit({ type: 'error', code: 'needs-input', message: blockedPromptError });
          send({ id: 'abort_ui', type: 'abort' });
          shutdownChild();
        }
        continue;
      }

      if (evType === 'message_update') {
        const a = ev.assistantMessageEvent || {};
        const deltaType = String(a.type || ev.deltaType || '');
        const text = String(a.delta ?? ev.delta ?? '');
        if (!text) continue;
        if (deltaType === 'thinking_delta' || deltaType === 'thinking') {
          emit({ type: 'thinking', text });
        } else if (!deltaType || deltaType === 'text_delta' || deltaType === 'text') {
          finalText += text;
          emit({ type: 'delta', text });
        }
        continue;
      }

      if (evType === 'tool_execution_start') {
        emit({
          type: 'tool_start',
          id: String(ev.toolCallId || ev.id || ''),
          name: String(ev.toolName || ev.name || 'tool'),
          ...(typeof ev.args?.path === 'string' && ev.args.path ? { path: ev.args.path } : {})
        });
        continue;
      }

      if (evType === 'tool_execution_update') {
        emit({ type: 'phase', phase: 'tool' });
        continue;
      }

      if (evType === 'tool_execution_end') {
        let output = '';
        if (typeof ev.result === 'string') {
          output = ev.result;
        } else if (ev.result && typeof ev.result === 'object') {
          if (typeof ev.result.text === 'string') {
            output = ev.result.text;
          } else if (Array.isArray(ev.result.content)) {
            output = ev.result.content
              .filter(block => block && block.type === 'text' && typeof block.text === 'string')
              .map(block => block.text)
              .join('');
          }
        }
        emit({
          type: 'tool_end',
          id: String(ev.toolCallId || ev.id || ''),
          name: String(ev.toolName || ev.name || 'tool'),
          ok: ev.isError !== true && ev.ok !== false,
          ...(typeof ev.args?.path === 'string' && ev.args.path ? { path: ev.args.path } : {}),
          ...(output ? { output: output.slice(0, 2000) } : {})
        });
        continue;
      }

      if (evType === 'message_end') {
        const msg = ev.message;
        const msgUsage = msg?.usage || ev.usage;
        if (msgUsage && typeof msgUsage === 'object') {
          usage = {
            inputTokens: Math.max(0, Number(msgUsage.input ?? msgUsage.inputTokens ?? 0) || 0),
            outputTokens: Math.max(0, Number(msgUsage.output ?? msgUsage.outputTokens ?? 0) || 0),
            cachedInputTokens: Math.max(0, Number(msgUsage.cacheRead ?? msgUsage.cachedInputTokens ?? 0) || 0),
            totalTokens: Math.max(0, Number(msgUsage.totalTokens ?? 0) || 0)
          };
          if (!usage.totalTokens) usage.totalTokens = usage.inputTokens + usage.outputTokens;
          if (usage.totalTokens > 0 || usage.inputTokens > 0 || usage.outputTokens > 0) {
            emit({ type: 'usage', ...usage });
          }
        }
        const role = typeof msg?.role === 'string' ? msg.role : '';
        if (!role || role === 'assistant') {
          const text = extractMessageText(msg);
          if (text) finalText = text;
        }
        continue;
      }

      if (evType === 'notice') {
        if (ev.level === 'error' && typeof ev.message === 'string' && ev.message) {
          noticeError = ev.message.slice(0, 1000);
        }
        continue;
      }

      if (evType === 'extension_error') {
        if (errText.length < 4096) {
          errText += `${ev.extensionPath || 'extension'}: ${ev.error || 'error'}\n`;
        }
        continue;
      }
    }
  });

  child.stderr.setEncoding('utf8').on('data', chunk => {
    if (errText.length < 4096) errText += chunk;
  });

  send({ id: 'state_init', type: 'get_state' });
  const combinedPrompt = req.systemPrompt
    ? `${req.systemPrompt}\n\n${req.prompt}`
    : String(req.prompt || '');
  send({ id: 'prompt_1', type: 'prompt', message: combinedPrompt });

  await new Promise(resolveRun => {
    child.once('error', err => {
      if (settled) return;
      settled = true;
      process.removeListener('SIGTERM', onSigTerm);
      process.removeListener('SIGINT', onSigTerm);
      emit({ type: 'error', code: 'spawn-failed', message: err?.message || String(err) });
      process.exitCode = 1;
      resolveRun();
    });

    child.once('close', code => {
      if (settled) return;
      settled = true;
      process.removeListener('SIGTERM', onSigTerm);
      process.removeListener('SIGINT', onSigTerm);

      if (blockedPromptError || promptRejectedError || promptError || aborting) {
        process.exitCode = 1;
        resolveRun();
        return;
      }
      if (code !== 0) {
        emit({
          type: 'error',
          code: 'process-exit',
          message: noticeError || errText.trim() || `omp exited with code ${code}`
        });
        process.exitCode = 1;
        resolveRun();
        return;
      }

      if (!ephemeral && !resolvedSessionFile && preExistingJsonl) {
        const created = listJsonlFiles(sDir).find(f => !preExistingJsonl.has(f));
        if (created) {
          resolvedSessionFile = created;
        }
      }
      if (!ephemeral && activeSid && resolvedSessionFile && isContainedRegularFile(sDir, resolvedSessionFile)) {
        writeSessionMeta(sDir, activeSid, resolvedSessionFile, ompSessionId);
      }

      const resumeCmd = (!ephemeral && resolvedSessionFile && isContainedRegularFile(sDir, resolvedSessionFile))
        ? formatResumeCommand(resolvedSessionFile)
        : '';

      emit({
        type: 'done',
        text: finalText.trim(),
        ...(activeSid ? { sessionId: activeSid } : {}),
        model: activeModel,
        ...(resumeCmd ? { resumeCommand: resumeCmd } : {})
      });
      resolveRun();
    });
  });
}

const req = await readStdinJson();
const action = process.argv[2] || req.action || 'probe';
if (action === 'probe') {
  await handleProbe();
} else if (action === 'run') {
  await handleRun(req);
} else {
  emit({ type: 'error', message: `Unsupported action: ${action}` });
  process.exit(1);
}
