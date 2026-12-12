/** Predict-tab HTML (闪光/石/捕捉/收集/记录). ui.js owns panel state and events. */
(function () {
  'use strict';
  const PCWR = (globalThis.PCWR = globalThis.PCWR || {});

  let esc = (s) => String(s ?? '');
  let state = {};

  function fmtPct(p) {
    if (p == null || !Number.isFinite(p)) return '—';
    return `${(p * 100).toFixed(2)}%`;
  }

  function kindLabel(kind) {
    if (kind === 'single') return '野外单遇掉落';
    if (kind === 'spot') return '定点拾取';
    if (kind === 'challenge') return '超级团体战';
    return kind || '';
  }

  function predictRefreshBar(extra = '') {
    return (
      `<div class="pcwr-actions pcwr-actions-top">` +
      `<button type="button" data-act="predict-refresh">刷新</button>` +
      extra +
      `</div>`
    );
  }

  function fossilsSectionHtml() {
    const res = PCWR.predictFossils?.predictFossils?.();
    if (!res || res.status !== 'ready') {
      return `<div class="pcwr-pred-h">化石闪光</div>
        <div class="pcwr-row pcwr-dim">${esc(res?.reason || '暂时算不出化石闪光')}</div>`;
    }
    let next;
    if (!res.next) {
      next = '很远，暂未算到下一只要出闪光的领取';
    } else if (res.next.shinyAtBase) {
      next = `大约再领 ${res.next.remaining} 只时必闪（该化石所属地区达不达成都会闪）`;
    } else if (res.next.shinyIfDex) {
      next = `大约再领 ${res.next.remaining} 只时：只有领取时「该化石所属地区」已达成全收集才会闪；未达成则是普通`;
    } else {
      next = `大约再领 ${res.next.remaining} 只时，按当前算法还算不到闪光`;
    }
    let batches = '';
    for (const b of res.batches || []) {
      const status =
        b.status === 'ready' ? '可以领了' : '还在地下探险';
      batches += `<div class="pcwr-pred-card"><b>探险舱 ${b.bay ?? b.slot + 1} · ${status}</b>`;
      for (const f of b.fossils || []) {
        const shine =
          f.shiny == null
            ? '探险没结束，先不判定'
            : f.shiny
              ? '领到会是闪光'
              : '领到是普通';
        batches += `<div class="pcwr-pred-meta">${esc(f.name)} Lv.${f.level ?? '?'} · ${shine}</div>`;
      }
      batches += `</div>`;
    }
    return `<div class="pcwr-pred-h">化石闪光</div>
      ${res.note ? `<div class="pcwr-pred-meta">${esc(res.note)}</div>` : ''}
      <div class="pcwr-row"><span class="pcwr-label">下一次闪光化石</span>${esc(next)}</div>
      <div class="pcwr-pred-h">你当前的探险化石</div>
      <div class="pcwr-pred-list">${batches || '<div class="pcwr-row pcwr-dim">现在没有正在进行或待领取的化石</div>'}</div>`;
  }

  function shinyTabHtml() {
    const res = PCWR.predictShiny?.predictShiny?.();
    if (!res || res.status !== 'ready') {
      return `<div class="pcwr-predict">${predictRefreshBar()}
        <div class="pcwr-row">${esc(res?.reason || '暂时算不出闪光')}</div>
        ${fossilsSectionHtml()}
      </div>`;
    }
    const rateTxt = res.dexComplete
      ? `本区已达成 · 普通野外 ${res.rateLabel || '1/1024'}`
      : `本区未达成 · 普通野外 ${res.rateLabel || '1/2048'}`;
    const nat = res.nextNatural?.remaining;
    const boost = res.nextBoosted?.remaining;
    const berryOnly = res.nextBerryOnly?.remaining;
    const berryOn = res.shinyBuff > 1;
    const actual = berryOn ? boost : nat;
    const actualLabel = berryOn ? '按你现在（已吃星桃）' : '按你现在（没吃星桃）';
    const rows = (res.natural || [])
      .slice(0, 6)
      .map(
        (h, i) =>
          `<div class="pcwr-pred-card"><b>自然闪 #${i + 1} · 约 ${h.remaining} 场后</b><div class="pcwr-pred-meta">不吃星桃也会出</div></div>`,
      )
      .join('');
    const berryRows = (res.berryOnly || [])
      .slice(0, 4)
      .map(
        (h, i) =>
          `<div class="pcwr-pred-card"><b>星桃专属 #${i + 1} · 约 ${h.remaining} 场后</b><div class="pcwr-pred-meta">只有吃星桃才会闪</div></div>`,
      )
      .join('');
    return `<div class="pcwr-predict">
      ${predictRefreshBar()}
      <div class="pcwr-pred-h">野外闪光 · ${esc(res.regionName || '当前地区')} · ${esc(rateTxt)}${
        berryOn ? ' · 星桃果生效中' : ''
      }</div>
      ${
        res.note
          ? `<div class="pcwr-pred-meta">${esc(res.note)}</div>`
          : ''
      }
      ${
        res.tip
          ? `<div class="pcwr-pred-card"><b>怎么吃星桃</b><div class="pcwr-pred-meta">${esc(res.tip)}</div></div>`
          : ''
      }
      <div class="pcwr-row"><span class="pcwr-label">${esc(actualLabel)}</span>${
        actual != null
          ? `下一只闪光大约再打 <span class="pcwr-pct">${actual}</span> 场`
          : '很远，暂未算到'
      }</div>
      <div class="pcwr-row"><span class="pcwr-label">下一只自然闪</span>${
        nat != null ? `约 <span class="pcwr-pct">${nat}</span> 场（不吃也会）` : '—'
      }</div>
      <div class="pcwr-row"><span class="pcwr-label">下一只星桃专属</span>${
        berryOnly != null
          ? `约 <span class="pcwr-pct">${berryOnly}</span> 场（必须吃星桃）`
          : '近期没有'
      }</div>
      <div class="pcwr-pred-h">自然闪（不吃星桃也会出）</div>
      <div class="pcwr-pred-list">${rows || '<div class="pcwr-row pcwr-dim">暂无</div>'}</div>
      <div class="pcwr-pred-h">星桃专属（只有吃了才闪）</div>
      <div class="pcwr-pred-list">${berryRows || '<div class="pcwr-row pcwr-dim">近期没有</div>'}</div>
      ${fossilsSectionHtml()}
    </div>`;
  }

  function stoneOwnLine(s) {
    if (s.complete) {
      return s.shinyOnly ? '异色石已有' : '普通石和异色石都有了';
    }
    if (s.shinyOnly) {
      if (s.haveNormal && !s.haveShiny) return '普通石已有 · 还差异色石';
      if (s.haveShiny) return '异色石已有';
      return '还差异色石（本入口掉异色）';
    }
    if (s.haveNormal && !s.haveShiny) return '普通石已有 · 还差异色石';
    if (!s.haveNormal && s.haveShiny) return '异色石已有 · 还差普通石';
    if (s.haveNormal && s.haveShiny) return '普通石和异色石都有了';
    return '普通 / 异色都还没有';
  }

  function stoneCard(s) {
    const next = s.next
      ? `大约再有效 ${s.next.remaining} 次后掉下一颗${s.next.shiny ? '（异色石）' : '（普通石）'}`
      : s.wait
        ? `已经刷出来了，去地图上捡${s.wait.shiny ? '（异色石）' : '（普通石）'}`
        : s.complete
          ? stoneOwnLine(s)
          : '暂时算不到下一颗';
    const own = stoneOwnLine(s);
    const placeArr = Array.isArray(s.places)
      ? s.places
      : s.places
        ? [s.places]
        : [];
    const places = placeArr.map(String).filter(Boolean).join('；');
    const when =
      s.whenLabel ||
      (s.when
        ? {
            day: '白天',
            morning: '早晨',
            night: '夜间',
            rain: '下雨',
            storm: '暴风雨',
            blizzard: '暴风雪',
            snow: '下雪',
            gale: '大风',
            sun: '大晴天',
            fog: '起雾',
          }[s.when] || s.when
        : '');
    const where = places
      ? `地点：${places}`
      : s.hint
        ? `地点：${s.hint}`
        : '';
    const farm = s.farm || {};
    const badgeClass = farm.now
      ? ' now'
      : farm.timeOk
        ? ' soon'
        : farm.etaLabel
          ? ' wait'
          : '';
    const badge = farm.badge
      ? `<span class="pcwr-stone-badge${badgeClass}">${esc(farm.badge)}</span>`
      : '';
    const goWin =
      s.kind === 'challenge' && farm.now && !s.complete
        ? `<div class="pcwr-actions"><button type="button" class="primary" data-act="goto-event">看胜率</button></div>`
        : '';
    return `<div class="pcwr-pred-card${farm.now ? ' pcwr-stone-now' : farm.timeOk ? ' pcwr-stone-soon' : ''}">
      <div class="pcwr-stone-title"><b>${esc(s.name)}</b>${badge}</div>
      ${farm.detail ? `<div class="pcwr-stone-status">${esc(farm.detail)}</div>` : ''}
      <div class="pcwr-pred-meta">${esc(kindLabel(s.kind))}${when ? ` · ${esc(when)}` : ''} · ${esc(next)}</div>
      ${s.rules ? `<div class="pcwr-pred-meta">条件：${esc(s.rules)}</div>` : ''}
      ${!s.complete ? `<div class="pcwr-pred-meta">${esc(own)}</div>` : ''}
      ${where ? `<div class="pcwr-pred-meta">${esc(where)}</div>` : ''}
      ${goWin}
    </div>`;
  }

  /** 有效次数：待捡=0，有推算=remaining，否则无限大。 */
  function stoneRemainKey(s) {
    if (s?.wait) return 0;
    const n = s?.next?.remaining;
    if (n != null && Number.isFinite(+n)) return Math.max(0, +n);
    return Number.POSITIVE_INFINITY;
  }

  function stoneEtaKey(s) {
    if (s?.farm?.now || s?.farm?.timeOk) return 0;
    const h = s?.farm?.etaHours;
    if (h != null && Number.isFinite(+h)) return Math.max(0, +h);
    return Number.POSITIVE_INFINITY;
  }

  function stoneSortKey(a, b) {
    const an = a?.farm?.now ? 0 : a?.farm?.timeOk ? 1 : 2;
    const bn = b?.farm?.now ? 0 : b?.farm?.timeOk ? 1 : 2;
    return (
      an - bn ||
      stoneEtaKey(a) - stoneEtaKey(b) ||
      stoneRemainKey(a) - stoneRemainKey(b) ||
      String(a.name || '').localeCompare(String(b.name || ''), 'zh')
    );
  }

  function stonesTabHtml() {
    const res = PCWR.predictMega?.predictMegaStones?.();
    if (!res || res.status !== 'ready') {
      return `<div class="pcwr-predict">${predictRefreshBar()}
        <div class="pcwr-row">${esc(res?.reason || '暂时算不出超级石')}</div></div>`;
    }
    const pane = state.stonePane === 'raid' ? 'raid' : 'field';
    const field = [...(res.singles || []), ...(res.spots || [])];
    const raids = [...(res.challenges || [])];
    const pool = pane === 'raid' ? raids : field;
    const open = pool
      .filter((s) => !s.complete && (s.next || s.wait))
      .sort(stoneSortKey);
    const rest = pool
      .filter((s) => s.complete || !(s.next || s.wait))
      .sort(stoneSortKey);
    const hint =
      pane === 'raid'
        ? '超级团体战：天气开放时才打得成。窗口内可到「活动」页用当前 6 人队算胜率。'
        : '野外 / 地图：可刷优先，再按有效次数';
    return `<div class="pcwr-predict">
      ${predictRefreshBar()}
      <div class="pcwr-pred-h">${esc(res.note || '')}</div>
      <div class="pcwr-subpanes">
        <button type="button" data-stone-pane="field" class="${pane === 'field' ? 'on' : ''}">野外</button>
        <button type="button" data-stone-pane="raid" class="${pane === 'raid' ? 'on' : ''}">超级团体战</button>
      </div>
      <div class="pcwr-pred-h">${esc(hint)}</div>
      <div class="pcwr-pred-list">${open.map(stoneCard).join('') || '<div class="pcwr-row pcwr-dim">暂无</div>'}</div>
      <div class="pcwr-pred-h">其它或已集齐</div>
      <div class="pcwr-pred-list">${rest.slice(0, 12).map(stoneCard).join('') || '<div class="pcwr-row pcwr-dim">暂无</div>'}</div>
    </div>`;
  }

  function captureWildHtml(wild, targetName) {
    if (!wild) return '';
    if (wild.status === 'absent' || (wild.status !== 'ready' && !wild.spots?.length)) {
      return `<div class="pcwr-pred-card"><b>野外</b>
        <div class="pcwr-pred-meta">${esc(targetName || '')} · ${esc(
          wild.reason || '图鉴路线里遇不到',
        )}</div>
      </div>`;
    }
    if (wild.status !== 'ready') {
      return `<div class="pcwr-pred-card"><b>野外</b>
        <div class="pcwr-pred-meta">${esc(wild.reason || '暂时算不出')}</div></div>`;
    }
    const cards = (wild.spots || [])
      .map((s) => {
        return `<div class="pcwr-pred-card${s.lock ? ' pcwr-dim' : ''}"><b>野外</b>
          <div class="pcwr-pred-meta">${esc(s.line || '')}${
            s.lock ? ' · 未解锁' : ''
          }</div>
        </div>`;
      })
      .join('');
    return (
      cards +
      (wild.note
        ? `<div class="pcwr-row pcwr-dim">${esc(wild.note)}</div>`
        : '')
    );
  }

  function captureTabHtml() {
    const q = state.captureQuery || '';
    const res = PCWR.predictCapture?.predictCapture?.();
    const hits = q ? PCWR.predictCapture?.searchDex?.(q, 20) || [] : [];
    const target = res?.target;
    const wild = res?.wild;
    let body = `<div class="pcwr-predict">
      ${predictRefreshBar(
        target || res?.targetId
          ? `<button type="button" data-set-target="">清除目标</button>`
          : '',
      )}
      <div class="pcwr-pred-h">搜索目标：按图鉴章节/路线列出野外还要约多少场；下面是下一只闪光场的抓住率（果子）。</div>
      <input type="search" data-act="capture-query" placeholder="输入中文名或编号" value="${esc(q)}" />`;
    if (hits.length) {
      body += hits
        .map(
          (h) =>
            `<button type="button" class="pcwr-dex-hit${res?.targetId === h.id ? ' on' : ''}" data-dex="${h.id}">
              <img src="${esc(h.sprite)}" alt="" /><span>${esc(h.name)}（${h.id}）· 游戏捕获值 ${h.captureRate ?? '—'}</span>
            </button>`,
        )
        .join('');
    }
    if (res?.targetId) {
      body += `<div class="pcwr-pred-h">野外（按章节）</div>`;
      body += captureWildHtml(wild, target?.name);
      body += `<div class="pcwr-pred-h">闪光场抓住率（参考）</div>`;
      if (target?.remaining != null) {
        body += `<div class="pcwr-pred-card"><b>目标：${esc(target.name)}</b>
          <div class="pcwr-pred-meta">按大约 ${target.remaining} 场后的那只闪光来算 · 不吃果时抓住率约 ${fmtPct(target.baseP)}</div></div>`;
        body += (target.scenarios || [])
          .map(
            (s) =>
              `<div class="pcwr-pred-card"><b>${esc(s.label)}</b>
                <div class="pcwr-pred-meta">抓住率约 ${fmtPct(s.probability)} · ${
                  s.success == null ? '还不能判定' : s.success ? '这次球会成功' : '这次球会失败'
                }</div></div>`,
          )
          .join('');
      } else {
        body += `<div class="pcwr-row pcwr-dim">暂时算不到下一只闪光场，普通遭遇仍可用。</div>`;
      }
    }
    body += `</div>`;
    return body;
  }

  function dexTabHtml() {
    const res = PCWR.predictDex?.predictDex?.();
    if (!res || res.status !== 'ready') {
      return `<div class="pcwr-predict">${predictRefreshBar()}
        <div class="pcwr-row">${esc(res?.reason || '暂时算不出收集进度')}</div></div>`;
    }
    const rows = (res.regions || [])
      .map((r) => {
        const open = !!state.dexOpen[r.key];
        const status = r.complete
          ? '已达成 · 本区野外/化石异色 ×2'
          : `未达成 · 收录还差 ${r.missing.length} 种`;
        const heldTxt =
          r.held != null && r.held !== r.have
            ? ` · 当前持有 ${r.held}/${r.total}`
            : '';
        const miss = open
          ? `<div class="pcwr-dex-miss">${(r.missing || [])
              .map(
                (m) =>
                  `<span class="pcwr-dex-chip" title="#${m.id}">` +
                  `<img src="${esc(m.sprite)}" alt="" width="28" height="28" />` +
                  `<span>${esc(m.name)}</span></span>`,
              )
              .join('') || '<span class="pcwr-dim">无</span>'}</div>`
          : '';
        return `<button type="button" class="pcwr-pred-card pcwr-dex-reg${r.complete ? ' ok' : ''}" data-act="dex-toggle" data-reg="${esc(r.key)}">
          <b>${esc(r.name)} · 收录 ${r.have}/${r.total}${heldTxt}</b>
          <div class="pcwr-pred-meta">${esc(status)}${r.complete ? '' : open ? ' · 点击收起' : ' · 点击看缺口'}</div>
          ${miss}
        </button>`;
      })
      .join('');
    return `<div class="pcwr-predict">
      ${predictRefreshBar()}
      <div class="pcwr-pred-h">${esc(res.note || '')}</div>
      <div class="pcwr-row"><span class="pcwr-label">达成</span>已达成地区 <span class="pcwr-pct">${res.completeCount}</span>/${res.regionCount} · 缺口合计 <span class="pcwr-pct">${res.missingTotal}</span> 种</div>
      <div class="pcwr-pred-list">${rows}</div>
    </div>`;
  }

  function journalTabHtml() {
    const day =
      state.journalDay ||
      PCWR.predictJournal?.dayKey?.(Date.now()) ||
      '';
    const rows =
      PCWR.predictJournal?.listByDay?.(day, {
        missedOnly: state.journalMissedOnly,
      }) || [];
    const list = rows
      .map((r) => {
        const st =
          r.status === 'caught'
            ? '已抓住'
            : r.status === 'missed'
              ? '跑了 / 没抓'
              : '结果还不确定';
        const t = new Date(r.at).toLocaleTimeString();
        return `<div class="pcwr-pred-card"><b>${esc(r.name)}</b>
          <div class="pcwr-pred-meta">${t} · ${st}</div></div>`;
      })
      .join('');
    return `<div class="pcwr-predict">
      ${predictRefreshBar(
        `<button type="button" data-act="journal-missed">${
          state.journalMissedOnly ? '显示全部' : '只看没抓住的'
        }</button>`,
      )}
      <div class="pcwr-pred-h">按日期看你遇到过的野外闪光。关掉面板也会继续记。</div>
      <input type="date" data-act="journal-day" value="${esc(day)}" />
      <div class="pcwr-pred-list">${list || '<div class="pcwr-row pcwr-dim">这天还没有记录</div>'}</div>
    </div>`;
  }

  function helpHtml() {
    return `<div class="pcwr-predict pcwr-help">
      <div class="pcwr-pred-h">只读：在本地副本上算，不改队伍、不写存档。推荐请到游戏里手动换上。</div>
      <div class="pcwr-pred-card"><b>这场怎么打</b>
        <div class="pcwr-pred-meta">传说 / 联盟 / 活动。活动里：天气窗超级团体战 → 世界首领 → 今日团体战。掉落在「超级石」，胜率在「活动」。点「计算胜率」用当前队（60 局抽样会抖）。「找阵容」不得弱于当前队。「目标」是假想满级档，可能低于一键优化。</div></div>
      <div class="pcwr-pred-card"><b>去哪练</b>
        <div class="pcwr-pred-meta">练级：按当前 6 人队估 XP/步，并结合升级果拐点。结果按队伍指纹缓存，点「重算练级」刷新。</div></div>
      <div class="pcwr-pred-card"><b>下一闪 / 下一石</b>
        <div class="pcwr-pred-meta">闪光含野外与化石。超级石分野外与超级团体战；时段未到会显示大约几小时后。无固定道路的石（如班基拉斯）任意处打赢目标精灵即计次。</div></div>
      <div class="pcwr-pred-card"><b>图鉴与记录</b>
        <div class="pcwr-pred-meta">收集看图鉴收录（进化过即算），与游戏 ✨×2 一致；达成后仅本区野外/化石异色 ×2。记录按本机日期记下野外闪光。</div></div>
      <div class="pcwr-pred-meta">拖标题栏移动面板，右下角改大小。点精灵格复制中文名。工具栏图标打开说明（无后台脚本）；助手在游戏页右下角。</div>
    </div>`;
  }

  function predictTabHtml(tab) {
    try {
      const run = () => {
        if (tab === 'shiny' || tab === 'fossils') return shinyTabHtml();
        if (tab === 'stones') return stonesTabHtml();
        if (tab === 'capture') return captureTabHtml();
        if (tab === 'dex') return dexTabHtml();
        if (tab === 'journal') return journalTabHtml();
        return '';
      };
      // journal/capture/dex: UI filters; stones: 现在可刷 depends on live time/place
      if (
        tab === 'journal' ||
        tab === 'capture' ||
        tab === 'dex' ||
        tab === 'stones' ||
        !PCWR.cache?.memoPredict
      ) {
        return run();
      }
      return PCWR.cache.memoPredict(tab, run);
    } catch (err) {
      return `<div class="pcwr-row">预测失败：${esc(err?.message || err)}</div>`;
    }
  }


  PCWR.uiPredict = {
    helpHtml(ctx) {
      esc = ctx.esc;
      state = ctx.state;
      return helpHtml();
    },
    tabHtml(tab, ctx) {
      esc = ctx.esc;
      state = ctx.state;
      return predictTabHtml(tab);
    },
  };
})();
