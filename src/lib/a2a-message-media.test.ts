import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyA2APartMedia } from './a2a-message-media.ts';

test('supported text and JSON media permit case-insensitive parameters', () => {
  for (const part of [{text:'hello'},{text:'hello',mediaType:'Text/Plain; charset=utf-8'},{data:null},{data:{ok:true},mediaType:'Application/JSON; charset=utf-8'}]) {
    assert.equal(classifyA2APartMedia(part), 'supported');
  }
});
test('well-formed but unadvertised binary, URL and incompatible media are unsupported', () => {
  for (const part of [{raw:'YWJj',mediaType:'application/octet-stream'},{url:'https://example.invalid/file',mediaType:'image/png'},{text:'hello',mediaType:'image/png'},{data:{ok:true},mediaType:'text/plain'}]) {
    assert.equal(classifyA2APartMedia(part), 'unsupported');
  }
});
test('invalid part shapes remain malformed even with unsupported media', () => {
  for (const part of [null,[],{}, {text:'x',raw:'YWJj'},{raw:3},{url:false},{text:7},{text:'x',mediaType:7},{text:'x',metadata:[]}]) {
    assert.equal(classifyA2APartMedia(part), 'malformed');
  }
});
