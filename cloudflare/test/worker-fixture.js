import worker, { BotState } from '../src/index.js';

export default worker;

// Test adapter exposes the real Durable Object's persisted state and alarm.
// The only replaced dependency is Workers AI, which Miniflare does not emulate.
export class TestBotState extends BotState {
  constructor(ctx, env) {
    super(ctx, { ...env, AI: { run: async (model, input) => {
      const response = await fetch('https://mock.local/ai', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, input }),
      });
      if (!response.ok) throw new Error('mock AI unavailable');
      return response.json();
    } } });
  }

  inspect() { return this.ctx.storage.get('state'); }
  alarmAt() { return this.ctx.storage.getAlarm(); }
  clearAlarm() { return this.ctx.storage.deleteAlarm(); }
  triggerAlarm() { return this.alarm(); }
  replaceState(state) { return this.ctx.storage.put('state', state); }
}
