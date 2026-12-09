/* ============================================
   概率模块：配置、校验、归一化/修正、加权抽取
   规则：总和必须等于 100%，否则视为无效配置，
        抽取功能锁定，绝不静默修改概率。
   ============================================ */
window.SD = window.SD || {};

SD.Probability = (function () {
  // 用户确认后的初始有效配置（0分1% / 1分58% / 2分30% / 3分10% / 5分1% = 100%）
  const DEFAULT_CONFIG = { '0': 1, '1': 58, '2': 30, '3': 10, '5': 1 };
  const SCORES = ['0', '1', '2', '3', '5'];
  // 校验容差：允许 ±0.5% 的舍入误差（如 33.33×3=99.99），抽取时按实际总和归一，概率仍精确
  const TOLERANCE = 0.5;
  // 靶面环半径（与 voxel buildTarget 一致）：外白/红/白/红/金心
  const RINGS = { outer: 1.20, r1: 0.92, r2: 0.64, r3: 0.36, bull: 0.14 };

  function validate(config) {
    let sum = 0;
    let hasNegative = false;
    let hasBadValue = false;
    for (const s of SCORES) {
      const v = Number(config[s]);
      if (!isFinite(v)) hasBadValue = true;
      if (v < 0) hasNegative = true;
      if (isFinite(v)) sum += v;
    }
    sum = Math.round(sum * 1000) / 1000;
    let message = '';
    const diff = Math.round((sum - 100) * 1000) / 1000;
    if (hasBadValue) {
      message = '存在非法数值（必须是数字）';
    } else if (hasNegative) {
      message = '概率不能为负数';
    } else if (Math.abs(diff) <= TOLERANCE) {
      message = Math.abs(diff) < 0.001
        ? '校验通过：总和 = 100%'
        : '校验通过：总和 = ' + sum + '%（在 ±' + TOLERANCE + '% 容差内，按实际总和折算）';
    } else if (diff > 0) {
      message = '概率总和 ' + sum + '%，超过 100%（超出 ' + diff + '%），配置无效';
    } else {
      message = '概率总和 ' + sum + '%，不足 100%（缺少 ' + (-diff) + '%），配置无效';
    }
    return { valid: !hasBadValue && !hasNegative && Math.abs(diff) <= TOLERANCE, sum, message };
  }

  // 加权随机抽取（仅在 validate 通过后允许调用）
  // 用“减去各档权重”的累加法，并按实际总和归一 —— 结果与设定概率成严格比例
  function draw(config) {
    const check = validate(config);
    if (!check.valid) throw new Error('概率配置未通过校验，禁止抽取: ' + check.message);
    let roll = Math.random() * check.sum; // 以实际总和为尺度，消除 99.99/100.01 的细微偏差
    for (const s of SCORES) {
      roll -= Number(config[s]);
      if (roll < 0) return Number(s);
    }
    return Number(SCORES[SCORES.length - 1]); // 浮点兜底
  }

  // 按靶面环区面积生成概率：几何上最“真实”的分布（面积越大越容易命中）
  function areaConfig() {
    const area = (r) => Math.PI * r * r;
    const total = area(RINGS.outer);
    const zone = (ro, ri) => +(((area(ro) - area(ri)) / total) * 100).toFixed(2);
    const out = {
      '5': zone(RINGS.bull, 0),
      '3': zone(RINGS.r3, RINGS.bull),
      '2': zone(RINGS.r2, RINGS.r3),
      '1': zone(RINGS.r1, RINGS.r2)
    };
    // 0 分是脱靶（靶外）：占剩余面积
    out['0'] = +(100 - (out['5'] + out['3'] + out['2'] + out['1'])).toFixed(2);
    return out;
  }

  // 归一化：等比缩放到总和 100%，保留比例关系
  function normalize(config) {
    const check = validate(config);
    if (check.sum <= 0) return null;
    const out = {};
    let acc = 0;
    for (const s of SCORES) {
      const v = (Number(config[s]) / check.sum) * 100;
      out[s] = Math.round(v * 100) / 100;
      acc += out[s];
    }
    // 舍入误差修正：把差值补到占比最大的项
    const diff = Math.round((100 - acc) * 100) / 100;
    if (diff !== 0) {
      let maxKey = SCORES[0];
      for (const s of SCORES) if (out[s] > out[maxKey]) maxKey = s;
      out[maxKey] = Math.round((out[maxKey] + diff) * 100) / 100;
    }
    return out;
  }

  // 修正方案：超出部分从占比最大的项中扣除
  function fixLargest(config) {
    const check = validate(config);
    const diff = Math.round((check.sum - 100) * 100) / 100;
    if (diff === 0) return null;
    const out = {};
    let maxKey = SCORES[0];
    for (const s of SCORES) {
      out[s] = Number(config[s]);
      if (out[s] > out[maxKey]) maxKey = s;
    }
    out[maxKey] = Math.round((out[maxKey] - diff) * 100) / 100;
    if (out[maxKey] < 0) return null; // 最大项扣成负数则无解
    return out;
  }

  return { DEFAULT_CONFIG, SCORES, TOLERANCE, validate, draw, normalize, fixLargest, areaConfig };
})();
