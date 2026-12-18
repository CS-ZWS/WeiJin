'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { problems } = require('./data.js');
const { problems: homework } = require('./workbook-data.js');
const katex = require('./vendor/katex/katex.min.js');
const { tutor, examGuard } = require('./tutor-service.cjs');
const byId = new Map(problems.map(p => [p.id, p]));

test('题库完整性、首错位置和分层提示', () => {
  assert.equal(byId.size,455);
  assert.equal(homework.length,159);
  for (const q of homework) for (const image of q.images) assert(fs.statSync('workbook/' + image.file).size);
  const positions = [0,0,0,0];
  for (const p of problems) {
    assert(p.explanation && p.knowledge && p.hints.length >= 2 && !p.hints.includes(p.knowledge),p.id);
    if (p.steps) { assert(p.steps[p.correct]); positions[p.correct]++; }
  }
  assert.deepEqual(positions,[10,15,14,11]);
  [1,4,3,4,1,2,3,1,4,3,1,2,4,1,3,4,2,3,4,1,3,4,4,1,2,3,1,3,2,4,1,4,1,3].forEach((first,i) => {
    const q = byId.get('spot-' + (17+i));
    assert.equal(q.correct,first-1,q.id);
    assert(q.explanation.startsWith('第 '+first+' 步'),q.id);
  });
});

test('KaTeX 严格渲染', () => {
  let count = 0;
  function render(tex) {
    katex.renderToString(tex,{strict:'error',maxExpand:250,maxSize:16,trust:false});
    count++;
  }
  function scan(item) {
    if (typeof item === 'string') {
      for (const m of item.matchAll(/\\\(([\s\S]*?)\\\)|\\\[([\s\S]*?)\\\]|\$\$([\s\S]*?)\$\$|\$([^$\r\n]+)\$/g)) render(m[1]??m[2]??m[3]??m[4]);
    } else if (item && typeof item === 'object') Object.values(item).forEach(scan);
  }
  for (const q of problems) {
    if (q.formula) render(q.formula);
    scan(q);
    q.fields?.forEach(f => render(f.shown));
  }
  console.log('公式检查次数',count);
});

test('模考期间的助教、追问、密封回执与交卷', () => {
  const guard = examGuard('test',byId);
  const base = { attemptId:'test-1', id:'129' };
  const request = (body, browser='a') => guard.handle({headers:{cookie:'wjStudy='+browser.repeat(40)}},{},body);
  request({...base, action:'exam-start', ids:['129']});
  for (const action of ['tutor','followup',undefined]) assert.throws(()=>request({action,id:'129'}),{status:403});
  const result = { verdict:'correct' };
  const sealed = guard.seal(base,result);
  const body = {...base,...sealed,action:'exam-result'};
  for (const owner of ['a','b']) assert.throws(()=>request(body,owner),{status:403});
  request({...base,action:'exam-finish'});
  assert.deepEqual(request(body),result);
  assert.throws(()=>request({...body,id:'131'}),{status:400});
  assert.equal(request({action:'tutor',id:'129'}),null);
});

test('未授权作答、异常返回和直接答案均拦截', async () => {
  const ask = (content, extra={}) => tutor({}, {mode:'practice',history:[{role:'user',content:'第一步？'}],...extra}, byId.get('129'), {
    questionData:()=>({参考解法:'内部解法',客观题答案:{填空:[]}}), questionImages:()=>[], complete:async(response,system,messages)=>{
      const context = JSON.parse(messages.at(-1).text);
      assert(!context.参考解法 && !context.客观题答案);
      return {choices:[{message:{content}}]};
    }
  });
  await assert.rejects(ask('{}',{text:'2'}),{status:400});
  await assert.rejects(ask('{}',{photo:'data:'}),{status:400});
  await assert.rejects(ask('{}',{mode:'mock'}),{status:403});
  for (const value of ['bad','{}',JSON.stringify({reply:'\\(\\frac{5}{3}\\)'})]) await assert.rejects(ask(value),{status:502});
  const clarification = '第二行是加号还是减号？';
  assert.deepEqual(await ask(JSON.stringify({clarification,reply:'错误识别'})),{reply:clarification});
});
