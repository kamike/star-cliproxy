#!/usr/bin/env node
// Isolated fixture only. No prompts, system text, keys or environment in the trace.
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('mock Claude Code');
  process.exit(0);
}
const trace = path.join(process.cwd(), 'argv.jsonl');
fs.appendFileSync(trace, JSON.stringify(args.flatMap((v, i) =>
  v === '--model' ? [[v, args[i + 1]]] : [])) + '\n');
const scenario = fs.readFileSync(0, 'utf8').trim().split(' ').pop();
const emit = data => console.log(JSON.stringify(data));
const done = { type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', result: '' };
const tool = { type: 'tool_use', id: 't1', name: 'weather', input: { city: 'NY' } };
const assistant = block => emit({ type: 'assistant', message: { content: [block] } });
const fail = code => {
  console.error('PRIVATE_STDERR');
  emit({ ...done, is_error: true, error: code, result: 'PRIVATE_ERROR' });
};
switch (scenario) {
  case 'check-librechat': {
    const system = args[args.indexOf('--system-prompt') + 1];
    emit({ ...done, result: system === 'existing\n\nfixture-text-policy' ? 'combined' : 'ordinary' });
    break;
  }
  case 'hang': setTimeout(() => {}, 60000); break;
  case 'empty': emit(done); break;
  case 'nothing': break;
  case 'malformed': console.log('PRIVATE_ERROR'); break;
  case 'terminal': emit({ ...done, subtype: 'error_during_execution', errors: ['PRIVATE_ERROR'] }); break;
  case 'denied': fail('permission_error'); break;
  case 'unsupported': fail('model_not_found'); break;
  case 'limited': fail('rate_limit'); break;
  case 'auth': fail('authentication_failed'); break;
  case 'down': fail('server_error'); break;
  case 'late': case 'cut':
    assistant({ type: 'text', text: 'partial' });
    if (scenario === 'late') fail('server_error');
    break;
  case 'exit': emit({ ...done, result: 'discard' }); process.exitCode = 7; break;
  case 'structured': emit({ ...done, structured_output: { ok: true } }); break;
  case 'length': emit({ ...done, stop_reason: 'max_tokens' }); break;
  case 'tool':
    if (args.includes('stream-json')) assistant(tool);
    emit({ ...done, stop_reason: 'tool_use', content: [tool] });
    break;
  default:
    if (args.includes('stream-json')) assistant({ type: 'text', text: 'mock-ok' });
    emit({ ...done, result: 'mock-ok' });
}
