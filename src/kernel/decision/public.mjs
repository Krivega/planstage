import {decide as calculate} from "./decide.mjs";
import {migration} from "../migration.mjs";
import {failure} from "../hash.mjs";

/** @param {{plan:import('../types.js').OutcomePlan & {version:6},action:"complete",reviewSource?:import("../types.js").ReviewSource,evidence:import('../types.js').Observation[]}} request */
export function decide(request) {
  const legacy=migration(request);
  if(legacy) return legacy;
  if(request?.plan?.version!==6) return failure("INVALID_PLAN_VERSION");
  return calculate(request);
}

export { evaluateOutcome } from "./acceptance.mjs";
export { outcomeTarget, revisionBasis } from "./basis.mjs";
export { bindParts, verifyParts, deliveryParts } from "./delivery.mjs";
export { reviewRevision, revisionAdmission } from "./review.mjs";
