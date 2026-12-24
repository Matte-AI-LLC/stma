// ISO 3166-1 alpha-2. Keep a fixed input vocabulary independent of the host's
// ICU version. Intl also accepts non-countries (e.g. world regions).
const codes = `
AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI
BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN
CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK
FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM
HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN
KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK
ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP
NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW
SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF
TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI
VN VU WF WS YE YT ZA ZM ZW
`.trim().split(/\s+/);
const names = new Intl.DisplayNames('en', { type: 'region', fallback: 'code' });
const countries = new Map(codes.map((code) => [code, names.of(code) ?? code]));
export const countryOptions = [...countries].sort((a, b) => a[1].localeCompare(b[1], 'en'));
export const countryName = (code: string | null) => code ? countries.get(code) ?? 'Unknown' : 'Unknown';

// null means explicitly unset. undefined means invalid or absent.
export function parseCountry(value: unknown): string | null | undefined {
  if (value === '') return null;
  if (typeof value !== 'string' || !/^[a-z]{2}$/i.test(value)) return;
  const code = value.toUpperCase();
  return countries.has(code) ? code : undefined;
}
