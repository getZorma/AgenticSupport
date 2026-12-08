/** Wandelt das Markdown-Subset der Agenten in Telegram-HTML um (robuster als MarkdownV2-Escaping). */
export function markdownToTelegramHtml(md: string): string {
  const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const blocks: string[] = [];
  let text = md.replace(/```[^\n]*\n([\s\S]*?)```/g, (_, code: string) => {
    blocks.push(`<pre>${escape(code.trimEnd())}</pre>`);
    return `\u0000${blocks.length - 1}\u0000`;
  });
  text = escape(text)
    .replace(/`([^`\n]+)`/g, "<code>$1</code>")
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label: string, url: string) => `<a href="${url.replace(/"/g, "&quot;")}">${label}</a>`)
    .replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>")
    .replace(/^#{1,6}\s+(.+)$/gm, "<b>$1</b>");
  return text.replace(/\u0000(\d+)\u0000/g, (_, i: string) => blocks[Number(i)]!);
}
