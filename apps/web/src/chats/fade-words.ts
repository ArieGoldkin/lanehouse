// New words of a streaming reply fade in. Every update replaces the reply's sanitized HTML, so after each one
// the words that are still young are wrapped again, with their age taken off the fade: it never restarts.
// Works on the text nodes of the finished DOM and never builds HTML. The look is in ConversationMarkdown.vue.
const FADE_MS = 420;
// The last two: a paragraph's final words keep fading when the next one starts.
const BLOCKS = 2;

export function createWordFade() {
  // Words are counted through the whole reply; a batch is the words that one update added.
  let words: number | undefined;
  let batches: { from: number; at: number }[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;

  // Call after each new HTML. The first call only learns what is already there.
  function update(root: HTMLElement) {
    clearTimeout(timer);
    const now = performance.now();
    const nodes = textNodes(root);
    // Over the joined text: closing a ** or ` splits a text node inside a word, and that is not a new word.
    const text = nodes.map(({ data }) => data).join("");
    const starts = [...text.matchAll(/\S+/gu)].map(({ index }) => index);
    const count = starts.length;
    batches = batches.filter(({ from, at }) => from < count && now - at < FADE_MS);
    if (words !== undefined && count > words) batches.push({ from: words, at: now });
    words = count;
    if (!batches.length || matchMedia("(prefers-reduced-motion: reduce)").matches) return;

    const tail = [...root.children].slice(-BLOCKS);
    let end = text.length;
    for (const node of nodes.reverse()) {
      const first = end - node.length;
      if (node.data.trim() && tail.some((block) => block.contains(node))) {
        // Newest first: splitting leaves the older words in `node`.
        for (const { from, at } of batches.toReversed()) {
          const start = starts[from]!;
          if (start >= end) continue;
          wrap(start > first ? node.splitText(start - first) : node, now - at);
          if (start <= first) break;
        }
      }
      end = first;
    }
    timer = setTimeout(() => unwrap(root), FADE_MS - (now - batches.at(-1)!.at));
  }

  return { update, stop: () => clearTimeout(timer) };
}

// Code blocks are left alone.
function textNodes(root: HTMLElement) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, (node) =>
    node.nodeName === "PRE" ? NodeFilter.FILTER_REJECT : node instanceof Text ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP);
  const nodes: Text[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);
  return nodes;
}

function wrap(node: Text, age: number) {
  const span = document.createElement("span");
  span.className = "fade-words";
  span.style.animationDelay = `${-age}ms`;
  node.replaceWith(span);
  span.append(node);
}

// Screen readers can stop at every wrapper, so none stays. Taking them out would lose a selection, so then they only
// become plain.
function unwrap(root: HTMLElement) {
  const selection = getSelection();
  const selected = !!selection?.rangeCount && !selection.isCollapsed && selection.getRangeAt(0).intersectsNode(root);
  for (const span of root.querySelectorAll(".fade-words")) {
    if (selected) span.removeAttribute("class");
    else span.replaceWith(...span.childNodes);
  }
  if (!selected) root.normalize();
}
