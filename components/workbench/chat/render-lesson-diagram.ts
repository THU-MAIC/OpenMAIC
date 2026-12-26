import { nanoid } from 'nanoid';
import mermaid from 'mermaid';

mermaid.initialize({
  startOnLoad: false,
  securityLevel: 'strict',
  htmlLabels: false,
  theme: 'neutral',
  maxTextSize: 4000,
  maxEdges: 60,
  suppressErrorRendering: true,
});

/** Measure in a hidden DOM subtree; only a passive SVG image enters the conversation. */
export async function renderLessonDiagram(code: string) {
  const host = document.createElement('div');
  host.setAttribute('aria-hidden', 'true');
  host.style.cssText =
    'position:fixed;left:-10000px;top:0;width:640px;visibility:hidden;pointer-events:none';
  document.body.append(host);
  try {
    const { svg } = await mermaid.render('pbl-diagram-' + nanoid(), code, host);
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  } finally {
    host.remove();
  }
}
