/** One parser for Neo CLI startup and the board. NEO_SOURCE_DIR selects the same checkout as Room. */
import { join, resolve } from "node:path";
type API = typeof import("../../../neo/src/project");
export type Project = import("../../../neo/src/project").Project;
const source = resolve(
  process.env.NEO_SOURCE_DIR ?? join(import.meta.dir, "../../../neo"),
);
const load = (): API => require(join(source, "src/project.ts"));
export const resolveProject: API["resolveProject"] = (cwd, file) =>
  file || process.env.NEO_PROJECTS_FILE
    ? load().resolveProject(cwd, file)
    : undefined;
export const projectById: API["projectById"] = (...args) =>
  load().projectById(...args);
export const usageSummary: API["usageSummary"] = (...args) =>
  load().usageSummary(...args);
