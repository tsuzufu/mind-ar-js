import { Controller } from '../image-target/controller.js';

class Emitter {
  constructor() { this.m = new Map(); }
  on(type, fn) {
    if (!this.m.has(type)) this.m.set(type, new Set());
    this.m.get(type).add(fn);
    return () => this.off(type, fn);
  }
  off(type, fn) { this.m.get(type)?.delete(fn); }
  emit(type, payload) { this.m.get(type)?.forEach((fn) => fn(payload)); }
}

export class ARImagePoseStream {
  constructor({
    container,
    imageTargetSrc,
    maxTrack = 1,

    // Wrapper仕様
    holdOnLostMs = 250,
    warmupFrames = 3,

    // MindAR側の二重ゲートを避けるため、まずは0
    controllerParams = {
      warmupTolerance: 0,
      missTolerance: 0,
      filterMinCF: null,
      filterBeta: null,
      debugMode: false,
    },

    camera = { facingMode: 'environment', deviceId: null }
  }) {
    this.container = container;
    this.imageTargetSrc = imageTargetSrc;
    this.maxTrack = maxTrack;

    this.holdOnLostMs = holdOnLostMs;
    this.warmupFrames = warmupFrames;
    this.controllerParams = controllerParams;
    this.camera = camera;

    this.emitter = new Emitter();

    this.targets = new Map();
    this._running = false;

    this.video =  null;
    this.controller = null;
    this._dimensions = null;
  }

  on(type, fn) { return this.emitter.on(type, fn); }

  getTargetDimensions() { return this._dimensions; }
  getProjectionMatrix() { return this.controller?.getProjectionMatrix?.() ?? null; }
  getVideo() { return this.video; }

  async start() {
    if (this._running) return;
    this._running = true;

    try {
      await this._startVideo();
      await this._startEngine();
      this.emitter.emit('ready', {});
    } catch(e) {
      this._running = false;
      this.emitter.emit('error', e);
      throw e;
    }
  }

  stop() {
    this._running = false;

    // clear timers
    for (const s of this.targets.values()) {
      if (s.holdTimer) clearTimeout(s.holdTimer);
      s.holdTimer = null;
    }
    
    try { this.controller?.stopProcessVideo?.(); } catch (e) {}

    if (this.video?.srcObject) this.video.srcObject.getTracks().forEach((t) => t.stop());
    if (this.video) this.video.remove();

    this.video = null;
    this.controller = null;
  }

  _ensureTargetState(targetIndex) {
    if (this.targets.has(targetIndex)) return this.targets.get(targetIndex);

    const s = {
      targetIndex,
      status: 'lost', // 'lost'|'warmup'|'tracking'

      foundCount: 0,
      lostCount: 0,
      lostStreak: 0,
      warmupCount: 0,

      lastSeenAt: 0,
      lastLostAt: 0,

      raw: null, // number[16] | null
      stabilized: null, // number[16] | null

      holdTimer: null,
    };
    this.targets.set(targetIndex, s);
    return s;
  }

  async _startVideo() {
    const v = document.createElement('video');
    v.setAttribute('autoplay', '');
    v.setAttribute('muted', '');
    v.setAttribute('playsinline', '');
    v.style.position = 'absolute';
    v.style.left = '0';
    v.style.top = '0';
    v.style.width = '100%';
    v.style.height = '100%';
    v.style.objectFit = 'cover';
    v.style.zIndex = '-1';
    this.container.appendChild(v);

    const constraints = { audio: false, video: {} };
    if (this.camera.deviceId) constraints.video.deviceId = { exact: this.camera.deviceId };
    else if (this.camera.facingMode) constraints.video.facingMode = this.camera.facingMode;

    const stream = await navigator.mediaDevices.getUserMedia(constraints);
    v.srcObject = stream;
    await new Promise((res) => v.addEventListener('loadedmetadata', res, { once: true }));

    this.video = v;
  }

  async _startEngine() {
    const v = this.video;

    this.controller = new Controller({
      inputWidth: v.videoWidth,
      inputHeight: v.videoHeight,
      maxTrack: this.maxTrack,
      ...this.controllerParams,
      onUpdate: (data) => this._onControllerUpdate(data),
    });

    const { dimensions } = await this.controller.addImageTargets(this.imageTargetSrc);
    this._dimensions = dimensions;

    await this.controller.dummyRun(v);
    this.controller.processVideo(v);
  }

  _emitPose(s, now) {
    const ageMs = s.lastSeenAt === 0 ? Infinity : (now - s.lastSeenAt);

    this.emitter.emit('pose', {
      targetIndex: s.targetIndex,
      status: s.status,
      timestamp: now,
      raw: s.raw,
      stabilized: s.stabilized,
      diagnostics: {
        foundCount: s.foundCount,
        lostCount: s.lostCount,
        lostStreak: s.lostStreak,
        ageMs
      },
    });
  }

  _scheduleHoldExpiry(s) {
    if (s.holdTimer) clearTimeout(s.holdTimer);

    const lostAt = s.lastLostAt;
    s.holdTimer = setTimeout(() => {
      if (!this._running) return;
      if (s.lastLostAt !== lostAt) return;

      // hold期限切れで完全ロスト
      const prevStatus = s.status;
      s.status = 'lost';
      s.stabilized = null;
      s.warmupCount = 0;

      const now = performance.now();
      if (prevStatus !== 'lost') {
        s.lostCount++;
        this.emitter.emit('target:lost', { targetIndex: s.targetIndex, lostCount: s.lostCount });
      }
      this._emitPose(s, now);
    }, this.holdOnLostMs);
  }

  _onControllerUpdate(data) {
    if (!this._running) return;
    if (data.type !== 'updateMatrix') return;

    const now = performance.now();
    const { targetIndex, worldMatrix } = data;
    const s = this._ensureTargetState(targetIndex);

    if (worldMatrix !== null) {
      // 復帰したのでhold解除
      if (s.holdTimer) {
        clearTimeout(s.holdTimer);
        s.holdTimer = null;
      }

      const wasLost = (s.status === 'lost');

      s.raw = worldMatrix;
      s.stabilized = worldMatrix;
      s.lastSeenAt = now;
      s.lostStreak = 0;

      // warmup gate
      s.warmupCount++;
      s.status = (s.warmupCount >= this.warmupFrames) ? 'tracking' : 'warmup';

      if (wasLost) {
        s.foundCount++;
        this.emitter.emit('target:found', { targetIndex, foundCount: s.foundCount });
      }

      this._emitPose(s, now);
      return;
    }

    // worldMatrix === null (追跡欠損)
    s.raw = null;
    s.lostStreak++;
    s.lastLostAt = now;

    // hold: stabilizedを維持したまま期限切れを待つ
    if (s.stabilized !== null) {
      // ホールド中は tracking のまま
      if (s.status === 'lost') s.status = 'tracking';
      this._scheduleHoldExpiry(s);
      this._emitPose(s, now);
      return;
    }

    // stabilizedが無い場合は即ロスト
    const prevStatus = s.status;
    s.status = 'lost';
    s.warmupCount = 0;

    if (prevStatus !== 'lost') {
      s.lostCount++;
      this.emitter.emit('target:lost', { targetIndex, lostCount: s.lostCount });
    }
    this._emitPose(s, now);
  }
}