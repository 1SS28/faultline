/**
 * Faultline MCP proxy. Licensed under the Apache License, Version 2.0; see LICENSE.
 *
 * Sits between an agent and an MCP server, breaks chosen tool calls on purpose, then asks the
 * server what it really holds. See README.md.
 */
export { faultKinds, parseFaultFlag, parsePlan, planTools, surfaces, traceCounts, type FaultKind, type FaultSpec, type Plan, type StateCheck, type Step, type Surface, type TraceCheck, type TraceCount } from './plan.js';
export { createFaultProxy, formatReport, type FaultProxy, type Report } from './proxy.js';
export { runSteps } from './steps.js';
export { readTrace } from './trace.js';
export { connectRemote, connectUpstream, serverEnv, VERSION } from './upstream.js';
