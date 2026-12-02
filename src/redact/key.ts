import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createOnce, mkdirPrivate } from '../store/paths.js';

const NAME = 'redaction.key';

/**
 * The run's own HMAC key, created once and never rotated.
 *
 * It exists so a redaction tag is stable inside a run and useless outside it. Stable
 * matters: when the same credential appears in a request and again in a log line, the
 * next agent needs to see that they are the same value, which a per-occurrence random
 * tag destroys. Useless-outside matters because the tags are written into files that go
 * to another vendor, and a tag derived from a global salt would let anyone holding both
 * the salt and a guess confirm the guess.
 */
export async function runKey(dir: string, root: string): Promise<Buffer> {
  await mkdirPrivate(dir, root);
  const file = path.join(dir, NAME);
  const fresh = randomBytes(32).toString('hex');
  // createOnce rather than open(…,'wx'): with 'wx' the winner holds a zero-length file
  // while it writes, and a loser reading immediately gets '' — which silently becomes a
  // shared empty key, and then tags collide across runs.
  await createOnce(file, fresh);
  const raw = await fs.readFile(file, 'utf8');
  return Buffer.from(raw.trim(), 'hex');
}
