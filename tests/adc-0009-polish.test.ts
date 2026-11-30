import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { formatAge, joinTitleRole } from '../web/card-model.ts';
import { translate } from '../web/locales.ts';
import { renderSentence } from '../web/sentences.ts';

test('Chinese join titles separate Latin role endings from the verb', () => {
  assert.equal(joinTitleRole('zh-CN', '负责人'), '负责人');
  assert.equal(joinTitleRole('zh-CN', '项目管理 Agent'), '项目管理 Agent ');
  assert.equal(joinTitleRole('zh-CN', '开发'), '开发');
  assert.equal(joinTitleRole('zh-CN', '独立 QA'), '独立 QA ');
  assert.equal(joinTitleRole('en', 'PM'), 'PM');
  assert.equal(renderSentence({
    key: '{name} asks to join as {role}',
    values: { name: 'Agy Neon', role: joinTitleRole('zh-CN', translate('zh-CN', 'PM')) },
  }, 'zh-CN'), 'Agy Neon 申请以项目管理 Agent 加入');
});

test('join card uses the same age translations as the Decisions list', () => {
  const card = readFileSync(new URL('../web/JoinCard.tsx', import.meta.url), 'utf8');
  assert.match(card, /\bt\(age\.key\)/);

  const ages = [[0, '不足一分钟'], [60_000, '1 分钟'], [3_600_000, '1 小时']] as const;
  for (const [ageMs, expected] of ages) {
    const age = formatAge(ageMs);
    assert.ok(age);
    assert.equal(translate('zh-CN', age.key).replace('{count}', String(age.count ?? '')), expected);
  }
});

test('Chinese disable confirmation uses a full-width question mark', () => {
  assert.equal(translate('zh-CN', 'Disable {name}?'), '停用 {name}？');
});
