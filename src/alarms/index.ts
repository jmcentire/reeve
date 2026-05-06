// Slice 6 — alarm-as-code public surface.

export type { AlarmAction, AlarmDefinition, AlarmQueryResult, AlarmRunReport } from './types.js';
export {
  __test_clearAlarmRegistry,
  listAlarms,
  lookupAlarm,
  registerAlarm,
} from './registry.js';
export { runAllAlarmsOnce } from './runner.js';
export { __test_resetAlarmBatonClient, dispatchAction, setAlarmBatonClient } from './dispatch.js';
export {
  __test_resetDefaultAlarms,
  __test_resetTaintBatonClient,
  registerDefaultAlarms,
  setAlarmTaintBatonClient,
} from './declarations.js';
