#!/usr/bin/env node
// Builds OpenWhip.app for Apple Silicon.
//
//   node scripts/build-mac.js            → dist/OpenWhip-<version>-arm64.dmg (+ .zip)
//   node scripts/build-mac.js --install  → builds the .app and copies it to /Applications
//
// Packaging happens in a temp folder: when the project lives in an iCloud-synced folder
// (e.g. ~/Documents), macOS tags .app bundles there with Finder/File Provider attributes
// and codesign refuses to sign them.
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const builder = require('electron-builder');

const root = path.resolve(__dirname, '..');
const pkg = require(path.join(root, 'package.json'));
const install = process.argv.includes('--install');

async function main() {
  require('./stage-app.js');

  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openwhip-build-'));
  const config = {
    ...pkg.build,
    directories: { ...pkg.build.directories, output: outDir },
  };

  await builder.build({
    projectDir: root,
    targets: builder.Platform.MAC.createTarget(install ? ['dir'] : ['dmg', 'zip'], builder.Arch.arm64),
    config,
  });

  if (install) {
    const app = path.join(outDir, 'mac-arm64', `${pkg.build.productName}.app`);
    const dest = path.join('/Applications', `${pkg.build.productName}.app`);
    fs.rmSync(dest, { recursive: true, force: true });
    execFileSync('ditto', [app, dest]);
    console.log(`\nInstalled ${dest}`);
  } else {
    const dist = path.join(root, 'dist');
    fs.mkdirSync(dist, { recursive: true });
    for (const f of fs.readdirSync(outDir)) {
      if (/\.(dmg|zip)$/.test(f)) {
        fs.copyFileSync(path.join(outDir, f), path.join(dist, f));
        console.log(`Wrote dist/${f}`);
      }
    }
  }
  fs.rmSync(outDir, { recursive: true, force: true });
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
