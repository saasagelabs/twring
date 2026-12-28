import {
  APPROVAL_DETAIL_FEATURE,
  CLIENT_FEATURES_HEADER,
  OFFICE_FILES_FEATURE,
  SEALED_CHAT_FEATURE,
} from '@twring/contracts';

/**
 * What this app can show: private messages (ADR-044), the full text of a long approval (ADR-065)
 * and Word and Excel files (ADR-072). The server believes the request that came last, so every
 * chat call says the same.
 */
export const APP_FEATURES_HEADER: Readonly<Record<string, string>> = {
  [CLIENT_FEATURES_HEADER]: [
    SEALED_CHAT_FEATURE,
    APPROVAL_DETAIL_FEATURE,
    OFFICE_FILES_FEATURE,
  ].join(','),
};
