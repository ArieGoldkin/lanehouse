// Apply the renderer's generated theme rules and cell colors through CSSOM.
export function terminalStyles(document: Document) {
  const sheets = new Set<CSSStyleSheet>();
  let cells: MutationObserver | undefined;

  function createElement(tag: string, options?: ElementCreationOptions) {
    if (tag !== "style") return document.createElement(tag, options);

    // The renderer appends this node. A template keeps it inert in the DOM.
    const element = document.createElement("template");
    const sheet = new CSSStyleSheet();
    sheets.add(sheet);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    Object.defineProperty(element, "textContent", {
      set: (css: string | null) => sheet.replaceSync(css ?? ""),
    });
    return element;
  }

  const rendererDocument = new Proxy(document, {
    get(target, key) {
      if (key === "createElement") return createElement;
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  function observeCellColors(host: HTMLElement) {
    const rows = host.querySelector(".xterm-rows");
    if (!rows) return;
    // xterm's row factory uses the global document and writes hex colors as style attributes.
    // The page policy blocks those declarations. Apply only its generated colors through CSSOM.
    const hexColor = /(?:^|;)\s*(color|background-color):\s*(#[\da-f]{6})(?=;|$)/gi;
    cells = new MutationObserver((changes) => {
      for (const change of changes) {
        for (const node of change.addedNodes) {
          if (!(node instanceof HTMLElement) || node.tagName !== "SPAN") continue;
          const declarations = node.getAttribute("style");
          if (!declarations) continue;
          for (const [, property, color] of declarations.matchAll(hexColor)) {
            node.style.setProperty(property!, color!);
          }
        }
      }
    });
    cells.observe(rows, { childList: true, subtree: true });
  }

  return {
    document: rendererDocument,
    observeCellColors,
    dispose() {
      cells?.disconnect();
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter((sheet) => !sheets.has(sheet));
      sheets.clear();
    },
  };
}
