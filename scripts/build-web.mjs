// Copia src/ → www/ (pasta usada pelo Capacitor e pelo Electron). Sem bundler.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'www');
fs.rmSync(out, { recursive: true, force: true });
fs.cpSync(path.join(root, 'src'), out, { recursive: true, filter: (f) => !f.includes(`${path.sep}transports${path.sep}node.js`) });
console.log('www/ pronto');
