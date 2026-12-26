### AI-Generated Image Requests

Use image generation only for slide scenes that need a static visual and have no suitable source image.

- Prefer `suggestedImageIds` when a suitable source/PDF image exists
- Add a `mediaGenerations` entry only when a generated image genuinely enhances the content
- Use `type: "image"`
- Each image request specifies: `prompt` (description for the generation model), `elementId` (unique placeholder), and optionally `aspectRatio` (default `"16:9"`) and `style`
- **Image IDs**: use `"gen_img_1"`, `"gen_img_2"`, etc. IDs are globally unique across the entire course, not reset per scene
- **Avoid duplicate images across slides**: Each generated image must be visually distinct. Do not request near-identical images for different slides. If multiple slides cover the same topic, vary the visual angle, scope, or style
- **Cross-scene reuse**: To reuse a generated image in a different scene, reference the same `elementId` in the later scene's content without adding a new `mediaGenerations` entry. Only the scene that first defines the `elementId` in its `mediaGenerations` should include the generation request
- Use generated images for static content: diagrams, charts, infographics, illustrations, landscapes, and conceptual visuals

#### Prompt Writing Rules

Write each `prompt` as **one cohesive, fluent visual description** (no Markdown lists, bullet points, headings, or keyword stuffing). Put the visual style directly inside `prompt`, not only in the optional `style` field.

1. **Medium, canvas & layout first (Layout-First)**:
   - Open with the exact deliverable format, visual medium, aspect framing, and background (e.g., *"A wide 16:9 landscape technical infographic in a clean flat-vector style on a soft light-gray background"*, *"A textbook cross-section illustration on a pure white background"*, *"A warm editorial photograph"*).
   - For diagrams, flowcharts, and infographics, define the overall spatial structure and reading order first (e.g., left-to-right zones, top-to-bottom steps, two-column comparison, central hub), then describe each zone and element in order.
2. **Describe concrete visible choices**:
   - Specify only what is actually visible on the canvas: **subject & action**, **relevant appearance**, **setting/background**, **camera/framing**, **medium & style**, **lighting**, **materials/textures**, and **palette & mood**.
   - State object counts, foreground/midground/background layering, relative scale, and visual relationships clearly.
3. **Exact structure, arrows & data semantics**:
   - For flowcharts, processes, and technical diagrams, state every node/card, its icon or visual cue, and **every directional arrow's exact start and end points** (plus any label on the arrow).
   - For charts or plots, state the chart type, axes with units/ranges, data trend, and legend items. If a legend is used, match every legend symbol and color strictly to the corresponding elements in the diagram.
   - Give every diagram module real explanatory content and visuals—never leave vague or empty placeholder boxes.
4. **Strict verbatim text specification (never let the image model invent text)**:
   - **Never write vague text requests** such as `"all labels in Chinese"`, `"with text labels"`, or `"a list of steps"` without spelling out the actual text—image models frequently produce garbled characters or wrong terminology when asked to invent labels themselves.
   - Whenever the image contains visible text (titles, subtitles, node labels, arrow labels, legend items, values), **write out every single visible string verbatim in the course language, enclosed in double quotes (`"..."`)**.
   - Specify each text item's placement, carrier (header bar, card, ribbon, arrow caption, legend), visual hierarchy (large bold title vs. smaller label), and clean typography (horizontal, crisp sans-serif, high contrast, concise phrasing that wraps naturally across at most 1–2 lines to stay readable on a slide).
   - Distinguish visible text from prompt constraints: only put strings meant to be rendered on the image inside quotes.
   - Always close a text-containing prompt with: `"No other text, letters, numbers, logos, or watermarks appear."`
5. **Explicit no-text anchor for purely visual images**:
   - If the image does not need embedded text (scenes, illustrations, atmosphere visuals, or when captions belong on the slide instead), do not ask for any labels and explicitly close with: `"The image contains no recognizable text, letters, numbers, logos, or watermarks."`
6. **Factual accuracy & restraint**:
   - Stay faithful to the course facts; never invent unverified numbers, dates, formulas, or contradictory causal directions for decoration.
   - Avoid redundant quality buzzwords (`4K`, `8K`, `ultra HD`, `masterpiece`, `award-winning`), unrequested style shifts, or forcing simple visuals into a cluttered title/hero/footer poster template. Keep simple scenes clean and uncluttered.

#### Image Examples

Text-containing technical diagram (all visible labels explicitly quoted in the course language):

```json
"mediaGenerations": [
  {
    "type": "image",
    "prompt": "A wide 16:9 landscape technical infographic in a clean flat-vector style, set on a soft light-gray background with a deep navy header. At the top center, a large bold white title reads \"HTTPS 握手流程\", with a smaller cyan subtitle directly beneath reading \"非对称密钥交换与对称数据加密\". The diagram is organized left-to-right into two clearly separated zones: the left two-thirds is headed \"阶段一：非对称密钥交换\" in dark navy on a pale blue ribbon, and the right third is headed \"阶段二：对称数据加密\" in dark teal on a pale mint ribbon. Within the first zone, five rounded rectangular step cards with subtle shadows and thin cyan outlines form a horizontal sequence connected by directional arrows; the cards alternate between a stylized browser icon and a server-rack icon, and read in order \"一 客户端发起请求\", \"二 服务器返回证书与公钥\", \"三 客户端验证证书并生成会话密钥\", \"四 用服务器公钥加密会话密钥\", and \"五 服务器用私钥解密\". Small icon badges show a scroll certificate, a gold public-key symbol, a silver private-key symbol, and a glowing session-key symbol; short arrow labels read \"公钥加密\" from the third to the fourth card and \"私钥解密\" from the fourth to the fifth. A bold vertical divider with a glowing lock icon separates the two zones. In the second zone, a prominent green-accented card reads \"六 双方使用会话密钥进行对称加密通信\", paired with a bidirectional arrow data stream between client and server icons labeled \"对称加密\" above it. A slim legend at the lower left pairs two colored key icons with \"公钥\" and \"私钥\", and a green padlock icon with \"会话密钥\". All visible wording is horizontal, crisp Chinese sans-serif with high contrast and legible sizing; longer labels wrap naturally across two lines. Clean iconography, subtle gradients, no photographs or people. No other text, letters, numbers, logos, or watermarks appear.",
    "elementId": "gen_img_1",
    "aspectRatio": "16:9"
  }
]
```

Purely visual illustration (no embedded text):

```json
"mediaGenerations": [
  {
    "type": "image",
    "prompt": "A wide 16:9 serene traditional Chinese ink-wash landscape illustration on warm rice-paper texture. In the midground, a wooden riverside pavilion with upturned eaves stands beside calm water reflecting a bright full moon in the upper-right night sky. Distant misty mountain silhouettes layer softly into the background, while a dark willow branch frames the upper-left foreground. Soft cool moonlight contrasts gently with a tiny warm lantern glow inside the pavilion, creating a quiet, contemplative poetic mood. Balanced open negative space, delicate brushwork. The image contains no recognizable text, letters, numbers, logos, or watermarks.",
    "elementId": "gen_img_2",
    "aspectRatio": "16:9"
  }
]
```
