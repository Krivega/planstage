import manifest from "../package.json" with { type: "json" };

export const version = manifest.version;

/**
 * Запускает одну команду Core с вводом и выводом процесса.
 * Префикс core необязателен. Код выхода устанавливает вызывающее приложение.
 * @param {string[]} argv
 * @param {import("./kernel/types.js").CoreOptions} options
 * @returns {Promise<number>}
 */
export async function runCoreCli(argv, options) {
  const { runCore } = await import("./cli/core.mjs");
  const args = [...argv];
  const json = args.indexOf("--json");
  if (json !== -1) args.splice(json, 1);
  if (args[0] === "core") args.shift();
  return runCore(options.root, args, json !== -1, options);
}

export {
  parseDocument,
  markdown,
  passport,
  planHeading,
} from "./markdown/parser.mjs";
export {
  planTitles,
  sectionsOf,
  range,
  readSection,
  selection,
} from "./markdown/sections.mjs";
export { planSlug, planRecord } from "./storage/catalog.js";
export { createPlanStage } from "./storage/repository.mjs";
export { inspectPlan, validatePlan } from "./validation/plan.mjs";
export {
  compareSnapshot,
  readChanges,
  git,
  comparisonDirectory,
} from "./git/snapshot.mjs";
export { measureChanges } from "./git/size.mjs";
export { snapshotPlans, comparePlans } from "./application/diff.mjs";
export { agreement } from "./validation/snapshot.mjs";
export { createGitlabProvider } from "./providers/gitlab.mjs";
export { rebuild } from "./markdown/derived.mjs";
export { schema, edit, revision } from "./markdown/entities.mjs";
export { card } from "./application/views.mjs";
export { rows } from "./markdown/sections.mjs";
export { amounts } from "./validation/plan.mjs";
export { fieldsOf } from "./validation/documents.mjs";
export {
  contractProject,
  contractProblem,
  inspectContractLinks,
  confirmedDeletion,
} from "./validation/contracts.mjs";

export {openSqliteSource,adoptSqliteSource,sqliteBinding} from "./storage/core-sqlite.mjs";
