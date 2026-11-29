/* ==========================================================================
   NSG · 分析模块（16000Hz / 宽带 48000Hz 声源-声道解耦拟合）
   1) 512 点滤波曲线：六级级联共振器 + 动态共振峰增益修正的幅频响应
   2) 1000 列频率网格：短时频谱，每列 8Hz（16k）或 24Hz（48k）
   3) 倍频振幅：实测谐波幅度
   4) 音色攫取（v5）：宽带 YIN 基频追踪 + 自适应 Blackman-Harris 谐波/气声分离
      + F0 自适应真实包络（True Envelope）+ 软元音混合解耦 + 前向模型零失配联合反演
   5) 音高追踪：音色攫取的合成对比与校准
   ========================================================================== */
(function nsgModule(root) {
  'use strict';
  // Keep a current initializer for an offline Blob Worker; no duplicate engine bundle.
  if (typeof document !== 'undefined') (root.NSG_WORKER_MODULES = root.NSG_WORKER_MODULES || {})['analyze'] = nsgModule;
  var NSG = root.NSG = root.NSG || {};
  var SR = 16000;
  var SR48 = 48000;
  var A = NSG.AN = {};

  function clamp(x, lo, hi) { return x < lo ? lo : x > hi ? hi : x; }
  function median(a) {
    if (!a || !a.length) return 0;
    var s = a.slice().sort(function (x, y) { return x - y; });
    var m = s.length >> 1;
    return (s.length & 1) ? s[m] : 0.5 * (s[m - 1] + s[m]);
  }
  function quantile(a, q) {
    if (!a || !a.length) return 0;
    var s = a.slice().sort(function (x, y) { return x - y; });
    var pos = clamp(q, 0, 1) * (s.length - 1);
    var lo = Math.floor(pos), hi = Math.min(s.length - 1, lo + 1), fr = pos - lo;
    return s[lo] * (1 - fr) + s[hi] * fr;
  }

  /* ---------- RBJ Peaking Biquad Helper (shared with filterCurve & forward model) ---------- */
  function peakingCoeffs(hz, bw, db, rate) {
    if (!(Math.abs(db) > 0.01 && hz > 40 && hz < rate * 0.48)) return null;
    var q = clamp(hz / (2.2 * Math.max(20, bw)), 1.2, 5.5);
    var amp = Math.pow(10, clamp(db, -9, 9) / 40);
    var w0 = 2 * Math.PI * hz / rate;
    var alpha = Math.sin(w0) / (2 * q);
    var c = -2 * Math.cos(w0);
    var a0 = 1 + alpha / amp;
    return [
      (1 + alpha * amp) / a0,
      c / a0,
      (1 - alpha * amp) / a0,
      c / a0,
      (1 - alpha / amp) / a0
    ];
  }

  /* ---------- 1. 512 点滤波曲线 ---------- */
  A.filterCurve = function (timbre, phoneId, sampleRate) {
    var rate = sampleRate || 16000;
    var ph = NSG.phoneOf(phoneId || 'a');
    var fm = NSG.formantsOf(ph, timbre, rate);
    var N = 512, out = new Float32Array(N), mx = -1e9;
    var maxF = rate / 2;
    var pairs = fm.pairs;
    var fg = Array.isArray(timbre.formantGainDb) ? timbre.formantGainDb : null;
    var fgC = fg ? [0, 1, 2, 3].map(function (m) {
      return pairs[m] ? peakingCoeffs(pairs[m][0], pairs[m][1], fg[m] || 0, rate) : null;
    }) : null;
    for (var i = 0; i < N; i++) {
      var f = maxF * i / (N - 1);
      var w = 2 * Math.PI * f / rate;
      var cw = Math.cos(w), sw = Math.sin(w), c2w = Math.cos(2 * w), s2w = Math.sin(2 * w);
      var re = 1, im = 0;
      for (var k = 0; k < pairs.length; k++) {
        var bw = pairs[k][1], fk = pairs[k][0];
        if (!(fk > 20) || fk >= rate * 0.5) continue;
        var r = Math.exp(-Math.PI * bw / rate);
        var bb = 2 * r * Math.cos(2 * Math.PI * fk / rate);
        var cc = -r * r;
        var aa = 1 - bb - cc;
        var d1r = 1 - bb * cw - cc * c2w;
        var d1i = bb * sw + cc * s2w;
        var den = d1r * d1r + d1i * d1i + 1e-12;
        var hr = aa * d1r / den, hi = -aa * d1i / den;
        var nr = re * hr - im * hi, ni = re * hi + im * hr;
        re = nr; im = ni;
      }
      var mag2 = re * re + im * im;
      if (fgC) {
        for (var m = 0; m < 4; m++) {
          var fc = fgC[m];
          if (!fc) continue;
          var nR = fc[0] + fc[1] * cw + fc[2] * c2w, nI = -(fc[1] * sw + fc[2] * s2w);
          var dR = 1 + fc[3] * cw + fc[4] * c2w, dI = -(fc[3] * sw + fc[4] * s2w);
          mag2 *= (nR * nR + nI * nI) / (dR * dR + dI * dI + 1e-18);
        }
      }
      var mag = 10 * Math.log10(mag2 + 1e-24);
      out[i] = mag;
      if (mag > mx) mx = mag;
    }
    for (var j = 0; j < N; j++) out[j] = Math.max(-72, out[j] - mx);
    return { points: out, formants: fm, n: N };
  };

  /* ---------- 2. 1000 列频率网格 ---------- */
  A.spectrumGrid = function (pcm, opts) {
    opts = opts || {};
    var rate = opts.sampleRate || 16000;
    var COLS = 1000, COL_HZ = (rate / 2) / COLS;
    var N = rate > 16000 ? 4096 : 1024, hop = opts.hop || 256;
    var frames = Math.max(1, Math.floor((pcm.length - N) / hop) + 1);
    if (frames > 200) { hop = Math.max(hop, Math.floor((pcm.length - N) / 200)); frames = Math.floor((pcm.length - N) / hop) + 1; }
    frames = Math.max(1, Math.min(200, frames));
    var data = new Float32Array(COLS * frames);
    var re = new Float64Array(N), im = new Float64Array(N), win = new Float64Array(N);
    for (var i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (N - 1));
    var binHz = rate / N;
    var maxDb = -120;
    for (var fr = 0; fr < frames; fr++) {
      var off = fr * hop;
      for (var s = 0; s < N; s++) { re[s] = (pcm[off + s] || 0) * win[s]; im[s] = 0; }
      NSG.fft(re, im);
      var row = fr * COLS;
      for (var c = 0; c < COLS; c++) {
        var hz = c * COL_HZ;
        var b = hz / binHz;
        var b0 = Math.min(N / 2 - 2, Math.floor(b));
        var bfr = Math.max(0, Math.min(1, b - b0));
        var m0 = Math.sqrt(re[b0] * re[b0] + im[b0] * im[b0]);
        var m1 = Math.sqrt(re[b0 + 1] * re[b0 + 1] + im[b0 + 1] * im[b0 + 1]);
        var db = 20 * Math.log10((m0 * (1 - bfr) + m1 * bfr) / (N * 0.25) + 1e-9);
        data[row + c] = db;
        if (db > maxDb) maxDb = db;
      }
    }
    for (var q = 0; q < data.length; q++) data[q] = Math.max(-96, data[q] - maxDb);
    return { data: data, cols: COLS, rows: frames, maxDb: maxDb, colHz: COL_HZ };
  };

  /* ---------- 3. 倍频振幅 ---------- */
  A.harmonics = function (pcm, f0, count, sampleRate) {
    var rate = sampleRate || 16000;
    count = count || 16;
    var N = 4096;
    if (pcm.length < N) N = 2048;
    var re = new Float64Array(N), im = new Float64Array(N), win = new Float64Array(N);
    for (var i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (N - 1));
    var start = Math.max(0, Math.floor(pcm.length * 0.35) - (N >> 1));
    for (var s = 0; s < N; s++) { re[s] = (pcm[start + s] || 0) * win[s]; im[s] = 0; }
    NSG.fft(re, im);
    var norm = N * 0.25;
    var out = [];
    for (var k = 1; k <= count; k++) {
      var b = k * f0 / (rate / N);
      var b0 = Math.round(b);
      var pk = 0;
      for (var d = -2; d <= 2; d++) {
        var idx = b0 + d;
        if (idx < 1 || idx >= N / 2) continue;
        var m = Math.sqrt(re[idx] * re[idx] + im[idx] * im[idx]) / norm;
        if (m > pk) pk = m;
      }
      out.push(20 * Math.log10(pk + 1e-9));
    }
    var mx = Math.max.apply(null, out);
    return out.map(function (v) { return Math.max(-72, v - mx); });
  };

  /* ---------- 4a. 历史旧版谱质心攫取（保留接口兼容） ---------- */
  var CENTROID_REF = 171700;
  var EHZ = 10, ENB = Math.floor(5000 / EHZ);

  function boxSmooth(arr, radius) {
    var n = arr.length, out = new Float64Array(n);
    for (var i = 0; i < n; i++) {
      var acc = 0, c = 0;
      for (var d = -radius; d <= radius; d++) {
        var j = i + d;
        if (j < 0 || j >= n) continue;
        acc += arr[j]; c++;
      }
      out[i] = acc / c;
    }
    return out;
  }

  function gaussSmoothLog(arr, hzList, sigmaOct) {
    var n = arr.length, out = new Float64Array(n);
    var inv2s2 = 0.5 / (sigmaOct * sigmaOct);
    var logHz = new Float64Array(n);
    for (var k = 0; k < n; k++) logHz[k] = Math.log2(Math.max(10, hzList[k]));
    for (var i = 0; i < n; i++) {
      var wSum = 0, vSum = 0, li = logHz[i];
      for (var j = 0; j < n; j++) {
        var d = li - logHz[j];
        if (Math.abs(d) > sigmaOct * 3.2) continue;
        var w = Math.exp(-d * d * inv2s2);
        wSum += w;
        vSum += w * arr[j];
      }
      out[i] = wSum > 1e-12 ? vSum / wSum : arr[i];
    }
    return out;
  }

  function frameInfo(pcm, sr) {
    var N = 1024, hop = Math.round(sr * 0.010);
    var win = new Float64Array(N);
    for (var i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (N - 1));
    var bins = N / 2, binHz = sr / N;
    var fr = [];
    var re = new Float64Array(N), im = new Float64Array(N);
    for (var off = 0; off + N < pcm.length; off += hop) {
      var e = 0;
      for (var s = 0; s < N; s++) { var vv = pcm[off + s]; e += vv * vv; }
      var rms = Math.sqrt(e / N);
      var flat = 1;
      if (rms > 0.004) {
        for (var s2 = 0; s2 < N; s2++) { re[s2] = pcm[off + s2] * win[s2]; im[s2] = 0; }
        NSG.fft(re, im);
        var lg = 0, ar = 0, c = 0;
        for (var k = Math.round(300 / binHz); k <= Math.round(4000 / binHz) && k < bins; k++) {
          var m = Math.sqrt(re[k] * re[k] + im[k] * im[k]) + 1e-9;
          lg += Math.log(m); ar += m; c++;
        }
        flat = Math.exp(lg / c) / (ar / c);
      }
      fr.push({ off: off, rms: rms, flat: flat });
    }
    return { frames: fr, N: N, binHz: binHz, win: win };
  }

  function segCentroid(pcm, info, a, b) {
    var N = info.N, binHz = info.binHz, win = info.win;
    var num = 0, den = 0;
    var re = new Float64Array(N), im = new Float64Array(N);
    for (var i = a; i <= b; i++) {
      var off = info.frames[i].off;
      for (var j = 0; j < N; j++) { re[j] = pcm[off + j] * win[j]; im[j] = 0; }
      NSG.fft(re, im);
      for (var k = Math.round(300 / binHz); k <= Math.round(3500 / binHz) && k < N / 2; k++) {
        var m = Math.sqrt(re[k] * re[k] + im[k] * im[k]);
        num += k * binHz * m; den += m;
      }
    }
    return den > 0 ? num / den : 0;
  }

  function segEnvelope(pcm, info, a, b) {
    var N = info.N, binHz = info.binHz, win = info.win;
    var acc = new Float64Array(ENB), n = 0;
    var re = new Float64Array(N), im = new Float64Array(N);
    for (var i = a; i <= b; i++) {
      var off = info.frames[i].off;
      for (var j = 0; j < N; j++) { re[j] = pcm[off + j] * win[j]; im[j] = 0; }
      NSG.fft(re, im);
      var bins = N / 2, db = new Float64Array(bins), mx = -1e9;
      for (var k = 0; k < bins; k++) {
        db[k] = 20 * Math.log10(Math.sqrt(re[k] * re[k] + im[k] * im[k]) + 1e-9);
        if (db[k] > mx) mx = db[k];
      }
      var pf = [], pl = [];
      for (var k1 = 2; k1 < bins - 1; k1++) {
        if (db[k1] <= db[k1 - 1] || db[k1] < db[k1 + 1]) continue;
        if (db[k1] < mx - 55) continue;
        pf.push(k1 * binHz); pl.push(db[k1]);
      }
      if (pf.length < 4) continue;
      var g = new Float64Array(ENB), pi = 0;
      for (var b2 = 0; b2 < ENB; b2++) {
        var f = b2 * EHZ;
        while (pi < pf.length - 2 && pf[pi + 1] < f) pi++;
        if (f <= pf[0]) { g[b2] = pl[0]; continue; }
        if (f >= pf[pf.length - 1]) { g[b2] = pl[pl.length - 1]; continue; }
        var t = (f - pf[pi]) / Math.max(1e-6, pf[pi + 1] - pf[pi]);
        g[b2] = pl[pi] * (1 - t) + pl[pi + 1] * t;
      }
      var sm = boxSmooth(g, Math.round(180 / EHZ));
      for (var b3 = 0; b3 < ENB; b3++) acc[b3] += sm[b3];
      n++;
    }
    if (!n) return null;
    for (var b4 = 0; b4 < ENB; b4++) acc[b4] /= n;
    return acc;
  }

  function sharpness(env) {
    var s = 0;
    for (var i = 1; i < env.length - 1; i++) s += Math.abs(env[i] - 0.5 * (env[i - 1] + env[i + 1]));
    return s / (env.length - 2);
  }

  var refSharp = null;
  function refSharpness(h) {
    if (refSharp && refSharp.h === h) return refSharp.v;
    var t = NSG.defaultTimbre();
    t.height = h;
    var sc = {
      tempo: 60, lang: 'zh',
      tracks: [{ id: 'v', type: 'vocal', notes: [
        { start: 0, dur: 1.0, pitch: 57, lyric: 'a', phones: ['a'] },
        { start: 1.0, dur: 1.0, pitch: 57, lyric: 'e', phones: ['e'] },
        { start: 2.0, dur: 1.0, pitch: 57, lyric: 'o', phones: ['o'] }
      ] }]
    };
    var r = NSG.DSP.render(sc, t);
    var info = frameInfo(r.pcm, NSG.SR);
    var env = segEnvelope(r.pcm, info, Math.round(info.frames.length * 0.15), Math.round(info.frames.length * 0.85));
    refSharp = { h: h, v: env ? sharpness(env) : 1 };
    return refSharp.v;
  }

  A.extractFormantsLegacy = function (pcm, sr) {
    sr = sr || SR;
    var info = frameInfo(pcm, sr);
    var fr = info.frames;
    if (fr.length < 12) throw new Error('音频太短，请给一段不少于 1 秒的朗读');

    var mx = 0;
    for (var i = 0; i < fr.length; i++) if (fr[i].rms > mx) mx = fr[i].rms;
    if (mx < 0.006) throw new Error('音量太低，请换一段更清晰的朗读');

    var best = { len: 0, s: 0, e: 0 }, cur = null;
    for (var j = 0; j < fr.length; j++) {
      var ok = fr[j].rms > mx * 0.25 && fr[j].flat < 0.30;
      if (ok) { if (!cur) cur = { s: j, e: j }; else cur.e = j; }
      else { if (cur && cur.e - cur.s > best.len) best = { len: cur.e - cur.s, s: cur.s, e: cur.e }; cur = null; }
    }
    if (cur && cur.e - cur.s > best.len) best = { len: cur.e - cur.s, s: cur.s, e: cur.e };
    if (best.len < 10) throw new Error('没有找到足够长的浊音段，请发一个持续的长音再试');

    var a = best.s + Math.round(best.len * 0.30);
    var b = best.e - Math.round(best.len * 0.20);
    if (b <= a) { a = best.s; b = best.e; }

    var cent = segCentroid(pcm, info, a, b);
    if (!(cent > 100)) throw new Error('无法计算谱质心，请换一段更清晰的朗读');
    var height = Math.max(110, Math.min(210, Math.round(CENTROID_REF / cent)));

    var env = segEnvelope(pcm, info, a, b);
    var rs = refSharpness(height);
    var bwScale = env ? Math.max(0.5, Math.min(2.0, sharpness(env) / (rs + 1e-9))) : 1;
    bwScale = Math.round(bwScale * 20) / 20;

    var t = NSG.defaultTimbre();
    t.height = height;
    t.bwScale = bwScale;
    var fm = NSG.formantsOf(NSG.PHONES.a, t);

    return {
      height: height,
      bwScale: bwScale,
      formants: fm.f.slice(0, 4).map(function (v) { return Math.round(v); }),
      bandwidths: fm.b.slice(0, 4).map(function (v) { return Math.round(v); }),
      centroid: Math.round(cent),
      segSeconds: +((b - a) * 0.01).toFixed(2),
      frames: fr.length,
      confidence: +Math.min(1, (b - a) / 120).toFixed(2)
    };
  };

  /* ==========================================================================
     4b. 宽带声源-声道解耦音色攫取 v5
     ========================================================================== */
  var FIT_PHONES = ['a', 'af', 'e', 'i', 'o', 'u', 'U', 'I', 'y', '7', '@', '3', '1', 'ae', 'V'];
  var RARE_VOWEL_PENALTY = { '1': 1.8, '3': 1.2 };
  var LOG2_H = new Float64Array(129);
  for (var lh = 1; lh <= 128; lh++) LOG2_H[lh] = Math.log2(lh);
  var LP_6K = Math.exp(-2 * Math.PI * 6000 / SR), LP_6K_48 = Math.exp(-2 * Math.PI * 6000 / SR48);
  var TEN_OVER_LN10 = 10 / Math.LN10;
  var INV_LOG2_16_12 = 1 / Math.log2(16 / 12);

  /* ---------- FFT-accelerated YIN Pitch Estimator (56–1100 Hz, Subharmonic-Safe) ---------- */
  var yinWsCache = Object.create(null);
  function getYinWs(nfft) {
    if (!yinWsCache[nfft]) {
      yinWsCache[nfft] = {
        xr: new Float64Array(nfft), xi: new Float64Array(nfft),
        yr: new Float64Array(nfft), yi: new Float64Array(nfft),
        csum: new Float64Array(nfft), cmndf: new Float64Array(nfft >> 1)
      };
    }
    return yinWsCache[nfft];
  }

  function yinPitch(pcm, off, winLen, rate, fMin, fMax) {
    var W = winLen >> 1;
    var minLag = Math.max(2, Math.floor(rate / (fMax || 1100)));
    var maxLag = Math.min(W - 2, Math.ceil(rate / (fMin || 56)));
    if (off < 0 || off + W + maxLag + 2 > pcm.length || minLag >= maxLag) return null;
    var nLen = W + maxLag + 2;
    var mean = 0, sq = 0;
    for (var i = 0; i < nLen; i++) { var v = pcm[off + i]; mean += v; sq += v * v; }
    mean /= nLen;
    var rms = Math.sqrt(Math.max(0, sq / nLen - mean * mean));
    if (rms < 1e-5) return null;

    var nfft = 256;
    while (nfft < 2 * nLen) nfft <<= 1;
    var ws = getYinWs(nfft);
    var xr = ws.xr, xi = ws.xi, yr = ws.yr, yi = ws.yi, csum = ws.csum, cmndf = ws.cmndf;
    xr.fill(0); xi.fill(0); yr.fill(0); yi.fill(0);
    var e0 = 0, accSq = 0;
    for (var j = 0; j < nLen; j++) {
      var xj = pcm[off + j] - mean;
      yr[j] = xj;
      accSq += xj * xj;
      csum[j] = accSq;
      if (j < W) { xr[j] = xj; e0 += xj * xj; }
    }
    NSG.fft(xr, xi);
    NSG.fft(yr, yi);
    for (var k = 0; k < nfft; k++) {
      var ar = xr[k], ai = xi[k], br = yr[k], bi = yi[k];
      // conj(X) * Y = (ar - j*ai)(br + j*bi) = (ar*br + ai*bi) + j*(ar*bi - ai*br)
      // Conjugate for inverse FFT via forward FFT: Re = ar*br + ai*bi, Im = -(ar*bi - ai*br)
      xr[k] = ar * br + ai * bi;
      xi[k] = ai * br - ar * bi;
    }
    NSG.fft(xr, xi);
    var invN = 1 / nfft;
    cmndf[0] = 1;
    var runSum = 0;
    for (var tau = 1; tau <= maxLag + 1; tau++) {
      var rxy = xr[tau] * invN;
      var eLag = csum[tau + W - 1] - csum[tau - 1];
      var d = Math.max(0, e0 + eLag - 2 * rxy);
      runSum += d;
      cmndf[tau] = runSum > 1e-18 ? d * tau / runSum : 1;
    }

    var globalMin = 1, globalTau = 0;
    for (var t0 = minLag; t0 <= maxLag; t0++) {
      if (cmndf[t0] < globalMin) { globalMin = cmndf[t0]; globalTau = t0; }
    }
    if (globalMin > 0.25 || !globalTau) return null;

    var thresh = Math.max(0.10, Math.min(0.24, globalMin * 1.42));
    var chosen = 0;
    for (var t1 = minLag; t1 <= maxLag; t1++) {
      if (cmndf[t1] <= thresh && cmndf[t1] <= cmndf[t1 - 1] && cmndf[t1] <= cmndf[t1 + 1]) {
        chosen = t1;
        break;
      }
    }
    if (!chosen) chosen = globalTau;

    // Subharmonic / H2-dominance guard: if 2*chosen is in range and dramatically cleaner, H2 dominated H1
    if (chosen * 2 <= maxLag) {
      var t2 = chosen * 2, best2 = 1, best2Tau = t2;
      for (var dt = -2; dt <= 2; dt++) {
        var cand = t2 + dt;
        if (cand >= minLag && cand <= maxLag && cmndf[cand] < best2) { best2 = cmndf[cand]; best2Tau = cand; }
      }
      if (cmndf[chosen] > 0.065 && best2 < cmndf[chosen] * 0.52) chosen = best2Tau;
    }

    var y0 = cmndf[chosen - 1], y1 = cmndf[chosen], y2 = cmndf[chosen + 1];
    var den = y0 - 2 * y1 + y2;
    var delta = Math.abs(den) > 1e-12 ? clamp(0.5 * (y0 - y2) / den, -0.5, 0.5) : 0;
    var period = chosen + delta;
    var f0 = rate / period;
    var clarity = clamp(1 - y1, 0, 1);
    return { f0: f0, period: period, clarity: clarity, aperiodicity: y1, rms: rms };
  }

  /* ---------- Blackman-Harris 4-Term Window Cache ---------- */
  var bhCache = Object.create(null);
  function getBlackmanHarris(len) {
    if (!bhCache[len]) {
      var w = new Float64Array(len), sum = 0, sumSq = 0;
      var inv = 2 * Math.PI / Math.max(1, len - 1);
      for (var i = 0; i < len; i++) {
        var a = inv * i;
        var v = 0.35875 - 0.48829 * Math.cos(a) + 0.14128 * Math.cos(2 * a) - 0.01168 * Math.cos(3 * a);
        w[i] = v; sum += v; sumSq += v * v;
      }
      bhCache[len] = { w: w, sum: sum, sumSq: sumSq, enbwBins: len * sumSq / (sum * sum) };
    }
    return bhCache[len];
  }

  /* ---------- Silence Floor & Effective Recording Bandwidth Detector ---------- */
  function estimateSilenceAndBandwidth(pcm, rate) {
    var nfft = rate > 24000 ? 4096 : 2048, half = nfft >> 1;
    var bh = getBlackmanHarris(nfft >> 1), wLen = bh.w.length;
    var hop = Math.max(wLen, Math.floor((pcm.length - wLen) / 240));
    var frames = [];
    for (var off = 0; off + wLen <= pcm.length; off += hop) {
      var sq = 0;
      for (var i = 0; i < wLen; i++) sq += pcm[off + i] * pcm[off + i];
      frames.push({ off: off, rms: Math.sqrt(sq / wLen) });
    }
    if (!frames.length) return { silencePow: new Float64Array(half + 1), binHz: rate / nfft, maxRms: 0 };
    frames.sort(function (a, b) { return a.rms - b.rms; });
    var maxRms = frames[frames.length - 1].rms;
    var quietCount = Math.max(1, Math.min(12, Math.floor(frames.length * 0.12)));
    var silencePow = new Float64Array(half + 1);
    var re = new Float64Array(nfft), im = new Float64Array(nfft);
    var used = 0;
    var norm2 = 2 / (bh.sum * bh.sum);
    for (var q = 0; q < quietCount; q++) {
      if (q > 0 && frames[q].rms > maxRms * 0.04) break;
      re.fill(0); im.fill(0);
      var o = frames[q].off;
      for (var j = 0; j < wLen; j++) re[j] = pcm[o + j] * bh.w[j];
      NSG.fft(re, im);
      for (var k = 0; k <= half; k++) silencePow[k] += (re[k] * re[k] + im[k] * im[k]) * norm2;
      used++;
    }
    if (used > 0) {
      for (var k2 = 0; k2 <= half; k2++) silencePow[k2] /= used;
    }
    return { silencePow: silencePow, binHz: rate / nfft, maxRms: maxRms };
  }

  /* ---------- Wideband Pitch-Adaptive Harmonic & Inter-Harmonic Extraction ---------- */
  function voiceFrames(pcm, rate, silenceInfo) {
    rate = rate || SR;
    var yinWin = Math.round(rate * 0.044) & ~1;
    var step = Math.max(Math.round(rate * 0.015), Math.floor((pcm.length - yinWin) / 420));
    var levels = [], maxRms = 0;
    for (var off = 0; off + yinWin <= pcm.length; off += step) {
      var sum = 0, sq = 0;
      for (var j = 0; j < yinWin; j++) { var v = pcm[off + j]; sum += v; sq += v * v; }
      var rms = Math.sqrt(Math.max(0, sq / yinWin - (sum * sum) / (yinWin * yinWin)));
      levels.push({ off: off, rms: rms, mean: sum / yinWin });
      if (rms > maxRms) maxRms = rms;
    }
    if (maxRms < 1e-6) throw new Error('没有可分析的人声信号');
    var activeRms = levels.filter(function (v) { return v.rms > maxRms * 0.025; }).map(function (v) { return v.rms; });
    var threshold = Math.max(maxRms * 0.035, median(activeRms.length ? activeRms : [maxRms]) * 0.28);

    var nfft = rate > 24000 ? 4096 : 2048, halfBins = nfft >> 1, binHz = rate / nfft;
    var maxHarmHz = Math.min(15500, rate * 0.455);
    var re = new Float64Array(nfft), im = new Float64Array(nfft);
    var mag2Arr = new Float64Array(halfBins + 1);
    var halfSubWin = Math.round(rate * 0.024) & ~1;
    var silPow = silenceInfo ? silenceInfo.silencePow : null;
    var silBinHz = silenceInfo ? silenceInfo.binHz : binHz;
    var rawFrames = [];

    for (var li = 0; li < levels.length; li++) {
      var lv = levels[li];
      if (lv.rms < threshold) continue;
      var pMain = yinPitch(pcm, lv.off, yinWin, rate, 56, 1100);
      if (!pMain || pMain.clarity < 0.76) continue;
      var f0 = pMain.f0;

      // Short-span F0 glide check across first/second half of window (excludes consonant/portamento transients)
      var glide = 0;
      var shift = Math.max(Math.round(rate * 0.014), yinWin - halfSubWin);
      if (lv.off + shift + halfSubWin < pcm.length && f0 >= 85) {
        var p1 = yinPitch(pcm, lv.off, halfSubWin, rate, Math.max(52, f0 * 0.72), Math.min(1150, f0 * 1.38));
        var p2 = yinPitch(pcm, lv.off + shift, halfSubWin, rate, Math.max(52, f0 * 0.72), Math.min(1150, f0 * 1.38));
        if (p1 && p2) glide = Math.abs(p1.f0 - p2.f0) / f0;
        else glide = 0.06;
      }

      // Pitch-adaptive 4-term Blackman-Harris window (~4.5 periods, clamped 22ms..46ms)
      // Eliminates vibrato smearing on high harmonics while keeping -92dB sidelobes for clean HNR!
      var wLen = clamp(Math.round(4.5 * rate / f0), Math.round(rate * 0.022), Math.round(rate * 0.046)) & ~1;
      var center = lv.off + (yinWin >> 1);
      var s0 = clamp(center - (wLen >> 1), 0, pcm.length - wLen);
      var bh = getBlackmanHarris(wLen), win = bh.w;
      re.fill(0); im.fill(0);
      for (var n = 0; n < wLen; n++) re[n] = ((pcm[s0 + n] - lv.mean) / lv.rms) * win[n];
      NSG.fft(re, im);

      // Coherent-gain normalized sinusoid power: P_h = 2 * |X|^2 / (sum(w))^2
      // Note: x was normalized by lv.rms; store lv.rms^2 factor separately for absolute SNR checks
      var normCoh2 = 2 / (bh.sum * bh.sum);
      var enbwHz = (rate / wLen) * bh.enbwBins;
      for (var kb = 0; kb <= halfBins; kb++) mag2Arr[kb] = (re[kb] * re[kb] + im[kb] * im[kb]) * normCoh2;

      var hz = [], db = [], noiseDb = [], cohArr = [], trig16 = [], trig48 = [];
      var peak = -200, maxH = Math.min(96, Math.floor(maxHarmHz / f0));
      if (maxH < 4) continue;

      for (var h = 1; h <= maxH; h++) {
        var freq = h * f0;
        var bCenter = Math.round(freq / binHz);
        var rad = Math.max(1, Math.min(4, Math.floor(f0 / binHz * 0.22)));
        var bestIdx = clamp(bCenter, 1, halfBins - 1), bestP = 0;
        for (var d = -rad; d <= rad; d++) {
          var idx = bCenter + d;
          if (idx >= 1 && idx < halfBins && mag2Arr[idx] > bestP) {
            bestP = mag2Arr[idx]; bestIdx = idx;
          }
        }
        // Parabolic peak interpolation in log-power
        var lp0 = Math.log(mag2Arr[bestIdx - 1] + 1e-30);
        var lp1 = Math.log(mag2Arr[bestIdx] + 1e-30);
        var lp2 = Math.log(mag2Arr[bestIdx + 1] + 1e-30);
        var lDen = lp0 - 2 * lp1 + lp2;
        var pkLog = lp1;
        if (lDen < -1e-9) {
          var lDel = clamp(0.5 * (lp0 - lp2) / lDen, -0.5, 0.5);
          pkLog = lp1 - 0.25 * (lp0 - lp2) * lDel;
        }
        var hPow = Math.exp(pkLog);
        var val = 10 * Math.log10(hPow + 1e-24);

        // Inter-harmonic noise floor between h*f0 and (h+1)*f0 (median * 1.4427 -> unbiased chi2_2 mean, scaled by f0/enbwHz)
        var nPow = 0;
        var midLo = Math.ceil((freq + 0.34 * f0) / binHz);
        var midHi = Math.floor((freq + 0.66 * f0) / binHz);
        if (midHi >= midLo && midHi < halfBins) {
          var nVals = [];
          for (var mb = Math.max(1, midLo); mb <= midHi; mb++) nVals.push(mag2Arr[mb]);
          nPow = median(nVals) * 1.442695 * (f0 / Math.max(1e-6, enbwHz));
        } else {
          var mIdx = clamp(Math.round((freq + 0.5 * f0) / binHz), 1, halfBins - 1);
          nPow = mag2Arr[mIdx] * (f0 / Math.max(1e-6, enbwHz));
        }
        // Subtract coherent component floor when pure tone sidelobes dominate (-82 dB floor)
        var pureHarmPow = Math.max(0, hPow - 0.5 * nPow);
        var coh = Math.sqrt(pureHarmPow / Math.max(1e-24, pureHarmPow + nPow));

        hz.push(freq);
        db.push(val);
        noiseDb.push(10 * Math.log10(nPow + 1e-24));
        cohArr.push(clamp(coh, 0.02, 0.998));
        if (val > peak) peak = val;

        var w16 = 2 * Math.PI * Math.min(7950, freq) / SR;
        trig16.push([Math.cos(w16), Math.sin(w16), Math.cos(2 * w16), Math.sin(2 * w16)]);
        var w48 = 2 * Math.PI * freq / SR48;
        trig48.push([Math.cos(w48), Math.sin(w48), Math.cos(2 * w48), Math.sin(2 * w48)]);
      }

      var rms2 = lv.rms * lv.rms;
      var weight = db.map(function (v, idx2) {
        var relW = clamp((v - peak + 50) / 16, 0, 1);
        var cohW = clamp((cohArr[idx2] - 0.28) / 0.36, 0, 1);
        var snrW = 1;
        if (silPow) {
          var si = clamp(Math.round(hz[idx2] / silBinHz), 0, silPow.length - 1);
          var floorPow = silPow[si] * (f0 / Math.max(20, silBinHz * 2));
          var absHPow = Math.pow(10, v / 10) * rms2;
          snrW = clamp((absHPow / Math.max(floorPow, 1e-20) - 3.0) / 8.0, 0, 1);
        }
        var w = relW * (0.15 + 0.85 * cohW) * snrW;
        return hz[idx2] <= 6500 ? w : w * 0.65;
      });
      var eLow = 0, nLow = 0, eMid = 0, nMid = 0;
      for (var hi = 0; hi < hz.length; hi++) {
        if (hz[hi] >= 250 && hz[hi] <= 900) { eLow += db[hi]; nLow++; }
        else if (hz[hi] > 900 && hz[hi] <= 2600) { eMid += db[hi]; nMid++; }
      }
      var color = (nMid ? eMid / nMid : 0) - (nLow ? eLow / nLow : 0);
      rawFrames.push({
        time: center / rate, rms: lv.rms, f0: f0, clarity: pMain.clarity, glide: glide, color: color,
        hz: hz, db: db, noiseDb: noiseDb, coh: cohArr, weight: weight, trig: trig16, trig48: trig48
      });
    }

    var stable = rawFrames.filter(function (f) { return f.glide <= 0.045 && f.clarity >= 0.80; });
    var frames = stable.length >= 20 ? stable : rawFrames;
    if (frames.length > 72) {
      var selected = [];
      var buckets = 18;
      for (var b = 0; b < buckets; b++) {
        var sA = Math.floor(b * frames.length / buckets);
        var sB = Math.floor((b + 1) * frames.length / buckets);
        var slice = frames.slice(sA, sB);
        if (slice.length <= 4) {
          selected.push.apply(selected, slice);
        } else {
          var byColor = slice.slice().sort(function (x, y) { return x.color - y.color; });
          var picks = [
            byColor[0],
            byColor[Math.floor((byColor.length - 1) / 3)],
            byColor[Math.floor((byColor.length - 1) * 2 / 3)],
            byColor[byColor.length - 1]
          ];
          picks.sort(function (x, y) { return x.time - y.time; });
          selected.push.apply(selected, picks);
        }
      }
      frames = selected.slice(0, 72);
    }
    return frames;
  }

  /* ---------- Vocal-Tract Scale Prior (Supports Wide [0.72, 1.44] Span) ---------- */
  function tractScalePrior(frames) {
    var G = 240, step = 25;
    var acc = new Float64Array(G), wts = new Float64Array(G);
    frames.forEach(function (f) {
      var sw = 0, sx = 0, sy = 0, sxx = 0, sxy = 0;
      for (var i = 0; i < f.hz.length; i++) {
        if (f.hz[i] > 6000) break;
        var w = f.weight[i];
        var x = Math.log2(i + 1), y = f.db[i];
        sw += w; sx += w * x; sy += w * y; sxx += w * x * x; sxy += w * x * y;
      }
      if (sw < 1e-6) return;
      var mx = sx / sw, my = sy / sw;
      var slope = (sxy - sw * mx * my) / Math.max(1e-6, sxx - sw * mx * mx);
      var intercept = my - slope * mx;
      var det = [];
      var peak = -Infinity;
      for (var p = 0; p < f.hz.length && f.hz[p] <= 6000; p++) {
        var dv = f.db[p] - (intercept + slope * Math.log2(p + 1));
        det.push(dv);
        if (dv > peak) peak = dv;
      }
      if (!det.length) return;
      for (var g = 8; g < G; g++) {
        var hz = g * step;
        if (hz < f.f0 * 0.8 || hz > f.f0 * det.length) continue;
        var hFloat = hz / f.f0 - 1;
        var h0 = Math.max(0, Math.floor(hFloat)), h1 = Math.min(det.length - 1, h0 + 1);
        var frac = clamp(hFloat - h0, 0, 1);
        var val = (det[h0] - peak) * (1 - frac) + (det[h1] - peak) * frac;
        acc[g] += val;
        wts[g] += 1;
      }
    });
    for (var g2 = 0; g2 < G; g2++) if (wts[g2] > 0) acc[g2] /= wts[g2];
    var num = 0, den = 0;
    for (var g3 = Math.round(2200 / step); g3 <= Math.round(5200 / step); g3++) {
      if (wts[g3] < 3) continue;
      var w2 = Math.pow(10, Math.max(-18, acc[g3]) / 20);
      num += g3 * step * w2; den += w2;
    }
    var hiCent = den > 0 ? num / den : 3500;
    var eM = 0, nM = 0, eF = 0, nF = 0;
    for (var gm = Math.round(2400 / step); gm <= Math.round(3400 / step); gm++) if (wts[gm] >= 3) { eM += acc[gm]; nM++; }
    for (var gf = Math.round(3500 / step); gf <= Math.round(4800 / step); gf++) if (wts[gf] >= 3) { eF += acc[gf]; nF++; }
    var diffMF = (nM ? eM / nM : 0) - (nF ? eF / nF : 0);

    var scaleUpper = clamp(1.00 + (hiCent - 3500) / 1650 - 0.020 * diffMF, 0.78, 1.28);
    var f0s = frames.map(function (f) { return f.f0; }).sort(function (a, b) { return a - b; });
    var p20 = f0s[Math.floor(f0s.length * 0.20)] || 180;
    var scaleF0 = clamp(0.94 + 0.20 * Math.log2(clamp(p20, 85, 450) / 150), 0.78, 1.28);
    return clamp(0.62 * scaleUpper + 0.38 * scaleF0, 0.80, 1.28);
  }

  /* ==========================================================================
     Exact Engine Forward Model (Zero-Mismatch with vocal-core & dsp.js #11)
     ========================================================================== */
  function applyHawksMillerBwModel(pairs, timbre) {
    var bwS = clamp(timbre.bwScale || 1, 0.7, 1.5);
    var br = Array.isArray(timbre.bwRatio) ? timbre.bwRatio : null;
    var f1 = pairs[0][0], f2 = pairs[1][0], f3 = pairs[2][0];
    var maleW = clamp((2850 - f3) / 450, 0, 1);
    var b1Min = (50 + 95 / (1 + Math.pow(f1 / 250, 2)) + 0.036 * f1) * bwS * (br && br[0] > 0 ? br[0] : 1);
    var b2Min = (70 + 0.028 * f2) * bwS * (br && br[1] > 0 ? br[1] : 1);
    var b3Min = (85 + 0.020 * f3) * (1 + 0.35 * maleW) * bwS * (br && br[2] > 0 ? br[2] : 1);
    if (pairs[0][1] < b1Min) pairs[0][1] = b1Min;
    if (pairs[1][1] < b2Min) pairs[1][1] = b2Min;
    if (pairs[2][1] < b3Min) pairs[2][1] = b3Min;
    if (pairs[3]) {
      var b4Min = (115 + 0.026 * pairs[3][0]) * (1 + 0.25 * maleW) * bwS;
      if (pairs[3][1] < b4Min) pairs[3][1] = b4Min;
    }
    if (pairs[4]) {
      var b5Min = (170 + 0.036 * pairs[4][0]) * bwS;
      if (pairs[4][1] < b5Min) pairs[4][1] = b5Min;
    }
    if (pairs[5]) {
      var b6Min = (220 + 0.042 * pairs[5][0]) * bwS;
      if (pairs[5][1] < b6Min) pairs[5][1] = b6Min;
    }
  }

  function hpcCoeffsModel(f6) {
    var fc = clamp(2850 * ((f6 || 5200) / 5200), 2500, 3450);
    var A = Math.pow(10, 12.5 / 40), w0 = 2 * Math.PI * fc / SR48;
    var cw0 = Math.cos(w0), sw0 = Math.sin(w0), alpha = sw0 / (2 * 0.56);
    var tsa = 2 * Math.sqrt(A) * alpha;
    var a0 = (A + 1) - (A - 1) * cw0 + tsa;
    return [
      (A * ((A + 1) + (A - 1) * cw0 + tsa)) / a0,
      (-2 * A * ((A - 1) + (A + 1) * cw0)) / a0,
      (A * ((A + 1) + (A - 1) * cw0 - tsa)) / a0,
      (2 * ((A - 1) - (A + 1) * cw0)) / a0,
      ((A + 1) - (A - 1) * cw0 - tsa) / a0
    ];
  }

  function evalTractMagAt(hz, rate, coeff, fgCoeffs, hc) {
    var w = 2 * Math.PI * hz / rate;
    var cw = Math.cos(w), sw = Math.sin(w), c2w = Math.cos(2 * w), s2w = Math.sin(2 * w);
    var g2 = 1;
    for (var i = 0; i < 6; i++) {
      var b = coeff[i * 3], c = coeff[i * 3 + 1], a2 = coeff[i * 3 + 2];
      if (a2 <= 0) continue;
      var dr = 1 - b * cw - c * c2w, di = b * sw + c * s2w;
      g2 *= a2 / (dr * dr + di * di + 1e-18);
    }
    if (fgCoeffs) {
      for (var m = 0; m < 4; m++) {
        var fc = fgCoeffs[m];
        if (!fc) continue;
        var nR = fc[0] + fc[1] * cw + fc[2] * c2w, nI = -(fc[1] * sw + fc[2] * s2w);
        var dR = 1 + fc[3] * cw + fc[4] * c2w, dI = -(fc[3] * sw + fc[4] * s2w);
        g2 *= (nR * nR + nI * nI) / (dR * dR + dI * dI + 1e-18);
      }
    }
    if (hc) {
      var hNr = hc[0] + hc[1] * cw + hc[2] * c2w, hNi = -(hc[1] * sw + hc[2] * s2w);
      var hDr = 1 + hc[3] * cw + hc[4] * c2w, hDi = -(hc[3] * sw + hc[4] * s2w);
      g2 *= (hNr * hNr + hNi * hNi) / (hDr * hDr + hDi * hDi + 1e-18);
    }
    return Math.sqrt(Math.max(1e-24, g2));
  }

  function preparePhoneModel(t, phone, studio, f0Hint) {
    var rate = studio ? SR48 : SR;
    var fid = clamp(Number.isFinite(t.fidelity) ? t.fidelity : 0, 0, 1);
    var fm = NSG.formantsOf(NSG.PHONES[phone], t, rate);
    var pairs = fm.pairs.map(function (p) { return [p[0], p[1]]; });
    var lip = fm.lip || 0;

    // High-pitch jaw opening matching dsp.js highVowelOpening when F0 > 260 Hz
    var hvOpen = Number.isFinite(t.highVowelOpening) ? clamp(t.highVowelOpening, 0, 1) : 0;
    if (hvOpen > 0 && f0Hint > 260 && NSG.PHONES[phone] && NSG.PHONES[phone].t === 'V') {
      var f1Base = pairs[0][0];
      if (studio) {
        var rdEst = Number.isFinite(t.baseRd) ? t.baseRd : 1.05;
        var lift = 0;
        if (f1Base >= 420 && f0Hint > 290 && rdEst < 1.42) {
          var regHi = clamp((f0Hint - 290) / 140, 0, 1);
          var mixGate = clamp((1.42 - rdEst) / 0.35, 0, 1);
          var tgtMix = Math.min(f0Hint * 1.92, f1Base * 1.52, pairs[1][0] * 0.78, 1080);
          lift = Math.max(0, tgtMix - f1Base) * regHi * mixGate;
        } else if (f1Base < 420 && f0Hint * 1.12 > f1Base) {
          var regCl = f0Hint >= 350 ? (0.30 + 0.70 * Math.min(1, (f0Hint - 350) / 180)) : (0.30 * (f0Hint - 260) / 90);
          var tgtCl = Math.min(f0Hint * 1.12, f1Base * 1.62, pairs[1][0] * 0.76);
          lift = Math.max(0, tgtCl - f1Base) * regCl;
        }
        pairs[0][0] = Math.min(pairs[1][0] - 120, f1Base + lift * hvOpen);
      } else if (f0Hint > f1Base) {
        var regOld = f0Hint >= 350 ? (0.25 + 0.75 * Math.min(1, (f0Hint - 350) / 200)) : (0.25 * (f0Hint - 260) / 90);
        var liftOld = Math.max(0, Math.min(f0Hint - f1Base, f1Base * 0.44, pairs[1][0] * 0.80 - f1Base));
        pairs[0][0] = f1Base + liftOld * hvOpen * regOld;
      }
    }

    if (studio && fid < 1) {
      var hmPairs = pairs.map(function (p) { return [p[0], p[1]]; });
      applyHawksMillerBwModel(hmPairs, t);
      for (var bi = 0; bi < 6; bi++) {
        pairs[bi][1] = pairs[bi][1] * fid + hmPairs[bi][1] * (1 - fid);
      }
    }

    var coeff = new Float64Array(18);
    var gainSumDb = 0;
    for (var i = 0; i < 6; i++) {
      var p = pairs[i];
      if (!(p[0] > 20) || p[0] >= rate * 0.5) {
        coeff[i * 3] = 0; coeff[i * 3 + 1] = 0; coeff[i * 3 + 2] = 0;
        continue;
      }
      var r = Math.exp(-Math.PI * p[1] / rate), b = 2 * r * Math.cos(2 * Math.PI * p[0] / rate), c = -r * r;
      var a = Math.max(1e-9, 1 - b - c);
      coeff[i * 3] = b;
      coeff[i * 3 + 1] = c;
      coeff[i * 3 + 2] = a * a;
      gainSumDb += 20 * Math.log10(a);
    }

    var fg = Array.isArray(t.formantGainDb) ? t.formantGainDb : null;
    var fgCoeffs = null;
    if (fg) {
      for (var m = 0; m < 4; m++) {
        var fc = peakingCoeffs(pairs[m][0], pairs[m][1], fg[m] || 0, rate);
        if (fc) {
          if (!fgCoeffs) fgCoeffs = [null, null, null, null];
          fgCoeffs[m] = fc;
        }
      }
    }

    var f6 = pairs[5] ? pairs[5][0] : 5200;
    var f5 = pairs[4] ? pairs[4][0] : 4200;
    var hc = studio ? hpcCoeffsModel(f6) : null;
    var useWideCont = studio && (fid > 0 || Array.isArray(t.hfCoherence));
    var gJoin = useWideCont ? evalTractMagAt(0.5 * (f5 + f6), rate, coeff, fgCoeffs, hc) : 0;

    // Exact Studio lip radiation filter fRad(F1, lip) matching #11
    var fRad = studio ? clamp(5000 + 2.0 * (pairs[0][0] - 450) - 1900 * lip, 3800, 6800) : 0;
    var aRad = studio ? Math.exp(-2 * Math.PI * fRad / SR48) : 0;
    var radNum2 = studio ? (1 - aRad) * (1 - aRad) : 1;
    var radDenB = studio ? 1 + aRad * aRad : 1;
    var rad2A = studio ? 2 * aRad : 0;

    var harm = t.harm || NSG.defaultHarm();
    var s16 = clamp((harm[15] - harm[11]) * INV_LOG2_16_12, -30, 6);
    var tailDb = t.harmTailDb === undefined ? (NSG.TAIL_DB_OCT || -12) : t.harmTailDb;
    var eqCurve = Array.isArray(t.vocalEq) ? t.vocalEq : (studio ? (t.modeBOutEq || t.outEq || null) : (t.outEq || null));

    return {
      studio: !!studio,
      rate: rate,
      fid: fid,
      pairs: pairs,
      f6: f6,
      useWideCont: useWideCont,
      gJoin: gJoin,
      hc: hc,
      coeff: coeff,
      gainSumDb: gainSumDb,
      fgCoeffs: fgCoeffs,
      radNum2: radNum2,
      radDenB: radDenB,
      rad2A: rad2A,
      gl: NSG.sourceFilterOf(t),
      harm: harm,
      s16: s16,
      tailDb: tailDb,
      eqCurve: eqCurve,
      hfCoherence: studio && Array.isArray(t.hfCoherence) ? t.hfCoherence : null,
      tiltDb: t.tiltDb || 0,
      glottalTiltDbOct: t.glottalTiltDbOct || 0,
      pitchTilt: t.pitchTilt || 0,
      refF0: t.refF0 || 220
    };
  }

  function predictedWithModel(frame, m, maxPartials) {
    var effTilt = m.tiltDb + (m.pitchTilt ? m.pitchTilt * clamp(Math.log2(Math.max(40, frame.f0) / m.refF0), -1.5, 1.5) : 0);
    var hzArr = frame.hz, trigArr = m.studio ? frame.trig48 : frame.trig;
    var n = maxPartials ? Math.min(maxPartials, hzArr.length) : hzArr.length;
    var out = new Float64Array(n);
    var coeff = m.coeff, harm = m.harm, h15 = harm[15], gl = m.gl, eqCurve = m.eqCurve, hc = m.hc, fgC = m.fgCoeffs;
    var gTilt = m.glottalTiltDbOct, fid = m.fid, tailDb = m.tailDb, s16 = m.s16, rate = m.rate;
    var lpSq1 = 1 + LP_6K * LP_6K, twoLp = 2 * LP_6K;
    var lpSq48 = 1 + LP_6K_48 * LP_6K_48, twoLp48 = 2 * LP_6K_48;
    var nyq = rate * 0.49;

    for (var i = 0; i < n; i++) {
      var hz = hzArr[i];
      if (hz >= nyq) { out[i] = -120; continue; }
      var tr = trigArr[i], h = i + 1;
      var cw = tr[0], sw = tr[1], c2w = tr[2], s2w = tr[3];
      var l2h = h <= 128 ? LOG2_H[h] : Math.log2(h);

      // 1) Pre-tract harmonic source dB (with C1 continuation above k=16 & 1kHz-pivoted glottalTiltDbOct)
      var dbSrc;
      if (h <= 16) {
        dbSrc = harm[i];
      } else {
        var uOct = l2h - 4;
        dbSrc = h15 + tailDb * uOct + fid * 0.5 * (s16 - tailDb) * (1 - Math.exp(-uOct / 0.5));
      }
      dbSrc += effTilt * l2h;
      if (gTilt) dbSrc += gTilt * Math.log2(Math.max(80, hz) / 1000);
      if (gl) dbSrc += NSG.sourceDbAt(gl, hz, rate);
      if (eqCurve) dbSrc += NSG.outEqDbAt(eqCurve, hz);

      // 2) Vocal tract cascade + formantGainDb peaking biquads + Studio HPC / wideband continuation
      var g2 = 1;
      for (var q = 0; q < 6; q++) {
        var bq = coeff[q * 3], cq = coeff[q * 3 + 1], a2q = coeff[q * 3 + 2];
        if (a2q <= 0) continue;
        var dr = 1 - bq * cw - cq * c2w, di = bq * sw + cq * s2w;
        g2 *= a2q / (dr * dr + di * di + 1e-18);
      }
      if (fgC) {
        for (var fmIdx = 0; fmIdx < 4; fmIdx++) {
          var fc = fgC[fmIdx];
          if (!fc) continue;
          var nR = fc[0] + fc[1] * cw + fc[2] * c2w, nI = -(fc[1] * sw + fc[2] * s2w);
          var dR = 1 + fc[3] * cw + fc[4] * c2w, dI = -(fc[3] * sw + fc[4] * s2w);
          g2 *= (nR * nR + nI * nI) / (dR * dR + dI * dI + 1e-18);
        }
      }

      if (m.studio) {
        var hNr = hc[0] + hc[1] * cw + hc[2] * c2w, hNi = -(hc[1] * sw + hc[2] * s2w);
        var hDr = 1 + hc[3] * cw + hc[4] * c2w, hDi = -(hc[3] * sw + hc[4] * s2w);
        g2 *= (hNr * hNr + hNi * hNi) / (hDr * hDr + hDi * hDi + 1e-18);

        if (m.useWideCont && hz > m.f6) {
          var uHi = clamp((hz - m.f6) / 1400, 0, 1);
          var wHi = uHi * uHi * (3 - 2 * uHi);
          var topTap = hz <= 18000 ? 1 : (hz >= 20000 ? 0 : 0.5 + 0.5 * Math.cos(Math.PI * (hz - 18000) / 2000));
          var gCont = m.gJoin * Math.pow(hz / m.f6, -0.5) * topTap;
          var gCasc = Math.sqrt(Math.max(0, g2));
          var gMix = (1 - wHi) * gCasc + wHi * gCont;
          g2 = gMix * gMix;
        }
        if (fid < 1) {
          var lpGain2 = (1 - LP_6K_48) * (1 - LP_6K_48) / Math.max(1e-9, lpSq48 - twoLp48 * cw);
          var lpBlend = fid + (1 - fid) * Math.sqrt(lpGain2);
          g2 *= lpBlend * lpBlend;
        }
        if (m.hfCoherence) {
          var coh = 1;
          if (hz > 500) {
            if (hz < 1000) {
              var uc = (hz - 500) / 500;
              coh = 1 + (m.hfCoherence[0] - 1) * (uc * uc * (3 - 2 * uc));
            } else {
              coh = NSG.hfCohAt(m.hfCoherence, hz);
            }
          }
          var cohClamped = Math.max(0.02, coh);
          g2 *= cohClamped * cohClamped;
        }
        var radPow = m.radNum2 / Math.max(1e-9, m.radDenB - m.rad2A * cw);
        out[i] = dbSrc + TEN_OVER_LN10 * Math.log(Math.max(1e-24, g2 * (2 - 2 * cw) * radPow));
      } else {
        var lp16 = (1 - LP_6K) * (1 - LP_6K) / Math.max(1e-9, lpSq1 - twoLp * cw);
        out[i] = dbSrc + TEN_OVER_LN10 * Math.log(Math.max(1e-24, g2 * (2 - 2 * cw) * lp16));
      }
    }
    return out;
  }

  var modelStudioMode = false;
  var modelMaxHz = 12000;

  function activePartialsForFrame(frame, maxHz) {
    var hzArr = frame.hz, lim = maxHz || modelMaxHz, n = 0;
    while (n < hzArr.length && hzArr[n] <= lim) n++;
    return Math.max(Math.min(4, hzArr.length), n);
  }

  function differenceErrorOnly(frame, model, nLim) {
    var db = frame.db, wt = frame.weight, n = nLim || model.length;
    var offset = 0, count = 0;
    for (var i = 0; i < n; i++) { var wi = wt[i]; offset += (db[i] - model[i]) * wi; count += wi; }
    if (count <= 1e-6) return 0;
    offset /= count;
    var error = 0;
    for (var j = 0; j < n; j++) {
      var r = db[j] - model[j] - offset, r2 = r * r;
      error += (r2 < 324 ? r2 : 324) * wt[j];
    }
    return error / count;
  }

  function difference(frame, model, nLim) {
    var db = frame.db, wt = frame.weight, n = nLim || model.length;
    var offset = 0, count = 0;
    for (var i = 0; i < n; i++) { offset += (db[i] - model[i]) * wt[i]; count += wt[i]; }
    offset /= Math.max(1e-6, count);
    var residual = new Float64Array(n);
    var error = 0;
    for (var j = 0; j < n; j++) {
      var r = db[j] - model[j] - offset;
      residual[j] = r;
      error += Math.min(324, r * r) * wt[j];
    }
    return { error: error / Math.max(1e-6, count), residual: residual, offset: offset };
  }

  function pitchBucketOf(f0) {
    return f0 > 265 ? Math.round(f0 / 35) * 35 : 0;
  }

  function buildModelMap(t, labels, frames) {
    var map = Object.create(null);
    if (labels && frames) {
      for (var i = 0; i < labels.length; i++) {
        var ph = labels[i], pb = pitchBucketOf(frames[i].f0);
        var key = ph + '@' + pb;
        if (!map[key]) map[key] = preparePhoneModel(t, ph, modelStudioMode, pb);
      }
    } else {
      var buckets = [0];
      if (frames) {
        for (var k = 0; k < frames.length; k++) {
          var b = pitchBucketOf(frames[k].f0);
          if (buckets.indexOf(b) < 0) buckets.push(b);
        }
      }
      for (var bi = 0; bi < buckets.length; bi++) {
        var pb2 = buckets[bi];
        for (var j = 0; j < FIT_PHONES.length; j++) {
          var fp = FIT_PHONES[j];
          map[fp + '@' + pb2] = preparePhoneModel(t, fp, modelStudioMode, pb2);
        }
      }
    }
    return map;
  }

  function matchFrames(frames, t, labels) {
    var total = 0, selected = new Array(frames.length);
    var models = buildModelMap(t, labels, frames);
    var rateLim = modelStudioMode ? Math.min(modelMaxHz, 12500) : Math.min(modelMaxHz, 7200);
    for (var i = 0; i < frames.length; i++) {
      var f = frames[i], pb = pitchBucketOf(f.f0);
      var nLim = activePartialsForFrame(f, rateLim);
      if (labels) {
        var lp = labels[i];
        total += differenceErrorOnly(f, predictedWithModel(f, models[lp + '@' + pb], nLim), nLim);
        selected[i] = lp;
      } else {
        var best = Infinity, bestRaw = 0, label = FIT_PHONES[0];
        for (var pIdx = 0; pIdx < FIT_PHONES.length; pIdx++) {
          var p = FIT_PHONES[pIdx];
          var rawE = differenceErrorOnly(f, predictedWithModel(f, models[p + '@' + pb], nLim), nLim);
          var e = rawE + (RARE_VOWEL_PENALTY[p] || 0);
          if (e < best) { best = e; bestRaw = rawE; label = p; }
        }
        total += bestRaw;
        selected[i] = label;
      }
    }
    return { error: total / Math.max(1, frames.length), labels: selected };
  }

  /* Soft top-3 posterior vowel mixture per frame: eliminates discrete-vowel quantization bleed! */
  function matchFramesSoft(frames, t) {
    var models = buildModelMap(t, null, frames);
    var rateLim = modelStudioMode ? Math.min(modelMaxHz, 12500) : Math.min(modelMaxHz, 7200);
    var labels = new Array(frames.length), softModels = new Array(frames.length), totalErr = 0;
    for (var i = 0; i < frames.length; i++) {
      var f = frames[i], pb = pitchBucketOf(f.f0);
      var nLim = activePartialsForFrame(f, rateLim);
      var cands = [];
      for (var pIdx = 0; pIdx < FIT_PHONES.length; pIdx++) {
        var p = FIT_PHONES[pIdx];
        var pred = predictedWithModel(f, models[p + '@' + pb], nLim);
        var rawE = differenceErrorOnly(f, pred, nLim);
        cands.push({ p: p, e: rawE + (RARE_VOWEL_PENALTY[p] || 0), rawE: rawE, pred: pred });
      }
      cands.sort(function (a, b) { return a.e - b.e; });
      labels[i] = cands[0].p;
      totalErr += cands[0].rawE;
      var e0 = cands[0].e, wSum = 0, weights = [0, 0, 0];
      for (var k = 0; k < 3; k++) {
        weights[k] = Math.exp(-(cands[k].e - e0) / 3.8);
        wSum += weights[k];
      }
      var blended = new Float64Array(nLim);
      for (var j = 0; j < nLim; j++) {
        blended[j] = (weights[0] * cands[0].pred[j] + weights[1] * cands[1].pred[j] + weights[2] * cands[2].pred[j]) / wSum;
      }
      softModels[i] = blended;
    }
    return { error: totalErr / Math.max(1, frames.length), labels: labels, softPreds: softModels };
  }

  function differenceDetilted(frame, model, nLim) {
    var sw = 0, sx = 0, sy = 0, sxx = 0, sxy = 0;
    var n = nLim || model.length, hzArr = frame.hz, wtArr = frame.weight, dbArr = frame.db;
    for (var i = 0; i < n; i++) {
      var w = wtArr[i] * (hzArr[i] <= 4200 ? 1.0 : 0.35);
      if (w <= 0) continue;
      var x = Math.log2(Math.max(80, hzArr[i]) / 1000), y = dbArr[i] - model[i];
      sw += w; sx += w * x; sy += w * y; sxx += w * x * x; sxy += w * x * y;
    }
    if (sw < 1e-6) return { error: 0, slope: 0 };
    var mx = sx / sw, my = sy / sw;
    var vx = sxx - sw * mx * mx, cov = sxy - sw * mx * my;
    var slope = vx > 1e-6 ? clamp(cov / vx, -12, 10) : 0;
    var intercept = my - slope * mx;
    var err = 0;
    for (var j = 0; j < n; j++) {
      var w2 = wtArr[j] * (hzArr[j] <= 4200 ? 1.0 : 0.35);
      var lj = Math.log2(Math.max(80, hzArr[j]) / 1000);
      var r = dbArr[j] - model[j] - (intercept + slope * lj), r2 = r * r;
      err += (r2 < 324 ? r2 : 324) * w2;
    }
    return { error: err / sw + 0.03 * slope * slope, slope: slope };
  }

  function matchFramesDetilted(frames, t, labels) {
    var total = 0, selected = new Array(frames.length), slopes = new Array(frames.length);
    var models = buildModelMap(t, labels, frames);
    var rateLim = modelStudioMode ? Math.min(modelMaxHz, 9500) : Math.min(modelMaxHz, 7000);
    for (var i = 0; i < frames.length; i++) {
      var f = frames[i], pb = pitchBucketOf(f.f0);
      var nLim = activePartialsForFrame(f, rateLim);
      if (labels) {
        var lp = labels[i];
        var d0 = differenceDetilted(f, predictedWithModel(f, models[lp + '@' + pb], nLim), nLim);
        total += d0.error; selected[i] = lp; slopes[i] = d0.slope;
      } else {
        var best = Infinity, label = FIT_PHONES[0], bestSlope = 0;
        for (var pIdx = 0; pIdx < FIT_PHONES.length; pIdx++) {
          var p = FIT_PHONES[pIdx];
          var d = differenceDetilted(f, predictedWithModel(f, models[p + '@' + pb], nLim), nLim);
          var e = d.error + (RARE_VOWEL_PENALTY[p] || 0);
          if (e < best) { best = e; label = p; bestSlope = d.slope; }
        }
        total += best; selected[i] = label; slopes[i] = bestSlope;
      }
    }
    return { error: total / Math.max(1, frames.length), labels: selected, slopes: slopes };
  }

  /* ---------- Formant Bandwidth Prominence & Dynamic Formant Gain Trim ---------- */
  function bandProminence(hzArr, dbArr, weightArr, loHz, hiHz, nLim) {
    var maxP = 0, sumP = 0, cnt = 0, lim = Math.min(nLim || dbArr.length, hzArr.length) - 1;
    for (var i = 1; i < lim; i++) {
      var hz = hzArr[i];
      if (hz < loHz || hz > hiHz || weightArr[i] < 0.5) continue;
      var left = i >= 2 ? 0.5 * (dbArr[i - 1] + dbArr[i - 2]) : dbArr[i - 1];
      var right = i + 2 <= lim ? 0.5 * (dbArr[i + 1] + dbArr[i + 2]) : dbArr[i + 1];
      var prom = Math.max(0, dbArr[i] - 0.5 * (left + right));
      if (prom > maxP) maxP = prom;
      sumP += prom; cnt++;
    }
    return cnt > 0 ? 0.65 * maxP + 0.35 * (sumP / cnt) : 0;
  }

  function fitBandwidthByProminence(train, t, labels) {
    // Only low/mid-F0 frames (<= 295 Hz) have dense enough harmonics to resolve formant bandwidths without aliasing
    var lowIdx = [];
    for (var ti = 0; ti < train.length; ti++) {
      if (train[ti].f0 <= 295) lowIdx.push(ti);
    }
    if (lowIdx.length < 4) {
      t.bwScale = 1.0;
      t.bwRatio = [1, 1, 1];
      return;
    }
    var confW = clamp(lowIdx.length / 18, 0.25, 1.0);
    var sc = NSG.heightScale(t.height) * (t.fScale || 1);
    var bands = [[240, Math.round(920 * sc)], [Math.round(920 * sc), Math.round(2350 * sc)], [Math.round(2350 * sc), Math.round(3850 * sc)]];
    var targetProm = [0, 0, 0], counts = [0, 0, 0];
    var rateLim = modelStudioMode ? Math.min(modelMaxHz, 9500) : 7000;
    lowIdx.forEach(function (idx0) {
      var f = train[idx0];
      var nLim = activePartialsForFrame(f, rateLim);
      for (var b = 0; b < 3; b++) {
        var p = bandProminence(f.hz, f.db, f.weight, bands[b][0], bands[b][1], nLim);
        if (p > 0) { targetProm[b] += p; counts[b]++; }
      }
    });
    for (var b0 = 0; b0 < 3; b0++) targetProm[b0] /= Math.max(1, counts[b0]);
    var targetAll = (targetProm[0] + targetProm[1] + targetProm[2]) / 3;

    var subTrain = lowIdx.map(function (idx0) { return train[idx0]; });
    var subLabels = lowIdx.map(function (idx0) { return labels[idx0]; });

    var bestBw = 1.0, bestLoss = Infinity;
    for (var bw = 0.76; bw <= 1.38; bw += 0.04) {
      t.bwScale = +bw.toFixed(3);
      var modelsBw = buildModelMap(t, subLabels, subTrain);
      var modelProm = [0, 0, 0];
      for (var idx = 0; idx < subTrain.length; idx++) {
        var f = subTrain[idx], pb = pitchBucketOf(f.f0), nLim = activePartialsForFrame(f, rateLim);
        var pred = predictedWithModel(f, modelsBw[subLabels[idx] + '@' + pb], nLim);
        for (var b = 0; b < 3; b++) {
          modelProm[b] += bandProminence(f.hz, pred, f.weight, bands[b][0], bands[b][1], nLim) / Math.max(1, counts[b]);
        }
      }
      var modelAll = (modelProm[0] + modelProm[1] + modelProm[2]) / 3;
      var promLoss = Math.pow(modelAll - targetAll, 2) +
        0.35 * (Math.pow(modelProm[0] - targetProm[0], 2) + Math.pow(modelProm[1] - targetProm[1], 2) + Math.pow(modelProm[2] - targetProm[2], 2)) +
        1.6 * Math.pow(bw - 1.0, 2);
      if (promLoss < bestLoss) { bestLoss = promLoss; bestBw = +bw.toFixed(3); }
    }
    t.bwScale = +(1.0 + (bestBw - 1.0) * confW).toFixed(3);

    var bwRatio = [1, 1, 1];
    t.bwRatio = bwRatio;
    for (var bIdx = 0; bIdx < 3; bIdx++) {
      if (counts[bIdx] < 4) continue;
      var bestR = 1.0, bestDiff = Infinity;
      for (var r = 0.75; r <= 1.32; r += 0.04) {
        bwRatio[bIdx] = +r.toFixed(2);
        var modelsR = buildModelMap(t, subLabels, subTrain);
        var mp = 0;
        for (var idx2 = 0; idx2 < subTrain.length; idx2++) {
          var f2 = subTrain[idx2], pb2 = pitchBucketOf(f2.f0), nLim2 = activePartialsForFrame(f2, rateLim);
          var pred2 = predictedWithModel(f2, modelsR[subLabels[idx2] + '@' + pb2], nLim2);
          mp += bandProminence(f2.hz, pred2, f2.weight, bands[bIdx][0], bands[bIdx][1], nLim2) / counts[bIdx];
        }
        var d = Math.abs(mp - targetProm[bIdx]) + 0.80 * Math.abs(r - 1);
        if (d < bestDiff) { bestDiff = d; bestR = +r.toFixed(2); }
      }
      bwRatio[bIdx] = +(1.0 + (bestR - 1.0) * confW).toFixed(2);
    }
  }

  /* ---------- Joint Unbiased Glottal Source Deconvolution (baseRd, glottalTiltDbOct, tiltDb, harm, harmTailDb) ---------- */
  function fitGlottalSource(train, t, labels) {
    var f0s = train.map(function (f) { return f.f0; });
    var refF0 = +clamp(median(f0s), 65, 760).toFixed(1);
    t.refF0 = refF0;
    t.harm = NSG.defaultHarm();
    t.tiltDb = 0;
    t.glottalTiltDbOct = 0;
    t.pitchTilt = 0;
    t.harmTailDb = -12;

    // 1) Fit chest glottal peak (300*sc Hz) & Hz-axis glottalTiltDbOct + pitchTilt jointly before harm[0..15]
    var bestGlot = 0.15, bestGlotScore = Infinity;
    [0, 0.12, 0.25, 0.42, 0.62, 0.85].forEach(function (gAmt) {
      t.glottal = gAmt;
      var m = matchFramesDetilted(train, t, labels);
      var sc = m.error + 0.15 * Math.pow(gAmt - 0.18, 2);
      if (sc < bestGlotScore) { bestGlotScore = sc; bestGlot = gAmt; }
    });
    t.glottal = bestGlot;

    // 2) Deconvolve vocal tract using soft top-3 vowel mixture to estimate Hz-slope vs k-slope vs pitchTilt
    var softBase = matchFramesSoft(train, t);
    var frameHzSlopes = [], frameOcts = [];
    // Weighted ridge regression on y_{f,k} = a_f + b_hz * log2(f_k/1000) + b_k * log2(k) + b_pt * oct_f * log2(k)
    var gHzList = [];
    for (var fi = 0; fi < train.length; fi++) {
      var fr = train[fi], pred0 = softBase.softPreds[fi], n = pred0.length;
      var sw = 0, sx = 0, sy = 0, sxx = 0, sxy = 0;
      for (var k = 0; k < n; k++) {
        if (fr.hz[k] > Math.min(modelMaxHz, 9500)) break;
        var w = fr.weight[k] * (fr.hz[k] <= 4800 ? 1.0 : 0.45);
        if (w <= 0) continue;
        var x = Math.log2(Math.max(80, fr.hz[k]) / 1000);
        var y = fr.db[k] - pred0[k];
        sw += w; sx += w * x; sy += w * y; sxx += w * x * x; sxy += w * x * y;
      }
      if (sw > 1e-6) {
        var mx = sx / sw, my = sy / sw;
        var vx = sxx - sw * mx * mx, cov = sxy - sw * mx * my;
        var sl = vx > 0.08 ? clamp(cov / (vx + 0.05), -14, 10) : 0;
        gHzList.push(sl);
        frameHzSlopes.push(sl);
        frameOcts.push(clamp(Math.log2(Math.max(40, fr.f0) / refF0), -1.5, 1.5));
      }
    }
    // Split spectral tilt cleanly: 72% into Hz-anchored glottalTiltDbOct (stays at fixed Hz across pitch shifts!),
    // 28% into harmonic-order tiltDb (bounded tightly so H1..H16 never runs away!)
    var medSlope = gHzList.length ? median(gHzList) : 0;
    t.glottalTiltDbOct = +clamp(medSlope * 0.72, -14, 9).toFixed(2);
    t.tiltDb = +clamp(medSlope * 0.28, -4.2, 4.2).toFixed(2);

    if (frameOcts.length >= 8) {
      var mOct = frameOcts.reduce(function (a, b) { return a + b; }, 0) / frameOcts.length;
      var vOct = 0, covOct = 0;
      for (var oi = 0; oi < frameOcts.length; oi++) {
        var dx = frameOcts[oi] - mOct, dy = frameHzSlopes[oi] - medSlope;
        vOct += dx * dx; covOct += dx * dy;
      }
      t.pitchTilt = vOct > 0.30 ? +clamp(covOct / (vOct + 0.25) * 0.60, -4.5, 4.5).toFixed(2) : 0;
    }

    // 3) Estimate modal baseRd from vocal-tract-deconvolved H1*-H2* (only frames where F1 is safely separated from H1)
    var softWithTilt = matchFramesSoft(train, t);
    var h1h2Res = [];
    for (var ri = 0; ri < train.length; ri++) {
      var rf = train[ri], rPred = softWithTilt.softPreds[ri];
      if (rPred.length >= 2 && rf.weight[0] >= 0.75 && rf.weight[1] >= 0.75) {
        // Predicted H1-H2 includes defaultHarm()[0] - defaultHarm()[1] = +12 dB pre-rad + glottalTilt + tract
        var obsDiff = rf.db[0] - rf.db[1];
        var modDiff = rPred[0] - rPred[1];
        // Deconvolved H1*-H2* relative to default -12 dB/oct (+12 dB pre-rad):
        var h1h2Star = 12.0 + (obsDiff - modDiff);
        var lbl = softWithTilt.labels[ri];
        var f1Approx = (NSG.PHONES[lbl] ? NSG.PHONES[lbl].f[0] : 500) * (t.fScale || 1);
        // Downweight/skip frames where H1 sits directly atop a narrow F1 resonance (high soprano bias guard)
        if (Math.abs(rf.f0 - f1Approx) > rf.f0 * 0.22 || rf.f0 < 320) {
          h1h2Res.push(h1h2Star);
        }
      }
    }
    var medH1H2Star = h1h2Res.length >= 3 ? median(h1h2Res) : 11.0;
    t.baseRd = +clamp(1.05 + 0.082 * (medH1H2Star - 11.0), 0.55, 2.15).toFixed(3);

    // 4) Unbiased L2-shrunk harm[0..15] residual (anchored to full-band weighted mean, NEVER raw H1 bin r0!)
    var harmRes = Array.from({ length: 16 }, function () { return []; });
    var tailSlopes = [];
    for (var hi2 = 0; hi2 < train.length; hi2++) {
      var hf = train[hi2], hPred = softWithTilt.softPreds[hi2];
      var diff = difference(hf, hPred, hPred.length);
      for (var h = 0; h < Math.min(16, diff.residual.length); h++) {
        if (hf.weight[h] >= 0.65) harmRes[h].push(diff.residual[h]);
      }
      // Measure coherent harmonic residual slope above k=16 for harmTailDb (ignore noise-dominated partials!)
      if (diff.residual.length >= 20) {
        var rAnchorSum = 0, rAnchorCnt = 0;
        for (var ha = 11; ha < Math.min(16, diff.residual.length); ha++) {
          if (hf.weight[ha] >= 0.60 && hf.coh[ha] >= 0.55) { rAnchorSum += diff.residual[ha]; rAnchorCnt++; }
        }
        if (rAnchorCnt >= 2) {
          var rAnchor = rAnchorSum / rAnchorCnt;
          var tsW = 0, tsX = 0, tsY = 0, tsXX = 0, tsXY = 0;
          for (var hk = 16; hk < diff.residual.length; hk++) {
            var wk = hf.weight[hk];
            if (wk < 0.72 || hf.coh[hk] < 0.65) continue;
            var xk = (hk + 1 <= 128 ? LOG2_H[hk + 1] : Math.log2(hk + 1)) - 3.85;
            var yk = diff.residual[hk] - rAnchor;
            tsW += wk; tsX += wk * xk; tsY += wk * yk; tsXX += wk * xk * xk; tsXY += wk * xk * yk;
          }
          if (tsW >= 2.5) {
            var mxT = tsX / tsW, myT = tsY / tsW, vxT = tsXX - tsW * mxT * mxT;
            if (vxT > 0.08) tailSlopes.push(clamp((tsXY - tsW * mxT * myT) / (vxT + 0.08), -14, 4));
          }
        }
      }
    }

    var rawMed = harmRes.map(function (arr, kIdx) {
      if (arr.length < 3) return 0;
      var shrink = arr.length >= 8 ? 0.65 : 0.40;
      // Stronger shrinkage on H1 (k=0) so F1 proximity never shifts the entire H2..H16 table!
      if (kIdx === 0) shrink *= 0.65;
      return clamp(median(arr) * shrink, -5.5, 5.5);
    });
    // Remove residual log-harmonic linear trend from rawMed[0..15] into tiltDb so harm[0..15] captures pure pulse shape
    var sW = 0, sX = 0, sY = 0, sXX = 0, sXY = 0;
    for (var k2 = 0; k2 < 16; k2++) {
      if (harmRes[k2].length < 3) continue;
      var lx = LOG2_H[k2 + 1], ly = rawMed[k2];
      sW += 1; sX += lx; sY += ly; sXX += lx * lx; sXY += lx * ly;
    }
    if (sW >= 5) {
      var mX = sX / sW, mY = sY / sW, vX = sXX - sW * mX * mX;
      var dSlope = vX > 0.1 ? clamp((sXY - sW * mX * mY) / vX, -2.5, 2.5) : 0;
      t.tiltDb = +clamp(t.tiltDb + dSlope * 0.7, -5.5, 5.5).toFixed(2);
      for (var k3 = 0; k3 < 16; k3++) rawMed[k3] -= dSlope * LOG2_H[k3 + 1];
    }

    // Smooth higher harmonics k >= 4 while keeping H1..H4 glottal pulse contrast crisp
    var smoothed = rawMed.slice();
    for (var k4 = 3; k4 < 15; k4++) {
      smoothed[k4] = 0.25 * rawMed[k4 - 1] + 0.50 * rawMed[k4] + 0.25 * rawMed[k4 + 1];
    }
    smoothed[15] = 0.35 * rawMed[14] + 0.65 * rawMed[15];

    var h0Anchor = clamp(smoothed[0], -3.8, 3.8);
    var baseHarm = NSG.defaultHarm();
    var newHarm = [0];
    for (var hIdx = 1; hIdx < 16; hIdx++) {
      var dVal = clamp(smoothed[hIdx] - h0Anchor, -7.5, 7.5);
      var val = baseHarm[hIdx] + dVal;
      newHarm.push(+clamp(Math.round(val * 10) / 10, -58, 3));
    }
    t.harm = newHarm;

    var s16Local = (newHarm[15] - newHarm[11]) * INV_LOG2_16_12;
    var baseTail = clamp(s16Local, -20, -9);
    if (tailSlopes.length >= 4) {
      t.harmTailDb = +clamp(0.45 * baseTail + 0.55 * (-12 + median(tailSlopes) * 0.65), -24, -8.5).toFixed(1);
    } else {
      t.harmTailDb = +clamp(0.5 * (-12) + 0.5 * baseTail, -20, -9).toFixed(1);
    }
  }

  /* ---------- Fit Dynamic Formant Peak Gains formantGainDb[0..3] ---------- */
  function fitFormantGainDb(train, t) {
    var fg = [0, 0, 0, 0];
    t.formantGainDb = fg;
    var regW = 0.045;
    for (var pass = 0; pass < 2; pass++) {
      var stepDb = pass === 0 ? 1.8 : 0.8;
      var labels = matchFrames(train, t).labels;
      for (var m = 0; m < 4; m++) {
        var curVal = fg[m], bestVal = curVal;
        var baseErr = matchFrames(train, t, labels).error + regW * curVal * curVal;
        [-2, -1, 1, 2].forEach(function (mul) {
          var cand = +clamp(curVal + mul * stepDb, -7.5, 7.5).toFixed(2);
          fg[m] = cand;
          var e = matchFrames(train, t, labels).error + regW * cand * cand;
          if (e + 0.008 < baseErr) { baseErr = e; bestVal = cand; }
        });
        fg[m] = bestVal;
      }
    }
  }

  /* ---------- Wideband hfCoherence[0..15], noiseEq[0..31], and Calibrated breath ---------- */
  function fitWidebandCoherenceAndNoise(frames, silenceInfo, rate, t) {
    var hasWide = rate >= 32000;
    var cohBins = Array.from({ length: 16 }, function () { return []; });
    var noiseBins = Array.from({ length: 32 }, function () { return []; });
    var midAperiodicRatios = [];
    var silPow = silenceInfo.silencePow, silBinHz = silenceInfo.binHz;
    var maxAnalyzeHz = rate * 0.45;

    frames.forEach(function (f) {
      // Midrange harmonic reference power (300..3200 Hz)
      var refDbSum = 0, refCnt = 0;
      var hPowMid = 0, nPowMid = 0;
      var rms2 = f.rms * f.rms;
      for (var k = 0; k < f.hz.length; k++) {
        var fk = f.hz[k];
        if (fk >= 300 && fk <= 3200 && f.weight[k] > 0.3) {
          refDbSum += f.db[k]; refCnt++;
        }
        var silIdx = clamp(Math.round(fk / silBinHz), 0, silPow.length - 1);
        var absHarmPow = Math.pow(10, f.db[k] / 10) * rms2;
        var absNoisePow = Math.pow(10, f.noiseDb[k] / 10) * rms2;
        var floorPow = silPow[silIdx] * (f.f0 / Math.max(20, silBinHz * 2));
        var snrOk = (absHarmPow + absNoisePow) > Math.max(floorPow * 4.5, 1e-16);

        if (fk >= 1100 && fk <= Math.min(6800, maxAnalyzeHz) && snrOk) {
          var cleanN = Math.max(0, absNoisePow - floorPow * 1.15);
          hPowMid += absHarmPow;
          nPowMid += cleanN;
        }
        if (hasWide && fk >= 900 && fk <= maxAnalyzeHz && snrOk) {
          var ci = clamp(Math.round(Math.log(Math.max(1000, fk) / 1000) / Math.log(18) * 15), 0, 15);
          // Subtract silence floor from noise before computing true vocal coherence
          var netNPow = Math.max(0, absNoisePow - floorPow * 1.15);
          var netHPow = Math.max(0, absHarmPow - 0.35 * netNPow);
          var trueCoh = Math.sqrt(netHPow / Math.max(1e-24, netHPow + netNPow));
          cohBins[ci].push(clamp(trueCoh, 0.08, 0.995));
        }
      }
      if (hPowMid > 1e-16) {
        midAperiodicRatios.push(clamp(nPowMid / (hPowMid + nPowMid), 0, 0.85));
      }
      if (refCnt < 2) return;
      var refDb = refDbSum / refCnt;

      // Interpolate clean noise spectral density onto 32-pt noiseEq grid (100..18000 Hz)
      for (var ni = 0; ni < 32; ni++) {
        var nhz = NSG.noiseEqHz(ni);
        if (nhz < f.f0 * 0.85 || nhz > maxAnalyzeHz) continue;
        var hFloat = nhz / f.f0 - 1.5;
        var k0 = clamp(Math.floor(hFloat), 0, f.noiseDb.length - 1);
        var k1 = Math.min(f.noiseDb.length - 1, k0 + 1);
        var fr = clamp(hFloat - k0, 0, 1);
        // Convert per-f0 slot noise dB to 100-Hz density dB (-10*log10(f0/100)) so pitch doesn't tilt noiseEq!
        var densOffset = -10 * Math.log10(Math.max(50, f.f0) / 100);
        var nVal = f.noiseDb[k0] * (1 - fr) + f.noiseDb[k1] * fr + densOffset;
        var silIdx2 = clamp(Math.round(nhz / silBinHz), 0, silPow.length - 1);
        var absNPow2 = Math.pow(10, (nVal - densOffset) / 10) * rms2;
        var floorPow2 = silPow[silIdx2] * (f.f0 / Math.max(20, silBinHz * 2));
        if (absNPow2 > floorPow2 * 2.5) {
          noiseBins[ni].push(clamp(nVal - refDb, -62, 12));
        }
      }
    });

    // 1) Calibrated breathiness (0.010..0.30): directly proportional to wideband 1.1-6.8kHz aperiodic ratio!
    if (midAperiodicRatios.length >= 4) {
      var medAp = median(midAperiodicRatios);
      var estBr = 0.011 + 0.56 * Math.pow(clamp(medAp, 0, 0.65), 0.78);
      t.breath = +clamp(estBr, 0.010, 0.30).toFixed(3);
    }

    if (!hasWide) return;

    // 2) 16-band hfCoherence (1..18 kHz)
    var coh = new Float64Array(16);
    var lastValidCoh = 0.88;
    for (var i = 0; i < 16; i++) {
      if (cohBins[i].length >= 3) {
        lastValidCoh = median(cohBins[i]);
        coh[i] = lastValidCoh;
      } else {
        // Above effective voice bandwidth, taper gently
        lastValidCoh = Math.max(0.18, lastValidCoh * 0.90);
        coh[i] = lastValidCoh;
      }
    }
    var cohSm = new Array(16);
    for (var j = 0; j < 16; j++) {
      var cL = coh[Math.max(0, j - 1)], cM = coh[j], cR = coh[Math.min(15, j + 1)];
      cohSm[j] = +clamp(0.22 * cL + 0.56 * cM + 0.22 * cR, 0.08, 0.99).toFixed(3);
    }
    t.hfCoherence = cohSm;

    // 3) 32-band noiseEq (100..18000 Hz, 0-dB anchored on 1..4 kHz mean!)
    var rawNoise = new Float64Array(32);
    var hasValidNoise = 0, firstN = -1, lastN = -1;
    for (var nb = 0; nb < 32; nb++) {
      if (noiseBins[nb].length >= 3) {
        rawNoise[nb] = median(noiseBins[nb]);
        if (firstN < 0) firstN = nb;
        lastN = nb;
        hasValidNoise++;
      }
    }
    if (hasValidNoise >= 6) {
      for (var nb1 = 0; nb1 < firstN; nb1++) rawNoise[nb1] = rawNoise[firstN];
      for (var nb2 = firstN + 1; nb2 <= lastN; nb2++) {
        if (noiseBins[nb2].length < 3) rawNoise[nb2] = rawNoise[nb2 - 1];
      }
      for (var nb3 = lastN + 1; nb3 < 32; nb3++) {
        rawNoise[nb3] = rawNoise[nb3 - 1] - 2.2;
      }
      var nHz = Array.from({ length: 32 }, function (_, idx) { return NSG.noiseEqHz(idx); });
      var smNoise = gaussSmoothLog(rawNoise, nHz, 0.38);
      var anchorSum = 0, anchorCnt = 0;
      for (var na = 0; na < 32; na++) {
        if (nHz[na] >= 1000 && nHz[na] <= 4000) { anchorSum += smNoise[na]; anchorCnt++; }
      }
      var anchorMean = anchorCnt > 0 ? anchorSum / anchorCnt : 0;
      t.noiseEq = Array.from(smNoise, function (v) {
        return +clamp(v - anchorMean, -32, 14).toFixed(2);
      });
    }
  }

  /* ---------- Vowel-Decoupled Speaker Source Residual (sourceEq, ±4.5 dB smooth) ---------- */
  function computeSourceEq(train, t) {
    var tNoSrc = NSG.cloneTimbre(t);
    delete tNoSrc.sourceEq;
    var soft = matchFramesSoft(train, tNoSrc);
    var bins = Array.from({ length: 32 }, function () { return []; });
    for (var i = 0; i < train.length; i++) {
      var f = train[i], pred = soft.softPreds[i];
      var diff = difference(f, pred, pred.length);
      for (var k = 0; k < pred.length; k++) {
        var hz = f.hz[k];
        if (f.weight[k] < 0.70 || hz < 90 || hz > 7600) continue;
        var b = Math.round(Math.log(hz / 100) / Math.log(76) * 31);
        if (b >= 0 && b < 32) bins[b].push(diff.residual[k]);
      }
    }
    var srcHz = Array.from({ length: 32 }, function (_, idx) { return 100 * Math.pow(76, idx / 31); });
    var raw = new Float64Array(32);
    for (var j = 0; j < 32; j++) {
      if (bins[j].length >= 4) {
        var med = median(bins[j]);
        var iqr = quantile(bins[j], 0.75) - quantile(bins[j], 0.25);
        // Downweight high-variance vowel F1/F2 bands (350..2500 Hz) so vowel bleed cannot enter sourceEq!
        var isVowelBand = srcHz[j] >= 350 && srcHz[j] <= 2500;
        var varShrink = isVowelBand ? 0.30 / (1 + Math.pow(iqr / 5.5, 2)) : 0.55 / (1 + Math.pow(iqr / 8.0, 2));
        raw[j] = med * varShrink;
      }
    }
    var sm = gaussSmoothLog(raw, srcHz, 0.42);
    return Array.from(sm, function (v) {
      return +clamp(v, -6, 6).toFixed(2);
    });
  }

  /* ---------- Closed-Loop Calibration Notes (Isolated with Rests to Prevent Cross-Note Coarticulation!) ---------- */
  function calibration(train, labels) {
    var sorted = train.map(function (f, i) { return { frame: f, phone: labels[i] }; })
      .sort(function (a, b) { return a.frame.f0 - b.frame.f0; });
    var count = Math.min(28, sorted.length), target = [], synth = [], notes = [];
    // Tempo 120 BPM -> 1 beat = 0.50s. Note dur = 0.50 beat (0.25s), spacing = 0.68 beat (0.34s, 90ms rest gap!)
    for (var i = 0; i < count; i++) {
      var item = sorted[Math.floor((i + 0.5) * sorted.length / count)], f = item.frame;
      var pitch = 69 + 12 * Math.log2(f.f0 / 440);
      notes.push({
        id: 'cal' + i, start: +(i * 0.68).toFixed(4), dur: 0.50, pitch: pitch,
        lyric: item.phone, phones: [item.phone], vel: 96, vibrato: { enabled: false }
      });
      target.push({ center: f.time, f0: f.f0, rms: f.rms });
      synth.push({ center: +(i * 0.34 + 0.135).toFixed(4), f0: f.f0 });
    }
    return {
      score: { tempo: 120, tempos: [{ beat: 0, bpm: 120 }], lang: 'zh', tracks: [{ id: 'v', type: 'vocal', lang: 'zh', notes: notes }] },
      target: target, synth: synth
    };
  }

  /* ---------- True-Envelope / Gaussian-Smoothed Calibration Spectrum with SNR Tracking ---------- */
  function calibrationSpectrum(pcm, rate, windows, centers, silenceInfo) {
    var size = rate > 24000 ? 4096 : 1024, binHz = rate / size, half = size >> 1;
    var bh = getBlackmanHarris(rate > 24000 ? 2048 : 1024), wLen = bh.w.length;
    var re = new Float64Array(size), im = new Float64Array(size);
    var bands = centers.map(function () { return []; });
    var snrBands = centers.map(function () { return []; });
    var noise = [];
    var normCoh2 = 2 / (bh.sum * bh.sum);
    var silPow = silenceInfo ? silenceInfo.silencePow : null;
    var silBinHz = silenceInfo ? silenceInfo.binHz : binHz;

    windows.forEach(function (fr) {
      var start = Math.round(fr.center * rate) - (wLen >> 1);
      if (start < 0 || start + wLen > pcm.length) return;
      re.fill(0); im.fill(0);
      for (var i = 0; i < wLen; i++) re[i] = pcm[start + i] * bh.w[i];
      NSG.fft(re, im);

      var pow = new Float64Array(half + 1), harm = 0, gap = 0;
      for (var k = 1; k <= half; k++) {
        var p = (re[k] * re[k] + im[k] * im[k]) * normCoh2;
        pow[k] = p;
        if (rate === SR && k * binHz >= 700 && k * binHz <= 3500) {
          var order = k * binHz / fr.f0, dist = Math.abs(order - Math.round(order));
          if (dist < 0.18) harm += p;
          else if (dist > 0.32) gap += p;
        }
      }
      if (harm > 0 && gap > 0) noise.push(10 * Math.log10(gap / harm));

      // Pitch-bridging Gaussian kernel (eliminates harmonic comb ripple at high F0!)
      var rawDb = new Float64Array(centers.length);
      var rawSnr = new Float64Array(centers.length);
      for (var b = 0; b < centers.length; b++) {
        var hz = centers[b];
        var halfBw = Math.max(hz * 0.105, fr.f0 * 0.68);
        var kLo = clamp(Math.floor((hz - halfBw * 1.9) / binHz), 1, half);
        var kHi = clamp(Math.ceil((hz + halfBw * 1.9) / binHz), kLo, half);
        var num = 0, den = 0, fNum = 0;
        for (var kb = kLo; kb <= kHi; kb++) {
          var u = (kb * binHz - hz) / halfBw;
          var w = Math.exp(-0.5 * u * u);
          num += pow[kb] * w;
          den += w;
          if (silPow) {
            var si = clamp(Math.round(kb * binHz / silBinHz), 0, silPow.length - 1);
            fNum += silPow[si] * w;
          }
        }
        var bPow = den > 0 ? num / den : 1e-30;
        var fPow = (silPow && den > 0) ? fNum / den : 0;
        rawDb[b] = 10 * Math.log10(Math.max(1e-30, bPow));
        rawSnr[b] = fPow > 1e-30 ? 10 * Math.log10(Math.max(1e-30, bPow) / fPow) : 40;
      }

      var ref = 0, nRef = 0;
      for (var rIdx = 0; rIdx < centers.length; rIdx++) {
        if (centers[rIdx] >= 300 && centers[rIdx] <= 3000) { ref += rawDb[rIdx]; nRef++; }
      }
      ref /= Math.max(1, nRef);
      for (var b2 = 0; b2 < centers.length; b2++) {
        var chz = centers[b2];
        if (chz >= fr.f0 * 0.78 && chz <= rate * 0.475) {
          bands[b2].push(Math.max(-64, rawDb[b2] - ref));
          snrBands[b2].push(rawSnr[b2]);
        }
      }
    });
    return { bands: bands, snrBands: snrBands, noise: noise.length ? median(noise) : null };
  }

  /* ---------- Vowel-Decoupled & SNR-Gated Closed-Loop EQ Calibration ---------- */
  function calibrateEq(t, cal, pcm, rate, hd, silenceInfo, vowelDiversity) {
    var count = hd ? 64 : NSG.OUT_EQ.n;
    var centers = Array.from({ length: count }, function (_, i) {
      return hd ? NSG.vocalEqHz(i) : NSG.outEqHz(i);
    });
    var target = calibrationSpectrum(pcm, rate, cal.target, centers, silenceInfo);
    function measure() {
      var result = NSG.DSP.render(cal.score, t, { hd: hd, autoExpress: false });
      return calibrationSpectrum(result.pcm, result.sr, cal.synth, centers, null);
    }

    if (hd) {
      var zero64 = centers.map(function () { return 0; });
      t.vocalEq = zero64;
      t.modeBOutEq = zero64;
      var refMeas = measure();
      var upperLevels = [];
      centers.forEach(function (hz, i) {
        if (hz < 6000 || hz > Math.min(rate * 0.42, 13500) || target.bands[i].length < 3) return;
        var medTgt = median(target.bands[i]);
        var medSnr = target.snrBands[i].length ? median(target.snrBands[i]) : 20;
        if (medTgt > -44 && medSnr > 6) {
          upperLevels.push(medTgt - median(refMeas.bands[i]));
        }
      });
      if (upperLevels.length >= 3) {
        t.modeBHigh = +clamp(0.32 * Math.pow(10, median(upperLevels) / 22), 0.08, 0.72).toFixed(3);
      } else {
        // Bandlimited source (<6 kHz): restrain synthetic upper harmonics so resynthesis matches dark character cleanly
        t.modeBHigh = 0.12;
      }
    }

    var eq = centers.map(function () { return 0; });
    var best = eq.slice(), bestError = Infinity, firstError = 0;
    var maxPass = hd ? 5 : 4;
    var eqMin = hd ? (t.modeBHigh <= 0.16 ? -20 : -28) : -30, eqMax = hd ? 15 : 16;

    // Precompute per-band SNR & bandlimit confidence from target recording
    var bandGate = centers.map(function (hz, i) {
      if (target.bands[i].length < 2) return 0;
      var medLvl = median(target.bands[i]);
      var medSnr = target.snrBands[i].length ? median(target.snrBands[i]) : 25;
      var snrW = clamp((medSnr - 4.5) / 10, 0, 1);
      // Do not boost dead/bandlimited bins below -44 dB rel midrange!
      var lvlW = clamp((medLvl + 46) / 14, 0, 1);
      var hfTap = (hd && hz > 14000) ? clamp(1 - (hz - 14000) / 6500, 0.12, 1) : 1;
      return snrW * (0.25 + 0.75 * lvlW) * hfTap;
    });

    for (var pass = 0; pass < maxPass; pass++) {
      if (hd) { t.vocalEq = eq; t.modeBOutEq = eq; }
      else { delete t.vocalEq; t.outEq = eq; }

      var have = measure(), total = 0, used = 0;
      var rawRes = new Float64Array(count);
      var validMask = new Uint8Array(count);
      var iqrArr = new Float64Array(count);

      for (var i = 0; i < count; i++) {
        var a = target.bands[i], b = have.bands[i];
        if (a.length < 2 || a.length !== b.length) continue;
        var diffs = a.map(function (v, j) { return v - b[j]; });
        var mid = median(diffs), sum = 0;
        for (var j = 0; j < diffs.length; j++) sum += clamp(diffs[j] - mid, -8, 8);
        var d = mid + sum / diffs.length;
        iqrArr[i] = quantile(diffs, 0.75) - quantile(diffs, 0.25);

        // Prevent positive EQ boost on ultrasonic / bandlimited noise floor!
        var medTgtLvl = median(a);
        if (d > 0 && (medTgtLvl < -40 || bandGate[i] < 0.35)) {
          d *= clamp((medTgtLvl + 46) / 10, 0, 1) * bandGate[i];
        } else {
          d *= (0.35 + 0.65 * bandGate[i]);
        }

        rawRes[i] = d;
        validMask[i] = 1;
        if (!hd || centers[i] <= 13500) { total += d * d; used++; }
      }

      var error = Math.sqrt(total / Math.max(1, used));
      if (!pass) firstError = error;
      if (error >= bestError - 0.01) break;
      bestError = error; best = eq.slice();

      var firstValid = -1, lastValid = -1;
      for (var vi = 0; vi < count; vi++) {
        if (validMask[vi]) { if (firstValid < 0) firstValid = vi; lastValid = vi; }
      }
      if (firstValid < 0) break;
      for (var fillL = 0; fillL < firstValid; fillL++) rawRes[fillL] = rawRes[firstValid] * 0.75;
      for (var fillM = firstValid + 1; fillM <= lastValid; fillM++) {
        if (!validMask[fillM]) rawRes[fillM] = rawRes[fillM - 1];
      }
      for (var fillR = lastValid + 1; fillR < count; fillR++) rawRes[fillR] = rawRes[fillR - 1] * 0.85;

      // Decompose cumulative EQ candidate into Broadband (>=1.5 oct FWHM) + Fine Detail (~0.35 oct)
      // Suppress fine detail inside the 320..2650 Hz vowel F1/F2 articulation band so NO single vowel peak bleeds into static EQ!
      var candEq = new Float64Array(count);
      for (var ci = 0; ci < count; ci++) candEq[ci] = eq[ci] + clamp(rawRes[ci] * 0.72, -10, 10);

      var broadEq = gaussSmoothLog(candEq, centers, 0.82);
      var fineEq = gaussSmoothLog(candEq, centers, 0.17);
      var divFactor = clamp(((vowelDiversity || 5) - 2) / 6, 0.15, 1.0);

      var nextEq = new Array(count);
      for (var k = 0; k < count; k++) {
        var hzK = centers[k];
        var detail = fineEq[k] - broadEq[k];
        // Smooth cosine notch on detail weight across 260..2850 Hz vowel articulation zone
        var wVowelZone = 0;
        if (hzK > 240 && hzK < 3100) {
          if (hzK < 400) {
            var uIn = (hzK - 240) / 160;
            wVowelZone = uIn * uIn * (3 - 2 * uIn);
          } else if (hzK <= 2450) {
            wVowelZone = 1;
          } else {
            var uOut = (3100 - hzK) / 650;
            wVowelZone = uOut * uOut * (3 - 2 * uOut);
          }
        }
        var varDamp = 1 / (1 + Math.pow(iqrArr[k] / 6.5, 2));
        var detailKeep = (1 - wVowelZone) * 0.88 + wVowelZone * (0.14 * divFactor * varDamp);
        var val = broadEq[k] + detail * detailKeep;
        nextEq[k] = +clamp(val, eqMin, eqMax).toFixed(2);
      }

      // Cap 350..2600 Hz vowel-band peak-to-valley swing to <= 4.8 dB to guarantee crisp /a,i,u,e,o/ intelligibility!
      var vSum = 0, vCnt = 0, vMin = Infinity, vMax = -Infinity;
      for (var vk = 0; vk < count; vk++) {
        if (centers[vk] >= 350 && centers[vk] <= 2600) {
          vSum += nextEq[vk]; vCnt++;
          if (nextEq[vk] < vMin) vMin = nextEq[vk];
          if (nextEq[vk] > vMax) vMax = nextEq[vk];
        }
      }
      if (vCnt > 0 && (vMax - vMin) > 4.6) {
        var vMean = vSum / vCnt, shrinkV = 4.6 / (vMax - vMin);
        for (var vk2 = 0; vk2 < count; vk2++) {
          var vHz = centers[vk2];
          if (vHz > 260 && vHz < 3100) {
            var blendV = vHz < 350 ? (vHz - 260) / 90 : (vHz > 2600 ? (3100 - vHz) / 500 : 1);
            var compressed = vMean + (nextEq[vk2] - vMean) * shrinkV;
            nextEq[vk2] = +(nextEq[vk2] + (compressed - nextEq[vk2]) * blendV).toFixed(2);
          }
        }
      }

      // Smooth adjacent step limit (<= 3.8 dB per bin, zero sawtooth ringing)
      for (var sIdx = 1; sIdx < count; sIdx++) {
        nextEq[sIdx] = +clamp(nextEq[sIdx], nextEq[sIdx - 1] - 3.8, nextEq[sIdx - 1] + 3.8).toFixed(2);
      }
      eq = nextEq;
    }

    if (hd) {
      t.vocalEq = best;
      t.modeBOutEq = best.slice();
    } else {
      t.outEq = best;
    }
    return { before: +firstError.toFixed(2), after: +bestError.toFixed(2), noise: target.noise };
  }

  /* ---------- Pitch Texture (Continuous Vibrato Contour, Jitter & Shimmer) ---------- */
  function fitPitchTexture(pcm, rate, t) {
    var yinWin = Math.round(rate * 0.040) & ~1;
    var hop = Math.round(rate * 0.010);
    var nFrames = Math.floor((pcm.length - yinWin) / hop);
    if (nFrames < 35) return;

    // Limit scan to up to 35 seconds for fast deterministic execution on 3-minute songs
    var maxScanFrames = Math.min(nFrames, 3500);
    var stride = nFrames > maxScanFrames ? Math.floor(nFrames / maxScanFrames) : 1;
    var track = [];
    var maxRms = 0;
    for (var i = 0; i < nFrames; i += stride) {
      var off = i * hop;
      var sq = 0;
      for (var s = 0; s < yinWin; s += 2) sq += pcm[off + s] * pcm[off + s];
      var rms = Math.sqrt(sq / (yinWin >> 1));
      if (rms > maxRms) maxRms = rms;
      track.push({ off: off, time: off / rate, rms: rms, f0: 0, period: 0, clarity: 0 });
    }
    var rmsGate = maxRms * 0.045;
    for (var ti = 0; ti < track.length; ti++) {
      if (track[ti].rms < rmsGate) continue;
      var p = yinPitch(pcm, track[ti].off, yinWin, rate, 58, 1080);
      if (p && p.clarity >= 0.78) {
        track[ti].f0 = p.f0;
        track[ti].period = p.period;
        track[ti].clarity = p.clarity;
      }
    }

    // 1) Cycle-to-cycle Jitter & Shimmer on high-clarity steady nuclei
    var jitters = [], shimmers = [];
    for (var ji = 2; ji < track.length - 2; ji++) {
      var tr = track[ji];
      if (tr.clarity < 0.88 || tr.period < 12) continue;
      var prevF = track[ji - 1].f0, nextF = track[ji + 1].f0;
      if (!(prevF > 0 && nextF > 0) || Math.abs(nextF - prevF) / tr.f0 > 0.03) continue;

      var per = Math.round(tr.period), baseOff = tr.off;
      if (baseOff + per * 6 + 4 >= pcm.length) continue;
      var cycPeriods = [], cycRms = [];
      var curPos = baseOff;
      for (var c = 0; c < 5; c++) {
        var rLag = Math.max(2, Math.ceil(per * 0.08));
        var bestC = -1, bestL = per;
        for (var dl = -rLag; dl <= rLag; dl++) {
          var lg = per + dl;
          if (lg < 8 || curPos + lg * 2 >= pcm.length) continue;
          var xy = 0, xx = 0, yy = 0;
          for (var m = 0; m < per; m++) {
            var a = pcm[curPos + m], b = pcm[curPos + lg + m];
            xy += a * b; xx += a * a; yy += b * b;
          }
          var cc = xy / Math.sqrt(xx * yy + 1e-24);
          if (cc > bestC) { bestC = cc; bestL = lg; }
        }
        if (bestC < 0.86) break;
        var sqC = 0;
        for (var m2 = 0; m2 < bestL; m2++) sqC += pcm[curPos + m2] * pcm[curPos + m2];
        cycPeriods.push(bestL);
        cycRms.push(Math.sqrt(sqC / bestL));
        curPos += bestL;
      }
      if (cycPeriods.length === 5) {
        for (var ci2 = 1; ci2 < 4; ci2++) {
          jitters.push(Math.abs(cycPeriods[ci2 + 1] + cycPeriods[ci2 - 1] - 2 * cycPeriods[ci2]) / (2 * tr.period));
          var meanA = (cycRms[ci2 - 1] + cycRms[ci2] + cycRms[ci2 + 1]) / 3;
          if (meanA > 1e-5) {
            shimmers.push(Math.abs(cycRms[ci2 + 1] - cycRms[ci2]) / meanA);
          }
        }
      }
    }
    if (jitters.length >= 12) {
      t.jitter = +clamp((median(jitters) - 0.0005) * 0.65, 0, 0.012).toFixed(4);
    }
    if (shimmers.length >= 12) {
      t.shimmer = +clamp(median(shimmers) * 0.75, 0.004, 0.14).toFixed(4);
    }

    // 2) Continuous-contour Vibrato Detection (allows full vibrato slope, 340ms+ sustained notes!)
    var dtSec = (hop * stride) / rate;
    var minRun = Math.max(24, Math.round(0.34 / dtSec));
    var vibRates = [], vibDepths = [], vibDelays = [];
    var segStart = -1;

    function analyzeNotePlateau(sIdx, eIdx) {
      var len = eIdx - sIdx;
      if (len < minRun) return;
      var semi = new Float64Array(len);
      for (var k = 0; k < len; k++) semi[k] = 12 * Math.log2(track[sIdx + k].f0 / 220);
      // Remove slow note trend via 180ms moving average so vibrato oscillation (4.2-8.0 Hz) stands out cleanly
      var rad = Math.max(4, Math.round(0.09 / dtSec));
      var det = new Float64Array(len);
      var totalVar = 0;
      // Analyze steady tail (skip first 15% portamento attack)
      var a0 = Math.floor(len * 0.15), aLen = len - a0;
      if (aLen < 20) return;
      for (var i = 0; i < len; i++) {
        var acc = 0, cnt = 0;
        for (var d = -rad; d <= rad; d++) {
          var j = i + d;
          if (j >= 0 && j < len) { acc += semi[j]; cnt++; }
        }
        det[i] = semi[i] - acc / cnt;
        if (i >= a0) totalVar += det[i] * det[i];
      }
      totalVar /= aLen;
      if (totalVar < 0.0008) return; // < ~3.5 cents RMS -> straight tone

      var bestPow = 0, bestRate = 5.4;
      for (var rHz = 4.25; rHz <= 8.0; rHz += 0.25) {
        var sSin = 0, sCos = 0;
        for (var m = a0; m < len; m++) {
          var ph = 2 * Math.PI * rHz * (m - a0) * dtSec;
          sSin += det[m] * Math.sin(ph);
          sCos += det[m] * Math.cos(ph);
        }
        var p = 2 * (sSin * sSin + sCos * sCos) / (aLen * aLen); // squared peak amplitude in semitones^2
        if (p > bestPow) { bestPow = p; bestRate = rHz; }
      }
      var ampSemi = Math.sqrt(bestPow);
      // Sine wave variance is ampSemi^2 / 2; accept if >= 0.09 semitones (9 cents) and >= 40% of detrended variance
      if (ampSemi >= 0.09 && (0.5 * bestPow) >= totalVar * 0.40) {
        vibRates.push(bestRate);
        vibDepths.push(ampSemi);
        // Estimate vibrato onset delay from note start
        var halfThresh = ampSemi * 0.55, delaySec = 0.24;
        for (var w = 2; w < len - 2; w++) {
          var locAmp = Math.max(Math.abs(det[w - 1]), Math.abs(det[w]), Math.abs(det[w + 1]));
          if (locAmp >= halfThresh) { delaySec = w * dtSec; break; }
        }
        vibDelays.push(clamp(delaySec, 0.08, 0.48));
      }
    }

    for (var idx = 0; idx < track.length; idx++) {
      var f0Cur = track[idx].f0;
      if (f0Cur > 0) {
        if (segStart < 0) {
          segStart = idx;
        } else {
          // Break plateau if pitch jumps by > 1.8 semitones from previous frame
          var jumpSemi = Math.abs(12 * Math.log2(f0Cur / track[idx - 1].f0));
          if (jumpSemi > 1.65) {
            analyzeNotePlateau(segStart, idx);
            segStart = idx;
          }
        }
      } else if (segStart >= 0) {
        analyzeNotePlateau(segStart, idx);
        segStart = -1;
      }
    }
    if (segStart >= 0) analyzeNotePlateau(segStart, track.length);

    if (vibRates.length >= 1) {
      t.vib.rate = +clamp(median(vibRates), 4.2, 8.0).toFixed(2);
      t.vib.depth = +clamp(median(vibDepths) * 0.85, 0.04, 0.42).toFixed(2);
      t.vib.delay = +clamp(median(vibDelays), 0.10, 0.46).toFixed(2);
    }
  }

  /* ---------- Pitch-Normalized Effort Profile (4-Semitone Register Buckets) ---------- */
  function measureEffortWindow(pcm, rate, fr, noiseFloor) {
    var period = rate / fr.f0, cycles = Math.min(12, Math.floor(0.060 * fr.f0));
    if (cycles < 6) return null;
    var start = Math.round(fr.time * rate - cycles * period / 2);
    if (start < 0 || start + cycles * period + 1 >= pcm.length) return null;
    var span = Math.floor(cycles / 2), expected = span * period;
    var first = Math.floor(expected * 0.985) - 1, last = Math.ceil(expected * 1.015) + 1;
    var corr = [], peak = 0, length = Math.floor(period * cycles) - last;
    if (first < 8 || length < 16) return null;
    for (var lag = first; lag <= last; lag++) {
      var ab = 0, aa = 0, bb = 0;
      for (var i = 0; i < length; i += 2) {
        var a = pcm[start + i], b = pcm[start + i + lag];
        ab += a * b; aa += a * a; bb += b * b;
      }
      corr.push(ab / Math.sqrt(Math.max(1e-30, aa * bb)));
      if (corr[corr.length - 1] > corr[peak]) peak = corr.length - 1;
    }
    if (!peak || peak === corr.length - 1 || corr[peak] < 0.82) return null;
    var curvature = corr[peak - 1] - 2 * corr[peak] + corr[peak + 1];
    var delta = curvature < 0 ? 0.5 * (corr[peak - 1] - corr[peak + 1]) / curvature : 0;
    period = (first + peak + clamp(delta, -0.5, 0.5)) / span;
    if (start + cycles * period + 1 >= pcm.length) return null;
    var f0 = rate / period, size = 64;
    while (size * f0 < 26000) size *= 2;
    var spectra = [], meanR = new Float64Array(size), meanI = new Float64Array(size);
    for (var c = 0; c < cycles; c++) {
      var re = new Float64Array(size), im = new Float64Array(size);
      for (var j = 0; j < size; j++) {
        var pos = start + (c + j / size) * period, lo = Math.floor(pos);
        re[j] = pcm[lo] + (pcm[lo + 1] - pcm[lo]) * (pos - lo);
      }
      NSG.fft(re, im);
      spectra.push([re, im]);
      for (var k = 0; k < size; k++) { meanR[k] += re[k] / cycles; meanI[k] += im[k] / cycles; }
    }
    var totals = [0, 0, 0], noise = [0, 0, 0], phasePower = new Float64Array(size);
    spectra.forEach(function (spec) {
      var re = spec[0], im = spec[1];
      for (var k = 0; k < size; k++) {
        var hz = Math.min(k, size - k) * f0;
        if (hz < 4000 || hz >= 12000) { re[k] = im[k] = 0; continue; }
        var b = hz < 6000 ? 0 : hz < 8000 ? 1 : 2;
        totals[b] += re[k] * re[k] + im[k] * im[k];
        re[k] -= meanR[k]; im[k] -= meanI[k];
        noise[b] += re[k] * re[k] + im[k] * im[k];
        im[k] = -im[k];
      }
      NSG.fft(re, im);
      for (var j = 0; j < size; j++) phasePower[j] += re[j] * re[j];
    });
    var floor = cycles * size * size * Math.max(1e-12, fr.rms * fr.rms * 1e-7);
    var result = totals.map(function (total, b) {
      return total > Math.max(floor, cycles * size * size * noiseFloor[b] * 4) ? clamp(noise[b] * cycles / ((cycles - 1) * total), 0, 1) : null;
    });
    var sum = 0, x = 0, y = 0;
    for (var j = 0; j < size; j++) {
      var angle = 2 * Math.PI * j / size;
      sum += phasePower[j]; x += phasePower[j] * Math.cos(angle); y += phasePower[j] * Math.sin(angle);
    }
    var depth = null;
    if (result.every(Number.isFinite) && sum > size * floor && noise.reduce(function (a, b) { return a + b; }, 0) > floor) {
      var moment = Math.hypot(x, y) / sum, error = Infinity;
      for (var d = 0; d <= 100; d++) {
        var a0 = 1 - 0.625 * d / 100, a1 = 0.5 * d / 100, a2 = 0.125 * d / 100;
        var predicted = a1 * (2 * a0 + a2) / (2 * a0 * a0 + a1 * a1 + a2 * a2);
        if (Math.abs(moment - predicted) < error) { error = Math.abs(moment - predicted); depth = d / 100; }
      }
    }
    return result.concat([depth]);
  }

  function effortNoiseFloor(pcm, rate, voiceRms) {
    var size = 1024, bands = [[], [], []];
    var hop = Math.max(size, Math.ceil(pcm.length / 200));
    for (var off = 0; off + size <= pcm.length; off += hop) {
      var sum = 0;
      for (var i = 0; i < size; i++) sum += pcm[off + i] * pcm[off + i];
      if (sum / size > voiceRms * voiceRms * 0.0016) continue;
      var re = new Float64Array(size), im = new Float64Array(size), power = [0, 0, 0];
      for (var j = 0; j < size; j++) re[j] = pcm[off + j] * (0.5 - 0.5 * Math.cos(2 * Math.PI * j / size));
      NSG.fft(re, im);
      for (var k = 1; k < size / 2; k++) {
        var hz = k * rate / size;
        if (hz >= 4000 && hz < 12000) power[hz < 6000 ? 0 : hz < 8000 ? 1 : 2] += re[k] * re[k] + im[k] * im[k];
      }
      power.forEach(function (p, b) { bands[b].push(2 * p / (0.375 * size * size)); });
    }
    return bands.map(function (p) { return p.length >= 3 ? median(p) : 0; });
  }

  function fitEffortProfile(pcm, rate, frames, timbre) {
    var groups = new Map(), soft = [], strong = [];
    var noiseFloor = effortNoiseFloor(pcm, rate, median(frames.map(function (f) { return f.rms; })));
    frames.forEach(function (f) {
      if (f.clarity < 0.82 || f.glide > 0.035) return;
      // Group into 4-semitone pitch register bands so natural singing phrases have ample soft vs loud contrast
      var regKey = Math.round(12 * Math.log2(f.f0 / 220) / 4);
      if (!groups.has(regKey)) groups.set(regKey, []);
      groups.get(regKey).push(f);
    });
    groups.forEach(function (group) {
      if (group.length < 6) return;
      var n = Math.max(2, Math.floor(group.length * 0.28));
      group.sort(function (a, b) { return a.rms - b.rms; });
      var low = group.slice(0, n), high = group.slice(-n);
      if (median(high.map(function (x) { return x.rms; })) < median(low.map(function (x) { return x.rms; })) * 1.42) return;
      [low, high].forEach(function (list, i) {
        list.forEach(function (f) {
          var measured = measureEffortWindow(pcm, rate, f, noiseFloor);
          if (measured) (i ? strong : soft).push(measured);
        });
      });
    });
    var profile = NSG.defaultEffortProfile.slice(), usable = false;
    for (var b = 0; b < 4; b++) {
      var pair = [soft, strong].map(function (rows) { return rows.map(function (r) { return r[b]; }).filter(Number.isFinite); });
      if (pair[0].length < 2 || pair[1].length < 2) continue;
      pair.forEach(function (values, i) { profile[i * 4 + b] = +clamp(median(values), 0, 1).toFixed(3); });
      usable = true;
    }
    if (usable) timbre.effortProfile = profile;
  }

  /* ---------- Nasality & Consonant Fricative Softness ---------- */
  function fitConsonants(pcm16, t, cal) {
    var nasalScore = NSG.cloneTimbre(cal.score), notes = nasalScore.tracks[0].notes;
    var colors = [500, 680, 850, 1050, 1350, 1700, 2150, 2700, 3400];
    var nasalIds = [];
    notes.forEach(function (note, i) {
      var phone = note.phones[0] + '~';
      if (NSG.PHONES[phone]) { note.phones = [phone]; nasalIds.push(i); }
    });
    if (nasalIds.length >= 3) {
      var maxF0 = Math.max.apply(null, cal.target.map(function (f) { return f.f0; }));
      var bands = colors.filter(function (hz) { return hz >= maxF0 * 0.8; });
      if (bands.length >= 3) {
        var target = calibrationSpectrum(pcm16, SR, cal.target, bands, null).bands;
        function errors(score) {
          var have = calibrationSpectrum(NSG.DSP.render(score, t).pcm, SR, cal.synth, bands, null).bands;
          return notes.map(function (_, i) {
            var sum = 0, cnt = 0;
            for (var b = 0; b < bands.length; b++) {
              if (target[b][i] === undefined || have[b][i] === undefined) continue;
              sum += Math.pow(target[b][i] - have[b][i], 2);
              cnt++;
            }
            return cnt > 0 ? Math.sqrt(sum / cnt) : 0;
          });
        }
        var oral = errors(cal.score), base = t.nasal, low = errors(nasalScore);
        var nasalFrames = nasalIds.filter(function (i) { return low[i] + 1.5 < oral[i]; });
        if (nasalFrames.length >= 3) {
          var best = base, bestLoss = median(nasalFrames.map(function (i) { return low[i]; }));
          [0.08, 0.16, 0.24].forEach(function (value) {
            t.nasal = value;
            var err = errors(nasalScore), loss = median(nasalFrames.map(function (i) { return err[i]; }));
            if (loss + 0.12 < bestLoss) { best = value; bestLoss = loss; }
          });
          t.nasal = best;
          if (nasalFrames.length >= 5 && best >= 0.10) {
            var cutoff;
            [1500, 2600, 4200].forEach(function (hz) {
              t.nasalLowpassHz = hz;
              var err = errors(nasalScore), loss = median(nasalFrames.map(function (i) { return err[i]; }));
              if (loss + 0.15 < bestLoss) { bestLoss = loss; cutoff = hz; }
            });
            if (cutoff) t.nasalLowpassHz = cutoff; else delete t.nasalLowpassHz;
          }
        }
      }
    }

    var level = 0, lvlCnt = 0;
    cal.target.forEach(function (f) {
      var offset = Math.round(f.center * SR) - 256;
      if (offset < 0 || offset + 512 > pcm16.length) return;
      for (var j = 0; j < 512; j++) level += pcm16[offset + j] * pcm16[offset + j];
      lvlCnt += 512;
    });
    if (!lvlCnt) return;
    level /= lvlCnt;

    var windows = [], hop = Math.max(512, Math.floor(pcm16.length / 500));
    for (var off = 0; off + 1024 <= pcm16.length; off += hop) {
      var valid = true;
      for (var half = 0; half < 2; half++) {
        var sum = 0, crossings = 0, peakLag = 0;
        var start = off + half * 512;
        for (var j = 1; j < 512; j++) {
          var x = pcm16[start + j];
          sum += x * x;
          if ((x > 0) !== (pcm16[start + j - 1] > 0)) crossings++;
        }
        if (crossings < 110 || sum < 512 * level * 0.01) { valid = false; break; }
        for (var lag = 25; lag <= 230; lag += 3) {
          var cross = 0, a = 0, b = 0;
          for (var j2 = 0; j2 < 256; j2 += 2) {
            var x2 = pcm16[start + j2], y2 = pcm16[start + j2 + lag];
            cross += x2 * y2; a += x2 * x2; b += y2 * y2;
          }
          peakLag = Math.max(peakLag, cross / Math.max(1e-30, Math.sqrt(a * b)));
        }
        if (peakLag > 0.55) { valid = false; break; }
      }
      if (valid) windows.push({ center: (off + 512) / SR, f0: 120 });
    }
    if (windows.length < 3) return;
    var centers = [1500, 2200, 3000, 3900, 4900, 6000, 7200];
    var observed = calibrationSpectrum(pcm16, SR, windows, centers, null).bands;
    var fricatives = ['s', 'sr', 'xc', 'f'];
    var reference = calibration(fricatives.map(function () { return { f0: 160, time: 0, rms: 0.1 }; }), fricatives);
    var bestSoft = 0.18, bestError = Infinity;
    [0.05, 0.20, 0.40, 0.65, 0.85].forEach(function (softness) {
      t.consonantSoftness = softness;
      var ref = calibrationSpectrum(NSG.DSP.render(reference.score, t).pcm, SR, reference.synth, centers, null).bands;
      var errors2 = windows.map(function (_, i) {
        var closest = Infinity;
        for (var ph = 0; ph < fricatives.length; ph++) {
          var sum2 = 0;
          for (var b2 = 0; b2 < centers.length; b2++) sum2 += Math.pow(observed[b2][i] - ref[b2][ph], 2);
          closest = Math.min(closest, Math.sqrt(sum2 / centers.length));
        }
        return closest;
      });
      var loss = median(errors2) + 0.15 * Math.abs(softness - 0.22);
      if (loss < bestError) { bestError = loss; bestSoft = softness; }
    });
    t.consonantSoftness = bestSoft;
  }

  /* ==========================================================================
     Main Entry: A.extractTimbre (pcm, sr, opts)
     ========================================================================== */
  A.extractTimbre = function (pcm, sr, opts) {
    if (sr && sr !== SR) throw new Error('请先将音频重采样到 16000Hz');
    if (!pcm || pcm.length < SR * 0.5) throw new Error('请提供至少半秒的清晰人声');
    for (var i = 0; i < pcm.length; i++) if (!isFinite(pcm[i])) throw new Error('音频含无效采样');
    if (opts && !opts.skipOutput && opts.widePcm) {
      if (!Number.isFinite(opts.wideRate) || opts.wideRate < 32000 ||
          Math.abs(opts.widePcm.length / opts.wideRate - pcm.length / SR) >= 0.005)
        throw new Error('宽带录音与 16000Hz 分析音频不匹配');
      for (var w = 0; w < opts.widePcm.length; w++)
        if (!Number.isFinite(opts.widePcm[w])) throw new Error('音频含无效采样');
    }

    var hasWide = !!(opts && opts.widePcm && Number.isFinite(opts.wideRate) && opts.wideRate >= 32000);
    var workPcm = hasWide ? opts.widePcm : pcm;
    var workRate = hasWide ? opts.wideRate : SR;
    var prevStudioModel = modelStudioMode, prevMaxHz = modelMaxHz;
    modelStudioMode = hasWide;
    modelMaxHz = hasWide ? Math.min(12500, workRate * 0.44) : 7000;

    try {
      var silenceInfo = estimateSilenceAndBandwidth(workPcm, workRate);
      var silenceInfo16 = hasWide ? estimateSilenceAndBandwidth(pcm, SR) : silenceInfo;
      var frames = voiceFrames(workPcm, workRate, silenceInfo);
      if (frames.length < 8) throw new Error('稳定浊音不足，请使用清晰独唱或朗读，避免伴奏和耳语');

      var train = frames.filter(function (_, idx) { return idx % 3 !== 1; });
      var held = frames.filter(function (_, idx) { return idx % 3 === 1; });
      if (held.length < 2) held = train;

      var t = NSG.defaultTimbre();
      t.height = 170;
      t.fidelity = 1;
      t.breath = 0.025;
      t.nasal = 0.04;
      t.consonantSoftness = 0.20;
      t.articMorph = 0.62;
      t.vib = { rate: 5.3, depth: 0, delay: 0.28 };

      var baseline = matchFrames(held, t).error;
      var medF0 = median(frames.map(function (f) { return f.f0; }));
      var p85F0 = quantile(frames.map(function (f) { return f.f0; }), 0.85);
      // Enable pitch-dependent F1 jaw opening on high-voice clips so high-F0 vowels match dsp.js synthesis
      t.highVowelOpening = p85F0 > 310 ? +clamp(0.32 + (p85F0 - 310) / 900, 0.32, 0.56).toFixed(2) : 0.35;

      // Stage A: Detilted Vocal Tract Scale, Dispersion & Higher Formants (with physical regularization!)
      var scalePrior = tractScalePrior(train);
      var priorWeight = 2.1;
      var bestDetilt = Infinity;
      [0.80, 0.86, 0.92, 0.98, 1.04, 1.10, 1.16, 1.22, 1.28].forEach(function (scale) {
        [-0.06, 0, 0.06].forEach(function (warp) {
          var c = NSG.cloneTimbre(t); c.fScale = scale; c.warp = warp;
          var m = matchFramesDetilted(train, c);
          var loss = m.error + priorWeight * Math.pow((scale - scalePrior) / 0.13, 2) + 1.5 * Math.pow(warp / 0.09, 2);
          if (loss < bestDetilt) {
            bestDetilt = loss;
            t.fScale = scale; t.warp = warp;
          }
        });
      });

      t.fRatio = [1, 1, 1];
      t.higher = [3450, 4350, 5250];
      var nomHi = [3450, 4350, 5250];
      var baseTractSpecs = [
        ['fScale', 0.04, 0.76, 1.31],
        ['warp', 0.03, -0.15, 0.15],
        ['hiShift', 0.035, 0.91, 1.13],
        ['h0', 120, 3050, 3850],
        ['h1', 140, 3900, 4850],
        ['h2', 160, 4800, 5950]
      ];
      function tractRegPenalty(tb) {
        return priorWeight * Math.pow((tb.fScale - scalePrior) / 0.13, 2) +
          1.6 * Math.pow(tb.warp / 0.09, 2) +
          0.45 * Math.pow((tb.hiShift - 1) / 0.08, 2) +
          0.18 * (Math.pow((tb.higher[0] - nomHi[0]) / 320, 2) +
                  Math.pow((tb.higher[1] - nomHi[1]) / 380, 2) +
                  Math.pow((tb.higher[2] - nomHi[2]) / 450, 2));
      }
      for (var passA = 0; passA < 4; passA++) {
        var labelsA = matchFramesDetilted(train, t).labels;
        baseTractSpecs.forEach(function (s) {
          var key = s[0], isHi = /^h[0-2]$/.test(key), idx = +key[key.length - 1];
          var old = isHi ? t.higher[idx] : t[key];
          var win = old;
          var curScore = matchFramesDetilted(train, t, labelsA).error + tractRegPenalty(t);
          [-1, 1].forEach(function (dir) {
            var value = clamp(old + dir * s[1] * Math.pow(0.65, passA), s[2], s[3]);
            if (isHi) {
              if (idx === 1) value = Math.max(value, t.higher[0] + 520);
              if (idx === 2) value = Math.max(value, t.higher[1] + 620);
              t.higher[idx] = Math.round(value);
            } else {
              t[key] = +value.toFixed(4);
            }
            var e = matchFramesDetilted(train, t, labelsA).error + tractRegPenalty(t);
            if (e + 0.004 < curScore) { curScore = e; win = isHi ? Math.round(value) : +value.toFixed(4); }
          });
          if (isHi) t.higher[idx] = win; else t[key] = win;
        });
      }

      // Orthogonal formant ratios fRatio[0..2] (unit geometric mean)
      for (var passFr = 0; passFr < 3; passFr++) {
        var labelsFr = matchFramesDetilted(train, t).labels;
        for (var fi = 0; fi < 3; fi++) {
          var oldFr = t.fRatio.slice();
          var curSc = matchFramesDetilted(train, t, labelsFr).error +
            2.2 * (Math.pow(oldFr[0] - 1, 2) + Math.pow(oldFr[1] - 1, 2) + Math.pow(oldFr[2] - 1, 2));
          var bestFr = oldFr.slice();
          [-1, 1].forEach(function (dir) {
            var cand = oldFr.slice();
            cand[fi] = clamp(cand[fi] + dir * 0.035 * Math.pow(0.65, passFr), 0.86, 1.15);
            var geo = Math.pow(cand[0] * cand[1] * cand[2], 1 / 3);
            t.fRatio = cand.map(function (v) { return +clamp(v / geo, 0.86, 1.15).toFixed(3); });
            var e = matchFramesDetilted(train, t, labelsFr).error +
              2.2 * (Math.pow(t.fRatio[0] - 1, 2) + Math.pow(t.fRatio[1] - 1, 2) + Math.pow(t.fRatio[2] - 1, 2));
            if (e + 0.004 < curSc) { curSc = e; bestFr = t.fRatio.slice(); }
          });
          t.fRatio = bestFr;
        }
      }

      // Stage B: Bandwidth Prominence (low/mid-F0 guarded) + Joint Unbiased Glottal Source Deconvolution
      var labelsB = matchFramesDetilted(train, t).labels;
      fitBandwidthByProminence(train, t, labelsB);
      fitGlottalSource(train, t, labelsB);

      // Stage C: Wideband Coherence & Noise Spectrum (after glottal tilt/harmonics so hfCoherence doesn't mask tilt!)
      fitWidebandCoherenceAndNoise(frames, silenceInfo, workRate, t);

      // Stage D: Dynamic Formant Peak Trim formantGainDb[0..3] + Joint Tract/Source Refinement
      fitFormantGainDb(train, t);

      var anchorScale = t.fScale, anchorBw = t.bwScale;
      var fullSpecs = [
        ['fScale', 0.02, clamp(anchorScale - 0.05, 0.76, 1.31), clamp(anchorScale + 0.05, 0.76, 1.31)],
        ['warp', 0.02, -0.15, 0.15],
        ['glottalTiltDbOct', 0.8, -14, 9],
        ['glottal', 0.16, 0, 1],
        ['bwScale', 0.06, clamp(anchorBw * 0.88, 0.74, 1.32), clamp(anchorBw * 1.12, 0.78, 1.36)],
        ['hiShift', 0.025, 0.91, 1.13]
      ];
      for (var passD = 0; passD < 3; passD++) {
        var labelsD = matchFrames(train, t).labels;
        fullSpecs.forEach(function (s) {
          var key = s[0], old = t[key], win = old;
          var score = matchFrames(train, t, labelsD).error + 1.4 * Math.pow(t.warp / 0.09, 2);
          [-1, 1].forEach(function (dir) {
            var value = +clamp(old + dir * s[1] * Math.pow(0.65, passD), s[2], s[3]).toFixed(4);
            t[key] = value;
            var e = matchFrames(train, t, labelsD).error + 1.4 * Math.pow(t.warp / 0.09, 2);
            if (e + 0.004 < score) { score = e; win = value; }
          });
          t[key] = win;
        });
      }

      // Lip protrusion & vowel space contrast refinement
      var jointLabels = matchFrames(train, t).labels;
      var rounded = jointLabels.filter(function (id) { return NSG.PHONES[id].lip >= 0.12; }).length;
      if (rounded >= 4 && jointLabels.length - rounded >= 4) {
        var neutralScale = t.fScale, bestLip = 0, lipLoss = matchFrames(train, t, jointLabels).error;
        [0.03, 0.06, 0.10, 0.14].forEach(function (lip) {
          if (neutralScale * (1 + lip) > 1.33) return;
          t.lip = lip; t.fScale = +(neutralScale * (1 + lip)).toFixed(4);
          var loss = matchFrames(train, t, jointLabels).error + 2.5 * lip * lip;
          if (loss + 0.04 < lipLoss) { bestLip = lip; lipLoss = loss; }
        });
        t.lip = bestLip; t.fScale = +(neutralScale * (1 + bestLip)).toFixed(4);
      }

      var variety = new Set(jointLabels).size;
      var specs = [
        [t.fRatio, 0, 0.03, 0.84, 1.18],
        [t.fRatio, 1, 0.03, 0.84, 1.18],
        [t.fRatio, 2, 0.025, 0.84, 1.18]
      ];
      if (variety >= 3 && train.length >= 12) {
        t.vowelSpace = [1, 1];
        // Keep vowelSpace >= 0.82 so synthesized vowels never lose corner contrast!
        specs.push([t.vowelSpace, 0, 0.08, 0.82, 1.22], [t.vowelSpace, 1, 0.08, 0.85, 1.22]);
      }
      for (var joint = 0; joint < 2; joint++) {
        var fixedLabels = matchFrames(train, t).labels;
        specs.forEach(function (spec) {
          var axis = spec[0], idx = spec[1], origin = axis[idx], winner = origin;
          function loss() {
            return matchFrames(train, t, fixedLabels).error + 3.2 * Math.pow(axis[idx] - 1, 2);
          }
          var lowest = loss();
          [-1, 1].forEach(function (dir) {
            axis[idx] = +clamp(origin + dir * spec[2] * Math.pow(0.72, joint), spec[3], spec[4]).toFixed(3);
            var candidate = loss();
            if (candidate + 0.004 < lowest) { lowest = candidate; winner = axis[idx]; }
          });
          axis[idx] = winner;
        });
      }

      // Finalize formantGainDb after vowelSpace/fRatio settle (no second destructive fitGlottalSource pass!)
      fitFormantGainDb(train, t);

      // Stage E: Smooth Speaker Source Residual (sourceEq), Pitch/Amplitude Texture, Effort & Vowel-Decoupled vocalEq
      t.sourceEq = computeSourceEq(train, t);
      fitPitchTexture(workPcm, workRate, t);
      fitEffortProfile(workPcm, workRate, frames, t);
      t.src = '宽带声源声道解耦拟合 v5';

      var finalMatch = matchFrames(frames, t);
      var phones = {};
      finalMatch.labels.forEach(function (p) { phones[p] = (phones[p] || 0) + 1; });
      var vowelClasses = Object.keys(phones).length;

      var cal, abs, wide;
      if (!(opts && opts.skipOutput)) {
        var trainLabels = matchFrames(train, t).labels;
        cal = calibration(train, trainLabels);
        abs = calibrateEq(t, cal, pcm, SR, false, silenceInfo16, vowelClasses);
        fitConsonants(pcm, t, cal);
        if (hasWide) {
          wide = calibrateEq(t, cal, opts.widePcm, opts.wideRate, true, silenceInfo, vowelClasses);
        } else if (Array.isArray(t.outEq)) {
          // Narrowband 16k-only call: populate smooth 64-pt vocalEq tapering cleanly above 7.2 kHz
          var anchor7k = Math.min(0, NSG.outEqDbAt(t.outEq, 6800));
          t.vocalEq = Array.from({ length: 64 }, function (_, idx) {
            var hz = NSG.vocalEqHz(idx);
            if (hz <= 6800) return +clamp(NSG.outEqDbAt(t.outEq, hz), -32, 15).toFixed(2);
            return +clamp(anchor7k - 7.0 * Math.log2(hz / 6800), -32, 15).toFixed(2);
          });
        }
      }

      var after = matchFrames(held, t);
      t.extraction = {
        version: abs ? 5 : 3,
        frames: frames.length,
        medianF0: +medF0.toFixed(1),
        baselineDb: +Math.sqrt(baseline).toFixed(2),
        fittedDb: +Math.sqrt(after.error).toFixed(2),
        vowelClasses: vowelClasses,
        duration: +(workPcm.length / workRate).toFixed(2)
      };
      if (abs) {
        t.src = '宽带解耦拟合 + 闭环重合成 v5';
        t.extraction.spectrumDb0 = abs.before;
        t.extraction.spectrumDb = abs.after;
        t.extraction.noiseDb = abs.noise === null ? null : +abs.noise.toFixed(1);
      }
      if (wide) {
        t.extraction.modeBDb0 = wide.before;
        t.extraction.modeBDb = wide.after;
      }
      return { timbre: t, diagnostics: t.extraction, frames: frames, labels: matchFrames(frames, t).labels };
    } finally {
      modelStudioMode = prevStudioModel;
      modelMaxHz = prevMaxHz;
    }
  };

  A.extractFormants = function (pcm, sr, opts) {
    var r = A.extractTimbre(pcm, sr, opts), t = r.timbre, fm = NSG.formantsOf(NSG.PHONES.a, t);
    return {
      timbre: t, diagnostics: r.diagnostics, height: t.height, bwScale: t.bwScale,
      formants: fm.pairs.map(function (p) { return Math.round(p[0]); }),
      bandwidths: fm.pairs.map(function (p) { return Math.round(p[1]); }),
      frames: r.diagnostics.frames
    };
  };

  A.timbreFitError = function (frames, timbre) {
    return Math.sqrt(matchFrames(frames, timbre).error);
  };

  /* ---------- 5. 音高追踪 ---------- */
  A.pitchTrack = function (pcm, sr) {
    sr = sr || SR;
    var N = Math.round(sr * 0.036), hop = Math.round(sr * 0.010);
    var out = [];
    var minLag = Math.floor(sr / 520), maxLag = Math.floor(sr / 70);
    for (var off = 0; off + N + maxLag < pcm.length; off += hop) {
      var e0 = 0;
      for (var s = 0; s < N; s++) e0 += pcm[off + s] * pcm[off + s];
      if (Math.sqrt(e0 / N) < 0.012) { out.push({ t: off / sr, f0: 0, amp: 0 }); continue; }
      var best = 0, bestLag = 0;
      var e1Even = 0, e1Odd = 0;
      var startEven = minLag, startOdd = minLag + 1;
      for (var me = 0; me < N; me += 2) {
        var ve = pcm[off + me + startEven]; e1Even += ve * ve;
        if (startOdd <= maxLag) { var vo = pcm[off + me + startOdd]; e1Odd += vo * vo; }
      }
      for (var lag = minLag; lag <= maxLag; lag++) {
        var isOdd = (lag - minLag) & 1;
        var e1 = isOdd ? e1Odd : e1Even;
        var acc = 0, baseIdx = off + lag;
        for (var m = 0; m < N; m += 2) acc += pcm[off + m] * pcm[baseIdx + m];
        if (acc > 0) {
          var nc = acc / Math.sqrt(e0 * Math.max(0, e1) + 1e-12);
          if (nc > best) { best = nc; bestLag = lag; }
        }
        if (lag + 2 <= maxLag) {
          var xOld = pcm[off + lag], xNew = pcm[off + lag + N];
          if (isOdd) e1Odd += xNew * xNew - xOld * xOld;
          else e1Even += xNew * xNew - xOld * xOld;
        }
      }
      var f0 = 0;
      if (best > 0.42 && bestLag > 0) {
        var y0 = 0, y1 = 0, y2 = 0;
        for (var L2 = bestLag - 1; L2 <= bestLag + 1; L2++) {
          var acc2 = 0, e2 = 0;
          for (var m2 = 0; m2 < N; m2 += 2) { acc2 += pcm[off + m2] * pcm[off + m2 + L2]; e2 += pcm[off + m2 + L2] * pcm[off + m2 + L2]; }
          var v2 = acc2 / Math.sqrt(e0 * e2 + 1e-12);
          if (L2 === bestLag - 1) y0 = v2; else if (L2 === bestLag) y1 = v2; else y2 = v2;
        }
        var den = (y0 - 2 * y1 + y2);
        var delta = den !== 0 ? 0.5 * (y0 - y2) / den : 0;
        f0 = sr / (bestLag + delta);
      }
      out.push({ t: off / sr, f0: f0, amp: Math.sqrt(e0 / N), clarity: best });
    }
    return out;
  };

  NSG.AN = A;
})(typeof window !== 'undefined' ? window : global);
