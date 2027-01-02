'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const BIN_NAME = process.platform === 'win32' ? 'shadibrain-engine.exe' : 'shadibrain-engine';

function findEngineBinary() {
  if (process.env.SHADIBRAIN_ENGINE_BIN && fs.existsSync(process.env.SHADIBRAIN_ENGINE_BIN)) {
    return process.env.SHADIBRAIN_ENGINE_BIN;
  }
  const root = path.resolve(__dirname, '..', '..');
  const candidates = [
    path.join(root, 'engine', 'target', 'release', BIN_NAME),
    path.join(root, 'engine', 'target', 'debug', BIN_NAME),
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

function recordSucceeded(stdout) {
  try {
    return JSON.parse(stdout)?.ok === true;
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
}

function invokeEngine(args, timeoutMs = 5000) {
  const bin = findEngineBinary();
  if (!bin) return { available: false, ok: false, stdout: '', stderr: '' };
  const res = spawnSync(bin, args, { encoding: 'utf8', timeout: timeoutMs });
  const record = args[0] === 'bandit' && args[1] === 'record';
  const stdout = (res.stdout || '').trim();
  const timedOut = record && res.error?.code === 'ETIMEDOUT';
  return {
    available: true,
    ok: res.status === 0 && (!record || (!res.error && recordSucceeded(stdout))),
    status: res.status,
    stdout,
    stderr: timedOut ? 'ETIMEDOUT' : (res.stderr || '').trim(),
  };
}

module.exports = { findEngineBinary, invokeEngine };
