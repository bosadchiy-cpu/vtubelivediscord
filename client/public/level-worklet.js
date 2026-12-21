// Audio-thread half of «рот по голосу»: the level (dBFS) of each 20 ms block, posted to the tracker worker.
// Only this number leaves the audio thread; the sound itself is never stored or sent.
registerProcessor('level', class extends AudioWorkletProcessor {
  constructor() { super(); this.sum = 0; this.n = 0; this.port.onmessage = (e) => { this.out = e.data; }; }
  process([input]) {
    const ch = input[0];
    if (ch) { for (let i = 0; i < ch.length; i++) this.sum += ch[i] * ch[i]; this.n += ch.length; }
    if (this.n >= sampleRate / 50) { this.out?.postMessage(10 * Math.log10(this.sum / this.n + 1e-12)); this.sum = 0; this.n = 0; }
    return true;
  }
});
