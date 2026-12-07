import { describe, expect, it } from "vitest";
import type { Requirement, RequirementResult, RequirementStatus } from "./scoring.js";
import { computeSkillGaps, skillKey, type JobForGaps } from "./skillGaps.js";

describe("skillKey", () => {
  it("treats the same skill worded differently as one", () => {
    const key = skillKey("Kubernetes");
    expect(skillKey("5+ years of Kubernetes experience")).toBe(key);
    expect(skillKey("Experience with kubernetes")).toBe(key);
    expect(skillKey("Strong knowledge of Kubernetes.")).toBe(key);
    expect(skillKey("3-5 years Kubernetes")).toBe(key);
  });

  it("keeps the characters that make a skill name (C#, C++, .NET, Node.js)", () => {
    expect(skillKey("5+ years C#")).toBe("c#");
    expect(skillKey("C++ experience")).toBe("c++");
    expect(skillKey("Experience with .NET")).toBe("net");
    expect(skillKey("Node.js")).toBe("node.js");
  });

  it("ignores word order and plurals", () => {
    expect(skillKey("REST APIs")).toBe(skillKey("API REST"));
    expect(skillKey("Microservices")).toBe(skillKey("microservice"));
  });

  it("does not cut a short word or a double s", () => {
    expect(skillKey("AWS")).toBe("aws");
    expect(skillKey("Business")).toBe("business");
  });

  it("falls back to the plain text when only filler is left", () => {
    expect(skillKey("Strong experience")).toBe("strong experience");
    expect(skillKey("")).toBe("");
  });
});

const req = (id: number, text: string, kind: "must" | "nice" = "must"): Requirement => ({ id, text, kind });
const res = (requirementId: number, status: RequirementStatus): RequirementResult => ({ requirementId, status, evidence: "" });
const job = (requirements: Requirement[], statuses: RequirementStatus[]): JobForGaps => ({
  requirements,
  results: statuses.map((status, i) => res(requirements[i]!.id, status)),
});

describe("computeSkillGaps", () => {
  it("counts in how many jobs each skill is missing, meeting equal wordings across jobs", () => {
    const report = computeSkillGaps([
      job([req(1, "5+ years of Kubernetes"), req(2, "C#")], ["missing", "met"]),
      job([req(1, "Kubernetes experience"), req(2, "C# 3+ years")], ["missing", "met"]),
      job([req(1, "Kubernetes"), req(2, "Azure")], ["partial", "missing"]),
    ]);
    expect(report.jobs).toBe(3);
    expect(report.gaps).toEqual([
      { text: "Kubernetes", kind: "must", missing: 2, partial: 1, met: 0, jobs: 3 },
      { text: "Azure", kind: "must", missing: 1, partial: 0, met: 0, jobs: 1 },
    ]);
  });

  it("leaves out skills the user always meets", () => {
    expect(computeSkillGaps([job([req(1, "C#")], ["met"]), job([req(1, "C#")], ["met"])]).gaps).toEqual([]);
  });

  it("counts a job once per skill, at its worst status, when it words the skill twice", () => {
    const report = computeSkillGaps([job([req(1, "Docker"), req(2, "Experience with Docker", "nice")], ["met", "missing"])]);
    expect(report.gaps).toEqual([{ text: "Docker", kind: "must", missing: 1, partial: 0, met: 0, jobs: 1 }]);
  });

  it("is a must-have when any job says so, and a nice-to-have when none does", () => {
    const report = computeSkillGaps([
      job([req(1, "Terraform", "nice"), req(2, "Go", "nice")], ["missing", "missing"]),
      job([req(1, "Terraform", "must")], ["missing"]),
    ]);
    expect(report.gaps.map((g) => [g.text, g.kind])).toEqual([["Terraform", "must"], ["Go", "nice"]]);
  });

  it("shows the most used wording, the shorter one on a tie", () => {
    const report = computeSkillGaps([
      job([req(1, "Kubernetes experience")], ["missing"]),
      job([req(1, "Kubernetes experience")], ["missing"]),
      job([req(1, "Hands-on Kubernetes")], ["missing"]),
    ]);
    expect(report.gaps[0]?.text).toBe("Kubernetes experience");
    const tie = computeSkillGaps([job([req(1, "Strong Kubernetes experience")], ["missing"]), job([req(1, "Kubernetes")], ["missing"])]);
    expect(tie.gaps[0]?.text).toBe("Kubernetes");
  });

  it("orders by jobs missing it, then partly met, then how often it appears, then by name", () => {
    const report = computeSkillGaps([
      job([req(1, "Beta"), req(2, "Alpha"), req(3, "Gamma"), req(4, "Delta")], ["missing", "missing", "partial", "partial"]),
      job([req(1, "Beta"), req(2, "Alpha"), req(3, "Gamma")], ["met", "met", "partial"]),
      job([req(1, "Delta")], ["met"]),
    ]);
    expect(report.gaps.map((g) => g.text)).toEqual(["Alpha", "Beta", "Gamma", "Delta"]);
  });

  it("keeps only the top gaps", () => {
    const requirements = Array.from({ length: 20 }, (_, i) => req(i + 1, `Skill${String.fromCharCode(97 + i)}`));
    const report = computeSkillGaps([job(requirements, requirements.map(() => "missing"))]);
    expect(report.gaps).toHaveLength(15);
    expect(computeSkillGaps([job(requirements, requirements.map(() => "missing"))], 3).gaps).toHaveLength(3);
  });

  it("skips a requirement that has no result, and copes with no jobs", () => {
    const partial: JobForGaps = { requirements: [req(1, "Go"), req(2, "Rust")], results: [res(1, "missing")] };
    expect(computeSkillGaps([partial]).gaps.map((g) => g.text)).toEqual(["Go"]);
    expect(computeSkillGaps([])).toEqual({ jobs: 0, gaps: [] });
  });
});
