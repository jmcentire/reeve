// Runtime-only page-operator setup. A production or staging process must not
// run alarm cycles without a real external delivery path.

import { ResendEmailSender } from '../adapters/email/resend.js';
import { loadEnv } from '../config/env.js';
import { HttpBatonTaintClient } from '../observability/baton/taint-client.js';
import { logger } from '../observability/logger.js';
import { setAlarmTaintBatonClient } from './declarations.js';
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
