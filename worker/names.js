// Username rules for Cardex. Used by the server (authoritative) and copied into the app for instant feedback.
// Letters, numbers and single underscores only; starts with a letter; no swears, slurs or common tricks to sneak them in
// (l33t numbers, repeated letters, underscores between letters, "ph" for "f", reversed words).

// Matched anywhere in the name, after normalising.
const STRONG = [
  'fuck', 'fuk', 'fuq', 'fck', 'fvck', 'phuk', 'motherf', 'shit', 'sh1t', 'cunt', 'kunt', 'bitch', 'btch', 'biatch', 'bastard',
  'whore', 'slut', 'twat', 'wank', 'jizz', 'dildo', 'porn', 'pussy', 'penis', 'vagina', 'blowjob', 'handjob', 'cumshot', 'cumslut',
  'boob', 'tits', 'titty', 'titties', 'skank', 'piss', 'cuck', 'molest', 'pedophil', 'paedo', 'nazi', 'hitler', 'heil', 'kkk',
  'nigger', 'nigga', 'niggr', 'nigr', 'niga', 'nigg', 'faggot', 'fagot', 'fagg', 'dyke', 'tranny', 'trannie', 'retard', 'chink',
  'kike', 'wetback', 'beaner', 'gook', 'raghead', 'towelhead', 'sandnig', 'jigaboo', 'porchmonkey', 'spaz', 'clit',
];
// Short roots that also appear inside normal words. Blocked unless they're part of an allowed word.
const WEAK = ['ass', 'cum', 'cock', 'dick', 'fag', 'spic', 'coon', 'paki', 'anal', 'anus', 'sex', 'rape', 'rapist', 'pedo', 'homo', 'cunny', 'jap', 'wop', 'dago', 'gyp', 'negro'];
const ALLOW = [
  'class', 'classic', 'pass', 'passion', 'bass', 'grass', 'glass', 'mass', 'brass', 'lass', 'sass', 'assassin', 'assist', 'asset',
  'assault', 'assume', 'assess', 'assign', 'assemble', 'associate', 'embassy', 'compass', 'cassette', 'harass', 'potassium', 'massive',
  'cassidy', 'chassis', 'jassim', 'hassan', 'lasso', 'tassel', 'cucumber', 'document', 'circum', 'accumul', 'cumulat', 'scum', 'cumin',
  'cockpit', 'peacock', 'hancock', 'woodcock', 'shuttlecock', 'gamecock', 'cockatoo', 'cockatiel', 'cockroach', 'hitchcock', 'babcock',
  'dickens', 'dickinson', 'dickson', 'benedick', 'fagan', 'spice', 'spicy', 'despic', 'auspic', 'conspic', 'raccoon', 'cocoon', 'tycoon',
  'pakistan', 'canal', 'analy', 'banal', 'janus', 'manus', 'sussex', 'essex', 'sexton', 'grape', 'drape', 'scrape', 'trapez', 'rapeseed',
  'therapist', 'torpedo', 'pedometer', 'pedometr', 'shoe', 'hoey', 'hoek', 'homog', 'homer', 'homework', 'title', 'titan', 'stitch',
  'attitude', 'petit', 'appetit', 'competit', 'constitut', 'entit', 'institut', 'restitut', 'substitut', 'quantit', 'tito', 'japan',
  'jape', 'swop', 'dagobert', 'gypsum', 'egypt', 'tita', 'titl', 'analog', 'uranus', 'middlesex', 'parapet', 'cumbria', 'hassle',
  'perspic', 'homosap', 'homeo', 'montenegro', 'negroni', 'speedo', 'skassa',
];
const RESERVED = ['admin', 'administrator', 'moderator', 'mod', 'cardex', 'support', 'official', 'staff', 'system', 'root', 'help', 'anthropic', 'claude', 'null', 'undefined'];

// Words people often spell backwards to sneak past filters.
const REVERSED = ['fuck', 'shit', 'cunt', 'nigger', 'nigga', 'bitch', 'slut', 'whore', 'penis', 'pussy', 'dick', 'cock', 'fag', 'retard'];

// Roots whose squashed form is a normal word part (titty -> tity, as in entity).
const EXACT = new Set(['titty', 'titties', 'jizz', 'piss', 'kkk']);

const LEET = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '8': 'b', '9': 'g', '6': 'g', '2': 'z' };
const collapse = s => s.replace(/(.)\1+/g, '$1');

function forms(name) {
  const base = name.toLowerCase().replace(/_/g, '');
  const a = base.replace(/[0-9]/g, d => LEET[d] || '');
  const weak = [...new Set([a, a.replace(/ph/g, 'f'), base.replace(/1/g, 'l').replace(/[0-9]/g, d => LEET[d] || ''), a.replace(/ck/g, 'k')])];
  const strong = new Set([...weak, a.replace(/l/g, 'i'), a.replace(/vv/g, 'w')]);
  for (const f of [...strong]) strong.add(collapse(f));
  const reversed = [...strong].map(f => [...f].reverse().join(''));
  return { weak, strong: [...strong].filter(Boolean), reversed };
}

// Returns an error message, or '' if the name is fine.
export function checkUsername(name) {
  if (typeof name !== 'string') return 'Pick a username';
  if (!/^[a-z0-9_]{3,20}$/.test(name)) return 'Use 3–20 lowercase letters, numbers or _';
  if (!/^[a-z]/.test(name)) return 'Start with a letter';
  if (/__/.test(name) || /_$/.test(name)) return 'No double or trailing underscores';
  if (RESERVED.includes(name.replace(/_/g, ''))) return 'That username is reserved';
  const { weak, strong, reversed } = forms(name);
  for (const f of reversed) for (const w of REVERSED) if (f.includes(w) || collapse(f).includes(collapse(w))) return 'That username isn’t allowed';
  for (const f of strong) {
    const fc = collapse(f);
    for (const w of STRONG) {
      if (f.includes(w)) return 'That username isn’t allowed';
      const wc = collapse(w);
      if (wc.length >= 4 && !EXACT.has(w) && fc.includes(wc)) return 'That username isn’t allowed';
    }
  }
  for (const f of weak) {
    let rest = f;
    for (const ok of ALLOW) rest = rest.split(ok).join('-');
    for (const w of WEAK) if (rest.includes(w)) return 'That username isn’t allowed';
  }
  return '';
}

// Two names that differ only by underscores count as the same name (speedy_sam = speedysam).
export const nameKey = name => name.toLowerCase().replace(/_/g, '');
