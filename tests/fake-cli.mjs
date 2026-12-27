#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const args = process.argv.slice(2);
const options = JSON.parse(process.env.MOCK_OPTIONS || '{}');
if (args[0] === 'app-server' && args.includes('--help')) {
  console.log('Usage: codex app-server --listen stdio://');
} else if (args[0] === 'app-server') {
  const send = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
  const record = [];
  const saveRecord = () => {
    if (process.env.MOCK_RECORD_FILE) {
      fs.writeFileSync(process.env.MOCK_RECORD_FILE, JSON.stringify({
        args, cwd: process.cwd(), cache: process.env.CARGO_TARGET_DIR, requests: record,
      }));
    }
  };
  let buf = '';
  let closed = false;
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', async (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      record.push(msg);
      saveRecord();

      if (msg.method === 'initialize') {
        send({ id: msg.id, result: { userAgent: 'mock/1.2.3', platformOs: process.platform } });
      } else if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
        if (options.threadRpcError) {
          send({ id: msg.id, error: { code: -32600, message: options.threadRpcError } });
          continue;
        }
        const tid = options.thread || msg.params?.threadId || 'thread-as-1';
        const threadObj = {
          id: tid,
          source: 'vscode',
          ...(options.threadEphemeral !== undefined ? { ephemeral: options.threadEphemeral } : {}),
          ...(options.threadPath !== undefined ? { path: options.threadPath } : {}),
        };
        const res = {
          thread: threadObj,
          ...(options.reportedSandbox ? { sandbox: { type: options.reportedSandbox } } : {}),
          ...(options.extraThreadRes || {}),
        };
        send({ id: msg.id, result: res });
        send({ method: 'thread/started', params: { thread: threadObj } });
      } else if (msg.method === 'thread/name/set') {
        if (options.failNameSet) {
          send({ id: msg.id, error: { code: -32000, message: 'name unsupported' } });
        } else {
          send({ id: msg.id, result: {} });
        }
      } else if (msg.method === 'thread/unsubscribe') {
        send({ id: msg.id, result: {} });
      } else if (msg.method === 'turn/interrupt') {
        send({ id: msg.id, result: {} });
        send({
          method: 'turn/completed',
          params: { threadId: msg.params?.threadId, turn: { id: msg.params?.turnId || 'turn-1', status: 'interrupted', items: [] } },
        });
      } else if (msg.method === 'turn/start') {
        const tid = msg.params.threadId;
        const turnId = options.turnId || 'turn-1';
        if (options.coalescedOldTurn) {
          process.stdout.write(
            `${JSON.stringify({ id: msg.id, result: { turn: { id: turnId, status: 'inProgress', items: [] } } })}\n` +
            `${JSON.stringify({ method: 'thread/tokenUsage/updated', params: { threadId: tid, turnId: 'old-turn', tokenUsage: { total: { inputTokens: 888888, cachedInputTokens: 0, outputTokens: 999 } } } })}\n` +
            `${JSON.stringify({ method: 'turn/completed', params: { threadId: tid, turn: { id: 'old-turn', status: 'completed', items: [{ type: 'agentMessage', phase: 'final_answer', text: 'STALE_OLD_TURN' }] } } })}\n`,
          );
        } else {
          send({ id: msg.id, result: { turn: { id: turnId, status: 'inProgress', items: [] } } });
        }
        send({ method: 'turn/started', params: { threadId: tid, turn: { id: turnId, status: 'inProgress', items: [] } } });
        if (options.stderr) console.error(options.stderr);
        for (const f of options.remove || []) fs.unlinkSync(f);
        for (const [file, value] of Object.entries(options.files || {})) {
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, value);
        }
        if (options.serverRequest) {
          send({ id: 'srv-1', method: options.serverRequest, params: { threadId: tid, turnId } });
          await delay(30);
        }
        for (const notif of options.notifications || []) {
          if (notif && typeof notif === 'object' && notif.__delayMs) {
            await delay(notif.__delayMs);
            continue;
          }
          send(notif);
        }
        if (options.usage !== null) {
          const u = options.usage ?? { inputTokens: 1000, cachedInputTokens: 900, outputTokens: 100, cacheWriteInputTokens: 0, reasoningOutputTokens: 10, totalTokens: 1100 };
          send({ method: 'thread/tokenUsage/updated', params: { threadId: tid, turnId, tokenUsage: { total: u, last: u } } });
        }
        if (options.lingerBeforeComplete) await delay(options.lingerBeforeComplete);
        if (!closed && !options.waitForInterrupt) {
          const text = options.text !== undefined ? options.text : 'app-server done';
          if (options.fail) {
            send({
              method: 'turn/completed',
              params: {
                threadId: tid,
                turn: {
                  id: turnId,
                  status: 'failed',
                  error: typeof options.fail === 'object' ? options.fail : { message: String(options.fail) },
                  items: [],
                },
              },
            });
          } else {
            if (options.skipFinalAnswer !== true) {
              send({
                method: 'item/completed',
                params: {
                  threadId: tid,
                  turnId,
                  completedAtMs: Date.now(),
                  item: { id: 'msg-1', type: 'agentMessage', text, phase: 'final_answer' },
                },
              });
            }
            send({
              method: 'turn/completed',
              params: { threadId: tid, turn: { id: turnId, status: 'completed', items: options.completedItems || [] } },
            });
          }
        }
      }
    }
  });
  process.stdin.on('end', async () => {
    closed = true;
    saveRecord();
    if (options.linger) await delay(options.linger);
    process.exit(options.code || 0);
  });
} else if (args.includes('--version')) {
  if (options.badVersion) process.exitCode = 1;
  else console.log('codex-cli 1.2.3');
} else if (args.includes('--help')) {
  console.log('  --no-daemon');
} else {
  let prompt = '';
  for await (const chunk of process.stdin) prompt += chunk.toString();
  const out = args[args.indexOf('-o') + 1];
  fs.writeFileSync(path.join(path.dirname(out), 'invocation.json'), JSON.stringify({
    args, prompt, cwd: process.cwd(), cache: process.env.CARGO_TARGET_DIR,
  }));
  const emit = (event) => console.log(JSON.stringify(event));
  if (!options.noThread) emit({ type: 'thread.started', thread_id: options.thread || 'thread-a' });
  for (const event of options.events || []) emit(event);
  if (Array.isArray(options.rawChunks)) {
    for (const step of options.rawChunks) {
      if (step && typeof step === 'object' && step.delayMs) await delay(step.delayMs);
      if (step && typeof step === 'object' && typeof step.data === 'string') process.stdout.write(step.data);
    }
  }
  if (options.stderr) console.error(options.stderr);
  for (const f of options.remove || []) fs.unlinkSync(f);
  for (const [file, value] of Object.entries(options.files || {})) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, value);
  }
  if (options.pauses) {
    for (let i = 0; i < options.pauses; i++) {
      process.stdout.write('x');
      await delay(320);
    }
    console.log();
  }
  if (options.badResult) fs.mkdirSync(out);
  else if (options.text !== undefined) fs.writeFileSync(out, options.text);
  else emit({ type: 'item.completed', item: { type: 'agent_message', text: 'done' } });
  if (options.fail) emit({ type: 'turn.failed', error: { message: options.fail } });
  else if (!options.incomplete) emit({
    type: 'turn.completed',
    usage: options.usage ?? { input_tokens: 1000, cached_input_tokens: 900, output_tokens: 100 },
  });
  if (options.exitWithOpenPipe) {
    const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 1500)'], {
      stdio: ['ignore', 'inherit', 'inherit'],
      windowsHide: true,
    });
    holder.unref();
    process.exit(options.code || 7);
  }
  if (options.linger) await delay(options.linger);
  process.exitCode = options.code || 0;
}
