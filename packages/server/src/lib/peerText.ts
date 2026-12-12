import { redactSecrets } from './redact';

/** Peer-controlled labels occupy one quoted data value, never new instruction lines. */
export const quotePeerText = (value: string): string => JSON.stringify(redactSecrets(value))
  .replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029');
