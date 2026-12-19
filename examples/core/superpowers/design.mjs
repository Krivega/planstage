import {createPlanStageCore} from "planstage";

export function connectDesign(root) {
  return createPlanStageCore({
    root,actor:{id:"alice",session:"demo",workspace:root},
    archiveFacts:{required:true}
  });
}
