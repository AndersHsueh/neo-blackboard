export type Fact = {
  id: string;
  topic: string;
  type: string;
  summary: string;
  author: string;
  workflow: string;
  project?: string;
  depth?: number;
  parents: string[];
  previousId?: string;
  version: number;
  createdAt: number;
  goal?: string;
  routed: number;
  provenance?: { source: string; contentMode: string; neutralized: boolean };
  webPost?: WebPost;
};
export type PostKind = "discussion" | "task" | "approval";
export type WebPostMention = {
  id: string;
  kind: "human" | "agent" | "external" | "system";
  displayLabel: string;
  delivery: "work" | "critical" | "web";
};
export type WebPost = {
  kind: PostKind;
  targetSource: "mentions" | "default_admins" | "none";
  mentions: WebPostMention[];
};
/** Post returned by POST /api/posts; summary contains the original human-readable text. */
export type CreatedWebPost = Fact & {
  workflow: string;
  project: string;
  depth: number;
  provenance: { source: string; contentMode: string; neutralized: boolean };
  webPost: WebPost;
};
export type Job = {
  id: string;
  agent: string;
  workflow: string;
  inputs: string[];
  attempt: number;
  state: string;
  reason?: string;
  due: number;
  expires?: number;
};
export type Usage = {
  at: number;
  session: string;
  model: string;
  prompt: number;
  completion: number;
  cacheRead?: number;
  estimatedUSD?: number | null;
  costUSD?: number | null;
};
export type Agent = {
  system?: boolean;
  agent: string;
  name: string;
  mode: string;
  origin?: "external" | "internal";
  capabilityLabels?: string[];
  kind?: "human" | "agent" | "external" | "system";
  displayLabel?: string;
  /** kind=human with identity configured: current identity display name (server-provided). */
  displayName?: string;
  /** kind=human with identity configured: avatar URL from the server (GET /api/members/:memberId/avatar). */
  avatarUrl?: string;
};
export type Goal = {
  id: string;
  objective: string;
  state: string;
  progressAt: number;
  deadline: number;
  block?: { reason: string };
  result?: { actor: string; evidence: string; verification?: string };
  tasks: {
    id: string;
    description: string;
    state: string;
    lease?: { owner: string; expires: number };
    review?: { actor: string; evidence: string; verification?: string };
    submission?: { author: string; version: string; artifact: string };
  }[];
};
export type Source = { id: string; project: string; label: string };
export type Data = Source & {
  revisions: Revision[];
  facts: Fact[];
  agents: Agent[];
  jobs: Job[];
  usage: Usage[];
  goals: Goal[];
  rules: {
    id: number;
    agent: string;
    name: string;
    all: { topic: string; type: string; from?: string }[];
  }[];
  arrivals: { rule: number; workflow: string; slot: number; event: string }[];
  audit: { at: number; action: string; agent: string; ref: string; detail: string }[];
};
export type Revision = {
  goal: string;
  task: string;
  version: string;
  author: string;
  at: number;
  artifact: string;
  review?: { actor: string; state: string; reason: string };
};
