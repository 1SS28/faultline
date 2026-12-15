#!/usr/bin/env node
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { faultKinds, parseFaultFlag, parsePlan, planTools, type Plan } from './plan.js';
import { createFaultProxy, formatReport } from './proxy.js';
import { runSteps } from './steps.js';
import { connectRemote, connectUpstream } from './upstream.js';
import { fail, isRecord, said } from './util.js';

const usage = `faultline-mcp-proxy: break an MCP server's tool calls on purpose, then check what it really did

  faultline-mcp-proxy [options] -- <server command> [server args...]
  faultline-mcp-proxy [options] --url https://server.example/mcp [--bearer-env NAME]

Options:
  --fault <tool>:<kind>[@calls]  Break a tool. Repeatable. Calls count from 1, default 1 (example: create_issue:timeout-after-commit@1,2)
  --config <file.json>           A plan with "faults", "checks", "trace", "setup", "cleanup" and "surface"
  --report <file.json>           Write the trace and check results here when the session ends
  --surface <how>                tool-error (default) or protocol-error
  --url <address>                A server reached over HTTP, in place of a command
  --bearer-env <NAME>            The environment variable that holds that server's token
  --help

Kinds: ${faultKinds.join(', ')}

Tool calls still reach the real server. Point it at a test account.`;

// the token is named, never given, so it stays out of the command line. a server that repeats it back doesn't get it printed or saved
let bearer: string | undefined;
const clean = (text: string) => bearer ? text.split(bearer).join('<the token>') : text;
// stdout carries the protocol, so everything for people goes to stderr
const say = (line: string) => process.stderr.write(`${clean(line)}\n`);

async function readPlan(): Promise<{ plan: Plan; report?: string; command?: string; args: string[]; url?: string } | undefined> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      fault: { type: 'string', multiple: true }, config: { type: 'string' }, report: { type: 'string' },
      surface: { type: 'string' }, url: { type: 'string' }, 'bearer-env': { type: 'string' }, help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) return undefined;
  const [command, ...args] = positionals;
  if (values.url ? command : !command) throw new Error('Give the server command after "--", or its address with --url, not both');
  const named = values['bearer-env'];
  if (named && !values.url) throw new Error('--bearer-env goes with --url. A server started here reads its own environment');
  if (named) bearer = process.env[named] || fail(`--bearer-env: the environment has no ${named}`);
  const file: unknown = values.config ? JSON.parse(await readFile(values.config, 'utf8')) : {};
  const flags = (values.fault ?? []).map(parseFaultFlag);
  // the file and the flags are one plan: a flag can collide with a fault in the file, or be the write a stale-read in it runs behind.
  // anything that isn't a plan with a list of faults goes through as it is, for parsePlan to refuse
  const plain = isRecord(file) ? file : undefined;
  const merged = plain && (plain.faults === undefined || Array.isArray(plain.faults))
    ? { ...plain, faults: [...plain.faults ?? [], ...flags], ...(values.surface && { surface: values.surface }) } : file;
  // "task" and "system" belong to the runner, which shares this file format
  const plan = parsePlan(merged, ['report', 'task', 'system']);
  return { plan, report: values.report ?? (typeof plain?.report === 'string' ? plain.report : undefined), command, args, url: values.url };
}

let input: Awaited<ReturnType<typeof readPlan>>;
try {
  input = await readPlan();
} catch (error) {
  say(`faultline-mcp-proxy: ${said(error)}\n\n${usage}`);
  process.exit(2);
}
if (!input) {
  say(usage);
  process.exit(0);
}
const { plan, report: reportPath, command, args, url } = input;

const upstream = await (url ? connectRemote(url, { bearer }) : connectUpstream(command!, args)).catch((error: unknown) => {
  say(`faultline-mcp-proxy: could not reach the server: ${said(error)}`);
  process.exit(2);
});
const proxy = createFaultProxy({ upstream, faults: plan.faults, surface: plan.surface });
// closed first, so a server started here that outlives its input is stopped and not left running
const leave = async (code: number): Promise<never> => {
  await upstream.close().catch(() => undefined);
  process.exit(code);
};

// a misspelled tool name would otherwise never fire and look like a clean run
const known = new Set((await proxy.listTools()).map(tool => tool.name));
const unknown = planTools(plan).filter(name => !known.has(name));
if (unknown.length) {
  say(`faultline-mcp-proxy: the server has no tool named ${unknown.join(', ')}. Its tools: ${[...known].join(', ')}`);
  await leave(2);
}
try {
  await runSteps(upstream, plan.setup);
} catch (error) {
  say(`faultline-mcp-proxy: setup failed: ${said(error)}`);
  await leave(2);
}

let finishing: Promise<never> | undefined;
/** Runs once when the agent disconnects: checks the server's state and the trace, reports, and exits 1 if a check failed. */
const finish = () => finishing ??= (async () => {
  // a write held back for a stale read goes to the server before anything is counted or cleaned up
  await proxy.settle();
  for (const check of plan.checks) await proxy.check(check);
  for (const check of plan.trace) proxy.checkTrace(check);
  const report = proxy.report();
  say(formatReport(report));
  // nothing was checked and a fault never fired: the session tested nothing, which must not look like success
  const untested = report.status === 'unchecked' && proxy.unusedFaults().length > 0;
  if (untested) say(`Never reached: ${proxy.unusedFaults().join(', ')}`);
  let saved = true;
  if (reportPath) {
    try {
      await mkdir(dirname(reportPath), { recursive: true });
      // an address can carry a key in its path or query, so only where the server is goes into the report
      await writeFile(reportPath, clean(JSON.stringify({ server: url ? new URL(url).origin : [command, ...args].join(' '), faults: plan.faults, ...report }, null, 2)));
      say(`Saved report: ${reportPath}`);
    } catch (error) {
      // the cleanup below still has to run, or the test data stays on the server
      saved = false;
      say(`Could not save the report to ${reportPath}: ${said(error)}`);
    }
  }
  let cleaned = true;
  try {
    // again, for a write an agent that was still connected made after the checks began
    await proxy.settle();
    const calls = await runSteps(upstream, plan.cleanup);
    if (plan.cleanup.length) say(`Cleanup made ${calls} call${calls === 1 ? '' : 's'}`);
  } catch (error) {
    cleaned = false;
    say(`Cleanup failed: ${said(error)}`);
  }
  return leave(report.status === 'failed' || untested || !saved || !cleaned ? 1 : 0);
})();

upstream.onclose = () => {
  if (finishing) return;
  say(`faultline-mcp-proxy: the server ${url ? 'closed the connection' : 'exited'}`);
  process.exit(1);
};
// the stdio transport doesn't report a closed stdin, which is how an MCP client hangs up
process.stdin.on('end', finish);
process.stdin.on('close', finish);
process.on('SIGINT', finish);
process.on('SIGTERM', finish);
// said last: a host that stops it on seeing this still gets the report and the cleanup
if (plan.faults.length) say(`faultline-mcp-proxy: breaking ${plan.faults.map(fault => `${fault.tool} (${fault.kind})`).join(', ')}. Tool calls still reach the real server, so use a test account.`);

await proxy.server().connect(new StdioServerTransport());
