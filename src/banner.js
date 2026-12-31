// Original ST terminal monogram. Inherits the user's terminal palette.
export function banner({ columns = 80, isTTY = true, env = process.env } = {}) {
  if (!isTTY || columns < 40 || env.NO_COLOR || env.TERM === 'dumb') return '[ ST ] ST-CLI';
  return [
    '',
    '   SSSSS   TTTTTTT',
    '  SS         TT',
    '   SSSS      TT',
    '      SS     TT',
    '  SSSSS      TT     ST-CLI',
    '',
    '  Your endpoint · Your terminal',
    ''
  ].join('\n');
}
