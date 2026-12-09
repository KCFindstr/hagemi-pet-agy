#!/usr/bin/env node
// Downloads the Electron runtime for Hagemi's floating desktop window, the same way the
// "Set up floating pet" button in her settings does. Usage:
//   node scripts/setup-desktop.mjs [--dir <runtime folder>] [--mirror <Electron mirror URL>]
// The runtime goes next to her settings, outside the plugin folder, and is about 110 MB.
import { installElectron, electronVersion } from '../sidecars/pet/lib/electron-setup.mjs';
import { hagemiPaths } from '../sidecars/pet/lib/paths.mjs';

const args = process.argv.slice(2);
const option = name => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; };
const runtimeDir = option('--dir') || hagemiPaths().desktopRuntimeDir;
const mirror = option('--mirror') || process.env.ELECTRON_MIRROR;

console.log(`Setting up Electron ${electronVersion()} for Hagemi in ${runtimeDir}`);
let lastPercent = -1;
try {
  const executable = await installElectron({
    runtimeDir, mirror, log: message => console.log(message),
    onProgress({ phase, received, total }) {
      if (phase === 'download' && total) {
        const percent = Math.floor((received / total) * 100);
        if (percent !== lastPercent && percent % 5 === 0) { lastPercent = percent; console.log(`  downloading… ${percent}%`); }
      } else if (phase === 'verify') console.log('  checking the download…');
      else if (phase === 'unpack') console.log('  unpacking…');
    },
  });
  console.log(`Ready: ${executable}`);
  console.log('Hagemi hops onto your desktop within a few seconds. Turn it off any time in her settings.');
} catch (error) {
  console.error(`Setup failed: ${error.message}`);
  console.error('Check your connection and try again. Behind the Great Firewall, add: --mirror https://npmmirror.com/mirrors/electron/');
  process.exitCode = 1;
}
