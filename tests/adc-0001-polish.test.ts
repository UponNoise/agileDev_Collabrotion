import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { codeSentence, renderSentence, unknownCodeSentence } from '../web/sentences.ts';

test('the delivery card keeps full commit hashes in Audit details', () => {
  const source = readFileSync(new URL('../web/DeliveryCard.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /sha\.slice\(/);
  assert.match(source, /audit=\{\[[\s\S]*?\['Commit',[^\n]*`\$\{repository\}@\$\{sha\}`[^\n]*\]/);
  assert.match(source, />\{value\.repository\}<\/a>/);
});

test('unknown codes follow the localized fallback sentence', () => {
  const sentence = unknownCodeSentence('SOMETHING_NEW');
  assert.equal(renderSentence(sentence, 'en'), 'The service returned a state without a description: SOMETHING_NEW');
  assert.equal(renderSentence(sentence, 'zh-CN'), '服务返回了一个还没有说明的状态：SOMETHING_NEW');
});

test('known codes keep their existing description', () => {
  const sentence = codeSentence('STALE_FENCE', { code: 'STALE_FENCE' });
  assert.equal(renderSentence(sentence, 'en'), 'Ownership of the work has changed');
});
