// run from a folder where the packed faultline-sdk is installed. plain JavaScript, so it runs on every Node the package claims
import assert from 'node:assert/strict';
import { createLab, faults, formatResult } from 'faultline-sdk';

const outbox = [];
const lab = createLab();
const send = lab.tool('send_email', async to => { outbox.push(to); return { sent: true }; }, faults.timeoutAfterCommit());
// a caller that tries again without looking
await send('customer@example.com').catch(() => send('customer@example.com'));
lab.check('Customer gets exactly one email', outbox.length === 1, { expected: '1', actual: String(outbox.length) });
const result = lab.result();
assert.equal(result.status, 'failed', formatResult(result));
assert.match(formatResult(result), /✗ Customer gets exactly one email: 2 \(expected 1\)/);
console.log(`faultline-sdk on Node ${process.versions.node}: ok`);
