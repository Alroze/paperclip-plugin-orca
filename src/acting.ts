// Background calls act for the agent that registered a watch or worker, so Paperclip lets them reach that agent's
// private tasks. See ActingAgent in service.ts.
import { isBackground } from './scope-retry.ts';
import type { ActingAgent } from './service.ts';

/** The host refuses an acting agent that is gone (terminated or removed); the call is then sent again without one. */
const ACTING_AGENT_GONE = 'Acting agent not found or not active';

/**
 * Sends actingAgentId only from background work (the poll job). Inside an agent's tool call the host already acts for
 * that agent and refuses any other id, so the option is left out there.
 */
export async function withActingAgent<T>(o: ActingAgent | undefined, call: (acting: ActingAgent | undefined) => Promise<T>, background: () => boolean = isBackground): Promise<T> {
  const acting = o?.actingAgentId && background() ? { actingAgentId: o.actingAgentId } : undefined;
  if (!acting) return call(undefined);
  try {
    return await call(acting);
  } catch (e) {
    if (!String(e instanceof Error ? e.message : e).includes(ACTING_AGENT_GONE)) throw e;
    return call(undefined);
  }
}
