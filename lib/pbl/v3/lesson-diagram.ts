/** Accessible takeaway shared by the diagram, its fallback and voice narration. */
export function diagramDescription(code: string) {
  return /^[ \t]*accDescr[ \t]*:[ \t]*([^\n\r]+)/im.exec(code)?.[1].trim();
}

/** Teaching diagrams are small, static flowcharts or sequences with plain text labels. */
export function isLessonDiagram(code: string) {
  return (
    code.length <= 4000 &&
    /^\s*(?:flowchart\s|graph\s|sequenceDiagram\b)/.test(code) &&
    !/%%\{|^\s*(?:click|links?|style|classDef|linkStyle|properties)\s|@\{|<\/?[a-z!]|:\/\//im.test(
      code,
    )
  );
}
