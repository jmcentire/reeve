// Process-local alarm registry. Each alarm registers exactly once at
// startup (or in tests).

import type { AlarmDefinition } from './types.js';

const alarms = new Map<string, AlarmDefinition>();

export function registerAlarm(def: AlarmDefinition): void {
  if (alarms.has(def.id)) {
    throw new Error(`alarms: id=${def.id} already registered`);
  }
  alarms.set(def.id, def);
}

export function listAlarms(): readonly AlarmDefinition[] {
  return Array.from(alarms.values());
}

export function lookupAlarm(id: string): AlarmDefinition | undefined {
  return alarms.get(id);
}

export function __test_clearAlarmRegistry(): void {
  alarms.clear();
}
