import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const argv = process.argv.slice(2);
if (process.env.FAKE_OMP_ARGV_LOG) {
  appendFileSync(process.env.FAKE_OMP_ARGV_LOG, JSON.stringify(argv) + '\n');
}

if (argv.includes('--version')) {
  process.stdout.write('omp/9.9.9\n');
  process.exit(0);
}

const argVal = name => {
  const index = argv.indexOf(name);
  return index >= 0 && index + 1 < argv.length ? argv[index + 1] : '';
};
const has = name => argv.includes(name);

const noSession = has('--no-session');
const sDir = argVal('--session-dir');
const sessionArg = argVal('--session');
let sessionFile = '';
if (!noSession) {
  if (sessionArg) {
    sessionFile = sessionArg;
  } else if (sDir) {
    mkdirSync(sDir, { recursive: true });
    sessionFile = join(sDir, '2026-12-16T00-00-00-000Z_fake-omp-session.jsonl');
    if (!existsSync(sessionFile)) writeFileSync(sessionFile, '', 'utf8');
  }
}

const out = obj => process.stdout.write(JSON.stringify(obj) + '\n');
const mode = process.env.FAKE_OMP_MODE || 'ok';
const framesLog = process.env.FAKE_OMP_FRAMES_LOG || '';
const logFrame = obj => {
  if (framesLog) appendFileSync(framesLog, JSON.stringify(obj) + '\n');
};

out({
  type: 'ready',
  protocolVersion: 1,
  supportedProtocolVersions: [1, 2],
  maxFrameBytes: 1048576,
  maxReassembledFrameBytes: 67108864,
  supportsBashExcludeFromContext: true
});

function emitTurnEvents(id) {
  out({ type: 'agent_start' });
  out({
    type: 'message_update',
    messageId: 'm1',
    assistantMessageEvent: { type: 'thinking_start' },
    message: { role: 'assistant' }
  });
  out({
    type: 'message_update',
    messageId: 'm1',
    assistantMessageEvent: { type: 'thinking_delta', delta: 'plan' },
    message: { role: 'assistant' }
  });
  out({
    type: 'message_update',
    messageId: 'm1',
    assistantMessageEvent: { type: 'text_delta', delta: 'Hello ' },
    message: { role: 'assistant' }
  });
  out({
    type: 'message_update',
    messageId: 'm1',
    assistantMessageEvent: { type: 'text_delta', delta: 'world' },
    message: { role: 'assistant' }
  });
  out({
    type: 'message_update',
    messageId: 'm1',
    assistantMessageEvent: { type: 'text_end', content: 'Hello world' },
    message: { role: 'assistant' }
  });
  out({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'glob', args: { path: 'src/app.js' } });
  out({ type: 'tool_execution_update', toolCallId: 't1', toolName: 'glob' });
  out({
    type: 'tool_execution_end',
    toolCallId: 't1',
    toolName: 'glob',
    args: { path: 'src/app.js' },
    isError: false,
    result: 'a\nb'
  });
  out({
    type: 'message_end',
    messageId: 'm1',
    message: {
      role: 'assistant',
      content: [{ type: 'thinking', thinking: 'plan' }, { type: 'text', text: 'Hello world' }],
      usage: { input: 120, output: 30, cacheRead: 40, totalTokens: 150 }
    }
  });
  out({ type: 'agent_end', messages: [], isTerminal: true, yielded: true });
  out({ type: 'prompt_result', id, agentInvoked: true, status: 'completed', sessionSettled: true });
  out({ type: 'session_settled' });
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    logFrame(msg);

    if (msg.type === 'get_available_models') {
      out({
        id: msg.id,
        type: 'response',
        command: 'get_available_models',
        success: true,
        data: {
          models: [
            {
              id: 'group/coding',
              name: 'Coding',
              provider: 'hky',
              contextWindow: 262144,
              thinking: { efforts: ['minimal', 'low', 'high'] }
            },
            {
              id: 'group/coding',
              name: 'Coding duplicate',
              provider: 'hky',
              contextWindow: 262144,
              thinking: { efforts: ['low'] }
            },
            {
              id: 'group/deepseek-flash',
              name: 'HKY Deepseek V4 Flash',
              provider: 'hky',
              contextWindow: 262144,
              thinking: { efforts: ['low', 'high', 'max'] }
            },
            {
              id: 'group/deepseek-flash',
              name: 'Deepseek Flash',
              provider: 'magpie',
              contextWindow: 922000,
              thinking: { efforts: ['low', 'medium', 'high', 'xhigh', 'max'] }
            },
            { id: 'default', name: 'Default' }
          ]
        }
      });
      continue;
    }

    if (msg.type === 'get_state') {
      out({
        id: msg.id,
        type: 'response',
        command: 'get_state',
        success: true,
        data: {
          model: { id: 'group/deepseek-flash', provider: 'magpie', contextWindow: 922000 },
          thinkingLevel: 'medium',
          configuredThinkingLevel: 'medium',
          thinkingLevels: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
          isStreaming: false,
          sessionFile,
          sessionId: '01a27ca8-251e-73f4-bd8f-a9b9a51e0220',
          isSettled: true,
          hasPendingAsyncWork: false,
          messageCount: 0
        }
      });
      continue;
    }

    if (msg.type === 'prompt') {
      out({ id: msg.id, type: 'response', command: 'prompt', success: true });
      if (mode === 'error') {
        out({
          type: 'prompt_result',
          id: msg.id,
          agentInvoked: true,
          status: 'error',
          error: { message: 'boom', code: 'provider_error', retryable: false }
        });
      } else if (mode === 'block-ui') {
        out({ type: 'extension_ui_request', id: 'ui1', method: 'form', html: '<form></form>' });
      } else {
        emitTurnEvents(msg.id);
      }
      continue;
    }
  }
});
