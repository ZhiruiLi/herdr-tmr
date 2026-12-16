// The system clipboard, which a mod has no API for: a shell's own command.
// `cmd` prints the text without a newline and pipes it into `clip`, which
// takes about 70 ms. A text with characters `cmd` would read as syntax, or
// anything but ASCII, goes through PowerShell's Set-Clipboard, which takes
// about half a second and anything.

import { exec } from "herdr";
import { windows } from "./path.js";

// What `cmd` passes through untouched: printable ASCII without its syntax.
const PLAIN = /^[\x20-\x7e]*$/;
const SYNTAX = /[&|<>^%!"`]/;

export async function copyText(text) {
  if (windows() && PLAIN.test(text) && !SYNTAX.test(text)) {
    const quick = await exec("cmd", ["/d", "/s", "/c", `echo|set /p=${text}|clip`], { timeout: 5000 }).catch(() => null);
    if (quick?.code === 0) return true;
  }
  const quoted = windows() ? `'${text.replace(/'/g, "''")}'` : `'${text.replace(/'/g, "'\\''")}'`;
  const slow = await exec(
    windows() ? "powershell" : "sh",
    windows()
      ? ["-NoProfile", "-NonInteractive", "-Command", `Set-Clipboard -Value ${quoted}`]
      : ["-c", `printf %s ${quoted} | (pbcopy || xclip -selection clipboard || wl-copy)`],
    { timeout: 8000 },
  ).catch(() => null);
  return slow?.code === 0;
}
