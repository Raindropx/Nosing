/* ==========================================================================
   NSG · 音色参数块（16000Hz 单声道）
   参数块 = 一组测量参数的固化记录：身高、共振峰宽度、高阶共振峰位置（F4/F5/F6）、
   圆唇度、谱倾斜、气声、鼻腔耦合、16 阶倍频振幅、颤音、512 点曲线、1000 列网格。
   ========================================================================== */
(function nsgModule(root) {
  'use strict';
  // Keep a current initializer for an offline Blob Worker; no duplicate engine bundle.
  if (typeof document !== 'undefined') (root.NSG_WORKER_MODULES = root.NSG_WORKER_MODULES || {})['timbre'] = nsgModule;
  var NSG = root.NSG = root.NSG || {};

  NSG.SR = 16000;
  NSG.BW_BASE = [70, 92, 132, 190, 240, 300];

  NSG.defaultHarm = function () {
    // 16 阶倍频振幅（dB，相对 H1）——未滤波声带音的谐波结构。
    // 一条 −12dB/oct 的声门谱：每升一个倍频程掉 12dB，即 a_k ∝ k^−0.6。
    // 唇端辐射（+6dB/oct）由引擎在输出级补上，合起来是 −6dB/oct 的
    // 自然嗓音谱斜率；旧表到 H16 已掉 35.5dB 且按“每阶固定 dB”外推，
    // 低音区 1.3kHz 以上就空了，这是“像正弦波”的根源。
    var h = [];
    for (var k = 1; k <= 16; k++) h.push(Math.round(-12 * Math.log2(k) * 10) / 10);
    return h;
  };

  // 旧版默认表（−2.5dB/阶），用于识别并迁移历史参数块
  NSG.LEGACY_HARM = [0, -1.2, -3.0, -5.5, -8.0, -10.5, -13.0, -15.5,
    -18.0, -20.5, -23.0, -25.5, -28.0, -30.5, -33.0, -35.5];

  /* 历史参数块迁移：仍是旧默认表的，直接换成新默认表；
     手动改过的表保守地整体上抬，避免老工程听起来发闷。
     迁移只做一次——完成后打上 harmV = 2，否则每读一次就再抬 6dB/oct，
     自定义表（含预置歌手的斜率）会被反复抬高。 */
  NSG.migrateTimbre = function (t) {
    if (t && typeof t === 'object') delete t.sig;   // 旧版文件里的签名字段，已废弃
    if (!t || !Array.isArray(t.harm) || t.harm.length !== 16) return t;
    if (t.harmV === 2) return t;
    var same = true, L = NSG.LEGACY_HARM;
    for (var i = 0; i < 16; i++) if (Math.abs(t.harm[i] - L[i]) > 0.05) { same = false; break; }
    if (same) t.harm = NSG.defaultHarm();
    else {
      /* 已经是新版默认表（−12dB/oct）的，只补版本号，不能再抬一次 */
      var D = NSG.defaultHarm(), isNew = true;
      for (var m = 0; m < 16; m++) if (Math.abs(t.harm[m] - D[m]) > 0.15) { isNew = false; break; }
      if (!isNew) {
        for (var j = 0; j < 16; j++) t.harm[j] = Math.round((t.harm[j] + 6 * Math.log2(j + 1)) * 10) / 10;
      }
    }
    t.harmV = 2;
    return t;
  };

  NSG.defaultTimbre = function () {
    return {
      name: '基准音色',
      height: 160,                 // 身高滑块默认 160cm
      gen: 64,                     // GEN：0 偏女声，64 原音色，127 偏男声；不改基频
      fScale: 1.0,                 // 声道缩放：与身高解耦的第二个长度旋钮
      warp: 0.0,                   // 离散度：高阶共振峰相对 F1 多做/少做一份偏移
      jitter: 0.0,                 // 微扰：逐帧基频抖动（0.01 = 1%）
      glottal: 0.0,                // 声门共振峰（胸腔共鸣）0…1 → 峰值提升 0…10dB
      bwScale: 1.0,                // 共振峰宽度整体倍率
      higher: [3300, 4200, 5200],  // 高阶共振峰 F4/F5/F6 位置
      hiShift: 1.0,                // 高阶共振峰整体偏移
      lip: 0.0,                    // 额外圆唇度（叠加在元音自带圆唇上）
      harm: NSG.defaultHarm(),
      tiltDb: 0,                   // 声带音谱倾斜 dB/oct
      breath: 0.02,                // 气声
      nasal: 0.08,                 // 鼻腔耦合
      articMorph: 0.5,             // 口型连续变化（CHIMERA 启发）
      vib: { rate: 5.2, depth: 0.18, delay: 0.28 },
      harmV: 2,                    // 倍频振幅表版本：2 = 已按 −12dB/oct 重标，不再迁移
      curve: null,
      grid: null,
      src: '内置测量'
    };
  };

  /* ==========================================================================
     预置歌手（内置音色块）
     每个歌手就是一组合成的参数块：身高定声道长度 → 前三个共振峰的整体位置；
     谱斜率与谱倾斜定亮暗；气声与鼻腔耦合定质地；颤音定"人味"。
     预置只读，不写入 localStorage，也不可覆盖；改动任一滑杆即标记为「已修改」。
     ========================================================================== */

  /* 按 dB/oct 生成 16 阶倍频振幅：斜率 −12 即默认声门谱 */
  function harmSlope(slope) {
    var h = [];
    for (var k = 1; k <= 16; k++) h.push(Math.round(slope * Math.log2(k) * 10) / 10);
    return h;
  }

  // 可选的整体输出均衡：作用在最终人声（谐波、气声、辅音噪声一起），
  // 由提取时的合成-对比迭代得到，记录录音整体的长时频谱色彩（含话筒与房间）。
  // 48 点，50–8000Hz 对数频率轴；未设置时渲染路径与旧版逐字节相同。
  var LOG_50 = Math.log(50), INV_LOG_400 = 1 / Math.log(400), INV_LOG_160 = 1 / Math.log(160);
  var LOG_1000 = Math.log(1000), INV_LOG_18 = 1 / Math.log(18), INV_LOG_180 = 1 / Math.log(180);
  NSG.OUT_EQ = { n: 48, lo: 50, hi: 8000, min: -40, max: 24 };
  NSG.VOCAL_EQ = { n: 64, lo: 50, hi: 20000, min: -36, max: 18 };
  NSG.HF_COH = { n: 16, lo: 1000, hi: 18000 };
  NSG.NOISE_EQ = { n: 32, lo: 100, hi: 18000, min: -36, max: 18 };
  NSG.outEqHz = function (i) {
    var E = NSG.OUT_EQ;
    return E.lo * Math.pow(E.hi / E.lo, i / (E.n - 1));
  };
  NSG.vocalEqHz = function (i) {
    return 50 * Math.pow(400, i / 63);
  };
  NSG.hfCohHz = function (i) {
    return 1000 * Math.pow(18, i / 15);
  };
  NSG.hfCohAt = function (coh, hz) {
    if (!coh || !coh.length) return 1;
    var last = coh.length - 1;
    if (hz <= 1000) return coh[0];
    if (hz >= 18000) return coh[last];
    var x = (Math.log(hz) - LOG_1000) * INV_LOG_18 * last;
    var i = x | 0;
    if (i >= last) i = last - 1;
    return coh[i] + (coh[i + 1] - coh[i]) * (x - i);
  };
  NSG.noiseEqHz = function (i) {
    return 100 * Math.pow(180, i / 31);
  };
  NSG.noiseEqDbAt = function (eq, hz) {
    if (!eq || !eq.length) return 0;
    var last = eq.length - 1;
    if (hz <= 100) return eq[0];
    if (hz >= 18000) return eq[last];
    var x = (Math.log(hz) - LOG_100) * INV_LOG_180 * last;
    var i = x | 0;
    if (i >= last) i = last - 1;
    return eq[i] + (eq[i + 1] - eq[i]) * (x - i);
  };
  NSG.outEqDbAt = function (eq, hz) {
    var len = eq.length, last = len - 1;
    if (hz <= 50) return eq[0];
    var is64 = len === 64, hi = is64 ? 20000 : 8000;
    if (hz >= hi) return eq[last];
    var x = (Math.log(hz) - LOG_50) * (is64 ? INV_LOG_400 : INV_LOG_160) * last;
    var i = x | 0;
    if (i >= last) i = last - 1;
    return eq[i] + (eq[i + 1] - eq[i]) * (x - i);
  };

  /* 16kHz 柔和输出衰减曲线：仅在滚降起始频率之上平滑衰减，抑制童声等密集高阶共振峰刺耳峰 */
  function makeOutEqRolloff(rollStart, rollDbOct) {
    var eq = [];
    for (var i = 0; i < NSG.OUT_EQ.n; i++) {
      var hz = NSG.outEqHz(i), db = hz > rollStart ? rollDbOct * Math.log2(hz / rollStart) : 0;
      eq.push(Math.round(Math.max(NSG.OUT_EQ.min, Math.min(NSG.OUT_EQ.max, db)) * 100) / 100);
    }
    return eq;
  }

  /* 模式B（48kHz）宽带输出均衡：保留中低频音色，并在梨状窝与 4kHz 以上做平滑收敛，避免高频塑料嗡声 */
  function makeModeBOutEq(opts) {
    var pfHz = opts.pfHz || 4500, pfDb = opts.pfDb || 0;
    var rollStart = opts.rollStart || 4500, rollDbOct = opts.rollDbOct || -6.0;
    var baseEq = opts.baseEq || null, extraHiCutDb = opts.extraHiCutDb || 0;
    var anchor = baseEq ? Math.min(0, NSG.outEqDbAt(baseEq, 3500)) : 0;
    var eq = [];
    for (var i = 0; i < 64; i++) {
      var hz = 50 * Math.pow(400, i / 63), db;
      if (baseEq) {
        var old = NSG.outEqDbAt(baseEq, hz);
        if (hz <= 3500) {
          db = old;
        } else {
          var tail = anchor + rollDbOct * Math.log2(hz / 3500);
          db = old > 0 ? Math.min(old, tail) : Math.max(old, tail);
          if (hz > 5000 && extraHiCutDb !== 0) {
            var u = Math.min(1, Math.log2(hz / 5000) / Math.log2(20000 / 5000));
            db += extraHiCutDb * u;
          }
        }
      } else {
        db = 0;
        if (pfDb !== 0) {
          var dPf = Math.log2(hz / pfHz) / 0.25;
          db += pfDb * Math.exp(-dPf * dPf);
        }
        if (hz > rollStart) db += rollDbOct * Math.log2(hz / rollStart);
      }
      eq.push(Math.round(Math.max(-40, Math.min(24, db)) * 100) / 100);
    }
    return eq;
  }

  /* 32 点固定频率声源谱修正（100–7600Hz），用于塑形胸腔厚度与歌者共振峰 */
  function makeSourceEq(fn) {
    var eq = [];
    for (var i = 0; i < 32; i++) {
      var hz = 100 * Math.pow(76, i / 31);
      eq.push(Math.round(Math.max(-12, Math.min(12, fn(hz))) * 100) / 100);
    }
    return eq;
  }

  function gaussOct(hz, center, octWidth) {
    var d = Math.log2(hz / center) / octWidth;
    return Math.exp(-d * d);
  }

  var PRESET_DEF = [
    {
      id: 'base', name: '基准', height: 160,
      desc: '中性基准音色：均衡、自然，适合对照不同音色',
      consonantSoftness: 0.24,
      nasalLowpassHz: 1750,
      highVowelOpening: 0.45,
      articMorph: 0.65,
      modeBHigh: 0.28,
      fs: 1.04, warp: 0.02, jit: 0.0012,
      glot: 0.12,
      bw: 1.00, hi: [3450, 4350, 5250], hiS: 1.00, lip: 0.00,
      slope: -12.0, harmTailDb: -15, tilt: -1.2, pitchTilt: 0.25, refF0: 235,
      breath: 0.042, nasal: 0.05, vib: [5.2, 0.14, 0.28],
      range: [48, 72]
    },
    {
      id: 'm1', name: '男声1', height: 175,
      desc: '清亮浑厚实力男声：中气十足、低气声、高音通透有穿透力',
      consonantSoftness: 0.18,
      nasalLowpassHz: 2050,
      highVowelOpening: 0.52,
      articMorph: 0.62,
      modeBHigh: 0.34,
      fs: 0.99, warp: 0.02, jit: 0.001,
      glot: 0.44,
      bw: 0.98, hi: [3380, 4180, 5050], hiS: 1.00, lip: 0.00,
      fRatio: [1.00, 1.03, 1.02],
      bwRatio: [0.98, 0.94, 0.90],
      slope: -10.8, harmTailDb: -13.2, tilt: 1, pitchTilt: 0.35, refF0: 180,
      sourceEq: makeSourceEq(function (hz) {
        return 2.0 * gaussOct(hz, 200, 0.68)
          - 2.2 * gaussOct(hz, 490, 0.56)
          + 1.5 * gaussOct(hz, 1550, 0.58)
          + 3.1 * gaussOct(hz, 2950, 0.52)
          - (hz > 5200 ? 1.8 * Math.min(1, Math.log2(hz / 5200) / 0.55) : 0);
      }),
      breath: 0.01, nasal: 0.03, vib: [5.5, 0.16, 0.26],
      range: [48, 72]
    },
    {
      id: 'm2', name: '男声2',
      desc: '清亮男高音：声线明亮轻盈、头混平衡、带轻柔气声',
      timbre: { // NM02.nsgt
        height: 170,
        gen: 64,
        fScale: 0.9945,
        warp: -0.0063,
        jitter: 0.001,
        glottal: 0,
        bwScale: 0.9444,
        higher: [3603, 4090, 4950],
        hiShift: 0.95,
        lip: 0,
        harm: [
          0, -11.8, -17.6, -24, -27.5, -30.5, -33.4, -35.5, -37.1, -39.3,
          -40.7, -41.4, -42.8, -45.2, -47, -47.4
        ],
        tiltDb: 1.32,
        breath: 0.022,
        nasal: 0.04,
        articMorph: 0.62,
        vib: { rate: 5, depth: 0.42, delay: 0.1 },
        harmV: 2,
        curve: null,
        grid: null,
        src: "宽带解耦拟合 + 闭环重合成 v5",
        fidelity: 0.66,
        consonantSoftness: 0.05,
        highVowelOpening: 0,
        fRatio: [0.953, 0.95, 1.114],
        bwRatio: [1.22, 0.86, 0.98],
        refF0: 248.1,
        glottalTiltDbOct: -0.289,
        pitchTilt: 1.49,
        harmTailDb: -18.4,
        baseRd: 1.12,
        hfCoherence: [
          0.988, 0.988, 0.988, 0.985, 0.982, 0.981, 0.545, 0.296, 0.289, 0.287,
          0.287, 0.287, 0.287, 0.286, 0.285, 0.284
        ],
        noiseEq: [
          3.5, 3.5, 3.5, 3.5, 3.5, 3.5, 3.5, 3.5, 3.5, 3.5,
          3.5, 3.5, 3.5, 3.5, 3.5, 3.42, 1.97, 0.75, -0.07, -0.69,
          -1.59, -3.18, -5.43, -7.86, -9.94, -11.48, -12.63, -13.7, -14.83, -15.97,
          -16.98, -17.79
        ],
        formantGainDb: [0.26, -0.26, -0.26, 0.26],
        vowelSpace: [1, 0.942],
        sourceEq: [
          0.09, 0.18, 0.33, 0.55, 0.79, 0.99, 1.04, 0.9, 0.62, 0.34,
          0.14, 0.07, 0.07, 0.09, 0.12, 0.13, 0.11, 0.06, 0, -0.05,
          -0.07, -0.07, -0.05, 0, 0.06, 0.13, 0.18, 0.17, 0.13, 0.08,
          0.04, 0.02
        ],
        shimmer: 0.0171,
        modeBHigh: 0.448,
        outEq: [
          -4.01, -4.01, -4.01, -4.01, -4.01, -4.01, -4.01, -4.01, -4.01, -3.55,
          -1.04, 1.66, 2.47, 3.28, 3.21, 2.46, 1.9, 1.91, 1.81, 1.69,
          1.57, 1.45, 1.35, 1.26, 1.18, 1.13, 1.04, 0.83, 0.48, -0.18,
          -1.11, -2.34, -3.78, -5.29, -6.9, -9.25, -12.49, -9.26, -11.95, -15.56,
          -18.24, -21.47, -19.14, -12.44, -5.37, 2.63, 10.63, 4.06
        ],
        vocalEq: [
          -16.28, -16.28, -16.28, -16.28, -16.28, -16.28, -16.28, -16.28, -16.28, -16.23,
          -14.45, -10.25, -6.05, -3.96, -2.12, -0.41, -0.29, -0.96, -1.93, -2.08,
          -2.08, -2.14, -2.19, -2.23, -2.24, -2.23, -2.19, -2.14, -2.07, -2.03,
          -2.07, -2.23, -2.55, -3.15, -3.86, -4.67, -5.43, -6.08, -6.46, -6.77,
          -9.2, -12.19, -4.83, -2.89, -2.27, -0.41, 1.15, -0.07, -8.07, -16.07,
          -8.2, -3.21, -1.49, 0.97, 4.76, 4.63, 0.51, -2, -1.77, -5.05,
          -13.05, -21.05, -20.01, -12.01
        ],
        modeBOutEq: [
          -16.28, -16.28, -16.28, -16.28, -16.28, -16.28, -16.28, -16.28, -16.28, -16.23,
          -14.45, -10.25, -6.05, -3.96, -2.12, -0.41, -0.29, -0.96, -1.93, -2.08,
          -2.08, -2.14, -2.19, -2.23, -2.24, -2.23, -2.19, -2.14, -2.07, -2.03,
          -2.07, -2.23, -2.55, -3.15, -3.86, -4.67, -5.43, -6.08, -6.46, -6.77,
          -9.2, -12.19, -4.83, -2.89, -2.27, -0.41, 1.15, -0.07, -8.07, -16.07,
          -8.2, -3.21, -1.49, 0.97, 4.76, 4.63, 0.51, -2, -1.77, -5.05,
          -13.05, -21.05, -20.01, -12.01
        ],
        extraction: {
          version: 5,
          frames: 72,
          medianF0: 252.1,
          baselineDb: 7.24,
          fittedDb: 6.07,
          vowelClasses: 14,
          duration: 14.5,
          spectrumDb0: 6.54,
          spectrumDb: 1.23,
          noiseDb: -25.9,
          modeBDb0: 2.94,
          modeBDb: 0.93
        },
        range: [53, 74]
      }
    },
    {
      id: 'u1', name: '男声3',
      desc: '温暖年轻民谣男声：少年感松弛叙事、近麦木质质地、平实少颤',
      timbre: { // NM3.nsgt
        height: 170,
        gen: 64,
        fScale: 1.0535,
        warp: 0.01,
        jitter: 0.0011,
        glottal: 0.34,
        bwScale: 0.9856,
        higher: [3450, 4157, 4950],
        hiShift: 0.95,
        lip: 0,
        harm: [
          0, -11.8, -19.8, -24, -26.6, -30, -33.6, -36.2, -38.4, -40.4,
          -41.8, -42.9, -44.7, -46.2, -46.9, -47.6
        ],
        tiltDb: 1,
        breath: 0.027,
        nasal: 0.04,
        articMorph: 0.62,
        vib: { rate: 5.75, depth: 0.42, delay: 0.1 },
        harmV: 2,
        curve: null,
        grid: null,
        src: "宽带解耦拟合 + 闭环重合成 v5",
        fidelity: 0.64,
        consonantSoftness: 0.4,
        highVowelOpening: 0.56,
        fRatio: [0.948, 0.999, 1.056],
        bwRatio: [1.22, 0.86, 0.98],
        refF0: 206.2,
        glottalTiltDbOct: 0.06,
        pitchTilt: -0.05,
        harmTailDb: -16,
        baseRd: 1.089,
        hfCoherence: [
          0.988, 0.988, 0.988, 0.986, 0.983, 0.982, 0.537, 0.293, 0.284, 0.284,
          0.284, 0.283, 0.282, 0.282, 0.282, 0.282
        ],
        noiseEq: [
          3.5, 3.5, 3.5, 3.5, 3.5, 3.5, 3.5, 3.5, 3.5, 3.5,
          3.5, 3.5, 3.5, 3.5, 3.5, 3.74, 2.68, 1.57, 0.48, -0.68,
          -2.14, -4.05, -6.28, -8.49, -10.41, -12.03, -13.44, -14.73, -15.86, -16.77,
          -17.46, -17.95
        ],
        formantGainDb: [0, 0, 0, 0],
        vowelSpace: [1, 1],
        sourceEq: [
          -0.05, -0.06, -0.08, -0.11, -0.17, -0.24, -0.32, -0.35, -0.33, -0.27,
          -0.23, -0.23, -0.24, -0.23, -0.2, -0.12, -0.03, 0.05, 0.1, 0.11,
          0.1, 0.09, 0.09, 0.1, 0.12, 0.14, 0.15, 0.13, 0.09, 0.06,
          0.03, 0.01
        ],
        shimmer: 0.0201,
        modeBHigh: 0.38,
        outEq: [
          1.5, 1.61, 1.77, 1.94, 2.12, 2.33, 2.55, 2.8, 3.06, 3.41,
          4.03, 4.55, 4.28, 3.67, 3.4, 3.24, 3.06, 2.81, 2.53, 2.26,
          2, 1.75, 1.54, 1.38, 1.33, 1.41, 1.62, 1.81, 1.88, 1.56,
          0.82, -0.81, -2.74, -4.91, -7.24, -9.59, -13.3, -13.46, -16.25, -20.65,
          -25.49, -29.56, -33.85, -26.93, -18.93, -10.93, -2.93, 0.56
        ],
        vocalEq: [
          -2.09, -2.09, -2.09, -2.09, -2.09, -2.09, -2.09, -2.09, -2.09, -2.06,
          -1.15, 1.23, 0.27, 0.15, 0.58, 0.11, -0.48, -0.7, -0.74, -0.78,
          -0.87, -0.96, -1.04, -1.09, -1.13, -1.15, -1.11, -1.01, -0.85, -0.57,
          -0.23, 0.06, 0.21, 0.02, -0.44, -1.29, -2.16, -2.93, -3.51, -4.15,
          -5.88, -9, -2.1, 0.16, 0.43, -0.71, -8.48, -14.99, -9.67, -1.67,
          2.68, 2.32, -1.76, -9.76, -13.65, -9.63, -10.29, -12.09, -15.95, -17.76,
          -17.1, -12.49, -6.03, -1.99
        ],
        modeBOutEq: [
          -2.09, -2.09, -2.09, -2.09, -2.09, -2.09, -2.09, -2.09, -2.09, -2.06,
          -1.15, 1.23, 0.27, 0.15, 0.58, 0.11, -0.48, -0.7, -0.74, -0.78,
          -0.87, -0.96, -1.04, -1.09, -1.13, -1.15, -1.11, -1.01, -0.85, -0.57,
          -0.23, 0.06, 0.21, 0.02, -0.44, -1.29, -2.16, -2.93, -3.51, -4.15,
          -5.88, -9, -2.1, 0.16, 0.43, -0.71, -8.48, -14.99, -9.67, -1.67,
          2.68, 2.32, -1.76, -9.76, -13.65, -9.63, -10.29, -12.09, -15.95, -17.76,
          -17.1, -12.49, -6.03, -1.99
        ],
        extraction: {
          version: 5,
          frames: 72,
          medianF0: 207.5,
          baselineDb: 6.01,
          fittedDb: 6.1,
          vowelClasses: 11,
          duration: 34.92,
          spectrumDb0: 11.58,
          spectrumDb: 3.5,
          noiseDb: -21.2,
          modeBDb0: 3.89,
          modeBDb: 1.08
        },
        range: [48, 69]
      }
    },
    {
      id: 'f1', name: '女声1',
      desc: '自然清亮流行女声：开阔通透、近麦质感、柔润气口',
      timbre: { // NF01.nsgt
        height: 170,
        gen: 64,
        fScale: 1.35,
        warp: 0.13,
        jitter: 0.0012,
        glottal: 0.13,
        bwScale: 1.48,
        higher: [3167, 4408, 5042],
        hiShift: 1,
        lip: 0,
        harm: [
          0, -12, -19, -24, -27.9, -31, -33.7, -36, -38, -39.9,
          -41.5, -43, -44.4, -45.7, -46.9, -48
        ],
        tiltDb: 0.1,
        breath: 0.06,
        nasal: 0.04,
        articMorph: 0.51,
        vib: { rate: 5.4, depth: 0.14, delay: 0.28 },
        harmV: 2,
        curve: null,
        grid: null,
        src: "预置歌手",
        pitchTilt: 0.55,
        refF0: 315,
        consonantSoftness: 0.22,
        nasalLowpassHz: 2100,
        highVowelOpening: 0.44,
        modeBHigh: 0.36,
        harmTailDb: -14,
        range: [53, 79]
      }
    },
    {
      id: 'f2', name: '女声2',
      desc: '温柔气声抒情女声：温暖贴耳、气声柔滑、细腻弱混声',
      timbre: { // NF02.nsgt
        height: 165,
        gen: 64,
        fScale: 1.26,
        warp: 0.1,
        jitter: 0.0012,
        glottal: 0.09,
        bwScale: 1,
        higher: [3650, 4580, 5550],
        hiShift: 1,
        lip: 0,
        harm: [
          0, -12, -19, -24, -27.9, -31, -33.7, -36, -38, -39.9,
          -41.5, -43, -44.4, -45.7, -46.9, -48
        ],
        tiltDb: 0.1,
        breath: 0.042,
        nasal: 0.04,
        articMorph: 0.65,
        vib: { rate: 5.4, depth: 0.14, delay: 0.28 },
        harmV: 2,
        curve: null,
        grid: null,
        src: "预置歌手",
        pitchTilt: 0.55,
        refF0: 315,
        consonantSoftness: 0.22,
        nasalLowpassHz: 2100,
        highVowelOpening: 0.55,
        modeBHigh: 0.3,
        harmTailDb: -14,
        range: [53, 79]
      }
    },
    {
      id: 'f3', name: '女声3',
      desc: '醇厚磁性女中音：胸腔饱满温润、丝绒近麦质感、深情从容',
      timbre: { // NF03.nsgt
        height: 170,
        gen: 64,
        fScale: 1.35183,
        warp: 0.12619,
        jitter: 0.0012,
        glottal: 0.12,
        bwScale: 1.45,
        higher: [3167, 4408, 5042],
        hiShift: 1,
        lip: 0,
        harm: [
          0, -12, -19, -24, -27.9, -31, -33.7, -36, -38, -39.9,
          -41.5, -43, -44.4, -45.7, -46.9, -48
        ],
        tiltDb: 4,
        breath: 0.055,
        nasal: 0.04,
        consonantSoftness: 0.35,
        nasalLowpassHz: 1800,
        modeBHigh: 0.36,
        highVowelOpening: 0.45,
        articMorph: 0.5,
        vib: { rate: 5.2, depth: 0, delay: 0.28 },
        harmV: 2,
        curve: null,
        grid: null,
        src: "多帧拟合 + 合成对比 v3",
        sourceEq: [
          -0.89, -1.25, -1.81, -1.04, -0.04, 1.04, 1.84, 2.34, 2.34, 1.08,
          -0.19, -1.43, -1.8, -1.69, -0.43, 0.85, 1.62, 1.28, 1.15, 1.22,
          1.32, 0.89, 0.33, -0.1, -0.22, -0.05, 0.38, 0.67, 0.65, 0.34,
          0.11, 0
        ],
        outEq: [
          -2.06, -2.06, -2.14, -2.27, -2.34, -2.29, -2.19, -2.1, -1.93, -1.66,
          -1.22, -0.62, 0.09, 0.84, 1.59, 2.39, 2.81, 2.46, 1.75, 1.11,
          0.54, 0.67, 1.64, 2, 1.57, 2.01, 3.77, 4.02, 0.3, -4.27,
          -4.85, -2.22, -0.89, -2.67, -4.99, -4.09, -0.2, 2.32, 0.83, -1.81,
          -3.65, -7.11, -12.52, -27.26, -40, -40, -40, -40
        ],
        extraction: {
          version: 3,
          frames: 64,
          medianF0: 184.4,
          baselineDb: 9.41,
          fittedDb: 6.49,
          vowelClasses: 11,
          duration: 13.31,
          spectrumDb0: 26.02,
          spectrumDb: 7.21,
          noiseDb: -10.2
        },
        range: [50, 74]
      }
    },
    {
      id: 'b1', name: '男孩1', height: 145, gen: 72,
      desc: '爽朗清脆男童声：少年感十足、结实洪亮、直音少颤',
      consonantSoftness: 0.20,
      nasalLowpassHz: 1900,
      highVowelOpening: 0.56,
      articMorph: 0.56,
      modeBHigh: 0.26,
      fs: 1.16, warp: -0.04, jit: 0.002,
      glot: 0.34,
      bw: 1.00, hi: [3260, 3960, 4660], hiS: 1.00, lip: 0.00,
      fRatio: [1.06, 0.95, 0.96],
      bwRatio: [0.98, 0.98, 0.94],
      vowelSpace: [1.05, 0.96],
      slope: -11.4, harmTailDb: -14.8, tilt: -1, pitchTilt: 0.22, refF0: 265,
      sourceEq: makeSourceEq(function (hz) {
        return -1.6 * (hz < 200 ? 1 - Math.pow(Math.max(0, (hz - 100) / 100), 2) : 0)
          + 1.8 * gaussOct(hz, 360, 0.52)
          + 2.4 * gaussOct(hz, 2850, 0.52)
          - (hz > 4300 ? 2.6 * Math.min(1, Math.log2(hz / 4300) / 0.55) : 0);
      }),
      outEq: makeOutEqRolloff(3350, -9.5),
      modeBOutEq: makeModeBOutEq({ rollStart: 4600, rollDbOct: -6.0 }),
      breath: 0.02, nasal: 0.04, vib: [5.6, 0.06, 0.40],
      range: [58, 77]
    },
    {
      id: 'g1', name: '女孩1', height: 140, gen: 50,
      desc: '纯真甜美女童声：声线纤细稚嫩、清脆明亮、轻柔微颤',
      consonantSoftness: 0.26,
      nasalLowpassHz: 2200,
      highVowelOpening: 0.65,
      articMorph: 0.60,
      modeBHigh: 0.30,
      fs: 1.14, warp: 0.12, jit: 0.001,
      glot: 0.03,
      bw: 0.98, hi: [3320, 3980, 4580], hiS: 1.00, lip: 0.00,
      fRatio: [0.96, 1.02, 1.00],
      bwRatio: [0.98, 0.95, 0.96],
      vowelSpace: [1.02, 1.04],
      slope: -11.6, harmTailDb: -14.8, tilt: 1, pitchTilt: 0.48, refF0: 350,
      sourceEq: makeSourceEq(function (hz) {
        return -2.5 * (hz < 380 ? 1 - 0.45 * Math.pow(Math.max(0, (hz - 140) / 240), 2) : gaussOct(hz, 240, 0.55) * 0.55)
          + 1.9 * gaussOct(hz, 3350, 0.65)
          - (hz > 5500 ? 2.0 * Math.min(1, Math.log2(hz / 5500) / 0.48) : 0);
      }),
      outEq: makeOutEqRolloff(3350, -10.5),
      modeBOutEq: makeModeBOutEq({ rollStart: 5600, rollDbOct: -5.0 }),
      breath: 0.03, nasal: 0.03, vib: [5.9, 0.07, 0.36],
      range: [62, 81]
    },
    {
      id: 'a1', name: '外星人0', height: 158, gen: 48,
      desc: '奇异空灵外星声线：非人声道共振、中空泛音、微颤电子沙感',
      consonantSoftness: 0.12,
      nasalLowpassHz: 3100,
      highVowelOpening: 0.58,
      articMorph: 0.72,
      modeBHigh: 0.55,
      fs: 1.12, warp: 0.24, jit: 0.0065,
      glot: 0.36,
      bw: 0.75, hi: [3450, 4150, 4750], hiS: 1.00, lip: 0.04,
      fRatio: [0.85, 1.12, 1.08],
      bwRatio: [0.86, 0.78, 0.82],
      vowelSpace: [0.84, 1.18],
      harm: [0, -14.0, -7.0, -20.0, -11.5, -24.0, -15.5, -27.0, -19.0, -29.5, -21.5, -31.5, -24.0, -33.5, -26.5, -35.0],
      harmTailDb: -12.5, tilt: 0.6, pitchTilt: 0.35, refF0: 290,
      sourceEq: makeSourceEq(function (hz) {
        return 1.8 * gaussOct(hz, 380, 0.45)
          - 3.2 * gaussOct(hz, 720, 0.48)
          + 3.0 * gaussOct(hz, 2250, 0.42)
          + 2.2 * gaussOct(hz, 4200, 0.44)
          - (hz > 6000 ? 1.5 * Math.min(1, Math.log2(hz / 6000) / 0.45) : 0);
      }),
      breath: 0.048, nasal: 0.22, vib: [7.4, 0.26, 0.14],
      range: [55, 84]
    }
  ];

  /* 把定义表展开成完整的参数块（缺省字段沿用 defaultTimbre） */
  NSG.PRESETS = (function () {
    var out = [];
    for (var i = 0; i < PRESET_DEF.length; i++) {
      var d = PRESET_DEF[i];
      var t = NSG.defaultTimbre();
      // 固化已保存音色的完整参数，包含声源修正、输出均衡和曲线。
      if (d.timbre) {
        t = JSON.parse(JSON.stringify(d.timbre));
        t.name = d.name;
        t.preset = d.id;
        t.desc = d.desc;
        out.push(t);
        continue;
      }
      t.name = d.name;
      t.preset = d.id;
      t.desc = d.desc;
      t.src = '预置歌手';
      t.height = d.height;
      t.gen = d.gen !== undefined ? d.gen : 64;
      t.fScale = d.fs;
      t.warp = d.warp;
      t.jitter = d.jit;
      t.glottal = d.glot;
      t.range = d.range.slice();
      t.bwScale = d.bw;
      t.higher = d.hi.slice();
      t.hiShift = d.hiS;
      t.lip = d.lip;
      t.harm = d.harm ? d.harm.slice() : harmSlope(d.slope);
      t.tiltDb = d.tilt;
      t.breath = d.breath;
      if (d.pitchTilt !== undefined) t.pitchTilt = d.pitchTilt;
      if (d.refF0 !== undefined) t.refF0 = d.refF0;
      if (d.articMorph !== undefined) t.articMorph = d.articMorph;
      if (d.consonantSoftness !== undefined) t.consonantSoftness = d.consonantSoftness;
      if (d.nasalLowpassHz !== undefined) t.nasalLowpassHz = d.nasalLowpassHz;
      if (d.highVowelOpening !== undefined) t.highVowelOpening = d.highVowelOpening;
      if (d.modeBHigh !== undefined) t.modeBHigh = d.modeBHigh;
      if (d.harmTailDb !== undefined) t.harmTailDb = d.harmTailDb;
      if (d.fRatio !== undefined) t.fRatio = d.fRatio.slice();
      if (d.bwRatio !== undefined) t.bwRatio = d.bwRatio.slice();
      if (d.vowelSpace !== undefined) t.vowelSpace = d.vowelSpace.slice();
      if (d.sourceEq !== undefined) t.sourceEq = d.sourceEq.slice();
      if (d.outEq !== undefined) t.outEq = d.outEq.slice();
      if (d.modeBOutEq !== undefined) t.modeBOutEq = d.modeBOutEq.slice();
      t.nasal = d.nasal;
      t.vib = { rate: d.vib[0], depth: d.vib[1], delay: d.vib[2] };
      out.push(t);
    }
    return out;
  })();

  NSG.presetById = function (id) {
    if (!id) return null;
    for (var i = 0; i < NSG.PRESETS.length; i++) if (NSG.PRESETS[i].preset === id) return NSG.PRESETS[i];
    return null;
  };

  NSG.presetByName = function (name) {
    for (var i = 0; i < NSG.PRESETS.length; i++) if (NSG.PRESETS[i].name === name) return NSG.PRESETS[i];
    return null;
  };

  /* 取一份独立的副本：预置本身不可被就地改动 */
  NSG.presetTimbre = function (id) {
    var p = NSG.presetById(id);
    return p ? NSG.cloneTimbre(p) : NSG.defaultTimbre();
  };

  /* 身高 → 共振峰缩放：声道长 ≈ 身高/10，共振峰与声道长成反比 */
  NSG.heightScale = function (h) {
    h = Math.max(110, Math.min(210, h || 160));
    return 170 / h;
  };

  /* 圆唇 → 声道加长：唇部前突使有效声道变长，全部共振峰一起下移 */
  NSG.lipScale = function (r) {
    return 1 / (1 + Math.max(0, Math.min(0.5, r)));
  };
  /* 动态非对称圆唇比例：唇部前伸强力下拉 F2/F3，对下颌决定的 F1 影响较轻 */
  var LIP_AXIS_WEIGHT = [0.40, 1.00, 1.12, 0.90, 0.90, 0.90];
  NSG.lipScaleAt = function (r, idx) {
    var w = LIP_AXIS_WEIGHT[idx] !== undefined ? LIP_AXIS_WEIGHT[idx] : 1;
    return 1 / (1 + Math.max(-0.15, Math.min(0.55, r * w)));
  };

  // 对数共振峰位移，端点约 +4 / -4 半音；64 精确保持旧音色。
  NSG.genValue = function (t) {
    return typeof t.gen === 'number' && isFinite(t.gen) ? Math.max(0, Math.min(127, t.gen)) : 64;
  };
  NSG.genScale = function (t) {
    return Math.pow(2, (64 - NSG.genValue(t)) / 192);
  };

  /* 把参数块换算成实际使用的 6 组 [频率, 带宽] */
  /* 共振峰 = 音素表的基准值 × 长度缩放 × 形状修正
     长度缩放 sc = 身高缩放 × 圆唇加长 × 声道缩放（fScale）；
     形状修正 warp 只作用于高阶：F_i × (1 + warp·i/5)，i = 1…6。
     于是「长短」与「粗细」成了两根独立的轴——只缩长度会得到"小一号的同一个人"，
     真正让男女、童声听出区别的是两根轴一起用。 */
  NSG.formantsOf = function (phone, timbre, sampleRate) {
    var hs = NSG.heightScale(timbre.height);
    var lip = (phone.lip || 0) + (timbre.lip || 0);
    var sc = hs * NSG.lipScale(lip) * (timbre.fScale || 1) * NSG.genScale(timbre);
    var wp = (timbre.warp || 0);
    var bwS = timbre.bwScale || 1;
    var hi = timbre.higher || [3300, 4200, 5200];
    var hiS = (timbre.hiShift || 1);
    var fR = timbre.fRatio, bwR = timbre.bwRatio;
    var BB = NSG.BW_BASE;
    var pairs = [], f = [], b = [];
    for (var i = 0; i < 3; i++) {
      var baseHz = phone.f[i];
      if (timbre.vowelSpace && phone.t === 'V' && i < 2) {
        // Scale vowel contrasts around a neutral vowel, independently of tract length.
        var neutral = i === 0 ? 500 : 1500;
        baseHz = neutral + (baseHz - neutral) * timbre.vowelSpace[i];
      }
      var fi = baseHz * sc * (1 + wp * i / 5);
      if (fR && fR[i]) fi *= fR[i];
      var bi = BB[i] * bwS;
      if (bwR && bwR[i]) bi *= bwR[i];
      pairs.push([fi, bi]); f.push(fi); b.push(bi);
    }
    for (var k = 0; k < 3; k++) {
      var fk = hi[k] * sc * hiS * (1 + wp * (3 + k) / 5);
      if (fR && fR[3 + k]) fk *= fR[3 + k];
      var bk = BB[3 + k] * bwS;
      if (bwR && bwR[3 + k]) bk *= bwR[3 + k];
      pairs.push([fk, bk]); f.push(fk); b.push(bk);
    }
    var maxPoleHz = (typeof sampleRate === 'number' && sampleRate > 24000) ? Math.min(11500, sampleRate * 0.46) : 7500;
    for (var j = 0; j < 6; j++) {
      if (pairs[j][0] > maxPoleHz) pairs[j][0] = maxPoleHz - (5 - j) * 130;
      if (pairs[j][1] < 30) pairs[j][1] = 30;
      /* F3 及以上的带宽随频率增大（壁损耗与辐射损耗），Q 不应超过约 18。
         固定带宽下，童声/女声的 F3–F6 被推到 4–7kHz 后挤成一簇窄峰，
         级联增益叠在一起，3–8kHz 的能量反超 F1/F2，听感尖、刺。
         只设下限：男声与基准音色的 F3–F6 本来就不窄于此，基本不受影响。
         4.5kHz 以上辐射损耗随频率平方增长，下限再逐步放宽；16k 采样下贴近
         Nyquist 的窄极点还会把其下整段频带额外抬高数 dB。 */
      if (j >= 2) pairs[j][1] = Math.max(pairs[j][1],
        pairs[j][0] / 18 * (1 + Math.max(0, pairs[j][0] - 4500) / 2000));
    }
    Object.defineProperty(pairs, '_lip', { value: lip, enumerable: false, configurable: true });
    return { pairs: pairs, f: f, b: b, nz: phone.nz || 0, na: phone.na, lip: lip };
  };

  /* ---------------- 声门共振峰（胸腔共鸣） ----------------
     与元音无关的一个固定低共振峰。真实嗓音在 250–400Hz 都有一条不随元音移动的
     谐振，它才是"这是同一个人"的底色；这里用独立的声门共振参数控制。
     频率与带宽都随声道缩放一起变（大人 ~280Hz / 90Hz，童声 ~380Hz / 115Hz），
     实现为对谐波幅度的峰值提升（dB），与谱倾斜同一套口径，不做时域滤波。 */
  NSG.glottalOf = function (timbre) {
    var amt = timbre.glottal || 0;
    if (!(amt > 0.001)) return null;
    var sc = NSG.heightScale(timbre.height) * NSG.lipScale(timbre.lip || 0) * (timbre.fScale || 1) * NSG.genScale(timbre);
    return { f: 300 * sc, bw: 90 * sc, db: 10 * Math.min(1, amt) };
  };

  /* RBJ 峰值滤波（peaking EQ）在 hz 处的增益，dB */
  var glCacheF = -1, glCacheBw = -1, glCacheDb = -1, glCacheSr = -1;
  var glB0 = 1, glB1 = 0, glB2 = 0, glA0 = 1, glA1 = 0, glA2 = 0;
  var INV_LOG_76 = 1 / Math.log(76), LOG_100 = Math.log(100);
  NSG.glottalDbAt = function (g, hz, sampleRate) {
    if (!g) return 0;
    var sr = sampleRate || NSG.SR;
    if (g.f !== glCacheF || g.bw !== glCacheBw || g.db !== glCacheDb || sr !== glCacheSr) {
      var A = Math.pow(10, g.db / 40), w0 = 2 * Math.PI * g.f / sr;
      var Q = Math.max(0.3, g.f / g.bw);
      var alpha = Math.sin(w0) / (2 * Q), c0 = -2 * Math.cos(w0);
      glB0 = 1 + alpha * A; glB1 = c0; glB2 = 1 - alpha * A;
      glA0 = 1 + alpha / A; glA1 = c0; glA2 = 1 - alpha / A;
      glCacheF = g.f; glCacheBw = g.bw; glCacheDb = g.db; glCacheSr = sr;
    }
    var w = 2 * Math.PI * hz / sr;
    var c1 = Math.cos(w), s1 = Math.sin(w);
    var c2 = c1 * c1 - s1 * s1, s2 = 2 * c1 * s1;
    var nR = glB0 + glB1 * c1 + glB2 * c2, nI = -(glB1 * s1 + glB2 * s2);
    var dR = glA0 + glA1 * c1 + glA2 * c2, dI = -(glA1 * s1 + glA2 * s2);
    var ratioSq = (nR * nR + nI * nI) / (dR * dR + dI * dI);
    return ratioSq <= 1e-18 ? -180 : 10 * Math.log10(ratioSq);
  };

  NSG.cloneTimbre = function (t) { return JSON.parse(JSON.stringify(t)); };

  // 可选的说话人频谱残差：固定 Hz 轴，避免换音高时把声道特征一起搬走。
  // 与胸腔峰统一送入声源及功率估计；旧音色未设置时完全沿用原路径。
  // out（输出均衡）只进功率估计：渲染时它作用在最终输出上，不能再叠到谐波里。
  NSG.sourceFilterOf = function (t) {
    var gl = NSG.glottalOf(t);
    if (!t.sourceEq && !t.outEq && t.harmTailDb === undefined) return gl;
    return { gl: gl, eq: t.sourceEq || null, out: t.outEq || null, tailDb: t.harmTailDb };
  };
  NSG.sourceDbAt = function (g, hz, sampleRate) {
    if (!g) return 0;
    if (!('gl' in g)) return NSG.glottalDbAt(g, hz, sampleRate);
    var base = g.gl ? NSG.glottalDbAt(g.gl, hz, sampleRate) : 0;
    var eq = g.eq;
    if (!eq) return base;
    var last = eq.length - 1;
    var x = hz <= 100 ? 0 : (Math.log(hz) - LOG_100) * INV_LOG_76 * last;
    if (x >= last) return base + eq[last];
    var i = x | 0;
    if (i >= last) i = last - 1;
    return base + eq[i] + (eq[i + 1] - eq[i]) * (x - i);
  };

  // Separate 50 Hz–20 kHz curves for mode B. The reference F01 recording itself
  // has almost no >6 kHz energy: this is a NEW wideband timbre design, not a
  // recovery of missing recording detail. Preserve the original curve through
  // 3.5 kHz and continue its colour with a restrained -6 dB/oct upper tail.
  // Match the complete original curve, never a user-controlled preset/name tag;
  // edited/extracted custom EQs keep their intended response unless a separate
  // modeBOutEq is explicitly supplied. Neither the preset nor project is edited.
  var modeBEqProfiles = null;
  NSG.modeBOutputEqOf = function (t) {
    if (Array.isArray(t.modeBOutEq) && t.modeBOutEq.length === 64) return t.modeBOutEq;
    if (!Array.isArray(t.outEq)) return null;
    if (!modeBEqProfiles) {
      modeBEqProfiles = Object.create(null);
      ['f1', 'f2'].forEach(function (id) {
        var preset = NSG.presetTimbre(id);
        var original = preset && preset.outEq;
        if (!Array.isArray(original)) return;
        var anchor = Math.min(0, NSG.outEqDbAt(original, 3500)), curve = [];
        for (var i = 0; i < 64; i++) {
          var hz = 50 * Math.pow(400, i / 63), old = NSG.outEqDbAt(original, hz);
          var tail = anchor - 6 * Math.log2(hz / 3500);
          curve.push(hz <= 3500 ? old : (old > 0 ? Math.min(old, tail) : Math.max(old, tail)));
        }
        modeBEqProfiles[original.join(',')] = curve;
      });
    }
    return modeBEqProfiles[t.outEq.join(',')] || null;
  };

  // Soft and strong endpoints: residual power at 5, 7 and 10 kHz, then
  // amplitude modulation depth of the upper-band residual per glottal cycle.
  NSG.defaultEffortProfile = [0.68, 0.86, 0.96, 0.14, 0.10, 0.23, 0.45, 0.68];
  NSG.validEffortProfile = function (p) {
    return Array.isArray(p) && p.length === 8 && p.every(function (v) { return Number.isFinite(v) && v >= 0 && v <= 1; });
  };
  NSG.validateBlock = function (t) {
    if (t && t.effortProfile !== undefined && !NSG.validEffortProfile(t.effortProfile)) return '轻重音色参数需要 8 个 0–1 的有限数值';
    if (!t || typeof t !== 'object' || Array.isArray(t)) return '参数块格式错误';
    if (!(t.height >= 110 && t.height <= 210)) return '身高越界（110–210）';
    if (t.gen !== undefined && (typeof t.gen !== 'number' || !isFinite(t.gen) || t.gen < 0 || t.gen > 127)) return 'GEN 越界（0–127）';
    if (t.consonantSoftness !== undefined && (typeof t.consonantSoftness !== 'number' || !isFinite(t.consonantSoftness) || t.consonantSoftness < 0 || t.consonantSoftness > 1))
      return '辅音高频柔化越界（0–1）';
    if (t.nasalLowpassHz !== undefined && (typeof t.nasalLowpassHz !== 'number' || !isFinite(t.nasalLowpassHz) ||
      (t.nasalLowpassHz !== 0 && (t.nasalLowpassHz < 100 || t.nasalLowpassHz > 7500))))
      return '鼻腔支路低通频率越界（0 或 100–7500Hz）';
    if (!Array.isArray(t.harm) || t.harm.length !== 16 ||
      !t.harm.every(function (v) { return typeof v === 'number' && isFinite(v); })) return '倍频振幅表长度必须为 16';
    if (!Array.isArray(t.higher) || t.higher.length !== 3 ||
      !t.higher.every(function (v) { return typeof v === 'number' && isFinite(v) && v > 0; })) return '高阶共振峰必须为 3 个位置';
    if (t.sourceEq !== undefined && (!Array.isArray(t.sourceEq) || t.sourceEq.length !== 32 ||
      !t.sourceEq.every(function (v) { return typeof v === 'number' && isFinite(v) && Math.abs(v) <= 12; })))
      return '声源频谱修正必须为 32 个有限值（±12dB）';
    if (t.outEq !== undefined && (!Array.isArray(t.outEq) || t.outEq.length !== NSG.OUT_EQ.n ||
      !t.outEq.every(function (v) { return typeof v === 'number' && isFinite(v) && v >= NSG.OUT_EQ.min && v <= NSG.OUT_EQ.max; })))
      return '输出均衡必须为 48 个有限值（−40…+24dB）';
    if (t.modeBOutEq !== undefined && (!Array.isArray(t.modeBOutEq) || t.modeBOutEq.length !== 64 ||
      !t.modeBOutEq.every(function (v) { return typeof v === 'number' && isFinite(v) && v >= -40 && v <= 24; })))
      return '模式B输出均衡必须为 64 个有限值（−40…+24dB，50–20000Hz）';
    if (t.modeBHigh !== undefined && (typeof t.modeBHigh !== 'number' || !isFinite(t.modeBHigh) || t.modeBHigh < 0 || t.modeBHigh > 1))
      return '模式B有声高频必须为 0–1 的有限数值';
    if (t.highVowelOpening !== undefined && (!Number.isFinite(t.highVowelOpening) || t.highVowelOpening < 0 || t.highVowelOpening > 1))
      return 'HiFi 高音元音开口度必须为 0–1 的有限数值';
    if (t.articMorph !== undefined && (!Number.isFinite(t.articMorph) || t.articMorph < 0 || t.articMorph > 1))
      return '口型连续变化程度必须为 0–1 的有限数值';
    if (t.fScale !== undefined && (typeof t.fScale !== 'number' || !isFinite(t.fScale) || t.fScale < 0.68 || t.fScale > 1.50))
      return '声道缩放越界（0.68–1.50）';
    if (t.warp !== undefined && (typeof t.warp !== 'number' || !isFinite(t.warp) || t.warp < -0.32 || t.warp > 0.32))
      return '共振峰离散度越界（−0.32…+0.32）';
    if (t.breath !== undefined && (typeof t.breath !== 'number' || !isFinite(t.breath) || t.breath < 0 || t.breath > 0.35))
      return '气声越界（0–0.35）';
    if (t.fRatio !== undefined && (!Array.isArray(t.fRatio) || (t.fRatio.length !== 3 && t.fRatio.length !== 6) ||
      !t.fRatio.every(function (v) { return typeof v === 'number' && isFinite(v) && v >= 0.72 && v <= 1.40; })))
      return '共振峰独立比例必须为 3 或 6 个有限值（0.72–1.40）';
    if (t.bwRatio !== undefined && (!Array.isArray(t.bwRatio) || (t.bwRatio.length !== 3 && t.bwRatio.length !== 6) ||
      !t.bwRatio.every(function (v) { return typeof v === 'number' && isFinite(v) && v >= 0.45 && v <= 2.20; })))
      return '共振峰带宽比例必须为 3 或 6 个有限值（0.45–2.20）';
    if (t.vowelSpace !== undefined && (!Array.isArray(t.vowelSpace) || t.vowelSpace.length !== 2 ||
      !t.vowelSpace.every(function (v) { return Number.isFinite(v) && v >= 0.60 && v <= 1.25; })))
      return '元音 F1/F2 分布倍率越界（0.60–1.25）';
    if (t.harmTailDb !== undefined && (!Number.isFinite(t.harmTailDb) || t.harmTailDb < -30 || t.harmTailDb > 0))
      return '高阶倍频续接斜率越界（−30…0 dB/oct）';
    if (t.pitchTilt !== undefined && (typeof t.pitchTilt !== 'number' || !isFinite(t.pitchTilt) || Math.abs(t.pitchTilt) > 12))
      return '音高谱斜率耦合越界（−12…+12 dB/oct²）';
    if (t.refF0 !== undefined && (typeof t.refF0 !== 'number' || !isFinite(t.refF0) || t.refF0 < 40 || t.refF0 > 900))
      return '参考基频越界（40–900Hz）';
    if (t.fidelity !== undefined && (typeof t.fidelity !== 'number' || !isFinite(t.fidelity) || t.fidelity < 0 || t.fidelity > 1))
      return '音色还原权重越界（0–1）';
    if (t.baseRd !== undefined && (typeof t.baseRd !== 'number' || !isFinite(t.baseRd) || t.baseRd < 0.45 || t.baseRd > 2.40))
      return '基准声门开商 Rd 越界（0.45–2.40）';
    if (t.glottalTiltDbOct !== undefined && (typeof t.glottalTiltDbOct !== 'number' || !isFinite(t.glottalTiltDbOct) || t.glottalTiltDbOct < -18 || t.glottalTiltDbOct > 12))
      return '声门频率谱斜率越界（−18…+12 dB/oct）';
    if (t.formantGainDb !== undefined && (!Array.isArray(t.formantGainDb) || t.formantGainDb.length !== 4 ||
      !t.formantGainDb.every(function (v) { return typeof v === 'number' && isFinite(v) && v >= -9 && v <= 9; })))
      return '动态共振峰增益修正必须为 4 个有限值（−9…+9dB）';
    if (t.vocalEq !== undefined && (!Array.isArray(t.vocalEq) || t.vocalEq.length !== 64 ||
      !t.vocalEq.every(function (v) { return typeof v === 'number' && isFinite(v) && v >= -36 && v <= 18; })))
      return '浊音声道残差均衡必须为 64 个有限值（−36…+18dB，50–20000Hz）';
    if (t.hfCoherence !== undefined && (!Array.isArray(t.hfCoherence) || t.hfCoherence.length !== 16 ||
      !t.hfCoherence.every(function (v) { return typeof v === 'number' && isFinite(v) && v >= 0 && v <= 1; })))
      return '高频谐波相干度必须为 16 个有限值（0–1，1000–18000Hz）';
    if (t.noiseEq !== undefined && (!Array.isArray(t.noiseEq) || t.noiseEq.length !== 32 ||
      !t.noiseEq.every(function (v) { return typeof v === 'number' && isFinite(v) && v >= -36 && v <= 18; })))
      return '气声频谱包络必须为 32 个有限值（−36…+18dB，100–18000Hz）';
    if (t.shimmer !== undefined && (typeof t.shimmer !== 'number' || !isFinite(t.shimmer) || t.shimmer < 0 || t.shimmer > 0.15))
      return '振幅微扰越界（0–0.15）';
    return null;
  };

  function normalizeImportedBlock(raw, fallbackName) {
    var err = NSG.validateBlock(raw);
    if (err) throw new Error(err);
    var base = NSG.defaultTimbre();
    var t = NSG.migrateTimbre(NSG.cloneTimbre(raw));
    delete t.format;
    delete t.preset;
    var numDefaults = ['gen', 'fScale', 'warp', 'jitter', 'glottal', 'bwScale', 'hiShift', 'lip', 'tiltDb', 'breath', 'nasal', 'articMorph'];
    for (var i = 0; i < numDefaults.length; i++) {
      var k = numDefaults[i];
      if (typeof t[k] !== 'number' || !isFinite(t[k])) t[k] = base[k];
    }
    if (!t.vib || typeof t.vib !== 'object') {
      t.vib = base.vib;
    } else {
      t.vib = {
        rate: typeof t.vib.rate === 'number' && isFinite(t.vib.rate) ? t.vib.rate : base.vib.rate,
        depth: typeof t.vib.depth === 'number' && isFinite(t.vib.depth) ? t.vib.depth : base.vib.depth,
        delay: typeof t.vib.delay === 'number' && isFinite(t.vib.delay) ? t.vib.delay : base.vib.delay
      };
    }
    var nm = typeof t.name === 'string' ? t.name.trim() : '';
    t.name = nm || (typeof fallbackName === 'string' ? fallbackName.trim() : '') || base.name;
    return t;
  }

  NSG.blockToText = function (t) {
    var c = NSG.cloneTimbre(t);
    delete c.preset;
    c.format = 'NSG-TIMBRE';
    c.saved = new Date().toISOString().slice(0, 19).replace('T', ' ');
    return JSON.stringify(c, null, 1);
  };

  NSG.textToBlock = function (txt, fallbackName) {
    var parsed;
    try { parsed = JSON.parse(String(txt || '').replace(/^\uFEFF/, '')); }
    catch (e) { throw new Error('参数块格式错误'); }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.format === 'NSG-TIMBRE' && parsed.timbre && typeof parsed.timbre === 'object') {
      parsed = parsed.timbre;
    }
    return normalizeImportedBlock(parsed, fallbackName);
  };

  NSG.textToBlocks = function (txt, fallbackName) {
    var parsed;
    try { parsed = JSON.parse(String(txt || '').replace(/^\uFEFF/, '')); }
    catch (e) { throw new Error('参数块格式错误'); }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed[NSG.STORE_KEY] === 'string') {
      try { parsed = JSON.parse(parsed[NSG.STORE_KEY]); }
      catch (e) { throw new Error('参数块格式错误'); }
    }
    if (Array.isArray(parsed)) {
      if (!parsed.length) throw new Error('文件中没有可导入的音色块');
      return parsed.map(function (item, idx) {
        return normalizeImportedBlock(item, fallbackName ? (parsed.length > 1 ? fallbackName + ' ' + (idx + 1) : fallbackName) : '');
      });
    }
    if (parsed && typeof parsed === 'object') {
      if (Array.isArray(parsed.timbres)) {
        if (!parsed.timbres.length) throw new Error('文件中没有可导入的音色块');
        return parsed.timbres.map(function (item, idx) {
          return normalizeImportedBlock(item, fallbackName ? (parsed.timbres.length > 1 ? fallbackName + ' ' + (idx + 1) : fallbackName) : '');
        });
      }
      if (parsed.format === 'NSG-SCORE') {
        var candidates = [];
        if (parsed.timbre && typeof parsed.timbre === 'object') candidates.push(parsed.timbre);
        var tracks = parsed.score && Array.isArray(parsed.score.tracks) ? parsed.score.tracks : [];
        for (var i = 0; i < tracks.length; i++) {
          if (tracks[i] && tracks[i].timbre && typeof tracks[i].timbre === 'object') candidates.push(tracks[i].timbre);
        }
        if (!candidates.length) throw new Error('文件中没有可导入的音色块');
        var seen = Object.create(null);
        var out = [];
        for (var j = 0; j < candidates.length; j++) {
          var b = normalizeImportedBlock(candidates[j], fallbackName);
          var sig = JSON.stringify(b);
          if (!seen[sig]) { seen[sig] = true; out.push(b); }
        }
        return out;
      }
      if (parsed.timbre && typeof parsed.timbre === 'object' && !Array.isArray(parsed.timbre) && parsed.height === undefined) {
        return [normalizeImportedBlock(parsed.timbre, fallbackName)];
      }
    }
    return [normalizeImportedBlock(parsed, fallbackName)];
  };

  NSG.MAX_TIMBRE_IMPORT_BYTES = 20 * 1024 * 1024;

  function hashBytes128(bytes) {
    var h0 = 0x9e3779b9 | 0;
    var h1 = 0x85ebca6b | 0;
    var h2 = 0xc2b2ae35 | 0;
    var h3 = 0x27d4eb2f | 0;
    var len = bytes.length;
    var i = 0;
    var len4 = len & ~3;
    for (; i < len4; i += 4) {
      var w = (bytes[i] | (bytes[i + 1] << 8) | (bytes[i + 2] << 16) | (bytes[i + 3] << 24)) | 0;
      h0 = Math.imul((h0 ^ w), 0x85ebca6b);
      h0 = (h0 << 13) | (h0 >>> 19);
      h1 = Math.imul((h1 + w + h0) | 0, 0xc2b2ae35);
      h1 = (h1 << 15) | (h1 >>> 17);
      h2 = Math.imul((h2 ^ (w + h1)) | 0, 0x27d4eb2f);
      h2 = (h2 << 11) | (h2 >>> 21);
      h3 = (h3 + Math.imul(h2 ^ w, 0x165667b1)) | 0;
    }
    if (i < len) {
      var tail = 0;
      for (var shift = 0; i < len; i++, shift += 8) tail |= bytes[i] << shift;
      h0 = Math.imul(h0 ^ tail, 0x85ebca6b);
      h1 = Math.imul((h1 + tail) | 0, 0xc2b2ae35);
      h2 = Math.imul(h2 ^ (tail + h0), 0x27d4eb2f);
      h3 = Math.imul((h3 + tail + h1) | 0, 0x165667b1);
    }
    h0 = (h0 ^ len) | 0;
    h1 = (h1 + len) | 0;
    h2 = (h2 ^ Math.imul(len, 0x9e3779b1)) | 0;
    h3 = (h3 + (len >>> 0)) | 0;
    for (var r = 0; r < 4; r++) {
      h0 = Math.imul(h0 ^ (h0 >>> 16), 0x85ebca6b);
      h1 = Math.imul((h1 ^ h0) ^ ((h1 ^ h0) >>> 13), 0xc2b2ae35);
      h2 = Math.imul((h2 ^ h1) ^ ((h2 ^ h1) >>> 16), 0x27d4eb2f);
      h3 = Math.imul((h3 ^ h2) ^ ((h3 ^ h2) >>> 15), 0x165667b1);
      h0 = (h0 ^ h3) | 0;
    }
    return [h0 >>> 0, h1 >>> 0, h2 >>> 0, h3 >>> 0];
  }

  function makeSeedRng(s) {
    var a = s[0] >>> 0, b = s[1] >>> 0, c = s[2] >>> 0, d = s[3] >>> 0;
    function next() {
      a >>>= 0; b >>>= 0; c >>>= 0; d >>>= 0;
      var t = (a + b) | 0;
      a = b ^ (b >>> 9);
      b = (c + (c << 3)) | 0;
      c = (c << 21) | (c >>> 11);
      d = (d + 1) | 0;
      t = (t + d) | 0;
      c = (c + t) | 0;
      return (t >>> 0) / 4294967296;
    }
    for (var i = 0; i < 12; i++) next();
    return next;
  }

  /* 用任意文件内容作为确定性种子生成音色块：同一文件内容永远抽出同一音色，
     所有参数均在引擎合法范围内，同时保留抽到极端/奇异音色的可能性。 */
  NSG.timbreFromBytes = function (input, fileName) {
    var bytes = input instanceof Uint8Array ? input : new Uint8Array(input || 0);
    var seed = hashBytes128(bytes);
    var rnd = makeSeedRng(seed);
    function range(lo, hi) { return lo + (hi - lo) * rnd(); }
    function roundTo(v, step) { return Math.round(v / step) * step; }
    function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

    // 0: 鲜明角色声线, 1: 夸张风格化声线, 2: 离谱/非人/异星实验声线
    var tierRoll = rnd();
    var tier = tierRoll < 0.35 ? 0 : (tierRoll < 0.70 ? 1 : 2);
    var wild = tier === 0 ? 0.45 : (tier === 1 ? 0.80 : 1.0);

    var t = NSG.defaultTimbre();
    var cleanName = String(fileName || '').replace(/^.*[\\/]/, '').trim();
    var hex = ('00000000' + seed[0].toString(16)).slice(-8);
    t.name = cleanName ? Array.from(cleanName).slice(0, 40).join('') : ('音色块 ' + hex.slice(0, 6));
    t.src = '导入音色块';

    t.height = Math.round(range(140, 200));
    t.gen = Math.round(tier === 0 ? range(28, 100) : range(0, 127));
    t.fScale = +clamp(roundTo(range(1 - 0.28 * wild, 1 + 0.38 * wild), 0.01), 0.72, 1.38).toFixed(2);
    t.warp = +clamp(roundTo(range(-0.30 * wild, 0.30 * wild), 0.01), -0.30, 0.30).toFixed(2);
    t.bwScale = +clamp(roundTo(tier === 0 ? range(0.76, 1.38) : range(0.42, 2.35), 0.02), 0.4, 2.4).toFixed(2);
    t.hiShift = +clamp(roundTo(range(1 - 0.35 * wild, 1 + 0.30 * wild), 0.005), 0.65, 1.30).toFixed(3);

    var f4 = Math.round(range(tier === 2 ? 1700 : 2600, tier === 2 ? 4800 : 4100) / 10) * 10;
    var gap45 = Math.round(range(350, tier === 2 ? 1600 : 1100) / 10) * 10;
    var gap56 = Math.round(range(400, tier === 2 ? 1600 : 1150) / 10) * 10;
    var f5 = Math.min(7200, Math.max(f4 + 250, f4 + gap45));
    var f6 = Math.min(7600, Math.max(f5 + 250, f5 + gap56));
    t.higher = [f4, f5, f6];

    t.lip = +clamp(roundTo(rnd() < 0.35 ? 0 : range(0, 0.30 * wild), 0.01), 0, 0.30).toFixed(2);
    t.tiltDb = Math.round(range(-12 * wild, 12 * wild));
    t.breath = +clamp(roundTo(Math.pow(rnd(), tier === 2 ? 1.15 : 1.75) * 0.30, 0.01), 0, 0.30).toFixed(2);
    t.nasal = +clamp(roundTo(Math.pow(rnd(), tier === 2 ? 1.1 : 1.65) * 0.30, 0.01), 0, 0.30).toFixed(2);
    t.jitter = +clamp(roundTo(Math.pow(rnd(), tier === 2 ? 1.3 : 2.3) * 0.02, 0.001), 0, 0.02).toFixed(3);
    t.glottal = +clamp(roundTo(Math.pow(rnd(), tier === 0 ? 1.5 : 1.0) * (tier === 0 ? 0.65 : 1.0), 0.01), 0, 1).toFixed(2);
    t.modeBHigh = +clamp(roundTo(range(0.10, tier === 2 ? 1.0 : 0.72), 0.01), 0, 1).toFixed(2);
    t.articMorph = +clamp(roundTo(range(0.15, 0.95), 0.01), 0, 1).toFixed(2);
    t.highVowelOpening = +clamp(roundTo(range(0, tier === 2 ? 1.0 : 0.75), 0.01), 0, 1).toFixed(2);
    t.consonantSoftness = +clamp(roundTo(range(0.04, tier === 2 ? 0.85 : 0.48), 0.01), 0, 1).toFixed(2);
    t.nasalLowpassHz = Math.round(range(tier === 2 ? 550 : 1200, tier === 2 ? 5200 : 3000) / 10) * 10;

    // 16 阶倍频结构：斜率 / 奇次中空 / 偶次尖亮 / 梳状波纹 / 金属奇异谱
    var harmMode = Math.floor(rnd() * (tier === 0 ? 3 : 5));
    var slope = range(tier === 2 ? -18 : -15, tier === 2 ? -5.5 : -8.5);
    var rippleAmp = tier === 0 ? range(0, 3.2) : range(2.5, tier === 2 ? 12.5 : 7.5);
    var rippleFreq = range(0.7, 3.2);
    var ripplePhase = range(0, Math.PI * 2);
    var oddPenalty = range(6, 16);
    var harm = [0];
    for (var k = 2; k <= 16; k++) {
      var db = slope * Math.log2(k);
      if (harmMode === 1 && (k % 2 === 0)) db -= oddPenalty;
      else if (harmMode === 2 && (k % 2 === 1)) db -= oddPenalty * 0.75;
      else if (harmMode === 3) db += rippleAmp * Math.sin(k * rippleFreq + ripplePhase);
      else if (harmMode === 4) db += range(-rippleAmp, rippleAmp * 0.75);
      else db += range(-1.8, 1.8) * wild;
      harm.push(Math.round(clamp(db, -38, 4) * 10) / 10);
    }
    t.harm = harm;
    t.harmTailDb = Math.round(clamp(slope - range(-2, 5), -26, -6) * 10) / 10;
    t.pitchTilt = Math.round(range(-2.5 * wild, 2.5 * wild) * 100) / 100;
    t.refF0 = Math.round(range(120, 440));

    // 独立共振峰比例 / 带宽比例 / 元音空间
    var fSpread = tier === 0 ? 0.12 : (tier === 1 ? 0.22 : 0.30);
    t.fRatio = [
      +clamp(roundTo(range(1 - fSpread, 1 + fSpread), 0.01), 0.75, 1.35).toFixed(2),
      +clamp(roundTo(range(1 - fSpread, 1 + fSpread), 0.01), 0.75, 1.35).toFixed(2),
      +clamp(roundTo(range(1 - fSpread, 1 + fSpread), 0.01), 0.75, 1.35).toFixed(2)
    ];
    var bwLo = tier === 0 ? 0.82 : (tier === 1 ? 0.65 : 0.52);
    var bwHi = tier === 0 ? 1.25 : (tier === 1 ? 1.55 : 1.92);
    t.bwRatio = [
      +clamp(roundTo(range(bwLo, bwHi), 0.01), 0.5, 2.0).toFixed(2),
      +clamp(roundTo(range(bwLo, bwHi), 0.01), 0.5, 2.0).toFixed(2),
      +clamp(roundTo(range(bwLo, bwHi), 0.01), 0.5, 2.0).toFixed(2)
    ];
    t.vowelSpace = [
      +clamp(roundTo(range(tier === 0 ? 0.85 : 0.62, tier === 0 ? 1.15 : 1.25), 0.01), 0.60, 1.25).toFixed(2),
      +clamp(roundTo(range(tier === 0 ? 0.85 : 0.62, tier === 0 ? 1.15 : 1.25), 0.01), 0.60, 1.25).toFixed(2)
    ];

    // 32 点声源频谱塑形（2–5 个平滑共振峰/陷波，赋予每个文件独特的声腔/质地）
    var bands = [];
    var nBands = 2 + Math.floor(rnd() * (tier === 0 ? 2 : 4));
    for (var bi = 0; bi < nBands; bi++) {
      bands.push({
        center: 140 * Math.pow(42, rnd()),
        width: range(tier === 2 ? 0.28 : 0.42, 0.85),
        gain: range(-1, 1) * (tier === 0 ? 3.5 : (tier === 1 ? 6.5 : 9.5))
      });
    }
    t.sourceEq = makeSourceEq(function (hz) {
      var sum = 0;
      for (var j = 0; j < bands.length; j++) {
        sum += bands[j].gain * gaussOct(hz, bands[j].center, bands[j].width);
      }
      return clamp(sum, -10.5, 10.5);
    });

    t.vib = {
      rate: +clamp(roundTo(range(tier === 2 ? 2.5 : 4.2, tier === 2 ? 10.5 : 6.8), 0.1), 1.5, 12).toFixed(1),
      depth: +clamp(roundTo(range(0.03, tier === 2 ? 0.48 : 0.24), 0.01), 0, 0.5).toFixed(2),
      delay: +clamp(roundTo(range(0.05, 0.52), 0.01), 0, 1).toFixed(2)
    };
    return t;
  };

  NSG.STORE_KEY = 'nsg.timbres.v2';
  NSG.listTimbres = function () {
    try {
      var a = JSON.parse(localStorage.getItem(NSG.STORE_KEY) || '[]');
      for (var i = 0; i < a.length; i++) NSG.migrateTimbre(a[i]);
      return a;
    } catch (e) { return []; }
  };
  NSG.saveTimbre = function (t) {
    var all = NSG.listTimbres();
    var c = NSG.cloneTimbre(t);
    var idx = -1;
    for (var i = 0; i < all.length; i++) if (all[i].name === c.name) idx = i;
    if (idx >= 0) all[idx] = c; else all.push(c);
    try { localStorage.setItem(NSG.STORE_KEY, JSON.stringify(all)); } catch (e) { }
    return all;
  };
  NSG.deleteTimbre = function (name) {
    var all = NSG.listTimbres().filter(function (x) { return x.name !== name; });
    try { localStorage.setItem(NSG.STORE_KEY, JSON.stringify(all)); } catch (e) { }
    return all;
  };
})(typeof window !== 'undefined' ? window : global);
