// One wording for a key's monthly budget, used by every form and table that
// shows it. The number is stored and returned by
// GET /api/harnesses/:id/policy?action=budget-check, but nothing Swarm Map
// ships acts on that answer, so no label may suggest a cap. The limit that is
// enforced is each Hermes agent's daily limit, set on the agent's Settings tab.
export const BUDGET_LABEL = 'Budget ($/mo, not enforced)'
export const BUDGET_HINT =
  'A label for your own tracking only. Nothing stops or slows an agent that spends more than this. ' +
  'The limit that is enforced is each agent’s daily limit, under Settings → Daily limits on the agent’s page.'
