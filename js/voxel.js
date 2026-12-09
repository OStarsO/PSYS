/* ============================================
   体素建模模块：军人持枪、3D 靶子、场景装饰
   全部由代码中的方块 + 纯色材质拼装，零图片素材。
   像素感来源：方块几何 + 低分辨率渲染（game.js 中处理）。
   ============================================ */
window.SD = window.SD || {};

SD.Voxel = (function () {
  // 有限色板（Sweetie-16 精简版），保证画面像素复古调性统一
  const P = {
    skin: 0xe8b796, helmet: 0x4a5d3a, uniform: 0x566d46, uniformDark: 0x45573a,
    boot: 0x2e2a26, gun: 0x2e2e38, gunDark: 0x1f1f28, wood: 0x8a5a3b,
    wood2: 0x9c6b45, steel: 0x3d4455,
    mahogany: 0x6b3a1f, mahogany2: 0x7d4826, sling: 0x2a211c,
    white: 0xf2f0e5, red: 0xd95763, gold: 0xffcd75, post: 0x6b4a35,
    grass: 0x5b6e4e, grassDark: 0x4c5f42, forest: 0x3a6b35, forestDark: 0x2c5230,
    cloud: 0xf2f0e5, sky: 0x8fb3c7,
    muzzle: 0xffcd75, bullet: 0xffd75e, hole: 0x33272a,
    // —— 视觉增强扩展色（均为暗调/中间调，不用纯黑纯白）——
    smoke: 0xa9b2ba,          // 枪口烟
    dirt: 0x8d7a55,           // 脱靶扬尘
    brass: 0xd9a441,          // 弹壳黄铜
    shadowC: 0x121a10,        // 假阴影
    woodA: 0x946440, woodB: 0xa4744e, woodC: 0x7d5233, woodDark: 0x5f3f28,
    grassA: 0x5b6e4e, grassB: 0x6a7d5a, grassC: 0x4c5f42,
    mist: 0xd9e6ef,           // 远景雾片
    ringDark: 0x8a7a60,       // 靶环暗边
    crossRed: 0x8a2b2b,       // 靶心十字
    sand: 0xc4b08a            // 射道土路
  };

  const boxGeoCache = {};
  const matCache = {}; // 材质按颜色复用，避免每次 new 造成 GPU 资源膨胀
  function mat(color) {
    if (!matCache[color]) matCache[color] = new THREE.MeshLambertMaterial({ color });
    return matCache[color];
  }
  function box(w, h, d, color) {
    const key = w + '_' + h + '_' + d;
    if (!boxGeoCache[key]) boxGeoCache[key] = new THREE.BoxGeometry(w, h, d);
    return new THREE.Mesh(boxGeoCache[key], mat(color));
  }
  // 快捷：在指定位置放一个方块并加入组
  function put(group, w, h, d, color, x, y, z) {
    const m = box(w, h, d, color);
    m.position.set(x, y, z);
    group.add(m);
    return m;
  }

  // 静态合批：把 g 的直接子 Mesh（未标 noMerge、无旋转）合并为 1 个顶点色网格（mesh 预算）
  function consolidateParts(g) {
    const items = [];
    for (const ch of g.children.slice()) {
      if (ch.isMesh && !ch.userData.noMerge &&
          ch.rotation.x === 0 && ch.rotation.y === 0 && ch.rotation.z === 0) {
        const p = ch.geometry.parameters;
        items.push({ w: p.width, h: p.height, d: p.depth, c: ch.material.color.getHex(),
                     x: ch.position.x, y: ch.position.y, z: ch.position.z });
        g.remove(ch);
      }
    }
    if (items.length > 1) g.add(new THREE.Mesh(mergeBoxes(items), matV));
    return g;
  }
  function consolidateTree(g) {
    consolidateParts(g);
    for (const ch of g.children.slice()) {
      if (ch.children && ch.children.length) consolidateTree(ch); // 关节组内部各自合并（跨关节不合）
    }
  }

  /* -------- 军人：面朝 -Z 方向站立持枪 -------- */
  function buildSoldier() {
    const g = new THREE.Group();

    // 腿部关节：髋 → 大腿 → 膝 → 小腿 → 踝 → 靴，与手臂的分段风格一致
    for (const sx of [-0.11, 0.11]) {
      put(g, 0.16, 0.20, 0.18, P.uniformDark, sx, 0.44, 0);   // 大腿（髋关节下方）
      put(g, 0.15, 0.07, 0.17, P.boot, sx, 0.315, 0);         // 膝关节（深色分界）
      put(g, 0.14, 0.22, 0.16, P.uniformDark, sx, 0.185, 0);  // 小腿
      put(g, 0.15, 0.06, 0.16, P.boot, sx, 0.095, 0);         // 踝
      put(g, 0.17, 0.10, 0.26, P.boot, sx, 0.05, -0.03);      // 靴
    }

    // 躯干 + 腰带 + 胸前装具
    put(g, 0.44, 0.52, 0.26, P.uniform, 0, 0.80, 0);
    put(g, 0.46, 0.08, 0.28, P.boot, 0, 0.58, 0);
    put(g, 0.30, 0.20, 0.06, P.uniformDark, 0, 0.86, -0.13);

    // 头 + 头盔（含帽檐）
    put(g, 0.26, 0.24, 0.26, P.skin, 0, 1.18, 0);
    put(g, 0.32, 0.13, 0.32, P.helmet, 0, 1.33, 0);
    put(g, 0.32, 0.04, 0.10, P.helmet, 0, 1.28, -0.14);

    /* ---- 面部五官（贴在头部正面，五档表情由 setExpression 平滑插值）---- */
    const FZ = -0.133; // 头前表面略外侧，避免 z-fighting
    const FACE = 0x2e2a26;
    const eyeL = put(g, 0.034, 0.030, 0.010, FACE, -0.055, 1.175, FZ);
    const eyeR = put(g, 0.034, 0.030, 0.010, FACE, 0.055, 1.175, FZ);
    const browL = put(g, 0.058, 0.014, 0.010, FACE, -0.055, 1.215, FZ);
    const browR = put(g, 0.058, 0.014, 0.010, FACE, 0.055, 1.215, FZ);
    const mouthC = put(g, 0.050, 0.013, 0.010, FACE, 0, 1.112, FZ);   // 嘴中段
    const mouthL = put(g, 0.020, 0.013, 0.010, FACE, -0.034, 1.112, FZ); // 嘴角左
    const mouthR = put(g, 0.020, 0.013, 0.010, FACE, 0.034, 1.112, FZ);  // 嘴角右
    // 表情件不参与静态合批（五档动画需要独立 mesh）
    [eyeL, eyeR, browL, browR, mouthC, mouthL, mouthR].forEach((m) => { m.userData.noMerge = true; });

    // 五档表情参数：眉毛倾角/抬升、眼睛高度、嘴宽/嘴角弧度/张口
    const EXPR = {
      neutral:   { browL: 0,     browR: 0,     browLift: 0,     eyeH: 1.00, eyeY: 0,      mouthW: 1.00, curve: 0,     open: 0 },
      happy:     { browL: -0.06, browR: 0.06,  browLift: 0.008, eyeH: 0.55, eyeY: 0.004,  mouthW: 1.12, curve: 0.024, open: 0.12 },
      angry:     { browL: -0.55, browR: 0.55,  browLift: -0.010, eyeH: 0.70, eyeY: 0,     mouthW: 0.95, curve: -0.014, open: 0 },
      sad:       { browL: 0.42,  browR: -0.42, browLift: 0.004, eyeH: 0.85, eyeY: -0.004, mouthW: 0.90, curve: -0.020, open: 0 },
      surprised: { browL: 0,     browR: 0,     browLift: 0.018, eyeH: 1.50, eyeY: 0.002,  mouthW: 0.46, curve: 0,     open: 1 }
    };
    let curExpr = Object.assign({}, EXPR.neutral);

    function applyExpr(p) {
      browL.rotation.z = p.browL;
      browR.rotation.z = p.browR;
      browL.position.y = 1.215 + p.browLift;
      browR.position.y = 1.215 + p.browLift;
      eyeL.scale.y = eyeR.scale.y = p.eyeH;
      eyeL.position.y = 1.175 + p.eyeY;
      eyeR.position.y = 1.175 + p.eyeY;
      // 嘴：嘴角横向收拢 / 上下弧度 / 张口高度
      const cx = 0.034 * p.mouthW;
      mouthL.position.set(-cx, 1.112 + p.curve, FZ);
      mouthR.position.set(cx, 1.112 + p.curve, FZ);
      const openY = 1 + p.open * 2.1;
      mouthC.scale.y = openY;
      mouthL.scale.y = mouthR.scale.y = 1 + p.open * 1.5;
      mouthC.scale.x = p.mouthW;
      mouthL.scale.x = mouthR.scale.x = p.mouthW;
    }
    applyExpr(curExpr);

    // 表情切换：12 帧平滑插值（smoothstep），避免五官跳变；holdMs 后自动回到中性
    let exprTimer = null;
    function setExpression(name, holdMs) {
      const target = EXPR[name] || EXPR.neutral;
      const from = Object.assign({}, curExpr);
      clearTimeout(exprTimer);
      let i = 0;
      const step = () => {
        i++;
        const t = Math.min(i / 12, 1);
        const e = t * t * (3 - 2 * t);
        Object.keys(target).forEach((k) => { curExpr[k] = from[k] + (target[k] - from[k]) * e; });
        applyExpr(curExpr);
        if (t < 1) requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
      if (holdMs) exprTimer = setTimeout(() => setExpression('neutral', 0), holdMs);
    }

    // 姿态组：轴心在胸口前方 —— 待机旋转约 -90° 时步枪竖直立于身前（不被躯干遮挡），
    // 射击时转平回到肩部瞄准位。game.js 的抬枪/收枪/呼吸动画都作用在这组上。
    const arms = new THREE.Group();
    arms.position.set(0, 0.92, -0.28);

    // 98K 步枪（毛瑟 Kar98k）：全木托 + 细长枪管 + 右侧拉栓圆钮，经典轮廓
    // 位置经旋转矩阵反算：待机竖直时枪托 y≈1.30（过肩）、枪口 y≈0.10（拄地）
    // 狙击步枪（替换 98K）：重型长枪管 + 枪口制退器、顶部瞄准镜（镜架+镜筒+镜片）、
    // 贴腮板、可拆卸弹匣、下转拉栓、木质托身为暖色、金属件烤蓝
    // 布局沿 rifle 局部 -Z：托底 +0.245 → 枪口 -0.90，总长约 1.15（与 98K 同框，姿态不用改）
    const rifle = new THREE.Group();
    rifle.position.set(0, 0.14, 0);
    // —— 托身（红棕木 + 贴腮板 + 握把）——
    put(rifle, 0.13, 0.22, 0.05, P.gunDark, 0, -0.01, 0.235);  // 缓冲托底板（钢）
    put(rifle, 0.12, 0.20, 0.24, P.mahogany, 0, -0.02, 0.09);  // 后托
    put(rifle, 0.09, 0.055, 0.16, P.mahogany2, 0, 0.095, 0.06);// 贴腮板（狙击枪标志）
    put(rifle, 0.09, 0.16, 0.13, P.mahogany, 0, -0.03, -0.09); // 握把/腕部
    // —— 机匣 / 弹匣 / 拉栓 / 扳机（烤蓝钢）——
    put(rifle, 0.085, 0.10, 0.24, P.steel, 0, 0.035, -0.21);   // 机匣（长条钢体）
    const bolt = new THREE.Group();
    put(bolt, 0.09, 0.032, 0.032, P.gunDark, 0, 0, 0);         // 拉栓柄（右伸）
    put(bolt, 0.05, 0.05, 0.05, P.gunDark, 0.045, -0.02, 0);   // 拉栓圆钮（下转位）
    bolt.position.set(0.085, 0.04, -0.17);
    rifle.add(bolt);
    put(rifle, 0.07, 0.10, 0.11, P.gunDark, 0, -0.105, -0.20); // 可拆卸弹匣
    put(rifle, 0.03, 0.06, 0.08, P.gunDark, 0, -0.085, -0.11); // 扳机护圈
    // —— 机械瞄具：照门（机匣后上方）+ 准星（枪口），不使用倍镜 ——
    put(rifle, 0.055, 0.045, 0.05, P.steel, 0, 0.095, -0.115);  // 照门座（机匣后段）
    put(rifle, 0.018, 0.022, 0.02, P.gunDark, -0.016, 0.125, -0.115); // 照门左齿
    put(rifle, 0.018, 0.022, 0.02, P.gunDark, 0.016, 0.125, -0.115);  // 照门右齿
    put(rifle, 0.028, 0.05, 0.028, P.steel, 0, 0.10, -0.865);   // 准星座
    put(rifle, 0.014, 0.035, 0.014, P.gunDark, 0, 0.135, -0.865);// 准星柱
    // —— 前托 / 重型枪管 / 制退器 ——
    put(rifle, 0.11, 0.12, 0.30, P.mahogany2, 0, -0.015, -0.45);// 前托（木）
    put(rifle, 0.05, 0.05, 0.60, P.gunDark, 0, 0.045, -0.60);   // 重型长枪管
    put(rifle, 0.075, 0.075, 0.08, P.gunDark, 0, 0.045, -0.88); // 枪口制退器
    put(rifle, 0.10, 0.03, 0.03, P.steel, 0, 0.045, -0.87);     // 制退器侧向排气口
    put(rifle, 0.03, 0.02, 0.10, P.steel, 0, -0.055, -0.55);    // 前托下导轨（短）
    // 握持姿势（按人体结构）：右手半嵌握把、虎口贴枪、拇指前伸/四指上扣；
    // 左手从下方托住前托、双指扣两侧；锚点在掌心，骨链每帧自动适配出肘部弯曲
    put(rifle, 0.14, 0.13, 0.13, P.skin, 0.08, -0.045, -0.10);   // 右手掌（半嵌握把，虎口贴枪）
    put(rifle, 0.03, 0.03, 0.09, P.skin, 0.02, 0.02, -0.07);     // 右拇指（贴枪身左侧，指向前上）
    put(rifle, 0.035, 0.09, 0.05, P.skin, 0.045, -0.075, -0.145);// 右四指（从握把前缘向上扣合）
    put(rifle, 0.13, 0.12, 0.12, P.skin, -0.02, -0.075, -0.38);  // 左手掌（托住前托下沿）
    put(rifle, 0.055, 0.05, 0.05, P.skin, 0.055, -0.045, -0.38); // 左手指（扣前托右侧）
    put(rifle, 0.055, 0.05, 0.05, P.skin, -0.095, -0.045, -0.38);// 左手指（扣前托左侧）
    const handR = new THREE.Object3D();
    handR.position.set(0.09, -0.045, -0.10);   // 右掌心 = 右臂骨链终点
    rifle.add(handR);
    const handL = new THREE.Object3D();
    handL.position.set(-0.02, -0.075, -0.38);  // 左掌心 = 左臂骨链终点
    rifle.add(handL);

    /* ---- 散弹枪（泵动式，10 连发专用）：与 98K 同一套色板与握持逻辑 ---- */
    const shotgun = new THREE.Group();
    shotgun.position.set(0, 0.14, 0);
    shotgun.visible = false;
    put(shotgun, 0.13, 0.22, 0.07, P.gunDark, 0, -0.01, 0.235);      // 托底板
    put(shotgun, 0.12, 0.19, 0.24, P.mahogany, 0, -0.02, 0.10);      // 后托（红棕木）
    put(shotgun, 0.10, 0.15, 0.16, P.mahogany2, 0, -0.03, -0.08);    // 握把段
    put(shotgun, 0.095, 0.11, 0.20, P.gunDark, 0, 0.03, -0.16);      // 机匣
    put(shotgun, 0.06, 0.06, 0.56, P.gunDark, 0, 0.045, -0.52);      // 粗枪管
    put(shotgun, 0.048, 0.048, 0.44, P.steel, 0, -0.055, -0.48);     // 管状弹仓
    put(shotgun, 0.10, 0.100, 0.20, P.mahogany2, 0, -0.02, -0.44);   // 木质护木（泵）
    put(shotgun, 0.02, 0.02, 0.02, P.gold, 0, 0.085, -0.79);         // 前准星珠
    put(shotgun, 0.035, 0.05, 0.10, P.gunDark, 0, -0.10, -0.14);     // 扳机护圈
    // 双手：右手握把、左手托护木（与 98K 相同的手型与位置逻辑）
    put(shotgun, 0.14, 0.13, 0.13, P.skin, 0.07, -0.045, -0.08);
    put(shotgun, 0.13, 0.12, 0.12, P.skin, -0.01, -0.06, -0.42);
    const handR2 = new THREE.Object3D();
    handR2.position.set(0.08, -0.045, -0.08);
    shotgun.add(handR2);
    const handL2 = new THREE.Object3D();
    handL2.position.set(-0.01, -0.06, -0.42);
    shotgun.add(handL2);
    const muzzle2 = new THREE.Object3D();
    muzzle2.position.set(0, 0.045, -0.80);
    shotgun.add(muzzle2);
    arms.add(shotgun);

    // 当前武器：切换时同步显隐与手臂锚点（手随枪走，骨链自动跟随）
    let weapon = 'rifle';
    let activeR = handR;
    let activeL = handL;
    function setWeapon(w) {
      weapon = w;
      rifle.visible = w === 'rifle';
      shotgun.visible = w === 'shotgun';
      activeR = w === 'rifle' ? handR : handR2;
      activeL = w === 'rifle' ? handL : handL2;
    }
    function getMuzzle() { return weapon === 'rifle' ? muzzle : muzzle2; }
    arms.add(rifle);
    g.add(arms);

    // 待机持枪姿态：斜持（低姿持枪）——枪口斜向前下方、离地约 0.23（膝高），
    // 整枪悬空完整可见，不触地不穿模；枪托贴肩，双手托枪（射击时抬平上肩）
    arms.rotation.x = -1.05;

    // 手臂骨链：每侧「上臂 + 小臂」两段，单位长度方块沿本地 Z 拉伸，
    // 由 updateArms() 每帧摆到 肩S → 肘E → 手H。小臂终点就是手部锚点，结构上不可能断开。
    const segGeo = new THREE.BoxGeometry(0.12, 0.12, 1);
    const segMat = new THREE.MeshLambertMaterial({ color: P.uniformDark });
    const upperL = new THREE.Mesh(segGeo, segMat);
    const foreL = new THREE.Mesh(segGeo, segMat);
    const upperR = new THREE.Mesh(segGeo, segMat);
    const foreR = new THREE.Mesh(segGeo, segMat);
    // 臂段本身就是骨链枢轴（updateArms 每帧 placeSeg 摆位），禁止静态合批吃掉
    [upperL, foreL, upperR, foreR].forEach((m) => { m.userData.noMerge = true; });
    g.add(upperL); g.add(foreL); g.add(upperR); g.add(foreR);

    const _S = new THREE.Vector3(), _H = new THREE.Vector3(), _E = new THREE.Vector3();
    const _dir = new THREE.Vector3(), _q = new THREE.Quaternion();
    const Z_AXIS = new THREE.Vector3(0, 0, 1);

    function placeSeg(mesh, a, b) {
      _dir.copy(b).sub(a);
      const len = Math.max(_dir.length(), 0.05);
      mesh.position.copy(a).add(b).multiplyScalar(0.5);
      mesh.quaternion.copy(_q.setFromUnitVectors(Z_AXIS, _dir.normalize()));
      mesh.scale.set(1, 1, len);
    }

    // 肩关节和手部锚点都换算到军人本地坐标，再摆两段手臂
    function updateArms(soldierGroup) {
      const sides = [
        { anchor: activeL, sx: -1, upper: upperL, fore: foreL },
        { anchor: activeR, sx: 1, upper: upperR, fore: foreR }
      ];
      for (const sd of sides) {
        sd.anchor.getWorldPosition(_H);      // 手部世界坐标
        soldierGroup.worldToLocal(_H);       // → 军人本地坐标（含 1.5 缩放）
        _S.set(sd.sx * 0.17, 0.97, -0.03);   // 肩关节（固定在身体上）
        _E.copy(_S).add(_H).multiplyScalar(0.5); // 肘 = 肩手中点
        _E.x += sd.sx * 0.13;                // 肘部外扩
        _E.y -= 0.10;                        // 肘部下垂（自然弯曲）
        _E.z += 0.05;                        // 肘部略靠后
        placeSeg(sd.upper, _S, _E);
        placeSeg(sd.fore, _E, _H);
      }
    }

    // 枪口位置标记：挂在步枪组内，精确跟随枪口
    const muzzle = new THREE.Object3D();
    muzzle.position.set(0, 0.045, -0.90);
    rifle.add(muzzle);

    // 静态合批（mesh 预算）：躯干/头/腿/枪身并入各自网格；表情件与关节组保留
    consolidateTree(g);
    // 真实光影模式：军人所有网格投射阴影
    g.traverse((o) => { if (o.isMesh) o.userData.isSoldierMesh = true; });
    return { group: g, arms, rifle, shotgun, muzzle, bolt, updateArms,
             setWeapon, getMuzzle, setExpression };
  }

  /* -------- 像素小鸟：身体+头+喙+尾+双翼（翼由 game.js 扇动） -------- */
  // 鸟身合并网格按颜色缓存（身体/喙/尾羽，不含头部）；头部独立成组可转头/啄食
  const birdBodyCache = {};
  function buildBird() {
    const g = new THREE.Group();
    const colors = [0xb86f50, 0x5b7aa9, 0xd95763, 0x8a9a5b];
    const c = colors[Math.floor(Math.random() * colors.length)];
    if (!birdBodyCache[c]) {
      birdBodyCache[c] = mergeBoxes([
        { w: 0.18, h: 0.13, d: 0.26, c: c, x: 0, y: 0.07, z: 0 },              // 身体
        { w: 0.05, h: 0.04, d: 0.08, c: P.gold, x: 0, y: 0.155, z: -0.17 },    // 喙（随头部组摆动）
        { w: 0.14, h: 0.04, d: 0.13, c: P.forestDark, x: 0, y: 0.07, z: 0.19 } // 尾羽
      ]);
    }
    const body = new THREE.Mesh(birdBodyCache[c], matV);
    g.add(body);
    const head = new THREE.Group();
    head.position.set(0, 0.16, -0.08);
    const headGeo = mergeBoxes([
      { w: 0.12, h: 0.11, d: 0.12, c: c, x: 0, y: 0, z: 0 },
      { w: 0.05, h: 0.04, d: 0.08, c: P.gold, x: 0, y: -0.005, z: -0.09 } // 喙
    ]);
    head.add(new THREE.Mesh(headGeo, matV));
    g.add(head);
    const wl = put(g, 0.04, 0.11, 0.20, P.forestDark, -0.11, 0.08, 0); // 左翼
    const wr = put(g, 0.04, 0.11, 0.20, P.forestDark, 0.11, 0.08, 0);  // 右翼
    return { group: g, wingL: wl, wingR: wr, head };
  }

  /* -------- 像素云：4 组独立网格，dt 漂移 ±60 回绕（game.js 驱动） -------- */
  function buildClouds() {
    const group = new THREE.Group();
    const defs = [
      { x: -8, y: 9, z: -14, s: 1.0, v: 0.35 },
      { x: 7, y: 10.5, z: -18, s: 0.9, v: 0.28 },
      { x: 0, y: 11.5, z: -8, s: 1.1, v: 0.22 },
      { x: 14, y: 9.5, z: -22, s: 0.8, v: 0.30 }
    ];
    const clouds = defs.map((d) => {
      const geo = mergeBoxes([
        { w: 2.2, h: 0.7, d: 1.2, c: P.cloud, x: 0, y: 0, z: 0 },
        { w: 1.4, h: 0.7, d: 1.2, c: P.cloud, x: 0.9, y: 0.5, z: 0 },
        { w: 1.6, h: 0.7, d: 1.2, c: P.cloud, x: -1.0, y: 0.4, z: 0 }
      ]);
      const m = new THREE.Mesh(geo, matV);
      m.position.set(d.x, d.y, d.z);
      m.scale.setScalar(d.s);
      group.add(m);
      return { mesh: m, v: d.v };
    });
    return { group, clouds };
  }

  /* -------- 近景摇草：InstancedMesh 48 片交叉扁块，仅 1 draw call -------- */
  function buildNearGrass() {
    let seed = 7; // 独立固定种子，布局确定
    const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const geo = new THREE.BoxGeometry(0.04, 0.44, 0.02);
    geo.translate(0, 0.22, 0); // 底部枢轴，便于左右摆动
    // 材质底色用白色：instanceColor 是乘法，底色再给绿色会双重相乘变黑刺
    const mesh = new THREE.InstancedMesh(geo, new THREE.MeshLambertMaterial({ color: 0xffffff }), 48);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    const blades = [];
    const dummy = new THREE.Object3D();
    let i = 0;
    while (i < 48) {
      const side = rand() > 0.5 ? 1 : -1;
      const x = side * (1.8 + rand() * 3.2);
      const z = -16 + rand() * 18;
      for (let k = 0; k < 2 && i < 48; k++) { // 交叉两片
        blades.push({
          x: Math.round((x + (rand() - 0.5) * 0.12) * 50) / 50,
          z: Math.round((z + (rand() - 0.5) * 0.12) * 50) / 50,
          phase: x * 7.3 + z * 3.1,
          rotY: (k === 0 ? 0 : Math.PI / 2) + (rand() - 0.5) * 0.6
        });
        i++;
      }
    }
    blades.forEach((b, idx) => {
      dummy.position.set(b.x, 0, b.z);
      dummy.rotation.set(0, b.rotY, 0);
      dummy.updateMatrix();
      mesh.setMatrixAt(idx, dummy.matrix);
      mesh.setColorAt(idx, new THREE.Color([P.grassA, P.grassB, P.grassC][idx % 3]));
    });
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true; // setColorAt 后必须标记
    return { mesh, blades };
  }

  /* -------- 3D 靶子：立体圆环靶（圆柱体叠环，有厚度） -------- */
  function buildTarget() {
    const g = new THREE.Group();
    // 支柱
    put(g, 0.14, 1.6, 0.14, P.post, 0, 0.80, 0.02);
    // 底座
    put(g, 0.6, 0.12, 0.6, P.post, 0, 0.06, 0.02);

    // 圆环：从外到内，逐环向观测面 (+Z) 抬升，形成立体台阶感
    const rings = [
      { r: 1.20, c: P.white }, { r: 0.92, c: P.red },
      { r: 0.64, c: P.white }, { r: 0.36, c: P.red },
      { r: 0.14, c: P.gold }
    ];
    const ringMeshes = [];
    for (let i = 0; i < rings.length; i++) {
      const geo = new THREE.CylinderGeometry(rings[i].r, rings[i].r, 0.18, 20);
      const m = new THREE.Mesh(geo, mat(rings[i].c));
      m.rotation.x = Math.PI / 2; // 圆柱轴转向 Z，正对射手
      m.position.set(0, 2.05, -0.02 + i * 0.025);
      g.add(m);
      ringMeshes.push(m);
    }
    // 暗边：每个环外侧加一圈 0.02 厚的深色边框（5 个合并为 1 个网格）
    const rimGeo = mergeGeos(rings.map((rg, i) => ({
      geo: new THREE.CylinderGeometry(rg.r + 0.02, rg.r + 0.02, 0.02, 20).rotateX(Math.PI / 2)
        .translate(0, 2.05, -0.02 + i * 0.025),
      c: P.ringDark
    })));
    g.add(new THREE.Mesh(rimGeo, matV));
    // 靶心十字：0.56×0.02 两根细条（水平 + 垂直），z 向错开 0.004 防 z-fighting，合并 1 mesh
    const crossGeo = mergeBoxes([
      { w: 0.56, h: 0.02, d: 0.004, c: P.crossRed, x: 0, y: 2.05, z: 0.172 },
      { w: 0.02, h: 0.56, d: 0.004, c: P.crossRed, x: 0, y: 2.05, z: 0.176 }
    ]);
    g.add(new THREE.Mesh(crossGeo, matV));
    g.traverse((o) => { if (o.isMesh) o.userData.isTargetMesh = true; }); // 真实光影：投射阴影
    return { group: g, rings: ringMeshes, faceZ: 0.17, centerY: 2.05 }; // faceZ 为靶面相对组坐标的 Z（最外环前缘）
  }

  /* -------- 静态几何合并：把上千个方块并成 1 个顶点色网格（draw calls 大幅下降） -------- */
  /* -------- 通用几何合并：把已就位（旋转/平移后）的几何按顶点色拼成一个网格 -------- */
  function mergeParts(parts) {
    let total = 0;
    for (const pt of parts) total += pt.pos.length;
    const pos = new Float32Array(total), nor = new Float32Array(total), col = new Float32Array(total);
    let o = 0;
    for (const pt of parts) {
      pos.set(pt.pos, o); nor.set(pt.nor, o); col.set(pt.col, o);
      o += pt.pos.length;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
    return geo;
  }
  function mergeGeos(list) { // list: [{geo, c}]，geo 需已 rotate/translate 到位
    const parts = [];
    for (const it of list) {
      const g = it.geo.toNonIndexed();
      const cnt = g.attributes.position.count;
      const col = new Float32Array(cnt * 3);
      const c = new THREE.Color(it.c);
      for (let i = 0; i < cnt; i++) { col[i * 3] = c.r; col[i * 3 + 1] = c.g; col[i * 3 + 2] = c.b; }
      parts.push({ pos: g.attributes.position.array, nor: g.attributes.normal.array, col });
      g.dispose();
    }
    return mergeParts(parts);
  }

  const matV = new THREE.MeshLambertMaterial({ vertexColors: true });
  function mergeBoxes(items) {
    const parts = [];
    for (const it of items) {
      const g = new THREE.BoxGeometry(it.w, it.h, it.d).toNonIndexed();
      g.translate(it.x, it.y, it.z);
      const cnt = g.attributes.position.count;
      const col = new Float32Array(cnt * 3);
      const c = new THREE.Color(it.c);
      for (let i = 0; i < cnt; i++) { col[i * 3] = c.r; col[i * 3 + 1] = c.g; col[i * 3 + 2] = c.b; }
      parts.push({ pos: g.attributes.position.array, nor: g.attributes.normal.array, col });
      g.dispose();
    }
    return mergeParts(parts);
  }

  /* -------- 场景：地面独立网格 + 树木/围栏/灌木/桌子/云合并为一个网格（2 draw calls） -------- */
  function buildScenery() {
    const g = new THREE.Group();
    const ground = new THREE.Mesh(new THREE.BoxGeometry(60, 0.3, 60), mat(P.grass));
    ground.position.y = -0.15;
    ground.userData.isGround = true; // 真实光影模式：接收阴影
    g.add(ground);

    const items = [];
    const add = (w, h, d, c, x, y, z) => items.push({ w, h, d, c, x, y, z });

    // 深色草块随机点缀（伪噪声，固定种子保证布局稳定）；土路区域（|x|<0.95）跳过
    let seed = 42;
    const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let i = 0; i < 160; i++) {
      const x = (rand() - 0.5) * 46, z = (rand() - 0.5) * 46;
      if (Math.abs(x) < 0.95) continue;                 // 土路不带草
      if (z > -20.5 && z < 2.5 && Math.abs(x) < 4.5) continue; // 射道保持干净
      const g3 = rand();
      add(0.5, 0.1, 0.5, g3 > 0.66 ? P.grassA : g3 > 0.33 ? P.grassB : P.grassC, x, 0.05, z);
    }

    // 三层树林：围栏外近景大树 / 中景矮树 / 靶后远景林带，围栏内无树
    for (let i = 0; i < 180; i++) {
      const x = (rand() - 0.5) * 58;
      const z = (rand() - 0.5) * 58;
      if (Math.abs(x) < 6.2 && z > -27 && z < 3.8) continue; // 围栏内（含边缘）无树
      const kind = rand();
      addTree(add, x, z, kind < 0.45 ? 1.0 + rand() * 0.8 : 0.55 + rand() * 0.4,
        rand() > 0.5 ? P.forest : P.forestDark, kind < 0.3,
        [P.wood, P.woodA, P.woodC][Math.floor(rand() * 3)]); // 树干色按种子打散
    }
    // 靶后围栏之外的成排林带（远景更密更低，围出森林纵深感）
    for (let i = 0; i < 30; i++) {
      addTree(add, -17 + i * 1.2 + (rand() - 0.5), -26.8 - rand() * 5,
        0.7 + rand() * 0.6, rand() > 0.5 ? P.forestDark : P.forest, rand() > 0.6);
    }
    // 岩石点缀（灰石块，散布围栏外）
    for (let i = 0; i < 14; i++) {
      const x = (rand() - 0.5) * 52, z = (rand() - 0.5) * 52;
      if (Math.abs(x) < 6 && z > -27 && z < 3.5) continue;
      add(0.6 + rand() * 0.4, 0.3 + rand() * 0.2, 0.7, 0x6e7b82, x, 0.18, z);
    }
    // 灌木层：围栏外侧成片
    for (let i = 0; i < 64; i++) {
      const x = (rand() - 0.5) * 52, z = (rand() - 0.5) * 52;
      if (Math.abs(x) < 6 && z > -27 && z < 3.5) continue;
      addBush(add, x, z, 0.7 + rand() * 0.6);
    }
    // 围栏内侧沿线低矮灌木（高<0.35，不挡射道视线）
    for (let i = 0; i < 16; i++) {
      addBush(add, (rand() > 0.5 ? 4.7 : -4.7) + (rand() - 0.5) * 0.4, -3 - rand() * 20, 0.45 + rand() * 0.3);
    }

    // 木质围栏：圈出靶场（两侧长栏 + 靶后/射手身后封口），立柱色按种子打散
    for (const sx of [-5.2, 5.2]) {
      add(0.07, 0.09, 29.6, P.post, sx, 0.62, -11.5);  // 上横栏
      add(0.07, 0.09, 29.6, P.post, sx, 0.40, -11.5);  // 下横栏
      for (let lz = 14.4; lz >= -14.4; lz -= 2.4) add(0.14, 0.76, 0.14, rand() > 0.5 ? P.wood : P.woodA, sx, 0.38, -11.5 + lz); // 立柱
    }
    for (const fz of [-26, 3]) {
      add(10.7, 0.09, 0.07, P.post, 0, 0.62, fz);
      add(10.7, 0.09, 0.07, P.post, 0, 0.40, fz);
      for (let lx = -5.2; lx <= 5.2; lx += 2.42) add(0.14, 0.76, 0.14, P.wood, lx, 0.38, fz);
    }

    // 射手右侧木桌：桌面 + 四腿，桌上放手枪和子弹（合并进静态网格，取消微小倾角）
    const TX = 1.5, TZ = 0.6;
    add(1.3, 0.09, 0.75, P.wood, TX, 0.8, TZ);              // 桌面
    [[-0.55, -0.28], [0.55, -0.28], [-0.55, 0.28], [0.55, 0.28]].forEach(([lx, lz]) => {
      add(0.09, 0.8, 0.09, P.post, TX + lx, 0.4, TZ + lz);  // 桌腿
    });
    add(0.30, 0.09, 0.11, P.gun, TX - 0.28, 0.89, TZ);      // 手枪枪身
    add(0.12, 0.07, 0.08, P.gunDark, TX - 0.44, 0.90, TZ);  // 手枪枪管
    add(0.09, 0.16, 0.09, P.gunDark, TX - 0.18, 0.82, TZ + 0.04); // 握把
    add(0.03, 0.05, 0.02, P.gunDark, TX - 0.40, 0.97, TZ);  // 准星
    add(0.24, 0.10, 0.17, P.post, TX + 0.38, 0.89, TZ + 0.18); // 子弹盒
    for (let i = 0; i < 4; i++) add(0.05, 0.15, 0.05, P.gold, TX + 0.20 + i * 0.08, 0.92, TZ - 0.22);

    // 像素云（方块拼的团）—— 已拆出 buildClouds() 独立漂移，这里不再合并

    // 靶后土堆：5 块低矮草色土丘（伪随机散布，合入静态网格，0 draw call 额外开销）
    for (let i = 0; i < 5; i++) {
      const mx = Math.round((-8 + i * 4 + (rand() - 0.5) * 2) * 50) / 50;
      const mz = -20.5 - Math.round(rand() * 3.5 * 50) / 50;
      add(Math.round((1.4 + rand() * 1.0) * 50) / 50, 0.4, Math.round((0.9 + rand() * 0.4) * 50) / 50,
        i % 2 ? P.grassB : P.grassA, mx, 0.2, mz);
    }

    // 一次性合并所有静态方块
    const merged = new THREE.Mesh(mergeBoxes(items), matV);
    merged.userData.isStaticScenery = true; // 真实光影模式：投射阴影
    g.add(merged);

    // 沙色土路：宽 1.7 半透明贴片，贯穿射道；renderOrder=1 先于阴影渲染
    const roadGeo = new THREE.PlaneGeometry(1.7, 26);
    roadGeo.rotateX(-Math.PI / 2);
    const road = new THREE.Mesh(roadGeo,
      new THREE.MeshLambertMaterial({ color: P.sand, transparent: true, opacity: 0.55 }));
    road.position.set(0, 0.015, -11);
    road.renderOrder = 1;
    road.userData.isRoad = true; // 透明贴片不参与投影
    g.add(road);

    // 假阴影：军人 / 靶架 / 木桌三片贴地暗块合并 1 mesh（不开 renderer.shadowMap）。
    // 几何烘焙在 y=0，整体由 mesh.position.y=0.03 抬起；renderOrder=2 晚于土路。
    const shadowMat = new THREE.MeshLambertMaterial({
      vertexColors: true, transparent: true, opacity: 0.28,
      depthWrite: false, polygonOffset: true, polygonOffsetFactor: -1
    });
    const shadowGeo = mergeBoxes([
      { w: 1.10, h: 0.006, d: 0.50, c: P.shadowC, x: 0, y: 0, z: 0 },      // 军人
      { w: 0.50, h: 0.006, d: 1.20, c: P.shadowC, x: 0, y: 0, z: -18 },    // 靶架
      { w: 1.40, h: 0.006, d: 0.90, c: P.shadowC, x: 1.5, y: 0, z: 0.6 }   // 木桌
    ]);
    const shadow = new THREE.Mesh(shadowGeo, shadowMat);
    shadow.position.y = 0.03;
    shadow.renderOrder = 2;
    shadow.userData.isFakeShadow = true; // 真实光影模式下隐藏假阴影
    g.add(shadow);
    return g;
  }

  /* -------- 像素树：缩放直接烘焙进尺寸与偏移（合入静态网格） -------- */
  function addTree(add, x, z, s, leaf, tall, trunkC) {
    const trunk = trunkC || P.wood;
    const b = (w, h, d, c, bx, by, bz) => add(w * s, h * s, d * s, c, x + bx * s, by * s, z + bz * s);
    b(0.36, 1.1, 0.36, trunk, 0, 0.55, 0);             // 树干
    if (tall) {
      b(1.4, 0.8, 1.4, leaf, 0, 1.5, 0);
      b(1.05, 0.75, 1.05, leaf, 0, 2.2, 0);
      b(0.75, 0.7, 0.75, P.forestDark, 0, 2.85, 0);
      b(0.45, 0.6, 0.45, P.forestDark, 0, 3.4, 0);     // 高挑四层树冠
    } else {
      b(1.6, 0.95, 1.6, leaf, 0, 1.5, 0);               // 树冠底
      b(1.3, 0.6, 1.3, leaf, 0, 1.95, 0);               // 树冠下沿（加厚）
      b(1.15, 0.8, 1.15, leaf, 0, 2.25, 0);             // 树冠中
      b(0.65, 0.65, 0.65, P.forestDark, 0, 2.9, 0);     // 树冠顶
    }
  }

  /* -------- 灌木：两块叠置的低矮植被（合入静态网格） -------- */
  function addBush(add, x, z, s) {
    const b = (w, h, d, c, bx, by, bz) => add(w * s, h * s, d * s, c, x + bx * s, by * s, z + bz * s);
    b(0.5, 0.28, 0.5, P.forest, 0, 0.14, 0);
    b(0.34, 0.22, 0.34, P.forestDark, 0.08, 0.34, 0.04);
  }

  return { P, buildSoldier, buildTarget, buildScenery, buildBird, buildClouds, buildNearGrass };
})();
