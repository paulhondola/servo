import { git, head, isAncestor, isClean, requireCondition } from "../adapters/git.ts";
import { findPr, type PullRequest } from "../adapters/github.ts";
import { CORE_REVIEWERS, loadBaseConfig, type ServoConfig } from "./config.ts";
import {
  loadActive,
  openBlockers,
  hasRead,
  pendingTask,
  reviewersCanClear,
  save,
  type Finding,
  type Review,
  type Run,
} from "./run.ts";
import {
  matchesUiGlobs,
  resolveSkillsForRole,
  validateSkillEvidence,
  type SkillEvidenceEntry,
} from "./skills.ts";

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function assertPlanBoundAndReviewed(run: Run): void {
  requireCondition(Boolean(run.plan && run.planBlob), "No plan has been bound to this run yet.");
  requireCondition(
    !(run.reviewPlan && !run.planReviewed),
    "The bound plan is waiting for human review; run start --accept after reviewing it.",
  );
}

/** The reviewer roles of a worker, whose role is their names joined by ":". */
export function rolesOf(role: string): string[] {
  return role.split(":");
}

/** Return the required reviewer roles for the current run phase and open blockers. */
export function requiredRoles(
  run: Run,
  config: ServoConfig,
  openBlockerRoles: Set<string>,
): string[] {
  if (run.landing?.hold) {
    return [...new Set([...config.reviewers.holdRoles, ...openBlockerRoles])];
  }
  if (!run.review?.head && run.fixes) {
    return [...CORE_REVIEWERS];
  }
  if (!run.review?.head) {
    return [...new Set([...config.reviewers.activeCore, ...config.reviewers.extra])];
  }
  if (run.review.head === run.head) {
    return [...new Set(run.review.coverage.map((entry) => entry.role))];
  }
  return [...new Set([...config.reviewers.followUpWholePr, ...openBlockerRoles])];
}

/** Compute the diff base and scope kind for a reviewer role on the active run. */
export function reviewScopeBase(
  root: string,
  run: Run,
  config: ServoConfig,
  role: string,
): { scope: "full" | "since" | "hold-delta"; base: string; since: string | null } {
  if (run.landing?.hold) {
    return { scope: "hold-delta", base: run.landing.reviewed, since: run.landing.reviewed };
  }
  if (
    !run.review?.head ||
    run.review.head === run.head ||
    config.reviewers.followUpWholePr.includes(role)
  ) {
    const mergeBase = git(root, "merge-base", `origin/${config.defaultBranch}`, run.head).trim();
    return { scope: "full", base: mergeBase, since: null };
  }
  return { scope: "since", base: run.review.head, since: run.review.head };
}

function normalizeSkillsApplied(raw: unknown, role: string): SkillEvidenceEntry[] | undefined {
  if (raw === undefined) {
    return undefined;
  }
  requireCondition(
    Array.isArray(raw),
    `Coverage entry for role "${role}" skills_applied must be an array.`,
  );
  return raw.map((item) => {
    requireCondition(
      typeof item === "object" && item !== null && !Array.isArray(item),
      `Every skills_applied entry for role "${role}" must be an object.`,
    );
    const record = item as Record<string, unknown>;
    requireCondition(
      isNonEmptyString(record.name),
      `Every skills_applied entry for role "${role}" must include a non-empty name.`,
    );
    requireCondition(
      record.status === "applied" || record.status === "not_applicable",
      `Every skills_applied entry for role "${role}" must have status "applied" or "not_applicable".`,
    );
    requireCondition(
      isNonEmptyString(record.evidence),
      `Every skills_applied entry for role "${role}" must include non-empty evidence.`,
    );
    return {
      name: record.name.trim(),
      status: record.status,
      evidence: record.evidence.trim(),
    };
  });
}

function deriveIssuesPrefix(prUrl: string): string {
  requireCondition(
    /\/pull\/\d+$/.test(prUrl),
    `Cannot derive repository issues URL from PR URL: ${prUrl}.`,
  );
  return prUrl.replace(/\/pull\/\d+$/, "/issues/");
}

function validateFinding(
  finding: unknown,
  allowedRoles: Set<string>,
  allowedInvariants: Set<string>,
  issuesPrefix: string,
): Finding {
  requireCondition(
    typeof finding === "object" && finding !== null && !Array.isArray(finding),
    "Every review finding must be an object.",
  );
  let record = finding as Record<string, unknown>;
  if (record.severity === "advice") {
    // Reviewers write null for a field that doesn't apply to advice.
    record = Object.fromEntries(Object.entries(record).filter(([, value]) => value !== null));
  }
  requireCondition(
    record.severity === "blocker" || record.severity === "advice",
    'Every review finding severity must be "blocker" or "advice".',
  );
  requireCondition(
    isNonEmptyString(record.role) && allowedRoles.has(record.role),
    `Review finding references unknown reviewer role "${String(record.role ?? "")}".`,
  );
  requireCondition(
    isNonEmptyString(record.where),
    "Every review finding must include a non-empty where location.",
  );
  requireCondition(
    isNonEmptyString(record.problem),
    "Every review finding must include a non-empty problem description.",
  );

  requireCondition(
    typeof record.addedBug === "boolean",
    "Every review finding must set addedBug to true or false.",
  );
  requireCondition(
    !record.addedBug || record.severity === "blocker",
    "A bug the change adds must be a blocker, not advice.",
  );
  requireCondition(
    !record.addedBug || record.deferred === undefined,
    "A bug the change adds can't be deferred; fix it before merging.",
  );

  if (record.waived !== undefined) {
    requireCondition(record.severity === "blocker", "Only blocker findings can be waived.");
    requireCondition(
      isNonEmptyString(record.waived),
      "A waived blocker must include a non-empty waiver reason.",
    );
  }

  let breaks: string[] | undefined;
  if (record.severity === "blocker") {
    requireCondition(
      Array.isArray(record.breaks) &&
        record.breaks.length > 0 &&
        record.breaks.every(isNonEmptyString),
      "Every blocker finding must declare a non-empty breaks array.",
    );
    const list = record.breaks as string[];
    if (list.includes("none")) {
      requireCondition(
        list.length === 1,
        'A blocker finding with "none" in breaks cannot list other invariants.',
      );
    } else {
      const unknown = list.find((entry) => !allowedInvariants.has(entry));
      requireCondition(
        unknown === undefined,
        `Blocker finding lists unknown invariant "${unknown}".`,
      );
      requireCondition(
        new Set(list).size === list.length,
        "Blocker finding contains duplicate entries in breaks.",
      );
    }
    breaks = [...list];
  } else if (record.breaks !== undefined) {
    requireCondition(
      Array.isArray(record.breaks) && record.breaks.every(isNonEmptyString),
      "Advice finding breaks field must be an array of non-empty strings when provided.",
    );
    breaks = [...(record.breaks as string[])];
  }

  if (record.deferred !== undefined) {
    requireCondition(record.severity === "blocker", "Only blocker findings can be deferred.");
    requireCondition(
      breaks !== undefined && breaks.length === 1 && breaks[0] === "none",
      'Deferred blocker findings must declare breaks: ["none"].',
    );
    requireCondition(
      typeof record.deferred === "string" &&
        record.deferred.startsWith(issuesPrefix) &&
        /^\d+$/.test(record.deferred.slice(issuesPrefix.length)),
      `Deferred blocker URL must match ${issuesPrefix}<number>.`,
    );
  }

  return {
    severity: record.severity,
    role: record.role,
    where: record.where,
    problem: record.problem,
    addedBug: record.addedBug,
    ...(record.waived !== undefined ? { waived: record.waived as string } : {}),
    ...(breaks !== undefined ? { breaks } : {}),
    ...(record.deferred !== undefined ? { deferred: record.deferred as string } : {}),
  };
}

function carryForwardFindings(previous: Review | null, current: readonly Finding[]): Finding[] {
  if (!previous) {
    return [];
  }
  return previous.findings.filter((old) => {
    if (old.severity !== "advice" && !old.waived && !old.deferred) {
      return false;
    }
    // Preserve prior waivers unless re-filed as a waived blocker (ignoring unwaived advice/deferred/blocker downgrades).
    const replaced = current.some(
      (found) =>
        found.role === old.role &&
        found.where === old.where &&
        found.problem === old.problem &&
        (old.severity === "advice" ||
          (found.severity === "blocker" && !(old.waived && !found.waived))),
    );
    return !replaced;
  });
}

/** Validate and record a review report against configured preset roles, invariants, deferral rules, and waiver carry-forward. */
export function review(
  root: string,
  report: Review,
  pr?: PullRequest,
): { blockers: Finding[]; advice: Finding[] } {
  const run = loadActive(root);
  const config = loadBaseConfig(root, run.base, run.allowedRuleFiles);
  assertPlanBoundAndReviewed(run);
  requireCondition(
    pendingTask(root, run) === null,
    "Finish all plan tasks before recording a review.",
  );
  requireCondition(isClean(root), "The checkout has uncommitted changes.");
  requireCondition(head(root) === run.head, "HEAD has commits this run hasn't accepted.");

  const resolvedPr = pr ?? findPr(root, run);
  requireCondition(resolvedPr !== null, "No open pull request matches this delivery.");
  requireCondition(
    resolvedPr.state === "OPEN",
    `PR ${resolvedPr.url} is ${resolvedPr.state.toLowerCase()}, not open.`,
  );
  requireCondition(
    !resolvedPr.isCrossRepository,
    `PR ${resolvedPr.url} is from a fork and cannot be reviewed for delivery.`,
  );
  requireCondition(
    resolvedPr.baseRefName === config.defaultBranch,
    `PR ${resolvedPr.url} doesn't target ${config.defaultBranch}.`,
  );
  requireCondition(
    !run.pr || resolvedPr.number === run.pr.number,
    `PR ${resolvedPr.url} does not match the delivery's bound PR #${run.pr?.number}.`,
  );
  requireCondition(
    run.pr !== undefined || isAncestor(root, run.start, resolvedPr.headRefOid),
    `The open PR does not contain this delivery's starting commit: ${resolvedPr.url}.`,
  );
  requireCondition(
    resolvedPr.headRefOid === run.head,
    `PR ${resolvedPr.url} head does not match the delivery commit ${run.head}.`,
  );

  requireCondition(
    typeof report === "object" && report !== null && !Array.isArray(report),
    "The review report must be a JSON object.",
  );
  requireCondition(report.head === run.head, `Review report head does not match ${run.head}.`);
  // Taking a newer spec doesn't move HEAD, so the commit alone can't tell an older review apart.
  requireCondition(
    !run.specFrom || report.specBlob === run.specBlob,
    `Review report specBlob does not match ${run.specBlob}, the spec that this run took.`,
  );
  const expectedBase = git(root, "merge-base", `origin/${config.defaultBranch}`, run.head).trim();
  requireCondition(
    report.mergeBase === expectedBase,
    `Review report mergeBase does not match ${expectedBase}.`,
  );
  requireCondition(Array.isArray(report.coverage), "Review report coverage must be an array.");
  requireCondition(Array.isArray(report.findings), "Review report findings must be an array.");

  const previous = run.review;
  const openBlockerRoles = previous
    ? new Set(openBlockers(previous).map((finding) => finding.role))
    : new Set<string>();
  const neededRoles = requiredRoles(run, config, openBlockerRoles);
  const allowedRoles = new Set([
    ...config.reviewers.activeCore,
    ...config.reviewers.extra,
    ...config.reviewers.followUpWholePr,
    ...config.reviewers.holdRoles,
    ...neededRoles,
    ...(previous?.findings.map((finding) => finding.role) ?? []),
  ]);

  const seenRoles = new Set<string>();
  const normalizedCoverage: Review["coverage"] = report.coverage.map((entry) => {
    requireCondition(
      typeof entry === "object" && entry !== null && !Array.isArray(entry),
      "Every coverage entry must be an object.",
    );
    requireCondition(
      isNonEmptyString(entry.role) && allowedRoles.has(entry.role),
      `Coverage entry references unknown reviewer role "${String(entry.role ?? "")}".`,
    );
    requireCondition(
      !seenRoles.has(entry.role),
      `Duplicate coverage entry for role "${entry.role}".`,
    );
    seenRoles.add(entry.role);
    requireCondition(
      entry.head === run.head,
      `Coverage entry for role "${entry.role}" does not match commit ${run.head}.`,
    );
    requireCondition(
      isNonEmptyString(entry.status) && isNonEmptyString(entry.evidence),
      `Coverage entry for role "${entry.role}" must include non-empty status and evidence.`,
    );
    const isNoApplicable = entry.status.trim().toLowerCase() === "no applicable change";
    requireCondition(
      !(isNoApplicable && openBlockerRoles.has(entry.role)),
      `Role "${entry.role}" cannot report "no applicable change" while it has an open blocker.`,
    );
    const normalizedSkillsApplied = normalizeSkillsApplied(entry.skills_applied, entry.role);
    if (Object.keys(config.skills.required).length > 0) {
      const scope = reviewScopeBase(root, run, config, entry.role);
      const changed = git(root, "diff", "--name-only", "--no-renames", "-z", scope.base, run.head)
        .split("\0")
        .filter(Boolean);
      const isUi = matchesUiGlobs(changed, config.skills.uiGlobs);
      const resolved = resolveSkillsForRole(root, config, `reviewer:${entry.role}`, {
        isUi,
        strictRequired: true,
        repo: { baseRev: run.base, allowedRuleFiles: run.allowedRuleFiles },
      });
      const hasUiRequired = resolved.required.some((skill) => skill.uiTriggered);
      if (isNoApplicable && hasUiRequired) {
        const uiSkills = resolved.required
          .filter((skill) => skill.uiTriggered)
          .map((skill) => `"${skill.name}" (${skill.path})`)
          .join(", ");
        throw new Error(
          `Role "${entry.role}" cannot report "no applicable change" when UI-diff-triggered required skill(s) apply: ${uiSkills}.`,
        );
      }
      if (resolved.required.length > 0 && !(isNoApplicable && !openBlockerRoles.has(entry.role))) {
        validateSkillEvidence(
          resolved.required,
          normalizedSkillsApplied ?? [],
          `Review coverage for role "${entry.role}"`,
        );
      }
    }
    return {
      role: entry.role,
      head: entry.head,
      status: entry.status,
      evidence: entry.evidence,
      ...(normalizedSkillsApplied !== undefined ? { skills_applied: normalizedSkillsApplied } : {}),
    };
  });

  const unread = normalizedCoverage.filter(
    (entry) => neededRoles.includes(entry.role) && !hasRead(entry),
  );
  requireCondition(
    unread.length === 0,
    `Review is incomplete: ${unread.map(({ role, status }) => `${role} reported "${status}"`).join(", ")}. Run these reviewers again.`,
  );
  const missingRoles = neededRoles.filter((role) => !seenRoles.has(role));
  requireCondition(
    missingRoles.length === 0,
    `Review is missing required roles: ${missingRoles.join(", ")}.`,
  );

  const allowedInvariants = new Set(config.invariants);
  const issuesPrefix = deriveIssuesPrefix(resolvedPr.url);
  const normalizedFindings = report.findings.map((finding) =>
    validateFinding(finding, allowedRoles, allowedInvariants, issuesPrefix),
  );
  const carried = carryForwardFindings(previous, normalizedFindings);
  const combined: Review = {
    head: report.head,
    mergeBase: report.mergeBase,
    coverage: normalizedCoverage,
    findings: [...normalizedFindings, ...carried],
  };

  const cleared = openBlockers(combined).length === 0 && reviewersCanClear(run, config);

  // The owner's OK is for the findings they were shown, so a new review ends it.
  save(root, {
    ...run,
    review: combined,
    ...(run.landing
      ? {
          landing: {
            ...run.landing,
            ...(run.landing.hold ? { reviewed: run.head } : {}),
            ...(cleared ? { hold: undefined, checked: true as const } : {}),
            ok: undefined,
          },
        }
      : {}),
  });

  return {
    blockers: openBlockers(combined),
    advice: combined.findings.filter((finding) => finding.severity === "advice"),
  };
}
