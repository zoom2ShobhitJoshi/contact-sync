import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {vi} from 'vitest';

// Main-process modules import Electron; point them at a throwaway profile.
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'contact-sync-test-'));
vi.mock('electron', () => ({app: {getPath: () => userData}}));
