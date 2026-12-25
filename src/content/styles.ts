/** What an element's own markup says about visibility (plan section 6.4). CSS classes are not evaluated. */
export interface OwnVisibility {
  /** Hides the element and everything in it, whatever its children say. */
  hidden: boolean;
  /** Font size and visibility are inherited, and a child can set them again. Null: not set here. */
  zeroFont: boolean | null;
  invisible: boolean | null;
}

/** Further off than any real layout shift. */
const OFF_SCREEN_PX = -200;

export function ownVisibility(attributes: Readonly<Record<string, string>>): OwnVisibility {
  const result: OwnVisibility = { hidden: attributes['hidden'] !== undefined, zeroFont: null, invisible: null };
  const style = attributes['style'];
  if (!style) return result;
  // Every declaration counts, not only the last: a browser ignores an invalid one that seems to override it.
  for (const [property, value] of declarations(style)) {
    switch (property) {
      case 'display': if (/^none\b/.test(value)) result.hidden = true; break;
      case 'opacity': if (Number.parseFloat(value) <= 0.01) result.hidden = true; break;
      case 'height': case 'max-height': if (isZero(value)) result.hidden = true; break;
      case 'visibility': result.invisible = result.invisible === true || /^(hidden|collapse)\b/.test(value); break;
      case 'font-size': {
        const zero = isZero(value);
        // A relative size of a zero parent is still zero, so it changes nothing.
        if (zero) result.zeroFont = true;
        else if (!/(%|em|inherit|unset|smaller|larger)$/.test(value) || value.endsWith('rem')) result.zeroFont ??= false;
        break;
      }
      case 'font': if (/(^|\s)0(px|pt|em|rem|%)?(\s|\/)/.test(value)) result.zeroFont = true; break;
      case 'left': case 'right': case 'top': case 'bottom': case 'text-indent': case 'margin-left': case 'margin-top':
        if (Number.parseFloat(value) <= OFF_SCREEN_PX) result.hidden = true;
        break;
      case 'transform': if (/translate[xy3d]*\([^)]*-\d{4,}/.test(value) || /scale\(0[,)]/.test(value)) result.hidden = true; break;
      case 'clip': if (/^rect\(\s*0(px)?[\s,]+0(px)?[\s,]+0(px)?[\s,]+0(px)?\s*\)/.test(value)) result.hidden = true; break;
      case 'clip-path': if (/^inset\(\s*(100|[5-9]\d)%/.test(value)) result.hidden = true; break;
    }
  }
  return result;
}

function declarations(style: string): [string, string][] {
  const plain = style.replace(/\/\*[^*]*\*+(?:[^/*][^*]*\*+)*\//g, '')
    .replace(/\\([0-9a-f]{1,6})\s?/gi, (_, hex: string) => { const code = Number.parseInt(hex, 16); return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''; })
    .toLowerCase();
  return plain.split(';').flatMap((part): [string, string][] => {
    const colon = part.indexOf(':');
    return colon < 0 ? [] : [[part.slice(0, colon).trim(), part.slice(colon + 1).replace('!important', '').trim()]];
  });
}

function isZero(value: string): boolean {
  const number = /^\+?(\d*\.?\d+)(px|pt)?/.exec(value);
  return number !== null && (Number(number[1]) === 0 || (number[2] !== undefined && Number(number[1]) < 1));
}
