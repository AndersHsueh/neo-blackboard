import { name } from "../contracts";
import { ContractError, type Appointment } from "../contracts-v2";
import type { Board } from "../board";
import { BOARD_MEMBERSHIP_SCHEMA_VERSION, BOARD_RECRUITMENT_SCHEMA_VERSION, migrationCommand, type Store } from "../storage";
import { appendHandoverChecklistInTx, sealMemoryInTx } from "../handover";

export interface MemberScope {
  read: string[];
  publish: string[];
}

export interface MemberRecord {
  project: string;
  org: string;
  employee: string;
  role: string;
  generation: number;
  session: string | null;
  name: string;
  read: string[];
  publish: string[];
  status: "active" | "revoked";
}

export interface ActivePeer {
  employee: string;
  role: string;
  generation: number;
  session: string;
  name: string;
  read: string[];
  publish: string[];
}

export interface JoinInput {
  employee: string;
  role: string;
  session?: string;
  name?: string;
  read?: string[];
  publish?: string[];
}

export interface ReconnectInput {
  employee: string;
  session: string;
  name?: string;
}

export interface HandoverItemInput {
  title: string;
  summary: string;
  artifact?: string;
}

export interface HandoverEntry {
  id: number;
  project: string;
  org: string;
  role: string;
  from: string;
  to: string;
  generation: number;
  title: string;
  summary: string;
  artifact: string | null;
  authorizedBy: string;
  at: number;
}

export interface TransferInput {
  from: string;
  to: string;
  role: string;
  session?: string;
  name?: string;
  read?: string[];
  publish?: string[];
  handover?: HandoverItemInput[];
  /** Explicitly authorize moving queued jobs in successor's read scope. Defaults to false. */
  handoverJobs?: boolean;
}

export interface TransferResult {
  revoked: Appointment;
  appointed: MemberRecord;
  handover: HandoverEntry[];
  movedJobs: number;
}

export interface DeactivateInput {
  employee: string;
  role?: string;
  reason?: string;
}

export interface MembershipOptions {
  /** Org creator identity used when issuing contract appoint/revoke. Defaults to host. */
  creator?: string;
  now?: () => number;
}

interface BindingRow {
  project: string;
  org: string;
  agent: string;
  session: string | null;
  display_name: string;
  scope: string;
  updated_at: number;
}

interface HandoverRow {
  id: number;
  project: string;
  org: string;
  role: string;
  from_agent: string;
  to_agent: string;
  to_generation: number;
  title: string;
  summary: string;
  artifact: string | null;
  authorized_by: string;
  at: number;
}

function normalizeTopics(list: string[] | undefined, fallback: string[]): string[] {
  const src = list ?? fallback;
  return [...new Set(src.map((t) => name(t)))].sort();
}

function normalizeText(value: string, max: number, label: string): string {
  if (typeof value !== "string") throw new ContractError("INVALID_CONTRACT", label + " must be a string");
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max || trimmed.includes("\0"))
    throw new ContractError("INVALID_CONTRACT", "invalid " + label);
  return trimmed;
}

function parseScope(raw: string): MemberScope {
  const parsed = JSON.parse(raw) as Partial<MemberScope>;
  return {
    read: Array.isArray(parsed.read) ? parsed.read : ["room"],
    publish: Array.isArray(parsed.publish) ? parsed.publish : ["room"],
  };
}

function toHandoverEntry(r: HandoverRow): HandoverEntry {
  return {
    id: r.id,
    project: r.project,
    org: r.org,
    role: r.role,
    from: r.from_agent,
    to: r.to_agent,
    generation: r.to_generation,
    title: r.title,
    summary: r.summary,
    artifact: r.artifact,
    authorizedBy: r.authorized_by,
    at: r.at,
  };
}

/**
 * Host-owned cross-session membership manager backed by contracts-v2 appointments.
 *
 * Identity, post, generation and revocation live exclusively in contract_appointments
 * (no duplicate identity table). This layer stores only ephemeral session bindings and
 * host-authorized handover notes in board schema v6.
 */
export class Membership {
  readonly project: string;
  readonly org: string;
  readonly host: string;
  private readonly creator: string;
  private readonly store: Store;
  private readonly clock: () => number;

  constructor(
    readonly board: Board,
    org: string,
    host: string,
    options: MembershipOptions = {},
  ) {
    // Fail fast with SCHEMA_UPGRADE_REQUIRED on v4 boards without implicit migration.
    void board.contracts;
    // v5 (released in v1.0.5) has the contract tables but not member_bindings/member_handovers.
    if (board.schemaVersion < BOARD_MEMBERSHIP_SCHEMA_VERSION)
      throw new ContractError(
        "SCHEMA_UPGRADE_REQUIRED",
        "membership requires board schema v" +
          BOARD_MEMBERSHIP_SCHEMA_VERSION +
          " (current v" +
          board.schemaVersion +
          "); stop writers and run: " +
          migrationCommand(board.storeHandle().path),
      );
    this.project = board.project;
    this.org = name(org);
    this.host = name(host);
    this.creator = name(options.creator ?? host);
    this.store = board.storeHandle();
    this.clock = options.now ?? Date.now;
  }

  private requireHost(actor: string) {
    if (actor !== this.host)
      throw new ContractError("FORBIDDEN", "only host " + this.host + " may modify membership");
  }

  private assertSessionAvailable(session: string, forAgent: string) {
    name(session);
    if (session === this.host)
      throw new ContractError("FORBIDDEN", "session cannot impersonate host");
    const holder = this.store.one<BindingRow>(
      "SELECT * FROM member_bindings WHERE project=? AND org=? AND session=?",
      this.project,
      this.org,
      session,
    );
    if (holder && holder.agent !== forAgent)
      throw new ContractError("STATE_CONFLICT", "session " + session + " is already bound to " + holder.agent);
  }

  private upsertBinding(
    employee: string,
    session: string | null,
    displayName: string,
    scope: MemberScope,
  ) {
    const now = this.clock();
    this.store.run(
      `INSERT INTO member_bindings(project,org,agent,session,display_name,scope,updated_at)
       VALUES (?,?,?,?,?,?,?)
       ON CONFLICT(project,org,agent) DO UPDATE SET
         session=excluded.session,
         display_name=excluded.display_name,
         scope=excluded.scope,
         updated_at=excluded.updated_at`,
      this.project,
      this.org,
      employee,
      session,
      displayName,
      JSON.stringify(scope),
      now,
    );
  }

  private bindingRow(employee: string): BindingRow | null {
    return this.store.one<BindingRow>(
      "SELECT * FROM member_bindings WHERE project=? AND org=? AND agent=?",
      this.project,
      this.org,
      employee,
    );
  }

  private liveAppointmentsFor(employee: string): Appointment[] {
    return this.board.contracts
      .listAppointments(this.project, this.org)
      .filter((a) => a.agent === employee && a.revokedAt === null);
  }

  private hasRoleStates(): boolean {
    return this.store.schemaVersion >= BOARD_RECRUITMENT_SCHEMA_VERSION;
  }

  private activeRoleUnionScope(
    employee: string,
    live: Appointment[],
  ): { scope: MemberScope; activeRoles: Appointment[] } {
    const rows = this.store.all<{
      role: string;
      read_topics: string;
      publish_topics: string;
      paused_at: number | null;
    }>(
      "SELECT role,read_topics,publish_topics,paused_at FROM recruitment_role_states WHERE project=? AND org=? AND agent=?",
      this.project,
      this.org,
      employee,
    );
    const byRole = new Map(rows.map((r) => [r.role, r]));
    const binding = this.bindingRow(employee);
    const fallback = binding ? parseScope(binding.scope) : null;
    const activeRoles: Appointment[] = [];
    const readSet = new Set<string>();
    const pubSet = new Set<string>();
    for (const appt of live) {
      const st = byRole.get(appt.role);
      if (st && st.paused_at !== null) continue;
      activeRoles.push(appt);
      if (st) {
        for (const t of JSON.parse(st.read_topics) as string[]) readSet.add(t);
        for (const t of JSON.parse(st.publish_topics) as string[]) pubSet.add(t);
      } else if (fallback) {
        // Fallback to shared binding scope when a live role lacks a role_states row
        // (prefer under-revoking over mistakenly stripping permissions).
        for (const t of fallback.read) readSet.add(t);
        for (const t of fallback.publish) pubSet.add(t);
      }
    }
    return {
      activeRoles,
      scope: { read: [...readSet].sort(), publish: [...pubSet].sort() },
    };
  }

  /** Atomically appoint an employee to a role and bind an optional live session. */
  join(host: string, input: JoinInput): MemberRecord {
    this.requireHost(host);
    const employee = name(input.employee);
    if (employee === this.host || employee === "operator")
      throw new ContractError("FORBIDDEN", "reserved employee id: " + employee);
    const role = name(input.role);
    const session = input.session !== undefined ? name(input.session) : null;
    const displayName = normalizeText(input.name ?? employee, 120, "name");
    const scope: MemberScope = {
      read: normalizeTopics(input.read, ["room"]),
      publish: normalizeTopics(input.publish, ["room"]),
    };

    const { appt, effectiveScope } = this.store.write(() => {
      if (session !== null) this.assertSessionAvailable(session, employee);
      const appointed = this.board.contracts.appoint({
        v: 2,
        project: this.project,
        org: this.org,
        by: this.creator,
        role,
        agent: employee,
      });
      let nextScope = scope;
      if (this.hasRoleStates()) {
        const now = this.clock();
        this.store.run(
          "INSERT INTO recruitment_role_states(project,org,agent,role,read_topics,publish_topics,paused_at,updated_at) VALUES (?,?,?,?,?,?,NULL,?) ON CONFLICT(project,org,agent,role) DO UPDATE SET read_topics=excluded.read_topics,publish_topics=excluded.publish_topics,paused_at=NULL,updated_at=excluded.updated_at",
          this.project,
          this.org,
          employee,
          role,
          JSON.stringify(scope.read),
          JSON.stringify(scope.publish),
          now,
        );
        nextScope = this.activeRoleUnionScope(employee, this.liveAppointmentsFor(employee)).scope;
      }
      this.upsertBinding(employee, session, displayName, nextScope);
      this.store.record("member.join", employee, role, "gen=" + appointed.generation);
      return { appt: appointed, effectiveScope: nextScope };
    });

    this.board.setGrant({ agent: employee, read: effectiveScope.read, publish: effectiveScope.publish });
    this.board.control(employee, "active");

    return {
      project: this.project,
      org: this.org,
      employee,
      role: appt.role,
      generation: appt.generation,
      session,
      name: displayName,
      read: effectiveScope.read,
      publish: effectiveScope.publish,
      status: "active",
    };
  }

  /** Atomically rebind an active employee to a new process session, preserving subscriptions and generation. */
  reconnect(host: string, input: ReconnectInput): MemberRecord {
    this.requireHost(host);
    const employee = name(input.employee);
    const session = name(input.session);

    const { appt, scope, displayName } = this.store.write(() => {
      const live = this.board.contracts.activeAppointmentForAgent(this.project, this.org, employee);
      if (!live) {
        if (this.board.contracts.hasRevokedOnly(this.project, this.org, employee))
          throw new ContractError("STALE_GENERATION", "employee " + employee + " appointment has been revoked");
        throw new ContractError("FORBIDDEN", "employee " + employee + " has no active appointment");
      }
      this.assertSessionAvailable(session, employee);
      const prev = this.bindingRow(employee);
      const nextScope = prev ? parseScope(prev.scope) : { read: ["room"], publish: ["room"] };
      const nextName =
        input.name !== undefined
          ? normalizeText(input.name, 120, "name")
          : (prev?.display_name ?? employee);
      this.upsertBinding(employee, session, nextName, nextScope);
      this.store.record("member.reconnect", employee, session, "gen=" + live.generation);
      return { appt: live, scope: nextScope, displayName: nextName };
    });

    this.board.setGrant({ agent: employee, read: scope.read, publish: scope.publish });
    this.board.control(employee, "active");
    // Return any in-flight delivery held by the old process so the new session receives it.
    this.board.releaseJobs(employee, "session reconnected");

    return {
      project: this.project,
      org: this.org,
      employee,
      role: appt.role,
      generation: appt.generation,
      session,
      name: displayName,
      read: scope.read,
      publish: scope.publish,
      status: "active",
    };
  }

  /**
   * Atomically hand over a role from one employee to another:
   * - revokes predecessor's generation;
   * - appoints successor at generation + 1 with its own explicit scope;
   * - persists only host-authorized handover entries for the successor's new generation.
   */
  transfer(host: string, input: TransferInput): TransferResult {
    this.requireHost(host);
    const from = name(input.from);
    const to = name(input.to);
    if (from === to) throw new ContractError("INVALID_CONTRACT", "transfer requires a different successor");
    if (to === this.host || to === "operator")
      throw new ContractError("FORBIDDEN", "reserved employee id: " + to);
    const role = name(input.role);
    const session = input.session !== undefined ? name(input.session) : null;
    const displayName = normalizeText(input.name ?? to, 120, "name");
    const scope: MemberScope = {
      read: normalizeTopics(input.read, ["room"]),
      publish: normalizeTopics(input.publish, ["room"]),
    };
    const handoverItems = (input.handover ?? []).map((item) => ({
      title: normalizeText(item.title, 200, "handover title"),
      summary: normalizeText(item.summary, 4096, "handover summary"),
      artifact: item.artifact !== undefined ? normalizeText(item.artifact, 2048, "handover artifact") : null,
    }));

    const {
      revoked,
      appointed,
      fromStillActive,
      fromHasUnpaused,
      fromNextScope,
      toEffectiveScope,
    } = this.store.write(() => {
      const current = this.board.contracts.activeAppointment(this.project, this.org, role);
      if (!current || current.agent !== from)
        throw new ContractError(
          "STALE_GENERATION",
          "employee " + from + " does not hold live appointment for role " + role,
        );
      if (session !== null) this.assertSessionAvailable(session, to);

      const at = this.clock();
      const rev = this.board.contracts.revoke({
        v: 2,
        project: this.project,
        org: this.org,
        by: this.creator,
        role,
        generation: current.generation,
      });

      if (this.hasRoleStates()) {
        this.store.run(
          "DELETE FROM recruitment_role_states WHERE project=? AND org=? AND agent=? AND role=?",
          this.project,
          this.org,
          from,
          role,
        );
      }

      const remaining = this.liveAppointmentsFor(from);
      let fromNext: MemberScope | null = null;
      let fromUnpaused = remaining.length > 0;
      if (!remaining.length) {
        this.store.run(
          "UPDATE member_bindings SET session=NULL,scope=?,updated_at=? WHERE project=? AND org=? AND agent=?",
          JSON.stringify({ read: [], publish: [] }),
          at,
          this.project,
          this.org,
          from,
        );
        fromNext = { read: [], publish: [] };
        sealMemoryInTx(this.store, this.project, this.org, from, host, "transfer:" + role, at);
      } else if (this.hasRoleStates()) {
        const union = this.activeRoleUnionScope(from, remaining);
        fromNext = union.scope;
        fromUnpaused = union.activeRoles.length > 0;
        this.store.run(
          fromUnpaused
            ? "UPDATE member_bindings SET scope=?,updated_at=? WHERE project=? AND org=? AND agent=?"
            : "UPDATE member_bindings SET session=NULL,scope=?,updated_at=? WHERE project=? AND org=? AND agent=?",
          JSON.stringify(fromNext),
          at,
          this.project,
          this.org,
          from,
        );
      }

      const next = this.board.contracts.appoint({
        v: 2,
        project: this.project,
        org: this.org,
        by: this.creator,
        role,
        agent: to,
      });
      let toScope = scope;
      if (this.hasRoleStates()) {
        this.store.run(
          "INSERT INTO recruitment_role_states(project,org,agent,role,read_topics,publish_topics,paused_at,updated_at) VALUES (?,?,?,?,?,?,NULL,?) ON CONFLICT(project,org,agent,role) DO UPDATE SET read_topics=excluded.read_topics,publish_topics=excluded.publish_topics,paused_at=NULL,updated_at=excluded.updated_at",
          this.project,
          this.org,
          to,
          role,
          JSON.stringify(scope.read),
          JSON.stringify(scope.publish),
          at,
        );
        toScope = this.activeRoleUnionScope(to, this.liveAppointmentsFor(to)).scope;
      }
      this.upsertBinding(to, session, displayName, toScope);

      for (const h of handoverItems) {
        this.store.run(
          `INSERT INTO member_handovers(
             project,org,role,from_agent,to_agent,to_generation,title,summary,artifact,authorized_by,at
           ) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
          this.project,
          this.org,
          role,
          from,
          to,
          next.generation,
          h.title,
          h.summary,
          h.artifact,
          host,
          at,
        );
      }
      appendHandoverChecklistInTx(this.store, {
        project: this.project,
        org: this.org,
        role,
        fromAgent: from,
        toAgent: to,
        toGeneration: next.generation,
        authorizedBy: host,
        reason: "transfer",
        now: at,
      });
      this.store.record(
        "member.transfer",
        to,
        role,
        from + "#" + rev.generation + "->" + to + "#" + next.generation,
      );
      return {
        revoked: rev,
        appointed: next,
        fromStillActive: remaining.length > 0,
        fromHasUnpaused: fromUnpaused,
        fromNextScope: fromNext,
        toEffectiveScope: toScope,
      };
    });

    this.board.setGrant({ agent: to, read: toEffectiveScope.read, publish: toEffectiveScope.publish });
    this.board.control(to, "active");

    let movedJobs = 0;
    if (input.handoverJobs === true) {
      movedJobs = this.board.handoverJobs(from, to, "post handover");
    }
    this.board.releaseJobs(from, "post handover");
    if (fromNextScope !== null) {
      this.board.setGrant({ agent: from, read: fromNextScope.read, publish: fromNextScope.publish });
    }
    if (!fromStillActive) {
      this.board.control(from, "offline");
    } else if (!fromHasUnpaused) {
      this.board.control(from, "paused");
    }

    return {
      revoked,
      appointed: {
        project: this.project,
        org: this.org,
        employee: to,
        role: appointed.role,
        generation: appointed.generation,
        session,
        name: displayName,
        read: toEffectiveScope.read,
        publish: toEffectiveScope.publish,
        status: "active",
      },
      handover: this.handoverFor(to),
      movedJobs,
    };
  }

  /** Atomically revoke an employee's role(s), unbind session when off-post, and return queued work. */
  deactivate(host: string, input: DeactivateInput): Appointment[] {
    this.requireHost(host);
    const employee = name(input.employee);
    const roleFilter = input.role !== undefined ? name(input.role) : undefined;
    const reason = input.reason ? normalizeText(input.reason, 200, "reason") : "deactivated";

    const { revoked, stillActive, nextScope, hasUnpaused } = this.store.write(() => {
      const targets = this.liveAppointmentsFor(employee).filter(
        (a) => roleFilter === undefined || a.role === roleFilter,
      );
      if (!targets.length) {
        if (this.board.contracts.hasRevokedOnly(this.project, this.org, employee))
          throw new ContractError("STALE_GENERATION", "employee " + employee + " is already revoked");
        throw new ContractError("UNKNOWN_AGENT", "employee " + employee + " has no active appointment");
      }
      const list: Appointment[] = [];
      for (const appt of targets) {
        list.push(
          this.board.contracts.revoke({
            v: 2,
            project: this.project,
            org: this.org,
            by: this.creator,
            role: appt.role,
            generation: appt.generation,
          }),
        );
      }
      if (this.hasRoleStates()) {
        for (const appt of list) {
          this.store.run(
            "DELETE FROM recruitment_role_states WHERE project=? AND org=? AND agent=? AND role=?",
            this.project,
            this.org,
            employee,
            appt.role,
          );
        }
      }
      const remaining = this.liveAppointmentsFor(employee);
      let nextScope: MemberScope | null = null;
      let hasUnpaused = remaining.length > 0;
      if (!remaining.length) {
        this.store.run(
          "UPDATE member_bindings SET session=NULL,updated_at=? WHERE project=? AND org=? AND agent=?",
          this.clock(),
          this.project,
          this.org,
          employee,
        );
        sealMemoryInTx(this.store, this.project, this.org, employee, host, reason, this.clock());
      } else if (this.hasRoleStates()) {
        const union = this.activeRoleUnionScope(employee, remaining);
        nextScope = union.scope;
        hasUnpaused = union.activeRoles.length > 0;
        this.store.run(
          hasUnpaused
            ? "UPDATE member_bindings SET scope=?,updated_at=? WHERE project=? AND org=? AND agent=?"
            : "UPDATE member_bindings SET session=NULL,scope=?,updated_at=? WHERE project=? AND org=? AND agent=?",
          JSON.stringify(nextScope),
          this.clock(),
          this.project,
          this.org,
          employee,
        );
      }
      this.store.record("member.deactivate", employee, roleFilter ?? "*", reason);
      return { revoked: list, stillActive: remaining.length > 0, nextScope, hasUnpaused };
    });

    if (nextScope !== null) {
      this.board.setGrant({ agent: employee, read: nextScope.read, publish: nextScope.publish });
    }
    this.board.releaseJobs(employee, reason);
    if (!stillActive) {
      this.board.control(employee, "offline");
    } else if (!hasUnpaused) {
      this.board.control(employee, "paused");
    }
    return revoked;
  }

  /**
   * Authenticate a session strictly by (project, org, session) binding AND live contract appointment.
   * Never matches by display name (blocks same-name impersonation) and never crosses projects.
   */
  authenticate(session: string): ActivePeer {
    this.board.contracts.requireSchema();
    const s = name(session);
    const binding = this.store.one<BindingRow>(
      "SELECT * FROM member_bindings WHERE project=? AND org=? AND session=?",
      this.project,
      this.org,
      s,
    );
    if (!binding)
      throw new ContractError("FORBIDDEN", "session " + s + " is not bound in project " + this.project);
    const liveList = this.liveAppointmentsFor(binding.agent);
    if (!liveList.length)
      throw new ContractError(
        "STALE_GENERATION",
        "employee " + binding.agent + " appointment has been revoked",
      );
    let live = liveList[0]!;
    let scope = parseScope(binding.scope);
    if (this.hasRoleStates()) {
      const union = this.activeRoleUnionScope(binding.agent, liveList);
      if (!union.activeRoles.length)
        throw new ContractError("FORBIDDEN", "employee " + binding.agent + " is paused");
      live = union.activeRoles[0]!;
      scope = union.scope;
    }
    return {
      employee: binding.agent,
      role: live.role,
      generation: live.generation,
      session: s,
      name: binding.display_name,
      read: scope.read,
      publish: scope.publish,
    };
  }

  assertRead(peer: ActivePeer, topics: string[]) {
    for (const t of topics) {
      if (!peer.read.includes(t))
        throw new ContractError("FORBIDDEN", "employee " + peer.employee + " cannot read topic " + t);
    }
  }

  assertPublish(peer: ActivePeer, topic: string) {
    if (!peer.publish.includes(topic))
      throw new ContractError("FORBIDDEN", "employee " + peer.employee + " cannot publish topic " + topic);
  }

  /** Return only host-authorized handover entries matching the employee's current live generation(s). */
  handoverFor(employee: string): HandoverEntry[] {
    this.board.contracts.requireSchema();
    const who = name(employee);
    const live = this.liveAppointmentsFor(who);
    if (!live.length) return [];
    const allowed = new Set(live.map((a) => a.role + "#" + a.generation));
    return this.store
      .all<HandoverRow>(
        "SELECT * FROM member_handovers WHERE project=? AND org=? AND to_agent=? ORDER BY id ASC",
        this.project,
        this.org,
        who,
      )
      .filter((r) => allowed.has(r.role + "#" + r.to_generation))
      .map(toHandoverEntry);
  }

  /** All currently active session-bound peers in this project and org. */
  activePeers(): ActivePeer[] {
    this.board.contracts.requireSchema();
    const bindings = this.store.all<BindingRow>(
      "SELECT * FROM member_bindings WHERE project=? AND org=? AND session IS NOT NULL ORDER BY agent",
      this.project,
      this.org,
    );
    const out: ActivePeer[] = [];
    for (const b of bindings) {
      if (!b.session) continue;
      const live = this.board.contracts.activeAppointmentForAgent(this.project, this.org, b.agent);
      if (!live) continue;
      const scope = parseScope(b.scope);
      out.push({
        employee: b.agent,
        role: live.role,
        generation: live.generation,
        session: b.session,
        name: b.display_name,
        read: scope.read,
        publish: scope.publish,
      });
    }
    return out;
  }

  /** Full appointment history from contracts-v2 for this org. */
  appointments(): Appointment[] {
    return this.board.contracts.listAppointments(this.project, this.org);
  }
}
