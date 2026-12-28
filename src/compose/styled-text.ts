/** Text and, for each of its UTF-16 units, one character whose code is a set of marks. Every change of the text keeps the marks in place. */
export class StyledText {
  readonly text: string;
  readonly marks: string;
  constructor(text: string, marks: string = '\0'.repeat(text.length)) { this.text = text; this.marks = marks; }

  static join(parts: readonly StyledText[], separator = ''): StyledText {
    const none = '\0'.repeat(separator.length);
    return new StyledText(parts.map(({ text }) => text).join(separator), parts.map(({ marks }) => marks).join(none));
  }
  marked(bit: number): StyledText { return new StyledText(this.text, this.marks.replace(/[^]/g, (mark) => String.fromCharCode(mark.charCodeAt(0) | bit))); }
  slice(start: number, end?: number): StyledText { return new StyledText(this.text.slice(start, end), this.marks.slice(start, end)); }
  split(separator: string): StyledText[] {
    let at = 0;
    return this.text.split(separator).map((piece) => { const part = this.slice(at, at + piece.length); at += piece.length + separator.length; return part; });
  }
  /** `pattern` is global. What takes the place of a match has the marks of its first character. */
  replace(pattern: RegExp, by: string): StyledText {
    let text = '';
    let marks = '';
    let from = 0;
    for (const match of this.text.matchAll(pattern)) {
      text += this.text.slice(from, match.index) + by;
      marks += this.marks.slice(from, match.index) + this.marks.charAt(match.index).repeat(by.length);
      from = match.index + match[0].length;
    }
    return from === 0 && text === '' ? this : new StyledText(text + this.text.slice(from), marks + this.marks.slice(from));
  }
}
