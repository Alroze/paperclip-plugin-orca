// Background calls act for the agent that registered a watch or worker, so Paperclip lets them reach that agent's
// private tasks. See ActingAgent in service.ts.
import { isBackground } from './scope-retry.ts';
import type { ActingAgent } from './service.ts';

/** The host's refusal of an acting agent that is gone (terminated or removed). */
export const ACTING_AGENT_GONE = 'Acting agent not found or not active';

export function isActingAgentGone(e: unknown): boolean {
  return String(e instanceof Error ? e.message : e).includes(ACTING_AGENT_GONE);
}

/**
 * Sends actingAgentId only from background work (the poll job). Inside an agent's tool call the host already acts for
 * that agent and refuses any other id, so the option is left out there.
 */
export function withActingAgent<T>(o: ActingAgent | undefined, call: (acting: ActingAgent | undefined) => Promise<T>, background: () => boolean = isBackground): Promise<T> {
  return call(o?.actingAgentId && background() ? { actingAgentId: o.actingAgentId } : undefined);
}
