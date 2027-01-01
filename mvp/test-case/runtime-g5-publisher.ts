import { Board } from "../src/board";
import { IdentityStore, identityStorePath } from "../src/identity";
const dbPath = process.argv[2]!;
const board = new Board(dbPath, "shop");
const store = IdentityStore.open(identityStorePath(dbPath), { boardPath: dbPath, adminSubs: ["sub-a"] });
try {
  const human = store.upsertFromOidc({ sub: "sub-a", email: "a@example.com", name: "A" });
  const res = store.createOrGetNewProject(human, { topic: "concurrent", projectNumber: "P0003" }, board);
  console.log(JSON.stringify({ created: res.created, factId: res.project.factId }));
} finally {
  store.close();
  board.close();
}
