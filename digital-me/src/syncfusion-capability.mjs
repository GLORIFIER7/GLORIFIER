import {createHash} from 'node:crypto';

// Private verification helpers only. The caller must supply independently
// verified approvals; these booleans are NOT GEAS grants or authentication.
export function admitSyncfusion(policy){
  return policy?.enabled===true&&policy.privateSandbox===true&&policy.licenseApproved===true&&policy.dependenciesReviewed===true&&policy.maximumCostMicrousd===0;
}
// The license key comes only from the SYNCFUSION_LICENSE_KEY environment
// variable (a CI or host secret), never from a file in this repository.
// Returns undefined when absent or malformed; callers must not log the value.
export function readSyncfusionLicense(env=process.env){
  const raw=env?.SYNCFUSION_LICENSE_KEY;
  if(typeof raw!=='string')return undefined;
  const key=raw.trim();
  if(!key||key.length>4096||/\s/.test(key))return undefined;
  return key;
}
// Safe to report: says whether a key is present, never the key itself.
export function syncfusionLicenseStatus(env=process.env){
  return {configured:readSyncfusionLicense(env)!==undefined};
}
export function selectRenderer(policy,nativeRenderer,vendorRenderer){
  if(typeof nativeRenderer!=='function')throw Error('NATIVE_RENDERER_REQUIRED');
  return admitSyncfusion(policy)&&typeof vendorRenderer==='function'?vendorRenderer:nativeRenderer;
}
// load is supplied by an isolated, trusted host with reviewed local dependencies.
// No network, installation, file writes, customer data, or frontend bundling here.
export function pdfSmoke(policy,license,load){
  if(!admitSyncfusion(policy))return {status:'DISABLED'};
  if(typeof license!=='string'||!license.trim())throw Error('LICENSE_REQUIRED');
  let doc, report, failure;
  try{
    // SECURITY: only a reviewed, isolated host may supply load; vendor code
    // receives the license and could leak it if compromised. No untrusted loaders.
    load('@syncfusion/ej2-base').registerLicense(license.trim());
    const {PdfDocument,PdfFontFamily,PdfFontStyle,PdfBrush}=load('@syncfusion/ej2-pdf');
    doc=new PdfDocument();
    const graphics=doc.addPage().graphics;
    const font=doc.embedFont(PdfFontFamily.helvetica,12,PdfFontStyle.regular);
    graphics.drawString('GLORIFIER SDK smoke',font,{x:20,y:20,width:graphics.clientSize.width-20,height:60},new PdfBrush({r:0,g:0,b:0}));
    const bytes=doc.save();
    if(!(bytes instanceof Uint8Array)||bytes.length<10||bytes.length>1048576||Buffer.from(bytes.subarray(0,5)).toString()!=='%PDF-')failure='PDF_OUTPUT_INVALID';
    else report={status:'PDF_BYTES_GENERATED',byteLength:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex'),licenseValidity:'NOT_EVALUATED'};
  }catch{
    // Vendor exceptions can contain secrets; never preserve their text or cause.
    failure='SDK_PROBE_FAILED';
  }
  if(doc){
    try{doc.destroy();}catch{failure??='SDK_CLEANUP_FAILED';}
  }
  if(failure)throw Error(failure);
  return report;
}
// An existing isolated MCP host supplies an initialized client. Discovery is
// separate from permission to invoke tools, and no product license is sent.
export async function checkMcpTools(policy,client){
  if(!admitSyncfusion(policy)||policy.mcpApproved!==true||policy.mcpCredentialReady!==true)return {status:'DISABLED'};
  let result;
  try{result=await client.listTools();}catch{throw Error('MCP_DISCOVERY_FAILED');}
  if(!Array.isArray(result?.tools)||!result.tools.some(t=>t?.name==='search_docs'))throw Error('MCP_TOOL_MISSING');
  return {status:'TOOLS_DISCOVERED',tool:'search_docs',invocation:'NOT_EVALUATED'};
}
