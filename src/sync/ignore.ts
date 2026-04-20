/**
 * Language-aware ignore rules + user overrides.
 *
 * Three layers, resolved later-wins:
 *   1. Built-in ignores (node_modules, .git, dist, target, .venv, ...).
 *   2. User-provided `extraIgnore`.
 *   3. User-provided `forceSync` — negated patterns that re-include
 *      things the previous two layers excluded (e.g. a patched
 *      `node_modules/pkg/`).
 *
 * Patterns use gitignore semantics:
 *   - Trailing `/` means "match directory + everything under it".
 *   - No leading `/` means "match from any depth".
 *   - Only `*` wildcards are supported (no globstar / character classes)
 *     since rsync filters use the same subset.
 */

const BUILT_IN: readonly string[] = [
  ".git/",
  "node_modules/",
  "dist/",
  "build/",
  "out/",
  ".next/",
  ".turbo/",
  ".cache/",
  ".DS_Store",
  // Python
  ".venv/",
  "venv/",
  "__pycache__/",
  "*.pyc",
  ".pytest_cache/",
  ".mypy_cache/",
  // Rust
  "target/",
  // Go
  "bin/",
  "vendor/",
  // JVM
  ".gradle/",
  // Misc
  "*.log",
  "coverage/",
  // env files — keep .env.example, drop the rest
  ".env",
  ".env.*",
  // rsync's --partial-dir staging. Resume-on-interrupt artifacts live
  // in the destination's `.opencode-partial/`; we must never sync them
  // between host and sandbox or a half-written file in one would end
  // up clobbering the real file in the other on the next tick.
  ".opencode-partial/",
];

// Always-keep patterns: these re-include a few well-known files that the
// broad `.env.*` exclude above would catch. They run before user forceSync.
const BUILT_IN_KEEP: readonly string[] = [".env.example"];

export interface IgnoreConfig {
  extraIgnore: string[];
  forceSync: string[];
}

export interface IgnoreRules {
  /** Decide whether a relative POSIX path should be included. */
  shouldInclude(path: string): boolean;
  /**
   * Emit the rules as an rsync filter file body. Order matters: negated
   * (force-sync) rules come FIRST so that subsequent `-` ignore rules
   * don't re-exclude them.
   */
  toRsyncFilter(): string;
}

/** Build rule objects we can evaluate in precedence order. */
export function buildFilterRules(cfg: IgnoreConfig): IgnoreRules {
  // Precedence (later wins, so we walk the list in reverse when matching):
  //   1. built-in ignores      (exclude)
  //   2. extraIgnore           (exclude)
  //   3. built-in keep         (include)
  //   4. forceSync             (include)
  const rules: Array<{ pattern: string; include: boolean; regex: RegExp }> = [];

  for (const p of BUILT_IN) rules.push(makeRule(p, false));
  for (const p of cfg.extraIgnore) rules.push(makeRule(p, false));
  for (const p of BUILT_IN_KEEP) rules.push(makeRule(p, true));
  for (const p of cfg.forceSync) rules.push(makeRule(p, true));

  return {
    shouldInclude(path: string): boolean {
      const norm = path.replace(/^\.?\/+/, "");
      let verdict = true;
      for (const r of rules) {
        if (r.regex.test(norm)) verdict = r.include;
      }
      return verdict;
    },
    toRsyncFilter(): string {
      // Emit include rules first (reversed so forceSync wins over built-in keep).
      const includes = rules.filter((r) => r.include).map((r) => `+ ${r.pattern}`);
      const excludes = rules.filter((r) => !r.include).map((r) => `- ${r.pattern}`);
      return [...includes, ...excludes, ""].join("\n");
    },
  };
}

function makeRule(
  pattern: string,
  include: boolean,
): { pattern: string; include: boolean; regex: RegExp } {
  // Drop leading `./` if any.
  const raw = pattern.replace(/^\.?\/+/, "");
  const anchored = raw.endsWith("/") ? raw : raw;
  const dirMatch = anchored.endsWith("/");

  // Convert gitignore-ish pattern → regex. Supports `*` but not `**`.
  let re = anchored.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  re = re.replace(/\*/g, "[^/]*");

  let source: string;
  if (dirMatch) {
    // `foo/` matches foo itself or anything under foo at any depth.
    source = `(^|/)${re.replace(/\/$/, "")}(/|$)`;
  } else {
    // File name or path pattern — allow any path prefix.
    source = `(^|/)${re}$`;
  }
  return { pattern, include, regex: new RegExp(source) };
}

/** Convenience: boolean shortcut used in unit tests. */
export function shouldInclude(path: string, rules: IgnoreRules): boolean {
  return rules.shouldInclude(path);
}
