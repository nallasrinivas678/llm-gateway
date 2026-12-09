import type { EvalDataset } from "../types.js";
import { handbook } from "./handbook.js";
import { lease } from "./lease.js";
import { manual } from "./manual.js";
import { policy } from "./policy.js";
import { pricing } from "./pricing.js";

// The three short documents: the answer eval uses these (it costs model calls).
export const datasets: EvalDataset[] = [lease, handbook, pricing];
// Two long documents built by code, hard for an embedding on purpose (look-alike clauses, code tables).
export const hardDatasets: EvalDataset[] = [policy, manual];
export const allDatasets: EvalDataset[] = [...datasets, ...hardDatasets];
