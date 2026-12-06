// Skill gaps across the user's saved jobs: which requirements keep coming up as missing. Worked out
// in code from the results already saved with each match (the latest version of each), so it costs
// no model call and gives the same answer every time.
//
// Two requirements count as the same skill when they say the same thing once filler words and
// numbers are dropped ("5+ years of Kubernetes experience" and "Kubernetes" are one skill). It is
// a plain text rule, not understanding: "K8s" and "Kubernetes" stay two lines, and it will not know
// that "REST APIs" and "API design" are related. That is the limit of doing this without a model.
import type { Requirement, RequirementKind, RequirementResult, RequirementStatus } from "./scoring.js";

// One saved job: its fixed requirement list, and the results of its latest version.
export interface JobForGaps {
  requirements: Requirement[];
  results: RequirementResult[];
}

export interface SkillGap {
  // The wording used most often across the jobs (the shorter one on a tie).
  text: string;
  // "must" when any job lists it as a must-have.
  kind: RequirementKind;
  // In how many jobs the latest version is missing it, partly shows it, or meets it.
  missing: number;
  partial: number;
  met: number;
  // In how many jobs it appears at all.
  jobs: number;
}

export interface SkillGapReport {
  // How many saved jobs were looked at.
  jobs: number;
  gaps: SkillGap[];
}

const MAX_GAPS = 15;

const FILLER = new Set(
  (
    "a an the and or of in with to for on at as by is are be " +
    "experience experienced years year yrs yr knowledge strong solid proven proficiency proficient familiarity familiar " +
    "understanding ability able skills skill working work hands-on using use good excellent demonstrated expertise " +
    "background including such etc plus preferred required minimum least more than bonus ideally deep practical " +
    "professional relevant previous prior"
  ).split(" "),
);

// The skill a requirement is about: lower case, filler and numbers dropped, a trailing plural "s"
// dropped, words sorted so their order does not matter. Falls back to the plain text when nothing is left.
export function skillKey(text: string): string {
  const plain = text.toLowerCase().replace(/[^a-z0-9+#.\s-]/g, " ");
  const words = plain
    .split(/\s+/)
    .map((word) => word.replace(/^[.-]+|[.-]+$/g, ""))
    .filter((word) => word !== "" && !FILLER.has(word) && !/^\d+\+?$/.test(word) && !/^\d+-\d+$/.test(word))
    // Only plain words lose a plural "s", so names like node.js or c++ stay as they are.
    .map((word) => (/^[a-z]{3,}s$/.test(word) && !word.endsWith("ss") ? word.slice(0, -1) : word));
  const key = [...new Set(words)].sort().join(" ");
  return key || plain.replace(/\s+/g, " ").trim();
}

const SEVERITY: Record<RequirementStatus, number> = { met: 0, partial: 1, missing: 2 };

interface Tally {
  kind: RequirementKind;
  missing: number;
  partial: number;
  met: number;
  jobs: number;
  texts: Map<string, number>;
}

export function computeSkillGaps(jobs: JobForGaps[], limit = MAX_GAPS): SkillGapReport {
  const tallies = new Map<string, Tally>();

  for (const job of jobs) {
    const byId = new Map(job.results.map((r) => [r.requirementId, r.status]));
    // One job counts once per skill, at its worst status, even when it words the skill twice.
    const perJob = new Map<string, { status: RequirementStatus; kind: RequirementKind; text: string }>();
    for (const requirement of job.requirements) {
      const status = byId.get(requirement.id);
      if (!status) continue;
      const key = skillKey(requirement.text);
      const seen = perJob.get(key);
      if (!seen) perJob.set(key, { status, kind: requirement.kind, text: requirement.text });
      else {
        if (SEVERITY[status] > SEVERITY[seen.status]) seen.status = status;
        if (requirement.kind === "must") seen.kind = "must";
      }
    }
    for (const [key, seen] of perJob) {
      const tally = tallies.get(key) ?? { kind: "nice" as RequirementKind, missing: 0, partial: 0, met: 0, jobs: 0, texts: new Map() };
      tally[seen.status]++;
      tally.jobs++;
      if (seen.kind === "must") tally.kind = "must";
      tally.texts.set(seen.text, (tally.texts.get(seen.text) ?? 0) + 1);
      tallies.set(key, tally);
    }
  }

  const gaps = [...tallies.values()]
    .filter((t) => t.missing + t.partial > 0)
    .map((t): SkillGap => {
      const [text] = [...t.texts.entries()].sort((a, b) => b[1] - a[1] || a[0].length - b[0].length || a[0].localeCompare(b[0]))[0]!;
      return { text, kind: t.kind, missing: t.missing, partial: t.partial, met: t.met, jobs: t.jobs };
    })
    .sort((a, b) => b.missing - a.missing || b.partial - a.partial || b.jobs - a.jobs || a.text.localeCompare(b.text))
    .slice(0, limit);

  return { jobs: jobs.length, gaps };
}
