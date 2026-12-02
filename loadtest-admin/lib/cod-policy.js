// The ONE place that decides where COD order placement + cancellation may run. Imported by the server (validation, orchestration)
// and by the browser worker, so a direct API request, an old dashboard or a hand-made job cannot get around it.
// Allow-list (not a block-list): any scenario added in the future (e.g. penetration) is refused until it is deliberately added here.
export const COD_SCENARIOS = Object.freeze(['low', 'threshold']);
export const COD_MAX_USERS = 5;   // hard ceiling: MAX_COD_USERS can lower it, never raise it
export const COD_SCENARIO_ERROR = 'COD order placement and cancellation are allowed only in Low and Threshold scenarios.';
export const codScenarioAllowed = (scenario) => typeof scenario === 'string' && COD_SCENARIOS.includes(scenario);
export const codMaxUsers = (configured) => Math.max(1, Math.min(Number(configured) || COD_MAX_USERS, COD_MAX_USERS));
