// Spielzeit: Anzeigeformat und eine Stoppuhr, die nur läuft, solange tatsächlich gespielt wird.

const MAX_STEP_MS = 5_000; // Standby oder gedrosselte Tabs sollen die Zeit nicht aufblähen

/** 75 000 -> "01:15", 3 725 000 -> "1:02:05". */
export function formatDuration(ms) {
  const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const two = (value) => String(value).padStart(2, "0");
  const hours = Math.floor(total / 3600);
  const rest = `${two(Math.floor((total % 3600) / 60))}:${two(total % 60)}`;
  return hours ? `${hours}:${rest}` : rest;
}

export class ActiveClock {
  constructor(initialMs = 0, now = () => performance.now()) {
    this.ms = Math.max(0, Number(initialMs) || 0);
    this.now = now;
    this.last = 0;
    this.wasRunning = false;
  }

  /** Rechnet die Zeit seit dem letzten Aufruf dazu, falls die Uhr damals lief; `running` gilt ab jetzt. */
  tick(running) {
    const time = this.now();
    if (this.wasRunning) this.ms += Math.min(Math.max(0, time - this.last), MAX_STEP_MS);
    this.last = time;
    this.wasRunning = running;
    return this.ms;
  }
}
