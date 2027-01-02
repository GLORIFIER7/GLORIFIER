// Trial only: measures a local OpenAI-compatible model server and checks whether it calls tools.
// It talks to the loopback address alone and reads public files of this repository.
import {readFileSync} from 'node:fs';
const endpoint='http://127.0.0.1:8080/v1/chat/completions';
const tools=[
  {type:'function',function:{name:'read_file',description:'Read a file of the repository.',parameters:{type:'object',properties:{path:{type:'string'},start:{type:'integer'},end:{type:'integer'}},required:['path']}}},
  {type:'function',function:{name:'edit_file',description:'Replace one exact piece of text in a file. old_text must occur exactly once.',parameters:{type:'object',properties:{path:{type:'string'},old_text:{type:'string'},new_text:{type:'string'}},required:['path','old_text','new_text']}}},
  {type:'function',function:{name:'run_command',description:'Run a shell command in the sandbox.',parameters:{type:'object',properties:{command:{type:'string'}},required:['command']}}},
];
async function ask(label,messages,extra={}){
  const started=Date.now();
  const response=await fetch(endpoint,{method:'POST',headers:{'Content-Type':'application/json'},signal:AbortSignal.timeout(1_200_000),
    body:JSON.stringify({messages,temperature:0.2,max_tokens:900,...extra})});
  const body=await response.json();
  const choice=body.choices?.[0],t=body.timings??{};
  console.log(JSON.stringify({label,status:response.status,seconds:(Date.now()-started)/1000,finish:choice?.finish_reason,
    usage:body.usage,promptPerSecond:t.prompt_per_second,promptTokens:t.prompt_n,cached:t.cache_n,writePerSecond:t.predicted_per_second,written:t.predicted_n,
    content:choice?.message?.content?.slice(0,300),reasoning:choice?.message?.reasoning_content?.slice(0,300),calls:choice?.message?.tool_calls,error:body.error}));
  return choice?.message;
}
const system={role:'system',content:'You are a coding agent. Use the tools. Make one tool call at a time.'};
await ask('short',[system,{role:'user',content:'Read the file src/lib/mission-screen.ts.'}],{tools});
const code=readFileSync(new URL('../coding-target.mjs',import.meta.url),'utf8')+readFileSync(new URL('../coding-repair-recipe.mjs',import.meta.url),'utf8');
const long=[system,{role:'user',content:'Remember this source, then read src/lib/mission-screen.ts.\n'+code.slice(0,14_000)}];
await ask('long',long,{tools});
await ask('long again',[...long,{role:'assistant',content:'I have it.'},{role:'user',content:'Now run the command: node --version'}],{tools});
const buggy="export function pageCount(total, size) {\n  return Math.floor(total / size);\n}\n";
const history=[system,{role:'user',content:'pageCount(11, 5) returns 2, but the last, partly filled page must count too. Fix src/pages.mjs.'},
  {role:'assistant',content:null,tool_calls:[{id:'call1',type:'function',function:{name:'read_file',arguments:'{"path":"src/pages.mjs"}'}}]},
  {role:'tool',tool_call_id:'call1',content:buggy}];
await ask('fix',history,{tools});
