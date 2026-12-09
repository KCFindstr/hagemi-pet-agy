// Where her files live, shared by the sidecar and the desktop setup script so both agree.
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export function hagemiPaths(env = process.env, home = homedir()) {
  const geminiDir = env.ANTIGRAVITY_GEMINI_DIR || join(home, '.gemini');
  const appDataDir = resolve(geminiDir, env.ANTIGRAVITY_APP_DATA_DIR || 'antigravity');
  const dataDir = env.ANTIGRAVITY_EXECUTABLE_DATA_DIR || join(appDataDir, 'sidecar_data', 'hagemi-pet-agy', 'pet', 'data');
  // Electron is big and not part of the plugin: it lives with her data, outside the Git checkout,
  // so updates stay a clean fast-forward and uninstalling the plugin never trips over it.
  return { geminiDir, appDataDir, dataDir, desktopRuntimeDir: join(dataDir, 'desktop-runtime') };
}
