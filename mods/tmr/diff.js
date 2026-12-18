const PREVIEW_LIMIT = 400000;
const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const WIDE_CHAR = /[\p{Ideographic}\p{Emoji_Presentation}\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uff01-\uff60]/u;

export function previewRows(text) {
  if (!text) return [{ text: "No text diff available." }];
  const lines = text.slice(0, PREVIEW_LIMIT).replace(/\r\n/g, "\n").replace(/\t/g, "    ").split("\n");
  if (lines.at(-1) === "") lines.pop();
  const rows = [];
  let oldLine, newLine, oldLeft = 0, newLeft = 0;
  for (const line of lines) {
    const header = HUNK.exec(line);
    if (header) {
      oldLine = Number(header[1]);
      oldLeft = Number(header[2] ?? 1);
      newLine = Number(header[3]);
      newLeft = Number(header[4] ?? 1);
      rows.push({ kind: "hunk", text: line });
      continue;
    }
    const mark = line[0];
    if (mark === "-" && oldLeft > 0) {
      rows.push({ kind: "delete", old: oldLine++, text: line.slice(1) });
      oldLeft--;
    } else if (mark === "+" && newLeft > 0) {
      rows.push({ kind: "add", new: newLine++, text: line.slice(1) });
      newLeft--;
    } else if (mark === " " && oldLeft > 0 && newLeft > 0) {
      rows.push({ kind: "context", old: oldLine++, new: newLine++, text: line.slice(1) });
      oldLeft--;
      newLeft--;
    } else if (line === "Staged" || line === "Working tree" || line === "Untracked" || line === "Since branch point") {
      rows.push({ kind: "section", text: line });
    } else if (line && !/^(?:diff --git |index [0-9a-f]+\.\.|--- |\+\+\+ |Index: |={5,}$)/.test(line)) {
      rows.push({ text: line });
    }
  }
  if (text.length > PREVIEW_LIMIT) rows.push({ text: "Preview truncated." });
  return rows.length ? rows : [{ text: "No text diff available." }];
}

function wrapRow(row, width) {
  if (!row) return [];
  const lines = [];
  let line = "", columns = 0;
  for (const char of row.text) {
    const size = WIDE_CHAR.test(char) ? 2 : 1;
    if (columns + size > width) {
      lines.push(line);
      line = "";
      columns = 0;
    }
    line += char;
    columns += size;
  }
  lines.push(line);
  return lines.map((text, i) => i === 0 ? { ...row, text } : { kind: row.kind, text });
}

// Every row of a unified diff as the lines it takes when `columns` characters
// fit: a long line becomes several rows, the first keeping the line numbers.
export function wrapRows(rows, columns) {
  return rows.flatMap(row => wrapRow(row, columns));
}

export function splitRows(rows, width) {
  const split = [];
  let deleted = [], added = [];
  function pair(left, right) {
    const before = wrapRow(left, width);
    const after = left === right ? before : wrapRow(right, width);
    for (let i = 0; i < Math.max(before.length, after.length); i++) {
      split.push({ left: before[i], right: after[i] });
    }
  }
  function flush() {
    for (let i = 0; i < Math.max(deleted.length, added.length); i++) {
      pair(deleted[i], added[i]);
    }
    deleted = [];
    added = [];
  }
  for (const row of rows) {
    if (row.kind === "delete") deleted.push(row);
    else if (row.kind === "add") added.push(row);
    else {
      flush();
      if (row.kind === "context") pair(row, row);
      else split.push(row);
    }
  }
  flush();
  return split;
}
