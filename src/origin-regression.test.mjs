import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const file = process.env.ORIGIN_SOURCE || 'origin-after.ts';
const source = readFileSync(new URL(file, import.meta.url),'utf8');
const module = await import('data:text/javascript;base64,'+Buffer.from(source.replace('(request: Request): boolean','(request)')+'\nexport {isValidOrigin};').toString('base64'));
const {isValidOrigin} = module;
const host = 'glorifier.glorifier.workers.dev';
const origin = `https://${host}`;
for (const [name,headers] of [
  ['Origin path', {Origin:origin+'/unexpected'}],
  ['Origin trailing slash', {Origin:origin+'/'}],
  ['Origin query', {Origin:origin+'?x=1'}],
  ['Origin fragment', {Origin:origin+'#fragment'}],
  ['Origin percent-encoded authority', {Origin:'https://%67'+host.slice(1)}],
  ['Host trailing slash', {Host:host+'/'}],
  ['Host empty query', {Host:host+'?'}],
  ['Host empty fragment', {Host:host+'#'}],
  ['Host percent-encoded authority', {Host:'%67'+host.slice(1)}],
  ['Host with a normalized dot path', {Host:host+'/.'}],
  ['Host and Origin mismatch', {Host:'evil.example',Origin:'https://evil.example'}],
  ['Host userinfo', {Host:'x@'+host}],
  ['Origin null', {Origin:'null'}],
  ['Multiple origins', {Origin:origin+', '+origin}],
]) test(`reject ${name}`,()=>assert.equal(isValidOrigin(new Request(origin+'/mcp',{headers})),false));
for (const [name,url,headers] of [
  ['no Origin',origin,{}],
  ['matching Host and Origin',origin,{Host:host,Origin:origin}],
  ['case-insensitive Host',origin,{Host:host.toUpperCase(),Origin:origin}],
  ['explicit default port',origin,{Host:host+':443',Origin:origin}],
  ['local development','http://127.0.0.1:8787',{Host:'127.0.0.1:8787',Origin:'http://127.0.0.1:8787'}],
  ['IPv6 local development','http://[::1]:8787',{Host:'[::1]:8787',Origin:'http://[::1]:8787'}],
]) test(`accept ${name}`,()=>assert.equal(isValidOrigin(new Request(url+'/mcp',{headers})),true));
