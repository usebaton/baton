/**
 * What a credential looks like.
 *
 * Two layers, because neither works alone. The named detectors catch anything with a
 * recognisable prefix — and miss every secret that has no shape at all, which is most of
 * them. The entropy pass catches those, but only in a value position under a key that
 * says the value is a secret, because high-entropy strings are otherwise routine in a
 * coding session and redacting a commit SHA makes the handoff actively wrong.
 *
 * The two highest-value detectors are the last ones people think of: `env-assignment` and
 * `json-secret-field`. They are the only rules that catch `cat .env` or reading an
 * auth.json, which no token-shaped regex can see.
 */

export interface Where {
  /** The event kind the text came from. */
  kind: string;
  field: 'text' | 'input' | 'output' | 'git' | 'diff';
  toolName?: string | undefined;
}

export interface Detector {
  name: string;
  /** Shown in the replacement, so the next agent knows what kind of thing is missing. */
  kind: string;
  re: RegExp;
  /**
   * Capture group holding the secret. 0 means the whole match; -1 means the first of
   * groups 2-4 that matched, for a value that may be double-quoted, single-quoted or bare.
   */
  group?: number;
  /** Skip this detector for some positions. */
  skip?: (w: Where) => boolean;
  /**
   * Throw a match away after the fact, for conditions a regex cannot express.
   *
   * The key-gated rules need this twice over: whether the key really names a secret, and
   * whether the value is one of the shapes that is never a secret whatever the key says.
   */
  reject?: (m: RegExpExecArray, secret: string) => boolean;
}

/**
 * Tool calls whose input must never be touched by the field detectors.
 *
 * A todo list is parsed as JSON by whatever renders it. One false positive inside it
 * does not degrade a section — it makes the parse fail, and a failed parse is swallowed,
 * so the entire open-tasks list silently disappears from the handoff.
 */
const STRUCTURED = new Set(['TodoWrite', 'update_plan', 'ExitPlanMode']);
const skipStructured = (w: Where) => w.toolName !== undefined && STRUCTURED.has(w.toolName);

/** Key names whose value is a secret by declaration. */
const SECRET_KEY =
  'pass(?:word|wd)?|secret|token|api[_-]?key|apikey|auth|credential|private[_-]?key|access[_-]?key|client[_-]?secret|bearer|session[_-]?key|encryption[_-]?key|signing[_-]?key';

/** The words that, standing alone in a key, mean the value is a secret. */
const SECRET_WORDS = new Set([
  'pass',
  'passwd',
  'password',
  'secret',
  'secrets',
  'token',
  'tokens',
  'key',
  'keys',
  'apikey',
  'auth',
  'credential',
  'credentials',
  'creds',
  'bearer',
  'privatekey',
  'accesskey',
  'clientsecret',
]);

/**
 * Whether a key name declares its value a secret, judged word by word.
 *
 * Substring matching is what makes this rule unusable. `resolveArtifactAuthoritySnapshot`
 * contains "auth", so a substring rule reads `const resolveArtifactAuthoritySnapshot =
 * async () => {}` as a secret assignment and redacts the word `async`. The same goes for
 * `keyboardShortcut`, `passthrough` and `monkeypatch`. Splitting on separators and
 * camelCase humps first means the key has to actually *say* password, not merely contain
 * five of its letters.
 */
export function keySaysSecret(key: string): boolean {
  const words = key
    .split(/[_\-.\s]+|(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/)
    .map((w) => w.toLowerCase())
    .filter(Boolean);
  return words.some((w) => SECRET_WORDS.has(w));
}

/**
 * Value shapes that are never a secret, whatever the key is called.
 *
 * Separate from `looksBenign` and narrower: this list is consulted when a key has already
 * declared the value secret, so the only things it may excuse are shapes that cannot be a
 * credential at all. In particular it does NOT excuse "one long alphanumeric word" —
 * `Sup3rS3cretPw99` is exactly that shape, and so is every password anyone has ever
 * chosen. A config value that happens to be a class name is better redacted (and listed
 * in `allow` if it matters) than a password quietly kept.
 */
export function benignValue(secret: string): boolean {
  const t = secret.trim();
  if (t.length === 0) return true;
  if (/^[/~.]/.test(t) || /^[A-Za-z]:[\\/]/.test(t)) return true; // a path
  if (/^\d+$/.test(t)) return true; // a count or a timestamp
  if (/^v?\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(t)) return true; // semver
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(t)) return true; // uuid
  if (/^sha(?:1|256|384|512)[-:][A-Za-z0-9+/=_-]+$/i.test(t)) return true; // digest
  if (/^[0-9a-f]{7,40}$/i.test(t)) return true; // git object id
  if (/^(?:true|false|null|undefined|none)$/i.test(t)) return true;
  return false;
}

const keyGated = (m: RegExpExecArray, secret: string) => !keySaysSecret(m[1] ?? '') || benignValue(secret);

/**
 * No leading `\b` on any of these, and that is load-bearing.
 *
 * A tool input in a session file is JSON-encoded, so a newline inside it is the two
 * literal characters `\` and `n`. A JWT written after a heredoc marker therefore arrives
 * as `<<'EOF'\neyJhbGci…`, the character before `eyJ` is the letter `n`, and `\beyJ`
 * does not match — so the detector goes quiet on a 332-character live token. Measured in
 * a real session; the same break applies to every prefix below, `uri-password` included.
 *
 * Losing the boundary costs nothing worth keeping: these prefixes are distinctive, and
 * matching `xnpm_…` as well as `npm_…` over-triggers on nothing that exists.
 */
export const DETECTORS: readonly Detector[] = [
  {
    // Keeps the scheme, host, path and username — all of which the next agent needs —
    // and removes only the password.
    name: 'uri-password',
    kind: 'uri-password',
    re: /([a-z][a-z0-9+.-]*):\/\/([^\s:/@]+):([^\s/@]+)@/gi,
    group: 3,
  },
  { name: 'github-pat', kind: 'github-token', re: /gh[pousr]_[A-Za-z0-9]{20,}\b/g },
  { name: 'github-pat-fine', kind: 'github-token', re: /github_pat_[A-Za-z0-9_]{30,}\b/g },
  { name: 'google-oauth', kind: 'google-token', re: /ya29\.[A-Za-z0-9_-]{20,}/g },
  { name: 'google-refresh', kind: 'google-token', re: /1\/\/0[A-Za-z0-9_-]{20,}/g },
  {
    // Three dot-separated base64url segments. Requiring all three matters: a bare `eyJ…`
    // is just base64 JSON and appears in plenty of harmless output.
    name: 'jwt',
    kind: 'jwt',
    re: /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  },
  { name: 'aws-key-id', kind: 'aws-key', re: /(?:AKIA|ASIA|ABIA|ACCA)[A-Z0-9]{16}\b/g },
  {
    // Gated on the key name on purpose: a bare 40-character base64-ish run also describes
    // a git SHA, a content digest and half the identifiers in a build log.
    name: 'aws-secret',
    kind: 'aws-secret',
    re: /aws_secret_access_key\s*[=:]\s*["']?([A-Za-z0-9/+=]{40})["']?/gi,
    group: 1,
  },
  { name: 'slack-token', kind: 'slack-token', re: /xox[baprs]-[A-Za-z0-9-]{10,}/g },
  { name: 'anthropic-key', kind: 'api-key', re: /sk-ant-[A-Za-z0-9_-]{20,}/g },
  { name: 'openai-key', kind: 'api-key', re: /sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}/g },
  { name: 'stripe-key', kind: 'api-key', re: /(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g },
  { name: 'gitlab-pat', kind: 'api-key', re: /glpat-[A-Za-z0-9_-]{16,}/g },
  { name: 'npm-token', kind: 'api-key', re: /npm_[A-Za-z0-9]{30,}\b/g },
  { name: 'google-client-secret', kind: 'api-key', re: /GOCSPX-[A-Za-z0-9_-]{20,}/g },
  {
    name: 'auth-header',
    kind: 'auth-header',
    re: /(authorization)\s*:\s*(?:bearer|token|basic)\s+([A-Za-z0-9._~+/=-]{12,})/gi,
    group: 2,
  },
  {
    name: 'api-key-header',
    kind: 'auth-header',
    re: /(x-api-key|x-auth-token|api-key)\s*:\s*["']?([A-Za-z0-9._~+/=-]{12,})["']?/gi,
    group: 2,
  },
  {
    /**
     * `KEY=value` where the key says secret.
     *
     * The leading boundary class includes `+` and `-` because the likeliest place this
     * fires is a diff line, where every line carries one. Requiring a word boundary there
     * missed `+DB_PASSWORD=…` entirely — the single most likely way a live credential
     * reaches a handoff.
     */
    name: 'env-assignment',
    kind: 'env-value',
    // `=` and `:` alike. The asymmetry was an accident dressed up as a boundary: a
    // password written `secret: 'Sup3rS3cretPw99'` fell through both layers, because this
    // rule wanted an `=` and the entropy pass measured that value at 3.37 — under its
    // 3.8 floor. The key says secret either way.
    re: /(?:^|[\s+\-,;({[])([A-Za-z_][A-Za-z0-9_.-]{0,60})\s*[=:]\s*(?:"([^"\n]{4,})"|'([^'\n]{4,})'|([^\s"'`;&|]{4,}))/gm,
    group: -1,
    skip: skipStructured,
    reject: keyGated,
  },
  {
    name: 'json-secret-field',
    kind: 'json-value',
    re: /"([A-Za-z_][A-Za-z0-9_.-]{0,60})"\s*:\s*"([^"\n]{4,})"/g,
    group: 2,
    skip: skipStructured,
    reject: keyGated,
  },
  {
    name: 'private-key-block',
    kind: 'private-key',
    re: /-----BEGIN [A-Z ]*PRIVATE KEY-----\r?\n([\s\S]*?)-----END [A-Z ]*PRIVATE KEY-----/g,
    group: 1,
  },
];

/** Shannon entropy in bits per character. */
export function shannon(s: string): number {
  if (s.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const n of counts.values()) {
    const p = n / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

/**
 * Strings that are high-entropy and routine.
 *
 * Every one of these was observed in a real session. Redacting one is not a harmless
 * over-trigger: a redacted commit SHA or content digest makes the handoff say something
 * false, and the next agent acts on it.
 */
export function looksBenign(s: string): boolean {
  const t = s.trim();
  if (t.length === 0) return true;
  if (/^[0-9a-f]{7,40}$/i.test(t)) return true; // git object id
  if (/^sha(?:1|256|384|512)[-:][A-Za-z0-9+/=_-]+$/i.test(t)) return true; // digest or SRI
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(t)) return true; // uuid
  if (/^v?\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(t)) return true; // semver
  if (/^[/~.]/.test(t) || /^[A-Za-z]:[\\/]/.test(t)) return true; // path
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(t)) return true; // one identifier, however long
  if (/^\d+$/.test(t)) return true; // a number, including a ms timestamp
  if (/^data:[a-z]+\/[a-z0-9.+-]+;base64,/i.test(t)) return true; // inline asset
  if (/^[0-9a-f]{24}$/i.test(t)) return true; // mongo object id
  if (/^@[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+@/.test(t)) return true; // scoped package at version
  return false;
}

export const ENTROPY_MIN = 3.8;

/**
 * Length floor for the entropy pass.
 *
 * Twelve, not twenty-four. A real production database password measured in a live
 * session is sixteen characters, and at twenty-four it was missed entirely even though
 * it sat under a key literally called `secret`.
 *
 * The floor can be this low because the pass is already gated on the key saying secret.
 * Below twelve the false-positive rate on short values climbs steeply — `password: on`
 * and its friends — without catching anything a named detector does not.
 */
export const ENTROPY_LEN = 12;

/**
 * The entropy pass: a value in a key-value position, where the key says secret.
 *
 * Group 1 is the key and group 2 the value, so the same word-by-word test the named
 * detectors use applies here too — without it `signing_key_rotation_handler: <long name>`
 * and every other identifier containing five letters of "key" lands in the entropy test.
 *
 * The floor is interpolated from `ENTROPY_LEN` rather than written into the pattern. It
 * was written in once, and lowering the constant then changed nothing: the regex kept
 * its own `{24,}` and the pass went on missing exactly what the new floor was for.
 */
export const VALUE_POSITION = new RegExp(
  `(?:^|[\\s+\\-,;({["'])([A-Za-z_][A-Za-z0-9_.-]{0,60})\\s*["']?\\s*[=:]\\s*["']?([^\\s"'\`,;&|)}\\]]{${ENTROPY_LEN},})`,
  'gm',
);

/** SECRET_KEY stays in use for the doc: it is the vocabulary the word list above encodes. */
export const SECRET_KEY_PATTERN = SECRET_KEY;
