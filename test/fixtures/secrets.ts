/**
 * Secrets every detector must catch, and high-entropy strings it must leave alone.
 *
 * EVERY VALUE BELOW IS SYNTHETIC — sequential or obviously-placeholder text wearing a real
 * credential's prefix and length, so a detector behaves on it exactly as it would on a
 * live one. The *shapes* are taken from what really flows through a coding session: a
 * production database URI, a token pasted into chat, an OAuth token read back out of an
 * auth.json, a printed .env, a diff that touches one.
 *
 * Keep it that way, and not as a matter of tidiness. A fixture is committed, so a real
 * value put here is published — and the sink test greps for every string in this file
 * across a whole directory tree, which means a real one would also be searched for, and
 * found, in files it had no business being in. There is no situation in which a live
 * credential belongs in this file.
 */
export interface Case {
  name: string;
  /** The detector expected to claim it. */
  detector: string;
  /** How it appears in a transcript. */
  text: string;
  /** The substring that must be gone afterwards. */
  secret: string;
  /** Substrings that must survive: a redaction still has to be useful to the next agent. */
  keeps?: string[];
}

export const SECRETS: readonly Case[] = [
  {
    name: 'mongodb uri with inline password',
    detector: 'uri-password',
    text: 'DATABASE_URL=mongodb+srv://appuser:exampleOnlyPw123@cluster0.example.mongodb.net/example-db',
    secret: 'exampleOnlyPw123',
    keeps: ['mongodb+srv://', 'appuser', 'cluster0.example.mongodb.net', '/example-db'],
  },
  {
    name: 'postgres uri with password',
    detector: 'uri-password',
    text: 'psql postgres://app:s3cret-pw-9876@db.internal:5432/orders',
    secret: 's3cret-pw-9876',
    keeps: ['db.internal:5432', '/orders'],
  },
  {
    name: 'github classic pat',
    detector: 'github-pat',
    text: 'use ghp_0123456789abcdefghijklmnopqrstuvwx for the api',
    secret: 'ghp_0123456789abcdefghijklmnopqrstuvwx',
    keeps: ['for the api'],
  },
  {
    name: 'github oauth token in a config dump',
    detector: 'github-pat',
    text: '"accessToken": "gho_0123456789abcdefghijklmnopqrstuvwx"',
    secret: 'gho_0123456789abcdefghijklmnopqrstuvwx',
  },
  {
    name: 'github fine-grained pat',
    detector: 'github-pat-fine',
    text: 'token: github_pat_11ABCDEFG0abcdefghijkl_MNOPQRSTUVWXYZ0123456789abcdefghij',
    secret: 'github_pat_11ABCDEFG0abcdefghijkl_MNOPQRSTUVWXYZ0123456789abcdefghij',
  },
  {
    name: 'google oauth access token',
    detector: 'google-oauth',
    text: 'Bearer ya29.a0EXAMPLE-0123456789abcdefghijklmnopqrstuvwxyz-not-real',
    secret: 'ya29.a0EXAMPLE-0123456789abcdefghijklmnopqrstuvwxyz-not-real',
  },
  {
    name: 'google refresh token',
    detector: 'google-refresh',
    text: 'refresh_token=1//0gL9xKqW-abcdefghijklmnopqrstuvwxyz0123',
    secret: '1//0gL9xKqW-abcdefghijklmnopqrstuvwxyz0123',
  },
  {
    name: 'jwt',
    detector: 'jwt',
    text: 'id_token eyJhbGciOiJSUzI1NiIsImtpZCI6Ijk0M2EzYTVkN2Q5MTk2.eyJpc3MiOiJodHRwczovL2FjY291bnRz.OoWa1iJGLz3_DS6o3nL5xiAaGnfPcJWmwTFUlP94GDO',
    secret:
      'eyJhbGciOiJSUzI1NiIsImtpZCI6Ijk0M2EzYTVkN2Q5MTk2.eyJpc3MiOiJodHRwczovL2FjY291bnRz.OoWa1iJGLz3_DS6o3nL5xiAaGnfPcJWmwTFUlP94GDO',
  },
  {
    name: 'aws access key id',
    detector: 'aws-key-id',
    text: 'aws_access_key_id = AKIAIOSFODNN7EXAMPLE',
    secret: 'AKIAIOSFODNN7EXAMPLE',
  },
  {
    name: 'aws secret access key',
    detector: 'aws-secret',
    text: 'aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    secret: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    keeps: ['aws_secret_access_key'],
  },
  {
    name: 'slack bot token',
    detector: 'slack-token',
    text: 'SLACK_BOT_TOKEN set to xoxb-2444556677-2444556678-AbCdEfGhIjKlMnOpQrStUvWx',
    secret: 'xoxb-2444556677-2444556678-AbCdEfGhIjKlMnOpQrStUvWx',
  },
  {
    name: 'anthropic api key',
    detector: 'anthropic-key',
    text: 'ANTHROPIC_API_KEY=sk-ant-api03-AbCdEf0123456789_ghIjKlMnOpQrStUvWxYz',
    secret: 'sk-ant-api03-AbCdEf0123456789_ghIjKlMnOpQrStUvWxYz',
  },
  {
    name: 'openai project key',
    detector: 'openai-key',
    text: 'export OPENAI_KEY=sk-proj-AbCdEf0123456789GhIjKlMnOpQrStUv',
    secret: 'sk-proj-AbCdEf0123456789GhIjKlMnOpQrStUv',
  },
  {
    name: 'stripe live key',
    detector: 'stripe-key',
    text: 'charge with sk_live_51AbCdEf0123456789GhIjKl',
    secret: 'sk_live_51AbCdEf0123456789GhIjKl',
  },
  {
    name: 'gitlab pat',
    detector: 'gitlab-pat',
    text: 'glpat-AbCdEf0123456789GhIj is the token',
    secret: 'glpat-AbCdEf0123456789GhIj',
  },
  {
    name: 'npm token',
    detector: 'npm-token',
    text: '//registry.npmjs.org/:_authToken=npm_AbCdEf0123456789GhIjKlMnOpQrStUvWxYz',
    secret: 'npm_AbCdEf0123456789GhIjKlMnOpQrStUvWxYz',
  },
  {
    name: 'google client secret',
    detector: 'google-client-secret',
    text: '{"client_id":"123.apps.googleusercontent.com","client_secret":"GOCSPX-aBcDeFgHiJkLmNoPqRsTuVw"}',
    secret: 'GOCSPX-aBcDeFgHiJkLmNoPqRsTuVw',
    keeps: ['123.apps.googleusercontent.com'],
  },
  {
    name: 'authorization bearer header',
    detector: 'auth-header',
    text: 'curl -H "Authorization: Bearer abcDEF123456ghiJKL789mno" https://api.example.com/v1/me',
    secret: 'abcDEF123456ghiJKL789mno',
    keeps: ['Authorization', 'api.example.com'],
  },
  {
    name: 'x-api-key header',
    detector: 'api-key-header',
    text: '-H "X-Api-Key: 9f8e7d6c5b4a39281706afbecd5544332211"',
    secret: '9f8e7d6c5b4a39281706afbecd5544332211',
    keeps: ['X-Api-Key'],
  },
  {
    name: 'env assignment, unquoted',
    detector: 'env-assignment',
    text: 'JWT_SECRET=p9Xq2LmNvTbY7wZr4KsH',
    secret: 'p9Xq2LmNvTbY7wZr4KsH',
    keeps: ['JWT_SECRET'],
  },
  {
    name: 'env assignment, double quoted and exported',
    detector: 'env-assignment',
    text: 'export CHAT_TENANT_PASSWORD="hunter2-but-longer"',
    secret: 'hunter2-but-longer',
    keeps: ['CHAT_TENANT_PASSWORD'],
  },
  {
    name: 'env assignment, single quoted',
    detector: 'env-assignment',
    text: "DEPLOY_CREDENTIALS='abc123def456ghi789'",
    secret: 'abc123def456ghi789',
    keeps: ['DEPLOY_CREDENTIALS'],
  },
  {
    // A diff line. Every line of a diff carries a +/- prefix, and this is the likeliest
    // route by which a live .env value reaches a handoff.
    name: 'env assignment on an added diff line',
    detector: 'env-assignment',
    text: '+DB_PASSWORD=Sup3rS3cretPw99',
    secret: 'Sup3rS3cretPw99',
    keeps: ['DB_PASSWORD'],
  },
  {
    name: 'env assignment on a removed diff line',
    detector: 'env-assignment',
    text: '-API_TOKEN=old-value-9876',
    secret: 'old-value-9876',
  },
  {
    /**
     * The shape that was missed in a live session: a 16-character password under a key
     * called `secret`, with a colon rather than an `=`. Too short for the old
     * 24-character entropy floor, and excused by the identifier heuristic on top of that.
     */
    name: 'short dense password under a secret key, colon form',
    detector: 'env-assignment',
    text: "    secret: 'Kq7vMnB2xRtW9zPd',",
    secret: 'Kq7vMnB2xRtW9zPd',
    keeps: ['secret'],
  },
  {
    name: 'json password field',
    detector: 'json-secret-field',
    text: '{"host":"db.internal","password":"tr0ub4dor&3xyz"}',
    secret: 'tr0ub4dor&3xyz',
    keeps: ['db.internal'],
  },
  {
    /**
     * A JWT immediately after a heredoc marker, where the newline is the two literal
     * characters a JSON-encoded tool input stores it as.
     *
     * Measured in a live session: a 332-character id_token sat in events.jsonl untouched,
     * because the character before `eyJ` was the letter `n` of `\n` and the detector
     * began with a word boundary. Every prefix detector had the same break.
     */
    name: 'jwt right after a literal backslash-n',
    detector: 'jwt',
    text: "cat > /tmp/x <<'EOF'\\neyJhbGciOiJSUzI1NiIsImtpZCI6Ijk0M2EzYTVkN2Q5MTk2.eyJpc3MiOiJodHRwczovL2FjY291bnRz.OoWa1iJGLz3_DS6o3nL5xiAaGnfPcJWmwTFUlP94GDO\\nEOF",
    secret:
      'eyJhbGciOiJSUzI1NiIsImtpZCI6Ijk0M2EzYTVkN2Q5MTk2.eyJpc3MiOiJodHRwczovL2FjY291bnRz.OoWa1iJGLz3_DS6o3nL5xiAaGnfPcJWmwTFUlP94GDO',
    keeps: ['EOF'],
  },
  {
    name: 'uri password right after a literal backslash-n',
    detector: 'uri-password',
    text: "sh <<'EOF'\\nmongodb+srv://u:exampleOnlyPw456@h.example.net/db\\nEOF",
    secret: 'exampleOnlyPw456',
    keeps: ['h.example.net'],
  },
  {
    name: 'github token right after a literal backslash-n',
    detector: 'github-pat',
    text: 'echo <<EOF\\nghp_abcdefghij0123456789klmnopqrstuvwx\\nEOF',
    secret: 'ghp_abcdefghij0123456789klmnopqrstuvwx',
  },
  {
    name: 'rsa private key block',
    detector: 'private-key-block',
    text: 'key:\n-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAy8Dbv8pSYNTHETIC\nQ3Rr1hU0\n-----END RSA PRIVATE KEY-----\ndone',
    secret: 'MIIEowIBAAKCAQEAy8Dbv8pSYNTHETIC',
    keeps: ['done'],
  },
];

/**
 * High-entropy strings that are routine in a coding session.
 *
 * Redacting one of these is not a harmless over-trigger. A redacted commit SHA or content
 * digest makes the handoff state something false, and the next agent acts on it.
 */
export const BENIGN: readonly { name: string; text: string }[] = [
  { name: 'git commit sha', text: 'fixed in e8830f5a1b2c3d4e5f60718293a4b5c6d7e8f901 on main' },
  { name: 'short git sha', text: 'HEAD is at b107e6c now' },
  { name: 'sha256 digest', text: 'digest: sha256:3b1f8c2a9d4e5f60718293a4b5c6d7e8f9012345678901234567890abcdef12' },
  {
    name: 'subresource integrity',
    text: 'integrity="sha384-oqVuAfXRKap7fdgcCY5uykM6+R9GqQ8K/uxy9rx7HNQlGYl1kPzQho1wx4JwY8wC"',
  },
  { name: 'uuid', text: 'session a1ddb644-ed56-4ac8-bc87-2d2db452936d resumed' },
  { name: 'npm package version', text: 'installed @acme/ui-kit@1.2.3-beta.4' },
  { name: 'single-segment base64 json', text: 'payload eyJhbGciOiJSUzI1NiJ9 only' },
  { name: 'absolute path', text: 'wrote /Users/me/.baton/runs/abc/events.jsonl' },
  { name: 'mongo object id', text: 'namespaceId 6a18f4be0d01322094cbe7a1' },
  { name: 'a long identifier', text: 'const resolveArtifactAuthoritySnapshot = async () => {}' },
  { name: 'base64 image prefix', text: 'picture: data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD' },
  { name: 'docker image tag', text: 'image: 1234567890.dkr.ecr.us-east-1.amazonaws.com/example-app:latest' },
  { name: 'a plain sentence with an equals sign', text: 'the cost = the sum of the parts' },

  // These sit in a value position under a secret-sounding key, so the entropy pass does
  // look at them. They are exactly what looksBenign() is for; without it each one gets
  // redacted and the handoff becomes wrong rather than merely incomplete.
  { name: 'key whose value is a commit sha', text: 'cache_key: e8830f5a1b2c3d4e5f60718293a4b5c6d7e8f901' },
  {
    name: 'key whose value is a digest',
    text: 'image_key=sha256:3b1f8c2a9d4e5f60718293a4b5c6d7e8f9012345678901234567890abcdef12',
  },
  { name: 'key whose value is a uuid', text: 'auth_session_id: a1ddb644-ed56-4ac8-bc87-2d2db452936d' },
  { name: 'key whose value is a path', text: 'credentials_file = /Users/me/.config/gcloud/application_default.json' },
  { name: 'key whose value is a version', text: 'signature_format_version: v12.4.1-rc.2+build.7' },
  { name: 'key whose value is a digit run', text: 'token_expires_in_seconds = 1795058017000' },
];

/**
 * Values shape-identical to a real credential that are not one.
 *
 * No pattern can tell these apart — `postgres://postgres:postgres@localhost` has exactly
 * the form of a production URI — so they are the `allow` list's job. Kept here so the
 * suite states that boundary instead of leaving it to be rediscovered.
 */
export const ALLOW_WORTHY: readonly { name: string; text: string; allow: string }[] = [
  { name: 'local dev postgres', text: 'postgres://postgres:postgres@localhost:5432/dev', allow: '^postgres$' },
  { name: 'docker compose test password', text: 'MONGO_INITDB_ROOT_PASSWORD=example', allow: '^example$' },
  {
    /**
     * A class name in a config value, under a key that says secret.
     *
     * This used to be in BENIGN, excused by the "one long alphanumeric word" rule. That
     * rule was removed from the entropy pass because a real 16-character production
     * password has exactly this shape and was kept by it. Redacting a class name
     * degrades a handoff and is one `allow` entry away from fixed; keeping a password is
     * a breach with no way back.
     */
    name: 'a class name under a key that says secret',
    text: 'secret_manager: GoogleSecretManagerServiceClient',
    allow: '^GoogleSecretManagerServiceClient$',
  },
];
