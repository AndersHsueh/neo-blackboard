import { projectById } from "./src/project";
import { decide, proposals, review } from "./src/knowledge";

const [project, op, id, digest] = Bun.argv.slice(2);
const p = projectById(project);
function run() {
  switch (op) {
    case "list":
      return proposals(p);
    case "review":
      return review(p, id);
    case "approve":
    case "reject":
      return decide(p, id, digest, op === "approve");
    default:
      throw Error(
        "usage: bun knowledge.ts PROJECT list | review ID | approve ID DIGEST | reject ID DIGEST",
      );
  }
}
console.log(JSON.stringify(run(), null, 2));
