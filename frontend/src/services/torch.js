// The phone's flashlight. While the report camera is open Android lends the light to the
// camera, so it is then switched through the camera's video track.
import { registerPlugin } from '@capacitor/core';
import { isNative } from '../utils/nativeBridge';

const Torch = registerPlugin('Torch');

class TorchService {
  constructor() {
    this.state = { on: false };
    this.listeners = new Set();
    this.track = null;
    if (isNative()) Torch.addListener('change', s => { if (!this.track) this.publish(s.on); });
  }

  publish(on) {
    if (on === this.state.on) return;
    this.state = { on };
    this.listeners.forEach(fn => fn(this.state));
  }

  subscribe(fn) {
    this.listeners.add(fn);
    fn(this.state);
    return () => this.listeners.delete(fn);
  }

  // Resolves to 'ok', 'none' (no flashlight here) or 'busy' (another app has the camera)
  async set(on) {
    try {
      if (this.track) {
        if (!this.track.getCapabilities?.().torch) return 'none';
        await this.track.applyConstraints({ advanced: [{ torch: on }] });
      } else {
        if (!isNative()) return 'none';
        await Torch.set({ on });
      }
      this.publish(on);
      return 'ok';
    } catch (e) {
      return e.code === 'none' ? 'none' : 'busy';
    }
  }

  // The report camera opened (its video track) or closed (null): the light stays as it was
  async useCamera(track) {
    if (track === this.track) return;
    const on = this.state.on;
    this.track = track;
    if (!on) return;
    if (!track) await new Promise(r => setTimeout(r, 400)); // Android needs a moment to free the camera
    if (this.track === track && await this.set(true) !== 'ok') this.publish(false);
  }
}

export const torch = new TorchService();
