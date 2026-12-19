/** Predict-tab HTML (闪光/石/收集). ui.js owns panel state and events. */
(function () {
  'use strict';
  const PCWR = (globalThis.PCWR = globalThis.PCWR || {});

  let esc = (s) => String(s ?? '');
  let state = {};
  let infoTipHtml = () => '';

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
    return `<div class="pcwr-pred-h">化石闪光${
      res.note ? ` ${infoTipHtml(res.note, '化石说明')}` : ''
    }</div>
      <div class="pcwr-row"><span class="pcwr-label">下一次闪光化石</span>${esc(next)}</div>
      <div class="pcwr-pred-h">你当前的探险化石</div>
      <div class="pcwr-pred-list">${batches || '<div class="pcwr-row pcwr-dim">现在没有正在进行或待领取的化石</div>'}</div>`;
  }

  /** Cap upcoming shiny hits shown in panel (dense list; engine still scans deeper). */
  const SHINY_SHOW = 3;

  function shinyHitKind(h, res) {
    const natIdx = new Set((res.natural || []).map((x) => x.index));
    return natIdx.has(h.index) ? '自然' : '星桃';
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
      ? `本区已达成 · ${res.rateLabel || '1/1024'}`
      : `本区未达成 · ${res.rateLabel || '1/2048'}`;
    const nat = res.nextNatural?.remaining;
    const boost = res.nextBoosted?.remaining;
    const berryOnly = res.nextBerryOnly?.remaining;
    const berryOn = res.shinyBuff > 1;
    const actual = berryOn ? boost : nat;
    const actualLabel = berryOn ? '已吃星桃' : '未吃星桃';
    // Unified upcoming list (boosted order = chronologic); max 2–3 rows.
    const hits = (res.boosted || []).slice(0, SHINY_SHOW);
    const hitRows = hits
      .map((h, i) => {
        const kind = shinyHitKind(h, res);
        const kindCls = kind === '自然' ? 'nat' : 'berry';
        return (
          `<div class="pcwr-pred-row">` +
          `<span class="pcwr-pred-idx">#${i + 1}</span>` +
          `<span class="pcwr-pred-main">约 <b class="pcwr-pct">${h.remaining}</b> 场后</span>` +
          `<span class="pcwr-pred-tag ${kindCls}">${kind}</span>` +
          `</div>`
        );
      })
      .join('');
    const shinyExtra = [res.note, res.tip].filter(Boolean).join('\n');
    const summary =
      `下一闪 <span class="pcwr-pct">${actual != null ? actual : '—'}</span> 场` +
      ` · 自然 ${nat != null ? nat : '—'}` +
      ` · 星桃 ${berryOnly != null ? berryOnly : '—'}` +
      ` · ${esc(actualLabel)}`;
    return `<div class="pcwr-predict">
      ${predictRefreshBar()}
      <div class="pcwr-pred-h">野外闪光 · ${esc(res.regionName || '当前地区')} · ${esc(rateTxt)}${
        berryOn ? ' · 星桃中' : ''
      }${shinyExtra ? ` ${infoTipHtml(shinyExtra, '闪光说明')}` : ''}</div>
      <div class="pcwr-pred-summary">${summary}</div>
      <div class="pcwr-pred-h">接下来 ${hits.length || 0}/${SHINY_SHOW}</div>
      <div class="pcwr-pred-dense">${
        hitRows || '<div class="pcwr-row pcwr-dim">暂未算到</div>'
      }</div>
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
    const grindLines = (s.grind || []).map((g) => {
      let line = `刷：${g.line}`;
      if (g.poolLv) line += ` · 路上均Lv.${Math.round(g.poolLv)}`;
      if (g.best) line += ' · 推荐';
      if (g.lock) line += ' · 未解锁';
      return line;
    });
    const tipBits = [];
    if (s.rules) tipBits.push(`条件：${s.rules}`);
    if (grindLines.length) tipBits.push(grindLines.join('\n'));
    if (s.grindBest?.why) tipBits.push(`推荐理由：${s.grindBest.why}`);
    const tip = tipBits.length ? infoTipHtml(tipBits.join('\n'), '超级石说明') : '';
    const recommend = s.grindBest
      ? `<div class="pcwr-stone-status">推荐去 ${esc(
          s.grindBest.place || s.grindBest.line,
        )}${
          s.grindBest.remaining != null
            ? ` · 差 ${s.grindBest.remaining} 次野外`
            : ''
        }${
          s.grindBest.poolLv
            ? ` · 路上均Lv.${Math.round(s.grindBest.poolLv)}`
            : ''
        }</div>`
      : '';
    const placeShort = places || (s.hint ? String(s.hint) : '');
    const metaBits = [
      kindLabel(s.kind),
      when,
      next,
      !s.complete ? own : '',
      placeShort ? `地点 ${placeShort}` : '',
    ].filter(Boolean);
    return `<div class="pcwr-pred-card pcwr-stone-row${farm.now ? ' pcwr-stone-now' : farm.timeOk ? ' pcwr-stone-soon' : ''}">
      <div class="pcwr-stone-title"><b>${esc(s.name)}</b>${badge}${tip}</div>
      ${farm.detail ? `<div class="pcwr-stone-status">${esc(farm.detail)}</div>` : ''}
      <div class="pcwr-pred-meta">${esc(metaBits.join(' · '))}</div>
      ${recommend}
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
    const stonesHeadTip = [res.note, hint].filter(Boolean).join('\n');
    return `<div class="pcwr-predict">
      ${predictRefreshBar()}
      <div class="pcwr-pred-h">超级石${
        stonesHeadTip ? ` ${infoTipHtml(stonesHeadTip, '超级石说明')}` : ''
      }</div>
      <div class="pcwr-subpanes">
        <button type="button" data-stone-pane="field" class="${pane === 'field' ? 'on' : ''}">野外</button>
        <button type="button" data-stone-pane="raid" class="${pane === 'raid' ? 'on' : ''}">超级团体战</button>
      </div>
      <div class="pcwr-pred-list">${open.map(stoneCard).join('') || '<div class="pcwr-row pcwr-dim">暂无</div>'}</div>
      <div class="pcwr-pred-h">其它或已集齐</div>
      <div class="pcwr-pred-list">${rest.slice(0, 12).map(stoneCard).join('') || '<div class="pcwr-row pcwr-dim">暂无</div>'}</div>
    </div>`;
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
      <div class="pcwr-pred-h">收集${
        res.note ? ` ${infoTipHtml(res.note, '收集说明')}` : ''
      }</div>
      <div class="pcwr-row"><span class="pcwr-label">达成</span>已达成地区 <span class="pcwr-pct">${res.completeCount}</span>/${res.regionCount} · 缺口合计 <span class="pcwr-pct">${res.missingTotal}</span> 种</div>
      <div class="pcwr-pred-list">${rows}</div>
    </div>`;
  }

  function helpHtml() {
    return `<div class="pcwr-predict pcwr-help">
      <div class="pcwr-pred-h">只读：在本地副本上算，不改队伍、不写存档。推荐请到游戏里手动换上。</div>
      <div class="pcwr-pred-card"><b>这场怎么打</b>
        <div class="pcwr-pred-meta">传说 / 联盟 / 活动。活动里：周二传说超级团体战 → 天气窗超级团体战 → 世界首领 → 今日团体战。掉落在「超级石」，胜率在「活动」。按钮缩略为「胜率 / 阵容 / 目标」：胜率用当前队（60 局抽样会抖）；阵容不得弱于当前队；目标是假想满级档，可能低于一键优化。这三项计算时盒子按满级（默认 100）入算，格子仍显示真实等级。传说与天气超级团体战同样三按钮；传说走 zone 队 + 精英规则，不算捕捉球概率。糖果工厂为「深度 / 阵容」；地下通道会按期望层给出出发层建议和收益梯度；练级按真实等级。</div></div>
      <div class="pcwr-pred-card"><b>地下通道出发层</b>
        <div class="pcwr-pred-meta">按这趟能打到的层数选出发。1–229 从 1 层，230–249 从 50 层，250–269 从 75 层，270–323 从 100 层，324 及以上从 150 层。25 层无加成，不要选。活动页地下通道卡上有同一张表。</div></div>
      <div class="pcwr-pred-card"><b>去哪练</b>
        <div class="pcwr-pred-meta">练级：各已开地区取冠军关与最高野外，不限时跑完再按 XP/步比较。打不过的关（胜率过低）不会当推荐。通关后只重打单关。点「重算练级」刷新。</div></div>
      <div class="pcwr-pred-card"><b>下一闪 / 下一石</b>
        <div class="pcwr-pred-meta">闪光含野外与化石。超级石分野外与超级团体战；时段未到会显示大约几小时后。无固定道路的石（如班基拉斯）任意处打赢目标精灵即计次。</div></div>
      <div class="pcwr-pred-card"><b>图鉴</b>
        <div class="pcwr-pred-meta">收集看图鉴收录（进化过即算），与游戏 ✨×2 一致；达成后仅本区野外/化石异色 ×2。</div></div>
      <div class="pcwr-pred-meta">拖标题栏移动面板；尺寸固定。点精灵格复制中文名。工具栏图标打开说明（无后台脚本）；助手在顶栏「支持」按钮旁边。</div>
    </div>`;
  }

  function predictTabHtml(tab) {
    try {
      const run = () => {
        if (tab === 'shiny' || tab === 'fossils') return shinyTabHtml();
        if (tab === 'stones') return stonesTabHtml();
        if (tab === 'dex') return dexTabHtml();
        return '';
      };
      if (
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
      infoTipHtml = ctx.infoTipHtml || (() => '');
      return helpHtml();
    },
    tabHtml(tab, ctx) {
      esc = ctx.esc;
      state = ctx.state;
      infoTipHtml = ctx.infoTipHtml || (() => '');
      return predictTabHtml(tab);
    },
  };
})();
