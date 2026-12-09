/* ============================================
   游戏核心：低分辨率像素化渲染、轨道相机、
   射击时间线（举枪→射击→子弹飞行→相机跟随→命中特效）
   ============================================ */
window.SD = window.SD || {};

SD.Game = (function () {
  const RW = 384, RH = 216; // 内部渲染分辨率（低清 → 像素化放大）

  let renderer, scene, camera;
  let soldier, target, muzzleFlash;
  let tweens = [];
  let particles = [];
  let holes = [];
  let state = 'idle'; // idle | firing
  let speed = 1.0;
  let speedMul = 1;      // 跳过动画时临时加速（每帧 dt 倍率）
  let slowmo = 0;        // 5 分命中慢动作剩余时长（真实秒）
  let shake = 0;         // 镜头震动强度（衰减）
  let missStreak = 0;    // 连续脱靶次数（表情用）

  // 环境系统（第二批）：云 / 近景草 / 雾片 / 光尘
  let cloudSys = null, grassSys = null, fogSys = null, moteSys = null;
  let grassSwayT = 0;
  const dummyObj = new THREE.Object3D(); // 矩阵更新的复用载体

  // —— 画质增强（默认全关，设置面板独立开关）——
  let hqRes = false, hqAA = false, hqLight = false, hqColor = false;
  const HQ_FILTER = 'saturate(1.22) contrast(1.06) brightness(1.02)';
  let recreateRenderer = null; // init 内赋值：抗锯齿开关需要重建 WebGLRenderer
  let applyShadowsFn = null;   // init 内赋值：真实光影开关
  let onResult = null; // 结果回调（ui.js 注入）
  let onBurstResult = null; // 10 连发齐射结果回调（只回总分数组）
  let resizePend = null; // 尺寸自适应函数（相机创建后才会真正生效）

  // 轨道相机参数
  // 轨道相机参数（theta=π → 相机在军人面前，默认看正脸；军人面向 -Z 的靶子）
  const orbit = { theta: Math.PI, phi: 1.3, radius: 5.5, targetY: 1.3 };
  let camFollow = false;
  let camHold = false;   // 归位补间期间冻结默认相机，避免被覆盖
  let camBlend = 1;      // 子弹跟随的切入混合（0→1），消除特写→跟飞的跳变
  const camBlendFrom = new THREE.Vector3();

  /* ---------- 补间工具 ---------- */
  function tween(dur, onUpdate, ease) {
    return new Promise((res) => {
      tweens.push({ t: 0, dur: Math.max(dur, 0.001), onUpdate, ease: ease || easeOutCubic, res });
    });
  }
  function wait(sec) { return tween(sec, () => {}, () => {}); }
  function easeOutCubic(t) { return 1 - Math.pow(1 - t, 3); }
  function lerp(a, b, t) { return a + (b - a) * t; }

  // 每帧推进所有补间：先求标准化进度 t，应用缓动后回调，完成时兑现 Promise
  function stepTweens(dt) {
    for (let i = tweens.length - 1; i >= 0; i--) {
      const tw = tweens[i];
      tw.t += dt;
      const p = Math.min(tw.t / tw.dur, 1);
      try { tw.onUpdate(tw.ease(p)); } catch (e) { console.error('tween onUpdate error:', e); }
      if (p >= 1) { tweens.splice(i, 1); tw.res(); }
    }
  }

  /* ---------- 初始化 ---------- */
  /* ---------- 动态特效共享资源（几何/材质复用，防 GPU 资源泄漏） ---------- */
  let FX = null;
  function fxRes() {
    if (FX) return FX;
    FX = {
      muzzle: new THREE.BoxGeometry(0.16, 0.16, 0.16),
      bullet: new THREE.BoxGeometry(0.14, 0.14, 0.28),
      trail: new THREE.BoxGeometry(0.08, 0.08, 0.08),
      part: new THREE.BoxGeometry(0.07, 0.07, 0.07),
      hole: new THREE.CylinderGeometry(0.06, 0.06, 0.02, 10),
      smoke: new THREE.BoxGeometry(0.06, 0.06, 0.06),          // 枪口烟块
      dust: new THREE.BoxGeometry(0.08, 0.08, 0.08),           // 脱靶尘块
      brass: new THREE.BoxGeometry(0.04, 0.04, 0.08),          // 弹壳（专用几何）
      hit: new THREE.TorusGeometry(0.20, 0.032, 6, 16),        // 命中环标
      mFlash: new THREE.MeshBasicMaterial({ color: SD.Voxel.P.muzzle }),
      mBullet: new THREE.MeshBasicMaterial({ color: SD.Voxel.P.bullet }),
      mGold: new THREE.MeshBasicMaterial({ color: SD.Voxel.P.gold }),
      mHole: new THREE.MeshBasicMaterial({ color: SD.Voxel.P.hole }),
      brassMat: new THREE.MeshLambertMaterial({ color: SD.Voxel.P.brass }),
      mParts: {},
      smokeMats: null,  // 4 档透明度轮换（懒建）
      dustMats: null
    };
    return FX;
  }
  function partMat(color) {
    const f = fxRes();
    if (!f.mParts[color]) f.mParts[color] = new THREE.MeshBasicMaterial({ color });
    return f.mParts[color];
  }
  // 透明度渐变：预建 4 档材质轮换，运行期只换引用，禁止 clone/dispose
  function smokeMats() {
    const f = fxRes();
    if (!f.smokeMats) {
      f.smokeMats = [0.7, 0.5, 0.32, 0.18].map((o) =>
        new THREE.MeshBasicMaterial({ color: SD.Voxel.P.smoke, transparent: true, opacity: o, depthWrite: false }));
    }
    return f.smokeMats;
  }
  function dustMats() {
    const f = fxRes();
    if (!f.dustMats) {
      f.dustMats = [0.9, 0.65, 0.4, 0.2].map((o) =>
        new THREE.MeshLambertMaterial({ color: SD.Voxel.P.dirt, transparent: true, opacity: o }));
    }
    return f.dustMats;
  }
  // 命中环标材质：按分数三色各 1 份（淡出靠缩放，不靠透明度）
  const hitMatCache = {};
  function hitMat(score) {
    const key = score === 5 ? 'g' : score === 0 ? 'x' : 'r';
    if (!hitMatCache[key]) {
      hitMatCache[key] = new THREE.MeshBasicMaterial({
        color: score === 5 ? SD.Voxel.P.gold : score === 0 ? SD.Voxel.P.steel : SD.Voxel.P.red,
        transparent: true, opacity: 0.9
      });
    }
    return hitMatCache[key];
  }

  function init(container) {
    // 渲染器：按画质开关创建（抗锯齿只能在建 renderer 时决定，切换时整体重建）
    function createRendererInto() {
      const r = new THREE.WebGLRenderer({ antialias: hqAA, alpha: false });
      r.setPixelRatio(1);
      r.shadowMap.enabled = hqLight;
      r.domElement.className = 'pixel-canvas';
      if (hqColor) r.domElement.style.filter = HQ_FILTER;
      container.appendChild(r.domElement);
      renderer = r;
    }
    createRendererInto();
    const cv = renderer.domElement;

    // 动态分辨率：按容器真实比例计算缓冲尺寸（固定像素预算），
    // 保证 buffer 宽高比 == CSS 区域宽高比 → 竖屏也不会出现黑边或过度放大。
    // 「高分辨率渲染」开启时预算 ×2、长边上限 800。
    const PIXEL_BUDGET = 384 * 216; // ≈83k 像素（基准档）
    function resize() {
      const r = container.getBoundingClientRect();
      const cw = Math.max(1, r.width);
      const ch = Math.max(1, r.height);
      const aspect = cw / ch;
      const budget = hqRes ? PIXEL_BUDGET * 2 : PIXEL_BUDGET;
      const cap = hqRes ? 800 : 560;
      // 由面积预算反推：h = sqrt(budget/aspect)，宽 = h*aspect；长边不超过上限
      let bh = Math.sqrt(budget / aspect);
      let bw = bh * aspect;
      if (bw > cap) { bw = cap; bh = bw / aspect; }
      if (bh > cap) { bh = cap; bw = bh * aspect; }
      bw = Math.max(96, Math.round(bw));
      bh = Math.max(96, Math.round(bh));
      renderer.setSize(bw, bh, false);
      camera.aspect = bw / bh; // 与容器一致：无黑边、无非等比拉伸
      camera.updateProjectionMatrix();
    }
    resizePend = resize;
    window.addEventListener('resize', resizePend);
    window.addEventListener('orientationchange', resizePend);
    // 顶栏高度变化（移动端换行/隐藏标题）也会改变画布区域 → 用 ResizeObserver 精确跟随
    if (window.ResizeObserver) {
      try { new ResizeObserver(() => resizePend && resizePend()).observe(container); } catch (e) { /* 忽略 */ }
    }

    scene = new THREE.Scene();
    scene.background = new THREE.Color(SD.Voxel.P.sky);
    scene.fog = new THREE.Fog(SD.Voxel.P.sky, 18, 52); // 远景本来就没吃够雾：30,60 → 18,52

    camera = new THREE.PerspectiveCamera(58, RW / RH, 0.1, 120);
    if (resizePend) resizePend(); // 相机就绪后先做一次初始尺寸适配

    // 光照：半球环境光 + 主方向光（低饱和，保持像素块面感）
    scene.add(new THREE.HemisphereLight(0xcfe4f0, 0x4c5f42, 0.85));
    const sun = new THREE.DirectionalLight(0xfff2d8, 0.75);
    sun.position.set(8, 14, 6);
    scene.add(sun);

    // 场景物件
    scene.add(SD.Voxel.buildScenery());
    target = SD.Voxel.buildTarget();
    target.group.position.set(0, 0, -18); // 军人与靶子距离 18 个单位，拉开纵深感
    scene.add(target.group);

    soldier = SD.Voxel.buildSoldier();
    soldier.group.position.set(0, 0, 0);
    soldier.group.scale.setScalar(1.5); // 放大军人，画面主体感更强
    scene.add(soldier.group);

    buildBirds(); // 围栏上与地面的小鸟，枪响吓飞

    // 弹壳池（6 发循环）
    initBrass();

    // 云：4 组独立网格，dt 漂移 ±60 回绕
    const cl = SD.Voxel.buildClouds();
    scene.add(cl.group);
    cloudSys = cl.clouds;

    // 近景摇草：InstancedMesh 48 片交叉扁块（1 draw call）
    const gr = SD.Voxel.buildNearGrass();
    scene.add(gr.mesh);
    grassSys = gr;

    // 远景雾片 ×3（InstancedMesh）：压到地面附近 + opacity 0.06，避免天空出现直边大板
    fogSys = {
      mesh: new THREE.InstancedMesh(new THREE.PlaneGeometry(40, 10),
        new THREE.MeshBasicMaterial({ color: SD.Voxel.P.mist, transparent: true, opacity: 0.06, depthWrite: false, fog: false }), 3),
      items: [
        { x: 0, y: 0.8, z: -30, v: 0.25, dir: 1 },
        { x: 6, y: 1.2, z: -34, v: 0.18, dir: -1 },
        { x: -5, y: 1.6, z: -38, v: 0.12, dir: 1 }
      ]
    };
    fogSys.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    scene.add(fogSys.mesh);

    // 光尘 ×6（InstancedMesh，1 draw call）：浅色 0.02 粒子，20s Lissajous 漂浮
    moteSys = {
      mesh: new THREE.InstancedMesh(new THREE.BoxGeometry(0.02, 0.02, 0.02),
        new THREE.MeshBasicMaterial({ color: SD.Voxel.P.mist, transparent: true, opacity: 0.25, depthWrite: false }), 6),
      items: []
    };
    for (let i = 0; i < 6; i++) {
      moteSys.items.push({
        x: -3 + i * 1.2, y: 0.6 + (i % 3) * 0.6, z: -4 - i * 2,
        ax: 0.9 + (i % 3) * 0.35, ay: 0.4, az: 1.4,
        wx: 0.314 * (1 + i * 0.13), wy: 0.314 * (1 + i * 0.09), wz: 0.314 * (1 + i * 0.11),
        ph: i * 1.7
      });
    }
    moteSys.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    scene.add(moteSys.mesh);

    // 真实光影开关：阴影贴图 + 投影/接收标记 + 隐藏假阴影
    applyShadowsFn = () => {
      if (!renderer || !sun) return;
      renderer.shadowMap.enabled = hqLight;
      sun.castShadow = hqLight;
      sun.shadow.mapSize.set(1024, 1024);
      const sc = sun.shadow.camera;
      sc.left = -14; sc.right = 14; sc.top = 14; sc.bottom = -14; sc.near = 1; sc.far = 60;
      sc.updateProjectionMatrix();
      scene.traverse((o) => {
        if (!o.isMesh || !o.material) return;
        if (o.userData.isFakeShadow) { o.visible = !hqLight; return; }
        if (o.userData.isGround) { o.receiveShadow = hqLight; return; }
        if (o.userData.isStaticScenery || o.userData.isSoldierMesh || o.userData.isTargetMesh) o.castShadow = hqLight;
        o.material.needsUpdate = true; // 切换 shadowMap 需重编译材质
      });
    };
    applyShadowsFn();

    // 抗锯齿开关：整体重建 WebGLRenderer（换 canvas 后重绑拖拽/缩放事件）
    recreateRenderer = () => {
      if (!renderer) return;
      const parent = renderer.domElement.parentNode;
      const old = renderer.domElement;
      const r = new THREE.WebGLRenderer({ antialias: hqAA, alpha: false });
      r.setPixelRatio(1);
      r.shadowMap.enabled = hqLight;
      r.domElement.className = 'pixel-canvas';
      if (hqColor) r.domElement.style.filter = HQ_FILTER;
      if (parent) parent.replaceChild(r.domElement, old); else container.appendChild(r.domElement);
      renderer = r;
      bindOrbit(r.domElement);
      applyShadowsFn();
      resize();
    };

    // 枪口火焰（隐藏的黄白方块，射击瞬间显示；共用几何与材质）
    muzzleFlash = new THREE.Mesh(fxRes().muzzle, fxRes().mFlash);
    muzzleFlash.visible = false;
    scene.add(muzzleFlash);

    // 交互：拖拽旋转视角 + 滚轮缩放（仅 idle 状态）
    bindOrbit(cv);
    // 环境音需要用户手势才能启动（浏览器音频策略）
    window.addEventListener('pointerdown', ensureAmbient, { once: true });

    const clock = new THREE.Clock();
    let idleT = 0;
    (function loop() {
      requestAnimationFrame(loop);
      // 真实时间推进：低帧率（软件渲染/投屏/远程桌面）下不能把每帧截断成 0.05s，
      // 否则 20fps 以下动画会被整体拉长（实测单发 3s → 7.8s）。
      // 只对“切后台/卡死”的超大间隔做保护性截断（0.25s），保证时间轴与真实时钟一致。
      const realDt = clock.getDelta();
      const rawDt = Math.min(realDt, 0.25);
      if (slowmo > 0) slowmo -= rawDt;
      // 倍率：speed（用户滑杆）× speedMul（跳过加速）× 慢动作
      const dt = rawDt * speed * speedMul * (slowmo > 0 ? 0.35 : 1);
      stepTweens(dt);
      stepParticles(dt);
      // 待机呼吸：斜持姿态下的轻微起伏，避免"僵尸站桩"
      if (state === 'idle' && soldier) {
        idleT += dt;
        soldier.arms.rotation.x = -1.05 + Math.sin(idleT * 1.4) * 0.03;
        soldier.group.position.y = Math.sin(idleT * 1.4 + 1) * 0.012; // 身体微起伏
      }
      // 手臂骨链：每帧按 肩→肘→手 实时摆臂，手随枪动，结构上永远连续
      if (soldier) soldier.updateArms(soldier.group);
      stepBirds(dt);
      stepBrass(dt);
      const now = performance.now() / 1000;
      // 云漂移：dt 驱动，±60 回绕
      if (cloudSys) {
        for (const c of cloudSys) {
          c.mesh.position.x += c.v * rawDt;
          if (c.mesh.position.x > 60) c.mesh.position.x = -60;
        }
      }
      // 近景草摆动：rotation.z = sin(t*1.4+phase)*0.08（1 draw call，48 矩阵更新）
      if (grassSys) {
        grassSwayT += dt;
        for (let i = 0; i < grassSys.blades.length; i++) {
          const bl = grassSys.blades[i];
          dummyObj.position.set(bl.x, 0, bl.z);
          dummyObj.rotation.set(0, bl.rotY, Math.sin(grassSwayT * 1.4 + bl.phase) * 0.08);
          dummyObj.updateMatrix();
          grassSys.mesh.setMatrixAt(i, dummyObj.matrix);
        }
        grassSys.mesh.instanceMatrix.needsUpdate = true;
      }
      // 雾片漂移：x 往复，±30 回绕
      if (fogSys) {
        for (let i = 0; i < fogSys.items.length; i++) {
          const f = fogSys.items[i];
          f.x += f.v * f.dir * rawDt;
          if (f.x > 30) f.x = -30; else if (f.x < -30) f.x = 30;
          dummyObj.position.set(f.x, f.y, f.z);
          dummyObj.rotation.set(0, 0, 0);
          dummyObj.updateMatrix();
          fogSys.mesh.setMatrixAt(i, dummyObj.matrix);
        }
        fogSys.mesh.instanceMatrix.needsUpdate = true;
      }
      // 光尘：20s 周期 Lissajous 漂浮
      if (moteSys) {
        for (let i = 0; i < moteSys.items.length; i++) {
          const m = moteSys.items[i];
          dummyObj.position.set(
            m.x + Math.sin(now * m.wx + m.ph) * m.ax,
            m.y + Math.sin(now * m.wy + m.ph * 1.3) * m.ay,
            m.z + Math.cos(now * m.wz + m.ph) * m.az
          );
          dummyObj.rotation.set(0, 0, 0);
          dummyObj.updateMatrix();
          moteSys.mesh.setMatrixAt(i, dummyObj.matrix);
        }
        moteSys.mesh.instanceMatrix.needsUpdate = true;
      }
      updateCamera();
      // 镜头震动：射击瞬间的短促抖动（衰减）
      if (shake > 0.001) {
        camera.position.x += (Math.random() - 0.5) * shake;
        camera.position.y += (Math.random() - 0.5) * shake;
        camera.position.z += (Math.random() - 0.5) * shake * 0.5;
        shake = Math.max(0, shake - rawDt * 0.9);
      }
      renderer.render(scene, camera);
    })();
  }

  /* ---------- 相机 ----------
     三段式：空闲 = 环绕军人（注视军人）；射击 = 先看军人开枪；
     子弹出膛后 = 跟随子弹直到落靶；命中后回到军人视角。 */
  const SOLDIER_LOOK = { x: 0, y: 1.3, z: 0 }; // 军人注视点（胸口高度）
  function orbitPos() {
    // 环绕军人所在位置（原点）；叠加慢推拉呼吸（不改 orbit.radius 本体，resetView 不受影响）
    const now = performance.now() / 1000;
    const radius = orbit.radius + Math.sin(now * 0.35) * 0.03;
    const phi = orbit.phi + Math.sin(now * 0.21) * 0.004;
    return new THREE.Vector3(
      SOLDIER_LOOK.x + Math.sin(orbit.theta) * Math.sin(phi) * radius,
      SOLDIER_LOOK.y + Math.cos(phi) * radius,
      SOLDIER_LOOK.z + Math.cos(orbit.theta) * Math.sin(phi) * radius
    );
  }
  function updateCamera() {
    if (camHold) return; // 手动补间控制中，不覆盖
    if (camFollow && followBullet) {
      // 子弹跟随：机位在子弹后方（沿飞行方向的反向），注视子弹
      const b = followBullet.position;
      const dir = followBullet.userData.dir;
      const fp = new THREE.Vector3(b.x - dir.x * 1.6, b.y + 0.45, b.z - dir.z * 1.6);
      camera.position.copy(camBlend < 1 ? camBlendFrom.clone().lerp(fp, camBlend) : fp);
      camera.lookAt(b.x, b.y, b.z);
    } else {
      // 空闲/瞄准阶段：注视军人
      camera.position.copy(orbitPos());
      camera.lookAt(SOLDIER_LOOK.x, SOLDIER_LOOK.y, SOLDIER_LOOK.z);
    }
  }
  function bindOrbit(cv) {
    let dragging = false, lx = 0, ly = 0;
    cv.addEventListener('pointerdown', (e) => { dragging = true; lx = e.clientX; ly = e.clientY; });
    window.addEventListener('pointerup', () => { dragging = false; });
    window.addEventListener('pointermove', (e) => {
      if (!dragging || state !== 'idle') return;
      orbit.theta -= (e.clientX - lx) * 0.006;
      orbit.phi = Math.max(0.45, Math.min(1.45, orbit.phi - (e.clientY - ly) * 0.004));
      lx = e.clientX; ly = e.clientY;
    });
    cv.addEventListener('wheel', (e) => {
      e.preventDefault();
      if (state !== 'idle') return;
      orbit.radius = Math.max(3, Math.min(15, orbit.radius + e.deltaY * 0.01));
    }, { passive: false });

    // 移动端双指缩放（touch-action:none 已在 CSS 中关闭默认手势）
    let pinchDist = 0;
    cv.addEventListener('touchstart', (e) => {
      if (e.touches.length === 2) {
        pinchDist = Math.hypot(
          e.touches[0].clientX - e.touches[1].clientX,
          e.touches[0].clientY - e.touches[1].clientY
        );
      }
    }, { passive: true });
    cv.addEventListener('touchmove', (e) => {
      if (e.touches.length === 2 && state === 'idle') {
        e.preventDefault();
        const d = Math.hypot(
          e.touches[0].clientX - e.touches[1].clientX,
          e.touches[0].clientY - e.touches[1].clientY
        );
        if (pinchDist > 0) orbit.radius = Math.max(3, Math.min(15, orbit.radius * (pinchDist / d)));
        pinchDist = d;
      }
    }, { passive: false });
    cv.addEventListener('touchend', () => { pinchDist = 0; });
  }

  /* ---------- 射击时间线 ---------- */
  let followBullet = null;

  /* 射击主流程：try/catch/finally 保证异常后一定解锁状态，绝不永久锁死 */
  async function fire() {
    if (state !== 'idle') return; // 双击防重：第一帧就已置 firing
    state = 'firing';
    // 看门狗：异常/后台挂起导致流程不走完时，20 秒后强制复位
    const watchdog = setTimeout(() => {
      if (state === 'firing') {
        resetFiring();
        if (SD.UI && SD.UI.notifyError) SD.UI.notifyError('射击超时，已自动复位');
      }
    }, 20000);

    try {
      // 1. 抽取分数（概率模块内部会再校验，未通过直接抛错拒绝射击）
      const score = SD.Probability.draw(SD.UI.getConfig());
      // 2. 弹着点：按抽到的分数在其环区内采样（分数与落点严格一致）
      const impact = randomImpactPoint(score);

      // 举枪：相机推进特写的同时，从低姿持枪（枪口朝下）抬枪上肩
      camHold = true;
      const camStart = camera.position.clone();
      const camAim = new THREE.Vector3(1.15, 1.75, 2.9);
      const fromAng = soldier.arms.rotation.x;
      const raiseTw = tween(0.55, (t) => { soldier.arms.rotation.x = fromAng + (0.05 - fromAng) * t; });
      await tween(0.4, (t) => {
        camera.position.lerpVectors(camStart, camAim, t);
        camera.lookAt(SOLDIER_LOOK.x, SOLDIER_LOOK.y, SOLDIER_LOOK.z);
      });
      await raiseTw;        // 等枪抬到位
      // 贴腮瞄准停顿：0.32s，机位带 ±0.006 逐帧微晃（呼吸持枪感）
      const aimBase = camera.position.clone();
      await tween(0.32, () => {
        camera.position.set(
          aimBase.x + (Math.random() - 0.5) * 0.012,
          aimBase.y + (Math.random() - 0.5) * 0.012,
          aimBase.z + (Math.random() - 0.5) * 0.012
        );
        camera.lookAt(SOLDIER_LOOK.x, SOLDIER_LOOK.y, SOLDIER_LOOK.z);
      });

      // 3. 枪口火焰 + 后坐 + 音效
      const mw = new THREE.Vector3();
      soldier.muzzle.getWorldPosition(mw);
      muzzleFlash.position.copy(mw);
      muzzleFlash.visible = true;
      playShot();
      scareBirds(); // 枪响吓飞小鸟
      spawnSmoke(mw); // 枪口烟
      shake = score === 5 ? 0.15 : 0.10; // 镜头震动
      cycleBolt();   // 拉栓
      // 弹壳抛出点：playShot 后立即缓存一次 bolt 世界坐标
      const boltPos = soldier.bolt.getWorldPosition(new THREE.Vector3());
      ejectBrass(boltPos);
      tween(0.10, (t) => { soldier.rifle.position.z = -0.28 + 0.09 * Math.sin(t * Math.PI); })
        .then(() => { muzzleFlash.visible = false; });

      // 4. 子弹出膛：相机交由子弹跟随，一路跟飞到落靶（0.2s 混合切入避免跳变）
      camBlend = 0;
      camBlendFrom.copy(camera.position);
      camFollow = true;
      camHold = false;
      tween(0.2, (t) => { camBlend = t; });
      await flyBullet(mw, impact);

      // 5. 命中：命中标记 + 分数飘字 + 分层音效；5 分触发慢动作
      camFollow = false;
      camHold = true;
      const camImpact = camera.position.clone();
      spawnHitMarker(impact, score);
      floatScore(impact, score);
      playHit(score);
      if (score === 5) {
        slowmo = 0.55; // 5 分：命中瞬间电影感慢放
        explode(impact);
      } else if (score > 0) {
        explode(impact);
      }
      if (score > 0) { wobbleTarget(score); addHole(impact); } // 命中：后座+弹孔
      else { spawnDust(impact.x, -18 + (Math.random() - 0.5) * 2); } // 脱靶：土路上扬尘
      // 面部表情：5 分开心、0 分愤怒（连续两次脱靶转沮丧），其余中性
      if (score === 5) { missStreak = 0; soldier.setExpression('happy', 1000); }
      else if (score === 0) {
        missStreak++;
        soldier.setExpression(missStreak >= 2 ? 'sad' : 'angry', 900);
      } else { missStreak = 0; soldier.setExpression('neutral', 0); }
      // 驻留 0.55s：冻结机位，注视弹着点
      await tween(0.55, (t) => {
        camera.position.copy(camImpact);
        camera.lookAt(impact.x, impact.y, impact.z);
      });
      // 6. 归位：飞回军人环绕视角（继续注视军人）
      const back = orbitPos();
      await tween(0.55, (t) => {
        camera.position.lerpVectors(camImpact, back, t);
        camera.lookAt(SOLDIER_LOOK.x, SOLDIER_LOOK.y, SOLDIER_LOOK.z);
      });
      camHold = false;

      // 收枪：回到斜持姿态，收完才回到 idle（避免呼吸动画抢夺姿态）
      const endAng = soldier.arms.rotation.x;
      await tween(0.4, (t) => { soldier.arms.rotation.x = endAng + (-1.05 - endAng) * t; });
      soldier.group.position.y = 0;

      // 抽签日志元信息：时间 + 当时概率配置（可复盘每一发）
      if (onResult) onResult(score, { ts: Date.now(), cfg: Object.assign({}, SD.UI.getConfig()) }); // 命中结算记分
    } catch (e) {
      console.warn('射击流程异常:', e);
      if (SD.UI && SD.UI.notifyError) {
        SD.UI.notifyError('射击异常：' + ((e && e.message) ? e.message : e));
      }
    } finally {
      clearTimeout(watchdog);
      resetFiring(); // 无论成功/失败都复位状态，异常后立即可再次射击
    }
  }

  /* 10 连发齐射：一次同时发射 n 颗子弹，相机全程不动；
     每颗子弹按自己的分数落环，内部逐颗结算（onBurstResult 回传分数数组） */
  async function fireBurst(n) {
    if (state !== 'idle') return null;
    state = 'firing';
    const watchdog = setTimeout(() => {
      if (state === 'firing') { resetFiring(); if (SD.UI && SD.UI.notifyError) SD.UI.notifyError('齐射超时，已自动复位'); }
    }, 20000);
    const scores = [];
    try {
      const cfg = SD.UI.getConfig();
      for (let i = 0; i < n; i++) scores.push(SD.Probability.draw(cfg));

      camHold = true; // 冻结相机（到位后全程不动）

      // 机位：沿球面弧线绕到军人「右侧肩后」（theta<0 → 偏 -X，即人物右手侧），
      // 视线顺着右肩方向压向靶场纵深；到位后固定不动，子弹飞离镜头射向靶面。
      const thetaFrom = orbit.theta;
      const radiusFrom = orbit.radius;
      const SHOULDER_THETA = -0.40; // 右肩后的方位角（负值 = 人物右侧）
      await tween(0.45, (t) => {
        const e = t * t * (3 - 2 * t);
        orbit.theta = thetaFrom + (SHOULDER_THETA - thetaFrom) * e;
        orbit.phi = 1.31;
        orbit.radius = radiusFrom + (4.2 - radiusFrom) * e;
        camera.position.copy(orbitPos());
        camera.lookAt(0.25, 1.5, -7); // 越过右肩看向靶面（略偏右、略下压）
      });

      // 换枪：先把 98K 收下（枪口朝下），再从身侧抽出散弹枪抬到射击位（连贯不间断）
      const fromAng = soldier.arms.rotation.x;
      await tween(0.24, (t) => { soldier.arms.rotation.x = fromAng + (-1.55 - fromAng) * t; });
      soldier.setWeapon('shotgun');
      soldier.shotgun.position.set(0, -0.61, 0.10); // 从腰间下方抽出
      soldier.shotgun.rotation.x = 0.55;
      soldier.setExpression('surprised', 1400);     // 掏枪时惊讶脸
      await tween(0.34, (t) => {
        const e = t * t * (3 - 2 * t);
        soldier.arms.rotation.x = -1.55 + 1.60 * e;
        soldier.shotgun.position.set(0, -0.61 + 0.75 * e, 0.10 * (1 - e));
        soldier.shotgun.rotation.x = 0.55 * (1 - e);
      });

      // 齐射瞬间
      const mw = new THREE.Vector3();
      soldier.getMuzzle().getWorldPosition(mw);
      muzzleFlash.position.copy(mw);
      muzzleFlash.visible = true;
      playShot();
      scareBirds();
      spawnSmoke(mw); // 枪口烟
      shake = 0.17;
      cycleBolt();
      const boltPos = soldier.bolt.getWorldPosition(new THREE.Vector3()); // 抛出点缓存一次
      ejectBrass(boltPos); ejectBrass(boltPos); ejectBrass(boltPos);
      await wait(0.1);
      muzzleFlash.visible = false;

      // 全部子弹同时起飞（各自轻微散布 + 各自弧线）
      const flights = scores.map((sc) => {
        const to = randomImpactPoint(sc);
        const start = mw.clone().add(new THREE.Vector3(
          (Math.random() - 0.5) * 0.22, (Math.random() - 0.5) * 0.14, 0));
        const mid = start.clone().lerp(to, 0.5);
        mid.x += (Math.random() - 0.5) * 2.2;
        mid.y += Math.random() * 1.3;
        const b = new THREE.Mesh(fxRes().bullet, fxRes().mBullet);
        b.position.copy(start);
        scene.add(b);
        return { b, start, mid, to, sc, hit: false };
      });

      // 逐颗命中：子弹触及靶面平面的那一帧立即判定（不等整段动画结束）
      const resolveHit = (f) => {
        if (f.hit) return;
        f.hit = true;
        scene.remove(f.b);
        spawnHitMarker(f.to, f.sc);
        floatScore(f.to, f.sc);
        playHit(f.sc);
        if (f.sc > 0) { explode(f.to); addHole(f.to); }
      };

      const maxDist = flights.reduce((m, f) => Math.max(m, f.start.distanceTo(f.to)), 1);
      const volleyDur = Math.max(0.25, maxDist / 34); // 与单发同一速度，手感一致
      await tween(volleyDur, (t) => {
        flights.forEach((f) => {
          if (f.hit) return;
          const p = bez(f.start, f.mid, f.to, t);
          f.b.position.copy(p);
          if (p.z <= f.to.z + 0.06) { f.b.position.copy(f.to); resolveHit(f); }
        });
      });
      // 兜底：仍未判定的（极端弧线）在动画结束时落到靶点
      flights.forEach((f) => { if (!f.hit) { f.b.position.copy(f.to); resolveHit(f); } });
      wobbleTarget(Math.max.apply(null, scores)); // 按最高分做整体后座
      if (onBurstResult) onBurstResult(scores); // UI 只显示总分，内部逐颗记账
      await wait(0.4);

      // 收散弹枪 → 换回 98K → 回到斜持待机
      await tween(0.26, (t) => {
        soldier.arms.rotation.x = 0.05 + (-1.55 - 0.05) * t;
        soldier.shotgun.position.set(0, 0.14 - 0.75 * t, 0.10 * t);
      });
      soldier.setWeapon('rifle');
      soldier.shotgun.position.set(0, 0.14, 0);
      soldier.shotgun.rotation.x = 0;
      soldier.setExpression('neutral', 0);
      // 相机沿同一弧线回到正面环绕位置（平滑，避免释放 camHold 时瞬移）
      const thetaEnd = orbit.theta;
      const radiusEnd = orbit.radius;
      await tween(0.4, (t) => {
        const e = t * t * (3 - 2 * t);
        orbit.theta = thetaEnd + (Math.PI - thetaEnd) * e;
        orbit.radius = radiusEnd + (5.5 - radiusEnd) * e;
        camera.position.copy(orbitPos());
        camera.lookAt(SOLDIER_LOOK.x, SOLDIER_LOOK.y, SOLDIER_LOOK.z);
      });
      const endAng = soldier.arms.rotation.x;
      await tween(0.28, (t) => { soldier.arms.rotation.x = endAng + (-1.05 - endAng) * t; });
    } catch (e) {
      console.warn('齐射流程异常:', e);
      if (SD.UI && SD.UI.notifyError) SD.UI.notifyError('齐射异常：' + ((e && e.message) ? e.message : e));
    } finally {
      clearTimeout(watchdog);
      resetFiring();
    }
    return scores;
  }

  // 状态与姿态复位（幂等，安全出口）
  function resetFiring() {
    state = 'idle';
    camFollow = false;
    camHold = false;
    camBlend = 1;
    followBullet = null;
    speedMul = 1;
    slowmo = 0;
    shake = 0;
    if (soldier) {
      soldier.arms.rotation.x = -1.05;
      soldier.group.position.y = 0;
      soldier.setWeapon('rifle');
      soldier.shotgun.position.set(0, 0.14, 0);
      soldier.shotgun.rotation.x = 0;
      soldier.setExpression('neutral', 0);
    }
    if (muzzleFlash) muzzleFlash.visible = false;
  }

  // 跳过动画：临时大幅加速剩余补间（Space / 跳过按钮）
  function skip() {
    if (state === 'firing') speedMul = 9;
  }

  /* ---------- 环区采样弹着点：分数与落点严格一致（5金心/3内红/2白环/1外红/0脱靶） ---------- */
  function randomImpactPoint(score) {
    // 与 buildTarget 的环半径对应：1.20 白 / 0.92 红 / 0.64 白 / 0.36 红 / 0.14 金
    const zones = { 5: [0.0, 0.12], 3: [0.16, 0.34], 2: [0.38, 0.62], 1: [0.66, 0.90] };
    const zone = zones[score];
    const a = Math.random() * Math.PI * 2;
    const faceZ = target.group.position.z + target.faceZ;
    if (!zone) {
      // 0 分 = 脱靶：落点落在靶面平面之外（靶盘侧方/上方），子弹正常飞到靶面后掠过，不会悬停
      const r = 1.35 + Math.random() * 1.1;
      return new THREE.Vector3(
        Math.cos(a) * r,
        Math.max(0.35, target.centerY + Math.sin(a) * r),
        faceZ
      );
    }
    const r = zone[0] + Math.random() * (zone[1] - zone[0]); // 环带内均匀采样
    return new THREE.Vector3(Math.cos(a) * r, target.centerY + Math.sin(a) * r, faceZ);
  }

  // 二次贝塞尔求点
  function bez(from, mid, to, t) {
    return from.clone().lerp(mid, t).lerp(to.clone().lerp(mid, t), t);
  }

  function flyBullet(from, to) {
    // 子弹（共享几何/材质，每发不产生新 GPU 资源）
    const bullet = new THREE.Mesh(fxRes().bullet, fxRes().mBullet);
    scene.add(bullet);
    followBullet = bullet;

    // 随机弹道：控制点向侧上方偏移（距离远了，弧线也更明显）
    const mid = from.clone().lerp(to, 0.5);
    mid.x += (Math.random() - 0.5) * 3.2;
    mid.y += Math.random() * 2.2;

    const dir = to.clone().sub(from).normalize();
    bullet.userData.dir = dir;
    // 速度恒定 ≈34 单位/秒：距离越远飞行越久，不会出现“远靶瞬到”
    const dur = Math.max(0.18, from.distanceTo(to) / 34);
    const hitZ = to.z + 0.06; // 靶面平面（+Z 方向留一点厚度容差）

    // 金色像素拖尾：沿飞行路径每隔 0.35 落一个渐隐小块，轨迹全程可见
    const lastPos = from.clone();
    return new Promise((resolve) => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      tween(dur, (t) => {
        const p = bez(from, mid, to, t);
        while (lastPos.distanceTo(p) > 1.2) { // 拖尾间距 1.2（闸门与步长必须一致，块数 ≈ 距离/1.2）
          const step = p.clone().sub(lastPos).normalize();
          lastPos.addScaledVector(step, 1.2); // 步长 = 间距（原 0.35 导致块数不降）
          spawnTrail(lastPos);
        }
        bullet.position.copy(p);
        // 命中判定：一旦触及靶面平面，立即吸附到落点并结束飞行（不等动画播完）
        if (p.z <= hitZ) {
          bullet.position.copy(to);
          finish();
        }
      }, (t) => t).then(() => {
        if (!done) { bullet.position.copy(to); finish(); }
      });
    }).then(() => {
      spawnTrail(to.clone()); // 落点收尾
      scene.remove(bullet);
      followBullet = null;
    });
  }

  function spawnTrail(at) {
    const m = new THREE.Mesh(fxRes().trail, fxRes().mGold);
    m.position.copy(at);
    particles.push({ mesh: m, life: 0.45, vel: new THREE.Vector3(0, 0, 0), grav: false });
    scene.add(m);
  }

  function explode(at) {
    const colors = [SD.Voxel.P.red, SD.Voxel.P.white, SD.Voxel.P.gold, SD.Voxel.P.hole];
    for (let i = 0; i < 10; i++) { // 碎屑 10（mesh 预算：16 → 12 → 10，为臂段枢轴让位）
      const m = new THREE.Mesh(fxRes().part, partMat(colors[i % colors.length]));
      m.position.copy(at);
      particles.push({
        mesh: m, life: 0.55, grav: true,
        vel: new THREE.Vector3((Math.random() - 0.5) * 3.4, Math.random() * 2.8 + 0.6, (Math.random() - 0.2) * 2.6)
      });
      scene.add(m);
    }
  }
  function stepParticles(dt) {
    for (let i = particles.length - 1; i >= 0; i--) {
      const p = particles[i];
      p.life -= dt;
      if (p.life <= 0) { scene.remove(p.mesh); particles.splice(i, 1); continue; } // 只移除，不 dispose
      if (p.grav) p.vel.y -= 7.5 * dt; // 拖尾不受重力，只有爆炸碎屑/尘块下坠
      p.mesh.position.addScaledVector(p.vel, dt);
      if (p.grow) {
        // 烟：随时间膨胀（0.06 → ~0.19）
        const k = 1 - p.life / p.maxLife;
        p.mesh.scale.setScalar((p.baseScale || 1) * (1 + k * p.grow));
        if (p.fadeMats) p.mesh.material = p.fadeMats[Math.min(3, Math.floor((1 - p.life / p.maxLife) * 4))];
      } else {
        p.mesh.scale.setScalar(Math.max(p.life / 0.55, 0.01));
        if (p.fadeMats) p.mesh.material = p.fadeMats[Math.min(3, Math.floor((1 - p.life / p.maxLife) * 4))];
      }
    }
  }
  function wobbleTarget(score) {
    // easeOutCubic 已在 tween 工具区定义（第 45 行），直接复用
    // 左右抖动（保留原 rotation.z 抖动）
    tween(0.5, (t) => {
      target.group.rotation.z = Math.sin(t * Math.PI * 5) * (1 - t) * 0.09;
    }).then(() => { target.group.rotation.z = 0; });
    // 命中后座：rotation.x 前倾 -(0.02 + 0.05×score/5)，0.12s 到位 → 0.35s easeOutCubic 回零
    const tilt = -(0.02 + 0.05 * (score / 5));
    tween(0.12, (t) => { target.group.rotation.x = tilt * t; })
      .then(() => tween(0.35, (t) => { target.group.rotation.x = tilt * (1 - easeOutCubic(t)); }, easeOutCubic))
      .then(() => { target.group.rotation.x = 0; });
  }
  function addHole(at) {
    const h = new THREE.Mesh(fxRes().hole, fxRes().mHole);
    h.rotation.x = Math.PI / 2;
    // 弹孔挂在靶组下，需用组内相对坐标（靶组 x/y 在原点，z 用靶面偏移）
    h.position.set(at.x, at.y, target.faceZ + 0.03);
    target.group.add(h);
    holes.push(h);
    if (holes.length > 12) { const old = holes.shift(); target.group.remove(old); } // 上限 12（mesh 预算）
  }

  /* ---------- 打击感：命中标记 / 分数飘字 / 弹壳池 / 拉栓 ---------- */
  // 命中环标：淡出用「先放大后缩回」的缩放曲线，材质三色各 1 份常驻，无 clone/dispose
  function spawnHitMarker(at, score) {
    const m = new THREE.Mesh(fxRes().hit, hitMat(score));
    m.position.copy(at);
    m.position.z += 0.06;
    m.scale.setScalar(0.35);
    scene.add(m);
    tween(0.36, (t) => {
      m.scale.setScalar(0.35 + Math.sin(t * Math.PI) * 1.15);
      m.rotation.z = t * 1.2;
    }).then(() => scene.remove(m)); // 只移除，不 dispose（几何/材质常驻复用）
  }

  const scoreTexCache = {};
  function scoreTexture(n) {
    if (scoreTexCache[n]) return scoreTexCache[n];
    const c = document.createElement('canvas');
    c.width = 96; c.height = 64;
    const g = c.getContext('2d');
    g.font = 'bold 46px monospace';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.strokeStyle = 'rgba(0,0,0,.7)';
    g.lineWidth = 8;
    g.fillStyle = n === 5 ? '#ffcd75' : n === 0 ? '#9aa0a6' : '#ff9d9d';
    const txt = '+' + n;
    g.strokeText(txt, 48, 33);
    g.fillText(txt, 48, 33);
    scoreTexCache[n] = new THREE.CanvasTexture(c);
    return scoreTexCache[n];
  }
  // 飘字材质：每个分数预建 4 档透明度（0.9→0.15），按进度轮换引用
  const spriteMatCache = {};
  function spriteMats(score) {
    if (!spriteMatCache[score]) {
      spriteMatCache[score] = [1, 0.66, 0.4, 0.15].map((o) =>
        new THREE.SpriteMaterial({ map: scoreTexture(score), transparent: true, opacity: o, depthTest: false }));
    }
    return spriteMatCache[score];
  }
  function floatScore(at, score) {
    const mats = spriteMats(score);
    const sp = new THREE.Sprite(mats[0]);
    sp.scale.set(1.0, 0.67, 1);
    sp.position.set(at.x, at.y + 0.3, at.z + 0.1);
    scene.add(sp);
    const y0 = sp.position.y;
    tween(0.9, (t) => {
      sp.position.y = y0 + t * 1.2;
      sp.material = mats[Math.min(3, Math.floor(t * 4))]; // 4 档透明度轮换
    }).then(() => scene.remove(sp)); // 只移除，不 dispose
  }

  /* ---------- 弹壳池：6 发循环复用，落地 2 秒后回收 ---------- */
  const brassPool = [];
  let brassIdx = 0;
  let lastBrassAt = 0; // 落地声节流（齐射多壳同时落地只响一次）
  function initBrass() {
    const f = fxRes();
    for (let i = 0; i < 6; i++) {
      const m = new THREE.Mesh(f.brass, f.brassMat);
      m.visible = false;
      scene.add(m);
      brassPool.push({ mesh: m, state: 'idle', vel: new THREE.Vector3(), rest: 0 });
    }
  }
  function ejectBrass(at) {
    if (!brassPool.length) return;
    const b = brassPool[brassIdx % brassPool.length];
    brassIdx++;
    b.mesh.position.copy(at);
    b.mesh.rotation.set(0, 0, 0);
    b.mesh.visible = true;
    b.state = 'fly';
    b.vel.set(0.9 + (Math.random() - 0.5) * 0.2, 1.6, 0.3);
    b.rest = 0;
  }
  function stepBrass(dt) {
    for (const b of brassPool) {
      if (b.state === 'fly') {
        b.vel.y -= 9 * dt; // 重力 9
        b.mesh.position.addScaledVector(b.vel, dt);
        b.mesh.rotation.x += 6 * dt;
        if (b.mesh.position.y <= 0.03) {
          b.mesh.position.y = 0.03;   // 落地停住
          b.state = 'rest';
          b.rest = 2;                 // 停 2 秒
          playBrassTick();
        }
      } else if (b.state === 'rest') {
        b.rest -= dt;
        if (b.rest <= 0) { b.state = 'idle'; b.mesh.visible = false; }
      }
    }
  }

  // 枪口烟：5 个 0.06 烟块，上飘扩散，透明度 4 档轮换
  function spawnSmoke(at) {
    const f = fxRes();
    const mats = smokeMats();
    for (let i = 0; i < 5; i++) {
      const m = new THREE.Mesh(f.smoke, mats[i % 4]);
      m.position.copy(at).add(new THREE.Vector3(
        (Math.random() - 0.5) * 0.12, 0.06, (Math.random() - 0.5) * 0.12));
      particles.push({
        mesh: m, life: 0.9, maxLife: 0.9, grav: false, grow: 2.2, baseScale: 1,
        vel: new THREE.Vector3((Math.random() - 0.5) * 0.36, 0.35 + Math.random() * 0.25, (Math.random() - 0.5) * 0.36),
        fadeMats: mats
      });
      scene.add(m);
    }
  }

  // 脱靶扬尘：8 个尘块从落点外侧上抛，0.7s 消失
  function spawnDust(x, z) {
    const f = fxRes();
    const mats = dustMats();
    for (let i = 0; i < 8; i++) {
      const m = new THREE.Mesh(f.dust, mats[i % 4]);
      m.position.set(x + (Math.random() - 0.5) * 0.3, 0.05, z + (Math.random() - 0.5) * 0.4);
      particles.push({
        mesh: m, life: 0.7, maxLife: 0.7, grav: true,
        vel: new THREE.Vector3((Math.random() - 0.5) * 0.8, 1.2 + Math.random() * 0.8, (Math.random() - 0.5) * 0.8),
        fadeMats: mats
      });
      scene.add(m);
    }
    playDirt();
  }

  // 拉栓：枪机后拉再推回（经典栓动动作）
  function cycleBolt() {
    if (!soldier || !soldier.bolt) return;
    const bolt = soldier.bolt;
    const z0 = bolt.userData.z0 !== undefined ? bolt.userData.z0 : (bolt.userData.z0 = bolt.position.z);
    tween(0.17, (t) => { bolt.position.z = z0 + 0.11 * t; })
      .then(() => tween(0.20, (t) => { bolt.position.z = z0 + 0.11 * (1 - t); }));
  }
  let birds = [];
  function buildBirds() {
    const spots = [];
    for (let z = 1; z >= -24; z -= 3.6) {
      spots.push({ x: -5.2, y: 0.67, z: z + (Math.random() - 0.5) * 0.8 }); // 左围栏横栏
      spots.push({ x: 5.2, y: 0.67, z: z + (Math.random() - 0.5) * 0.8 }); // 右围栏横栏
    }
    spots.push({ x: -2.6, y: 0.07, z: -3.5 }, { x: 2.3, y: 0.07, z: -6.5 },
               { x: -3.6, y: 0.07, z: -13 }, { x: 3.1, y: 0.07, z: -17 }); // 地面几只
    // 洗牌取 8 只（mesh 预算压缩：10 → 8）
    for (let i = spots.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [spots[i], spots[j]] = [spots[j], spots[i]];
    }
    birds = spots.slice(0, 8).map((s, idx) => {
      const b = SD.Voxel.buildBird();
      b.group.position.set(s.x, s.y, s.z);
      b.group.rotation.y = Math.random() * Math.PI * 2;
      b.group.userData = { state: 'perch', perch: s, vel: new THREE.Vector3(), t: 0, respawn: 0,
                           face: b.group.rotation.y, wingL: b.wingL, wingR: b.wingR, head: b.head,
                           turnT: 2 + Math.random() * 3,   // 转头计时（仅前 3 只）
                           peckT: 3 + Math.random() * 5 }; // 啄食计时（仅前 3 只）
      scene.add(b.group);
      return b.group;
    });
  }
  function scareBirds() {
    let n = 0;
    for (const b of birds) {
      const u = b.userData;
      if (u.state !== 'perch') continue;
      u.state = 'fly';
      u.t = 0;
      u.vel.set((Math.random() - 0.5) * 4.5, 2.8 + Math.random() * 2, (Math.random() - 0.5) * 4.5);
      b.visible = true;
      n++;
    }
    if (n > 0) playScatter(); // 群鸟惊叫
  }
  function stepBirds(dt) {
    for (const b of birds) {
      const u = b.userData;
      if (u.state === 'fly') {
        u.t += dt;
        b.position.addScaledVector(u.vel, dt);
        if (u.vel.y < 1.6) u.vel.y = 1.6;                    // 持续爬升
        u.vel.x += Math.sin(u.t * 3 + b.id) * 0.4 * dt;      // 轻微盘旋
        const flap = Math.sin(u.t * 24) * 0.75;              // 扇翼
        u.wingL.rotation.z = flap;
        u.wingR.rotation.z = -flap;
        if (b.position.y > 13 || Math.abs(b.position.x) > 30 || b.position.z < -33 || b.position.z > 8) {
          b.visible = false;
          u.state = 'gone';
          u.respawn = 4 + Math.random() * 6;
        }
      } else if (u.state === 'gone') {
        u.respawn -= dt;
        if (u.respawn <= 0) {
          const s = u.perch;
          b.position.set(s.x, s.y, s.z);
          b.rotation.set(0, u.face, 0);
          u.wingL.rotation.z = 0;
          u.wingR.rotation.z = 0;
          b.visible = true;
          u.state = 'perch';
        }
      }
      // 前 3 只：待机小动作（转头 ±0.5 / 0.35 概率啄食），全部用 tween，无 setInterval
      const i3 = birds.indexOf(b);
      if (i3 > -1 && i3 < 3 && u.state === 'perch' && u.head) {
        u.turnT -= dt;
        u.peckT -= dt;
        if (u.turnT <= 0) {
          u.turnT = 2 + Math.random() * 3;
          const dir = Math.random() > 0.5 ? 1 : -1;
          tween(0.15, (t) => { u.head.rotation.y = dir * 0.5 * t; })
            .then(() => tween(0.15, (t) => { u.head.rotation.y = dir * 0.5 * (1 - t); }));
        }
        if (u.peckT <= 0) {
          u.peckT = 3 + Math.random() * 5;
          if (Math.random() < 0.35) { // 35% 概率啄食：0.18s 下探 0.06 回位
            tween(0.18, (t) => { u.head.position.y = 0.16 - 0.06 * Math.sin(t * Math.PI); });
          }
        }
      }
    }
  }

  /* ---------- WebAudio 程序生成音效（零素材文件） ---------- */
  let audioCtx = null;
  let sfxMaster = null;   // 音效总增益（音量/静音控制）
  let sfxVol = 0.8;
  let muted = false;
  function ac() { if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)(); return audioCtx; }
  // 音效统一走 master：支持音量调节与一键静音
  function sfxOut() {
    const ctx = ac();
    if (!sfxMaster) {
      sfxMaster = ctx.createGain();
      sfxMaster.gain.value = muted ? 0 : sfxVol;
      sfxMaster.connect(ctx.destination);
    }
    return sfxMaster;
  }
  function applyVolumes() {
    if (sfxMaster) sfxMaster.gain.value = muted ? 0 : sfxVol;
    if (ambient && ambient.gm) ambient.gm.gain.value = muted ? 0 : ambVolume;
  }
  function setMuted(v) { muted = !!v; applyVolumes(); }
  function setSfxVolume(v) { sfxVol = Math.max(0, Math.min(1, v)); applyVolumes(); }
  function pauseAudio(hidden) {
    try {
      const ctx = ac();
      if (hidden) { if (ctx.state === 'running') ctx.suspend(); }
      else { if (ctx.state === 'suspended') ctx.resume(); }
    } catch (e) { /* 静默 */ }
  }
  function playShot() {
    try {
      const ctx = ac(), n = ctx.sampleRate * 0.14;
      const buf = ctx.createBuffer(1, n, ctx.sampleRate);
      const d = buf.getChannelData(0);
      for (let i = 0; i < n; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / n, 3);
      const src = ctx.createBufferSource(); src.buffer = buf;
      const f = ctx.createBiquadFilter(); f.type = 'lowpass'; f.frequency.value = 900;
      const g = ctx.createGain(); g.gain.value = 0.5;
      src.connect(f).connect(g).connect(sfxOut()); src.start();
    } catch (e) { /* 音频不可用则静默 */ }
  }
  // 命中音随分数分层：5 分加一声清亮琶音，0 分只有闷响
  function playHit(score) {
    try {
      const ctx = ac(), now = ctx.currentTime;
      const base = score === 5 ? 880 : score === 3 ? 620 : score === 2 ? 520 : score === 1 ? 440 : 220;
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.type = score === 0 ? 'triangle' : 'square';
      o.frequency.setValueAtTime(base, now);
      o.frequency.exponentialRampToValueAtTime(score === 0 ? 110 : base * 0.55, now + 0.12);
      g.gain.setValueAtTime(score === 0 ? 0.10 : 0.18, now);
      g.gain.exponentialRampToValueAtTime(0.01, now + 0.13);
      o.connect(g).connect(sfxOut()); o.start(now); o.stop(now + 0.14);
      if (score === 5) {
        [1320, 1760, 2200].forEach((f, i) => {
          const oo = ctx.createOscillator(), gg = ctx.createGain();
          oo.type = 'sine'; oo.frequency.value = f;
          const st = now + 0.05 + i * 0.06;
          gg.gain.setValueAtTime(0, st);
          gg.gain.linearRampToValueAtTime(0.10, st + 0.01);
          gg.gain.exponentialRampToValueAtTime(0.001, st + 0.16);
          oo.connect(gg).connect(sfxOut()); oo.start(st); oo.stop(st + 0.18);
        });
      }
    } catch (e) { /* 静默 */ }
  }
  // UI 点击音（层级更轻）
  function playClick() {
    try {
      const ctx = ac(), o = ctx.createOscillator(), g = ctx.createGain();
      o.type = 'square';
      o.frequency.setValueAtTime(760, ctx.currentTime);
      o.frequency.exponentialRampToValueAtTime(420, ctx.currentTime + 0.05);
      g.gain.setValueAtTime(0.05, ctx.currentTime);
      g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.06);
      o.connect(g).connect(sfxOut()); o.start(); o.stop(ctx.currentTime + 0.07);
    } catch (e) { /* 静默 */ }
  }
  // 弹壳落地：1200Hz 三角波 20ms / 0.05；60ms 节流（齐射多壳同时落地只响一次）
  function playBrassTick() {
    try {
      const now = performance.now();
      if (now - lastBrassAt < 60) return;
      lastBrassAt = now;
      const ctx = ac(), o = ctx.createOscillator(), g = ctx.createGain();
      o.type = 'triangle';
      o.frequency.setValueAtTime(1200, ctx.currentTime);
      g.gain.setValueAtTime(0.05, ctx.currentTime);
      g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.02);
      o.connect(g).connect(sfxOut()); o.start(); o.stop(ctx.currentTime + 0.022);
    } catch (e) { /* 静默 */ }
  }
  // 脱靶扬尘：120ms 低通 900Hz 噪声
  function playDirt() {
    try {
      const ctx = ac(), n = ctx.sampleRate * 0.12;
      const buf = ctx.createBuffer(1, n, ctx.sampleRate);
      const d = buf.getChannelData(0);
      for (let i = 0; i < n; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / n, 2);
      const src = ctx.createBufferSource(); src.buffer = buf;
      const f = ctx.createBiquadFilter(); f.type = 'lowpass'; f.frequency.value = 900;
      const g = ctx.createGain(); g.gain.value = 0.22;
      src.connect(f).connect(g).connect(sfxOut()); src.start();
    } catch (e) { /* 静默 */ }
  }
  function playScatter() {
    // 群鸟惊叫：一小串密集短促鸣叫
    try {
      for (let i = 0; i < 5; i++) setTimeout(() => chirp(0.14), i * 45);
    } catch (e) { /* 静默 */ }
  }

  /* ---------- 森林环境音：风声循环 + 随机鸟鸣，音量可调 ---------- */
  let ambient = null;      // { gm } 主增益
  let ambVolume = 0.5;
  let ambStarted = false;
  function ensureAmbient() {
    if (ambStarted) return;
    ambStarted = true;
    try {
      const ctx = ac();
      if (ctx.state === 'suspended') ctx.resume();
      const gm = ctx.createGain();        // 总音量（用户可调）
      gm.gain.value = muted ? 0 : ambVolume;
      gm.connect(ctx.destination);

      // 风声：棕噪声循环 → 低通滤波 → 缓慢 LFO 呼吸感
      const n = ctx.sampleRate * 3;
      const buf = ctx.createBuffer(1, n, ctx.sampleRate);
      const d = buf.getChannelData(0);
      let last = 0;
      for (let i = 0; i < n; i++) {
        last = (last + (Math.random() * 2 - 1) * 0.02) * 0.996;
        d[i] = last * 3.2;
      }
      const src = ctx.createBufferSource();
      src.buffer = buf; src.loop = true;
      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass'; lp.frequency.value = 420;
      const wg = ctx.createGain(); wg.gain.value = 0.5;
      const lfo = ctx.createOscillator(); lfo.frequency.value = 0.13;
      const lfoG = ctx.createGain(); lfoG.gain.value = 0.3;
      lfo.connect(lfoG).connect(wg.gain);
      src.connect(lp).connect(wg).connect(gm);
      src.start(); lfo.start();

      ambient = { gm, ctx };
      scheduleChirp();
    } catch (e) { /* 音频不可用则静默 */ }
  }
  function scheduleChirp() {
    setTimeout(() => {
      if (ambient) { chirp(); scheduleChirp(); }
    }, 900 + Math.random() * 2600);
  }
  function chirp(vol) {
    if (!ambient) return;
    const ctx = ambient.ctx;
    const t0 = ctx.currentTime;
    const notes = 2 + Math.floor(Math.random() * 3);
    for (let i = 0; i < notes; i++) {
      const st = t0 + i * (0.09 + Math.random() * 0.06);
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.type = 'sine';
      const f0 = 1600 + Math.random() * 1800;
      o.frequency.setValueAtTime(f0, st);
      o.frequency.exponentialRampToValueAtTime(f0 * (0.5 + Math.random()), st + 0.07);
      g.gain.setValueAtTime(0, st);
      g.gain.linearRampToValueAtTime(vol || 0.1, st + 0.015);
      g.gain.exponentialRampToValueAtTime(0.001, st + 0.09);
      o.connect(g).connect(ambient.gm);
      o.start(st); o.stop(st + 0.1);
    }
  }
  function setAmbientVolume(v) {
    ambVolume = Math.max(0, Math.min(1, v));
    if (ambient) ambient.gm.gain.value = ambVolume;
  }

  /* ---------- 对外接口 ---------- */
  function setSpeed(v) { speed = v; }
  function resetView() { Object.assign(orbit, { theta: Math.PI, phi: 1.3, radius: 5.5 }); }
  function clearHoles() { holes.forEach((h) => target.group.remove(h)); holes = []; }

  return { init, fire, fireBurst, skip, setSpeed, resetView, clearHoles, setAmbientVolume,
           setMuted, setSfxVolume, pauseAudio, playClick,
           setHqRes: (on) => { hqRes = !!on; resizePend && resizePend(); },
           setHqAA: (on) => { hqAA = !!on; recreateRenderer && recreateRenderer(); },
           setHqLight: (on) => { hqLight = !!on; applyShadowsFn && applyShadowsFn(); },
           setHqColor: (on) => { hqColor = !!on; if (renderer) renderer.domElement.style.filter = hqColor ? HQ_FILTER : ''; },
           setOnResult: (fn) => { onResult = fn; },
           setOnBurstResult: (fn) => { onBurstResult = fn; },
           getState: () => state, isBusy: () => state !== 'idle' };
})();
