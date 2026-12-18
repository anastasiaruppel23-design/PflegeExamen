const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
(async () => {
  const calls = [];
  let resolveQuery;
  const section = () => ({isConnected: true, hidden: true, querySelector: () => ({addEventListener() {}})});
  const ctx = vm.createContext({
    URL, navigator: {onLine: true}, cloudConfigured: () => true,
    window: {PFLEGEFOKUS_CLOUD: {url: 'https://example.supabase.co', anonKey: 'eyJpublic'}},
    cloudUser: {id: 'owner'}, hasLearningAccess: () => Boolean(ctx.cloudUser),
    cloudClient: {rpc: () => new Promise(resolve => {resolveQuery = resolve;})},
    fetch: async (url, opts) => {calls.push({url: String(url), ...opts});}
  });
  vm.runInContext(read('learning-activity.js'), ctx);
  const api = ctx.window.learningActivity;
  api.record('oral_start');
  api.record('incorrect');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body, '{"p_action":"oral_start"}');
  assert.equal(calls[0].credentials, 'omit');
  assert.equal(calls[0].headers.Authorization, 'Bearer eyJpublic');
  const first = section();
  const task = api.mountOwnerOverview(first);
  resolveQuery({data: {oral_start_7: 2, quiz_finish_30: 9, quiz_finish_all: 123}, error: null});
  await task;
  assert.equal(first.hidden, false);
  assert.match(first.innerHTML, /2 gestartet/);
  assert.match(first.innerHTML, /9 abgeschlossen/);
  assert.match(first.innerHTML, /Seit Beginn der Erfassung/);
  assert.match(first.innerHTML, /123 abgeschlossen/);
  const masked = section();
  const maskedTask = api.mountOwnerOverview(masked);
  resolveQuery({data: null, error: null});
  await maskedTask;
  assert.equal(masked.hidden, true);
  const stale = section();
  const staleTask = api.mountOwnerOverview(stale);
  ctx.cloudUser = {id: 'other'};
  resolveQuery({data: {oral_start_7: 2}, error: null});
  await staleTask;
  assert.equal(stale.hidden, true);
  console.log('PASS: minimal public-key event payload, owner dashboard, missing and stale access');
})().catch(err => {console.error(err); process.exitCode = 1;});
