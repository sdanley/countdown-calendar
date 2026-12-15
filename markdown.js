// Tiny, safe Markdown subset for event descriptions (everything is escaped first).
export const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function mdInline(src) {
  const codes = [];
  let s = esc(src).replace(/`([^`]+)`/g, (_, c) => { codes.push(c); return `\u0000${codes.length - 1}\u0000`; });
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
    .replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, '$1<a href="$2" target="_blank" rel="noopener noreferrer">$2</a>')
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*(?!\s)(.+?)\*(?!\*)/g, '$1<em>$2</em>')
    .replace(/~~(.+?)~~/g, '<del>$1</del>');
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${codes[i]}</code>`);
}

// Small, safe subset: everything is escaped first; only http(s) links are allowed.
export function markdown(text) {
  let t = String(text || '').replace(/\r\n?/g, '\n');
  if (/<(br|p|div|li|ul|ol|a|b|i|u|strong|em)\b/i.test(t)) { // Google Calendar's own editor stores HTML
    t = t.replace(/<a\s[^>]*href="([^"]*)"[^>]*>(.*?)<\/a>/gis, '[$2]($1)')
      .replace(/<\s*br\s*\/?>/gi, '\n').replace(/<\/(p|div|ul|ol)>/gi, '\n').replace(/<li[^>]*>/gi, '- ')
      .replace(/<(b|strong)>(.*?)<\/\1>/gis, '**$2**').replace(/<(i|em)>(.*?)<\/\1>/gis, '*$2*')
      .replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
  }
  const out = [];
  let list = null, para = [], code = null;
  const flush = () => { if (para.length) out.push('<p>' + para.map(mdInline).join('<br>') + '</p>'); para = []; };
  const closeList = () => { if (list) { out.push(`</${list}>`); list = null; } };
  for (const line of t.split('\n')) {
    if (/^```/.test(line)) {
      if (code) { out.push(`<pre><code>${esc(code.join('\n'))}</code></pre>`); code = null; } else { flush(); closeList(); code = []; }
      continue;
    }
    if (code) { code.push(line); continue; }
    let m;
    if (!line.trim()) { flush(); closeList(); }
    else if ((m = line.match(/^(#{1,4})\s+(.*)/))) { flush(); closeList(); out.push(`<h${m[1].length + 2}>${mdInline(m[2])}</h${m[1].length + 2}>`); }
    else if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) { flush(); closeList(); out.push('<hr>'); }
    else if ((m = line.match(/^\s*>\s?(.*)/))) { flush(); closeList(); out.push(`<blockquote>${mdInline(m[1])}</blockquote>`); }
    else if ((m = line.match(/^\s*([-*+]|\d+[.)])\s+(.*)/))) {
      flush();
      const kind = /\d/.test(m[1]) ? 'ol' : 'ul';
      if (list !== kind) { closeList(); out.push(`<${kind}>`); list = kind; }
      out.push(`<li>${mdInline(m[2])}</li>`);
    } else { closeList(); para.push(line); }
  }
  if (code) out.push(`<pre><code>${esc(code.join('\n'))}</code></pre>`);
  flush(); closeList();
  return out.join('');
}

