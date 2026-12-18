import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const PROJECT_ROOT = path.resolve(HERE, '..');

export function getPaths(root = PROJECT_ROOT) {
  const dataDir = path.join(root, 'data');
  return {
    root,
    dataDir,
    config: path.join(root, 'config.json'),
    state: path.join(dataDir, 'state.json'),
    events: path.join(dataDir, 'events.jsonl'),
    lock: path.join(dataDir, '.mizhi.lock'),
  };
}
