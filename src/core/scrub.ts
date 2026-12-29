import { realpathSync } from "node:fs";
import { resolve } from "node:path";

export interface ScrubOptions {
  root: string;
  publicRepo: boolean;
  extraRoots?: readonly string[];
}

export interface ScrubResult {
  text: string;
  relativized: number;
}

interface ScrubRule {
  category: string;
  pattern: RegExp;
}

// Fail-closed rules ordered by sensitivity. Never include matched text in refusal messages.
const SCRUB_RULES: readonly ScrubRule[] = [
  {
    category: "GitHub token",
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/,
  },
  {
    category: "AWS access key",
    pattern: /\bAKIA[0-9A-Z]{16}\b/,
  },
  {
    category: "API key or token",
    pattern:
      /\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{35}|xox[baprs]-[0-9A-Za-z-]{10,}|sk_live_[0-9A-Za-z]{20,})\b/,
  },
  {
    category: "private key block",
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  },
  {
    category: "Bearer authorization header",
    pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}(?=$|[^A-Za-z0-9._~+/=-])/,
  },
  {
    category: "embedded URL credentials",
    pattern: /https?:\/\/[^/\s:@]+:[^/\s@]+@/,
  },
  {
    category: "secret environment assignment",
    pattern: /\b[A-Z0-9_]*(?:TOKEN|SECRET|API_KEY|PASSWORD|PRIVATE_KEY)\s*=\s*["']?[^\s"']{8,}/,
  },
  {
    category: "local home path",
    pattern: /\/(?:Users|home)\/[^/\s]+/,
  },
  {
    category: "system temp path",
    pattern: /\/(?:private\/(?:var|tmp)|var\/folders)\/[^\s]+/,
  },
  {
    category: "Windows home path",
    pattern: /[A-Za-z]:\\Users\\[^\\\s]+/,
  },
  {
    category: "file URI",
    pattern: /file:\/\/[^\s]+/,
  },
  {
    category: "sensitive home dotpath",
    pattern: /~\/(?:\.ssh|\.aws|\.local\/state\/servo|\.claude|\.orca|\.config\/gh|\.netrc)\b/,
  },
  {
    category: "private network host",
    pattern: /https?:\/\/[^\s/]*\.(?:ts\.net|local)(?=$|[:/?#\s"'`)\],;>]|\.(?![A-Za-z0-9]))/i,
  },
  {
    category: "private IPv4 endpoint",
    pattern:
      /https?:\/\/(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})(?=$|[:/?#\s"'`)\],;>]|\.(?![A-Za-z0-9]))/,
  },
];

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function collectPrefixes(root: string, extraRoots?: readonly string[]): string[] {
  const candidates = [root, ...(extraRoots ?? [])];
  const prefixes = new Set<string>();

  for (const candidate of candidates) {
    if (candidate.trim().length === 0) {
      continue;
    }
    const resolved = resolve(candidate).replace(/[\\/]+$/, "");
    if (resolved.length > 0 && !/^[A-Za-z]:$/.test(resolved)) {
      prefixes.add(resolved);
    }
    try {
      const real = realpathSync(candidate).replace(/[\\/]+$/, "");
      if (real.length > 0 && !/^[A-Za-z]:$/.test(real)) {
        prefixes.add(real);
      }
    } catch {
      // Non-existent paths still relativize via resolve().
    }
  }

  return [...prefixes].sort((a, b) => b.length - a.length);
}

function relativizeRepoPaths(
  text: string,
  prefixes: readonly string[],
): { text: string; relativized: number } {
  if (prefixes.length === 0) {
    return { text, relativized: 0 };
  }

  const prefixAlt = prefixes
    .map((prefix) => prefix.split(/[\\/]/).map(escapeRegExp).join("[\\\\/]"))
    .join("|");
  const pattern = new RegExp(
    `(?<![A-Za-z0-9._/\\\\-])(?:file:\\/\\/\\/?)?(?:${prefixAlt})(?:([\\\\/])([^\\s"'\`)>\\]]*)|(?![A-Za-z0-9_/\\\\-]|\\.[A-Za-z0-9]))`,
    "g",
  );

  let relativized = 0;
  const updated = text.replace(pattern, (_match, sep?: string, rest?: string) => {
    relativized += 1;
    if (sep !== undefined) {
      return rest && rest.length > 0 ? rest.replaceAll("\\", "/") : "<repo-root>/";
    }
    return "<repo-root>";
  });
  return { text: updated, relativized };
}

/**
 * Relativize local checkout paths and fail closed if sensitive data would be published
 * to a public repository. Error messages never echo matched secrets or paths.
 */
export function scrubPublicText(text: string, options: ScrubOptions): ScrubResult {
  if (!options.publicRepo) {
    return { text, relativized: 0 };
  }

  const prefixes = collectPrefixes(options.root, options.extraRoots);
  const { text: sanitized, relativized } = relativizeRepoPaths(text, prefixes);
  const lines = sanitized.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    for (const rule of SCRUB_RULES) {
      if (rule.pattern.test(line)) {
        throw new Error(`Refused to publish sensitive data (${rule.category}) on line ${i + 1}.`);
      }
    }
  }

  return { text: sanitized, relativized };
}
