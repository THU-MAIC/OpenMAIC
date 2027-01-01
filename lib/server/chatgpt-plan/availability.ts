import {
  CHATGPT_PLAN_FAILURES,
  type ChatGPTPlanUnavailableReason,
} from '@/lib/chatgpt-plan/shared';
import en from '@/lib/i18n/locales/en-US.json';
import { createLogger } from '@/lib/logger';
import { isPersonalInstallation } from '@/lib/server/identity';
import { accountPlansAllowed, deploymentConfig } from '@/lib/server/model-config/runtime';
import { ProviderActionRequiredError } from '@/lib/server/provider-action';

const log = createLogger('ChatGPT Plan');

export type ChatGPTPlanAvailability =
  | { available: true }
  | { available: false; reason: ChatGPTPlanUnavailableReason };

/** The operator's switch, read on the server at runtime. */
function isEnabled(): boolean {
  const value = process.env.OPENMAIC_CHATGPT_PLAN_ENABLED;
  return value === 'true' || value === '1';
}

/**
 * Plan usage is for the person who owns the ChatGPT subscription, so the
 * provider is offered only when the operator turned it on and the installation
 * is a personal one (single-user sign-in). Routes still check that the caller
 * is that installation's owner.
 */
export function chatGPTPlanAvailability(): ChatGPTPlanAvailability {
  if (!isEnabled() || !accountPlansAllowed(deploymentConfig().layer))
    return { available: false, reason: 'disabled' };
  // Background model calls spend the same account as interactive requests.
  if (!isPersonalInstallation({ soleMethod: true }))
    return { available: false, reason: 'not-personal-installation' };
  return { available: true };
}

/** The model settings and resolution share the account panel's localized explanation. */
export function chatGPTPlanAvailabilityError(): ProviderActionRequiredError | undefined {
  const availability = chatGPTPlanAvailability();
  if (availability.available) return undefined;
  const key = availability.reason === 'disabled' ? 'unavailableDisabled' : 'unavailableNotPersonal';
  return new ProviderActionRequiredError(en.settings.chatgptPlan[key], {
    statusCode: CHATGPT_PLAN_FAILURES.unavailable.status,
    reason: 'unavailable',
    messageKey: `settings.chatgptPlan.${key}`,
  });
}

/** Startup check: explain why a requested provider stays off. */
export function warnAboutChatGPTPlanConfiguration(): void {
  const availability = chatGPTPlanAvailability();
  if (availability.available) {
    log.warn(
      'ChatGPT plan usage is enabled for this personal installation. Anyone with access to it, including anyone you share its ACCESS_CODE with, can spend the connected account’s plan allowance.',
    );
  } else if (availability.reason === 'not-personal-installation') {
    log.warn(
      'OPENMAIC_CHATGPT_PLAN_ENABLED is set, but this installation is not a personal one, so the ChatGPT plan provider stays off. It is available with single-user sign-in, where the person who owns the ChatGPT subscription is the only user.',
    );
  }
}
