import type { Nodes, Paragraph, PhrasingContent, Root } from "mdast";

/** The class of a row that lays back-to-back message images across the message's width. */
export const imageRowClass = "chat-markdown-images";

// ===========================================
// Image paragraphs
// ===========================================

/** An image, alone or as the only content of a link. */
function isImage(node: PhrasingContent): boolean {
  return (
    node.type === "image" ||
    (node.type === "link" &&
      node.children.length === 1 &&
      node.children[0]?.type === "image")
  );
}

/** Line breaks and blank text, which only separate the images around them. */
function isSeparator(node: PhrasingContent): boolean {
  return (
    node.type === "break" || (node.type === "text" && node.value.trim() === "")
  );
}

/** The images of a paragraph that holds images and nothing else between them. */
function paragraphImages(node: Nodes): PhrasingContent[] | undefined {
  if (node.type !== "paragraph") return undefined;
  const images = node.children.filter(isImage);
  if (!images.length) return undefined;
  return node.children.every((child) => isImage(child) || isSeparator(child))
    ? images
    : undefined;
}

// ===========================================
// Rows
// ===========================================

/** Replace each run of image-only paragraphs holding two or more images with one row. */
function groupImages(node: Nodes): void {
  if (!("children" in node) || node.type === "paragraph") return;
  // Every container holding paragraphs holds flow content, where a row paragraph is also valid.
  const children = node.children as Nodes[];
  for (let start = 0; start < children.length; start++) {
    const images: PhrasingContent[] = [];
    let end = start;
    for (; end < children.length; end++) {
      const found = paragraphImages(children[end]!);
      if (!found) break;
      images.push(...found);
    }
    if (images.length > 1) children.splice(start, end - start, row(images));
    else groupImages(children[start]!);
  }
}

/** A paragraph rendered as a wrapping row of the given images. */
function row(images: PhrasingContent[]): Paragraph {
  return {
    type: "paragraph",
    children: images,
    data: { hName: "div", hProperties: { className: [imageRowClass] } },
  };
}

/** Remark plugin: back-to-back message images share rows instead of stacking one per line. */
export function remarkImageRows() {
  return (tree: Root) => groupImages(tree);
}
