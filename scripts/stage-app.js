#!/usr/bin/env node
// Copies the runtime files into out/app with a trimmed package.json for electron-builder.
//
// The root package.json must keep "electron" in "dependencies" because the `openwhip`
// CLI (npm install -g) launches it, but electron-builder refuses to package an app that
// does. electron-builder's two-package.json layout (build.directories.app) solves that:
// it packages out/app while reading the build config from the root package.json.
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const stage = path.join(root, 'out', 'app');
const pkg = require(path.join(root, 'package.json'));

const FILES = ['main.js', 'preload.js', 'overlay.html', 'scoreboard.html', 'assets', 'fonts', 'sounds', 'icon'];

fs.rmSync(stage, { recursive: true, force: true });
fs.mkdirSync(stage, { recursive: true });
for (const f of FILES) {
  fs.cpSync(path.join(root, f), path.join(stage, f), { recursive: true });
}

fs.writeFileSync(
  path.join(stage, 'package.json'),
  JSON.stringify(
    {
      // Keep the npm name: main.js stores stats under ~/Library/Application Support/<name>,
      // the same place `openwhip --stats` reads.
      name: pkg.name,
      productName: pkg.build.productName,
      version: pkg.version,
      description: pkg.description,
      author: pkg.author || 'OpenWhip',
      license: pkg.license,
      main: pkg.main,
      // koffi is only used on Windows; the macOS build needs no runtime dependencies.
      dependencies: {},
    },
    null,
    2
  ) + '\n'
);

console.log(`Staged app in ${path.relative(root, stage)}`);
