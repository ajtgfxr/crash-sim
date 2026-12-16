(() => {
  const files = {
    music: 'music_loop.wav', engine: 'engine_loop.wav', wind: 'wind_loop.wav',
    takeoff: 'takeoff.wav', explosion: 'explosion.wav', cashout: 'cashout.wav',
    bet: 'bet.wav', tick: 'tick.wav', click: 'click.wav', go: 'go.wav',
    milestone: 'milestone.wav', lose: 'lose.wav'
  };
  class CrashAudio {
    constructor() {
      this.enabled = localStorage.getItem('crashlab.sound') !== 'off';
      this.unlocked = false;
      this.phaseName = '';
      this.lastTick = -1;
      this.lastMilestone = 1;
      this.music = this.makeLoop('music', 0.16);
      this.engine = this.makeLoop('engine', 0.02);
      this.wind = this.makeLoop('wind', 0.015);
      document.addEventListener('visibilitychange', () => {
        if (document.hidden) this.pauseLoops();
        else if (this.unlocked && this.enabled) this.resumeForPhase();
      });
    }
    url(name) { return `/assets/audio/${files[name]}`; }
    makeLoop(name, volume) {
      const audio = new Audio(this.url(name));
      audio.loop = true;
      audio.preload = 'none';
      audio.volume = volume;
      return audio;
    }
    play(name, volume = 0.35, rate = 1) {
      if (!this.enabled || !this.unlocked || !files[name]) return;
      const audio = new Audio(this.url(name));
      audio.preload = 'auto';
      audio.volume = volume;
      audio.playbackRate = rate;
      audio.play().catch(() => {});
    }
    unlock() {
      if (!this.enabled || this.unlocked) return;
      this.unlocked = true;
      this.music.play().catch(() => { this.unlocked = false; });
      this.resumeForPhase();
    }
    setEnabled(on) {
      this.enabled = !!on;
      localStorage.setItem('crashlab.sound', this.enabled ? 'on' : 'off');
      if (!this.enabled) this.pauseLoops();
      else if (this.unlocked) { this.music.play().catch(() => {}); this.resumeForPhase(); }
    }
    pauseLoops() { for (const a of [this.music, this.engine, this.wind]) a.pause(); }
    resumeForPhase() {
      if (!this.enabled || !this.unlocked || document.hidden) return;
      this.music.play().catch(() => {});
      if (this.phaseName === 'FLYING') { this.engine.play().catch(() => {}); this.wind.play().catch(() => {}); }
    }
    phase(name) {
      if (name === this.phaseName) return;
      const previous = this.phaseName;
      this.phaseName = name;
      if (name === 'BETTING') { this.engine.pause(); this.wind.pause(); this.play('go', 0.25); this.lastTick = -1; }
      else if (name === 'FLYING') {
        this.lastMilestone = 1;
        this.engine.currentTime = 0; this.wind.currentTime = 0;
        if (this.enabled && this.unlocked) { this.engine.play().catch(() => {}); this.wind.play().catch(() => {}); }
        this.play('takeoff', 0.3);
      } else if (name === 'CRASHED') {
        this.engine.pause(); this.wind.pause();
        if (previous === 'FLYING') this.play('explosion', 0.45);
      } else if (name === 'STOPPED') { this.engine.pause(); this.wind.pause(); }
      else { this.engine.pause(); this.wind.pause(); }
    }
    multiplier(value) {
      const n = Math.max(0, Math.min(1, Math.log(Math.max(1, Number(value) || 1)) / Math.log(25)));
      this.engine.playbackRate = 0.85 + 0.85 * n;
      this.wind.playbackRate = 0.9 + 0.35 * n;
      const thresholds = [2, 3, 5, 10, 15, 25];
      while (this.lastMilestone <= thresholds.length && value >= thresholds[this.lastMilestone - 1]) {
        this.play('milestone', 0.28, 1 + 0.07 * (this.lastMilestone - 1));
        this.lastMilestone++;
      }
    }
    countdown(seconds) {
      const n = Math.ceil(seconds);
      if (n >= 1 && n <= 3 && n !== this.lastTick) {
        this.lastTick = n;
        this.play('tick', 0.25, n === 1 ? 1.5 : 1);
      }
    }
    action(name) { this.play(name, name === 'cashout' ? 0.38 : 0.3); }
  }
  window.crashAudio = new CrashAudio();
})();
