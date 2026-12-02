import { readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { batonHome } from '../store/paths.js';

export const Policy = z.object({
  enabled: z.boolean().default(true),
  /**
   * Where the entropy pass runs. `tools` is the default: tool inputs and outputs are
   * where a printed .env or a read credentials file shows up, while prose you typed is
   * full of long high-entropy strings that are not secrets — pasted stack traces, base64
   * images, minified output — and redacting those makes the handoff wrong.
   */
  entropy: z.enum(['off', 'tools', 'all']).default('tools'),
  /** Detector names to switch off, when one of them over-triggers on your codebase. */
  disable: z.array(z.string()).default([]),
  /**
   * Patterns matched against the text a detector claimed. A hit that matches is kept.
   *
   * This exists because some values are shape-identical to a credential and are not one:
   * `postgres://postgres:postgres@localhost` has exactly the form of a production URI. No
   * pattern can tell those apart, so it is a list, not a heuristic.
   */
  allow: z.array(z.string()).default([]),
  /** Extra patterns to redact — an internal token format baton does not know. */
  deny: z.array(z.string()).default([]),
});
export type Policy = z.infer<typeof Policy>;

export function policyFile(root = batonHome()): string {
  return path.join(root, 'redaction.json');
}

/**
 * Read the policy, or the defaults if there is no file.
 *
 * A malformed file throws rather than falling back to the defaults. Silently redacting
 * nothing because of a typo in a config file is the one failure mode that must be loud:
 * you would not find out until a credential had already been handed to another vendor.
 */
export function loadPolicy(file = policyFile()): Policy {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    return Policy.parse({});
  }
  return Policy.parse(JSON.parse(raw));
}

/** Compile what compiles, drop what does not — a bad pattern must not fail a handoff. */
export function compile(patterns: readonly string[]): RegExp[] {
  const out: RegExp[] = [];
  for (const p of patterns) {
    try {
      out.push(new RegExp(p));
    } catch {
      /* reported by badPatterns, below */
    }
  }
  return out;
}

/** The patterns in `policy` that do not compile, so `baton doctor` can name them. */
export function badPatterns(policy: Policy): string[] {
  return [...policy.allow, ...policy.deny].filter((p) => {
    try {
      new RegExp(p);
      return false;
    } catch {
      return true;
    }
  });
}
