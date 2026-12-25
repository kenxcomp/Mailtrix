import type { SignalCode } from '../domain/contracts/enums.ts';
import type { ParsedAttachment } from '../domain/types.ts';

const words = (list: string): ReadonlySet<string> => new Set(list.split(/\s+/));

/** Runs code when opened: programs, installers, scripts and shortcuts, on Windows, macOS and Linux. */
const EXECUTABLE = words(`exe com scr pif bat cmd msi msp mst msix appx cpl dll sys ocx jar jnlp js jse mjs vb vbs vbe ws wsf wsh wsc sct hta
  ps1 psm1 psd1 ps1xml lnk url reg inf scf msc chm gadget xll application appref-ms settingcontent-ms library-ms search-ms
  app command tool action workflow scpt scptd applescript terminal pkg mpkg webloc inetloc fileloc mobileconfig
  sh bash zsh csh ksh fish py pyw pyc pl rb run bin elf out desktop deb rpm apk appimage`);
const MACRO = words('docm dotm xlsm xltm xlam xlsb pptm potm ppam ppsm sldm');
const EXECUTABLE_TYPE = /^application\/(x-)?(msdownload|msdos-program|dosexec|executable|ms-dos-executable|msi|ms-installer|sh|shellscript|bat|csh|java-archive|java-jnlp-file|hta|javascript|vbscript|powershell|apple-installer|vnd\.microsoft\.portable-executable|vnd\.android\.package-archive)$|^text\/(x-)?(vbscript|sh|shellscript|scriptlet)$/;
const HARMLESS_TYPE = /^(image|audio|video|font)\/|^text\/(plain|csv|html|calendar|rtf)$|^application\/(pdf|rtf|zip|msword|vnd\.ms-(excel|powerpoint|word)|vnd\.openxmlformats-officedocument\..+|vnd\.oasis\.opendocument\..+)$/;
const BIDI = /[\u202a-\u202e\u2066-\u2069]/;

export function attachmentSignals(attachment: ParsedAttachment): SignalCode[] {
  const raw = attachment.rawFilename ?? attachment.filename ?? '';
  const type = (attachment.mimeType ?? '').toLowerCase();
  const extension = lastExtension(attachment.filename ?? raw);
  const codes: SignalCode[] = [];
  const executable = EXECUTABLE.has(extension);
  if (executable) codes.push('attachment_dangerous');
  if (BIDI.test(raw) || (executable ? HARMLESS_TYPE.test(type) : EXECUTABLE_TYPE.test(type))) codes.push('attachment_disguised');
  if (MACRO.has(extension) || /macroenabled/.test(type)) codes.push('attachment_macro');
  return codes;
}

/** Systems ignore dots and spaces at the end of a name. */
function lastExtension(name: string): string {
  const clean = name.normalize('NFKC').toLowerCase().replace(/[\s.]+$/u, '');
  const dot = clean.lastIndexOf('.');
  return dot < 0 ? '' : clean.slice(dot + 1).trim();
}
