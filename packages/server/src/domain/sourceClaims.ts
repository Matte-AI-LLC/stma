/** Deliberately small grammar for explicit facts. Evidence of two current
 * values merits review. Mere co-occurrence, history and comparisons do not.
 * This is used on bounded, already authorized excerpts only. */
const fold = (s: string) => s.normalize('NFC').replace(/[İı]/g, 'i').toLowerCase()
  .normalize('NFD').replace(/\p{M}/gu, '').replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim();
const scope = (label?: string) => 'design/' + (label === 'mobil' ? 'mobile' : label ?? 'project');
const single = /^[\p{L}\p{N}][\p{L}\p{N}._/-]{0,63}$/u;
const designLabel = /^(?:(?:the|current|guncel|our|bizim|ekip|team) )*(?:(web|mobile|mobil|ios|android|desktop) )?(?:(?:ui|ux|arayuz|interface) )?(?:(?:tasarim[a-z]*|designs?|design files?) )?(?:ana kaynag[i]?|tek (?:dogru )?kayna[gk]i?|gercek kaynagi|ssot(?:'?(?:si|sini))?|(?:canonical |primary |main )?source(?: of truth)?|canonical tool|tasarim araci)$/;
function design(line: string) {
  // Accept reports of a completed move or entry only with an explicit design label.
  line = line.replace(/(?: (?:ortamina|platformuna|uygulamasina))? (?:tasindi|tasidik|islendi|isledik)$/, '')
    .replace(/^(?:uygulamanin|projenin) /, '');
  const match = /^(.+?)(?:\s*[:=]\s*| (?:is now |is |artik |lives in |is in |moved to )?)([\p{L}\p{N}._-]+)(?:'?(?:ya|ye|da|de|ta|te|dir|tir))?(?: (?:uzerinde|olarak))?(?: (?:belirlendi|kullaniyoruz))?$/u.exec(line);
  if (match && /\b(?:ui|ux|tasarim\w*|designs?|arayuz|interface)\b/.test(line)) {
    const label = designLabel.exec(match[1]!);
    if (label && single.test(match[2]!)) return [scope(label[1]), match[2]!] as const;
  }
  const reversed = /^([\p{L}\p{N}._-]+) is (?:now )?(?:the )?(.+)$/u.exec(line);
  if (reversed && /\b(?:design|ui|ux)\b/.test(reversed[2]!)) {
    const label = designLabel.exec(reversed[2]!);
    if (label) return [scope(label[1]), reversed[1]!] as const;
  }
  // The editable file and the canonical design might have different
  // scopes. Ask a person to distinguish them before asserting either.
  const edit = /^(?:ekip )?(?:(web|mobile|mobil|ios|android|desktop) )?(?:ui )?tasarim\w* dosyalar\w* ([a-z0-9._-]+)(?:'(?:da|de|ta|te)| uzerinde) (?:guncelliyor|guncelliyoruz|guncelleniyor)$/.exec(line);
  if (edit) return [scope(edit[1]), edit[2]!] as const;
}

export function sourceClaims(excerpt: string) {
  const facts = new Map<string, Set<string>>();
  function add(label: string, value: string) {
    const values = facts.get(label) ?? new Set<string>();
    values.add(value);
    facts.set(label, values);
  }
  for (const raw of excerpt.split(/\s*·\s*|[.!?。](?:\s+|$)|\n/u)) {
    const line = fold(raw).replace(/^(?:[-*#]+ )/, '');
    // Preserve the previous identical-frame, differing-number check.
    if (/\p{N}/u.test(line) && /\p{L}/u.test(line)) add('numbers/' + line.replace(/\p{N}+/gu, '#'), line);
    if (/\b(?:was|were|formerly|previous|old|eski|eskiden|onceki|maybe|trial|deneme|or|veya|and|ve|vs|versus|not|degil)\b/.test(line)) continue;
    const fact = design(line.replace(/,? +\(?[a-z]{1,8}-\d+\)?$/, ''));
    if (fact) add(fact[0], fact[1]);
    // A named setting or reference with one scalar value. Scope words
    // stay part of the key, e.g. staging and production are distinct.
    const field = /^([\p{L}\p{N} _/-]{2,80}?)\s*(?:[:=]| is )\s*([\p{L}\p{N}._/-]{1,64})$/u.exec(line);
    if (!fact && field && single.test(field[2]!)) add('property/' + field[1]!.trim(), field[2]!);
  }
  return facts;
}

export function divergent(a: ReturnType<typeof sourceClaims>, b: ReturnType<typeof sourceClaims>) {
  for (const [key, values] of a) {
    const other = b.get(key);
    if (other && (values.size !== 1 || other.size !== 1 || !other.has([...values][0]!))) return true;
  }
  return false;
}
