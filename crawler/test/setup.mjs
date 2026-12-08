// Uses a browser installed inside this folder when there is one.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const local = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '.browsers');
if (!process.env.PLAYWRIGHT_BROWSERS_PATH && fs.existsSync(local)) process.env.PLAYWRIGHT_BROWSERS_PATH = local;
