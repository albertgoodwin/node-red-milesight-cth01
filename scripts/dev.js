#!/usr/bin/env node
'use strict';

// Local Node-RED for developing this package.
//
//   npm run dev            start on http://127.0.0.1:1899, restart when lib/ or nodes/ change
//   npm run dev -- --reset put the dev flow back to dev/flows.json
//
// Everything lives in .dev/ (git-ignored). The package is linked into .dev/node_modules, so edits are live
// after the restart. Drop ChirpStack uplink JSON files into .dev/captures/ to replay them.

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const root = path.resolve(__dirname, '..');
const userDir = path.join(root, '.dev');
const captures = path.join(userDir, 'captures');
const port = Number(process.env.PORT) || 1899;
const reset = process.argv.includes('--reset');

function ensureUserDir() {
  fs.mkdirSync(captures, { recursive: true });

  const pkg = path.join(userDir, 'package.json');
  const name = require(path.join(root, 'package.json')).name;
  if (!fs.existsSync(pkg)) {
    fs.writeFileSync(pkg, JSON.stringify({ name: 'cth01-dev', private: true, dependencies: { [name]: 'file:..' } }, null, 2) + '\n');
  }

  // node_modules/@cpautomation/node-red-milesight-cth01 -> the repo (a junction on Windows, no admin rights needed)
  const link = path.join(userDir, 'node_modules', ...name.split('/'));
  if (!fs.existsSync(link)) {
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(root, link, process.platform === 'win32' ? 'junction' : 'dir');
  }

  const settings = path.join(userDir, 'settings.js');
  if (!fs.existsSync(settings)) {
    fs.writeFileSync(settings, [
      "module.exports = {",
      "  flowFile: 'flows.json',",
      "  uiHost: '127.0.0.1',",
      "  editorTheme: { tours: false, projects: { enabled: false } },",
      "  telemetry: { enabled: false },",
      "  logging: { console: { level: 'info' } }",
      "};",
      ''
    ].join('\n'));
  }

  const flows = path.join(userDir, 'flows.json');
  if (reset || !fs.existsSync(flows)) fs.copyFileSync(path.join(root, 'dev', 'flows.json'), flows);
}

let child = null;
let restarting = false;

function start() {
  const red = require.resolve('node-red/red.js', { paths: [root] });
  child = spawn(process.execPath, [red, '-u', userDir, '-p', String(port)], { cwd: root, stdio: 'inherit' });
  child.on('exit', (code) => {
    child = null;
    if (restarting) {
      restarting = false;
      start();
    } else if (code !== null) {
      process.exit(code);
    }
  });
}

function restart(why) {
  console.log(`\n[dev] ${why}: restarting Node-RED. Reload the editor (Ctrl+Shift+R) to pick up editor changes.\n`);
  if (!child) return start();
  restarting = true;
  child.kill();
}

// Windows reports a "change" when a file is only read (npm pack and npm publish do that), so restart
// only when a file's content really changed.
const seen = new Map();
function contentChanged(full) {
  let text;
  try {
    text = fs.readFileSync(full, 'utf8');
  } catch (e) {
    text = null; // deleted
  }
  const changed = seen.has(full) && seen.get(full) !== text;
  seen.set(full, text);
  return changed;
}

let pending = null;
function watch(dir) {
  const base = path.join(root, dir);
  for (const f of fs.readdirSync(base, { recursive: true })) contentChanged(path.join(base, String(f)));
  fs.watch(base, { recursive: true }, (event, file) => {
    if (!file || !/\.(js|html|json)$/.test(file)) return;
    if (!contentChanged(path.join(base, file))) return;
    clearTimeout(pending);
    pending = setTimeout(() => restart(`${dir}/${file} changed`), 300);
  });
}

ensureUserDir();
start();
watch('lib');
watch('nodes');
console.log(`[dev] Node-RED on http://127.0.0.1:${port} · user dir .dev/ · captures in .dev/captures/`);

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    restarting = false;
    if (child) child.kill();
    process.exit(0);
  });
}
