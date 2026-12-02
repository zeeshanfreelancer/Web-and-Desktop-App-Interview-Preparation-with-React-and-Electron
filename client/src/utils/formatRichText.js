// Converts loosely formatted notes into safe, structured HTML without an external API.
import { sanitizeRichText } from "./sanitizeRichText";

const escapeHtml = (value) => value
  .replace(/&/g, "&amp;")
  .replace(/</g, "&lt;")
  .replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;")
  .replace(/'/g, "&#39;");

const formatInline = (value) => escapeHtml(value)
  .replace(/`([^`]+)`/g, "<code>$1</code>")
  .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
  .replace(/__([^_]+)__/g, "<strong>$1</strong>")
  .replace(/(?<!\*)\*([^*]+)\*(?!\*)/g, "<em>$1</em>")
  .replace(/(?<!_)_([^_]+)_(?!_)/g, "<em>$1</em>");

const isDividerRow = (line) => /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);
const splitCells = (line) => line.trim().replace(/^\||\|$/g, "").split("|").map((cell) => cell.trim());
const isPipeTableRow = (line) => line.includes("|") && splitCells(line).length >= 2;
const isTabbedTableRow = (line) => line.includes("\t") && line.split("\t").length >= 2;
const isTableRow = (line) => isPipeTableRow(line) || isTabbedTableRow(line);
const tableCells = (line) => isPipeTableRow(line) ? splitCells(line) : line.split("\t").map((cell) => cell.trim());

const asCodeBlock = (value, language = "") => `<pre><code${language ? ` data-language="${escapeHtml(language)}"` : ""}>${escapeHtml(value)}</code></pre>`;
const asTable = (rows, headerRow = null) => {
  const bodyRows = headerRow ? rows.slice(1) : rows;
  const header = headerRow ? `<thead><tr>${headerRow.map((cell) => `<th>${formatInline(cell)}</th>`).join("")}</tr></thead>` : "";
  const body = bodyRows.map((row) => `<tr>${row.map((cell) => `<td>${formatInline(cell)}</td>`).join("")}</tr>`).join("");
  return `<table>${header}<tbody>${body}</tbody></table>`;
};

const getSanitizedMarkup = (value) => {
  const container = document.createElement("div");
  container.innerHTML = sanitizeRichText(value || "");
  return container.innerHTML;
};

const textFromRichContent = (markup) => {
  const container = document.createElement("div");
  container.innerHTML = markup;
  return (container.innerText || "").replace(/\u00a0/g, " ").replace(/\r\n?/g, "\n").trim();
};

export const formatRichText = (value) => {
  const markup = getSanitizedMarkup(value);
  // Pasting from a document or another web page can already produce useful HTML.
  // Do not flatten a table, list, heading, or code block and then try to guess it
  // again from its text; preserve that structure when Auto-format is clicked again.
  if (/<\/?(?:h[1-4]|ul|ol|li|table|thead|tbody|tr|th|td|pre|code)\b/i.test(markup)) {
    return markup;
  }

  const text = textFromRichContent(markup);
  if (!text) return "";

  // Keep complete JSON documents as readable, copyable code rather than treating
  // their braces and commas as ordinary prose.
  if (/^[{[]/.test(text)) {
    try { return asCodeBlock(JSON.stringify(JSON.parse(text), null, 2), "json"); } catch { /* Continue with line formatting. */ }
  }

  const lines = text.split("\n");
  const blocks = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index].trim();
    if (!line) { index += 1; continue; }

    const fence = line.match(/^```\s*([^\s]*)\s*$/);
    if (fence) {
      const code = [];
      index += 1;
      while (index < lines.length && !/^```\s*$/.test(lines[index].trim())) code.push(lines[index++]);
      if (index < lines.length) index += 1;
      blocks.push(asCodeBlock(code.join("\n"), fence[1]));
      continue;
    }

    const heading = line.match(/^(#{1,4})\s+(.+)$/);
    if (heading) {
      const level = heading[1].length;
      blocks.push(`<h${level}>${formatInline(heading[2])}</h${level}>`);
      index += 1;
      continue;
    }

    if (/^(-{3,}|\*{3,}|_{3,})$/.test(line)) {
      blocks.push("<hr>");
      index += 1;
      continue;
    }

    if (isTableRow(lines[index]) && index + 1 < lines.length && (isDividerRow(lines[index + 1]) || isTableRow(lines[index + 1]))) {
      const rows = [tableCells(lines[index])];
      const hasHeader = isDividerRow(lines[index + 1]);
      index += hasHeader ? 2 : 1;
      while (index < lines.length && isTableRow(lines[index]) && !isDividerRow(lines[index])) rows.push(tableCells(lines[index++]));
      blocks.push(asTable(rows, hasHeader ? rows[0] : null));
      continue;
    }

    if (/^[-*+]\s+/.test(line)) {
      const items = [];
      while (index < lines.length && /^[-*+]\s+/.test(lines[index].trim())) items.push(lines[index++].trim().replace(/^[-*+]\s+/, ""));
      blocks.push(`<ul>${items.map((item) => `<li>${formatInline(item)}</li>`).join("")}</ul>`);
      continue;
    }

    if (/^\d+[.)]\s+/.test(line)) {
      const items = [];
      while (index < lines.length && /^\d+[.)]\s+/.test(lines[index].trim())) items.push(lines[index++].trim().replace(/^\d+[.)]\s+/, ""));
      blocks.push(`<ol>${items.map((item) => `<li>${formatInline(item)}</li>`).join("")}</ol>`);
      continue;
    }

    if (/^[A-Za-z][\w /&()-]{1,70}:$/.test(line)) {
      blocks.push(`<h3>${formatInline(line.slice(0, -1))}</h3>`);
      index += 1;
      continue;
    }

    const paragraph = [];
    while (index < lines.length) {
      const next = lines[index].trim();
      if (!next || /^```/.test(next) || /^(#{1,4})\s+/.test(next) || /^[-*+]\s+/.test(next) || /^\d+[.)]\s+/.test(next) || (isTableRow(lines[index]) && index + 1 < lines.length && (isDividerRow(lines[index + 1]) || isTableRow(lines[index + 1])))) break;
      paragraph.push(next);
      index += 1;
    }
    if (paragraph.length) blocks.push(`<p>${formatInline(paragraph.join(" "))}</p>`);
  }

  return blocks.join("");
};
