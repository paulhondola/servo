import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Workers' settings depend on the user's Claude settings. No test may read the real ones.
process.env.CLAUDE_CONFIG_DIR = mkdtempSync(join(tmpdir(), "servo-claude-config-"));
