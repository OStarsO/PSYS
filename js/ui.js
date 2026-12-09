/* ============================================
   UI 模块：名单系统（射手记账/导出 CSV）、概率设置与校验、
   动画速度、结果展示方式、按射手统计与重置
   ============================================ */
window.SD = window.SD || {};

SD.UI = (function () {
  const { SCORES, validate, normalize, fixLargest, areaConfig } = SD.Probability;
  let config = {};
  // 名单：每个射手独立记账 { id, name, shots, total, last, records:[{ts,s}] }
  let roster = [];
  let curIdx = -1;
  let pendingShotId = null; // 开火瞬间锁定的射手 id（结算按 id 查找，杜绝记错人）
  let confirmCb = null;     // 确认弹窗回调
  let idSeq = 1;            // 射手 id 序号

  /* ---------- 课堂 / 成长 / 会话 状态 ---------- */
  let roundsOn = false;       // 回合制
  let roundNo = 1;            // 当前轮次
  let roundShots = {};        // 本轮已射：{ shooterId: score }
  /* ---------- 模式与队伍 ---------- */
  let mode = 'single';        // 'single' 单人（原实现） | 'team' 队伍
  let teams = [];             // 动态队伍：[{ id, name, members: [shooterId] }]
  let activeTeamId = '';      // 顶栏选中的当前计分队伍
  let teamView = false;       // 名单面板视图：false=名单 / true=队伍管理（面板内独立切换）
  const MAX_TEAMS = 100;      // 最多 100 支队伍
  const MAX_TEAM_MEMBERS = 20;// 每队最多 20 人
  let rollLog = [];           // 抽签日志：[{ts, name, id, score, cfg}]
  let activities = [];        // 场次元数据：[{id, name, createdAt}]（不含 roster/log）
  let actData = {};           // 场次数据：{ [id]: { roster, log } }（内存镜像）
  let activeActId = '';
  let pin = '';               // 概率配置 PIN
  let unlocked = false;       // 本次会话是否已解锁概率
  let sfxVol = 0.8;
  let muted = false;
  let fastMode = false;
  // 画质增强（默认全关，独立开关）
  let hqRes = false, hqAA = false, hqLight = false, hqColor = false;
  let onboarded = false;
  let progress = { xp: 0, streak: 0, best: 0, achievements: {}, dailyDate: '', dailyScore: 0, dailyDone: false };

  const $ = (id) => document.getElementById(id);
  const curShooter = () => (curIdx >= 0 && curIdx < roster.length) ? roster[curIdx] : null;
  const newId = () => 's' + Date.now().toString(36) + '_' + (idSeq++);

  function init() {
    let inputDebounce = null;
    // 先创建概率输入行，再载入状态（loadState 需要向输入框写值）
    const wrap = $('probInputs');
    for (const s of SCORES) {
      const row = document.createElement('div');
      row.className = 'prob-row';
      row.innerHTML =
        '<label class="prob-label">' + s + ' 分</label>' +
        '<input type="number" id="prob_' + s + '" min="0" step="0.01" class="pixel-input">' +
        '<span class="pct">%</span>';
      wrap.appendChild(row);
      $('prob_' + s).addEventListener('input', () => {
        // 防抖：避免输入中间态（如想输 58，先变成 5）满屏报红，顿一下再校验
        clearTimeout(inputDebounce);
        inputDebounce = setTimeout(readInputs, 320);
      });
    }

    loadState();
    // 结果展示方式
    $('dispMode').addEventListener('change', () => {
      persist();
      if ($('dispMode').value === 'card') hideBanner();
    });

    // 动画速度
    $('speedRange').addEventListener('input', (e) => {
      const v = Number(e.target.value);
      $('speedVal').textContent = v.toFixed(1) + 'x';
      SD.Game.setSpeed(v);
      persist();
    });

    // 环境音量
    $('ambVolRange').addEventListener('input', (e) => {
      const v = Number(e.target.value);
      $('ambVolVal').textContent = Math.round(v * 100) + '%';
      SD.Game.setAmbientVolume(v);
      persist();
    });

    $('applyBtn').addEventListener('click', applyConfig);
    $('normalizeBtn').addEventListener('click', () => applyFix(normalize(config), '已按比例归一化到 100%'));
    $('fixBtn').addEventListener('click', () => applyFix(fixLargest(config), '已从最大占比项扣除超出部分'));
    $('areaBtn').addEventListener('click', () => applyFix(areaConfig(), '已按靶面环区面积生成概率（几何最真实）'));

    $('fireBtn').addEventListener('click', async () => {
      readInputs(); // 先同步最新输入（防抖可能还没触发）
      const shooter = curShooter();
      if (mode === 'team') {
        // 队伍模式：计分对象 = 顶部选中的队伍（无需个人射手）
        const t = activeTeam();
        if (!t || !t.members.length) { flashStatus('请先在顶部选择一支有成员的队伍（名单里可编入成员）', 'bad'); return; }
      } else if (!shooter) { flashStatus('请先在名单中添加并选择射手，再开始射击', 'bad'); return; }
      if (!validate(config).valid) { flashStatus('概率配置无效，射击已锁定', 'bad'); return; }
      if (SD.Game.isBusy && SD.Game.isBusy()) return; // 双击防重
      // 新一轮射击开始：自动收起上一发的结算卡片与横幅
      hideCard();
      hideBanner();
      // 锁定：射手切换 + 名单编辑 + 射击按钮，分数归属开火瞬间选中的人
      pendingShotId = shooter.id;
      $('shooterSel').disabled = true;
      $('fireBtn').disabled = true;
      $('skipBtn').hidden = false;   // 动画期间可跳过
      $('auto10Btn').disabled = true;
      setRosterLocked(true);
      try {
        await SD.Game.fire();
      } catch (e) {
        notifyError('射击异常：' + ((e && e.message) ? e.message : e));
      } finally {
        $('shooterSel').disabled = false;
        $('skipBtn').hidden = true;
        $('auto10Btn').disabled = false;
        setRosterLocked(false);
        pendingShotId = null;
        readInputs();       // 重新校验并恢复射击按钮可用态
        renderShooterSel(); // 结束后同步下拉框里的 分数/发数 汇总
      }
    });
    // 右上角 ⚙ 设置按钮：开/关设置弹出面板
    $('settingsBtn').addEventListener('click', () => {
      $('settingsPop').classList.toggle('open');
      $('lbPop').classList.remove('open');
    });
    // 🏆 排行榜：开/关弹出面板（分数区域入口）
    $('lbBtn').addEventListener('click', () => {
      $('lbPop').classList.toggle('open');
      $('settingsPop').classList.remove('open');
      renderLeaderboard();
    });
    $('lbModeScore').addEventListener('click', () => setLbMode('score'));
    $('lbModeLuck').addEventListener('click', () => setLbMode('luck'));
    // 左侧伸缩面板：名单 / 流水 / 统计（三选一互斥展开，入口按钮整体位移，永不重叠）
    $('rosterTab').addEventListener('click', () => { openSidePanel('roster'); });
    $('ledgerTab').addEventListener('click', () => {
      const opening = openSidePanel('ledger');
      if (opening) renderLedger(); // 展开时刷新流水
    });
    $('rosterHint').addEventListener('click', () => { openSidePanel('roster'); });
    // 名单系统
    $('shooterSel').addEventListener('change', (e) => {
      curIdx = Number(e.target.value);
      if (roster.length && curIdx >= 0) { renderShooterSel(); } // 同步左侧高亮
      hideCard(); // 切换射手时收起上一人的结算卡片
      hideBanner();
      renderStats();
      persist();
    });
    $('rosterAddBtn').addEventListener('click', addShooter);
    $('rosterName').addEventListener('keydown', (e) => { if (e.key === 'Enter') addShooter(); });
    $('rosterRandBtn').addEventListener('click', randAddRoster);
    $('rosterResetBtn').addEventListener('click', resetRoster);
    $('exportBtn').addEventListener('click', exportScoreExcel);
    // 结算卡片右上角 ✕ 关闭
    $('cardClose').addEventListener('click', () => hideCard());
    // Toast 撤销按钮 & 确认弹窗按钮
    $('toastAct').addEventListener('click', () => {
      const fn = toastAction;
      toastAction = null;
      $('toast').classList.remove('show');
      if (fn) fn();
    });
    $('confirmOk').addEventListener('click', () => {
      $('confirmMask').classList.remove('open');
      const cb = confirmCb;
      confirmCb = null;
      if (cb) cb();
    });
    $('confirmCancel').addEventListener('click', () => {
      $('confirmMask').classList.remove('open');
      confirmCb = null;
    });
    $('resetStatsBtn').addEventListener('click', resetStats);
    $('resetViewBtn').addEventListener('click', () => SD.Game.resetView());

    /* ---------- 新功能绑定 ---------- */
    $('statsBtn').addEventListener('click', openStats);
    $('helpBtn').addEventListener('click', openHelp);
    $('muteBtn').addEventListener('click', toggleMute);
    $('skipBtn').addEventListener('click', () => SD.Game.skip());
    $('auto10Btn').addEventListener('click', runBurst);
    $('importBtn').addEventListener('click', openImport);
    $('modalClose').addEventListener('click', closeModal);
    $('pinBtn').addEventListener('click', onPinBtn);
    $('actSel').addEventListener('change', (e) => switchActivity(e.target.value));
    $('actNewBtn').addEventListener('click', newActivity);
    $('actExportBtn').addEventListener('click', exportReport);
    $('actLogBtn').addEventListener('click', exportRollLog);
    $('actRenameBtn').addEventListener('click', renameActivity);
    $('actDeleteBtn').addEventListener('click', deleteActivity);

    // 顶部两个独立按钮：左「单人」= 切单人模式；右「队伍」= 切队伍模式，队伍模式下再点 = 选择当前队伍
    $('modeSingleBtn').addEventListener('click', () => setMode('single'));
    $('modeTeamBtn').addEventListener('click', () => {
      if (mode !== 'team') { setMode('team'); return; }
      if (!teams.length) { notifyError('还没有队伍：到名单面板点「🛡 新建 / 管理队伍」创建'); return; }
      openTeamChooser();
    });
    $('teamMgrBtn').addEventListener('click', () => openTeamPicker(curIdx));

    // 名单面板视图切换（独立于顶部按钮）：名单视图 ↔ 队伍管理视图（仅队伍模式可见）
    $('viewToggleBtn').addEventListener('click', () => {
      teamView = !teamView;
      $('viewToggleBtn').textContent = teamView ? '📋 切换到名单视图' : '🛡 切换到队伍管理';
      renderShooterSel();
    });

    // 顶栏队伍选择列表：切换当前计分队伍
    $('teamSel').addEventListener('change', (e) => {
      activeTeamId = e.target.value;
      persistSettings();
      renderLeaderboard();
      renderTeamSel(); // 刷新右侧队伍按钮上的队名
      showToast('当前计分队伍：' + (activeTeam() ? activeTeam().name : '未选择'));
    });

    $('sfxVolRange').addEventListener('input', (e) => {
      sfxVol = Number(e.target.value);
      $('sfxVolVal').textContent = Math.round(sfxVol * 100) + '%';
      SD.Game.setSfxVolume(sfxVol);
      persist();
    });
    $('fastModeChk').addEventListener('change', (e) => {
      fastMode = e.target.checked;
      if (fastMode) {
        $('speedRange').value = '1.8';
        $('speedVal').textContent = '1.8x';
        SD.Game.setSpeed(1.8);
      }
      persist();
    });
    // 画质增强四个独立开关（默认全关）
    $('hqResChk').addEventListener('change', (e) => {
      hqRes = e.target.checked;
      SD.Game.setHqRes(hqRes);
      persistSettings();
      showToast(hqRes ? '高分辨率渲染：开启（缓冲 ×2）' : '高分辨率渲染：关闭');
    });
    $('hqAaChk').addEventListener('change', (e) => {
      hqAA = e.target.checked;
      SD.Game.setHqAA(hqAA);
      persistSettings();
      showToast(hqAA ? '抗锯齿：开启（已重建渲染器）' : '抗锯齿：关闭');
    });
    $('hqLightChk').addEventListener('change', (e) => {
      hqLight = e.target.checked;
      SD.Game.setHqLight(hqLight);
      persistSettings();
      showToast(hqLight ? '真实光影：开启（假阴影已隐藏）' : '真实光影：关闭');
    });
    $('hqColorChk').addEventListener('change', (e) => {
      hqColor = e.target.checked;
      SD.Game.setHqColor(hqColor);
      persistSettings();
      showToast(hqColor ? '色彩增强：开启' : '色彩增强：关闭');
    });
    $('roundsChk').addEventListener('change', (e) => {
      roundsOn = e.target.checked;
      roundShots = {};
      roundNo = 1;
      if (roundsOn && roster.length) { curIdx = 0; renderShooterSel(); }
      renderStats();
      persistSettings();
      showToast(roundsOn ? '回合制已开启：每轮每人 1 发' : '回合制已关闭');
    });

    bindKeys();
    applyPinState();
    renderActSel();

    SD.Game.setOnResult(onShotResult);
    SD.Game.setOnBurstResult(onBurstResult);
    readInputs(); // 首次载入即校验
    renderStats();
    renderActSel();
    if (!onboarded) setTimeout(() => openOnboarding(), 400);
  }

  /* ---------- Toast / 确认弹窗 / 通用安全工具 ---------- */
  let toastAction = null;
  let toastTimer = null;

  function showToast(msg, actionLabel, onAction, danger) {
    const t = $('toast');
    const act = $('toastAct');
    $('toastMsg').textContent = msg;            // textContent：纯文本，天然防 XSS
    t.classList.toggle('danger', !!danger);
    if (actionLabel) {
      act.textContent = actionLabel;
      act.style.display = '';
      toastAction = onAction;
    } else {
      act.style.display = 'none';
      toastAction = null;
    }
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      t.classList.remove('show');
      toastAction = null;
    }, 5000);
  }
  function notifyError(msg) { showToast(msg, null, null, true); }

  // 破坏性操作确认（替代浏览器原生 confirm，样式统一）
  function askConfirm(msg, onOk) {
    $('confirmMsg').textContent = msg;
    $('confirmMask').classList.add('open');
    confirmCb = onOk;
  }

  // 射击期间锁定名单编辑（切换/增删/导入导出）
  function setRosterLocked(locked) {
    ['rosterAddBtn', 'rosterRandBtn', 'rosterResetBtn', 'exportBtn', 'rosterName'].forEach((id) => {
      const el = $(id);
      if (el) el.disabled = locked;
    });
    $('rosterList').classList.toggle('locked', locked);
  }

  // 删除/重置前快照（5 秒撤销用）
  const snapshotRoster = () => JSON.parse(JSON.stringify(roster));
  function restoreRoster(snap) {
    roster = snap;
    if (curIdx >= roster.length) curIdx = roster.length - 1;
    if (curIdx < 0 && roster.length) curIdx = 0;
    renderShooterSel(); renderStats(); renderLedger(); persistData();
  }

  // CSV 字段转义：引号包裹 + 内部引号加倍 + 公式注入中和（= + - @ 开头前置单引号）
  function csvEscape(v) {
    let str = String(v == null ? '' : v);
    if (/^[=+\-@\t\r]/.test(str)) str = "'" + str;
    if (/[",\r\n]/.test(str)) str = '"' + str.replace(/"/g, '""') + '"';
    return str;
  }

  /* ---------- 名单系统 ---------- */
  const NAME_POOL = ['王铁柱', '李向阳', '赵子龙', '陈星辰', '刘小虎', '张阿福', '黄大胆', '周大壮', '吴铁蛋', '郑少年', '孙小妹', '钱多多'];

  function renderShooterSel() {
    const sel = $('shooterSel');
    sel.innerHTML = '';
    if (roster.length === 0) {
      const o = document.createElement('option');
      o.value = '-1'; o.textContent = '未选择射手';
      sel.appendChild(o); sel.value = '-1';
    } else {
      if (curIdx < 0 || curIdx >= roster.length) curIdx = 0;
      roster.forEach((r, i) => {
        const o = document.createElement('option');
        o.value = String(i);
        o.textContent = '🎯 ' + r.name + '（' + r.total + '分/' + r.shots + '发）';
        sel.appendChild(o);
      });
      sel.value = String(curIdx);

    }
    // 队伍管理视图（名单面板内独立切换的按钮控制）：显示队伍管理而非个人列表
    if (mode === 'team' && teamView) { renderTeamManage($('rosterList')); return; }

    // 左侧列表（点击选中，✕ 删除）—— 全部用 textContent 构建，杜绝 XSS
    const list = $('rosterList');
    list.innerHTML = '';
    roster.forEach((r, i) => {
      const row = document.createElement('div');
      row.className = 'roster-row' + (i === curIdx ? ' active' : '');
      const nameEl = document.createElement('span');
      nameEl.className = 'rr-name';
      nameEl.textContent = r.name;
      const statEl = document.createElement('span');
      statEl.className = 'rr-stat';
      statEl.textContent = r.shots + '发 / ' + r.total + '分';
      const delBtn = document.createElement('button');
      delBtn.className = 'rr-del';
      delBtn.title = '删除该射手';
      delBtn.textContent = '✕';
      delBtn.addEventListener('click', (e) => { e.stopPropagation(); delShooterAt(i); });
      row.appendChild(nameEl);
      row.appendChild(statEl);
      if (mode === 'team') {
        const chip = document.createElement('button');
        const t = teamOf(r.id);
        chip.className = 'team-chip' + (t ? ' tA' : '');
        chip.textContent = t ? t.name.slice(0, 6) : '＋队';
        chip.title = '点击选择要加入的队伍（每人限一队，每队上限 20 人）';
        chip.addEventListener('click', (e) => { e.stopPropagation(); openTeamPicker(i); });
        row.appendChild(chip);
      }
      row.appendChild(delBtn);
      row.addEventListener('click', () => {
        curIdx = i;
        renderShooterSel();
        renderStats();
        persist();
      });
      list.appendChild(row);
    });

    // 空名单醒目提示
    $('rosterHint').style.display = roster.length ? 'none' : 'flex';
  }

  function addShooter() {
    const inp = $('rosterName');
    const name = (inp.value || '').trim();
    if (!name) { flashStatus('请输入姓名再添加', 'bad'); return; }
    if (roster.some((r) => r.name === name)) { flashStatus('名单里已有同名射手', 'bad'); return; }
    roster.push({ id: newId(), name, shots: 0, total: 0, last: null, records: [] });
    curIdx = roster.length - 1;
    inp.value = '';
    renderShooterSel();
    renderStats();
    persist();
    showToast('射手「' + name + '」已加入名单并选中');
  }

  function delShooterAt(i) {
    if (i < 0 || i >= roster.length) return;
    if (SD.Game.isBusy && SD.Game.isBusy()) { notifyError('射击进行中，暂不能修改名单'); return; }
    const target = roster[i];
    askConfirm('确定删除射手「' + target.name + '」？\n其全部成绩（' + target.shots + ' 发 / ' + target.total + ' 分）将一并删除。', () => {
      const snap = snapshotRoster();
      roster.splice(i, 1);
      // 修正当前选中索引
      if (i === curIdx) curIdx = Math.min(i, roster.length - 1);
      else if (i < curIdx) curIdx -= 1;
      renderShooterSel();
      renderStats();
      renderLedger();
      persist();
      showToast('已删除射手「' + target.name + '」', '撤销', () => restoreRoster(snap), true);
    });
  }

  // 一键随机添加测试玩家（从名字池随机取 4 个不重名的）
  function randAddRoster() {
    if (SD.Game.isBusy && SD.Game.isBusy()) { notifyError('射击进行中，暂不能修改名单'); return; }
    const pool = NAME_POOL.filter((n) => !roster.some((r) => r.name === n));
    for (let i = pool.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    const picks = pool.slice(0, 4);
    if (picks.length === 0) { flashStatus('随机名字池已用完，请手动添加或重置名单', 'bad'); return; }
    picks.forEach((n) => roster.push({ id: newId(), name: n, shots: 0, total: 0, last: null, records: [] }));
    curIdx = roster.length - picks.length; // 选中第一个新射手
    renderShooterSel();
    renderStats();
    persist();
    showToast('已随机添加 ' + picks.length + ' 名测试射手：' + picks.join('、'));
  }

  // 一键重置名单（清空所有射手及其成绩）—— 二次确认 + 5 秒撤销
  function resetRoster() {
    if (SD.Game.isBusy && SD.Game.isBusy()) { notifyError('射击进行中，暂不能重置名单'); return; }
    askConfirm('确定重置名单？将清空所有射手及其全部成绩（含分数流水）。\n此操作可在 5 秒内撤销。', () => {
      const snap = snapshotRoster();
      roster = [];
      curIdx = -1;
      renderShooterSel();
      renderStats();
      renderLedger();
      persist();
      SD.Game.clearHoles();
      hideCard();
      showToast('名单已重置，所有射手成绩已清除', '撤销', () => restoreRoster(snap), true);
    });
  }

  // 一键导出 3 工作表 Excel：排行榜 / 名单汇总 / 完整流水（零依赖 xlsx-lite，file:// 可用）
  function exportScoreExcel() {
    try {
      saveActivity(); // 先把当前场次数据同步进 actData，再统一取数
      const fmtTime = (ts) => {
        const d = new Date(ts);
        const p = (n) => (n < 10 ? '0' + n : '' + n);
        return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
      };
      const avg = (r) => (r.shots ? Math.round((r.total / r.shots) * 100) / 100 : 0);

      // 汇总所有场次的名单与流水
      const acts = activities.map((a) => {
        const data = a.id === activeActId ? { roster: roster, log: rollLog } : loadActData(a.id);
        return { name: a.name, roster: (data.roster || []).map(sanitizeShooter).filter(Boolean), log: (data.log || []).filter((x) => x && isFinite(x.ts)) };
      });

      /* ---------- 第 1 表：排行榜视图 ---------- */
      const all = [];
      acts.forEach((a) => a.roster.forEach((r) => all.push({ act: a.name, r })));
      all.sort((x, y) => (y.r.total - x.r.total) || (y.r.shots - x.r.shots));
      const rankStyles = [7, 8, 9]; // 金 / 银 / 铜
      const s1 = {
        name: '排行榜',
        cols: [7, 18, 20, 10, 9, 10, 12, 16],
        freeze: 3,
        merges: [[0, 0, 0, 7], [1, 0, 1, 7]],
        rows: [
          { cells: [{ v: '🎯 射击训练 · 排行榜', s: 1 }], h: 30 },
          { cells: [{ v: '导出时间：' + fmtTime(Date.now()) + ' ｜ 共 ' + all.length + ' 名射手 ｜ ' + acts.length + ' 个名单 ｜ 数据保存在本地浏览器', s: 12 }], h: 18 },
          { cells: ['排名', '姓名', '所属名单', '总分', '发数', '平均分', '上次得分', '所在队伍'].map((t) => ({ v: t, s: 2 })), h: 22 }
        ]
      };
      all.forEach((it, i) => {
        const rank = i + 1;
        const hot = rank <= 3;
        const numS = hot ? rankStyles[rank - 1] : (i % 2 ? 6 : 4);
        const txtS = hot ? 3 : (i % 2 ? 5 : 3);
        const t = teamOf(it.r.id);
        const hasLast = it.r.last !== null && it.r.last !== undefined;
        s1.rows.push({ cells: [
          { v: rank, t: 'n', s: numS },
          { v: it.r.name, s: txtS },
          { v: it.act, s: txtS },
          { v: it.r.total, t: 'n', s: numS },
          { v: it.r.shots, t: 'n', s: numS },
          { v: avg(it.r), t: 'n', s: numS },
          hasLast ? { v: it.r.last, t: 'n', s: numS } : { v: '-', s: numS },
          { v: t ? t.name : '—', s: txtS }
        ] });
      });

      /* ---------- 第 2 表：名单 × 用户分数汇总 ---------- */
      const s2 = {
        name: '名单汇总',
        cols: [22, 18, 10, 9, 10, 12],
        freeze: 3,
        merges: [[0, 0, 0, 5], [1, 0, 1, 5]],
        rows: [
          { cells: [{ v: '📋 名单分数汇总（按名单 × 用户）', s: 1 }], h: 30 },
          { cells: [{ v: '每个名单中每位用户的分数总和；蓝底行为名单小计，末行为全部合计', s: 12 }], h: 18 },
          { cells: ['名单', '姓名', '总分', '发数', '平均分', '上次得分'].map((t) => ({ v: t, s: 2 })), h: 22 }
        ]
      };
      let grandTotal = 0, grandShots = 0;
      acts.forEach((a) => {
        const rs = a.roster.slice().sort((x, y) => y.total - x.total);
        rs.forEach((r, i) => {
          const s = i % 2 ? 6 : 4;
          const hasLast = r.last !== null && r.last !== undefined;
          s2.rows.push({ cells: [
            { v: a.name, s: i % 2 ? 5 : 3 },
            { v: r.name, s: i % 2 ? 5 : 3 },
            { v: r.total, t: 'n', s },
            { v: r.shots, t: 'n', s },
            { v: avg(r), t: 'n', s },
            hasLast ? { v: r.last, t: 'n', s } : { v: '-', s }
          ] });
        });
        const ts = rs.reduce((x, r) => x + r.total, 0);
        const tq = rs.reduce((x, r) => x + r.shots, 0);
        grandTotal += ts;
        grandShots += tq;
        s2.rows.push({ cells: [
          { v: a.name + ' 小计', s: 10 },
          { v: rs.length + ' 人', s: 10 },
          { v: ts, t: 'n', s: 10 },
          { v: tq, t: 'n', s: 10 },
          { v: tq ? Math.round((ts / tq) * 100) / 100 : 0, t: 'n', s: 10 },
          { v: '', s: 10 }
        ] });
      });
      s2.rows.push({ cells: [
        { v: '全部合计', s: 10 },
        { v: all.length + ' 人', s: 10 },
        { v: grandTotal, t: 'n', s: 10 },
        { v: grandShots, t: 'n', s: 10 },
        { v: grandShots ? Math.round((grandTotal / grandShots) * 100) / 100 : 0, t: 'n', s: 10 },
        { v: '', s: 10 }
      ] });

      /* ---------- 第 3 表：完整分数流水明细 ---------- */
      const s3 = {
        name: '流水明细',
        cols: [7, 20, 16, 18, 8, 10, 38],
        freeze: 3,
        merges: [[0, 0, 0, 6], [1, 0, 1, 6]],
        rows: [
          { cells: [{ v: '🧾 完整分数流水明细', s: 1 }], h: 30 },
          { cells: [{ v: '所有名单的每一发记录，按时间倒序；「概率配置」为开火瞬间的快照', s: 12 }], h: 18 },
          { cells: ['序号', '时间', '名单', '射手 / 队伍', '得分', '类型', '概率配置'].map((t) => ({ v: t, s: 2 })), h: 22 }
        ]
      };
      const allLog = [];
      acts.forEach((a) => (a.log || []).forEach((e) => allLog.push(Object.assign({ act: a.name }, e))));
      allLog.sort((x, y) => (y.ts - x.ts));
      allLog.forEach((e, i) => {
        const band = i % 2;
        s3.rows.push({ cells: [
          { v: i + 1, t: 'n', s: band ? 6 : 4 },
          { v: fmtTime(e.ts), s: band ? 5 : 3 },
          { v: e.act, s: band ? 5 : 3 },
          { v: e.name, s: band ? 5 : 3 },
          { v: e.score, t: 'n', s: band ? 6 : 4 },
          { v: e.burst ? '10 连发' : '单发', s: band ? 6 : 4 },
          { v: e.cfg ? JSON.stringify(e.cfg) : '-', s: band ? 5 : 3 }
        ] });
      });

      // 生成并下载
      const blob = SD.XlsxLite.buildWorkbook([s1, s2, s3]);
      const d = new Date();
      const p2 = (n) => (n < 10 ? '0' + n : '' + n);
      const stamp = '' + d.getFullYear() + p2(d.getMonth() + 1) + p2(d.getDate()) + '_' + p2(d.getHours()) + p2(d.getMinutes());
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download = '射击成绩_' + stamp + '.xlsx';
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(link.href), 2000);
      showToast('已导出 Excel：排行榜 / 名单汇总 / 流水明细（3 个工作表）');
    } catch (e) {
      notifyError('Excel 导出失败：' + (e && e.message ? e.message : e));
    }
  }
  function exportCSV() {
    const rows = ['射手,第几发,时间,得分'];
    for (const r of roster) {
      r.records.forEach((rec, i) => {
        rows.push([
          csvEscape(r.name), String(i + 1),
          csvEscape(new Date(rec.ts).toLocaleString('zh-CN')), String(rec.s)
        ].join(','));
      });
    }
    if (roster.length === 0 || rows.length === 1) { flashStatus('名单为空或暂无射击记录', 'bad'); return; }
    // BOM 头保证 Excel 正确识别 UTF-8 中文
    const blob = new Blob(['\uFEFF' + rows.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    a.href = URL.createObjectURL(blob);
    a.download = '射击成绩明细_' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '_' + pad(d.getHours()) + pad(d.getMinutes()) + '.csv';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(a.href);
    flashStatus('成绩明细已导出为 CSV 文件', 'ok');
  }

  /* ---------- 配置读取与校验 ---------- */
  function getConfig() { return config; }

  function readInputs() {
    for (const s of SCORES) config[s] = Number($('prob_' + s).value);
    const check = validate(config);
    renderValidation(check);
    persist();
  }

  function applyConfig() {
    readInputs();
    const check = validate(config);
    if (check.valid) flashStatus('配置已应用：' + check.message, 'ok');
    else flashStatus('应用失败：' + check.message, 'bad');
  }

  function applyFix(fixed, msg) {
    if (!fixed) { flashStatus('无法自动修正，请手动调整', 'bad'); return; }
    config = fixed;
    for (const s of SCORES) $('prob_' + s).value = config[s];
    const check = validate(config);
    renderValidation(check);
    persist();
    flashStatus(msg + '（你已确认修改）', 'ok');
  }

  function renderValidation(check) {
    const badge = $('probStatus');
    const fireBtn = $('fireBtn');
    badge.textContent = '总和: ' + check.sum + '%';
    badge.className = 'badge ' + (check.valid ? 'ok' : 'bad');
    $('probMsg').textContent = check.message;
    $('probMsg').className = 'prob-msg ' + (check.valid ? 'ok' : 'bad');
    // 校验未通过 → 射击锁定（绝不静默修改概率）；归一化/修正/面积按钮始终可见，便于一键修好
    fireBtn.disabled = !check.valid;
    fireBtn.textContent = check.valid ? '开始射击' : '概率无效，射击已锁定';
    $('normalizeBar').classList.add('show');
  }

  function flashStatus(msg, cls) {
    const el = $('probMsg');
    el.textContent = msg;
    el.className = 'prob-msg ' + cls;
    clearTimeout(flashStatus._t);
    flashStatus._t = setTimeout(() => readInputs(), 2600);
  }

  /* ---------- 射击结果：记到开火时锁定的射手账上（按 id 查找） ---------- */
  function onShotResult(score, meta) {
    // 计分对象：单人 = 选中射手；队伍 = 顶部所选队伍全体成员（每人 +score）
    const recs = (mode === 'team' && activeTeam())
      ? activeTeam().members.map((id) => roster.find((r) => r.id === id)).filter(Boolean)
      : [pendingShotId
        ? roster.find((r) => r.id === pendingShotId)
        : curShooter()];
    const rec = recs[0];
    if (!rec) {
      notifyError(mode === 'team'
        ? '所选队伍暂无成员，本发成绩作废'
        : '该射手已被移除，本发成绩作废（未计入任何人）');
      return;
    }
    recs.forEach((r) => {
      r.shots += 1;
      r.total += score;
      r.last = score;
      r.records.push({ ts: Date.now(), s: score });
    });

    // 抽签日志（可复盘每一发：时间 / 射手(或队伍) / 得分 / 当时概率配置）
    const shotTeam = mode === 'team' ? activeTeam() : null;
    rollLog.push({ ts: (meta && meta.ts) || Date.now(), name: shotTeam ? shotTeam.name + '(全队)' : rec.name, id: rec.id, score, cfg: (meta && meta.cfg) || Object.assign({}, config), team: !!shotTeam });
    if (rollLog.length > 2000) rollLog.shift(); // 上限，防无限增长

    // 成长：XP + 连击 + 每日挑战
    progress.streak = score === 5 ? progress.streak + 1 : 0;
    progress.best = Math.max(progress.best, progress.streak);
    progress.xp += score * 10 + (score === 5 ? 10 : 0) + 5;
    const today = new Date().toISOString().slice(0, 10);
    if (progress.dailyDate !== today) {
      progress.dailyDate = today;
      progress.dailyScore = 0;
      progress.dailyDone = false;
    }
    progress.dailyScore += score;
    if (!progress.dailyDone && progress.dailyScore >= 20) {
      progress.dailyDone = true;
      progress.xp += 50;
      showToast('🎯 每日挑战完成：今日累计 20 分（+50 XP）');
    }
    checkAchievements();

    renderStats();
    renderShooterSel(); // 立即同步下拉框选项里的 总分/发数 汇总
    renderLedger();     // 分数流水同步新增一条
    persistData();      // 高频：只写当前场次数据
    const disp = $('dispMode').value; // 展示模式（勿与外层计分模式 mode 混名，此前曾因此 TDZ 报错）
    if (disp === 'card') showCard(score);
    else if (disp === 'banner') showBanner(score);
    else hideBanner(); // none 模式仅更新统计

    // 回合制（仅单人模式）：记录并自动轮到下一位
    if (mode !== 'team') advanceRound(rec.id, score);
  }

  // 结算卡片：底部弹出，4.5 秒自动收起；✕ 可提前关闭；只操作卡片元素，不影响任何流程状态
  let cardTimer = null;
  function hideCard() {
    clearTimeout(cardTimer);
    const card = $('resultCard');
    if (!card.classList.contains('show')) return;
    card.classList.remove('show');
    card.classList.add('hide');
    setTimeout(() => { if (!card.classList.contains('show')) card.classList.remove('hide'); }, 260);
  }
  function showCard(score) {
    const rec = curShooter();
    const card = $('resultCard');
    $('resultScore').textContent = score + ' 分';
    $('resultScore').className = 'result-score s' + score;
    $('resultMeta').textContent = rec
      ? rec.name + ' · 第 ' + rec.shots + ' 发 · 累计 ' + rec.total + ' 分 · 平均 ' +
        (rec.total / rec.shots).toFixed(2) + ' 分/发'
      : '';
    clearTimeout(cardTimer);
    card.classList.remove('show');
    card.classList.remove('hide');
    void card.offsetWidth; // 重置动画
    card.classList.add('show');
    cardTimer = setTimeout(() => hideCard(), 4500);

    // 队伍模式：结算卡内展示「当前计分队伍」每人的本发加分与累计
    const tb = $('teamBreakdown');
    if (mode === 'team' && rec) {
      const t = activeTeam();
      tb.hidden = false;
      tb.innerHTML = '';
      if (t && t.members.length) {
        tb.appendChild(el('div', 'tb-total-line',
          t.name + ' · ' + t.members.length + ' 人 · 每人 +' + score + ' · 队伍总分 ' + teamScore(t)));
        t.members.forEach((mid) => {
          const m = roster.find((r) => r.id === mid);
          if (!m) return;
          const row = el('div', 'tb-row');
          row.appendChild(el('span', 'tb-name', m.name));
          row.appendChild(el('span', 'tb-add', '+' + score));
          row.appendChild(el('span', 'tb-total', '累计 ' + m.total));
          tb.appendChild(row);
        });
      } else {
        tb.appendChild(el('div', 'tip', '所选队伍暂无成员：到名单面板编入后再射击'));
      }
    } else {
      tb.hidden = true;
    }
  }

  function showBanner(score) {
    const rec = curShooter();
    const b = $('resultBanner');
    b.textContent = (rec ? rec.name + ' 命中！' : '命中！') + '本次得分：' + score + ' 分';
    b.className = 'banner show s' + score;
    clearTimeout(showBanner._t);
    showBanner._t = setTimeout(() => { b.className = 'banner'; }, 2200);
  }
  function hideBanner() { $('resultBanner').className = 'banner'; }

  function renderStats() {
    const rec = curShooter();
    $('statLast').textContent = rec && rec.last !== null ? rec.last + ' 分' : '—';
    $('statCount').textContent = rec ? rec.shots : 0;
    $('statTotal').textContent = rec ? rec.total : 0;
    renderLeaderboard(); // 分数区域同步刷新排行榜与榜首徽章
  }

  /* ---------- 排行榜：分数榜 / 运气榜 ---------- */
  let lbMode = 'score';

  function sortedRoster(mode) {
    // 数据结构不变，仅排序视图：有成绩的在前，未射击的垫底
    const scored = roster.filter((r) => r.shots > 0);
    const rest = roster.filter((r) => r.shots === 0);
    const sorted = scored.slice().sort((a, b) => {
      if (mode === 'luck') {
        // 运气榜：平均分（总分/次数）高者靠前，次数少者为并列时的优先
        const ea = a.total / a.shots, eb = b.total / b.shots;
        if (eb !== ea) return eb - ea;
        return a.shots - b.shots;
      }
      // 分数榜：总分高者靠前，同分次数少者靠前
      if (b.total !== a.total) return b.total - a.total;
      return a.shots - b.shots;
    });
    return sorted.concat(rest);
  }

  function renderLeaderboard() {
    const list = $('lbList');
    if (!list) return;
    list.innerHTML = '';
    const sorted = sortedRoster(lbMode);
    if (sorted.length === 0 || sorted.every((r) => r.shots === 0)) {
      list.innerHTML = '<p class="tip">暂无射击记录，先去打几枪吧。</p>';
    } else {
      sorted.forEach((r, i) => {
        const row = document.createElement('div');
        row.className = 'lb-row' + (i === 0 ? ' rank1' : '');
        const avg = r.shots ? (r.total / r.shots).toFixed(2) : '—';
        const val = lbMode === 'luck' ? '平均 ' + avg + ' 分/发' : '累计 ' + r.total + ' 分';
        const rankEl = document.createElement('span');
        rankEl.className = 'lb-rank';
        rankEl.textContent = i === 0 ? '👑 1' : String(i + 1);
        const nameEl = document.createElement('span');
        nameEl.className = 'lb-name';
        nameEl.textContent = r.name;              // textContent：防 XSS
        const valEl = document.createElement('span');
        valEl.className = 'lb-val';
        valEl.textContent = val;
        const subEl = document.createElement('span');
        subEl.className = 'lb-sub';
        subEl.textContent = r.shots + '发';
        row.appendChild(rankEl); row.appendChild(nameEl); row.appendChild(valEl); row.appendChild(subEl);
        list.appendChild(row);
      });
    }
    // 顶栏榜首徽章（跟随当前排序模式）
    const top = sorted.find((r) => r.shots > 0);
    $('lbTop').textContent = top
      ? '榜首:' + top.name + ' ' + top.total + '分'
      : '榜首:—';

    // 队伍总分（队伍模式）：按成员实际得分累计
    if (mode === 'team' && teams.length) {
      teams.forEach((t) => {
        const members = t.members.map((mid) => roster.find((r) => r.id === mid)).filter(Boolean);
        const sum = members.reduce((s, m) => s + m.total, 0);
        const row = el('div', 'lb-row');
        row.appendChild(el('span', 'lb-rank', '🛡'));
        row.appendChild(el('span', 'lb-name', t.name));
        row.appendChild(el('span', 'lb-val', sum + ' 分'));
        row.appendChild(el('span', 'lb-sub', members.length + '/20人'));
        list.appendChild(row);
      });
    }
    updateRoundBadge();
  }

  function setLbMode(mode) {
    lbMode = mode;
    $('lbModeScore').classList.toggle('active', mode === 'score');
    $('lbModeLuck').classList.toggle('active', mode === 'luck');
    renderLeaderboard();
    persist();
  }

  /* ---------- 分数流水（左侧面板，时间倒序） ---------- */
  function renderLedger() {
    const list = $('ledgerList');
    if (!list) return;
    list.innerHTML = '';
    const entries = [];
    for (const r of roster) {
      for (const rec of r.records) entries.push({ name: r.name, ts: rec.ts, s: rec.s });
    }
    entries.sort((a, b) => b.ts - a.ts); // 最新在前
    if (entries.length === 0) {
      list.innerHTML = '<p class="tip">还没有得分记录，开始射击后这里会显示每次分数变动。</p>';
      return;
    }
    const shown = entries.slice(0, 200); // 上限 200 条，防卡顿
    const pad = (n) => String(n).padStart(2, '0');
    for (const e of shown) {
      const d = new Date(e.ts);
      const row = document.createElement('div');
      row.className = 'ledger-row';
      const tEl = document.createElement('span');
      tEl.className = 'ld-time';
      tEl.textContent = pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
      const nEl = document.createElement('span');
      nEl.className = 'ld-name';
      nEl.textContent = e.name;                  // textContent：防 XSS
      const sEl = document.createElement('span');
      sEl.className = 'ld-score s' + e.s;
      sEl.textContent = '+' + e.s + ' 分';
      row.appendChild(tEl); row.appendChild(nEl); row.appendChild(sEl);
      list.appendChild(row);
    }
    if (entries.length > shown.length) {
      const more = document.createElement('p');
      more.className = 'tip';
      more.textContent = '仅显示最近 ' + shown.length + ' 条（共 ' + entries.length + ' 条），导出 CSV 可查看全部。';
      list.appendChild(more);
    }
  }

  function resetStats() {
    // 重置所有人的分数与统计数据，但不删除名单中的人员（二次确认 + 5 秒撤销）
    if (SD.Game.isBusy && SD.Game.isBusy()) { notifyError('射击进行中，暂不能重置分数'); return; }
    askConfirm('确定重置所有人的分数与统计？\n名单中的人员会保留，但分数、次数与流水将全部清空。\n此操作可在 5 秒内撤销。', () => {
      const snap = snapshotRoster();
      roster.forEach((r) => { r.shots = 0; r.total = 0; r.last = null; r.records = []; });
      roundShots = {};
      roundNo = 1;
      progress.streak = 0;
      SD.Game.clearHoles();
      hideCard();
      hideBanner();
      renderShooterSel(); // 同步下拉框汇总归零
      renderLedger();     // 流水清空
      renderStats();
      persist();
      showToast('已重置所有射手的分数与统计（名单保留）', '撤销', () => restoreRoster(snap), true);
    });
  }

  /* ---------- 持久化（localStorage，完全本地） ---------- */
  const SCHEMA_VERSION = 1;

  // 校验并修复从存档读出的单条射手数据（坏数据不白屏，直接丢弃）
  function sanitizeShooter(r) {
    if (!r || typeof r.name !== 'string' || !r.name.trim()) return null;
    const shots = Math.max(0, Math.floor(Number(r.shots) || 0));
    const total = Math.max(0, Math.floor(Number(r.total) || 0));
    const records = Array.isArray(r.records)
      ? r.records
          .filter((x) => x && isFinite(x.ts) && isFinite(x.s))
          .map((x) => ({ ts: Number(x.ts), s: Math.max(0, Math.floor(Number(x.s))) }))
      : [];
    return {
      id: typeof r.id === 'string' && r.id ? r.id : newId(),
      name: r.name.slice(0, 24),
      shots, total,
      last: isFinite(r.last) ? Math.floor(Number(r.last)) : null,
      team: r.team === 'A' || r.team === 'B' ? r.team : null,
      records
    };
  }

  function handleQuota(e) {
    // 隐私模式 / 配额用尽：明确提示，不静默失败
    if (e && (e.name === 'QuotaExceededError' || e.code === 22)) {
      notifyError('本地存储空间不足，最新成绩可能无法保存，请导出 CSV 备份');
    }
  }

  // 数据落盘（高频：每次射击/改名单）：只写当前场次与进度，绝不重写其它场次
  function persistData() {
    try {
      saveActivity();
      localStorage.setItem('sd_act', activeActId);
      localStorage.setItem('sd_curIdx', String(curIdx));
      localStorage.setItem('sd_prog', JSON.stringify(progress));
      localStorage.setItem('sd_roster', JSON.stringify(roster)); // 兼容旧版读取路径
      if (activeActId) {
        localStorage.setItem(ACT_KEY(activeActId), JSON.stringify({ roster, log: rollLog }));
      }
    } catch (e) { handleQuota(e); }
  }

  // 设置落盘（低频：改概率/音量/课堂开关/场次元数据）
  function persistSettings() {
    try {
      localStorage.setItem('sd_schema', String(SCHEMA_VERSION));
      localStorage.setItem('sd_cfg', JSON.stringify(config));
      localStorage.setItem('sd_speed', $('speedRange').value);
      localStorage.setItem('sd_amb', $('ambVolRange').value);
      localStorage.setItem('sd_lbMode', lbMode);
      localStorage.setItem('sd_disp', $('dispMode').value);
      localStorage.setItem('sd_rounds', roundsOn ? '1' : '0');
      localStorage.setItem('sd_mode', mode);
      localStorage.setItem('sd_teams_v2', JSON.stringify(teams)); // 队伍：{id,name,members[]}
      localStorage.setItem('sd_active_team', activeTeamId);
      localStorage.setItem('sd_pin', pin);
      localStorage.setItem('sd_sfx', String(sfxVol));
      localStorage.setItem('sd_mute', muted ? '1' : '0');
      localStorage.setItem('sd_fast', fastMode ? '1' : '0');
      localStorage.setItem('sd_hqres', hqRes ? '1' : '0');
      localStorage.setItem('sd_hqaa', hqAA ? '1' : '0');
      localStorage.setItem('sd_hqlight', hqLight ? '1' : '0');
      localStorage.setItem('sd_hqcolor', hqColor ? '1' : '0');
      localStorage.setItem('sd_onboard', onboarded ? '1' : '0');
      // 场次只存元数据（id/name/createdAt），体积很小
      localStorage.setItem('sd_acts', JSON.stringify(activities.map((a) => ({ id: a.id, name: a.name, createdAt: a.createdAt }))));
      localStorage.setItem('sd_act', activeActId);
    } catch (e) { handleQuota(e); }
  }

  // 全量落盘：数据 + 设置（低频操作使用）
  function persist() { persistData(); persistSettings(); }

  function loadState() {
    // 配置：单独容错
    try {
      config = JSON.parse(localStorage.getItem('sd_cfg')) || Object.assign({}, SD.Probability.DEFAULT_CONFIG);
    } catch (e) {
      config = Object.assign({}, SD.Probability.DEFAULT_CONFIG);
    }
    // 名单：单独容错 + 结构校验 + 旧数据迁移（补 id）
    try {
      const savedSchema = Number(localStorage.getItem('sd_schema') || 0);
      const raw = localStorage.getItem('sd_roster');
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          roster = parsed.map(sanitizeShooter).filter(Boolean);
        }
      }
      if (savedSchema !== SCHEMA_VERSION) { /* 版本号在下次落盘时自动更新（此处不能 persist：场次元数据尚未载入） */ }
    } catch (e) {
      roster = [];
      notifyError('本地存档损坏，名单已重置（配置仍保留）');
    }

    // 课堂 / 成长 / 场次 / 音频设置
    try {
      roundsOn = localStorage.getItem('sd_rounds') === '1';
      mode = localStorage.getItem('sd_mode') === 'team' ? 'team' : 'single';
      activeTeamId = localStorage.getItem('sd_active_team') || '';
      const tv2 = JSON.parse(localStorage.getItem('sd_teams_v2') || 'null');
      if (Array.isArray(tv2)) {
        // 只保留结构合法的队伍；成员 id 过滤为仍存在于任意场次名单的人（切场时惰性过滤）
        teams = tv2.filter((t) => t && t.id && t.name).map((t) => ({
          id: t.id, name: String(t.name).slice(0, 12),
          members: Array.isArray(t.members) ? t.members.filter((x) => typeof x === 'string') : []
        }));
      }
      // 旧版迁移：roster.team('A'/'B') → 动态队伍
      const legacy = roster.filter((r) => r.team === 'A' || r.team === 'B');
      if (legacy.length) {
        ['A', 'B'].forEach((k) => {
          const ms = legacy.filter((r) => r.team === k).map((r) => r.id);
          if (ms.length) teams.push({ id: newId(), name: k + ' 队', members: ms });
        });
        roster.forEach((r) => { r.team = null; }); // 旧字段清空
      }
      const lg = JSON.parse(localStorage.getItem('sd_log') || '[]');
      if (Array.isArray(lg)) rollLog = lg.filter((x) => x && isFinite(x.ts));
      const pr = JSON.parse(localStorage.getItem('sd_prog') || 'null');
      if (pr && typeof pr === 'object') progress = Object.assign(progress, pr);
      const acts = JSON.parse(localStorage.getItem('sd_acts') || 'null');
      if (Array.isArray(acts)) {
        // 只保留元数据；旧版把 roster/log 塞在元数据里的，迁移到分键数据
        activities = acts.filter((a) => a && a.id)
          .map((a) => ({ id: a.id, name: a.name || '未命名场次', createdAt: a.createdAt || Date.now() }));
        acts.forEach((a) => {
          if (a && a.id && (Array.isArray(a.roster) || Array.isArray(a.log))) {
            actData[a.id] = {
              roster: Array.isArray(a.roster) ? a.roster.map(sanitizeShooter).filter(Boolean) : [],
              log: Array.isArray(a.log) ? a.log.filter((x) => x && isFinite(x.ts)) : []
            };
          }
        });
      }
      activeActId = localStorage.getItem('sd_act') || '';
      if (!activities.length) {
        activities = [{ id: newId(), name: '默认场次', createdAt: Date.now() }];
        actData[activities[0].id] = { roster: roster, log: rollLog };
        activeActId = activities[0].id;
      } else {
        const act = activities.find((a) => a.id === activeActId) || activities[0];
        activeActId = act.id;
        if (!actData[activeActId]) {
          // 未迁移过：用旧的 sd_roster + sd_log 作为该场次初始数据
          const oldLog = JSON.parse(localStorage.getItem('sd_log') || 'null');
          actData[activeActId] = {
            roster: roster,
            log: Array.isArray(oldLog) ? oldLog.filter((x) => x && isFinite(x.ts)) : []
          };
        }
        const data = loadActData(activeActId);
        if (data.roster.length) roster = data.roster;
        rollLog = data.log;
      }
      pin = localStorage.getItem('sd_pin') || '';
      sfxVol = Number(localStorage.getItem('sd_sfx') || '0.8');
      muted = localStorage.getItem('sd_mute') === '1';
      fastMode = localStorage.getItem('sd_fast') === '1';
      hqRes = localStorage.getItem('sd_hqres') === '1';
      hqAA = localStorage.getItem('sd_hqaa') === '1';
      hqLight = localStorage.getItem('sd_hqlight') === '1';
      hqColor = localStorage.getItem('sd_hqcolor') === '1';
      onboarded = localStorage.getItem('sd_onboard') === '1';
    } catch (e) { /* 新字段容错：忽略 */ }

    try {
      const ci = Number(localStorage.getItem('sd_curIdx'));
      curIdx = (isFinite(ci) && ci >= -1 && ci < roster.length) ? ci : (roster.length ? 0 : -1);
      const sp = localStorage.getItem('sd_speed');
      if (sp) { $('speedRange').value = sp; $('speedVal').textContent = Number(sp).toFixed(1) + 'x'; SD.Game.setSpeed(Number(sp)); }
      const av = localStorage.getItem('sd_amb');
      if (av) { $('ambVolRange').value = av; $('ambVolVal').textContent = Math.round(Number(av) * 100) + '%'; SD.Game.setAmbientVolume(Number(av)); }
      const lm = localStorage.getItem('sd_lbMode');
      if (lm === 'score' || lm === 'luck') lbMode = lm;
      $('lbModeScore').classList.toggle('active', lbMode === 'score');
      $('lbModeLuck').classList.toggle('active', lbMode === 'luck');
      const dp = localStorage.getItem('sd_disp');
      if (dp) $('dispMode').value = dp;
    } catch (e) { /* 数值项容错：保持默认 */ }
    for (const s of SCORES) $('prob_' + s).value = config[s];
    // 应用新字段到 UI
    $('roundsChk').checked = roundsOn;
    $('modeSingleBtn').classList.toggle('hud-btn-active', mode === 'single');
    $('teamMgrBtn').hidden = mode !== 'team';
    $('viewToggleBtn').hidden = mode !== 'team';
    renderTeamSel();
    $('fastModeChk').checked = fastMode;
    // 画质增强：恢复勾选并应用到渲染器
    $('hqResChk').checked = hqRes;
    $('hqAaChk').checked = hqAA;
    $('hqLightChk').checked = hqLight;
    $('hqColorChk').checked = hqColor;
    SD.Game.setHqRes(hqRes);
    SD.Game.setHqAA(hqAA);
    SD.Game.setHqLight(hqLight);
    SD.Game.setHqColor(hqColor);
    $('sfxVolRange').value = sfxVol;
    $('sfxVolVal').textContent = Math.round(sfxVol * 100) + '%';
    SD.Game.setSfxVolume(sfxVol);
    SD.Game.setMuted(muted);
    $('muteBtn').textContent = muted ? '🔇' : '🔊';
    renderActSel();
    renderShooterSel();
  }

  /* ================= 通用弹窗 ================= */
  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }
  function openModal(title, body, actions) {
    $('modalTitle').textContent = title;
    const b = $('modalBody');
    b.innerHTML = '';
    if (typeof body === 'string') b.innerHTML = body;
    else if (body) b.appendChild(body);
    const acts = $('modalActions');
    acts.innerHTML = '';
    (actions || [{ label: '关闭' }]).forEach((a) => {
      const btn = el('button', 'pixel-btn small' + (a.danger ? ' danger' : ''), a.label);
      btn.addEventListener('click', () => {
        if (a.onClick) a.onClick();
        if (!a.keep) closeModal();
      });
      acts.appendChild(btn);
    });
    $('modalMask').classList.add('open');
  }
  function closeModal() { $('modalMask').classList.remove('open'); }
  const modalOpen = () => $('modalMask').classList.contains('open');

  /* ================= 统计 / 成长 ================= */
  const totalShots = () => roster.reduce((s, r) => s + r.shots, 0);
  const totalScore = () => roster.reduce((s, r) => s + r.total, 0);
  const hasScore = (v) => roster.some((r) => r.records.some((x) => x.s === v));
  const level = () => Math.floor(progress.xp / 120) + 1;

  const ACHV = [
    { id: 'first', name: '第一枪', desc: '完成第一次射击', test: () => totalShots() >= 1 },
    { id: 'five', name: '金心命中', desc: '打出一次 5 分', test: () => hasScore(5) },
    { id: 'ten', name: '十发成军', desc: '累计射出 10 发', test: () => totalShots() >= 10 },
    { id: 'fifty', name: '半百射手', desc: '累计总分达到 50', test: () => totalScore() >= 50 },
    { id: 'streak', name: '三连金心', desc: '连续 3 发命中 5 分', test: () => progress.best >= 3 },
    { id: 'team', name: '组队作战', desc: '至少一名射手编入队伍', test: () => teams.some((t) => t.members.length > 0) },
    { id: 'lvl5', name: '五级射手', desc: '等级达到 5 级', test: () => level() >= 5 }
  ];

  // 仿 Steam 右下角成就通知：滑入 → 停留 5 秒 → 滑出移除（点击可提前关闭）
  function showAchievement(a, xp) {
    const stack = $('achvStack');
    if (!stack) return;
    const card = el('div', 'achv');
    card.appendChild(el('div', 'achv-ico', '🏅'));
    const body = el('div', 'achv-body');
    body.appendChild(el('div', 'achv-tag', '成就已解锁'));
    body.appendChild(el('div', 'achv-name', a.name));
    body.appendChild(el('div', 'achv-xp', a.desc + (xp ? '　+' + xp + ' XP' : '')));
    card.appendChild(body);
    stack.appendChild(card);
    requestAnimationFrame(() => card.classList.add('show'));
    const dismiss = () => {
      if (!card.parentNode) return;
      card.classList.remove('show');
      card.classList.add('hide');
      setTimeout(() => { if (card.parentNode) card.parentNode.removeChild(card); }, 320);
    };
    card.addEventListener('click', dismiss);
    setTimeout(dismiss, 5000);
    // 最多同时显示 3 条，超出移除最旧的
    while (stack.children.length > 3) stack.removeChild(stack.firstChild);
  }

  function checkAchievements() {
    ACHV.forEach((a) => {
      if (progress.achievements[a.id]) return;
      let ok = false;
      try { ok = a.test(); } catch (e) { ok = false; }
      if (ok) {
        progress.achievements[a.id] = Date.now();
        progress.xp += 20; // 成就奖励
        showAchievement(a, 20); // Steam 风格右下角通知
      }
    });
  }

  function computeStats() {
    const recs = [];
    roster.forEach((r) => r.records.forEach((x) => recs.push({ name: r.name, s: x.s, ts: x.ts })));
    recs.sort((a, b) => a.ts - b.ts);
    const dist = [0, 0, 0, 0, 0, 0];
    recs.forEach((x) => { dist[Math.max(0, Math.min(5, x.s))]++; });
    return { shots: recs.length, total: recs.reduce((s, x) => s + x.s, 0),
             dist, max: Math.max.apply(null, dist.concat([0])), last50: recs.slice(-50) };
  }

  function openStats() {
    const st = computeStats();
    const wrap = el('div');
    const grid = el('div', 'stat-grid');
    [['总发射', st.shots + ' 发'], ['总分', st.total + ' 分'],
     ['平均', (st.shots ? (st.total / st.shots).toFixed(2) : '0.00') + ' 分/发'],
     ['最高连击', progress.best + ' 连']].forEach(([k, v]) => {
      const c = el('div', 'stat-cell');
      c.appendChild(el('div', '', k));
      c.appendChild(el('b', '', v));
      grid.appendChild(c);
    });
    wrap.appendChild(grid);
    const lvRow = el('div', 'opt-row');
    lvRow.appendChild(el('label', '', '等级'));
    lvRow.appendChild(el('span', 'opt-val', 'Lv.' + level() + '（' + progress.xp + ' XP）'));
    wrap.appendChild(lvRow);

    wrap.appendChild(el('div', 'tip', '分数分布'));
    for (let s = 5; s >= 0; s--) {
      const row = el('div', 'dist-row');
      row.appendChild(el('span', 'dist-label', s + ' 分'));
      const bar = el('div', 'dist-bar');
      const fill = el('div', 'dist-fill');
      fill.style.width = (st.max ? (st.dist[s] / st.max * 100) : 0) + '%';
      if (s === 0) fill.style.background = '#5a5f68';
      bar.appendChild(fill);
      row.appendChild(bar);
      row.appendChild(el('span', 'dist-val', st.dist[s] + ' 发'));
      wrap.appendChild(row);
    }

    // 概率设定 vs 实际频率：直接回答“概率准不准”
    wrap.appendChild(el('div', 'tip', '概率设定 vs 实际频率'));
    ['5', '3', '2', '1', '0'].forEach((s) => {
      const set = Number(config[s]) || 0;
      const act = st.shots ? (st.dist[Number(s)] / st.shots * 100) : 0;
      const row = el('div', 'dist-row');
      row.appendChild(el('span', 'dist-label', s + ' 分'));
      const bar = el('div', 'dist-bar');
      const fill = el('div', 'dist-fill');
      fill.style.width = Math.min(100, act) + '%';
      if (s === '0') fill.style.background = '#5a5f68';
      bar.appendChild(fill);
      row.appendChild(bar);
      row.appendChild(el('span', 'dist-val wide', '设 ' + set.toFixed(2) + '%／实 ' + act.toFixed(1) + '%'));
      wrap.appendChild(row);
    });
    wrap.appendChild(el('div', 'tip', '最近 50 发（柱高 = 得分）'));    const spark = el('div', 'spark');
    if (st.last50.length) {
      st.last50.forEach((x) => {
        const i = el('i', x.s === 0 ? 's0' : '');
        i.style.height = Math.max(6, x.s / 5 * 100) + '%';
        spark.appendChild(i);
      });
    } else {
      spark.appendChild(el('span', 'tip', '暂无记录'));
    }
    wrap.appendChild(spark);

    wrap.appendChild(el('div', 'tip', '成就'));
    ACHV.forEach((a) => {
      const got = !!progress.achievements[a.id];
      const row = el('div', 'ledger-row');
      row.appendChild(el('span', 'ld-name', (got ? '🏅 ' : '🔒 ') + a.name));
      row.appendChild(el('span', 'ld-time', a.desc));
      wrap.appendChild(row);
    });
    wrap.appendChild(el('div', 'tip', '每日挑战：今日累计 ' + progress.dailyScore + ' / 20 分' +
      (progress.dailyDone ? '（已完成 ✓）' : '')));
    // 渲染进左侧伸缩面板（与名单/流水同款交互，不再用弹窗）
    const host = $('statsBody');
    host.innerHTML = '';
    host.appendChild(wrap);
    openSidePanel('stats');
  }

  /* ================= 名单批量导入 ================= */
  // 解析粘贴文本为姓名数组：识别 "a"、'a'、“a”、“a”、『a』 等包裹引号；
  // 引号内的逗号/空格不拆分；支持换行、逗号、顿号、分号、制表符分隔。
  function parseNames(text) {
    const out = [];
    const OPEN = { '"': '"', "'": "'", '“': '”', '‘': '’', '「': '」', '『': '』' };
    const SEP = /[,，、;；\t]/;
    // 先按行切，逐行做“引号感知”拆分
    String(text || '').split(/\r?\n/).forEach((line) => {
      const t = line.trim();
      if (!t) return;
      const parts = [];
      let cur = '';
      let quote = null;   // 当前处于哪个闭合引号内
      let quoted = false; // 当前片段是否来自引号包裹
      for (let i = 0; i < t.length; i++) {
        const ch = t[i];
        if (quote) {
          if (ch === quote) { quote = null; }      // 闭合引号（不写入内容）
          else cur += ch;
        } else if (OPEN[ch]) {
          quote = OPEN[ch];
          quoted = true;
        } else if (SEP.test(ch)) {
          parts.push({ s: cur, q: quoted });
          cur = '';
          quoted = false;
        } else {
          cur += ch;
        }
      }
      parts.push({ s: cur, q: quoted });

      parts.forEach(({ s, q }) => {
        // 去掉残留的引号/括号字符与首尾空白
        let name = s.replace(/["'“”‘’「」『』]/g, '').trim();
        if (!name) return;
        if (!q && /\s/.test(name)) {
          // 未加引号且含空格：按空格再拆（兼容“张三 李四 王五”）
          name.split(/\s+/).forEach((n) => {
            const v = n.replace(/["'“”‘’「」『』]/g, '').trim();
            if (v) out.push(v);
          });
        } else {
          out.push(name);
        }
      });
    });
    return out;
  }

  function openImport() {
    const wrap = el('div');
    wrap.appendChild(el('p', 'tip',
      '每行一个姓名，或用逗号/顿号/空格分隔（最多一次 50 人）。' +
      '支持 "张三"、‘李四’、“王五” 这类带引号的写法（引号会自动去掉）；重复姓名自动跳过。'));
    const ta = el('textarea', 'pixel-input');
    ta.rows = 8;
    ta.style.width = '100%';
    ta.placeholder = '"而法国"\n"阿迪斯"\n"我的单"';
    wrap.appendChild(ta);
    openModal('📥 批量导入名单', wrap, [
      { label: '取消' },
      {
        label: '导入',
        onClick: () => {
          const parsed = parseNames(ta.value);
          const names = parsed.slice(0, 50);
          let added = 0, dup = 0, long = 0;
          names.forEach((n) => {
            const nm = n.slice(0, 12);
            if (nm.length < n.length) long++;
            if (roster.some((r) => r.name === nm)) { dup++; return; }
            roster.push({ id: newId(), name: nm, shots: 0, total: 0, last: null, records: [], team: null });
            added++;
          });
              if (added) curIdx = roster.length - added;
          renderShooterSel(); renderStats(); persist();
          let msg = '导入完成：新增 ' + added + ' 人';
          if (dup) msg += '，跳过重名 ' + dup + ' 人';
          if (long) msg += '，超长截断 ' + long + ' 个';
          if (parsed.length > 50) msg += '（超出 50 人上限已忽略 ' + (parsed.length - 50) + ' 个）';
          showToast(msg);
        }
      }
    ]);
  }

  /* ================= 帮助 / 新手引导 ================= */
  function openHelp() {
    const wrap = el('div');
    const lines = [
      ['💡 基本流程', '左侧「名单」添加/选择射手 → 点「开始射击」→ 分数自动记入该射手名下。'],
      ['🎯 分数规则', '5 分落金心、3 分内红环、2 分白环、1 分外红环、0 分脱靶（靶外）。分数由其环区位置严格对应。'],
      ['⌨️ 快捷键', 'Space 射击/跳过　Esc 关闭　R 复位视角　F 全屏　1 分数榜　2 运气榜　M 静音'],
      ['👥 队伍', '勾选「队伍模式」后，点射手行的 A/B 徽标即可分队，排行榜底部显示团队总分。'],
      ['🔄 回合制', '勾选「回合制」后每轮每人 1 发，自动轮到下一位，本轮结束弹出排名。'],
      ['📥 数据', '流水面板可导出逐发明细 CSV；设置里可导出本场报告与抽签日志。']
    ];
    lines.forEach(([h, d]) => {
      wrap.appendChild(el('div', 'tip', h));
      wrap.appendChild(el('p', '', d));
    });
    openModal('❓ 帮助与快捷键', wrap);
  }

  function openOnboarding() {
    const wrap = el('div');
    const steps = el('div', 'guide-step');
    ['1 加射手', '2 开枪', '3 看成绩'].forEach((t) => steps.appendChild(el('span', 'on', t)));
    wrap.appendChild(steps);
    wrap.appendChild(el('p', '', '欢迎来到像素打靶！三步就能开玩：'));
    const ol = el('ol');
    ['点左侧「📋 名单」按 🎲 随机添加或手动输入，选中一名射手。',
     '点「开始射击」——动画约 3 秒，Space 或「跳过动画」可加速。',
     '点「🏆 榜首」看排行榜、点「📜 流水」看每一发记录、点「📊 统计」看分布与成就。'].forEach((t) => ol.appendChild(el('li', '', t)));
    wrap.appendChild(ol);
    openModal('👋 欢迎', wrap, [{ label: '开始吧', onClick: () => { onboarded = true; persist(); } }]);
  }

  /* ================= 回合制 ================= */
  function updateRoundBadge() {
    const b = $('roundBadge');
    b.hidden = !roundsOn;
    if (!roundsOn) return;
    const cur = curShooter();
    b.textContent = '第 ' + roundNo + ' 轮' + (cur ? ' · 轮到 ' + cur.name : '');
  }

  function advanceRound(shotId, score) {
    if (!roundsOn) return;
    roundShots[shotId] = score;
    const pending = roster.filter((r) => roundShots[r.id] === undefined);
    if (pending.length === 0) {
      // 本轮结束：弹本轮排名
      const rows = roster.map((r) => ({ name: r.name, score: roundShots[r.id] || 0 }))
        .sort((a, b) => b.score - a.score);
      const wrap = el('div');
      wrap.appendChild(el('div', 'tip', '第 ' + roundNo + ' 轮结果'));
      rows.forEach((r, i) => {
        const row = el('div', 'lb-row' + (i === 0 ? ' rank1' : ''));
        row.appendChild(el('span', 'lb-rank', i === 0 ? '👑 1' : String(i + 1)));
        row.appendChild(el('span', 'lb-name', r.name));
        row.appendChild(el('span', 'lb-val', r.score + ' 分'));
        wrap.appendChild(row);
      });
      openModal('🏁 第 ' + roundNo + ' 轮结束', wrap, [{
        label: '下一轮', onClick: () => {
          roundNo++;
          roundShots = {};
          if (roster.length) curIdx = 0;
          renderShooterSel(); renderStats(); persist();
        }
      }]);
      return;
    }
    const idx = roster.findIndex((r) => r.id === pending[0].id);
    if (idx >= 0) {
      curIdx = idx;
      renderShooterSel();
      renderStats();
      persistData();
      showToast('轮到 ' + roster[idx].name);
    }
  }

  /* ================= 模式切换与队伍（动态，≤100 支，每队 ≤20 人） ================= */
  function setMode(m) {
    if (mode === m) return;
    mode = m;
    $('modeSingleBtn').classList.toggle('hud-btn-active', m === 'single');
    if (m !== 'team') teamView = false; // 回到单人模式时恢复名单视图
    $('viewToggleBtn').hidden = m !== 'team';
    $('viewToggleBtn').textContent = '🛡 切换到队伍管理';
    renderTeamSel();
    renderShooterSel();
    renderStats();
    persistSettings();
    showToast(m === 'team'
      ? '队伍模式：顶部选择计分队伍；名单面板可切换「队伍管理」视图'
      : '单人模式：成绩只记个人');
  }

  const teamOf = (id) => teams.find((t) => t.members.includes(id)) || null;
  const activeTeam = () => teams.find((t) => t.id === activeTeamId) || teams[0] || null;
  // 顶部右侧按钮：单人模式显示「队伍」；队伍模式显示当前队名（点击打开队伍选择）
  function renderTeamSel() {
    const btn = $('modeTeamBtn');
    const sel = $('teamSel');
    const ss = $('shooterSel');
    // 选择区域切换：单人=个人名单；队伍=队伍选择列表（同一位置）
    if (ss) ss.hidden = mode === 'team';
    if (sel) {
      sel.hidden = mode !== 'team';
      sel.innerHTML = '';
      if (mode === 'team') {
        if (!teams.length) {
          const o = document.createElement('option');
          o.value = '';
          o.textContent = '（先在名单面板建队）';
          sel.appendChild(o);
        } else {
          teams.forEach((t) => {
            const o = document.createElement('option');
            o.value = t.id;
            o.textContent = '🛡 ' + t.name + '（' + t.members.length + '/' + MAX_TEAM_MEMBERS + '人 · ' + teamScore(t) + '分）';
            sel.appendChild(o);
          });
          if (!teams.some((t) => t.id === activeTeamId)) activeTeamId = teams[0].id;
          sel.value = activeTeamId;
        }
      }
    }
    // 右侧按钮文字：单人模式显示「队伍」；队伍模式显示当前队名（点击打开队伍选择）
    if (!btn) return;
    btn.textContent = mode === 'team'
      ? (activeTeam() ? '🛡 ' + activeTeam().name.slice(0, 6) : '选择队伍')
      : '队伍';
    btn.classList.toggle('hud-btn-active', mode === 'team');
    btn.hidden = false;
  }
  // 队伍选择弹窗：点选即设为当前计分队伍（编入成员在名单里管理）
  function openTeamChooser() {
    const wrap = el('div');
    wrap.appendChild(el('div', 'tip', '点选一支队伍作为当前计分队伍（成员编入在名单面板管理）。'));
    const list = el('div');
    function renderList() {
      list.innerHTML = '';
      teams.forEach((t) => {
        const isCur = activeTeam() === t;
        const row = el('div', 'lb-row' + (isCur ? ' rank1' : ''));
        row.appendChild(el('span', 'lb-rank', isCur ? '✓' : ''));
        row.appendChild(el('span', 'lb-name', t.name));
        row.appendChild(el('span', 'lb-val', t.members.length + '/' + MAX_TEAM_MEMBERS + '人'));
        const btn = el('button', 'pixel-btn small', isCur ? '当前' : '选它');
        btn.addEventListener('click', () => {
          activeTeamId = t.id;
          renderTeamSel();
          renderLeaderboard();
          persistSettings();
          showToast('当前计分队伍：' + t.name);
          closeModal();
        });
        row.appendChild(btn);
        list.appendChild(row);
      });
    }
    renderList();
    wrap.appendChild(list);
    openModal('🛡 选择当前计分队伍', wrap, [{ label: '完成' }]);
  }
  const teamScore = (t) => t.members.reduce((s, mid) => {
    const m = roster.find((r) => r.id === mid);
    return s + (m ? m.total : 0);
  }, 0);

  function assignTeam(id, team) {
    teams.forEach((t) => { t.members = t.members.filter((x) => x !== id); });
    if (team) {
      if (team.members.length >= MAX_TEAM_MEMBERS) {
        notifyError('「' + team.name + '」已满 ' + MAX_TEAM_MEMBERS + ' 人');
        return false;
      }
      team.members.push(id);
    }
    renderTeamSel();
renderShooterSel();
    renderStats();
    persistSettings();
    return true;
  }

  function createTeam(name) {
    if (teams.length >= MAX_TEAMS) { notifyError('队伍数量已达上限 ' + MAX_TEAMS + ' 支'); return null; }
    const t = { id: newId(), name, members: [] };
    teams.push(t);
    return t;
  }

  function renameTeam(t) {
    const wrap = el('div');
    const inp = el('input', 'pixel-input');
    inp.value = t.name;
    inp.maxLength = 12;
    inp.style.width = '100%';
    wrap.appendChild(inp);
    openModal('✏️ 重命名队伍', wrap, [
      { label: '取消' },
      {
        label: '保存',
        onClick: () => {
          const name = (inp.value || '').trim().slice(0, 12);
          if (!name) { notifyError('队伍名称不能为空'); return; }
          t.name = name;
          renderShooterSel();
          renderStats();
          persistSettings();
          showToast('队伍已重命名为「' + name + '」');
        }
      }
    ]);
  }

  // 队伍选择器：编入 / 移出 / 新建 / 重命名 / 删除（从名单行或管理按钮进入）
  function openTeamPicker(i) {
    const person = roster[i];
    if (!person && curIdx >= 0 && roster[curIdx]) person = roster[curIdx];
    const wrap = el('div');
    const note = el('div', 'tip',
      (person ? '当前射手：' + person.name + '（' + (teamOf(person.id) ? teamOf(person.id).name : '未编入') + '）。' : '') +
      '每队上限 ' + MAX_TEAM_MEMBERS + ' 人，每人只能加入一个队伍；最多 ' + MAX_TEAMS + ' 支队伍。');
    wrap.appendChild(note);

    {
      // 新建队伍：管理入口（无选中射手）也可用
      const row = el('div', 'opt-row');
      const inp = el('input', 'pixel-input');
      inp.placeholder = '新队伍名称';
      inp.maxLength = 12;
      inp.style.flex = '1';
      const addBtn = el('button', 'pixel-btn small', '＋新建');
      const doCreate = () => {
        const name = (inp.value || '').trim();
        if (!name) { notifyError('请输入队伍名称'); return; }
        const t = createTeam(name);
        if (t) {
          if (person) assignTeam(person.id, t);
          renderList();
          showToast('已创建「' + name + '」' + (person ? '并编入 ' + person.name : ''));
        }
        inp.value = '';
      };
      addBtn.addEventListener('click', doCreate);
      inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') doCreate(); });
      row.appendChild(inp);
      row.appendChild(addBtn);
      wrap.appendChild(row);
    }

    const list = el('div');
    function renderList() {
      list.innerHTML = '';
      if (!teams.length) {
        list.appendChild(el('div', 'tip', person ? '还没有队伍，用上方输入框创建。' : '还没有队伍。'));
        return;
      }
      teams.forEach((t, ti) => {
        const isMine = person && teamOf(person.id) === t;
        const row = el('div', 'lb-row' + (isMine ? ' rank1' : ''));
        row.appendChild(el('span', 'lb-rank', isMine ? '✓' : String(ti + 1)));
        row.appendChild(el('span', 'lb-name', t.name));
        row.appendChild(el('span', 'lb-val', t.members.length + '/' + MAX_TEAM_MEMBERS + '人'));
        if (person) {
          const joinBtn = el('button', 'pixel-btn small', isMine ? '移出' : '加入');
          joinBtn.addEventListener('click', () => {
            const ok = assignTeam(person.id, isMine ? null : t);
            if (ok) renderList();
          });
          row.appendChild(joinBtn);
        }
        const ren = el('button', 'pixel-btn small', '✏');
        ren.title = '重命名';
        ren.addEventListener('click', () => renameTeam(t));
        row.appendChild(ren);
        const del = el('button', 'pixel-btn small danger', '🗑');
        del.title = '删除队伍（成员变为未编入）';
        del.addEventListener('click', () => {
          askConfirm('确定删除队伍「' + t.name + '」？其 ' + t.members.length + ' 名成员将变为未编入。', () => {
            teams = teams.filter((x) => x !== t);
            renderTeamSel(); renderShooterSel(); renderStats(); persistSettings();
            showToast('已删除队伍「' + t.name + '」');
            closeModal();
            if (person) openTeamPicker(roster.indexOf(person));
          });
        });
        row.appendChild(del);
        list.appendChild(row);
      });
    }
    renderList();
    wrap.appendChild(list);
    openModal(person ? '🛡 队伍 · ' + person.name : '🛡 队伍管理', wrap, [{ label: '完成' }]);
  }

  // 队伍管理视图（名单面板「切换到队伍管理」按钮控制）
  function renderTeamManage(list) {
    list.innerHTML = '';
    list.appendChild(el('div', 'tip', '管理队伍：改名 / 删除 / 移出成员；编入成员请在「名单视图」中点行的「＋队」。'));
    if (!teams.length) list.appendChild(el('div', 'tip', '还没有队伍，点下方「＋ 新建队伍」。'));
    teams.forEach((t) => {
      const box = el('div', 'panel-box');
      box.style.marginBottom = '8px';
      const head = el('div', 'opt-row');
      head.appendChild(el('span', 'tb-name', '🛡 ' + t.name + '（' + t.members.length + '/' + MAX_TEAM_MEMBERS + '）'));
      head.appendChild(el('span', 'lb-val', '总分 ' + teamScore(t)));
      const ren = el('button', 'pixel-btn small', '✏');
      ren.title = '重命名';
      ren.addEventListener('click', () => renameTeam(t));
      const del = el('button', 'pixel-btn small danger', '🗑');
      del.title = '删除队伍';
      del.addEventListener('click', () => {
        askConfirm('确定删除队伍「' + t.name + '」？其 ' + t.members.length + ' 名成员将变为未编入。', () => {
          teams = teams.filter((x) => x !== t);
          renderShooterSel(); renderTeamSel(); renderStats(); persistSettings();
          showToast('已删除队伍「' + t.name + '」');
        });
      });
      head.appendChild(ren);
      head.appendChild(del);
      box.appendChild(head);
      if (!t.members.length) box.appendChild(el('div', 'tip', '（无成员，到名单视图点行的「＋队」编入）'));
      t.members.forEach((mid) => {
        const m = roster.find((r) => r.id === mid);
        const mrow = el('div', 'tb-row');
        mrow.appendChild(el('span', 'tb-name', m ? m.name : '（已删除成员）'));
        mrow.appendChild(el('span', 'tb-total', m ? m.shots + '发 / 累计 ' + m.total + '分' : ''));
        if (m) {
          const out = el('button', 'pixel-btn small', '×');
          out.title = '移出队伍';
          out.addEventListener('click', () => { assignTeam(m.id, null); renderShooterSel(); });
          mrow.appendChild(out);
        }
        box.appendChild(mrow);
      });
      list.appendChild(box);
    });
    const row = el('div', 'opt-row');
    const inp = el('input', 'pixel-input');
    inp.placeholder = '新队伍名称';
    inp.maxLength = 12;
    inp.style.flex = '1';
    const add = el('button', 'pixel-btn small', '＋ 新建队伍');
    add.addEventListener('click', () => {
      const name = (inp.value || '').trim();
      if (!name) { notifyError('请输入队伍名称'); return; }
      if (createTeam(name)) {
        inp.value = '';
        renderShooterSel(); renderTeamSel(); renderStats(); persistSettings();
        showToast('已创建「' + name + '」');
      }
    });
    row.appendChild(inp);
    row.appendChild(add);
    list.appendChild(row);
  }

  /* ================= 场次（活动）：元数据 + 分键数据 ================= */
  const pad2 = (n) => String(n).padStart(2, '0');
  const ACT_KEY = (id) => 'sd_actdata_' + id;

  // 把当前内存数据登记到当前场次（仅内存，落盘由 persist* 负责）
  function saveActivity() {
    if (!activeActId) return;
    actData[activeActId] = { roster: roster, log: rollLog };
  }

  // 读取某场次数据：内存优先，其次专属 localStorage 分键
  function loadActData(id) {
    if (actData[id]) return actData[id];
    try {
      const raw = localStorage.getItem(ACT_KEY(id));
      if (raw) {
        const d = JSON.parse(raw);
        const data = {
          roster: Array.isArray(d.roster) ? d.roster.map(sanitizeShooter).filter(Boolean) : [],
          log: Array.isArray(d.log) ? d.log.filter((x) => x && isFinite(x.ts)) : []
        };
        actData[id] = data;
        return data;
      }
    } catch (e) { /* 坏档忽略，按空场次处理 */ }
    const empty = { roster: [], log: [] };
    actData[id] = empty;
    return empty;
  }

  function renderActSel() {
    const sel = $('actSel');
    if (!sel) return;
    sel.innerHTML = '';
    activities.forEach((a) => {
      const o = document.createElement('option');
      o.value = a.id;
      o.textContent = a.name;
      sel.appendChild(o);
    });
    sel.value = activeActId;
  }

  function switchActivity(id) {
    if (!id || id === activeActId) return;
    saveActivity();
    persistData();               // 先落盘当前场次，切换不丢数据
    const act = activities.find((a) => a.id === id);
    if (!act) return;
    activeActId = id;
    const data = loadActData(id);
    roster = data.roster;
    rollLog = data.log;
    curIdx = roster.length ? 0 : -1;
    roundShots = {};
    roundNo = 1;
    renderShooterSel(); renderStats(); renderLedger(); renderActSel(); persistData();
    showToast('已切换到场次：' + act.name);
  }

  function newActivity() {
    const wrap = el('div');
    const inp = el('input', 'pixel-input');
    inp.placeholder = '场次名称，如 周三下午班';
    inp.style.width = '100%';
    wrap.appendChild(inp);
    openModal('➕ 新建场次', wrap, [
      { label: '取消' },
      {
        label: '创建',
        onClick: () => {
          const name = (inp.value || '').trim().slice(0, 24) || ('场次 ' + (activities.length + 1));
          saveActivity();
          const act = { id: newId(), name, createdAt: Date.now() };
          activities.push(act);
          actData[act.id] = { roster: [], log: [] };
          activeActId = act.id;
          roster = [];
          rollLog = [];
          curIdx = -1;
          roundShots = {};
          roundNo = 1;
          renderActSel(); renderShooterSel(); renderStats(); renderLedger(); persist();
          showToast('已新建场次：' + name);
        }
      }
    ]);
  }

  function renameActivity() {
    const act = activities.find((a) => a.id === activeActId);
    if (!act) return;
    const wrap = el('div');
    const inp = el('input', 'pixel-input');
    inp.value = act.name;
    inp.maxLength = 24;
    inp.style.width = '100%';
    wrap.appendChild(inp);
    openModal('✏️ 重命名场次', wrap, [
      { label: '取消' },
      {
        label: '保存',
        onClick: () => {
          const name = (inp.value || '').trim().slice(0, 24);
          if (!name) { notifyError('场次名称不能为空'); return; }
          act.name = name;
          renderActSel();
          persist();
          showToast('场次已重命名为「' + name + '」');
        }
      }
    ]);
  }

  function deleteActivity() {
    if (activities.length <= 1) { notifyError('至少保留一个场次，无法删除'); return; }
    const act = activities.find((a) => a.id === activeActId);
    if (!act) return;
    const shots = roster.reduce((s, r) => s + r.shots, 0);
    askConfirm('确定删除场次「' + act.name + '」？\n该场次 ' + roster.length + ' 名射手 / ' + shots + ' 发记录将一并删除，不可撤销。', () => {
      try { localStorage.removeItem(ACT_KEY(act.id)); } catch (e) { /* 忽略 */ }
      delete actData[act.id];
      activities = activities.filter((a) => a.id !== act.id);
      // 切到剩下的第一个场次
      activeActId = activities[0].id;
      const data = loadActData(activeActId);
      roster = data.roster;
      rollLog = data.log;
      curIdx = roster.length ? 0 : -1;
      roundShots = {};
      roundNo = 1;
      renderActSel(); renderShooterSel(); renderStats(); renderLedger(); persist();
      showToast('已删除场次「' + act.name + '」');
    });
  }

  /* ================= 导出：报告 / 抽签日志 ================= */
  function downloadCSV(filename, rows) {
    const blob = new Blob(['\uFEFF' + rows.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(a.href);
  }
  function stampName(prefix) {
    const d = new Date();
    return prefix + '_' + d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate()) +
      '_' + pad2(d.getHours()) + pad2(d.getMinutes()) + '.csv';
  }
  function exportReport() {
    const act = activities.find((a) => a.id === activeActId);
    const rows = ['场次,' + csvEscape(act ? act.name : '未命名'), '导出时间,' + csvEscape(new Date().toLocaleString('zh-CN')), ''];
    rows.push('射手,队伍,发数,总分,平均分');
    roster.forEach((r) => {
      const tm = teamOf(r.id);
      rows.push([csvEscape(r.name), tm ? csvEscape(tm.name) : '-', r.shots, r.total,
        r.shots ? (r.total / r.shots).toFixed(2) : '0.00'].join(','));
    });
    if (teams.length) {
      rows.push('');
      teams.forEach((t) => rows.push(csvEscape(t.name) + ',' + teamScore(t) + '分,' + t.members.length + '人'));
    }
    downloadCSV(stampName('本场报告'), rows);
    showToast('本场报告已导出');
  }
  function exportRollLog() {
    if (!rollLog.length) { notifyError('暂无抽签日志'); return; }
    const rows = ['时间,射手,得分,P5,P3,P2,P1,P0'];
    rollLog.forEach((e) => {
      const c = e.cfg || {};
      rows.push([csvEscape(new Date(e.ts).toLocaleString('zh-CN')), csvEscape(e.name), e.score,
        c[5], c[3], c[2], c[1], c[0]].join(','));
    });
    downloadCSV(stampName('抽签日志'), rows);
    showToast('抽签日志已导出（可复盘每一发）');
  }

  /* ================= PIN 锁概率 ================= */
  function applyPinState() {
    const locked = !!pin && !unlocked;
    for (const s of SCORES) {
      const e = $('prob_' + s);
      if (e) e.disabled = locked;
    }
    ['applyBtn', 'normalizeBtn', 'fixBtn'].forEach((id) => {
      const e = $(id);
      if (e) e.disabled = locked;
    });
    $('pinTip').textContent = pin
      ? (unlocked ? '已解锁（本次会话有效，刷新后重新锁定）' : '概率已锁定：输入 PIN 后点解锁')
      : '设置 PIN 后概率配置将被锁定，需 PIN 解锁（本地保存，仅防误改）。';
    $('pinBtn').textContent = pin ? (unlocked ? '重新锁定' : '解锁') : '锁定';
  }
  function onPinBtn() {
    const v = ($('pinInput').value || '').trim();
    if (!pin) {
      if (!/^\d{4}$/.test(v)) { notifyError('请输入 4 位数字 PIN'); return; }
      pin = v;
      unlocked = true;
      $('pinInput').value = '';
      applyPinState(); persist();
      showToast('已设置 PIN，概率配置已锁定');
    } else if (!unlocked) {
      if (v === pin) {
        unlocked = true;
        $('pinInput').value = '';
        applyPinState(); persist();
        showToast('已解锁概率配置');
      } else notifyError('PIN 不正确');
    } else {
      unlocked = false;
      applyPinState(); persist();
      showToast('已重新锁定概率配置');
    }
  }

  /* ================= 10 连发 / 静音 / 全屏 ================= */
  /* ================= 10 连发齐射（设置里的娱乐选项） ================= */
  async function runBurst() {
    if (SD.Game.isBusy()) { notifyError('上一发还未结束，请稍等'); return; }
    const shooter = curShooter();
    if (mode === 'team') {
      const t = activeTeam();
      if (!t || !t.members.length) { notifyError('队伍模式：请先选择一支有成员的队伍'); return; }
    } else if (!shooter) { notifyError('请先选择射手'); return; }
    const btn = $('auto10Btn');
    const prog = $('fireProgress');
    pendingShotId = shooter ? shooter.id : '';
    btn.disabled = true;
    prog.hidden = false;
    prog.textContent = '齐射 10 发中…';
    $('shooterSel').disabled = true;
    $('fireBtn').disabled = true;
    setRosterLocked(true);
    closeAllPopups(); // 收起设置面板，方便观看齐射
    try {
      await SD.Game.fireBurst(10);
    } catch (e) {
      notifyError('齐射异常：' + ((e && e.message) ? e.message : e));
    } finally {
      btn.disabled = false;
      prog.hidden = true;
      $('shooterSel').disabled = false;
      setRosterLocked(false);
      pendingShotId = null;
      readInputs();
      renderShooterSel();
    }
  }

  // 齐射结算：界面只显示总分；内部逐颗写入记录与流水（一颗一条）
  function onBurstResult(scores) {
    // 计分对象：单人 = 选中射手；队伍 = 顶部所选队伍全体成员（每人逐颗记入）
    const recs = (mode === 'team' && activeTeam())
      ? activeTeam().members.map((id) => roster.find((r) => r.id === id)).filter(Boolean)
      : [pendingShotId ? roster.find((r) => r.id === pendingShotId) : curShooter()];
    const rec = recs[0];
    if (!rec) { notifyError(mode === 'team' ? '所选队伍暂无成员，本次齐射成绩作废' : '该射手已被移除，本次齐射成绩作废'); return; }
    const shotTeam = mode === 'team' ? activeTeam() : null;
    const now = Date.now();
    const today = new Date().toISOString().slice(0, 10);
    if (progress.dailyDate !== today) {
      progress.dailyDate = today;
      progress.dailyScore = 0;
      progress.dailyDone = false;
    }
    let total = 0;
    scores.forEach((s, i) => {
      recs.forEach((r) => {
        r.shots += 1;
        r.total += s;
        r.last = s;
        r.records.push({ ts: now + i, s }); // 一颗子弹一条记录
      });
      rollLog.push({ ts: now + i, name: shotTeam ? shotTeam.name + '(全队)' : rec.name, id: rec.id, score: s, cfg: Object.assign({}, config), burst: true, team: !!shotTeam });
      total += s;
      progress.streak = s === 5 ? progress.streak + 1 : 0;
      progress.best = Math.max(progress.best, progress.streak);
      progress.xp += s * 10 + (s === 5 ? 10 : 0) + 5;
      progress.dailyScore += s;
    });
    if (rollLog.length > 2000) rollLog.splice(0, rollLog.length - 2000);
    if (!progress.dailyDone && progress.dailyScore >= 20) {
      progress.dailyDone = true;
      progress.xp += 50;
      showToast('🎯 每日挑战完成：今日累计 20 分（+50 XP）');
    }
    checkAchievements();
    renderStats();
    renderShooterSel();
    renderLedger();
    persistData(); // 高频：只写当前场次数据

    // 界面只展示总分，不逐条显示每发分数
    if ($('dispMode').value !== 'none') {
      const wrap = el('div');
      wrap.appendChild(el('div', 'tip', '10 连发 · 总得分'));
      const big = el('div', '', total + ' 分');
      big.style.cssText = 'font-size:36px;font-weight:bold;color:var(--gold);text-align:center;margin:6px 0 8px;';
      wrap.appendChild(big);
      wrap.appendChild(el('div', 'tip', mode === 'team'
        ? '共 10 颗子弹 · 已逐颗记入「' + (activeTeam() ? activeTeam().name : '') + '」全体成员成绩'
        : '共 10 颗子弹 · 已逐颗记入该射手成绩与流水'));
      openModal('💥 齐射结果', wrap, [{ label: '好' }]);
    } else {
      showToast('10 连发完成：总得分 ' + total + ' 分');
    }
    if (mode !== 'team') advanceRound(rec.id, total); // 回合制（仅单人模式）中齐射按一回合计
  }
  function toggleMute() {
    muted = !muted;
    SD.Game.setMuted(muted);
    $('muteBtn').textContent = muted ? '🔇' : '🔊';
    persist();
  }
  function toggleFullscreen() {
    try {
      if (!document.fullscreenElement) document.documentElement.requestFullscreen();
      else document.exitFullscreen();
    } catch (e) { /* 忽略 */ }
  }

  /* ================= 面板统一关闭 / 快捷键 ================= */
  function closeAllPopups() {
    $('settingsPop').classList.remove('open');
    $('lbPop').classList.remove('open');
    $('rosterPanel').classList.remove('open');
    $('ledgerPanel').classList.remove('open');
    $('statsPanel').classList.remove('open');
    $('sideTabs').classList.remove('shift');
    $('confirmMask').classList.remove('open');
    closeModal();
  }

  /* ================= 左侧面板统一管理（名单 / 流水 / 统计 互斥） ================= */
  const SIDE_PANELS = { roster: 'rosterPanel', ledger: 'ledgerPanel', stats: 'statsPanel' };
  function openSidePanel(which) {
    const target = $(SIDE_PANELS[which]);
    if (!target) return false;
    const opening = !target.classList.contains('open');
    Object.keys(SIDE_PANELS).forEach((k) => $(SIDE_PANELS[k]).classList.remove('open'));
    if (opening) target.classList.add('open');
    $('sideTabs').classList.toggle('shift', opening);
    return opening;
  }

  function bindKeys() {
    document.addEventListener('keydown', (e) => {
      const t = e.target;
      if (t && t.matches && t.matches('input, textarea, select')) return; // 输入中不劫持
      if (e.key === 'Escape') { closeAllPopups(); return; }
      if (e.code === 'Space') {
        e.preventDefault();
        if (SD.Game.isBusy()) SD.Game.skip();
        else if (!$('fireBtn').disabled) $('fireBtn').click();
        return;
      }
      const k = e.key.toLowerCase();
      if (k === 'r') SD.Game.resetView();
      else if (k === 'f') toggleFullscreen();
      else if (k === 'm') toggleMute();
      else if (e.key === '1') setLbMode('score');
      else if (e.key === '2') setLbMode('luck');
    });
    // 点击弹窗/面板外部自动关闭
    document.addEventListener('pointerdown', (e) => {
      const inPop = e.target.closest && e.target.closest('.settings-pop, .panel-box, .side-tabs, .modal-box, .confirm-box, #fireBar, #topbar');
      if (!inPop && !modalOpen()) {
        $('settingsPop').classList.remove('open');
        $('lbPop').classList.remove('open');
      }
    });
    // 切后台暂停音频（避免后台继续响）
    document.addEventListener('visibilitychange', () => SD.Game.pauseAudio(document.hidden));
  }

  return { init, getConfig, notifyError };
})();
