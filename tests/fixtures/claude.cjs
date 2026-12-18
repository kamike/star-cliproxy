#!/usr/bin/env node
// Isolated fixture only. No prompts, system text, keys or environment in the trace.
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('mock Claude Code');
  process.exit(0);
}
if (args.includes('--input-format') && args.includes('stream-json')) {
  const lines = require('node:readline').createInterface({input: process.stdin});
  lines.on('line', line => {
    const msg = JSON.parse(line);
    if (msg.type === 'control_request' && msg.request?.subtype === 'get_usage') {
      if (!args.includes('--no-session-persistence') || !args.includes('--safe-mode')
          || !args.includes('--strict-mcp-config') || args[args.indexOf('--tools') + 1] !== ''
          || args[args.indexOf('--output-format') + 1] !== 'stream-json') process.exit(2);
      fs.appendFileSync('usage-calls.jsonl', JSON.stringify(msg.request) + '\n');
      const payload = JSON.parse(fs.readFileSync('usage.json', 'utf8'));
      if (msg.request.skip_behaviors) payload.behaviors = null;
      console.log(JSON.stringify({type: 'system', private: 'do-not-forward'}));
      console.log(JSON.stringify({type: 'control_response', response: {
        request_id: msg.request_id, subtype: 'success', response: payload,
      }}));
      return;
    }
    if (msg.type === 'user') {
      if (msg.message.role !== 'user' || !args.includes('--verbose')
          || args[args.indexOf('--output-format') + 1] !== 'stream-json'
          || !args.includes('--no-session-persistence') || args.includes('-')
          || args[args.indexOf('--tools') + 1] !== '') process.exit(2);
      if (args.includes('--json-schema')) {
        if (!args.includes('--safe-mode') || !args.includes('--strict-mcp-config') ||
            args[args.indexOf('--mcp-config') + 1] !== '{"mcpServers":{}}') process.exit(3);
        const parts = msg.message.content;
        const {tools} = JSON.parse(parts[0].text);
        const text = parts.slice(1).map(p => p.text).join('');
        const calls = [];
        let content = 'mock-ok';
        if (text.includes('fixture-result')) {
          content = JSON.stringify(parts.slice(1));
        } else if (text.includes('fixture-request')) {
          for (const t of tools) {
            const name = text.includes('wrong-name') ? 'Bash' : t.function.name;
            const input = name.startsWith('write_file') ? {path:'目录/a b.txt',content:'一行\n"二"\\三'} :
              {program:'fixture',args:text.includes('bad-type') ? '[]' : ['a b','--text=你好','"','#&$',''],cwd:'/tmp/a b'};
            calls.push({name,input});
          }
          content = '';
        }
        const structured_output = {response_type:calls.length ? 'tool_calls' : 'message',content,tool_calls:calls};
        console.log(JSON.stringify({type:'assistant',message:{content:[{type:'tool_use',name:'StructuredOutput',id:'internal',input:structured_output}]}}));
        console.log(JSON.stringify({type:'result',subtype:'success',structured_output,stop_reason:'end_turn'}));
        return;
      }
      const summary = msg.message.content.map(p => p.type === 'text' ? p.text :
        [p.type, p.source.type, p.source.media_type, require('node:crypto').createHash('sha256')
          .update(Buffer.from(p.source.data, 'base64')).digest('hex')]);
      console.log(JSON.stringify({type: 'assistant', message: {content: [{type:'text',text:JSON.stringify(summary)}]}}));
      console.log(JSON.stringify({type:'result', subtype:'success', result:'', stop_reason:'end_turn'}));
      return;
    }
    if (msg.request?.subtype !== 'initialize') process.exit(2);
    const file = path.join(process.cwd(), 'models.json');
    const models = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [
      { value: 'default', resolvedModel: 'claude-opus-4-6' },
      { value: 'opus', resolvedModel: 'claude-opus-4-6' },
      { value: 'claude-sonnet-4-6' },
    ];
    console.log(JSON.stringify({type: 'control_response', response: {
      subtype: 'success', request_id: msg.request_id, response: {models, account: {email: 'test@example.invalid'}},
    }}));
  });
  return;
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
if (args.includes('--no-session-persistence') && !args.includes('--safe-mode')) {
  const model = args[args.indexOf('--model') + 1];
  if (!args.includes('--strict-mcp-config') || args[args.indexOf('--tools') + 1] !== ''
      || args[args.indexOf('--max-turns') + 1] !== '1') process.exit(2);
  if (model === 'claude-test-1') return fail('model_not_found');
  if (model === 'claude-test-2') return setTimeout(() => {}, 60000);
  emit({type: 'assistant', message: {
    model: model === 'claude-test-3' ? 'claude-other-1' : model,
    content: [{type: 'text', text: 'OK'}],
  }});
  if (model === 'claude-test-4') process.exitCode = 2;
  return emit({...done, result: 'OK'});
}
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
