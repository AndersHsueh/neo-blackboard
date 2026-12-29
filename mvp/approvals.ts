import { proposals } from "./src/knowledge";
import { projectById, type Project } from "./src/project";
import { Workspaces } from "./src/workspaces";

// The host supplies policy files explicitly. Decisions still go through the domain checks.
export function pendingApprovals(project: Project, policies: string[]) {
  const integration = policies.flatMap((policy) => {
    const ws = new Workspaces(policy, project.id);
    try {
      return ws.pending(project.id).map((row) => ({ policy, ...row }));
    } finally {
      ws.close();
    }
  });
  const knowledge = project.knowledge
    ? proposals(project).filter(
        (r) => r.status === "pending" || r.status === "publishing",
      )
    : [];
  return { project: project.id, knowledge, integration };
}

if (import.meta.main) {
  const [id, ...paths] = Bun.argv.slice(2);
  if (!id) throw Error("usage: bun approvals.ts PROJECT [POLICY.json ...]");
  console.log(
    JSON.stringify(
      pendingApprovals(projectById(id), [...new Set(paths)]),
      null,
      2,
    ),
  );
}
