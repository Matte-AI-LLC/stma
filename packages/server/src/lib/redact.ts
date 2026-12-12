const unquotedAuthorization = /((?:["']authorization["']|\bauthorization["']?)[^\S\r\n]*[:=][^\S\r\n]*)[^"'\s][^\r\n]*/gi;
const authorizationOrQuotedString = new RegExp(String.raw`${unquotedAuthorization.source}|"(?:\\.|[^"\\\r\n])*"`, 'gi');

/**
 * Server-side secret scrubbing (defense in depth — agents are instructed not to
 * send secrets in the first place). Applied to message bodies, attachments,
 * errors and string values before structured-log serialization.
 */
export function redactSecrets(text: string): string {
  return (
    text
      // STMA activation codes and join links are credentials too. The generated
      // prompts carry them once, but a pasted session/error must not retain them.
      .replace(/\bstma_enroll_[0-9a-f]{40}\b/gi, '[REDACTED]')
      .replace(/(\/join\/)[A-Za-z0-9_-]{12}(?=$|[^A-Za-z0-9_-])/g, '$1[REDACTED]')
      .replace(
        /(STMA_(?:ENROLLMENT|INVITE)_CODE["']?\s*[:=]\s*["']?)[A-Za-z0-9_-]{8,}/gi,
        '$1[REDACTED]',
      )
      // Well-known token shapes (incl. our own PATs)
      .replace(
        /\b(?:stma_[0-9a-f]{40}|sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g,
        '[REDACTED]',
      )
      // JSON/log fragments may carry escaped quotes or backslashes inside a
      // quoted value. Consume the complete quoted scalar before the generic
      // unquoted fallback so a suffix cannot survive the first escaped quote.
      .replace(
        /((?:api[_-]?key|secret|token|passw(?:or)?d|authorization|bearer|(?:invite|enrollment)[_-]?code)["']?\s*[:=]\s*)"(?:\\.|[^"\\])*"/gi,
        '$1"[REDACTED]"',
      )
      .replace(
        /((?:api[_-]?key|secret|token|passw(?:or)?d|authorization|bearer|(?:invite|enrollment)[_-]?code)["']?\s*[:=]\s*)'(?:\\.|[^'\\])*'/gi,
        "$1'[REDACTED]'",
      )
      // A header with an unquoted value starts before any quotes in that value.
      // Mask through the end of the line, or scrub inside a serialized string.
      .replace(authorizationOrQuotedString, (match, header?: string) => {
        if (header) return `${header}[REDACTED]`;
        if (!/authorization/i.test(match)) return match;
        let decoded: string;
        try { decoded = JSON.parse(match) as string; }
        catch { return match.replace(unquotedAuthorization, '$1[REDACTED]'); }
        const clean = decoded
          .replace(/(\bauthorization["']?[^\S\r\n]*[:=][^\S\r\n]*)(["'])(?:\\.|(?!\2)[^\\\r\n])*\2/gi, '$1$2[REDACTED]$2')
          .replace(unquotedAuthorization, '$1[REDACTED]');
        return clean === decoded ? match : JSON.stringify(clean);
      })
      // Other unquoted values can also contain whitespace. Mask the rest of
      // that line rather than leaking a suffix after the first word.
      .replace(
        /(\b(?:api[_-]?key|secret|token|passw(?:or)?d|bearer|(?:invite|enrollment)[_-]?code)["']?\s*[:=]\s*)(?!["']|\[REDACTED\])[^\r\n]+/gi,
        '$1[REDACTED]',
      )
  );
}
