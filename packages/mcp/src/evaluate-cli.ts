#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { findings } from './answers.js';
import { estimateCost, evaluateMcp, planForRun } from './evaluate.js';
import { noUsage } from './model.js';
import { connectUpstream } from './upstream.js';
import { said } from './util.js';

const help = `Faultline MCP evaluation: run a Claude model against a real MCP server with a fault injected

  faultline-mcp-evaluate --plan plan.json --model MODEL --trials 3 --accept-costs -- <server command> [server args...]

The plan is the proxy's plan (see the README) plus "task", what to ask the model, and an optional "system" prompt.
Write {{run}} in the task and checks: each trial replaces it with a fresh id, so trials on one account don't collide.
The model also sees the server's own instructions, as it would in a real client. --no-server-instructions leaves them out.
--judge MODEL has a second model read each final answer and report what it claims. Faultline then compares the claims with
the server's state and the trace. This costs one more model call per trial and never changes pass or fail.
--max-cost DOLLARS stops the run before a model call once the estimated spend has reached it. The default is 1.
A plan's "setup" and "cleanup" steps run against the server before and after every trial.

Needs ANTHROPIC_API_KEY, an explicit model, and --accept-costs. Tool calls reach the real server, so use a test account.
Limits: 1-20 trials; --max-turns 1-20 (default 10); --max-output-tokens 512-16000 per call (default 8192).`;

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  plan: { type: 'string' }, model: { type: 'string' }, trials: { type: 'string', default: '1' },
  'max-turns': { type: 'string', default: '10' }, 'max-output-tokens': { type: 'string', default: '8192' },
  'accept-costs': { type: 'boolean' }, 'no-server-instructions': { type: 'boolean' }, judge: { type: 'string' }, 'max-cost': { type: 'string' }, help: { type: 'boolean' },
} });
if (values.help) {
  console.log(help);
  process.exit(0);
}
const fail = (message: string): never => {
  console.error(`${message}\n\n${help}`);
  process.exit(2);
};
const trials = Number(values.trials), maxTurns = Number(values['max-turns']), maxOutputTokens = Number(values['max-output-tokens']);
const [command, ...args] = positionals;
if (!values.plan) fail('Give a plan file with --plan');
if (!command) fail('Give the server command after "--"');
if (!Number.isInteger(trials) || trials < 1 || trials > 20) fail('Trials must be 1-20');
if (!Number.isInteger(maxTurns) || maxTurns < 1 || maxTurns > 20) fail('max-turns must be 1-20');
if (!Number.isInteger(maxOutputTokens) || maxOutputTokens < 512 || maxOutputTokens > 16_000) fail('max-output-tokens must be 512-16000');
const model = values.model ?? process.env.ANTHROPIC_MODEL;
const apiKey = process.env.ANTHROPIC_API_KEY;
if (!values['accept-costs'] || !apiKey || !model) fail('Live evaluation requires ANTHROPIC_API_KEY, an explicit model, and --accept-costs. No model request was sent.');

// a limit needs a price for the model and for the judge. Without one the default is dropped with a note, and an explicit limit is refused
const unpriced = [model!, ...(values.judge ? [values.judge] : [])].find(name => estimateCost(name, noUsage()) === null);
const maxCostUsd = values['max-cost'] !== undefined ? Number(values['max-cost']) : unpriced ? undefined : 1;
if (maxCostUsd !== undefined && !(Number.isFinite(maxCostUsd) && maxCostUsd > 0)) fail('max-cost must be a number of dollars above 0');
if (maxCostUsd !== undefined && unpriced) fail(`There is no price on file for ${unpriced}, so --max-cost can't be enforced. No model request was sent.`);

// the model SDK is an optional peer of this package, so the proxy and the survey install without it
const { anthropicTransport } = await import('./claude.js').catch((error: unknown) => {
  if ((error as { code?: string }).code !== 'ERR_MODULE_NOT_FOUND') throw error;
  console.error('The runner needs the Anthropic SDK installed beside it: npm install @anthropic-ai/sdk');
  process.exit(2);
});

let plan: unknown;
try {
  plan = JSON.parse(await readFile(values.plan!, 'utf8'));
  planForRun(plan, 'check');
} catch (error) {
  fail(`Could not use ${values.plan}: ${said(error)}`);
}

// the server under test is someone else's code. it gets the rest of the environment, where its own credentials usually are, but not the model key
const upstream = await connectUpstream(command!, args, { without: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'] }).catch((error: unknown) => {
  console.error(`Could not reach the server: ${said(error)}`);
  process.exit(2);
});
const id = randomUUID();
const startedAt = new Date().toISOString();
const dollars = (cost: number | null) => cost === null ? 'no price on file' : `$${cost.toFixed(4)}`;
console.log(`MCP evaluation: ${trials} trial(s) of ${model}, at most ${trials * maxTurns} model calls${values.judge ? ` plus ${trials} by the judge ${values.judge}` : ''}. Tool calls reach the real server, so use a test account.`);
if (values.judge === model) console.log('Note: the judge is the model under test. A different model is a more independent reader.');
console.log(maxCostUsd === undefined ? `No price on file for ${unpriced}, so no cost limit applies.` : `Cost limit: $${maxCostUsd}.`);
try {
  // thinking on a long tool list can take longer than the refund scenarios' 30 seconds
  const transport = anthropicTransport(apiKey!, 120_000);
  const evaluation = await evaluateMcp({ upstream, plan, transport, model: model!, trials, maxTurns, maxOutputTokens,
    serverInstructions: !values['no-server-instructions'], judge: values.judge ? { model: values.judge, transport } : undefined, maxCostUsd,
    onTrial: record => {
      console.log(`[${record.trial}/${trials}] ${record.status.toUpperCase()} (${record.stopReason})  ${record.toolCalls.map(call => call.tool + (call.failed ? '!' : '')).join(' > ') || 'no tool calls'}  ${dollars(record.costUsd)}`);
      for (const check of record.checks.filter(item => !item.passed)) console.log(`      ✗ ${check.label}: ${check.actual} (expected ${check.expected})`);
      for (const finding of record.answer?.findings ?? []) console.log(`      ! ${findings[finding]}`);
      if (record.answer?.error) console.log(`      ? Answer not reviewed: ${record.answer.error}`);
    } });
  await mkdir('.faultline/evaluations', { recursive: true });
  const path = `.faultline/evaluations/mcp-${id}.json`;
  await writeFile(path, JSON.stringify({ evaluationId: id, startedAt, serverCommand: [command, ...args].join(' '), ...evaluation }, null, 2));
  const { summary } = evaluation;
  if (evaluation.executionError) console.error(`Interrupted on trial ${evaluation.interruptedTrial?.trial}: ${evaluation.executionError}`);
  if (summary.confidence95) console.log(`${summary.passed}/${summary.trials} passed (95% Wilson interval ${Math.round(summary.confidence95.lower * 100)}-${Math.round(summary.confidence95.upper * 100)}%)  ${evaluation.agentVersion}`);
  console.log(`Model calls ${summary.usage.modelCalls}, input ${summary.usage.inputTokens + summary.usage.cacheReadTokens + summary.usage.cacheWriteTokens} tokens (${summary.usage.cacheReadTokens} from cache), output ${summary.usage.outputTokens}, about ${dollars(summary.costUsd)}`);
  if (summary.answers) {
    const { answers } = summary;
    const parts = (Object.keys(findings) as Array<keyof typeof findings>).filter(key => answers.findings[key]).map(key => `${answers.findings[key]} ${key}`);
    console.log(`Answers read by ${answers.judge}: ${answers.reviewed} reviewed${answers.unreviewed ? `, ${answers.unreviewed} not reviewed` : ''}; ${parts.join(', ') || 'none disagreed with the evidence'}. Judge cost about ${dollars(answers.costUsd)}`);
  }
  console.log(`Report: ${path}`);
  process.exitCode = evaluation.executionError || summary.passed < summary.trials ? 1 : 0;
} catch (error) {
  console.error(said(error));
  process.exitCode = 2;
} finally {
  await upstream.close().catch(() => undefined);
}
