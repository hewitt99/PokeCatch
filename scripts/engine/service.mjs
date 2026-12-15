import { openEngine, versions, sha256 } from './runtime.mjs';

function normalize(input, doc) {
  const team = (input.team ?? []).map(value => {
    const key = String(value).trim();
    if (/^box\d+$/.test(key)) return key;
    const matches = doc.rows.filter(r => r.code === key || String(r.line) === key);
    if (matches.length !== 1) throw new Error(`无法唯一定位 ${key}，请改用 BOX 原文行号或 box行号`);
    return matches[0].uid;
  });
  const mode = input.mode || (team.length ? 'manual' : 'search');
  const level = input.level || 'max';
  const extra = Number(input.extra ?? 0);
  const snapshot = input.snapshot ?? null;
  const time = input.when ?? snapshot?.when;
  const when = time == null ? Date.now() : typeof time === 'number' ? time : Date.parse(time);
  if (!input.fight) throw new Error('请选择场次');
  if (!['manual', 'search', 'target'].includes(mode)) throw new Error('未知模式');
  if (!['real', 'max'].includes(level) || (mode === 'target' && level !== 'max'))
    throw new Error('等级口径须为 real 或 max；目标仅支持 max');
  if (mode === 'manual' && !team.length) throw new Error('手选模式需要队伍');
  if (!Number.isSafeInteger(extra) || extra < 0 || extra > 10000) throw new Error('复核局数应为 0–10000');
  if (!Number.isFinite(new Date(when).getTime())) throw new Error('模拟时间无效');
  if (snapshot !== null && (typeof snapshot !== 'object' || Array.isArray(snapshot)))
    throw new Error('快照须为 JSON 对象');
  return { fight: input.fight, team, mode, level, extra, when, snapshot, edits: input.edits || {} };
}

// A short-lived browser per request prevents activity caches, the account
// bonus index, clocks and dice from leaking across versions or imports.
export function createService() {
  let queue = Promise.resolve();
  function request(action, input = {}, { signal, onProgress = () => {} } = {}) {
    async function run() {
      signal?.throwIfAborted();
      const engine = await openEngine(input.version);
      const { page, close, version } = engine;
      const cancel = () => { void close(); };
      signal?.addEventListener('abort', cancel, { once: true });
      try {
        signal?.throwIfAborted();
        if (action === 'info') {
          const fights = await page.evaluate(async v => (await import('/scenarios.mjs')).catalog(__pcwrNS, v), version);
          return { version, versions: await versions(), fights };
        }
        if (typeof input.text !== 'string' || !input.text.trim()) throw new Error('请导入 BOX 原文');
        if (action === 'import') return await engine.preview(input.text);
        if (action !== 'run') throw new Error('未知操作');
        const doc = await engine.initialize(input.text);
        const task = normalize(input, doc);
        await page.exposeFunction('reportProgress', onProgress);
        const result = await page.evaluate(async args => {
          const { runJob } = await import('/job.mjs');
          const before = JSON.stringify(__pcwrNS.Game.S);
          let last = 0, stage;
          const result = await runJob(__pcwrNS, args.doc, args.task, args.version, p => {
            if (stage === p.label && performance.now() - last < 150 && p.runs !== p.total) return;
            stage = p.label;
            last = performance.now();
            void window.reportProgress(p);
          });
          if (JSON.stringify(__pcwrNS.Game.S) !== before) throw new Error('试跑影响了外层状态，结果已拒绝');
          return result;
        }, { doc, task, version });
        if (engine.errors.length) throw new Error(engine.errors[0]);
        return { ...result, boxSha256: sha256(input.text), imported: doc.rows.length };
      } catch (e) {
        signal?.throwIfAborted();
        throw new Error(e.message.replace(/^page\.evaluate: (?:Error: )?/, '').split('\n')[0]);
      } finally {
        signal?.removeEventListener('abort', cancel);
        await close();
      }
    }
    const pending = queue.then(run);
    queue = pending.catch(() => {});
    return pending;
  }
  return request;
}
