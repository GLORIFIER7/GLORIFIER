import assert from 'node:assert/strict';
import test from 'node:test';
import {admitSyncfusion, selectRenderer, pdfSmoke, checkMcpTools, readSyncfusionLicense, syncfusionLicenseStatus} from '../src/syncfusion-capability.mjs';
const approval={enabled:true,privateSandbox:true,licenseApproved:true,dependenciesReviewed:true,maximumCostMicrousd:0};
test('disabled or incomplete admission never loads licensed code',()=>{
  for(const change of [{enabled:false},{privateSandbox:false},{licenseApproved:false},{dependenciesReviewed:false},{maximumCostMicrousd:1},{maximumCostMicrousd:'0'}]) assert.equal(admitSyncfusion({...approval,...change}),false);
  assert.equal(admitSyncfusion(approval),true);
  assert.equal(admitSyncfusion(null),false);
});
test('UI selection preserves native fallback and never receives credentials',()=>{
  const native=()=> 'native', vendor=()=> 'vendor';
  assert.equal(selectRenderer({},native,vendor),native);
  assert.equal(selectRenderer(approval,native,undefined),native);
  assert.equal(selectRenderer(approval,native,vendor),vendor);
});
test('PDF smoke is disabled by default and refuses a missing license before SDK access',()=>{
  const load=()=>{throw Error('unexpected SDK access');};
  assert.deepEqual(pdfSmoke({},'fake',load),{status:'DISABLED'});
  assert.throws(()=>pdfSmoke(approval,'',load),/LICENSE_REQUIRED/);
});
test('PDF adapter registers before rendering, checks bytes, destroys document and emits no secret',()=>{
  const events=[];const key='test-only-key';
  const base={registerLicense(value){assert.equal(value,key);events.push('register');}};
  class Doc{constructor(){events.push('construct');}addPage(){return {graphics:{clientSize:{width:500},drawString(text){assert.equal(text,'GLORIFIER SDK smoke');events.push('draw');}}};}embedFont(){return {}; }save(){return new TextEncoder().encode('%PDF-1.7\nsynthetic\n%%EOF');}destroy(){events.push('destroy');}}
  const sdk={PdfDocument:Doc,PdfFontFamily:{helvetica:0},PdfFontStyle:{regular:0},PdfBrush:class{}};
  const report=pdfSmoke(approval,key,name=>name==='@syncfusion/ej2-base'?base:sdk);
  assert.deepEqual(events,['register','construct','draw','destroy']);
  assert.equal(report.status,'PDF_BYTES_GENERATED');assert.match(report.sha256,/^[a-f0-9]{64}$/);assert.equal(report.licenseValidity,'NOT_EVALUATED');assert.ok(!JSON.stringify(report).includes(key));
});
test('invalid output fails and document resources are released',()=>{
  let destroyed=false;class Doc{addPage(){return {graphics:{clientSize:{width:500},drawString(){}}};}embedFont(){return {};}save(){return new Uint8Array([1,2]);}destroy(){destroyed=true;}}
  assert.throws(()=>pdfSmoke(approval,'test',name=>name==='@syncfusion/ej2-base'?{registerLicense(){}}:{PdfDocument:Doc,PdfFontFamily:{},PdfFontStyle:{},PdfBrush:class{}}),/PDF_OUTPUT_INVALID/);assert.equal(destroyed,true);
});
test('MCP discovery requires separate approval and credential readiness; never invokes tools',async()=>{
  let calls=0;const client={async listTools(){calls++;return {tools:[{name:'search_docs'}]};},callTool(){throw Error('unexpected invocation');}};
  assert.deepEqual(await checkMcpTools(approval,client),{status:'DISABLED'});assert.equal(calls,0);
  const mcp={...approval,mcpApproved:true,mcpCredentialReady:true};
  assert.deepEqual(await checkMcpTools(mcp,client),{status:'TOOLS_DISCOVERED',tool:'search_docs',invocation:'NOT_EVALUATED'});assert.equal(calls,1);
  await assert.rejects(checkMcpTools(mcp,{async listTools(){return {tools:[]};}}),/MCP_TOOL_MISSING/);
});
test('padded license is normalized before registration',()=>{
  let received;
  assert.throws(()=>pdfSmoke(approval,'  synthetic-key\n',name=>name==='@syncfusion/ej2-base'?{registerLicense(value){received=value;}}:{PdfDocument:class{constructor(){throw Error('private');}}}),/SDK_PROBE_FAILED/);
  assert.equal(received,'synthetic-key');
});
test('cleanup failure preserves primary failure and denies otherwise successful probe',()=>{
  let output=new Uint8Array([1,2]);
  class Doc{addPage(){return {graphics:{clientSize:{width:500},drawString(){}}};}embedFont(){return {};}save(){return output;}destroy(){throw Error('private cleanup');}}
  const load=name=>name==='@syncfusion/ej2-base'?{registerLicense(){}}:{PdfDocument:Doc,PdfFontFamily:{},PdfFontStyle:{},PdfBrush:class{}};
  assert.throws(()=>pdfSmoke(approval,'synthetic-key',load),{message:'PDF_OUTPUT_INVALID'});
  output=new TextEncoder().encode('%PDF-1.7\nsynthetic\n%%EOF');
  assert.throws(()=>pdfSmoke(approval,'synthetic-key',load),{message:'SDK_CLEANUP_FAILED'});
});
test('license key is read only from SYNCFUSION_LICENSE_KEY and status never exposes it',()=>{
  assert.equal(readSyncfusionLicense({}),undefined);
  assert.equal(readSyncfusionLicense(null),undefined);
  assert.equal(readSyncfusionLicense({SYNCFUSION_LICENSE_KEY:'   '}),undefined);
  assert.equal(readSyncfusionLicense({SYNCFUSION_LICENSE_KEY:'two parts'}),undefined);
  assert.equal(readSyncfusionLicense({SYNCFUSION_LICENSE_KEY:'x'.repeat(4097)}),undefined);
  assert.equal(readSyncfusionLicense({SYNCFUSION_LICENSE:'synthetic-key'}),undefined);
  assert.equal(readSyncfusionLicense({SYNCFUSION_LICENSE_KEY:' synthetic-key=\n'}),'synthetic-key=');
  assert.deepEqual(syncfusionLicenseStatus({}),{configured:false});
  const status=syncfusionLicenseStatus({SYNCFUSION_LICENSE_KEY:'synthetic-key='});
  assert.deepEqual(status,{configured:true});
  assert.ok(!JSON.stringify(status).includes('synthetic-key'));
});
