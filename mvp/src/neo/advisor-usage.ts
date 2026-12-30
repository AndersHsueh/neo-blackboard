import type { UsageReceipt } from "../types";
import type { ModelPolicy } from "../policy";

interface Usage {
  prompt_tokens?: number;
  completion_tokens?: number;
}
interface AgentLike {
  consultAdvisor(): Promise<string>;
  recordUsage(usage: Usage): void;
}

/** Capture advisor-only usage without changing Neo or attributing it to the main model. */
export function trackAdvisorUsage(agent: AgentLike, policy: ModelPolicy) {
  let active = 0;
  let calls = 0;
  let recorded = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  const consult = agent.consultAdvisor;
  const record = agent.recordUsage;
  const descriptors = {
    consult: Object.getOwnPropertyDescriptor(agent, "consultAdvisor"),
    record: Object.getOwnPropertyDescriptor(agent, "recordUsage"),
  };
  agent.consultAdvisor = async function () {
    calls++;
    active++;
    try {
      return await consult.apply(agent);
    } finally {
      active--;
    }
  };
  agent.recordUsage = function (usage: Usage) {
    if (active > 0) {
      if (
        Number.isSafeInteger(usage.prompt_tokens) &&
        Number.isSafeInteger(usage.completion_tokens) &&
        usage.prompt_tokens! >= 0 &&
        usage.completion_tokens! >= 0
      ) {
        recorded++;
        promptTokens += usage.prompt_tokens!;
        completionTokens += usage.completion_tokens!;
      }
    }
    return record.call(agent, usage);
  };
  const restore = (key: "consultAdvisor" | "recordUsage", descriptor?: PropertyDescriptor) => {
    if (descriptor) Object.defineProperty(agent, key, descriptor);
    else delete (agent as Partial<AgentLike>)[key];
  };
  return {
    result(): Partial<UsageReceipt> {
      if (calls === 0) return { advisorUnused: true };
      if (recorded !== calls) return {};
      return {
        advisorUsage: {
          promptTokens,
          completionTokens,
          provider: policy.advisorProvider,
          model: policy.advisorModel,
        },
      };
    },
    stop() {
      restore("consultAdvisor", descriptors.consult);
      restore("recordUsage", descriptors.record);
    },
  };
}
