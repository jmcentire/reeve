// Runtime-only page-operator setup. A production or staging process must not
// run alarm cycles without a real external delivery path.

import { ResendEmailSender } from '../adapters/email/resend.js';
import { type Env, loadEnv } from '../config/env.js';
import { HttpBatonTaintClient } from '../observability/baton/taint-client.js';
import { logger } from '../observability/logger.js';
import { setAlarmTaintBatonClient } from './declarations.js';
import { setAlarmHeartbeat } from './heartbeat.js';
import { createEmailAlarmPager, setAlarmPager } from './page-operator.js';

export function configureAlarmPagerFromEnv(): void {
  const env = loadEnv();
  const recipients = (env.REEVE_PLATFORM_ADMIN_EMAILS ?? '')
    .split(',')
    .map((email) => email.trim())
    .filter(Boolean);
  const needsPager = env.NODE_ENV === 'staging' || env.NODE_ENV === 'production';

  if (!env.RESEND_REEVE_API_KEY || recipients.length === 0) {
    setAlarmPager(null);
    if (needsPager) {
      throw new Error(
        'alarms: staging/production requires RESEND_REEVE_API_KEY and REEVE_PLATFORM_ADMIN_EMAILS for page-operator delivery',
      );
    }
    logger.info('alarms: page-operator disabled outside staging/production');
    return;
  }

  setAlarmPager(
    createEmailAlarmPager({
      emailSender: new ResendEmailSender({
        apiKey: env.RESEND_REEVE_API_KEY,
        defaultFrom: env.REEVE_MAGIC_LINK_FROM,
      }),
      recipients,
      senderAddress: env.REEVE_MAGIC_LINK_FROM,
      baseUrl: env.REEVE_BASE_URL,
    }),
  );
}

export function configureAlarmTaintClientFromEnv(): void {
  const env = loadEnv();
  const baseUrl = env.BATON_REEVE_CONTROL_URL;
  const authToken = env.BATON_REEVE_CONTROL_API_KEY;
  if (!baseUrl || !authToken) {
    setAlarmTaintBatonClient(null);
    if (env.NODE_ENV === 'production' || env.NODE_ENV === 'staging') {
      throw new Error(
        'BATON_REEVE_CONTROL_URL and BATON_REEVE_CONTROL_API_KEY are required for taint alarms',
      );
    }
    logger.warn('Baton taint observation disabled: control endpoint is not configured');
    return;
  }
  setAlarmTaintBatonClient(
    new HttpBatonTaintClient({
      baseUrl,
      authToken,
    }),
  );
}

// Dead-man's-switch heartbeat (see heartbeat.ts). Same fail-closed shape as
// the pager/taint configuration above: a staging/production process must not
// run alarm cycles without the external aliveness channel — otherwise a dead
// scheduler or alarm runner is silent. Dev/test run without it (disabled).
// The envOverride parameter is a test seam only; production callers pass
// nothing and read the cached loadEnv().
export function configureAlarmHeartbeatFromEnv(
  envOverride?: Pick<Env, 'NODE_ENV' | 'ALARM_HEARTBEAT_URL'>,
): void {
  const env = envOverride ?? loadEnv();
  const needsHeartbeat = env.NODE_ENV === 'staging' || env.NODE_ENV === 'production';
  if (!env.ALARM_HEARTBEAT_URL) {
    setAlarmHeartbeat(null);
    if (needsHeartbeat) {
      throw new Error(
        'alarms: staging/production requires ALARM_HEARTBEAT_URL — without the dead-man heartbeat a dead alarm runner is silent',
      );
    }
    logger.debug(
      'alarms: heartbeat disabled outside staging/production (ALARM_HEARTBEAT_URL unset)',
    );
    return;
  }
  setAlarmHeartbeat({ url: env.ALARM_HEARTBEAT_URL });
}
