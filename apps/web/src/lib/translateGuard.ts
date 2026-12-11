/**
 * Keeps React rendering when browser page translation moves its text nodes.
 *
 * Page translation stays available (docs/DECISIONS.md, 2026-09-23). Google
 * Translate moves the text nodes React owns into `<font>` elements, and React
 * then throws `NotFoundError` and shows the crash screen. This is the guard from
 * facebook/react#11538, narrowed to text nodes so that a misplaced element
 * still throws.
 */
export function installTranslateGuard(
  proto: Node = Node.prototype,
): () => void {
  const removeChild = proto.removeChild;
  const insertBefore = proto.insertBefore;

  proto.removeChild = function <T extends Node>(this: Node, child: T): T {
    if (child.parentNode !== this && isText(child)) {
      // Still React's node when it was wrapped in place, so remove it there.
      console.warn("translateGuard: removeChild of a moved text node");
      if (wrapperIn(this, child)) child.parentNode?.removeChild(child);
      return child;
    }
    return removeChild.call(this, child) as T;
  };

  proto.insertBefore = function <T extends Node>(
    this: Node,
    node: T,
    child: Node | null,
  ): T {
    if (child && child.parentNode !== this && isText(child)) {
      // Dropping the node would lose it, for example a Button's spinner.
      console.warn("translateGuard: inserted beside a moved text node");
      return insertBefore.call(this, node, wrapperIn(this, child)) as T;
    }
    return insertBefore.call(this, node, child) as T;
  };

  return () => {
    proto.removeChild = removeChild;
    proto.insertBefore = insertBefore;
  };
}

function isText(node: Node): boolean {
  return node.nodeType === Node.TEXT_NODE;
}

/** The child of `parent` that contains `node`, or null. */
function wrapperIn(parent: Node, node: Node): Node | null {
  let current: Node | null = node;
  while (current && current.parentNode !== parent) current = current.parentNode;
  return current;
}
