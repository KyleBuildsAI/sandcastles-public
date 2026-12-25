// M10+M13: DST-aware Pacific time utilities. Replaces the hardcoded `-7`
// offset in backup.ts and reporter.ts with Intl-based dynamic computation
// that handles PDT/PST transitions automatically.

export function getPacificOffset(): number {
  const now = new Date();
  const utcStr = now.toLocaleString("en-US", { timeZone: "UTC" });
  const pacificStr = now.toLocaleString("en-US", { timeZone: "America/Los_Angeles" });
  return (new Date(utcStr).getTime() - new Date(pacificStr).getTime()) / (60 * 60 * 1000);
}

// Pacific wall-clock hour H is UTC hour H + offset (offset is +7 in PDT,
// +8 in PST). The pre-fix `hour - offset` produced a negative UTC hour,
// which Date rolled back to the PREVIOUS day - that both shifted the fire
// time (e.g. "Sunday 00:00 PT" actually fired Sunday 10:00 PT) and defeated
// the "already passed today → next occurrence" guards, yielding negative
// delays on the target day. Normalize into [0, 24) and carry any day
// overflow explicitly instead.
export function getNextPacificHour(hour: number): number {
  const offset = getPacificOffset();
  const utcHour = (((hour + offset) % 24) + 24) % 24;
  const target = new Date();
  target.setUTCHours(utcHour, 0, 0, 0);
  if (target.getTime() <= Date.now()) {
    target.setUTCDate(target.getUTCDate() + 1);
  }
  return target.getTime();
}

export function getNextOccurrenceDST(dayOfWeek: number, hour: number): number {
  const offset = getPacificOffset();
  const utcHourRaw = hour + offset;
  // A Pacific evening hour lands on the next UTC day; shift the target
  // day-of-week by the same carry so we still hit the requested Pacific day.
  const dayCarry = Math.floor(utcHourRaw / 24);
  const utcHour = ((utcHourRaw % 24) + 24) % 24;
  const targetUtcDay = (((dayOfWeek + dayCarry) % 7) + 7) % 7;
  const now = new Date();
  const target = new Date(now);
  target.setUTCHours(utcHour, 0, 0, 0);
  const currentDay = target.getUTCDay();
  let daysUntil = targetUtcDay - currentDay;
  if (daysUntil < 0) daysUntil += 7;
  if (daysUntil === 0 && target.getTime() <= now.getTime()) daysUntil = 7;
  target.setUTCDate(target.getUTCDate() + daysUntil);
  return target.getTime();
}
