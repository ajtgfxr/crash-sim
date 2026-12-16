#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { spawnSync } from 'node:child_process';
import { randomBytes, webcrypto } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const target = args.includes('--remote') ? 'remote' : args.includes('--local') ? 'local' : null;
const dbArg = args.indexOf('--db');
const database = dbArg >= 0 ? args[dbArg + 1] : 'crash-lab-db';
if (!target || !database || database.startsWith('--')) {
  console.error('Usage: node scripts/create-d1-admin.mjs --local|--remote [--db database-name]');
  process.exit(2);
}

async function askLine(prompt, hidden = false) {
  if (!process.stdin.isTTY || !process.stdin.setRawMode) throw new Error('Run this command from an interactive terminal so the password can be entered safely.');
  process.stdout.write(prompt);
  return new Promise((resolve, reject) => {
    let value = '';
    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    const finish = result => {
      stdin.off('data', onData);
      stdin.setRawMode(wasRaw || false);
      stdin.pause();
      process.stdout.write('\n');
      resolve(result);
    };
    const onData = chunk => {
      for (const char of chunk.toString('utf8')) {
        if (char === '\u0003') { stdin.off('data', onData); stdin.setRawMode(wasRaw || false); stdin.pause(); process.stdout.write('\n'); reject(new Error('Cancelled')); return; }
        if (char === '\r' || char === '\n') { finish(value); return; }
        if (char === '\u007f' || char === '\b') {
          if (value.length) { value = value.slice(0, -1); if (!hidden) process.stdout.write('\b \b'); }
          continue;
        }
        if (char >= ' ' && char !== '\u007f') { value += char; if (!hidden) process.stdout.write(char); }
      }
    };
    stdin.on('data', onData);
  });
}

function sqlString(value) { return `'${String(value).replaceAll("'", "''")}'`; }
function toBase64(bytes) { return Buffer.from(bytes).toString('base64'); }
async function passwordHash(password) {
  const salt = randomBytes(16);
  const key = await webcrypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await webcrypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations: 150000, hash: 'SHA-256' }, key, 256);
  return `pbkdf2-sha256$150000$${toBase64(salt)}$${toBase64(new Uint8Array(bits))}`;
}

let tempDir;
try {
  const username = (await askLine('Admin username (3–20 letters, numbers or _): ')).trim();
  if (!/^[A-Za-z0-9_]{3,20}$/.test(username)) throw new Error('Username must be 3–20 letters, numbers or _.');
  const password = await askLine('Admin password (10–128 characters; hidden): ', true);
  if (password.length < 10 || password.length > 128) throw new Error('Password must be 10–128 characters.');
  const hash = await passwordHash(password);
  const displayId = `ADMIN-${randomBytes(5).toString('hex').toUpperCase()}`;
  const sql = `INSERT INTO users(username, display_id, password_hash, role, credits_milli) VALUES(${sqlString(username)}, ${sqlString(displayId)}, ${sqlString(hash)}, 'admin', 0);\n`;
  tempDir = await mkdtemp(join(tmpdir(), 'crash-d1-admin-'));
  const sqlFile = join(tempDir, 'create-admin.sql');
  await writeFile(sqlFile, sql, { mode: 0o600 });
  const root = fileURLToPath(new URL('..', import.meta.url));
  const wranglerCli = fileURLToPath(new URL('../node_modules/wrangler/bin/wrangler.js', import.meta.url));
  const result = spawnSync(process.execPath, [wranglerCli, 'd1', 'execute', database, `--${target}`, '--file', sqlFile, '--config', join(root, 'wrangler.jsonc')], {
    cwd: root, stdio: 'inherit', shell: false, env: process.env
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Wrangler exited with status ${result.status ?? 'unknown'}. Check the database configuration and whether this username already exists.`);
  console.log(`Created D1 admin "${username}" in the ${target} database. No demo credits were issued.`);
} catch (error) {
  console.error(`Admin creation failed: ${error.message}`);
  process.exitCode = 1;
} finally {
  if (tempDir) await rm(tempDir, { recursive: true, force: true });
}
